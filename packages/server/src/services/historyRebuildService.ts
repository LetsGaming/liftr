/**
 * The one-time recalculation of every user's stored ranks, records and consistency bonuses after the
 * rule fixes of rules version 2. It uses the rebuild functions of the rank services, so it derives
 * the rows from the history that exists and can lower them.
 *
 * Safety:
 * - A backup is written by a child process (the server keeps answering) and opened and checked there
 *   before the first row changes. Only the first copy and the newest three are kept.
 * - One transaction per exercise, run bucket or user. Each one is scoped by user id, so a write
 *   request between two steps sees a consistent state.
 * - The loop yields to the event loop between steps.
 * - A lease in `app_meta` keeps two processes from running it together. Every step checks the lease
 *   inside its own transaction.
 * - The version is stored only after the catalog update of this version succeeded (bootstrap records
 *   that in `app_meta.catalogCurrent`) and every step succeeded. A failed run keeps the old version, so
 *   the next start tries again. Every step is idempotent.
 *
 * Stored run distances and durations are not changed.
 */
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readSync, rmSync } from "node:fs";
import path from "node:path";
import {
  appMeta,
  CATALOG_CURRENT_KEY,
  prs,
  rankEvents,
  ranks,
  runPrs,
  runRankEvents,
  runRanks,
  runs,
  sets,
  standards,
  streaks,
  users,
  workoutExercises,
  workouts,
  type LiftrDb,
} from "@liftr/db";
import {
  computeConsistencyBonus,
  computeStreak,
  rankedCardioActivities,
  utcDateString,
  type RankBucket,
  type RankedActivityType,
} from "@liftr/shared";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { backupInChild } from "../lib/backupInChild.js";
import type { DbClient } from "../repositories/dbClient.js";
import { findAllStreakDates } from "../repositories/streakRepository.js";
import { readJsonSetting } from "../repositories/settingsRepository.js";
import { getUserSex, rebuildExerciseInTransaction } from "./rankService.js";
import { loadBucket, rebuildRunBucketInTransaction } from "./runRankService.js";

export const RULES_VERSION_KEY = "rulesVersion";
export const RULES_VERSION = "2";
export const REBUILD_CLAIM_KEY = "rulesRebuildClaim";
const CLAIM_LEASE_MS = 5 * 60 * 1000;
const LEASE_HEARTBEAT_MS = 60 * 1000;
/** After a pruning, this many of the newest copies stay, plus the first one. */
const NEWEST_COPIES_KEPT = 2;
const RECALCULATION_BACKUP = /^liftr-before-recalculation-.+\.db$/;
const RECALCULATION_PARTIAL = /^liftr-before-recalculation-.+\.db\.partial(-wal|-shm)?$/;
const SQLITE_HEADER = "SQLite format 3\u0000";

export interface RebuildLog {
  info(details: object, message: string): void;
  warn(details: object, message: string): void;
  error(details: object, message: string): void;
}

export interface RebuildOptions {
  /** Path of the database file that `db` is open on. */
  dbPath: string;
  log: RebuildLog;
  /** Runs again even when the version is already stored or the catalog update is not confirmed. */
  force?: boolean;
  /** Called between two steps. Defaults to a turn of the event loop. */
  yieldToEventLoop?: () => Promise<void>;
  now?: () => Date;
  /** Writes and checks a copy of the database. Defaults to a child process. */
  backup?: (source: string, target: string) => Promise<void>;
  /** Replaceable so that a test can fail one step. */
  rebuilders?: Partial<Rebuilders>;
}

interface Rebuilders {
  exercise: typeof rebuildExerciseInTransaction;
  runBucket: typeof rebuildRunBucketInTransaction;
}

export type RebuildOutcome =
  | { status: "current" }
  | { status: "busy"; retryAfterMs: number }
  | { status: "catalog_pending" }
  | { status: "backup_failed"; error: string }
  | { status: "failed"; failedSteps: number; steps: number }
  | { status: "done"; steps: number; backupPath: string; bonusesChanged: number };

/** What a command line run exits with. A start that has nothing to do is not an error. */
export function exitCodeFor(outcome: RebuildOutcome): number {
  return outcome.status === "done" || outcome.status === "current" ? 0 : 1;
}

const turnOfEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

interface Lease {
  db: LiftrDb;
  owner: string;
  stopped: boolean;
}
let activeLease: Lease | null = null;

function storedMeta(db: DbClient, key: string): string | undefined {
  return db.select().from(appMeta).where(eq(appMeta.key, key)).get()?.value ?? undefined;
}

function setMeta(db: DbClient, key: string, value: string) {
  db.insert(appMeta).values({ key, value }).onConflictDoUpdate({ target: appMeta.key, set: { value } }).run();
}

/** The lease value is `<owner>|<expires at in ms>`. */
function leaseHolder(db: DbClient): { holder: string; expires: number } | null {
  const value = storedMeta(db, REBUILD_CLAIM_KEY);
  if (!value) return null;
  const [holder, expires] = value.split("|");
  return { holder: holder!, expires: Number(expires) };
}

function holdsClaim(db: DbClient, owner: string, now: Date): boolean {
  const current = leaseHolder(db);
  return !current || current.holder === owner || current.expires <= now.getTime();
}

/** Takes the lease, or renews it. Throws when another process holds an unexpired one, or when this
 *  run was told to stop. */
function renewClaim(db: DbClient, lease: Lease, now: Date) {
  if (lease.stopped) throw new Error("the recalculation was stopped");
  if (!holdsClaim(db, lease.owner, now)) throw new Error("another process holds the recalculation");
  setMeta(db, REBUILD_CLAIM_KEY, `${lease.owner}|${now.getTime() + CLAIM_LEASE_MS}`);
}

/** Gives the lease back and stops the running recalculation before its next step. For a stop signal,
 *  so that the next start does not wait for the lease to expire. */
export function releaseHistoryRebuildLease(): void {
  const lease = activeLease;
  if (!lease) return;
  lease.stopped = true;
  try {
    lease.db.transaction(
      (tx) => {
        if (leaseHolder(tx)?.holder === lease.owner) tx.delete(appMeta).where(eq(appMeta.key, REBUILD_CLAIM_KEY)).run();
      },
      { behavior: "immediate" },
    );
  } catch {
    // The lease expires by itself.
  }
}

/** A new install has nothing to recalculate and nothing to lose. */
function holdsHistory(db: DbClient): boolean {
  return [workouts, runs, ranks, prs, rankEvents, runRanks, runPrs, runRankEvents].some(
    (table) => db.select({ one: sql<number>`1` }).from(table).limit(1).get() !== undefined,
  );
}

function removeCopy(copyPath: string) {
  for (const suffix of ["", "-wal", "-shm", ".partial", ".partial-wal", ".partial-shm"]) {
    rmSync(copyPath + suffix, { force: true });
  }
}

function looksLikeDatabase(filePath: string): boolean {
  try {
    const fd = openSync(filePath, "r");
    try {
      const header = Buffer.alloc(SQLITE_HEADER.length);
      return readSync(fd, header, 0, header.length, 0) === header.length && header.toString("latin1") === SQLITE_HEADER;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** Keeps the first copy, which is the best proof of the state before any recalculation, and the
 *  newest ones. Only names of this recalculation are looked at. */
function pruneRecalculationBackups(folder: string) {
  if (!existsSync(folder)) return;
  const all = readdirSync(folder);
  // A copy that never finished has no use.
  for (const name of all) if (RECALCULATION_PARTIAL.test(name)) removeCopy(path.join(folder, name));
  // A file under a final name was checked before it got it. The header check catches a file that was
  // damaged or truncated since, and must not become the copy that is kept first.
  const names = all.filter((name) => RECALCULATION_BACKUP.test(name)).sort();
  for (const name of names.filter((n) => !looksLikeDatabase(path.join(folder, n)))) removeCopy(path.join(folder, name));
  const valid = names.filter((n) => existsSync(path.join(folder, n)));
  const keep = new Set([valid[0], ...valid.slice(-NEWEST_COPIES_KEPT)]);
  for (const name of valid) if (!keep.has(name)) removeCopy(path.join(folder, name));
}

type Step = { label: string; userId: string; run: (tx: DbClient, rebuilders: Rebuilders) => void };

function exerciseIdsOf(db: DbClient, userId: string): string[] {
  const ids = new Set<string>();
  const fromSets = db
    .selectDistinct({ id: workoutExercises.exerciseId })
    .from(sets)
    .innerJoin(workoutExercises, eq(sets.workoutExerciseId, workoutExercises.id))
    .where(eq(sets.userId, userId))
    .all();
  for (const row of fromSets) ids.add(row.id);
  for (const row of db.selectDistinct({ id: ranks.exerciseId }).from(ranks).where(eq(ranks.userId, userId)).all()) ids.add(row.id);
  for (const row of db.selectDistinct({ id: prs.exerciseId }).from(prs).where(eq(prs.userId, userId)).all()) ids.add(row.id);
  for (const row of db
    .selectDistinct({ id: rankEvents.exerciseId })
    .from(rankEvents)
    .where(eq(rankEvents.userId, userId))
    .all()) {
    ids.add(row.id);
  }
  return [...ids].sort();
}

function bucketsOf(db: DbClient, userId: string): { activityType: RankedActivityType; bucket: RankBucket }[] {
  const found = new Map<string, { activityType: RankedActivityType; bucket: RankBucket }>();
  const add = (activityType: string, bucket: string) =>
    found.set(`${activityType}|${bucket}`, { activityType: activityType as RankedActivityType, bucket: bucket as RankBucket });

  for (const activity of rankedCardioActivities()) {
    const buckets = activity.rank.mode === "distance-ladder" ? activity.rank.categories : (["all"] as const);
    for (const bucket of buckets) add(activity.id, bucket);
  }
  const columns = (t: typeof runRanks | typeof runPrs | typeof runRankEvents) => ({
    activityType: t.activityType,
    category: t.category,
  });
  for (const table of [runRanks, runPrs, runRankEvents]) {
    for (const row of db.selectDistinct(columns(table)).from(table).where(eq(table.userId, userId)).all()) {
      add(row.activityType, row.category);
    }
  }
  return [...found.values()].sort((a, b) => `${a.activityType}|${a.bucket}`.localeCompare(`${b.activityType}|${b.bucket}`));
}

/** The rebuild leaves what is stored alone for history that it cannot judge. After a successful
 *  catalog update that is right only for an exercise that has no standards at all (a plank). An
 *  exercise that has standards, but none for this user's population, is a gap to retry later. */
function assertStandardsFor(tx: DbClient, userId: string, exerciseId: string) {
  const sex = getUserSex(tx, userId);
  const own = tx.select({ one: sql<number>`1` }).from(standards).where(and(eq(standards.exerciseId, exerciseId), eq(standards.sex, sex))).limit(1).get();
  if (own) return;
  const any = tx.select({ one: sql<number>`1` }).from(standards).where(eq(standards.exerciseId, exerciseId)).limit(1).get();
  if (!any) return;
  const logged = tx
    .select({ one: sql<number>`1` })
    .from(sets)
    .innerJoin(workoutExercises, eq(sets.workoutExerciseId, workoutExercises.id))
    .where(and(eq(sets.userId, userId), eq(workoutExercises.exerciseId, exerciseId)))
    .limit(1)
    .get();
  if (logged) throw new Error(`exercise ${exerciseId} has history but no standards for ${sex}`);
}

function assertThresholdsFor(tx: DbClient, userId: string, activityType: RankedActivityType, bucket: RankBucket) {
  const { thresholds, runs: eligible } = loadBucket(tx, userId, bucket, activityType);
  if (eligible.length > 0 && thresholds.length === 0) throw new Error(`${activityType} ${bucket} has runs but no standards`);
}

function planSteps(db: DbClient): Step[] {
  const plan: Step[] = [];
  for (const user of db.select({ id: users.id }).from(users).orderBy(users.id).all()) {
    for (const exerciseId of exerciseIdsOf(db, user.id)) {
      plan.push({
        label: `exercise ${exerciseId}`,
        userId: user.id,
        run: (tx, r) => {
          assertStandardsFor(tx, user.id, exerciseId);
          r.exercise(tx, user.id, exerciseId);
        },
      });
    }
    for (const { activityType, bucket } of bucketsOf(db, user.id)) {
      plan.push({
        label: `${activityType} ${bucket}`,
        userId: user.id,
        run: (tx, r) => {
          assertThresholdsFor(tx, user.id, activityType, bucket);
          r.runBucket(tx, user.id, activityType, bucket);
        },
      });
    }
  }
  return plan;
}

/**
 * The streak day that each finished workout counted for. The finish credits the device's day, which
 * is one day either side of the UTC date and is not stored, and no time zone is stored for the user.
 * So the candidates are the UTC date and its neighbors that hold a workout streak row, and the user's
 * usual shift (the one that matches most workouts) is the best guess for the zone. A workout with one
 * candidate owns it. Another workout, on a different UTC date, cannot take a day that is owned. What
 * stays ambiguous takes the usual shift, or else the candidate with the larger bonus.
 */
function creditedDays(
  workoutDays: Set<string>,
  dates: Set<string>,
  perWeek: number | undefined,
  finished: { id: string; endedAt: Date }[],
): { chosen: Map<string, string>; candidates: Map<string, string[]> } {
  const bonusOn = (day: string) =>
    computeConsistencyBonus(computeStreak(new Set(dates).add(day), new Date(`${day}T12:00:00Z`), perWeek).streak);
  const SHIFTS = [0, 1, -1];
  const matches = (shift: number) => finished.filter((w) => workoutDays.has(utcDateString(w.endedAt, shift))).length;
  const usual = SHIFTS.reduce((best, shift) => (matches(shift) > matches(best) ? shift : best));

  const items = finished
    .map((w) => {
      const utc = utcDateString(w.endedAt);
      const near = SHIFTS.map((shift) => ({ shift, day: utcDateString(w.endedAt, shift) })).filter((c) =>
        workoutDays.has(c.day),
      );
      return { id: w.id, utc, candidates: near.length > 0 ? near : [{ shift: 0, day: utc }] };
    })
    .sort((a, b) => a.utc.localeCompare(b.utc) || a.id.localeCompare(b.id));

  const chosen = new Map<string, string>();
  const owners = new Map<string, Set<string>>();
  const own = (day: string, utc: string) => owners.set(day, (owners.get(day) ?? new Set()).add(utc));
  for (const item of items) {
    if (item.candidates.length !== 1) continue;
    chosen.set(item.id, item.candidates[0]!.day);
    own(item.candidates[0]!.day, item.utc);
  }
  for (const item of items) {
    if (chosen.has(item.id)) continue;
    const free = item.candidates.filter((c) => ![...(owners.get(c.day) ?? [])].some((utc) => utc !== item.utc));
    const pool = free.length > 0 ? free : item.candidates;
    const usualOne = pool.find((c) => c.shift === usual);
    const day = usualOne?.day ?? pool.map((c) => c.day).reduce((a, b) => (bonusOn(b) > bonusOn(a) ? b : a));
    chosen.set(item.id, day);
    own(day, item.utc);
  }
  return { chosen, candidates: new Map(items.map((i) => [i.id, i.candidates.map((c) => c.day)])) };
}

/**
 * The consistency bonus of each finished workout, as the finish would compute it today: the streak
 * length as of the day the workout counted for. Frozen values from the old streak rules do not hold.
 * The day is a guess, so a stored value that the bonus of ANY candidate day explains was correct at
 * finish time and stays. Only a value that no candidate explains is rewritten, to the bonus of the
 * best guess. A workout that stores no bonus (NULL) stays NULL, because totals treat it as 0 and the recalculation
 * must not award XP that was never given. Returns the number of workouts whose stored bonus changed.
 * The variety bonus did not change rules and stays frozen.
 */
export function recalculateConsistencyBonuses(tx: DbClient, userId: string): number {
  const dates = findAllStreakDates(tx, userId);
  const workoutDays = new Set(
    tx
      .select({ date: streaks.date })
      .from(streaks)
      .where(and(eq(streaks.userId, userId), eq(streaks.kind, "workout")))
      .all()
      .map((row) => row.date),
  );
  const perWeek = readJsonSetting<{ workoutsPerWeek?: number }>(tx, userId, "profile")?.workoutsPerWeek;
  const finished = tx
    .select({ id: workouts.id, endedAt: workouts.endedAt, bonus: workouts.consistencyBonusXp })
    .from(workouts)
    .where(and(eq(workouts.userId, userId), isNotNull(workouts.endedAt)))
    .all()
    .map((w) => ({ ...w, endedAt: w.endedAt! }));
  const { chosen: days, candidates } = creditedDays(workoutDays, dates, perWeek, finished);
  const bonusOn = (day: string) =>
    computeConsistencyBonus(computeStreak(new Set(dates).add(day), new Date(`${day}T12:00:00Z`), perWeek).streak);

  let changed = 0;
  for (const workout of finished) {
    if (workout.bonus === null) continue;
    // The finish credits its day before it counts the streak, which bonusOn does too.
    if ((candidates.get(workout.id) ?? []).some((day) => Math.abs(bonusOn(day) - workout.bonus!) < 1e-9)) continue;
    const bonus = bonusOn(days.get(workout.id)!);
    tx.update(workouts).set({ consistencyBonusXp: bonus }).where(and(eq(workouts.id, workout.id), eq(workouts.userId, userId))).run();
    changed++;
  }
  return changed;
}

/**
 * Recalculates the stored ranks, records and consistency bonuses of every user once. Never throws:
 * a failure is logged and the next start tries again.
 */
export async function rebuildAllHistory(db: LiftrDb, options: RebuildOptions): Promise<RebuildOutcome> {
  const { dbPath, log, force = false } = options;
  const now = options.now ?? (() => new Date());
  const pause = options.yieldToEventLoop ?? turnOfEventLoop;
  const backup = options.backup ?? backupInChild;
  const rebuilders: Rebuilders = {
    exercise: rebuildExerciseInTransaction,
    runBucket: rebuildRunBucketInTransaction,
    ...options.rebuilders,
  };
  const lease: Lease = { db, owner: randomUUID(), stopped: false };

  try {
    if (!force && storedMeta(db, RULES_VERSION_KEY) === RULES_VERSION) return { status: "current" };
    const busy = db.transaction(
      (tx) => {
        const current = leaseHolder(tx);
        if (current && current.holder !== lease.owner && current.expires > now().getTime()) return current;
        renewClaim(tx, lease, now());
        return null;
      },
      { behavior: "immediate" },
    );
    if (busy) {
      log.info({}, "another process recalculates stored history, so this one skips it");
      return { status: "busy", retryAfterMs: Math.max(0, busy.expires - now().getTime()) + 1000 };
    }
  } catch (err) {
    log.error({ err }, "could not start the recalculation of stored history, trying again at the next start");
    return { status: "failed", failedSteps: 0, steps: 0 };
  }

  activeLease = lease;
  let heartbeat: NodeJS.Timeout | undefined;
  try {
    // The check above ran before the lease. Another process may have finished in between.
    if (!force && storedMeta(db, RULES_VERSION_KEY) === RULES_VERSION) return { status: "current" };

    if (!holdsHistory(db)) {
      db.transaction(
        (tx) => {
          renewClaim(tx, lease, now());
          setMeta(tx, RULES_VERSION_KEY, RULES_VERSION);
        },
        { behavior: "immediate" },
      );
      log.info({}, "no stored history to recalculate");
      return { status: "current" };
    }

    // The new standards decide the ranks. Without a confirmed catalog update they may be the old ones.
    if (!force && storedMeta(db, CATALOG_CURRENT_KEY) !== "1") {
      log.warn({}, "the catalog update of this version is not confirmed, so stored history is not recalculated until the next start");
      return { status: "catalog_pending" };
    }

    const folder = path.join(path.dirname(dbPath), "backups");
    const stamp = now().toISOString().replaceAll(":", "-");
    const backupPath = path.join(folder, `liftr-before-recalculation-${stamp}.db`);
    // A copy of a large file takes a while, and the lease must not expire under it.
    heartbeat = setInterval(() => {
      try {
        db.transaction((tx) => renewClaim(tx, lease, now()), { behavior: "immediate" });
      } catch {
        // The next step reports a lost lease.
      }
    }, LEASE_HEARTBEAT_MS);
    heartbeat.unref();
    try {
      pruneRecalculationBackups(folder);
      await backup(dbPath, backupPath);
    } catch (err) {
      removeCopy(backupPath);
      const error = err instanceof Error ? err.message : String(err);
      log.error({ err, backupPath }, "no usable backup, so stored history is not recalculated until the next start");
      return { status: "backup_failed", error };
    } finally {
      clearInterval(heartbeat);
    }
    log.info({ backupPath }, "backed up the database before recalculating stored history");

    const plan = planSteps(db);
    let failedSteps = 0;
    for (const step of plan) {
      if (lease.stopped) break;
      try {
        db.transaction(
          (tx) => {
            renewClaim(tx, lease, now());
            step.run(tx, rebuilders);
          },
          { behavior: "immediate" },
        );
      } catch (err) {
        failedSteps++;
        log.error({ err, userId: step.userId, step: step.label }, "recalculating one part of the stored history failed");
      }
      await pause();
    }

    let bonusesChanged = 0;
    for (const { id: userId } of db.select({ id: users.id }).from(users).orderBy(users.id).all()) {
      if (lease.stopped) break;
      try {
        bonusesChanged += db.transaction(
          (tx) => {
            renewClaim(tx, lease, now());
            return recalculateConsistencyBonuses(tx, userId);
          },
          { behavior: "immediate" },
        );
      } catch (err) {
        failedSteps++;
        log.error({ err, userId }, "recalculating the consistency bonuses of one user failed");
      }
      await pause();
    }

    const steps = plan.length;
    if (failedSteps > 0 || lease.stopped) {
      log.warn({ failedSteps, steps }, "stored history was recalculated only in part, trying again at the next start");
      return { status: "failed", failedSteps: Math.max(failedSteps, 1), steps };
    }

    db.transaction(
      (tx) => {
        renewClaim(tx, lease, now());
        setMeta(tx, RULES_VERSION_KEY, RULES_VERSION);
      },
      { behavior: "immediate" },
    );
    log.info({ steps, bonusesChanged, backupPath }, "recalculated stored ranks, records and consistency bonuses");
    return { status: "done", steps, backupPath, bonusesChanged };
  } catch (err) {
    log.error({ err }, "recalculating stored history failed, trying again at the next start");
    return { status: "failed", failedSteps: 1, steps: 0 };
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    if (activeLease === lease) activeLease = null;
    try {
      db.transaction(
        (tx) => {
          if (holdsClaim(tx, lease.owner, now()) && leaseHolder(tx)?.holder === lease.owner) {
            tx.delete(appMeta).where(eq(appMeta.key, REBUILD_CLAIM_KEY)).run();
          }
        },
        { behavior: "immediate" },
      );
    } catch (err) {
      log.warn({ err }, "could not release the recalculation lease, it expires by itself");
    }
  }
}

/** Waits once for the lease of another run to expire when that run was killed. */
export async function rebuildAllHistoryWithRetry(db: LiftrDb, options: RebuildOptions): Promise<RebuildOutcome> {
  const first = await rebuildAllHistory(db, options);
  if (first.status !== "busy") return first;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, first.retryAfterMs);
    timer.unref?.();
  });
  return rebuildAllHistory(db, options);
}
