import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { appMeta, type LiftrDb } from "@liftr/db";
import { eq } from "drizzle-orm";
import { findUserById } from "../repositories/authRepository.js";

/** `app_meta` key of the signing secret. It is created once per installation and never leaves the
 *  database: no route, log line or error message carries it. */
export const TILE_SECRET_KEY = "tileTokenSecret";

export const TILE_TOKEN_TTL_MS = 60 * 60_000;

const PART = /^[A-Za-z0-9_-]+$/;

function secretOf(db: LiftrDb): Buffer {
  const existing = db.select().from(appMeta).where(eq(appMeta.key, TILE_SECRET_KEY)).get()?.value;
  if (existing) return Buffer.from(existing, "hex");
  db.insert(appMeta).values({ key: TILE_SECRET_KEY, value: randomBytes(32).toString("hex") }).onConflictDoNothing().run();
  const stored = db.select().from(appMeta).where(eq(appMeta.key, TILE_SECRET_KEY)).get()?.value;
  if (!stored) throw new Error("tile token secret missing");
  return Buffer.from(stored, "hex");
}

function sign(secret: Buffer, expiry: string, user: string): string {
  return createHmac("sha256", secret).update(`liftr-tile-v1|${expiry}|${user}`).digest("base64url");
}

/** A short-lived token for the tile route: `<expiry ms>.<user id>.<signature>`. An image tag
 *  cannot send an Authorization header, so the token travels in the query string. It proves a
 *  recent sign-in and names the user for the rate limit. It grants nothing but map tiles. */
export function createTileTokens(db: LiftrDb, now: () => number = Date.now) {
  const secret = secretOf(db);
  return {
    issue(userId: string): { token: string; expiresAt: number } {
      const expiresAt = now() + TILE_TOKEN_TTL_MS;
      const expiry = String(expiresAt);
      const user = Buffer.from(userId, "utf8").toString("base64url");
      return { token: `${expiry}.${user}.${sign(secret, expiry, user)}`, expiresAt };
    },
    /** The user id of a valid token, otherwise null. */
    async verify(token: unknown): Promise<string | null> {
      if (typeof token !== "string" || token.length > 400) return null;
      const parts = token.split(".");
      if (parts.length !== 3) return null;
      const [expiry, user, signature] = parts as [string, string, string];
      if (!/^\d{1,16}$/.test(expiry) || !PART.test(user) || !PART.test(signature)) return null;
      const expected = Buffer.from(sign(secret, expiry, user));
      const given = Buffer.from(signature);
      if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
      if (Number(expiry) <= now()) return null;
      const userId = Buffer.from(user, "base64url").toString("utf8");
      return (await findUserById(db, userId)) ? userId : null;
    },
  };
}
