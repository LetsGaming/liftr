import { and, eq, gt, isNull, ne } from "drizzle-orm";
import { inviteCodes, sessions, users, type LiftrDb } from "@liftr/db";
import { SESSION_ABSOLUTE_TTL_MS, SESSION_IDLE_TTL_MS } from "@liftr/shared";

export type UserRow = typeof users.$inferSelect;

export function findUserByUsername(db: LiftrDb, username: string) {
  return db.query.users.findFirst({ where: eq(users.username, username) });
}

export function findUserById(db: LiftrDb, id: string) {
  return db.query.users.findFirst({ where: eq(users.id, id) });
}

export function findOwnerUser(db: LiftrDb) {
  return db.query.users.findFirst({ where: eq(users.role, "owner") });
}

export async function setUserPassword(db: LiftrDb, userId: string, passwordHash: string): Promise<void> {
  await db.update(users).set({ passwordHash }).where(eq(users.id, userId));
}

/** Conditional update: writes only while no password is set, so of two concurrent setups exactly
 *  one claims the account. Returns whether this call was that one. */
export async function setInitialPassword(db: LiftrDb, userId: string, passwordHash: string): Promise<boolean> {
  const rows = await db
    .update(users)
    .set({ passwordHash })
    .where(and(eq(users.id, userId), isNull(users.passwordHash)))
    .returning({ id: users.id });
  return rows.length > 0;
}

export async function setUsername(db: LiftrDb, userId: string, username: string): Promise<void> {
  await db.update(users).set({ username }).where(eq(users.id, userId));
}

export async function setDisplayName(db: LiftrDb, userId: string, name: string): Promise<void> {
  await db.update(users).set({ name }).where(eq(users.id, userId));
}

export async function insertUser(
  db: LiftrDb,
  values: { username: string; name: string; role: "owner" | "member"; passwordHash: string },
): Promise<UserRow> {
  const [row] = await db.insert(users).values(values).returning();
  if (!row) throw new Error("user insert failed");
  return row;
}

export function listUsers(db: LiftrDb) {
  return db.query.users.findMany();
}

export async function deleteUser(db: LiftrDb, userId: string): Promise<void> {
  await db.delete(users).where(eq(users.id, userId));
}

export async function createSession(
  db: LiftrDb,
  userId: string,
  tokenHash: string,
  userAgent?: string | null,
): Promise<void> {
  const now = Date.now();
  await db.insert(sessions).values({
    userId,
    tokenHash,
    userAgent: userAgent ?? null,
    expiresAt: new Date(now + SESSION_IDLE_TTL_MS),
    absoluteExpiresAt: new Date(now + SESSION_ABSOLUTE_TTL_MS),
  });
}

/** Joined to the owning user's role, since every call site needs both the identity and the role
 *  to authorize a request: a single lookup instead of two round-trips per request. */
export async function findSessionByTokenHash(
  db: LiftrDb,
  tokenHash: string,
): Promise<
  { userId: string; role: "owner" | "member"; expiresAt: Date; absoluteExpiresAt: Date } | undefined
> {
  const row = await db.query.sessions.findFirst({
    where: eq(sessions.tokenHash, tokenHash),
    with: { user: { columns: { role: true } } },
  });
  return row
    ? { userId: row.userId, role: row.user.role, expiresAt: row.expiresAt, absoluteExpiresAt: row.absoluteExpiresAt }
    : undefined;
}

/** Called once per authenticated request (`requireAuth`): also slides `expiresAt` forward in the
 *  same UPDATE that already writes `lastUsedAt`, so a session in active use never hits its idle
 *  expiry. Clamped to `absoluteExpiresAt` so the sliding window can never push a session past its
 *  hard cap. No separate throttle: this is the same single-row write that already happened every
 *  request before `expiresAt` existed, just with one more column in the SET clause: renewing here
 *  adds no extra query. */
export async function touchSession(db: LiftrDb, tokenHash: string, absoluteExpiresAt: Date): Promise<void> {
  const now = new Date();
  const slidTo = new Date(now.getTime() + SESSION_IDLE_TTL_MS);
  const expiresAt = slidTo.getTime() < absoluteExpiresAt.getTime() ? slidTo : absoluteExpiresAt;
  await db.update(sessions).set({ lastUsedAt: now, expiresAt }).where(eq(sessions.tokenHash, tokenHash));
}

export async function deleteSessionByTokenHash(db: LiftrDb, tokenHash: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.tokenHash, tokenHash));
}

export type SessionSummary = {
  id: string;
  createdAt: Date;
  lastUsedAt: Date;
  expiresAt: Date;
  absoluteExpiresAt: Date;
  userAgent: string | null;
  tokenHash: string;
};

export function listSessionsForUser(db: LiftrDb, userId: string): Promise<SessionSummary[]> {
  return db.query.sessions.findMany({
    where: eq(sessions.userId, userId),
    orderBy: (s, { desc }) => [desc(s.lastUsedAt)],
  });
}

/** Scoped to `userId` in the WHERE clause so one user can never revoke another user's session by
 *  guessing/enumerating a session id (IDOR): returns whether a row was actually deleted. */
export async function deleteSessionById(db: LiftrDb, userId: string, sessionId: string): Promise<boolean> {
  const rows = await db
    .delete(sessions)
    .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId)))
    .returning({ id: sessions.id });
  return rows.length > 0;
}

/** Used after a password/username change (credential rotation) and by the `reset-password` CLI:
 *  every other device is signed out immediately. `keepTokenHash` is omitted by the CLI (no session
 *  of its own to preserve). */
export async function deleteOtherSessionsForUser(
  db: LiftrDb,
  userId: string,
  keepTokenHash?: string,
): Promise<void> {
  const condition = keepTokenHash
    ? and(eq(sessions.userId, userId), ne(sessions.tokenHash, keepTokenHash))
    : eq(sessions.userId, userId);
  await db.delete(sessions).where(condition);
}

export async function createInviteCode(
  db: LiftrDb,
  values: { code: string; createdByUserId: string; expiresAt: Date },
): Promise<void> {
  await db.insert(inviteCodes).values(values);
}

export function findValidInviteCode(db: LiftrDb, code: string) {
  return db.query.inviteCodes.findFirst({
    where: and(eq(inviteCodes.code, code), gt(inviteCodes.expiresAt, new Date()), isNull(inviteCodes.usedAt), isNull(inviteCodes.usedByUserId)),
  });
}

/** One conditional update that claims the code only while it is unused and unexpired, so of two
 *  concurrent registrations on one code exactly one gets `true`. `usedAt` is never cleared: when the
 *  member is deleted later, `usedByUserId` goes back to null but the code stays spent. Callers MUST
 *  treat `false` as an invalid code. */
export async function redeemInviteCode(db: LiftrDb, id: string, usedByUserId: string): Promise<boolean> {
  const now = new Date();
  const rows = await db
    .update(inviteCodes)
    .set({ usedByUserId, usedAt: now })
    .where(
      and(
        eq(inviteCodes.id, id),
        isNull(inviteCodes.usedAt),
        isNull(inviteCodes.usedByUserId),
        gt(inviteCodes.expiresAt, now),
      ),
    )
    .returning({ id: inviteCodes.id });
  return rows.length > 0;
}

class UsernameTaken extends Error {}

export type RegisterOutcome = { kind: "ok"; user: UserRow } | { kind: "invalid_code" } | { kind: "username_taken" };

/** Claims the code and creates the member in ONE synchronous transaction: either both happen or
 *  neither does, so a lost race or a taken username never leaves an account or a spent code behind.
 *  The code is claimed first, so a code that is unknown, spent or expired always answers
 *  `invalid_code`, whatever the username. `username_taken` is only ever answered for a code that was
 *  valid (and stays unspent then): the honest user must learn that the name is taken. That is not a
 *  new oracle, because a guess that is valid can register right away anyway. */
export function registerMember(
  db: LiftrDb,
  input: { code: string; username: string; passwordHash: string },
): RegisterOutcome {
  try {
    return db.transaction(
      (tx): RegisterOutcome => {
        const now = new Date();
        const claimed = tx
          .update(inviteCodes)
          .set({ usedAt: now })
          .where(
            and(
              eq(inviteCodes.code, input.code),
              isNull(inviteCodes.usedAt),
              isNull(inviteCodes.usedByUserId),
              gt(inviteCodes.expiresAt, now),
            ),
          )
          .returning({ id: inviteCodes.id })
          .all()[0];
        if (!claimed) return { kind: "invalid_code" };
        if (tx.select({ id: users.id }).from(users).where(eq(users.username, input.username)).get()) {
          throw new UsernameTaken();
        }
        const user = tx
          .insert(users)
          .values({ username: input.username, name: input.username, role: "member", passwordHash: input.passwordHash })
          .returning()
          .get();
        tx.update(inviteCodes).set({ usedByUserId: user.id }).where(eq(inviteCodes.id, claimed.id)).run();
        return { kind: "ok", user };
      },
      { behavior: "immediate" },
    );
  } catch (err) {
    if (err instanceof UsernameTaken) return { kind: "username_taken" };
    throw err;
  }
}
