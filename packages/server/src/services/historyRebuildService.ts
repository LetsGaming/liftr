/**
 * The one-time recalculation of every user's stored ranks, records and consistency bonuses after the
 * rule fixes of rules version 2. It uses the rebuild functions of the rank services, so it derives
 * the rows from the history that exists and can lower them.
 *
 * Safety:
 * - A backup is written and opened before the first row changes.
 * - One transaction per exercise, run bucket or user. Each one is scoped by user id, so a write
 *   request between two steps sees a consistent state.
 * - The loop yields to the event loop between steps.
 * - A lease in `app_meta` keeps two processes from running it together. Every step checks the lease
 *   inside its own transaction.
 * - The version is stored only after every step succeeded. A failed run keeps the old version, so
 *   the next start tries again. Every step is idempotent.
 *
 * Stored run distances and durations are not changed.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  appMeta,
  createDb,
  prs,
  rankEvents,
  ranks,
  runPrs,
  runRankEvents,
  runRanks,
  runs,
  sets,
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
import { backupDatabase } from "../backup.js";
import type { DbClient } from "../repositories/dbClient.js";
import { findAllStreakDates } from "../repositories/streakRepository.js";
import { readJsonSetting } from "../repositories/settingsRepository.js";
import { rebuildExerciseInTransaction } from "./rankService.js";
import { rebuildRunBucketInTransaction } from "./runRankService.js";

export const RULES_VERSION_KEY = "rulesVersion";
export const RULES_VERSION = "2";
export const REBUILD_CLAIM_KEY = "rulesRebuildClaim";
const CLAIM_LEASE_MS = 5 * 60 * 1000;

export interface RebuildLog {
  info(details: object, message: string): void;
  warn(details: object, message: string): void;
  error(details: object, message: string): void;
}

export interface RebuildOptions {
  /** Path of the database file that `db` is open on. */
  dbPath: string;
  log: RebuildLog;
  /** Runs again even when the version is already stored. */
  force?: boolean;
  /** Called between two steps. Defaults to a turn of the event loop. */
  yieldToEventLoop?: () => Promise<void>;
  now?: () => Date;
  /** Replaceable so that a test can fail one step. */
  rebuilders?: Partial<Rebuilders>;
}

interface Rebuilders {
  exercise: typeof rebuildExerciseInTransaction;
  runBucket: typeof rebuildRunBucketInTransaction;
}

export type RebuildOutcome =
  | { status: "current" }
  | { status: "busy" }
  | { status: "backup_failed"; error: string }
  | { status: "failed"; failedSteps: number; steps: number }
  | { status: "done"; steps: number; backupPath: string; bonusesChanged: number };

const turnOfEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

function storedVersion(db: DbClient): string | undefined {
  return db.select().from(appMeta).where(eq(appMeta.key, RULES_VERSION_KEY)).get()?.value ?? undefined;
}

function setMeta(db: DbClient, key: string, value: string) {
  db.insert(appMeta).values({ key, value }).onConflictDoUpdate({ target: appMeta.key, set: { value } }).run();
}

/** The lease value is `<owner>|<expires at in ms>`. */
function holdsClaim(db: DbClient, owner: string, now: Date): boolean {
  const value = db.select().from(appMeta).where(eq(appMeta.key, REBUILD_CLAIM_KEY)).get()?.value;
  if (!value) return true;
  const [holder, expires] = value.split("|");
  return holder === owner || Number(expires) <= now.getTime();
}

/** Takes the lease, or renews it. Throws when another process holds an unexpired one. */
function renewClaim(db: DbClient, owner: string, now: Date) {
  if (!holdsClaim(db, owner, now)) throw new Error("another process holds the recalculation");
  setMeta(db, REBUILD_CLAIM_KEY, `${owner}|${now.getTime() + CLAIM_LEASE_MS}`);
}

function tryClaim(db: LiftrDb, owner: string, now: Date): boolean {
  try {
    db.transaction((tx) => renewClaim(tx, owner, now), { behavior: "immediate" });
    return true;
  } catch {
    return false;
  }
}

/** A new install has nothing to recalculate and nothing to lose. */
function holdsHistory(db: DbClient): boolean {
  return [workouts, runs, ranks, prs, rankEvents, runRanks, runPrs, runRankEvents].some(
    (table) => db.select({ one: sql<number>`1` }).from(table).limit(1).get() !== undefined,
  );
}

/** Opens the copy and reads from it. A file that exists is not yet a usable backup. */
function verifyBackup(backupPath: string) {
  if (!existsSync(backupPath)) throw new Error(`Backup file was not written: ${backupPath}`);
  const copy = createDb(backupPath);
  try {
    const check = copy.$client.pragma("integrity_check", { simple: true });
    if (check !== "ok") throw new Error(`Backup failed its integrity check: ${String(check)}`);
    copy.$client.prepare("SELECT count(*) FROM users").get();
  } finally {
    copy.$client.close();
  }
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

function planSteps(db: DbClient): Step[] {
  const plan: Step[] = [];
  for (const user of db.select({ id: users.id }).from(users).orderBy(users.id).all()) {
    for (const exerciseId of exerciseIdsOf(db, user.id)) {
      plan.push({
        label: `exercise ${exerciseId}`,
        userId: user.id,
        run: (tx, r) => r.exercise(tx, user.id, exerciseId),
      });
    }
    for (const { activityType, bucket } of bucketsOf(db, user.id)) {
      plan.push({
        label: `${activityType} ${bucket}`,
        userId: user.id,
        run: (tx, r) => r.runBucket(tx, user.id, activityType, bucket),
      });
    }
  }
  return plan;
}

/**
 * The consistency bonus of each finished workout, as the finish would compute it today: the streak
 * length as of the day the workout counted for. Frozen values from the old streak rules do not hold.
 * Returns the number of workouts whose stored bonus changed. The variety bonus did not change rules
 * and stays frozen.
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
    .all();

  let changed = 0;
  for (const workout of finished) {
    const endedAt = workout.endedAt!;
    // The finish may have credited the device's day, one day either side of the UTC date. That day
    // is not stored with the workout, so take the UTC date, or the neighbor that a workout credited.
    const day = [0, 1, -1].map((offset) => utcDateString(endedAt, offset)).find((d) => workoutDays.has(d)) ?? utcDateString(endedAt);
    // The finish credits its day before it counts the streak.
    const streak = computeStreak(new Set(dates).add(day), new Date(`${day}T12:00:00Z`), perWeek).streak;
    const bonus = computeConsistencyBonus(streak);
    if (bonus === workout.bonus) continue;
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
  const rebuilders: Rebuilders = {
    exercise: rebuildExerciseInTransaction,
    runBucket: rebuildRunBucketInTransaction,
    ...options.rebuilders,
  };
  const owner = randomUUID();

  try {
    if (!force && storedVersion(db) === RULES_VERSION) return { status: "current" };
    if (!tryClaim(db, owner, now())) {
      log.info({}, "another process recalculates stored history, so this one skips it");
      return { status: "busy" };
    }
  } catch (err) {
    log.error({ err }, "could not start the recalculation of stored history, trying again at the next start");
    return { status: "failed", failedSteps: 0, steps: 0 };
  }

  let outcome: RebuildOutcome | undefined;
  try {
    // The check above ran before the lease. Another process may have finished in between.
    if (!force && storedVersion(db) === RULES_VERSION) {
      outcome = { status: "current" };
      return outcome;
    }

    if (!holdsHistory(db)) {
      db.transaction(
        (tx) => {
          renewClaim(tx, owner, now());
          setMeta(tx, RULES_VERSION_KEY, RULES_VERSION);
        },
        { behavior: "immediate" },
      );
      log.info({}, "no stored history to recalculate");
      outcome = { status: "current" };
      return outcome;
    }

    const stamp = now().toISOString().replaceAll(":", "-");
    const backupPath = path.join(path.dirname(dbPath), "backups", `liftr-before-recalculation-${stamp}.db`);
    try {
      backupDatabase(dbPath, backupPath);
      verifyBackup(backupPath);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log.error({ err, backupPath }, "no usable backup, so stored history is not recalculated until the next start");
      outcome = { status: "backup_failed", error };
      return outcome;
    }
    log.info({ backupPath }, "backed up the database before recalculating stored history");

    const plan = planSteps(db);
    let failedSteps = 0;
    for (const step of plan) {
      try {
        db.transaction(
          (tx) => {
            renewClaim(tx, owner, now());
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
      try {
        bonusesChanged += db.transaction(
          (tx) => {
            renewClaim(tx, owner, now());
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
    if (failedSteps > 0) {
      log.warn({ failedSteps, steps }, "stored history was recalculated only in part, trying again at the next start");
      outcome = { status: "failed", failedSteps, steps };
      return outcome;
    }

    db.transaction(
      (tx) => {
        renewClaim(tx, owner, now());
        setMeta(tx, RULES_VERSION_KEY, RULES_VERSION);
      },
      { behavior: "immediate" },
    );
    log.info({ steps, bonusesChanged, backupPath }, "recalculated stored ranks, records and consistency bonuses");
    outcome = { status: "done", steps, backupPath, bonusesChanged };
    return outcome;
  } catch (err) {
    log.error({ err }, "recalculating stored history failed, trying again at the next start");
    outcome = { status: "failed", failedSteps: 1, steps: 0 };
    return outcome;
  } finally {
    try {
      db.transaction(
        (tx) => {
          if (holdsClaim(tx, owner, now())) tx.delete(appMeta).where(eq(appMeta.key, REBUILD_CLAIM_KEY)).run();
        },
        { behavior: "immediate" },
      );
    } catch (err) {
      log.warn({ err }, "could not release the recalculation lease, it expires by itself");
    }
  }
}
