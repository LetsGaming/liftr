import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { LiftrDb } from "@liftr/db";
import { deleteSessionByTokenHash, findSessionByTokenHash, touchSession } from "./repositories/authRepository.js";
import { hashSessionToken } from "./lib/sessionTokens.js";
import { TILE_ROUTE_URL } from "./routes/externalProxy.js";

/**
 * Every `/api/*` request carries a bearer token; this looks it up against `sessions` and, on a
 * hit, sets `request.userId`/`request.role` for the rest of the request to use: the one place
 * identity gets resolved for the whole request.
 */
export function requireAuth(db: LiftrDb) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const header = request.headers.authorization;
    const token = header?.startsWith("Bearer ") ? header.slice(7) : null;
    if (!token) {
      return reply.code(401).send({ error: "unauthorized" });
    }
    const tokenHash = hashSessionToken(token);
    const session = await findSessionByTokenHash(db, tokenHash);
    if (!session) {
      return reply.code(401).send({ error: "unauthorized" });
    }
    const now = Date.now();
    if (session.expiresAt.getTime() <= now || session.absoluteExpiresAt.getTime() <= now) {
      // Lazily clean up the stale row here rather than relying on a separate sweep job: an
      // expired session (idle or past its hard cap) is only ever discovered at the point
      // something tries to use it.
      await deleteSessionByTokenHash(db, tokenHash);
      return reply.code(401).send({ error: "unauthorized" });
    }
    request.userId = session.userId;
    request.role = session.role;
    await touchSession(db, tokenHash, session.absoluteExpiresAt);
  };
}

/** Reachable with no session: the routes that hand out a token, and the health check that Docker,
 *  CI and external monitoring call without credentials. */
const PUBLIC_API_ROUTES = new Set([
  "/api/auth/status",
  "/api/auth/setup",
  "/api/auth/login",
  "/api/auth/register",
  "/api/health",
  // Image tags cannot send a bearer header: the route checks its own signed token.
  TILE_ROUTE_URL,
]);

/** Gates every `/api/*` route except the public ones. It decides on the matched route pattern,
 *  never on `request.url`: the router decodes percent-escapes and accepts absolute-form request
 *  targets, so the raw string does not tell which handler runs. */
export function registerAuthGate(app: FastifyInstance, db: LiftrDb) {
  const authenticate = requireAuth(db);
  app.addHook("onRequest", async (request, reply) => {
    const route = request.routeOptions.url;
    if (route?.startsWith("/api/") && !PUBLIC_API_ROUTES.has(route)) {
      await authenticate(request, reply);
    }
  });
}
