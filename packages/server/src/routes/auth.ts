import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { LiftrDb } from "@liftr/db";
import { hashPassword, verifyPassword } from "../lib/passwords.js";
import { generateSessionToken, hashSessionToken } from "../lib/sessionTokens.js";
import { COMMON_PASSWORD_MESSAGE, isCommonPassword } from "../lib/commonPasswords.js";
import { deviceLabel } from "../lib/deviceLabel.js";
import { addressKey, userRateLimit } from "../lib/rateLimit.js";
import { createSetupCode, matchesSetupCode, MAX_SETUP_CODE_LENGTH } from "../lib/setupCode.js";
import {
  createSession,
  deleteOtherSessionsForUser,
  deleteSessionById,
  deleteSessionByTokenHash,
  deleteUser,
  findOwnerUser,
  findUserByUsername,
  findUserById,
  findValidInviteCode,
  insertUser,
  listSessionsForUser,
  redeemInviteCode,
  setDisplayName,
  setInitialPassword,
  setUserPassword,
  setUsername,
} from "../repositories/authRepository.js";
import type { ZodFastifyInstance } from "../types.js";

const USERNAME_PATTERN = /^[a-z0-9-]{3,24}$/;
const usernameSchema = z.string().regex(USERNAME_PATTERN, "3-24 lowercase letters, digits, or hyphens");
const passwordSchema = z
  .string()
  .min(8, "at least 8 characters")
  // scrypt's hashing cost scales with input length (see passwords.ts): an unbounded password
  // lets a client force expensive hashing on every login attempt. 128 chars is generous for any
  // real password.
  .max(128, "at most 128 characters")
  .refine((pw) => !isCommonPassword(pw), { message: COMMON_PASSWORD_MESSAGE });

// A missing code is a wrong code (403), not a malformed request.
const setupInput = z.object({ password: passwordSchema, setupCode: z.string().max(MAX_SETUP_CODE_LENGTH).default("") });
const loginInput = z.object({ username: usernameSchema, password: z.string() });
const registerInput = z.object({ code: z.string().length(8), username: usernameSchema, password: passwordSchema });
const changePasswordInput = z.object({ currentPassword: z.string(), newPassword: passwordSchema });
const changeUsernameInput = z.object({ currentPassword: z.string(), username: usernameSchema });
const changeNameInput = z.object({ name: z.string().trim().min(1).max(40) });

/** A real hash (in the same `scrypt:N:r:p:salt:hash` format `hashPassword` produces: see
 *  passwords.ts) computed once at module load and used only as a timing decoy in `/api/auth/login`
 *  below, so a lookup for a nonexistent username still pays the full scrypt cost before returning
 *  401: never used to actually authenticate. Computed via `hashPassword` (rather than hand-crafted)
 *  so the format is guaranteed valid; the one-time cost at startup is negligible. */
const dummyPasswordHashPromise = hashPassword("dummy-password-for-timing");

const AUTH_WINDOW = "15 minutes";
const ATTEMPTS_PER_ADDRESS = 10;
/** All login tries of one address, whatever the username. Behind a proxy that is not trusted, the
 *  whole household is one address. */
const LOGIN_ATTEMPTS_PER_ADDRESS = 60;
/** The backstop against guessing one account from many addresses. Higher than the per-address
 *  budget, so that one address cannot use it up and lock the user out everywhere. */
const LOGIN_ATTEMPTS_PER_USERNAME = 50;

/** For `/api/auth/setup` and `/api/auth/register`. Keyed on the client address only: on register
 *  the caller guesses the invite code and picks a new username on each try, so a username in the
 *  key would never fill a bucket. */
const addressRateLimit = {
  rateLimit: { max: ATTEMPTS_PER_ADDRESS, timeWindow: AUTH_WINDOW, hook: "preHandler" as const, keyGenerator: addressKey },
};

/** Three budgets for login, checked in order: address, then address plus username, then username
 *  alone. A refused try never reaches a later budget or the password hash. `@fastify/rate-limit`
 *  runs only one limiter per request through route config, so all are checked by hand. Needs the
 *  parsed body, so it must run as a preHandler.
 *
 *  Existing and unknown usernames have the same limits in separate stores. A store keeps its last
 *  5000 keys and the caller picks the username, so in one store a flood of made-up names would push
 *  out, and so reset, the counters of a real account. */
function loginRateLimit(app: ZodFastifyInstance, db: LiftrDb) {
  const username = (req: FastifyRequest) => (req.body as z.infer<typeof loginInput>).username;
  // Each createRateLimit call gets its own store.
  const addressCap = app.createRateLimit({ max: LOGIN_ATTEMPTS_PER_ADDRESS, timeWindow: AUTH_WINDOW, keyGenerator: addressKey });
  const budgets = () => [
    app.createRateLimit({
      max: ATTEMPTS_PER_ADDRESS,
      timeWindow: AUTH_WINDOW,
      keyGenerator: (req) => `${addressKey(req)} ${username(req)}`,
    }),
    app.createRateLimit({ max: LOGIN_ATTEMPTS_PER_USERNAME, timeWindow: AUTH_WINDOW, keyGenerator: username }),
  ];
  const existingUser = budgets();
  const unknownName = budgets();
  /** Counts the try; sends the 429 and returns true when this budget is spent. */
  const refuses = async (limit: typeof addressCap, req: FastifyRequest, reply: FastifyReply) => {
    const result = await limit(req);
    if (result.isAllowed || !result.isExceeded) return false;
    await reply.header("retry-after", result.ttlInSeconds).code(429).send({ error: "rate_limited" });
    return true;
  };
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (await refuses(addressCap, req, reply)) return reply;
    const limiters = (await findUserByUsername(db, username(req))) ? existingUser : unknownName;
    for (const limit of limiters) {
      if (await refuses(limit, req, reply)) return reply;
    }
  };
}

const tokenResponse = z.object({ token: z.string() });
const statusResponse = z.object({ needsSetup: z.boolean() });
const meResponse = z.object({ id: z.string(), username: z.string(), name: z.string(), role: z.enum(["owner", "member"]) });
const okResponse = z.object({ ok: z.literal(true) });
/** Every non-200 branch below returns one of these: declared per status code on each route's own
 *  `schema.response` (fastify-type-provider-zod only lets `reply.code(n).send(...)` target a
 *  status the schema actually lists) so the error shape stays checked like everything else here. */
const errorResponse = z.object({ error: z.string(), detail: z.string().optional() });
const sessionSummaryResponse = z.object({
  id: z.string(),
  createdAt: z.date(),
  lastUsedAt: z.date(),
  expiresAt: z.date(),
  absoluteExpiresAt: z.date(),
  device: z.object({ os: z.string().nullable(), browser: z.string().nullable() }).nullable(),
  current: z.boolean(),
});

/** 10 attempts per 15 minutes per user: for the two authenticated routes that re-verify a
 *  password (change password/username). Keyed on `req.userId` via `userRateLimit`: the caller is
 *  already authenticated, so their own id is a stable, spoof-proof key. */
const credentialChangeRateLimit = userRateLimit(10, "15 minutes");

async function issueSession(db: LiftrDb, userId: string, userAgent?: string | null) {
  const token = generateSessionToken();
  await createSession(db, userId, hashSessionToken(token), userAgent);
  return token;
}

/** No auth is required on setup/login/register: they're how a bearer token is obtained in the
 *  first place. `/me` and `/logout` need one, wired via `app.ts`'s auth hook. */
export function registerAuthRoutes(app: ZodFastifyInstance, db: LiftrDb, options: { setupCode?: string } = {}) {
  const setupCode = createSetupCode(options.setupCode);

  // At warn level, because the default log level drops info (see app.ts).
  app.addHook("onReady", async () => {
    const owner = await findOwnerUser(db);
    if (owner && owner.passwordHash == null) {
      app.log.warn(`No owner password yet. Enter this on the setup screen. Owner setup code: ${setupCode}`);
    }
  });

  app.get("/api/auth/status", { schema: { response: { 200: statusResponse } } }, async () => {
    const owner = await findOwnerUser(db);
    return { needsSetup: owner?.passwordHash == null };
  });

  app.post(
    "/api/auth/setup",
    {
      config: addressRateLimit,
      schema: { body: setupInput, response: { 200: tokenResponse, 403: errorResponse, 409: errorResponse, 500: errorResponse } },
    },
    async (req, reply) => {
      const owner = await findOwnerUser(db);
      if (!owner) return reply.code(500).send({ error: "no_owner" });
      if (owner.passwordHash != null) return reply.code(409).send({ error: "already_set_up" });
      if (!matchesSetupCode(req.body.setupCode, setupCode)) return reply.code(403).send({ error: "invalid_setup_code" });
      // Another request can finish setup while this one hashes, so the write decides, not the check above.
      const claimed = await setInitialPassword(db, owner.id, await hashPassword(req.body.password));
      if (!claimed) return reply.code(409).send({ error: "already_set_up" });
      return { token: await issueSession(db, owner.id, req.headers["user-agent"]) };
    },
  );

  app.post(
    "/api/auth/login",
    {
      preHandler: loginRateLimit(app, db),
      schema: { body: loginInput, response: { 200: tokenResponse, 401: errorResponse, 429: errorResponse } },
    },
    async (req, reply) => {
      const user = await findUserByUsername(db, req.body.username);
      if (!user?.passwordHash) {
        // No such user (or setup never ran): still pay the full scrypt cost against a dummy hash
        // so this branch takes about as long as a wrong-password check below. Otherwise a
        // nonexistent username short-circuits fast while a real username with a wrong password
        // pays ~128 MiB of scrypt work, letting an attacker enumerate valid usernames by timing.
        // The result is discarded: it never gates authentication.
        await verifyPassword(req.body.password, await dummyPasswordHashPromise);
        return reply.code(401).send({ error: "invalid_credentials" });
      }
      if (!(await verifyPassword(req.body.password, user.passwordHash))) {
        return reply.code(401).send({ error: "invalid_credentials" });
      }
      return { token: await issueSession(db, user.id, req.headers["user-agent"]) };
    },
  );

  app.post(
    "/api/auth/register",
    { config: addressRateLimit, schema: { body: registerInput, response: { 200: tokenResponse, 400: errorResponse, 409: errorResponse } } },
    async (req, reply) => {
      const invite = await findValidInviteCode(db, req.body.code.toUpperCase());
      if (!invite) return reply.code(400).send({ error: "invalid_invite_code" });
      const existing = await findUserByUsername(db, req.body.username);
      if (existing) return reply.code(409).send({ error: "username_taken" });
      const user = await insertUser(db, {
        username: req.body.username,
        name: req.body.username,
        role: "member",
        passwordHash: await hashPassword(req.body.password),
      });
      // `findValidInviteCode` (check) and redeeming (act) are separate steps, so two concurrent
      // registrations against the same still-unused code can both pass the check above before
      // either redeems it. `redeemInviteCode` is a conditional update: `usedByUserId IS NULL` in
      // its WHERE clause: that only one concurrent caller can actually claim; the other gets
      // `false` back. The user row has to be inserted first (not after, as one might expect for a
      // "redeem before commit" flow) because `invite_codes.used_by_user_id` has a FOREIGN KEY
      // against `users.id`, so the redemption can't reference a user that doesn't exist yet.
      // Instead, atomicity from the caller's perspective is achieved by deleting the just-inserted
      // user when the redemption loses the race, so a losing caller never ends up with: or the
      // system never ends up holding: an account it didn't actually earn with a valid code.
      const redeemed = await redeemInviteCode(db, invite.id, user.id);
      if (!redeemed) {
        await deleteUser(db, user.id);
        return reply.code(400).send({ error: "invalid_invite_code" });
      }
      return { token: await issueSession(db, user.id, req.headers["user-agent"]) };
    },
  );

  app.get("/api/auth/me", { schema: { response: { 200: meResponse, 404: errorResponse } } }, async (req, reply) => {
    const user = await findUserById(db, req.userId);
    if (!user) return reply.code(404).send({ error: "not_found" });
    return { id: user.id, username: user.username, name: user.name, role: user.role };
  });

  app.post("/api/auth/logout", { schema: { response: { 200: okResponse } } }, async (req) => {
    const header = req.headers.authorization;
    const token = header?.startsWith("Bearer ") ? header.slice(7) : null;
    if (token) await deleteSessionByTokenHash(db, hashSessionToken(token));
    return { ok: true as const };
  });

  // Self-service account deletion (data-export/deletion right, not owner-gated like
  // routes/members.ts's DELETE /api/members/:id). The owner can't self-delete this way: there's
  // no one left to run the app's owner-only routes afterward: so an owner wanting out has to
  // hand off ownership or wipe the whole instance, not delete their own row.
  app.delete(
    "/api/auth/me",
    { schema: { response: { 200: okResponse, 400: errorResponse } } },
    async (req, reply) => {
      const user = await findUserById(db, req.userId);
      if (user?.role === "owner") return reply.code(400).send({ error: "cannot_delete_owner" });
      await deleteUser(db, req.userId); // cascades to this user's sessions, workouts, runs, etc.
      return { ok: true as const };
    },
  );

  /** Every credential-changing route below revokes every *other* session for this user: the same
   *  "sign out everywhere else" behavior a stolen-password recovery flow needs, applied
   *  proactively on any password/username change rather than only via the reset-password CLI. The
   *  caller's own token (identified by re-hashing its own bearer token, same as `/logout` above)
   *  is kept so the change doesn't also log the user themselves out. */
  app.patch(
    "/api/auth/me/password",
    {
      config: credentialChangeRateLimit,
      schema: { body: changePasswordInput, response: { 200: okResponse, 401: errorResponse } },
    },
    async (req, reply) => {
      const user = await findUserById(db, req.userId);
      if (!user?.passwordHash || !(await verifyPassword(req.body.currentPassword, user.passwordHash))) {
        return reply.code(401).send({ error: "invalid_credentials" });
      }
      await setUserPassword(db, req.userId, await hashPassword(req.body.newPassword));
      const header = req.headers.authorization;
      const token = header?.startsWith("Bearer ") ? header.slice(7) : null;
      await deleteOtherSessionsForUser(db, req.userId, token ? hashSessionToken(token) : undefined);
      return { ok: true as const };
    },
  );

  app.patch(
    "/api/auth/me/username",
    {
      config: credentialChangeRateLimit,
      schema: { body: changeUsernameInput, response: { 200: meResponse, 401: errorResponse, 409: errorResponse } },
    },
    async (req, reply) => {
      const user = await findUserById(db, req.userId);
      if (!user?.passwordHash || !(await verifyPassword(req.body.currentPassword, user.passwordHash))) {
        return reply.code(401).send({ error: "invalid_credentials" });
      }
      if (req.body.username !== user.username) {
        const existing = await findUserByUsername(db, req.body.username);
        if (existing) return reply.code(409).send({ error: "username_taken" });
        try {
          await setUsername(db, req.userId, req.body.username);
        } catch {
          // Pre-check above is racy against a concurrent registration/rename claiming the same
          // name between the check and this write: `users_username_idx` (schema.ts) is the
          // actual guarantee; a unique-constraint failure here means someone else won the race.
          return reply.code(409).send({ error: "username_taken" });
        }
        const header = req.headers.authorization;
        const token = header?.startsWith("Bearer ") ? header.slice(7) : null;
        await deleteOtherSessionsForUser(db, req.userId, token ? hashSessionToken(token) : undefined);
      }
      return { id: user.id, username: req.body.username, name: user.name, role: user.role };
    },
  );

  app.patch(
    "/api/auth/me/name",
    { schema: { body: changeNameInput, response: { 200: meResponse } } },
    async (req) => {
      const user = await findUserById(db, req.userId);
      if (!user) throw new Error("authenticated user not found"); // requireAuth already resolved this id
      await setDisplayName(db, req.userId, req.body.name);
      return { id: user.id, username: user.username, name: req.body.name, role: user.role };
    },
  );

  app.get(
    "/api/auth/sessions",
    { schema: { response: { 200: z.array(sessionSummaryResponse) } } },
    async (req) => {
      const header = req.headers.authorization;
      const token = header?.startsWith("Bearer ") ? header.slice(7) : null;
      const currentHash = token ? hashSessionToken(token) : null;
      const rows = await listSessionsForUser(db, req.userId);
      return rows.map((row) => ({
        id: row.id,
        createdAt: row.createdAt,
        lastUsedAt: row.lastUsedAt,
        expiresAt: row.expiresAt,
        absoluteExpiresAt: row.absoluteExpiresAt,
        device: deviceLabel(row.userAgent),
        current: row.tokenHash === currentHash,
      }));
    },
  );

  app.delete(
    "/api/auth/sessions/:id",
    { schema: { params: z.object({ id: z.string() }), response: { 200: okResponse, 404: errorResponse } } },
    async (req, reply) => {
      const deleted = await deleteSessionById(db, req.userId, req.params.id);
      if (!deleted) return reply.code(404).send({ error: "not_found" });
      return { ok: true as const };
    },
  );

  app.delete(
    "/api/auth/sessions",
    { schema: { response: { 200: okResponse } } },
    async (req) => {
      const header = req.headers.authorization;
      const token = header?.startsWith("Bearer ") ? header.slice(7) : null;
      await deleteOtherSessionsForUser(db, req.userId, token ? hashSessionToken(token) : undefined);
      return { ok: true as const };
    },
  );
}
