/**
 * Drizzle schema. Routine (template) vs Workout (session) is a deliberate, load-bearing split:
 * do not collapse them. `run_points` is kept in full per point (never compressed to a polyline
 * blob) because it is what makes run replay possible. Every derived/cache table (`ranks`, `prs`,
 * streak state) must be reconstructible from the raw tables below via a `recompute` pass.
 */
import { relations, sql } from "drizzle-orm";
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

const id = () =>
  text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID());

const createdAt = () =>
  integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .default(sql`(unixepoch('subsec') * 1000)`);

// ---------------------------------------------------------------------------
// Users (multi-user hardening groundwork, see docs/adr/0006-multi-user-hardening.md)
// ---------------------------------------------------------------------------

/** The single seeded owner, created by the initial migration. Deterministic (not
 *  `crypto.randomUUID()`) so every fresh db, including every in-memory test db (which runs the
 *  same migration), gets a known user id for free, and so the migration's seed INSERT can be
 *  plain static SQL. `passwordHash` starts `NULL` on this row until first-run setup sets it
 *  (see `routes/auth.ts`'s `/api/auth/setup`), which is what makes a fresh install report
 *  `needsSetup: true`. */
export const OWNER_USER_ID = "00000000-0000-4000-8000-000000000001";

export const users = sqliteTable(
  "users",
  {
    id: id(),
    /** Login handle, distinct from `name` (the display name shown in the UI). Lowercase-only,
     *  enforced by the route layer's validation, not a DB-level CHECK. */
    username: text("username").notNull(),
    /** `salt:hash` hex, both scrypt-derived. Null until first-run setup (the owner) or invite
     *  redemption (a member) sets it: a user row can briefly exist without a usable password
     *  mid-invite-flow. */
    passwordHash: text("password_hash"),
    name: text("name").notNull(),
    role: text("role", { enum: ["owner", "member"] }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("users_username_idx").on(t.username)],
);

export const sessions = sqliteTable(
  "sessions",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** SHA-256 hex digest of the bearer token: the raw token is never stored, only ever held
     *  by the client and hashed on arrival to look this row up. */
    tokenHash: text("token_hash").notNull(),
    createdAt: createdAt(),
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch('subsec') * 1000)`),
    /** Idle (sliding-window) expiry: set to `now + SESSION_IDLE_TTL_MS` at creation
     *  (authRepository.ts's `createSession`) and renewed to the same offset on every authenticated
     *  request (`touchSession`, same UPDATE that already writes `lastUsedAt` per request, so renewing
     *  here costs nothing extra and isn't throttled), but never past `absoluteExpiresAt`.
     *  `requireAuth` rejects a request once this has passed. Without this an idle-but-leaked token
     *  stayed valid forever; a self-hosted household app still wants *some* bound on that window,
     *  not just an explicit logout. */
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    /** Hard ceiling, set once at creation and never renewed by `touchSession`; bounds how long a
     *  token stays valid even under continuous active use, so a stolen-but-actively-used token
     *  can't ride the sliding `expiresAt` window forever. The default is a fixed timestamp (~90
     *  days past when this migration was authored, matching `SESSION_ABSOLUTE_TTL_MS`) rather
     *  than a computed `now + ...` expression: SQLite's `ALTER TABLE ADD COLUMN` rejects a
     *  non-constant default outright ("Cannot add a column with non-constant default"), so this
     *  can only be a literal. It only ever applies to the migration's one-time backfill of
     *  sessions that existed before this column did (a grace window, not a precise expiry), since
     *  every session created afterward gets an exact value from `createSession`, never this
     *  default. */
    absoluteExpiresAt: integer("absolute_expires_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`1797500898825`),
    /** Raw `User-Agent` header at session creation, for the "Aktive Sitzungen" device list in the
     *  Profil page, display only (e.g. "Chrome · Windows"), never compared during auth. Null for
     *  sessions created before this column existed, or a request with no header. */
    userAgent: text("user_agent"),
  },
  (t) => [uniqueIndex("sessions_token_hash_idx").on(t.tokenHash)],
);

export const inviteCodes = sqliteTable(
  "invite_codes",
  {
    id: id(),
    /** Stored uppercase; redemption normalizes the submitted code to uppercase before lookup. */
    code: text("code").notNull(),
    createdByUserId: text("created_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    /** Null until redeemed. Set to null again when that user is deleted, so it cannot tell
     *  whether a code is spent: `usedAt` does. */
    usedByUserId: text("used_by_user_id").references(() => users.id, { onDelete: "set null" }),
    /** Null until redeemed, and never cleared. A code is single-use: redemption is one conditional
     *  update that needs this and `usedByUserId` to be null. Codes redeemed before this column
     *  existed have only `usedByUserId`, which still marks them spent while their user exists. */
    usedAt: integer("used_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("invite_codes_code_idx").on(t.code)],
);

/** A capped ring buffer (see `pruneErrorLogs` in errorLogRepository.ts, called after every
 *  insert) of unexpected-error occurrences: mirrors what app.ts's error handler already logs via
 *  pino, so the owner can see "has this broken recently" from the app itself, no server/log access
 *  needed. Not user-attributed (see lib/errorReporting.ts's `ErrorReporter` interface): an
 *  unexpected error can happen before a user is resolved, and attribution isn't the point here;
 *  "did this happen and how often" is. */
export const errorLogs = sqliteTable(
  "error_logs",
  {
    id: id(),
    occurredAt: integer("occurred_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch('subsec') * 1000)`),
    method: text("method").notNull(),
    url: text("url").notNull(),
    statusCode: integer("status_code").notNull(),
    message: text("message").notNull(),
    stack: text("stack"),
  },
  (t) => [index("error_logs_occurred_at_idx").on(t.occurredAt)],
);

/** Every per-user table's owner column. It has no default on purpose: an insert that does not name
 *  its owner must fail instead of writing into somebody's account. */
const userId = () =>
  text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" });

/** Facts about this installation as a whole, such as which catalog version it holds. */
/** `app_meta` key that the server start (bootstrap) sets to "1" when the installed catalog is the
 *  one that this version ships, and to "0" when its update failed. */
export const CATALOG_CURRENT_KEY = "catalogCurrent";

/** `app_meta` key that every bootstrap rewrites with the seed steps still pending at its end: a comma
 *  list of step names, empty when none. It reflects the last start, not the present. */
export const SEED_PENDING_KEY = "seedPending";

export const appMeta = sqliteTable("app_meta", {
  key: text("key").primaryKey(),
  value: text("value"),
});

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

export const muscles = sqliteTable("muscles", {
  id: id(),
  slug: text("slug").notNull().unique(),
  /** Maps to the mockup's SVG region classes, e.g. mb-lat, mb-trap, ms-bi. */
  svgRegionKey: text("svg_region_key").notNull(),
});

export const exercises = sqliteTable("exercises", {
  id: id(),
  slug: text("slug").notNull().unique(),
  /** Literal display name, set only for custom (user-created) exercises. Null for catalog
   *  exercises, which resolve their name via i18n lookup keyed on `slug`
   *  (`packages/client/src/composables/useExerciseName.ts`: locales/exercises.de.json's
   *  `exercise.${slug}.name`, falling back to the raw slug if even that's missing). Replaces the
   *  former `nameKey` column, which was dead data end-to-end: no display code ever read it, for
   *  either custom or catalog exercises; resolution always went through `slug`. */
  name: text("name"),
  equipment: text("equipment"),
  /** JSON-encoded EquipmentRequirement[] (@liftr/shared): the full physical requirement list
   *  (e.g. bench-press: barbell + plates + bench), distinct from `equipment` above which is
   *  just the one primary/icon-driving item. Both write paths (catalog ingest, custom-exercise
   *  creation) always compute and store a real array; it defaults to `'[]'` rather than being
   *  nullable, so callers never need a null case for "no requirements known". */
  requiredEquipment: text("required_equipment").notNull().default("[]"),
  /** push | pull | squat | hinge | carry | isolation-*, what synthetic derivation joins on. */
  movementPattern: text("movement_pattern").notNull(),
  isBodyweight: integer("is_bodyweight", { mode: "boolean" }).notNull().default(false),
  isCustom: integer("is_custom", { mode: "boolean" }).notNull().default(false),
  /** Multi-user hardening groundwork: null for every catalog exercise (ingested or seeded); set
   *  to the creator's id for a custom (`isCustom`) exercise. NOT currently used to scope
   *  visibility: custom exercises stay in the shared catalog, visible to every user, for this
   *  pass (see docs/adr/0006-multi-user-hardening.md's "accepted limitation": two users picking
   *  the same natural slug for a custom exercise collide on `exercises.slug`'s global
   *  uniqueness). This column exists now so scoping custom-exercise visibility per creator later
   *  is a query change, not another schema migration. */
  createdByUserId: text("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
  /** wger CC-BY-SA attribution string, required for the attributions page. */
  sourceAttribution: text("source_attribution"),
  demoStartImage: text("demo_start_image"),
  demoEndImage: text("demo_end_image"),
  howToKey: text("how_to_key"),
  /** bodyweight-load leverage factor (push-up ~0.64, pull-up 1.0); null for loaded lifts. */
  bodyweightLeverage: real("bodyweight_leverage"),
  createdAt: createdAt(),
});

export const exerciseMuscles = sqliteTable(
  "exercise_muscles",
  {
    exerciseId: text("exercise_id")
      .notNull()
      .references(() => exercises.id, { onDelete: "cascade" }),
    muscleId: text("muscle_id")
      .notNull()
      .references(() => muscles.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["primary", "secondary"] }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.exerciseId, t.muscleId] })],
);

// ---------------------------------------------------------------------------
// Routines (templates) vs Workouts (logged sessions)
// ---------------------------------------------------------------------------

export const routines = sqliteTable("routines", {
  id: id(),
  userId: userId(),
  name: text("name").notNull(),
  orderIndex: integer("order_index").notNull().default(0),
  archivedAt: integer("archived_at", { mode: "timestamp_ms" }),
  createdAt: createdAt(),
});

export const routineExercises = sqliteTable(
  "routine_exercises",
  {
    id: id(),
    routineId: text("routine_id")
      .notNull()
      .references(() => routines.id, { onDelete: "cascade" }),
    exerciseId: text("exercise_id")
      .notNull()
      .references(() => exercises.id, { onDelete: "restrict" }),
    orderIndex: integer("order_index").notNull().default(0),
    /** JSON-encoded {reps, weightKg}[], one target per set (e.g. a 10/8/6 pyramid, optionally
     *  with a weight target per set too), same JSON-text-column convention as
     *  mesocycles.weekPercents. Set *count* is this array's length; there is deliberately no
     *  separate count column to keep in sync. weightKg is nullable: null means "no weight
     *  target for this set" (plain bodyweight, push-ups, pull-ups) as opposed to `0`, which
     *  means "tracked, currently no added weight" (e.g. weighted dips before you've added a
     *  plate); that distinction is what drives whether SetEntry.vue shows a weight stepper
     *  at all during logging. Replaced the earlier reps-only targetRepsPerSet: number[] (no
     *  way to plan a weight target, or "extra kg" for a bodyweight movement, at all). */
    // Must stay in sync with @liftr/shared's DEFAULT_TARGET_SETS (workout/setKind.ts): a SQL
    // column default can't reference a JS import, so this literal is hand-duplicated from there.
    targetSets: text("target_sets_json").notNull().default('[{"reps":8,"weightKg":null},{"reps":8,"weightKg":null},{"reps":8,"weightKg":null}]'),
    /** nullable now so superset/circuit grouping isn't a later migration. */
    supersetGroup: integer("superset_group"),
    /** Lets rest time be tuned per set and per exercise (e.g. 30s between pushup sets, then 3
     *  minutes before the next exercise). Both nullable: null means "use RestTimer's built-in 90s default",
     *  same fallback behaviour a routine had before either column existed, so old rows and rows
     *  that never touch the rest-time UI stay exactly as before. */
    restBetweenSetsSeconds: integer("rest_between_sets_seconds"),
    restAfterExerciseSeconds: integer("rest_after_exercise_seconds"),
  },
  (t) => [index("routine_exercises_routine_idx").on(t.routineId)],
);

/**
 * Periodization / mesocycle: at most one active cycle per routine. `weekPercents`
 * is a JSON-encoded number[] (generated once by @liftr/shared's generateMesocycleWeekPercents,
 * not hand-edited per week); storing the whole curve rather than recomputing it lets the
 * built-in ramp/deload shape change in code later without silently reshaping a cycle already
 * in progress.
 */
export const mesocycles = sqliteTable("mesocycles", {
  id: id(),
  routineId: text("routine_id")
    .notNull()
    .unique()
    .references(() => routines.id, { onDelete: "cascade" }),
  totalWeeks: integer("total_weeks").notNull(),
  currentWeek: integer("current_week").notNull().default(1),
  weekPercents: text("week_percents").notNull(),
  createdAt: createdAt(),
});

export const workouts = sqliteTable(
  "workouts",
  {
    id: id(),
    userId: userId(),
    routineId: text("routine_id").references(() => routines.id, { onDelete: "set null" }),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
    endedAt: integer("ended_at", { mode: "timestamp_ms" }),
    pausedSeconds: integer("paused_seconds").notNull().default(0),
    /** Plausibility gate multiplier, computed once at finish-workout time from
     *  session pace / improbable-jump / unrealistic-value checks (see @liftr/shared's
     *  plausibility.ts). Null until the workout finishes (matches endedAt's own nullability);
     *  application code treats a null/missing value as 1 (fully plausible) rather than using a SQL
     *  default, since a workout with no endedAt has no plausibility verdict yet either. */
    plausibilityMultiplier: real("plausibility_multiplier"),
    /** The session's consistency and variety XP bonuses, computed once at finish-workout time
     *  (same nullable/frozen-at-finish convention as plausibilityMultiplier above, since both depend
     *  on that session's temporal context: the streak-as-of-that-date, the previous session's
     *  muscle set, which is awkward/expensive to re-derive on every read). Null until the workout
     *  finishes; application code treats null as 0 when summing into a user's total XP. No backfill
     *  for pre-existing rows: pre-v1, no production data to preserve. */
    consistencyBonusXp: real("consistency_bonus_xp"),
    varietyBonusXp: real("variety_bonus_xp"),
    notes: text("notes"),
    clientId: text("client_id").notNull(), // offline-sync idempotency key, unique per user (below)

  },
  (t) => [uniqueIndex("workouts_user_client_idx").on(t.userId, t.clientId)],
);

export const workoutExercises = sqliteTable(
  "workout_exercises",
  {
    id: id(),
    workoutId: text("workout_id")
      .notNull()
      .references(() => workouts.id, { onDelete: "cascade" }),
    exerciseId: text("exercise_id")
      .notNull()
      .references(() => exercises.id, { onDelete: "restrict" }),
    orderIndex: integer("order_index").notNull().default(0),
  },
  (t) => [index("workout_exercises_workout_idx").on(t.workoutId), index("workout_exercises_exercise_idx").on(t.exerciseId)],
);

export const sets = sqliteTable(
  "sets",
  {
    id: id(),
    /** Denormalized from `workoutExerciseId -> workoutExercises -> workouts.userId`. This is a
     *  deliberate exception to "children inherit ownership via their parent", written by exactly
     *  one function (`insertSet`) in lockstep with the parent, same precedent as this table's own
     *  `isWarmup`/`kind` pair below. `sets` is the join target of ~8 ownership-sensitive queries
     *  across six repository files (rank resolution, XP, history, export, muscle training log,
     *  "last performed" lookups) that would otherwise each need their own two-hop join with no
     *  compiler-enforced guarantee it's present: a forgotten join here is a silent cross-user
     *  data leak. See docs/adr/0006-multi-user-hardening.md. */
    userId: userId(),
    workoutExerciseId: text("workout_exercise_id")
      .notNull()
      .references(() => workoutExercises.id, { onDelete: "cascade" }),
    setIndex: integer("set_index").notNull(),
    weightKg: real("weight_kg"), // null for pure rep-based bodyweight sets
    reps: integer("reps").notNull(),
    rpe: real("rpe"),
    /** Kept alongside `kind` (not derived on read) because every rank/XP/history query already
     *  filters on this exact boolean column; replacing it with `kind = 'warmup'` everywhere
     *  would touch rankEngine.ts, routes/xp.ts, routes/history.ts, routes/export.ts, and every
     *  client store that reads it. Always written in lockstep with `kind` at insert time
     *  (routes/sync.ts derives it from `kind`, single source of truth there), never
     *  independently, so the two can't drift even though both exist. */
    isWarmup: integer("is_warmup", { mode: "boolean" }).notNull().default(false),
    /** Set classification: purely descriptive metadata layered on top of the existing warmup/working split above. Doesn't
     *  change what counts toward rank/XP (still governed by isWarmup alone, as before this
     *  column existed): a drop-set or a partially-failed set still represents real effort at a
     *  real weight, same as any other working set. */
    kind: text("kind", { enum: ["normal", "warmup", "failure", "dropset"] }).notNull().default("normal"),
    notes: text("notes"),
    loggedAt: integer("logged_at", { mode: "timestamp_ms" }).notNull(),
    /** offline write-queue idempotency key: POST /api/sync dedupes on this, unique
     *  per user (below). */
    clientId: text("client_id").notNull(),
  },
  (t) => [
    index("sets_workout_exercise_idx").on(t.workoutExerciseId),
    uniqueIndex("sets_user_client_idx").on(t.userId, t.clientId),
  ],
);

/**
 * A set that the user took back (sync item delete_set). A log_set of the same client id that
 * arrives later (a stalled request, an older batch of a second tab) must not bring the set back,
 * so applyLogSet looks here first. Kept with the workout: deleting the workout or the user
 * deletes the marks. The key is the set's client id, which is unique per user (sets_user_client_idx).
 */
export const deletedSets = sqliteTable(
  "deleted_sets",
  {
    userId: userId(),
    workoutId: text("workout_id")
      .notNull()
      .references(() => workouts.id, { onDelete: "cascade" }),
    setClientId: text("set_client_id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [primaryKey({ columns: [t.userId, t.setClientId] })],
);

export const bodyweightLogs = sqliteTable(
  "bodyweight_logs",
  {
    id: id(),
    userId: userId(),
    date: text("date").notNull(), // YYYY-MM-DD
    weightKg: real("weight_kg").notNull(),
  },
  // Not unique: the upsert is select-then-write without a transaction, so existing databases can
  // hold several rows for one day. A unique index would fail the migration on those.
  (t) => [index("bodyweight_logs_user_date_idx").on(t.userId, t.date)],
);

// ---------------------------------------------------------------------------
// Rank engine
// ---------------------------------------------------------------------------

export const standards = sqliteTable(
  "standards",
  {
    id: id(),
    exerciseId: text("exercise_id")
      .notNull()
      .references(() => exercises.id, { onDelete: "cascade" }),
    sex: text("sex", { enum: ["male", "female"] }).notNull().default("male"),
    metric: text("metric", { enum: ["load_ratio", "reps"] }).notNull(),
    tier: text("tier", { enum: ["initiate", "apprentice", "trainee", "athlete", "lifter", "advanced", "elite", "expert", "apex"] }).notNull(),
    division: integer("division").notNull(), // N (weakest) down to 1 (strongest), N = TIER_DIVISION_COUNT[tier]
    threshold: real("threshold").notNull(),
    trust: text("trust", { enum: ["real", "derived", "synthetic"] }).notNull(),
  },
  (t) => [index("standards_exercise_idx").on(t.exerciseId)],
);

/** Derived cache, always rebuildable from sets + standards via `pnpm recompute`. Primary key is
 *  composite `(userId, exerciseId)`; it was bare `exerciseId` before multi-user hardening (one
 *  rank row per exercise, globally). Each user now gets their own resolved rank per exercise. */
export const ranks = sqliteTable(
  "ranks",
  {
    userId: userId(),
    exerciseId: text("exercise_id")
      .notNull()
      .references(() => exercises.id, { onDelete: "cascade" }),
    tier: text("tier", { enum: ["initiate", "apprentice", "trainee", "athlete", "lifter", "advanced", "elite", "expert", "apex"] }).notNull(),
    division: integer("division").notNull(),
    lp: real("lp").notNull(),
    e1rm: real("e1rm").notNull(),
    trust: text("trust", { enum: ["real", "derived", "synthetic"] }).notNull(),
    nextTargetWeightKg: real("next_target_weight_kg"),
    nextTargetReps: integer("next_target_reps"),
    computedAt: integer("computed_at", { mode: "timestamp_ms" }).notNull(),
    /** The last training that the row accounts for. `tier`/`division`/`lp` are the band at that
     *  moment: decay since then is applied when the row is read, never stored. Null only on a row
     *  from before this column, until the server dates it at start. */
    lastTrainedAt: integer("last_trained_at", { mode: "timestamp_ms" }),
    /** Ratchet-only "best ever" snapshot, locked in the moment it's
     *  achieved and never recomputed retroactively (e.g. against today's bodyweight). Nullable:
     *  existing rows are backfilled to `peak* = current *` on their first post-migration
     *  recompute (see `recomputeRankForExercise`), not by the migration itself. */
    peakTier: text("peak_tier", { enum: ["initiate", "apprentice", "trainee", "athlete", "lifter", "advanced", "elite", "expert", "apex"] }),
    peakDivision: integer("peak_division"),
    peakLp: real("peak_lp"),
    peakE1rm: real("peak_e1rm"),
    peakAchievedAt: integer("peak_achieved_at", { mode: "timestamp_ms" }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.exerciseId] })],
);

export const prs = sqliteTable(
  "prs",
  {
    id: id(),
    userId: userId(),
    exerciseId: text("exercise_id")
      .notNull()
      .references(() => exercises.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["e1rm", "weight", "reps", "volume"] }).notNull(),
    value: real("value").notNull(),
    setId: text("set_id").references(() => sets.id, { onDelete: "set null" }),
    achievedAt: integer("achieved_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("prs_exercise_idx").on(t.exerciseId), index("prs_set_idx").on(t.setId)],
);

/** Append-only history of every rank-up: a read-only log of an event
 *  `ranks` (the derived single-row-per-exercise cache above) already detects, not a new reward
 *  mechanic. Shape copied verbatim from `prs` above. */
export const rankEvents = sqliteTable(
  "rank_events",
  {
    id: id(),
    userId: userId(),
    exerciseId: text("exercise_id")
      .notNull()
      .references(() => exercises.id, { onDelete: "cascade" }),
    tier: text("tier", { enum: ["initiate", "apprentice", "trainee", "athlete", "lifter", "advanced", "elite", "expert", "apex"] }).notNull(),
    division: integer("division").notNull(),
    occurredAt: integer("occurred_at", { mode: "timestamp_ms" }).notNull(),
    /** Null when the workout that produced this
     *  rank-up was fully plausible, otherwise the same reason plausibility.ts attached to that
     *  workout. Lets the weekday aggregation (rankService.ts's computeRankEventsByWeekday) and
     *  RankUpCalendar.vue mute a flagged-but-still-peak-eligible rank-up's dot instead of
     *  rendering it identically to a genuine one. `ranks`/`rankedUp` itself was already gated
     *  by PEAK_ELIGIBILITY_FLOOR (0.3), which is looser than plausibility.ts's own floor (0.05)
     *  and reason-setting threshold (any detected severity at all), so a moderately-flagged
     *  session can genuinely advance peak and still deserve a muted dot, not an omitted one. */
    plausibilityReason: text("plausibility_reason", { enum: ["pace", "improbable_jump", "exceeds_ceiling"] }),
  },
  (t) => [index("rank_events_exercise_idx").on(t.exerciseId)],
);

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

export const runs = sqliteTable(
  "runs",
  {
    id: id(),
    userId: userId(),
    source: text("source", { enum: ["gpx", "fit", "manual", "healthconnect"] }).notNull(),
    /** Cardio modality. "run"/"walk" each get their own parallel rank ladder (own standards rows,
     *  own run_ranks rows, own overall aggregate); "other" (bike, row, swim, ...) earns XP +
     *  streak credit only, no rank/PR, since there's no honest standards data to rank it
     *  against. Defaulted to "run" so the ADD COLUMN migration backfills every pre-existing row
     *  correctly: every run logged before this column existed was, by construction, a run. */
    activityType: text("activity_type", { enum: ["run", "walk", "hike", "other"] }).notNull().default("run"),
    name: text("name"),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
    distanceM: real("distance_m").notNull(),
    durationS: real("duration_s").notNull(),
    avgPaceSPerKm: real("avg_pace_s_per_km"),
    avgHr: real("avg_hr"),
    elevationGainM: real("elevation_gain_m"),
    /** Set when this run was logged from a saved planned route's quick-start hand-off (see
     *  useStartPlannedRoute.ts). Archiving/deleting the route never breaks this run's history,
     *  a literal mirror of workouts.routineId's onDelete behavior. */
    plannedRouteId: text("planned_route_id").references(() => plannedRoutes.id, { onDelete: "set null" }),
    /** Plausibility gate multiplier for a GPS-tracked run's pace/consistency checks, computed
     *  once when that gate runs (Task 4/7), mirroring workouts.plausibilityMultiplier's
     *  frozen-at-write-time/nullable convention. Always null for a manual run (`source: "manual"`),
     *  which has no GPS trace to gate on. */
    plausibilityMultiplier: real("plausibility_multiplier"),
    clientId: text("client_id").notNull(), // unique per user (below)
  },
  (t) => [uniqueIndex("runs_user_client_idx").on(t.userId, t.clientId)],
);

/** The replay-enabling table: never discard points after computing the summary. */
export const runPoints = sqliteTable(
  "run_points",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    idx: integer("idx").notNull(),
    t: integer("t", { mode: "timestamp_ms" }).notNull(),
    lat: real("lat").notNull(),
    lon: real("lon").notNull(),
    ele: real("ele"),
    hr: integer("hr"),
    cadence: integer("cadence"),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.idx] }),
    index("run_points_run_idx").on(t.runId),
  ],
);

// ---------------------------------------------------------------------------
// Planned routes ("Strecken"): pre-planned, re-runnable routes.
// ---------------------------------------------------------------------------

export const plannedRoutes = sqliteTable("planned_routes", {
  id: id(),
  userId: userId(),
  name: text("name").notNull(),
  orderIndex: integer("order_index").notNull().default(0),
  /** JSON-encoded {lat,lon}[]: the user-placed waypoints, distinct from the (much denser)
   *  road-snapped geometry stored in plannedRoutePoints below. Same JSON-text-column convention
   *  as routineExercises.targetSets. */
  waypoints: text("waypoints_json").notNull(),
  distanceM: real("distance_m").notNull(),
  elevationGainM: real("elevation_gain_m"),
  /** "ors" when the last (re)compute got a real road-snapped geometry + elevation from
   *  OpenRouteService; "straight" when it fell back to a straight line between waypoints (ORS
   *  unset/unavailable): drives the "≈"/"Höhe unbekannt" honesty marker in the UI. */
  geometrySource: text("geometry_source", { enum: ["ors", "straight"] }).notNull(),
  computedAt: integer("computed_at", { mode: "timestamp_ms" }).notNull(),
  archivedAt: integer("archived_at", { mode: "timestamp_ms" }),
  createdAt: createdAt(),
});

/** The road-snapped (or straight-line-fallback) geometry for a planned route: mirrors
 *  run_points: never compressed to a polyline blob, kept as a full ordered point array so the
 *  map renders the exact line the server computed. No userId of its own (child-via-parent, like
 *  run_points). */
export const plannedRoutePoints = sqliteTable(
  "planned_route_points",
  {
    routeId: text("route_id")
      .notNull()
      .references(() => plannedRoutes.id, { onDelete: "cascade" }),
    idx: integer("idx").notNull(),
    lat: real("lat").notNull(),
    lon: real("lon").notNull(),
    ele: real("ele"),
  },
  (t) => [
    primaryKey({ columns: [t.routeId, t.idx] }),
    index("planned_route_points_route_idx").on(t.routeId),
  ],
);

// ---------------------------------------------------------------------------
// Running rank engine: mirrors standards/ranks/prs/rankEvents above, one set per run
// category instead of per exercise. The category tuple is inlined at each column definition
// (not imported from @liftr/shared's RUN_CATEGORIES) to match how tier/peakTier above always
// inline TIERS's literal 9-tuple rather than importing it.
// ---------------------------------------------------------------------------

export const runStandards = sqliteTable(
  "run_standards",
  {
    id: id(),
    /** Narrower than runs.activityType: "other" has no standards data and can never reach this
     *  table; the type system enforces it via @liftr/shared's RankedActivityType. */
    activityType: text("activity_type", { enum: ["run", "walk", "hike"] }).notNull().default("run"),
    category: text("category", { enum: ["mile", "5k", "10k", "half_marathon", "marathon", "all"] }).notNull(),
    sex: text("sex", { enum: ["male", "female"] }).notNull(),
    tier: text("tier", { enum: ["initiate", "apprentice", "trainee", "athlete", "lifter", "advanced", "elite", "expert", "apex"] }).notNull(),
    division: integer("division").notNull(), // N (weakest) down to 1 (strongest), N = TIER_DIVISION_COUNT[tier]
    threshold: real("threshold").notNull(), // m/s
    trust: text("trust", { enum: ["real", "derived", "synthetic"] }).notNull(),
  },
  (t) => [
    uniqueIndex("run_standards_activity_category_sex_tier_division_idx").on(
      t.activityType,
      t.category,
      t.sex,
      t.tier,
      t.division,
    ),
  ],
);

/** Derived cache, always rebuildable from runs + runStandards. Composite primary key
 *  `(userId, category)`: one resolved rank row per running category per user, same shape as
 *  `ranks`'s `(userId, exerciseId)` above. */
export const runRanks = sqliteTable(
  "run_ranks",
  {
    userId: userId(),
    activityType: text("activity_type", { enum: ["run", "walk", "hike"] }).notNull().default("run"),
    category: text("category", { enum: ["mile", "5k", "10k", "half_marathon", "marathon", "all"] }).notNull(),
    tier: text("tier", { enum: ["initiate", "apprentice", "trainee", "athlete", "lifter", "advanced", "elite", "expert", "apex"] }).notNull(),
    division: integer("division").notNull(),
    lp: real("lp").notNull(),
    bestSpeedMps: real("best_speed_mps"),
    trust: text("trust", { enum: ["real", "derived", "synthetic"] }),
    nextTargetSpeedMps: real("next_target_speed_mps"),
    computedAt: integer("computed_at", { mode: "timestamp_ms" }).notNull(),
    /** Same meaning as `ranks.lastTrainedAt`. */
    lastTrainedAt: integer("last_trained_at", { mode: "timestamp_ms" }),
    /** Ratchet-only "best ever" snapshot, same semantics as ranks.peak* above: locked in the
     *  moment it's achieved and never recomputed retroactively. */
    peakTier: text("peak_tier", { enum: ["initiate", "apprentice", "trainee", "athlete", "lifter", "advanced", "elite", "expert", "apex"] }),
    peakDivision: integer("peak_division"),
    peakLp: real("peak_lp"),
    peakSpeedMps: real("peak_speed_mps"),
    peakAchievedAt: integer("peak_achieved_at", { mode: "timestamp_ms" }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.activityType, t.category] })],
);

/** Append-only history of every running rank-up: shape copied verbatim from `rankEvents`
 *  above, category in place of exerciseId. */
export const runRankEvents = sqliteTable(
  "run_rank_events",
  {
    id: id(),
    userId: userId(),
    activityType: text("activity_type", { enum: ["run", "walk", "hike"] }).notNull().default("run"),
    category: text("category", { enum: ["mile", "5k", "10k", "half_marathon", "marathon", "all"] }).notNull(),
    tier: text("tier", { enum: ["initiate", "apprentice", "trainee", "athlete", "lifter", "advanced", "elite", "expert", "apex"] }).notNull(),
    division: integer("division").notNull(),
    occurredAt: integer("occurred_at", { mode: "timestamp_ms" }).notNull(),
    /** Same semantics as rankEvents.plausibilityReason above, but for the run-specific plausibility
     *  gate (`computeRunPlausibility`, Task 4/7/8): a different reason vocabulary than the
     *  workout gate's ("pace"/"improbable_jump"/"exceeds_ceiling"), since a run has no per-set pace
     *  or improbable-jump check; it has its own sustained-speed and distance-mismatch checks
     *  instead. No CHECK constraint at the SQL level either way (sqlite-core's `enum` option is
     *  TS-only), so this column fix needs no migration. */
    plausibilityReason: text("plausibility_reason", { enum: ["sustained_speed", "distance_mismatch"] }),
  },
  (t) => [index("run_rank_events_activity_category_idx").on(t.activityType, t.category)],
);

export const runPrs = sqliteTable(
  "run_prs",
  {
    id: id(),
    userId: userId(),
    activityType: text("activity_type", { enum: ["run", "walk", "hike"] }).notNull().default("run"),
    category: text("category", { enum: ["mile", "5k", "10k", "half_marathon", "marathon", "all"] }).notNull(),
    /** Mirrors prs.kind's e1rm/weight/reps/volume split: one row per kind so both a category's
     *  "fastest time" and "highest average speed" (same underlying number, but time is what a
     *  runner actually cares about seeing) can be queried without recomputing from value each
     *  time. Multiple historical rows are allowed per (userId, category, kind), same as `prs`:
     *  "best" is an application-level concept (findBestRunPrByKind, Task 9), not a DB constraint. */
    kind: text("kind", { enum: ["time", "speed"] }).notNull(),
    value: real("value").notNull(), // seconds for "time", m/s for "speed"
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    achievedAt: integer("achieved_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("run_prs_activity_category_idx").on(t.activityType, t.category), index("run_prs_run_idx").on(t.runId)],
);

// ---------------------------------------------------------------------------
// Motivation: streaks + settings
// ---------------------------------------------------------------------------

export const streaks = sqliteTable(
  "streaks",
  {
    userId: userId(),
    date: text("date").notNull(), // YYYY-MM-DD
    kind: text("kind", { enum: ["workout", "run"] }).notNull(),
    protectionUsed: integer("protection_used", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [uniqueIndex("streaks_user_date_kind_idx").on(t.userId, t.date, t.kind)],
);

/** Composite primary key `(userId, key)`: was bare `key` before multi-user hardening (one
 *  global JSON k/v store); every settings key in use today (profile, ownedEquipment, gymSetup,
 *  defaultBodyweightKg) is genuinely per-user (sex/workoutsPerWeek drive which standards
 *  population and weekly streak allowance a user is ranked/protected against). */
export const settings = sqliteTable(
  "settings",
  {
    userId: userId(),
    key: text("key").notNull(),
    value: text("value").notNull(), // JSON-encoded
  },
  (t) => [primaryKey({ columns: [t.userId, t.key] })],
);

// ---------------------------------------------------------------------------
// Relations (drizzle relational query API: used by the server's db.query.* calls)
// ---------------------------------------------------------------------------

export const exercisesRelations = relations(exercises, ({ many }) => ({
  exerciseMuscles: many(exerciseMuscles),
}));

export const musclesRelations = relations(muscles, ({ many }) => ({
  exerciseMuscles: many(exerciseMuscles),
}));

export const exerciseMusclesRelations = relations(exerciseMuscles, ({ one }) => ({
  exercise: one(exercises, { fields: [exerciseMuscles.exerciseId], references: [exercises.id] }),
  muscle: one(muscles, { fields: [exerciseMuscles.muscleId], references: [muscles.id] }),
}));

export const routinesRelations = relations(routines, ({ many }) => ({
  routineExercises: many(routineExercises),
}));

export const routineExercisesRelations = relations(routineExercises, ({ one }) => ({
  routine: one(routines, { fields: [routineExercises.routineId], references: [routines.id] }),
  exercise: one(exercises, { fields: [routineExercises.exerciseId], references: [exercises.id] }),
}));

export const workoutsRelations = relations(workouts, ({ one, many }) => ({
  routine: one(routines, { fields: [workouts.routineId], references: [routines.id] }),
  workoutExercises: many(workoutExercises),
}));

export const workoutExercisesRelations = relations(workoutExercises, ({ one, many }) => ({
  workout: one(workouts, { fields: [workoutExercises.workoutId], references: [workouts.id] }),
  exercise: one(exercises, { fields: [workoutExercises.exerciseId], references: [exercises.id] }),
  sets: many(sets),
}));

export const setsRelations = relations(sets, ({ one, many }) => ({
  workoutExercise: one(workoutExercises, {
    fields: [sets.workoutExerciseId],
    references: [workoutExercises.id],
  }),
  prs: many(prs),
}));

export const runsRelations = relations(runs, ({ one, many }) => ({
  points: many(runPoints),
  plannedRoute: one(plannedRoutes, { fields: [runs.plannedRouteId], references: [plannedRoutes.id] }),
}));

export const runPointsRelations = relations(runPoints, ({ one }) => ({
  run: one(runs, { fields: [runPoints.runId], references: [runs.id] }),
}));

export const plannedRoutesRelations = relations(plannedRoutes, ({ many }) => ({
  points: many(plannedRoutePoints),
}));

export const plannedRoutePointsRelations = relations(plannedRoutePoints, ({ one }) => ({
  route: one(plannedRoutes, { fields: [plannedRoutePoints.routeId], references: [plannedRoutes.id] }),
}));

export const ranksRelations = relations(ranks, ({ one }) => ({
  exercise: one(exercises, { fields: [ranks.exerciseId], references: [exercises.id] }),
}));

export const prsRelations = relations(prs, ({ one }) => ({
  exercise: one(exercises, { fields: [prs.exerciseId], references: [exercises.id] }),
  set: one(sets, { fields: [prs.setId], references: [sets.id] }),
}));

/** Lets `db.query.sessions.findFirst({ with: { user: ... } })` resolve a session's owning user
 *  (role, in particular) in a single round-trip: see authRepository.ts's `findSessionByTokenHash`. */
export const sessionsRelations = relations(sessions, ({ one }) => ({
  user: one(users, { fields: [sessions.userId], references: [users.id] }),
}));

export const runPrsRelations = relations(runPrs, ({ one }) => ({
  run: one(runs, { fields: [runPrs.runId], references: [runs.id] }),
}));
