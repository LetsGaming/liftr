/**
 * The active workout's state machine. Every mutation (log a set, pause, advance) writes to
 * IndexedDB immediately via persist(), so a crashed tab or a locked phone mid-set loses
 * nothing: on next load, restore() picks the workout back up exactly where it left off.
 *
 * A workout belongs to the scope that started it (lib/ownerScope.ts), and only one tab writes it
 * (lib/tabLock.ts). `otherTab` is true while this tab must not.
 */
import {
  clampReps,
  clampWeightKg,
  MAX_PLAUSIBLE_REPS,
  MAX_PLAUSIBLE_WEIGHT_KG,
  SYNC_MAX_PAUSED_SECONDS,
  SYNC_MAX_WORKOUT_SPAN_MS,
  warmupRamp,
  type SetKind,
  localDateString,
} from "@liftr/shared";
import { defineStore } from "pinia";
import { t } from "../i18n";
import { clearActiveWorkout, loadActiveWorkout, saveActiveWorkout } from "../lib/idb";
import { requestNotificationPermission } from "../lib/notificationPermission";
import { recordScope, resolveScope, scopedKey } from "../lib/ownerScope";
import { cancelRestAlert, scheduleRestAlert } from "../lib/restAlert";
import { setKindLabel } from "../lib/setKindLabels";
import { computeAdvanceAfterLog } from "../lib/supersetAdvance";
import { claimWriter, lostWriter, releaseWriter } from "../lib/tabLock";
import { useSyncStore, type RankVerdict } from "./syncStore";

// Re-exported for existing call sites (SetKindPicker.vue, WorkoutPage.vue): the `SetKind` type
// itself lives in @liftr/shared/workout/setKind.ts so the server's routine zod schema and
// routine-template SetTarget share the same vocabulary, letting a routine pre-plan a set's
// kind rather than only reclassify it live; `setKindLabel` is client-owned (lib/setKindLabels.ts)
// since display copy needs i18n.
export { setKindLabel, type SetKind };

export const WEIGHT_STEP_KG = 1.25;
export const REPS_STEP = 1;
/** RestTimer.vue's own built-in fallback when an exercise doesn't override it. */
export const DEFAULT_REST_SECONDS = 90;
/** Threshold for `isStale` below: 3 hours is well past any realistic single session
 *  (including a long leg day + accessories) without being so tight it nags mid-workout. */
export const STALE_WORKOUT_SECONDS = 3 * 60 * 60;

export interface ActiveSet {
  index: number;
  weightKg: number | null; // null for pure rep-based bodyweight exercises
  reps: number;
  isWarmup: boolean;
  kind: SetKind;
  logged: boolean;
  loggedAt: number | null;
  clientId: string | null;
  prevWeightKg: number | null; // "last time" reference for this exact set index
  prevReps: number | null;
  rpe: number | null;
  notes: string | null;
}

export interface ActiveExercise {
  workoutExerciseId: string; // client-generated (offline-capable start, see shared sync/contract.ts)
  exerciseId: string;
  name: string;
  isBodyweight: boolean;
  sets: ActiveSet[];
  /** Shared by every exercise in the same superset/circuit; null for a standalone exercise. */
  supersetGroup: number | null;
  /** Per-set and per-exercise rest, copied from the routine at start() (or DEFAULT_REST_SECONDS
   *  for a routine-less Quick Start / mid-session add). See logCurrentSet() for how these two
   *  get picked between. */
  restBetweenSetsSeconds: number;
  restAfterExerciseSeconds: number;
}

/** The running rest. The end time is the only state, so the countdown also survives a restart. */
export interface Rest {
  endsAt: number;
  totalSeconds: number;
}

interface ActiveWorkoutState {
  workoutId: string | null;
  routineId: string | null;
  routineName: string;
  startedAt: number | null;
  pausedAt: number | null;
  totalPausedMs: number;
  currentExerciseIndex: number;
  exercises: ActiveExercise[];
  /** Free-text notes for the whole session: rides along in `finish()`'s
   *  `enqueueAndAwaitFlush` payload, the same offline-safe path as everything else in this
   *  loop, rather than a second online-only PATCH call after finish. */
  workoutNotes: string | null;
  rest: Rest | null;
  /** True while finish() runs. The finish item is queued by then, so nothing may add to the
   *  session or store it again. */
  finishing: boolean;
  /** Owner of the workout (lib/ownerScope.ts); "" without a workout. */
  scope: string;
  otherTab: boolean;
}

export interface StartSetTarget {
  reps: number;
  /** null = no weight target for this set (plain bodyweight); 0/positive = tracked, including
   *  "extra kg" added on top of bodyweight (weighted dips/pull-ups). */
  weightKg: number | null;
  /** Lets a routine pre-plan a set's kind instead of only reclassifying it live via
   *  SetKindPicker.vue: absent/undefined means "normal", same as before this field existed. */
  kind?: SetKind;
}

export interface StartExerciseInput {
  exerciseId: string;
  name: string;
  isBodyweight: boolean;
  /** One {reps, weightKg} target per set (e.g. a 10/8/6 pyramid): set count is this array's length. */
  targetSets: StartSetTarget[];
  /** Per set index, oldest-first. `reps: null` (like `weightKg: null`) means "no history for
   *  this set index": distinct from a genuine historical 0, so the reps-defaulting fallback
   *  below can tell "nothing to fall back to" apart from "you really did 0 last time". */
  lastTime?: { weightKg: number | null; reps: number | null }[];
  supersetGroup?: number | null;
  restBetweenSetsSeconds?: number | null;
  restAfterExerciseSeconds?: number | null;
}

/**
 * `state` is a Vue reactive Proxy (Pinia's $state): structured clone (what IndexedDB's put()
 * uses under the hood) does not reliably clone nested reactive Proxies, and fails *silently*
 * here since callers don't await/catch this fire-and-forget write. Strip reactivity first via
 * a JSON round-trip (the state is plain JSON-safe data: no Dates, no functions) so the write
 * actually lands. Discovered by testing crash recovery in a real browser, not by inspection.
 */
function snapshot(state: ActiveWorkoutState): ActiveWorkoutState {
  return JSON.parse(JSON.stringify(state)) as ActiveWorkoutState;
}

const lockName = (scope: string) => scopedKey("liftr.activeWorkout", scope);

/** The scope of the workout in `state`, updated here once its user is known. */
function ownScope(state: ActiveWorkoutState): string {
  state.scope = resolveScope(state.scope);
  return state.scope;
}

function writesElsewhere(state: ActiveWorkoutState): boolean {
  if (!state.otherTab && lostWriter(lockName(state.scope))) state.otherTab = true;
  return state.otherTab;
}

function persist(state: ActiveWorkoutState) {
  // No workout: a write that ends after the session did must not store the empty state.
  if (!state.workoutId || state.finishing || writesElsewhere(state)) return;
  const scope = ownScope(state);
  void saveActiveWorkout(snapshot(state), scope);
}

function alertAtRestEnd(rest: Rest) {
  if (rest.endsAt <= Date.now()) return;
  void scheduleRestAlert(
    rest.endsAt,
    t("workoutUi.restTimer.notificationTitle"),
    t("workoutUi.restTimer.notificationBody"),
  );
}

/** Lightweight structural guard for loadActiveWorkout(): catches a persisted value from an
 *  older app version whose shape has since drifted (a missing/renamed field, a value saved
 *  before `exercises` was even an array) so restore() falls back to "nothing saved" instead of
 *  crashing partway through backfilling it below. Doesn't validate every nested field (that's
 *  what the backfills in restore() are for): just enough to make iterating `exercises` and
 *  `sets` safe. */
function isActiveWorkoutState(value: unknown): value is ActiveWorkoutState {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    "workoutId" in v &&
    Array.isArray(v.exercises) &&
    v.exercises.every((ex) => ex && typeof ex === "object" && Array.isArray((ex as Record<string, unknown>).sets))
  );
}

/** Routines stored before the server bounded their targets can hold values that every log_set
 *  would be rejected for, so each seeded value is clamped. */
function seedSet(input: StartExerciseInput, i: number): ActiveSet {
  const target = input.targetSets[i]!;
  // isBodyweight no longer forces weightKg to null unconditionally: a routine can set a per-set
  // "extra kg" target (weighted dips/pull-ups) even on a bodyweight exercise. It's only null
  // when the target itself is null (plain bodyweight) and there's no historical weight to fall
  // back to either.
  const fallbackWeight = input.isBodyweight ? target.weightKg : (target.weightKg ?? 0);
  const weightKg = input.lastTime?.[i]?.weightKg ?? fallbackWeight;
  return {
    index: i,
    weightKg: weightKg == null ? null : clampWeightKg(weightKg),
    // Reps always start at the routine's target, not last time's actual: unlike weight
    // (progressive overload), reps are the thing the routine prescribes, and defaulting to
    // whatever was actually done last time (which may have been a failed/short set) silently
    // drifted the target down.
    reps: clampReps(target.reps),
    isWarmup: (target.kind ?? "normal") === "warmup",
    kind: target.kind ?? "normal",
    logged: false,
    loggedAt: null,
    clientId: null,
    prevWeightKg: input.lastTime?.[i]?.weightKg ?? null,
    prevReps: input.lastTime?.[i]?.reps ?? null,
    rpe: null,
    notes: null,
  };
}

export const useActiveWorkoutStore = defineStore("activeWorkout", {
  state: (): ActiveWorkoutState => ({
    workoutId: null,
    routineId: null,
    routineName: "",
    startedAt: null,
    pausedAt: null,
    totalPausedMs: 0,
    currentExerciseIndex: 0,
    exercises: [],
    workoutNotes: null,
    rest: null,
    finishing: false,
    scope: "",
    otherTab: false,
  }),

  getters: {
    isActive: (state) => state.workoutId !== null,
    isPaused: (state) => state.pausedAt !== null,

    currentExercise: (state): ActiveExercise | null => state.exercises[state.currentExerciseIndex] ?? null,

    /** first unlogged set of the current exercise: the one the steppers edit right now. */
    currentSet(): ActiveSet | null {
      const ex = this.currentExercise;
      if (!ex) return null;
      return ex.sets.find((s) => !s.logged) ?? null;
    },

    /**
     * True once every set in every exercise is logged. NOT the same as `currentExercise`
     * being null: the index stays pointed at the last exercise once its own sets are done
     * (there's nothing left to auto-advance *to*), so the "workout complete" view must check
     * this explicitly rather than assuming currentExercise goes null on completion.
     */
    allSetsLogged: (state) => state.exercises.length > 0 && state.exercises.every((ex) => ex.sets.every((s) => s.logged)),

    /** The set that was logged last in the whole workout: the one the Undo button belongs to. */
    lastLoggedSet: (state): { workoutExerciseId: string; setIndex: number } | null => {
      let last: { workoutExerciseId: string; setIndex: number; at: number } | null = null;
      for (const ex of state.exercises) {
        for (const s of ex.sets) {
          if (s.logged && s.loggedAt !== null && (!last || s.loggedAt >= last.at)) {
            last = { workoutExerciseId: ex.workoutExerciseId, setIndex: s.index, at: s.loggedAt };
          }
        }
      }
      return last ? { workoutExerciseId: last.workoutExerciseId, setIndex: last.setIndex } : null;
    },

    elapsedSeconds: (state) => {
      if (!state.startedAt) return 0;
      const end = state.pausedAt ?? Date.now();
      return Math.floor((end - state.startedAt - state.totalPausedMs) / 1000);
    },

    progressLabel: (state) => t("workout.progressLabel", { current: state.currentExerciseIndex + 1, total: state.exercises.length }),

    /** A workout left running for hours (phone locked, app backgrounded and forgotten, a crash
     *  that never got back to the app) has no natural end. This doesn't auto-end anything:
     *  silently discarding or finishing a session the user never actually confirmed would be
     *  its own bug: it just flags "this has been going a suspiciously long time" so
     *  WorkoutPage.vue can nudge the user to explicitly finish or cancel it, once, on resume. */
    isStale(): boolean {
      return this.isActive && this.elapsedSeconds > STALE_WORKOUT_SECONDS;
    },

    /**
     * The warm-up ramp only makes sense before any real work has happened on this exercise:
     * offering it mid-exercise, or for bodyweight movements with no meaningful "working
     * weight" yet, would just be clutter in the logging flow.
     */
    canInsertWarmup(): boolean {
      const ex = this.currentExercise;
      if (!ex || ex.isBodyweight) return false;
      return ex.sets.length > 0 && ex.sets.every((s) => !s.logged && !s.isWarmup);
    },
  },

  actions: {
    /** The server rejects a set logged this long after the start. A method, not a getter: a getter
     *  would cache its result, because the clock is not reactive. */
    isExpired(): boolean {
      return this.startedAt !== null && Date.now() - this.startedAt > SYNC_MAX_WORKOUT_SPAN_MS;
    },

    /** Drops the workout from memory, so the next session cannot take it over. It stays stored. */
    endSession() {
      void cancelRestAlert();
      this.$reset();
      releaseWriter();
    },

    /** True if another tab took over the writing. Check before showing the result of an action. */
    isHeldElsewhere(): boolean {
      return writesElsewhere(this.$state);
    },

    /** Crash/lock recovery: call once on app boot before rendering the workout page. */
    async restore() {
      const scope = recordScope();
      if (!scope) return;
      if (this.scope && resolveScope(this.scope) !== scope) this.$reset();
      const load = () => loadActiveWorkout<ActiveWorkoutState>(isActiveWorkoutState, scope);
      let saved = await load();
      let writer = false;
      if (saved?.workoutId) {
        writer = await claimWriter(lockName(scope));
        // Read again: the previous writer can have changed or ended it before the claim.
        if (writer) saved = await load();
      }
      if (!saved?.workoutId) {
        if (writer) releaseWriter();
        // The workout that this tab only watched is gone.
        if (this.otherTab) this.$reset();
      } else {
        // Sets persisted before `kind` existed (an in-progress workout saved pre-upgrade) load
        // back with kind === undefined, which crashed WorkoutPage.vue's kind badge/label lookup
        // (setKindLabel(undefined)) the moment restore() resumed one. Backfill from the field
        // that always existed, isWarmup, same derivation used everywhere else in this file.
        for (const ex of saved.exercises) {
          for (const s of ex.sets) {
            if (!s.kind) s.kind = s.isWarmup ? "warmup" : "normal";
            // Same reasoning for rpe/notes: a session persisted before these fields existed
            // loads back with them undefined, which would crash the RPE chip's render.
            if (s.rpe === undefined) s.rpe = null;
            if (s.notes === undefined) s.notes = null;
          }
          // Same backfill for a workout persisted before restBetweenSetsSeconds/
          // restAfterExerciseSeconds existed: they'd otherwise load back as undefined and
          // RestTimer would render "undefined:undefined".
          if (ex.restBetweenSetsSeconds == null) ex.restBetweenSetsSeconds = DEFAULT_REST_SECONDS;
          if (ex.restAfterExerciseSeconds == null) ex.restAfterExerciseSeconds = DEFAULT_REST_SECONDS;
        }
        // Workout-level notes: same undefined-backfill reasoning as above.
        if (saved.workoutNotes === undefined) saved.workoutNotes = null;
        if (saved.rest === undefined) saved.rest = null;
        this.$patch({ ...saved, finishing: false, scope, otherTab: !writer });
        // A force stop or a reload drops the alert. Only the writing tab sets it again.
        if (writer && this.rest) alertAtRestEnd(this.rest);
      }
    },

    /** True while a workout is active, also one that only the device storage knows yet. */
    async refusesStart(): Promise<boolean> {
      // An active session is not read again: that would undo a finish in progress.
      if (!this.isActive) await this.restore();
      return this.isActive;
    },

    /** False if nothing started: a running workout is never replaced. */
    async start(routineId: string | null, routineName: string, inputs: StartExerciseInput[]): Promise<boolean> {
      if (await this.refusesStart()) return false;

      // Requested on the first real use, not on page load, for the rest alert.
      void requestNotificationPermission();

      // A session can end while the caller prepares the workout.
      let scope = recordScope();
      if (!scope) return false;
      const writer = await claimWriter(lockName(scope));
      const saved = await loadActiveWorkout<ActiveWorkoutState>(isActiveWorkoutState, scope);
      if (resolveScope(scope) !== recordScope()) {
        releaseWriter();
        return false;
      }
      // Never replace a workout that another tab runs, or one that this tab has not seen.
      if (!writer || saved?.workoutId) {
        await this.restore();
        return false;
      }
      // Another start() in this tab can have finished during the waits above.
      if (this.isActive) return false;

      scope = recordScope();
      const workoutId = crypto.randomUUID();
      const startedAt = Date.now();

      this.$patch({
        scope,
        otherTab: false,
        workoutId,
        routineId,
        routineName,
        startedAt,
        pausedAt: null,
        totalPausedMs: 0,
        currentExerciseIndex: 0,
        rest: null,
        finishing: false,
        exercises: inputs.map((input) => {
          const workoutExerciseId = crypto.randomUUID();
          return {
            workoutExerciseId,
            exerciseId: input.exerciseId,
            name: input.name,
            isBodyweight: input.isBodyweight,
            supersetGroup: input.supersetGroup ?? null,
            restBetweenSetsSeconds: input.restBetweenSetsSeconds ?? DEFAULT_REST_SECONDS,
            restAfterExerciseSeconds: input.restAfterExerciseSeconds ?? DEFAULT_REST_SECONDS,
            sets: input.targetSets.map((_, i) => seedSet(input, i)),
          };
        }),
      });

      const sync = useSyncStore();
      await sync.enqueue(
        {
          clientId: crypto.randomUUID(),
          type: "start_workout",
          payload: {
            id: workoutId,
            routineId,
            startedAt: new Date(startedAt).toISOString(),
            exercises: this.exercises.map((ex, orderIndex) => ({
              id: ex.workoutExerciseId,
              exerciseId: ex.exerciseId,
              orderIndex,
            })),
          },
        },
        snapshot(this.$state),
        scope,
      );
      return true;
    },

    /** Adds the last-time reference after a workout has started without it. A set that was logged
     *  or whose weight was edited meanwhile keeps its own value. */
    applyLastTime(workoutId: string, input: StartExerciseInput) {
      if (this.workoutId !== workoutId || !input.lastTime) return;
      let changed = false;
      for (const ex of this.exercises) {
        if (ex.exerciseId !== input.exerciseId) continue;
        ex.sets.forEach((set, i) => {
          if (set.logged || !input.targetSets[i]) return;
          const untouched = set.weightKg === seedSet({ ...input, lastTime: undefined }, i).weightKg;
          const seeded = seedSet(input, i);
          set.prevWeightKg = seeded.prevWeightKg;
          set.prevReps = seeded.prevReps;
          if (untouched) set.weightKg = seeded.weightKg;
          changed = true;
        });
      }
      if (changed) persist(this.$state);
    },

    adjustCurrentSet(field: "weightKg" | "reps", direction: 1 | -1) {
      const set = this.currentSet;
      if (!set) return;
      // Clamped to the same MAX_PLAUSIBLE_* the server enforces, closing off inflating weight/reps
      // for XP/ranks: capping here means the normal stepper flow can never construct a value the
      // server would reject, which matters beyond just UX: a rejected log_set never reaches the
      // server and stays stuck in the queue (see syncStore.ts's flush()).
      if (field === "weightKg") {
        if (set.weightKg == null) return;
        set.weightKg = Math.min(MAX_PLAUSIBLE_WEIGHT_KG, Math.max(0, Math.round((set.weightKg + direction * WEIGHT_STEP_KG) * 100) / 100));
      } else {
        set.reps = Math.min(MAX_PLAUSIBLE_REPS, Math.max(0, set.reps + direction * REPS_STEP));
      }
      persist(this.$state);
    },

    /** Direct numeric entry: ±1-per-tap-only made a 20kg->100kg change take ~64 taps. Same
     *  clamps as adjustCurrentSet's delta path, so typing a value can never produce a set the
     *  server would reject either. A typed value stays as typed (82.5 stays 82.5, 12 stays 12);
     *  only reps round to a whole number. */
    setCurrentSetValue(field: "weightKg" | "reps", value: number) {
      const set = this.currentSet;
      if (!set || !Number.isFinite(value)) return;
      if (field === "weightKg") {
        if (set.weightKg == null) return;
        set.weightKg = Math.min(MAX_PLAUSIBLE_WEIGHT_KG, Math.max(0, Math.round(value * 100) / 100));
      } else {
        set.reps = Math.min(MAX_PLAUSIBLE_REPS, Math.max(0, Math.round(value)));
      }
      persist(this.$state);
    },

    /** RPE capture: off the primary logging path: no sync enqueue here, the value rides
     *  along in `logCurrentSet()`'s own `log_set` payload once the set is actually logged,
     *  same as weightKg/reps. */
    setCurrentSetRpe(rpe: number | null) {
      const set = this.currentSet;
      if (!set) return;
      set.rpe = rpe;
      persist(this.$state);
    },

    /** Set-level notes capture: same fire-and-forget-free timing as setCurrentSetRpe above. */
    setCurrentSetNotes(notes: string | null) {
      const set = this.currentSet;
      if (!set) return;
      set.notes = notes;
      persist(this.$state);
    },

    /** Workout-level notes: captured during the session, sent as part of `finish()`'s existing
     *  `enqueueAndAwaitFlush` payload, not a separate network call. */
    setWorkoutNotes(notes: string | null) {
      this.workoutNotes = notes;
      persist(this.$state);
    },

    /**
     * Reclassifies a set ("Satzart auswählen"). Scoped to sets that haven't been logged yet: a
     * logged set is already synced server-side and this store has no update-in-place sync
     * mutation (log_set is an idempotent insert keyed on clientId, not an upsert-by-content):
     * reclassifying history would need a real edit endpoint, which is a bigger change than this
     * picker. Deciding what the *next* set will be is the actual use case anyway.
     */
    setSetKind(workoutExerciseId: string, setIndex: number, kind: SetKind) {
      const ex = this.exercises.find((e) => e.workoutExerciseId === workoutExerciseId);
      const set = ex?.sets.find((s) => s.index === setIndex);
      if (!set || set.logged) return;
      set.kind = kind;
      set.isWarmup = kind === "warmup";
      persist(this.$state);
    },

    /** Removes an unlogged set ("Satz entfernen" in the same picker). Same logged-set
     *  restriction as setSetKind, for the same reason. */
    removeSet(workoutExerciseId: string, setIndex: number) {
      const ex = this.exercises.find((e) => e.workoutExerciseId === workoutExerciseId);
      if (!ex) return;
      const set = ex.sets.find((s) => s.index === setIndex);
      if (!set || set.logged) return;
      ex.sets = ex.sets.filter((s) => s !== set).map((s, i) => ({ ...s, index: i }));
      persist(this.$state);
      if (this.allSetsLogged) this.clearRest();
    },

    /**
     * Returns the rest duration (seconds) that should fire after this set, or null for no rest.
     * Standalone exercises always rest between sets, using the exercise's own restBetweenSetsSeconds:
     * except for its very last set, which uses restAfterExerciseSeconds instead (the pause
     * before the *next* exercise starts, not another set of this one). A superset/circuit
     * instead advances round-robin between its member exercises with **no** rest in between:
     * that's the whole point of a superset: resting (at restBetweenSetsSeconds) only once a
     * full round (one set of every member) is done, i.e. when the round-robin would wrap back
     * to an earlier position in the group, and at restAfterExerciseSeconds once the whole group
     * is finished and it's moving on to the next exercise.
     */
    async logCurrentSet(): Promise<number | null> {
      const ex = this.currentExercise;
      const set = this.currentSet;
      if (!ex || !set || this.finishing || this.isExpired() || writesElsewhere(this.$state)) return null;
      // A set with 0 reps isn't a completed set (and reps now defaults to last-time/target:
      // see the seeding logic in start()/addExercise() above: so this is no longer "was the
      // stepper ever touched", just a sanity floor). The UI already disables "Satz speichern"
      // in this state; this is the belt-and-braces guard against a submit slipping through some
      // other path.
      if (set.reps <= 0) return null;

      const clientId = crypto.randomUUID();
      set.logged = true;
      set.loggedAt = Date.now();
      set.clientId = clientId;

      const sync = useSyncStore();
      const scope = ownScope(this.$state);
      const queued = sync.enqueue(
        {
          clientId,
          type: "log_set",
          payload: {
            workoutExerciseId: ex.workoutExerciseId,
            setIndex: set.index,
            weightKg: set.weightKg,
            reps: set.reps,
            rpe: set.rpe,
            kind: set.kind,
            notes: set.notes,
            loggedAt: new Date(set.loggedAt).toISOString(),
          },
        },
        snapshot(this.$state),
        scope,
      );
      try {
        await queued;
      } catch (err) {
        // Found again by clientId: an edit during the write can have replaced the set objects.
        const failed = this.exercises.flatMap((e) => e.sets).find((s) => s.clientId === clientId);
        if (failed) Object.assign(failed, { logged: false, loggedAt: null, clientId: null });
        persist(this.$state);
        throw err;
      }

      const { nextIndex, restSeconds } = computeAdvanceAfterLog(this.exercises, this.currentExerciseIndex);
      if (nextIndex !== this.currentExerciseIndex) {
        this.currentExerciseIndex = nextIndex;
        persist(this.$state);
      }
      // No set is left after the last one, so no screen shows a rest and no alert may follow.
      if (restSeconds === null || this.allSetsLogged) this.clearRest();
      else this.startRest(restSeconds, set.loggedAt);

      return restSeconds;
    },

    /**
     * Takes a logged set back and removes it on the server (delete_set). The set keeps its weight,
     * reps, kind, RPE and note and becomes the current set again, so correcting a set is: take it
     * back, change the values, log it again. That logs it under a new client id, which is why no
     * update item exists. Undoing the newest set also ends the rest that its logging started.
     */
    async undoSet(workoutExerciseId: string, setIndex: number): Promise<void> {
      if (!this.workoutId || this.finishing || this.isExpired() || writesElsewhere(this.$state)) return;
      const exerciseIndex = this.exercises.findIndex((e) => e.workoutExerciseId === workoutExerciseId);
      const set = this.exercises[exerciseIndex]?.sets.find((s) => s.index === setIndex);
      if (!set || !set.logged) return;
      // A logged set always has its client id. Without it nothing can name the set on the server.
      if (!set.clientId) throw new Error("set_without_client_id");

      const wasNewest = this.lastLoggedSet?.workoutExerciseId === workoutExerciseId && this.lastLoggedSet.setIndex === setIndex;
      const { clientId: setClientId, loggedAt } = set;
      set.logged = false;
      set.loggedAt = null;
      set.clientId = null;
      const previousExerciseIndex = this.currentExerciseIndex;
      this.currentExerciseIndex = exerciseIndex;

      try {
        await useSyncStore().enqueue(
          { clientId: crypto.randomUUID(), type: "delete_set", payload: { workoutId: this.workoutId, setClientId } },
          snapshot(this.$state),
          ownScope(this.$state),
        );
      } catch (err) {
        // Found again by position: an edit during the write can have replaced the set objects.
        const failed = this.exercises.find((e) => e.workoutExerciseId === workoutExerciseId)?.sets.find((s) => s.index === setIndex);
        if (failed) Object.assign(failed, { logged: true, loggedAt, clientId: setClientId });
        this.currentExerciseIndex = previousExerciseIndex;
        persist(this.$state);
        throw err;
      }
      if (wasNewest) this.clearRest();
    },

    /** Replaces a running rest and its alert. */
    startRest(seconds: number, from = Date.now()) {
      if (!this.workoutId || this.finishing || writesElsewhere(this.$state)) return;
      this.rest = { endsAt: from + seconds * 1000, totalSeconds: seconds };
      alertAtRestEnd(this.rest);
      persist(this.$state);
    },

    /** For when the alert can now be set more precisely. */
    rescheduleRestAlert() {
      if (this.rest && !writesElsewhere(this.$state)) alertAtRestEnd(this.rest);
    },

    clearRest() {
      if (writesElsewhere(this.$state)) return;
      // Also without a stored rest: its delivered notification can still be shown.
      void cancelRestAlert();
      if (!this.rest) return;
      this.rest = null;
      persist(this.$state);
    },

    /** Inserts a 40/60/80% ramp ahead of the working sets, based on the first set's target weight. */
    insertWarmupSets() {
      const ex = this.currentExercise;
      if (!ex || !this.canInsertWarmup) return;
      const workingWeightKg = ex.sets[0]?.weightKg;
      if (workingWeightKg == null || workingWeightKg <= 0) return;

      const ramp = warmupRamp(workingWeightKg);
      if (ramp.length === 0) return;

      const warmupSets: ActiveSet[] = ramp.map((r) => ({
        index: 0,
        weightKg: r.weightKg,
        reps: r.reps,
        isWarmup: true,
        kind: "warmup",
        logged: false,
        loggedAt: null,
        clientId: null,
        prevWeightKg: null,
        prevReps: null,
        rpe: null,
        notes: null,
      }));
      ex.sets = [...warmupSets, ...ex.sets].map((s, i) => ({ ...s, index: i }));
      persist(this.$state);
    },

    jumpToExercise(index: number) {
      if (index < 0 || index >= this.exercises.length) return;
      this.currentExerciseIndex = index;
      persist(this.$state);
    },

    /**
     * Adds an exercise mid-session: a busy squat rack or a piece of equipment in use would
     * otherwise dead-end the workout or force cancelling it entirely. Builds one exercise the
     * same way start() does, appends it, and queues the matching "add_exercise" sync item so
     * log_set for its sets has a real workout_exercise row to reference server-side (see
     * the server's syncService.ts).
     */
    async addExercise(input: StartExerciseInput) {
      if (this.finishing || writesElsewhere(this.$state)) return;
      const workoutExerciseId = crypto.randomUUID();
      const orderIndex = this.exercises.length;
      const exercise: ActiveExercise = {
        workoutExerciseId,
        exerciseId: input.exerciseId,
        name: input.name,
        isBodyweight: input.isBodyweight,
        supersetGroup: null, // added mid-session: never auto-joins an existing superset
        restBetweenSetsSeconds: input.restBetweenSetsSeconds ?? DEFAULT_REST_SECONDS,
        restAfterExerciseSeconds: input.restAfterExerciseSeconds ?? DEFAULT_REST_SECONDS,
        sets: input.targetSets.map((_, i) => seedSet(input, i)),
      };
      this.exercises.push(exercise);

      const sync = useSyncStore();
      const scope = ownScope(this.$state);
      try {
        await sync.enqueue(
          {
            clientId: crypto.randomUUID(),
            type: "add_exercise",
            payload: { id: workoutExerciseId, workoutId: this.workoutId!, exerciseId: input.exerciseId, orderIndex },
          },
          snapshot(this.$state),
          scope,
        );
      } catch (err) {
        this.exercises = this.exercises.filter((e) => e.workoutExerciseId !== workoutExerciseId);
        this.currentExerciseIndex = Math.min(this.currentExerciseIndex, Math.max(0, this.exercises.length - 1));
        persist(this.$state);
        throw err;
      }
    },

    /**
     * Skip past the current exercise without deleting it: jumps to the next exercise with any
     * unlogged set, wrapping around, so an exercise you can't do right now (equipment in use)
     * doesn't block the rest of the session. Unlike removing it outright, you can always
     * jumpToExercise() back to it later via the rail.
     */
    skipCurrentExercise() {
      const n = this.exercises.length;
      for (let step = 1; step <= n; step++) {
        const i = (this.currentExerciseIndex + step) % n;
        if (this.exercises[i]!.sets.some((s) => !s.logged)) {
          this.currentExerciseIndex = i;
          persist(this.$state);
          return;
        }
      }
    },

    togglePause() {
      if (this.pausedAt) {
        this.totalPausedMs += Date.now() - this.pausedAt;
        this.pausedAt = null;
      } else {
        this.pausedAt = Date.now();
      }
      persist(this.$state);
    },

    /**
     * Discards the in-progress session entirely: no finish_workout sync item, so the server's
     * workout row (if start_workout already synced) is simply left with endedAt: null forever,
     * which /api/history already filters out (isNotNull(workouts.endedAt)). Any sets logged
     * before cancelling stay synced and keep counting toward ranks/PRs: cancelling only means
     * "I'm not finishing this session," not "undo everything I already did."
     */
    async cancelWorkout() {
      if (this.finishing || writesElsewhere(this.$state)) return;
      this.clearRest();
      await clearActiveWorkout(ownScope(this.$state));
      this.$reset();
      releaseWriter();
    },

    /**
     * Returns this session's rank verdicts (one per exercise that had a non-warmup set logged)
     * plus its two session-level XP bonuses (consistency and variety), so the caller can build
     * the finish sequence's reward beat. Rank is recomputed once here, when
     * the workout actually finishes, not after every individual set: so unlike every other
     * mutation in this store, this one is awaited all the way through the network flush rather
     * than fire-and-forget: the caller needs the real verdicts/bonuses before it decides what to
     * show, not a guess made a moment later. Returns all-empty/zero if offline or the flush
     * otherwise didn't complete this round: the finish screen just shows no rank-ups/bonuses for
     * that session; a later background flush still lands the workout itself either way.
     */
    async finish(): Promise<{
      ranks: RankVerdict[];
      consistencyBonusXp: number;
      varietyBonusXp: number;
      /** null when the server did not answer: the caller keeps its own estimate. */
      setXp: number | null;
      newMuscleSlugs: string[];
    }> {
      const empty = { ranks: [], consistencyBonusXp: 0, varietyBonusXp: 0, setXp: null, newMuscleSlugs: [] };
      if (!this.workoutId || this.finishing || writesElsewhere(this.$state)) return empty;
      // Below 0 when the device clock moved back during a pause.
      const pausedSeconds = Math.min(SYNC_MAX_PAUSED_SECONDS, Math.max(0, Math.floor(this.totalPausedMs / 1000)));
      const workoutId = this.workoutId;

      const sync = useSyncStore();
      this.clearRest();
      this.finishing = true;
      const endedAt = new Date();
      let result;
      try {
        result = await sync.enqueueAndAwaitFlush(
          {
            clientId: crypto.randomUUID(),
            type: "finish_workout",
            payload: {
              workoutId,
              endedAt: endedAt.toISOString(),
              localDate: localDateString(endedAt),
              pausedSeconds,
              notes: this.workoutNotes,
            },
          },
          null,
          ownScope(this.$state),
        );
      } catch (err) {
        this.finishing = false;
        throw err;
      }

      // A cancel and a new start can happen during the wait: that session is not this one.
      if (this.workoutId === workoutId) {
        this.$reset();
        releaseWriter();
      }

      if (!result) return empty;
      return {
        ranks: result.ranks ?? [],
        consistencyBonusXp: result.consistencyBonusXp ?? 0,
        varietyBonusXp: result.varietyBonusXp ?? 0,
        setXp: result.setXp ?? null,
        newMuscleSlugs: result.newMuscleSlugs ?? [],
      };
    },
  },
});
