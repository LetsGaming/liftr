import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyServerOptions } from "fastify";
import { beforeEach, describe, expect, it } from "vitest";
import type { LiftrDb } from "@liftr/db";
import { configureApp } from "~server/app.js";
import { registerAuthRoutes } from "~server/routes/auth.js";
import { requireAuth } from "~server/auth.js";
import { createTestDb } from "../helpers/testDb.js";
import { hashPassword } from "~server/lib/passwords.js";
import { createInviteCode, deleteUser, findUserByUsername, setUserPassword } from "~server/repositories/authRepository.js";

let db: LiftrDb;

const SETUP_CODE = "TEST-SETUP-CODE";

const PUBLIC_AUTH_ROUTES = new Set(["/api/auth/status", "/api/auth/setup", "/api/auth/login", "/api/auth/register"]);

async function buildApp(db: LiftrDb, fastifyOptions: FastifyServerOptions = { logger: false }, setupCode: string | undefined = SETUP_CODE) {
  const app = configureApp(Fastify(fastifyOptions));
  // Mirrors app.ts's registration (global: false: only routes with their own `config.rateLimit`,
  // set in routes/auth.ts, are actually limited). A fresh app per test gives each test its own
  // rate-limit counter, so this doesn't bleed between tests.
  await app.register(rateLimit, { global: false });
  registerAuthRoutes(app, db, { setupCode });
  // Every /api/auth/* route except the four public ones needs requireAuth wired the same way
  // app.ts wires it in production (app.ts's own isPublicRoute allowlist).
  app.addHook("onRequest", async (request, reply) => {
    if (request.url.startsWith("/api/auth/") && !PUBLIC_AUTH_ROUTES.has(request.url)) {
      await requireAuth(db)(request, reply);
    }
  });
  return app;
}

beforeEach(() => {
  db = createTestDb();
});

describe("GET /api/auth/status", () => {
  it("reports needsSetup: true on a fresh install (owner has no password)", async () => {
    const app = await buildApp(db);
    const res = await app.inject({ method: "GET", url: "/api/auth/status" });
    expect(res.json()).toEqual({ needsSetup: true });
  });

  it("reports needsSetup: false once the owner has a password", async () => {
    await setUserPassword(db, "00000000-0000-4000-8000-000000000001", await hashPassword("ownerpass"));
    const app = await buildApp(db);
    const res = await app.inject({ method: "GET", url: "/api/auth/status" });
    expect(res.json()).toEqual({ needsSetup: false });
  });
});

describe("POST /api/auth/setup", () => {
  it("sets the owner's password and returns a usable token", async () => {
    const app = await buildApp(db);
    const res = await app.inject({ method: "POST", url: "/api/auth/setup", payload: { setupCode: SETUP_CODE, password: "ownerpass1" } });
    expect(res.statusCode).toBe(200);
    expect(typeof res.json().token).toBe("string");
  });

  it("rejects a password shorter than 8 characters", async () => {
    const app = await buildApp(db);
    const res = await app.inject({ method: "POST", url: "/api/auth/setup", payload: { setupCode: SETUP_CODE, password: "short" } });
    expect(res.statusCode).toBe(400);
  });

  it("rejects a common password even when it meets the length minimum, with a dedicated error code", async () => {
    const app = await buildApp(db);
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/setup",
      payload: { setupCode: SETUP_CODE, password: "aaaaaaaa" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "password_too_common" });
  });

  // DoS guard: scrypt's hashing cost scales with input length, so an unbounded password lets a
  // client force expensive hashing on every request.
  it("rejects a password over 128 characters", async () => {
    const app = await buildApp(db);
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/setup",
      payload: { setupCode: SETUP_CODE, password: "a".repeat(129) },
    });
    expect(res.statusCode).toBe(400);
  });

  it("refuses to run again once setup is already done", async () => {
    const app = await buildApp(db);
    await app.inject({ method: "POST", url: "/api/auth/setup", payload: { setupCode: SETUP_CODE, password: "ownerpass1" } });
    const res = await app.inject({ method: "POST", url: "/api/auth/setup", payload: { setupCode: SETUP_CODE, password: "different1" } });
    expect(res.statusCode).toBe(409);
  });
});

describe("POST /api/auth/login", () => {
  it("logs in with the correct password", async () => {
    await setUserPassword(db, "00000000-0000-4000-8000-000000000001", await hashPassword("ownerpass1"));
    const app = await buildApp(db);
    const res = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "owner", password: "ownerpass1" } });
    expect(res.statusCode).toBe(200);
    expect(typeof res.json().token).toBe("string");
  });

  it("rejects a wrong password", async () => {
    await setUserPassword(db, "00000000-0000-4000-8000-000000000001", await hashPassword("ownerpass1"));
    const app = await buildApp(db);
    const res = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "owner", password: "wrong" } });
    expect(res.statusCode).toBe(401);
  });

  it("rejects an unknown username", async () => {
    const app = await buildApp(db);
    const res = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "nobody", password: "whatever1" } });
    expect(res.statusCode).toBe(401);
  });

  it("rejects login before setup has ever run (null passwordHash)", async () => {
    const app = await buildApp(db);
    const res = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "owner", password: "whatever1" } });
    expect(res.statusCode).toBe(401);
  });

  // Timing-side-channel fix: a nonexistent username must still hit the dummy-hash `verifyPassword`
  // call before returning 401, so it isn't measurably faster than a wrong-password check against a
  // real account. A reliable timing assertion in a unit test would be flaky, so this only checks
  // that both branches remain behavior-identical (same status + body) after the fix: the "dummy
  // verifyPassword is unconditionally reached" part is confirmed by reading the diff in
  // packages/server/src/routes/auth.ts, not by timing here.
  it("returns the identical invalid_credentials response for an unknown username and a wrong password on a real account", async () => {
    await setUserPassword(db, "00000000-0000-4000-8000-000000000001", await hashPassword("ownerpass1"));
    const app = await buildApp(db);
    const unknownRes = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "nobody", password: "whatever1" } });
    const wrongPasswordRes = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "owner", password: "wrong1234" } });
    expect(unknownRes.statusCode).toBe(401);
    expect(wrongPasswordRes.statusCode).toBe(401);
    expect(unknownRes.json()).toEqual(wrongPasswordRes.json());
    expect(unknownRes.json()).toEqual({ error: "invalid_credentials" });
  });
});

describe("POST /api/auth/register", () => {
  it("redeems a valid invite code and creates a member", async () => {
    const app = await buildApp(db);
    await createInviteCode(db, { code: "ABCD2345", createdByUserId: "00000000-0000-4000-8000-000000000001", expiresAt: new Date(Date.now() + 86_400_000) });
    const res = await app.inject({ method: "POST", url: "/api/auth/register", payload: { code: "ABCD2345", username: "newmember", password: "memberpass1" } });
    expect(res.statusCode).toBe(200);
    expect(typeof res.json().token).toBe("string");
  });

  it("rejects an unknown code", async () => {
    const app = await buildApp(db);
    const res = await app.inject({ method: "POST", url: "/api/auth/register", payload: { code: "NOTREAL1", username: "newmember", password: "memberpass1" } });
    expect(res.statusCode).toBe(400);
  });

  it("rejects a code that's already been used", async () => {
    const app = await buildApp(db);
    await createInviteCode(db, { code: "ABCD2345", createdByUserId: "00000000-0000-4000-8000-000000000001", expiresAt: new Date(Date.now() + 86_400_000) });
    await app.inject({ method: "POST", url: "/api/auth/register", payload: { code: "ABCD2345", username: "first", password: "memberpass1" } });
    const res = await app.inject({ method: "POST", url: "/api/auth/register", payload: { code: "ABCD2345", username: "second", password: "memberpass1" } });
    expect(res.statusCode).toBe(400);
  });

  it("a removed member cannot reuse a code", async () => {
    const app = await buildApp(db);
    const expiresAt = new Date(Date.now() + 86_400_000);
    await createInviteCode(db, { code: "ABCD2345", createdByUserId: "00000000-0000-4000-8000-000000000001", expiresAt });
    await createInviteCode(db, { code: "EFGH6789", createdByUserId: "00000000-0000-4000-8000-000000000001", expiresAt });
    const first = await app.inject({ method: "POST", url: "/api/auth/register", payload: { code: "ABCD2345", username: "first", password: "memberpass1" } });
    expect(first.statusCode).toBe(200);
    const member = await findUserByUsername(db, "first");
    await deleteUser(db, member!.id);

    const again = await app.inject({ method: "POST", url: "/api/auth/register", payload: { code: "ABCD2345", username: "first", password: "memberpass1" } });
    expect(again.statusCode).toBe(400);
    expect(again.json()).toEqual({ error: "invalid_invite_code" });
    expect(await findUserByUsername(db, "first")).toBeUndefined();

    const other = await app.inject({ method: "POST", url: "/api/auth/register", payload: { code: "EFGH6789", username: "second", password: "memberpass1" } });
    expect(other.statusCode).toBe(200);
  });

  it("lets only one of two concurrent registrations use a code", async () => {
    const app = await buildApp(db);
    await createInviteCode(db, { code: "ABCD2345", createdByUserId: "00000000-0000-4000-8000-000000000001", expiresAt: new Date(Date.now() + 86_400_000) });
    const results = await Promise.all(
      ["one", "two"].map((username) =>
        app.inject({ method: "POST", url: "/api/auth/register", payload: { code: "ABCD2345", username, password: "memberpass1" } }),
      ),
    );
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 400]);
  });

  it("answers an invalid code with 400 even when the username is taken, and keeps a valid code unspent after a 409", async () => {
    const app = await buildApp(db);
    await createInviteCode(db, { code: "ABCD2345", createdByUserId: "00000000-0000-4000-8000-000000000001", expiresAt: new Date(Date.now() + 86_400_000) });
    const badCode = await app.inject({ method: "POST", url: "/api/auth/register", payload: { code: "NOTREAL1", username: "owner", password: "memberpass1" } });
    expect(badCode.statusCode).toBe(400);
    expect(badCode.json()).toEqual({ error: "invalid_invite_code" });

    const taken = await app.inject({ method: "POST", url: "/api/auth/register", payload: { code: "ABCD2345", username: "owner", password: "memberpass1" } });
    expect(taken.statusCode).toBe(409);
    expect(taken.json()).toEqual({ error: "username_taken" });

    const retry = await app.inject({ method: "POST", url: "/api/auth/register", payload: { code: "ABCD2345", username: "fresh", password: "memberpass1" } });
    expect(retry.statusCode).toBe(200);
  });

  it("rejects a duplicate username", async () => {
    const app = await buildApp(db);
    await createInviteCode(db, { code: "ABCD2345", createdByUserId: "00000000-0000-4000-8000-000000000001", expiresAt: new Date(Date.now() + 86_400_000) });
    await createInviteCode(db, { code: "EFGH6789", createdByUserId: "00000000-0000-4000-8000-000000000001", expiresAt: new Date(Date.now() + 86_400_000) });
    await app.inject({ method: "POST", url: "/api/auth/register", payload: { code: "ABCD2345", username: "dupe", password: "memberpass1" } });
    const res = await app.inject({ method: "POST", url: "/api/auth/register", payload: { code: "EFGH6789", username: "dupe", password: "memberpass1" } });
    expect(res.statusCode).toBe(409);
  });
});

describe("GET /api/auth/me and POST /api/auth/logout", () => {
  it("me returns the current user's identity", async () => {
    const app = await buildApp(db);
    const setupRes = await app.inject({ method: "POST", url: "/api/auth/setup", payload: { setupCode: SETUP_CODE, password: "ownerpass1" } });
    const token = setupRes.json().token;
    const res = await app.inject({ method: "GET", url: "/api/auth/me", headers: { authorization: `Bearer ${token}` } });
    expect(res.json()).toMatchObject({ username: "owner", role: "owner" });
  });

  it("logout invalidates the token", async () => {
    const app = await buildApp(db);
    const setupRes = await app.inject({ method: "POST", url: "/api/auth/setup", payload: { setupCode: SETUP_CODE, password: "ownerpass1" } });
    const token = setupRes.json().token;
    await app.inject({ method: "POST", url: "/api/auth/logout", headers: { authorization: `Bearer ${token}` } });
    const res = await app.inject({ method: "GET", url: "/api/auth/me", headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(401);
  });
});

describe("DELETE /api/auth/me", () => {
  it("owner cannot self-delete", async () => {
    const app = await buildApp(db);
    const setupRes = await app.inject({ method: "POST", url: "/api/auth/setup", payload: { setupCode: SETUP_CODE, password: "ownerpass1" } });
    const token = setupRes.json().token;
    const res = await app.inject({ method: "DELETE", url: "/api/auth/me", headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "cannot_delete_owner" });
  });

  it("a member can delete their own account, invalidating their token", async () => {
    const app = await buildApp(db);
    await createInviteCode(db, { code: "ABCD2345", createdByUserId: "00000000-0000-4000-8000-000000000001", expiresAt: new Date(Date.now() + 86_400_000) });
    const registerRes = await app.inject({ method: "POST", url: "/api/auth/register", payload: { code: "ABCD2345", username: "member1", password: "memberpass1" } });
    const token = registerRes.json().token;

    const deleteRes = await app.inject({ method: "DELETE", url: "/api/auth/me", headers: { authorization: `Bearer ${token}` } });
    expect(deleteRes.statusCode).toBe(200);
    expect(deleteRes.json()).toEqual({ ok: true });

    const meRes = await app.inject({ method: "GET", url: "/api/auth/me", headers: { authorization: `Bearer ${token}` } });
    expect(meRes.statusCode).toBe(401);
  });
});

describe("POST /api/auth/login rate limiting", () => {
  it(
    "returns 429 after exceeding the attempt limit",
    // 11 failed logins each verify against a real scrypt hash (deliberately slow, see
    // lib/passwords.ts): comfortably over vitest's 5000ms default once this file's other
    // scrypt-heavy tests (setup/login/PATCH credential changes) are sharing a worker with it.
    async () => {
      const app = await buildApp(db);

      let lastStatus = 0;
      for (let i = 0; i < 11; i++) {
        const res = await app.inject({
          method: "POST",
          url: "/api/auth/login",
          payload: { username: "owner", password: "wrong" },
        });
        lastStatus = res.statusCode;
      }
      expect(lastStatus).toBe(429);
    },
    20000,
  );

  // Regression test for the reverse-proxy IP-collapse finding: without a per-username
  // keyGenerator, every request in this test shares the same source IP (app.inject's default),
  // so exhausting one username's bucket would also lock out every other username sharing that
  // IP: exactly what happens for real users behind a reverse proxy with no trustProxy configured
  // (see authRateLimit's comment in routes/auth.ts). Two different usernames must get independent
  // buckets even though they share an IP.
  it(
    "keys the rate limit on username, not just IP: a second username from the same IP still gets its own bucket",
    // 11 failed logins each verify against a real scrypt hash (deliberately slow, see
    // lib/passwords.ts): comfortably over vitest's 5000ms default on a loaded CI runner.
    async () => {
      const app = await buildApp(db);

      for (let i = 0; i < 10; i++) {
        await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "alice", password: "wrong" } });
      }
      const aliceLocked = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "alice", password: "wrong" } });
      expect(aliceLocked.statusCode).toBe(429);

      const bobFirstAttempt = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "bob", password: "wrong" } });
      expect(bobFirstAttempt.statusCode).not.toBe(429);
    },
    20000,
  );
});

async function setupOwner(app: Awaited<ReturnType<typeof buildApp>>, password = "ownerpass1") {
  const res = await app.inject({ method: "POST", url: "/api/auth/setup", payload: { setupCode: SETUP_CODE, password } });
  return res.json().token as string;
}

describe("PATCH /api/auth/me/password", () => {
  it("changes the password and revokes every other session", async () => {
    const app = await buildApp(db);
    const token = await setupOwner(app);
    const otherLogin = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "owner", password: "ownerpass1" } });
    const otherToken = otherLogin.json().token;

    const res = await app.inject({
      method: "PATCH",
      url: "/api/auth/me/password",
      headers: { authorization: `Bearer ${token}` },
      payload: { currentPassword: "ownerpass1", newPassword: "newownerpass1" },
    });
    expect(res.statusCode).toBe(200);

    const otherMe = await app.inject({ method: "GET", url: "/api/auth/me", headers: { authorization: `Bearer ${otherToken}` } });
    expect(otherMe.statusCode).toBe(401);

    const ownMe = await app.inject({ method: "GET", url: "/api/auth/me", headers: { authorization: `Bearer ${token}` } });
    expect(ownMe.statusCode).toBe(200);

    const relogin = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "owner", password: "newownerpass1" } });
    expect(relogin.statusCode).toBe(200);
  });

  it("rejects a wrong current password", async () => {
    const app = await buildApp(db);
    const token = await setupOwner(app);
    const res = await app.inject({
      method: "PATCH",
      url: "/api/auth/me/password",
      headers: { authorization: `Bearer ${token}` },
      payload: { currentPassword: "wrong", newPassword: "newownerpass1" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("rejects a common new password", async () => {
    const app = await buildApp(db);
    const token = await setupOwner(app);
    const res = await app.inject({
      method: "PATCH",
      url: "/api/auth/me/password",
      headers: { authorization: `Bearer ${token}` },
      payload: { currentPassword: "ownerpass1", newPassword: "aaaaaaaa" },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("PATCH /api/auth/me/username", () => {
  it("changes the username, requires current password, and revokes other sessions", async () => {
    const app = await buildApp(db);
    const token = await setupOwner(app);
    const otherLogin = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "owner", password: "ownerpass1" } });
    const otherToken = otherLogin.json().token;

    const res = await app.inject({
      method: "PATCH",
      url: "/api/auth/me/username",
      headers: { authorization: `Bearer ${token}` },
      payload: { currentPassword: "ownerpass1", username: "renamedowner" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ username: "renamedowner" });
    expect(await findUserByUsername(db, "renamedowner")).toBeDefined();

    const otherMe = await app.inject({ method: "GET", url: "/api/auth/me", headers: { authorization: `Bearer ${otherToken}` } });
    expect(otherMe.statusCode).toBe(401);
  });

  it("rejects a wrong current password", async () => {
    const app = await buildApp(db);
    const token = await setupOwner(app);
    const res = await app.inject({
      method: "PATCH",
      url: "/api/auth/me/username",
      headers: { authorization: `Bearer ${token}` },
      payload: { currentPassword: "wrong", username: "renamedowner" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("rejects a username already taken by someone else", async () => {
    const app = await buildApp(db);
    const token = await setupOwner(app);
    await createInviteCode(db, { code: "ABCD2345", createdByUserId: "00000000-0000-4000-8000-000000000001", expiresAt: new Date(Date.now() + 86_400_000) });
    await app.inject({ method: "POST", url: "/api/auth/register", payload: { code: "ABCD2345", username: "member1", password: "memberpass1" } });

    const res = await app.inject({
      method: "PATCH",
      url: "/api/auth/me/username",
      headers: { authorization: `Bearer ${token}` },
      payload: { currentPassword: "ownerpass1", username: "member1" },
    });
    expect(res.statusCode).toBe(409);
  });
});

describe("PATCH /api/auth/me/name", () => {
  it("changes the display name without requiring a password", async () => {
    const app = await buildApp(db);
    const token = await setupOwner(app);
    const res = await app.inject({
      method: "PATCH",
      url: "/api/auth/me/name",
      headers: { authorization: `Bearer ${token}` },
      payload: { name: "New Name" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ name: "New Name" });
  });

  it("does not revoke other sessions", async () => {
    const app = await buildApp(db);
    const token = await setupOwner(app);
    const otherLogin = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "owner", password: "ownerpass1" } });
    const otherToken = otherLogin.json().token;

    await app.inject({
      method: "PATCH",
      url: "/api/auth/me/name",
      headers: { authorization: `Bearer ${token}` },
      payload: { name: "New Name" },
    });

    const otherMe = await app.inject({ method: "GET", url: "/api/auth/me", headers: { authorization: `Bearer ${otherToken}` } });
    expect(otherMe.statusCode).toBe(200);
  });
});

describe("GET/DELETE /api/auth/sessions", () => {
  it("lists sessions, marking exactly the caller's own token as current", async () => {
    const app = await buildApp(db);
    const token = await setupOwner(app);
    const otherLogin = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "owner", password: "ownerpass1" } });
    const otherToken = otherLogin.json().token;

    const res = await app.inject({ method: "GET", url: "/api/auth/sessions", headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
    const rows = res.json() as Array<{ current: boolean; id: string }>;
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.current)).toHaveLength(1);

    const otherRes = await app.inject({ method: "GET", url: "/api/auth/sessions", headers: { authorization: `Bearer ${otherToken}` } });
    const otherCurrentCount = (otherRes.json() as Array<{ current: boolean }>).filter((r) => r.current).length;
    expect(otherCurrentCount).toBe(1);
  });

  it("deletes another one of the caller's own sessions by id, but refuses another user's session id", async () => {
    const app = await buildApp(db);
    const token = await setupOwner(app);
    const otherLogin = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "owner", password: "ownerpass1" } });
    const otherToken = otherLogin.json().token;

    await createInviteCode(db, { code: "ABCD2345", createdByUserId: "00000000-0000-4000-8000-000000000001", expiresAt: new Date(Date.now() + 86_400_000) });
    const memberRes = await app.inject({ method: "POST", url: "/api/auth/register", payload: { code: "ABCD2345", username: "member1", password: "memberpass1" } });
    const memberToken = memberRes.json().token;
    const memberSessions = await app.inject({ method: "GET", url: "/api/auth/sessions", headers: { authorization: `Bearer ${memberToken}` } });
    const memberSessionId = (memberSessions.json() as Array<{ id: string }>)[0]!.id;

    // Owner tries to delete the member's session id: must not affect it (IDOR guard).
    const idorAttempt = await app.inject({
      method: "DELETE",
      url: `/api/auth/sessions/${memberSessionId}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(idorAttempt.statusCode).toBe(404);
    const memberMeAfter = await app.inject({ method: "GET", url: "/api/auth/me", headers: { authorization: `Bearer ${memberToken}` } });
    expect(memberMeAfter.statusCode).toBe(200);

    // Owner deletes their own other session by id.
    const ownSessions = await app.inject({ method: "GET", url: "/api/auth/sessions", headers: { authorization: `Bearer ${token}` } });
    const otherSessionId = (ownSessions.json() as Array<{ id: string; current: boolean }>).find((s) => !s.current)!.id;
    const deleteRes = await app.inject({
      method: "DELETE",
      url: `/api/auth/sessions/${otherSessionId}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(deleteRes.statusCode).toBe(200);
    const otherMeAfter = await app.inject({ method: "GET", url: "/api/auth/me", headers: { authorization: `Bearer ${otherToken}` } });
    expect(otherMeAfter.statusCode).toBe(401);
  });

  it("DELETE /api/auth/sessions revokes every other session but keeps the caller's own", async () => {
    const app = await buildApp(db);
    const token = await setupOwner(app);
    const otherLogin = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "owner", password: "ownerpass1" } });
    const otherToken = otherLogin.json().token;

    const res = await app.inject({ method: "DELETE", url: "/api/auth/sessions", headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);

    const ownMe = await app.inject({ method: "GET", url: "/api/auth/me", headers: { authorization: `Bearer ${token}` } });
    expect(ownMe.statusCode).toBe(200);
    const otherMe = await app.inject({ method: "GET", url: "/api/auth/me", headers: { authorization: `Bearer ${otherToken}` } });
    expect(otherMe.statusCode).toBe(401);
  });
});

describe("POST /api/auth/register rate limiting", () => {
  // Regression test: an attacker brute-forcing an invite code picks a fresh, never-before-seen
  // username on every attempt. If register were keyed on username (like login's authRateLimit),
  // each attempt would land in its own empty bucket and the limit would never engage. It must
  // instead be keyed on IP (registerRateLimit in routes/auth.ts) so repeated attempts from the
  // same source: all sharing app.inject's default IP: still get throttled.
  it("returns 429 after exceeding the attempt limit, even with a fresh username each time", async () => {
    const app = await buildApp(db);

    let lastStatus = 0;
    for (let i = 0; i < 11; i++) {
      const res = await app.inject({
        method: "POST",
        url: "/api/auth/register",
        payload: { code: "NOTREAL1", username: `attempt${String(i).padStart(4, "0")}`, password: "memberpass1" },
      });
      lastStatus = res.statusCode;
    }
    expect(lastStatus).toBe(429);
  });
});

const OWNER_ID = "00000000-0000-4000-8000-000000000001";

async function loginFrom(
  app: Awaited<ReturnType<typeof buildApp>>,
  remoteAddress: string,
  password: string,
  headers: Record<string, string> = {},
) {
  return app.inject({
    method: "POST",
    url: "/api/auth/login",
    remoteAddress,
    headers,
    payload: { username: "owner", password },
  });
}

describe("login limits per address and username", () => {
  beforeEach(async () => {
    await setUserPassword(db, OWNER_ID, await hashPassword("ownerpass1"));
  });

  it("ten bad tries from one address do not lock the same user from another", async () => {
    const app = await buildApp(db);
    for (let i = 0; i < 10; i++) expect((await loginFrom(app, "10.0.0.1", "wrong")).statusCode).toBe(401);

    const locked = await loginFrom(app, "10.0.0.1", "ownerpass1");
    expect(locked.statusCode).toBe(429);
    expect(locked.json()).toEqual({ error: "rate_limited" });
    expect(Number(locked.headers["retry-after"])).toBeGreaterThan(0);

    expect((await loginFrom(app, "10.0.0.2", "ownerpass1")).statusCode).toBe(200);
  });

  // A refused try must not count against the username, or one address could still lock the user.
  it("does not count refused tries against the username", async () => {
    const app = await buildApp(db);
    for (let i = 0; i < 80; i++) await loginFrom(app, "10.0.0.1", "wrong");
    expect((await loginFrom(app, "10.0.0.2", "ownerpass1")).statusCode).toBe(200);
  });

  it("limits one username across many addresses", async () => {
    const app = await buildApp(db);
    for (let address = 1; address <= 5; address++) {
      for (let i = 0; i < 10; i++) expect((await loginFrom(app, `10.0.1.${address}`, "wrong")).statusCode).toBe(401);
    }
    expect((await loginFrom(app, "10.0.2.1", "ownerpass1")).statusCode).toBe(429);
  });

  it("treats one IPv6 /64 network as one address", async () => {
    const app = await buildApp(db);
    for (let i = 0; i < 10; i++) await loginFrom(app, `2001:db8:1:1::${i + 1}`, "wrong");
    expect((await loginFrom(app, "2001:db8:1:1::ffff", "wrong")).statusCode).toBe(429);
  });

  it("ignores X-Forwarded-For when no proxy is trusted", async () => {
    const app = await buildApp(db);
    for (let i = 0; i < 10; i++) await loginFrom(app, "127.0.0.1", "wrong", { "x-forwarded-for": `203.0.113.${i}` });
    expect((await loginFrom(app, "127.0.0.1", "wrong", { "x-forwarded-for": "203.0.113.99" })).statusCode).toBe(429);
  });

  it("limits by the forwarded client address behind a trusted proxy", async () => {
    const app = await buildApp(db, { logger: false, trustProxy: ["127.0.0.1"] });
    for (let i = 0; i < 10; i++) await loginFrom(app, "127.0.0.1", "wrong", { "x-forwarded-for": "203.0.113.1" });
    expect((await loginFrom(app, "127.0.0.1", "wrong", { "x-forwarded-for": "203.0.113.1" })).statusCode).toBe(429);
    expect((await loginFrom(app, "127.0.0.1", "ownerpass1", { "x-forwarded-for": "203.0.113.2" })).statusCode).toBe(200);
  });
});

describe("first-time setup code", () => {
  function setup(app: Awaited<ReturnType<typeof buildApp>>, setupCode?: string) {
    return app.inject({ method: "POST", url: "/api/auth/setup", payload: { password: "ownerpass1", setupCode } });
  }

  /** The app under a code the server generates itself, plus everything it logged. */
  async function buildLoggingApp(preset?: string) {
    const lines: string[] = [];
    const stream = { write: (line: string) => void lines.push(line) };
    const app = await buildApp(db, { logger: { level: "warn", stream } }, preset ?? "");
    await app.ready();
    const printed = () => /setup code: ([A-Z0-9-]+)/.exec(lines.join(""))?.[1];
    return { app, printed };
  }

  it("setup without the code is rejected", async () => {
    const app = await buildApp(db);
    for (const setupCode of [undefined, "", "WRONG-CODE"]) {
      const res = await setup(app, setupCode);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: "invalid_setup_code" });
    }
    const status = await app.inject({ method: "GET", url: "/api/auth/status" });
    expect(status.json()).toEqual({ needsSetup: true });
  });

  it("accepts the code in lower case and without separators", async () => {
    const app = await buildApp(db);
    expect((await setup(app, " testsetupcode ")).statusCode).toBe(200);
  });

  it("prints a random code at startup that completes setup", async () => {
    const first = await buildLoggingApp();
    const second = await buildLoggingApp();
    const code = first.printed();
    expect(code).toMatch(/^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
    expect(second.printed()).not.toBe(code);
    expect((await setup(first.app, code)).statusCode).toBe(200);
  });

  it("prints the preset code", async () => {
    const { printed } = await buildLoggingApp("MY-OWN-SETUP-CODE");
    expect(printed()).toBe("MY-OWN-SETUP-CODE");
  });

  it("prints no code once the owner has a password", async () => {
    await setUserPassword(db, OWNER_ID, await hashPassword("ownerpass1"));
    const { printed } = await buildLoggingApp("MY-OWN-SETUP-CODE");
    expect(printed()).toBeUndefined();
  });

  it("two concurrent setups yield one success", async () => {
    const app = await buildApp(db);
    const results = await Promise.all([setup(app, SETUP_CODE), setup(app, SETUP_CODE)]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(await db.query.sessions.findMany()).toHaveLength(1);
  });
});

describe("login cap per client address", () => {
  function tryName(app: Awaited<ReturnType<typeof buildApp>>, remoteAddress: string, username: string) {
    return app.inject({ method: "POST", url: "/api/auth/login", remoteAddress, payload: { username, password: "wrong" } });
  }

  async function spendCap(app: Awaited<ReturnType<typeof buildApp>>, address: (i: number) => string) {
    for (let i = 0; i < 60; i++) expect((await tryName(app, address(i), `name-${i}`)).statusCode).toBe(401);
  }

  beforeEach(async () => {
    await setUserPassword(db, OWNER_ID, await hashPassword("ownerpass1"));
  });

  it("refuses the 61st attempt from one address whatever the username, and no other address", async () => {
    const app = await buildApp(db);
    await spendCap(app, () => "10.0.0.1");

    for (const username of ["name-60", "owner"]) {
      const refused = await tryName(app, "10.0.0.1", username);
      expect(refused.statusCode).toBe(429);
      expect(refused.json()).toEqual({ error: "rate_limited" });
      expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
    }
    expect((await loginFrom(app, "10.0.0.2", "ownerpass1")).statusCode).toBe(200);
  });

  it("counts one IPv6 /64 network as one address", async () => {
    const app = await buildApp(db);
    await spendCap(app, (i) => `2001:db8:1:1::${i + 1}`);
    expect((await tryName(app, "2001:db8:1:1::ffff", "owner")).statusCode).toBe(429);
    expect((await tryName(app, "2001:db8:1:2::1", "owner")).statusCode).toBe(401);
  });

  it("does not let refused attempts count against the username", async () => {
    const app = await buildApp(db);
    // Five addresses at their cap each try the owner ten times: counted, that would fill the backstop.
    for (let address = 1; address <= 5; address++) {
      await spendCap(app, () => `10.0.1.${address}`);
      for (let i = 0; i < 10; i++) expect((await loginFrom(app, `10.0.1.${address}`, "wrong")).statusCode).toBe(429);
    }
    expect((await loginFrom(app, "10.0.2.1", "ownerpass1")).statusCode).toBe(200);
    // 300 real password checks: close to the default 5 s limit on a loaded machine.
  }, 30000);

  it("keeps refused attempts away from the password hash queue", async () => {
    const app = await buildApp(db);
    await spendCap(app, () => "10.0.0.1");
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) => tryName(app, "10.0.0.1", `burst-${i}`)));
    for (const res of results) expect(res.json()).toEqual({ error: "rate_limited" });
  });
});

describe("login counters under a flood of junk usernames", () => {
  /** More names than one limiter store holds (@fastify/rate-limit keeps 5000 keys). Sent in batches
   *  that fit the password hash queue, with 60 names per address so that the address cap lets every
   *  one through to the counters. */
  async function floodUnknownNames(app: Awaited<ReturnType<typeof buildApp>>) {
    for (let i = 0; i < 5010; i += 10) {
      await Promise.all(
        Array.from({ length: 10 }, async (_, j) => {
          const res = await app.inject({
            method: "POST",
            url: "/api/auth/login",
            remoteAddress: `10.9.${Math.floor((i + j) / 60)}.1`,
            payload: { username: `junk-${i + j}`, password: "wrong" },
          });
          expect(res.statusCode).toBe(401);
        }),
      );
    }
  }

  it("keeps both limits of an existing user", async () => {
    await setUserPassword(db, OWNER_ID, await hashPassword("ownerpass1"));
    const app = await buildApp(db);
    for (let address = 1; address <= 5; address++) {
      for (let i = 0; i < 10; i++) await loginFrom(app, `10.0.1.${address}`, "wrong");
    }

    await floodUnknownNames(app);

    // The address-plus-username limit, then the username backstop.
    expect((await loginFrom(app, "10.0.1.1", "ownerpass1")).statusCode).toBe(429);
    expect((await loginFrom(app, "10.0.2.1", "ownerpass1")).statusCode).toBe(429);
  }, 60000);

  it("limits an unknown username like an existing one", async () => {
    await setUserPassword(db, OWNER_ID, await hashPassword("ownerpass1"));
    const app = await buildApp(db);
    const attempts = async (username: string) => {
      const seen: Array<[number, unknown]> = [];
      for (let i = 0; i < 11; i++) {
        const res = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username, password: "wrong" } });
        seen.push([res.statusCode, res.json()]);
      }
      return seen;
    };

    const existing = await attempts("owner");
    expect(await attempts("nobody")).toEqual(existing);
    expect(existing.at(-1)).toEqual([429, { error: "rate_limited" }]);
    // Each unknown name has its own bucket.
    expect((await attempts("someone-else"))[0]![0]).toBe(401);
  });
});

describe("a full password hash queue", () => {
  it("answers with its own error code, not the login limit's", async () => {
    const app = await buildApp(db);
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        app.inject({ method: "POST", url: "/api/auth/login", payload: { username: `burst-${i}`, password: "wrong" } }),
      ),
    );
    const refused = results.filter((r) => r.statusCode === 429);
    expect(refused.length).toBeGreaterThan(0);
    for (const res of refused) expect(res.json()).toEqual({ error: "server_busy" });
  });
});
