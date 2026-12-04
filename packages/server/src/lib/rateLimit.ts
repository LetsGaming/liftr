import { normalizeIP } from "@fastify/rate-limit";
import type { FastifyRequest } from "fastify";

/** The client address as a rate-limit key. An IPv6 client usually owns a whole /64, so the key is
 *  the network, not the single address. Behind a proxy this is the real client only when
 *  `LIFTR_TRUST_PROXY` names the proxy. */
export function addressKey(req: FastifyRequest): string {
  return normalizeIP(req.ip ?? "");
}

/** Per-user rate limit for authenticated routes that are cheap to call but expensive to serve
 *  (a batch DB write, a file parse, an external API call). Unlike `auth.ts`'s `authRateLimit`,
 *  these routes require a session already, so `req.userId` (set by the app-wide auth hook, which
 *  always runs first) is a stable, spoof-proof key, so no IP/reverse-proxy caveat is needed here. */
export function userRateLimit(max: number, timeWindow: string) {
  return {
    rateLimit: {
      max,
      timeWindow,
      keyGenerator: (req: FastifyRequest) => req.userId,
    },
  };
}
