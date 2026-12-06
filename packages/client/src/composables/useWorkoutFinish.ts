/**
 * The finish-workout flow: snapshot the session, await the server's rank verdicts, build the
 * finish-sequence's reward beats, and offer to update the routine if the session out-performed
 * its targets. Extracted out of WorkoutPage.vue: that file was the largest in the app, 1280 LOC
 * mixing session orchestration, sharing, mesocycle UI, and this finish flow together.
 */
import { computed, ref, watch, type ComputedRef } from "vue";
import { localDateString, computePerSetXp, roundXp, type Tier } from "@liftr/shared";
import { buildRoutineUpdate, findRoutineBeats, type RoutineBeat } from "./useRoutineBeat";
import { t } from "../i18n";
import type { useActiveWorkoutStore, ActiveExercise } from "../stores/activeWorkoutStore";
import type { useCatalogStore } from "../stores/catalogStore";
import type { useHistoryStore } from "../stores/historyStore";
import type { useOverallRankStore } from "../stores/overallRankStore";
import type { useRanksStore } from "../stores/ranksStore";
import type { useRoutineStore, Routine } from "../stores/routineStore";
import type { useStreakStore } from "../stores/streakStore";
import type { useXpStore } from "../stores/xpStore";
import type { RankUpSummary, StreakDay } from "../components/workout/FinishSequence.vue";
import { formatDurationMinutes } from "../lib/format";

export interface FinishedSummary {
  routineName: string;
  durationLabel: string;
  volumeKg: number;
  setCount: number;
  muscles: { primary: string[]; secondary: string[] };
  exercises: { name: string; sets: { weightKg: number | null; reps: number; isWarmup: boolean }[] }[];
}

/** German day-of-week abbreviations for the finish sequence's 7-day streak strip, JS
 *  getDay()-indexed (0 = Sunday). */
const DAY_ABBR = ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"];

/** Honest, threshold-free copy for each plausibility-gate reason a finish-workout verdict can
 *  carry. Never states the exact numbers that tripped it. */
const PLAUSIBILITY_NOTE_KEY: Record<string, string> = {
  pace: "workoutFinish.plausibility.pace",
  improbable_jump: "workoutFinish.plausibility.improbableJump",
  exceeds_ceiling: "workoutFinish.plausibility.exceedsCeiling",
};
function plausibilityNote(reason: string | null | undefined): string | null {
  const key = reason ? PLAUSIBILITY_NOTE_KEY[reason] : undefined;
  return key ? t(key) : null;
}

/** A one-time post-workout caption for an exercise's rank card, surfaced only when there's
 *  something worth saying (a same-band recovery-style LP gain, or a
 *  plausibility-gate note). Purely presentational; nothing here is persisted. */
export interface SessionCaption {
  exerciseId: string;
  exerciseName: string;
  recoveryGainLabel: string | null;
  plausibilityNote: string | null;
}

interface Stores {
  activeWorkoutStore: ReturnType<typeof useActiveWorkoutStore>;
  routineStore: ReturnType<typeof useRoutineStore>;
  streakStore: ReturnType<typeof useStreakStore>;
  ranksStore: ReturnType<typeof useRanksStore>;
  xpStore: ReturnType<typeof useXpStore>;
  historyStore: ReturnType<typeof useHistoryStore>;
  catalogStore: ReturnType<typeof useCatalogStore>;
  /** The finish flow needs the *post*-session overall tier for the share card's badge: a
   *  rank-up mid-session can move it, so it's reloaded alongside
   *  streak/XP below rather than trusted from whatever it was at session start. */
  overallRankStore: ReturnType<typeof useOverallRankStore>;
}

export function useWorkoutFinish(
  stores: Stores,
  sessionMuscles: ComputedRef<{ primary: string[]; secondary: string[] }>,
  exerciseName: (slug: string, name?: string | null) => string,
) {
  const { activeWorkoutStore: store, routineStore, streakStore, ranksStore, xpStore, historyStore, catalogStore, overallRankStore } = stores;

  const finishedSummary = ref<FinishedSummary | null>(null);
  const finishSequenceDone = ref(false);

  /**
   * Session-earned signals, accumulated live as sets are logged so finishWorkout() can hand them
   * to FinishSequence instead of the old hardcoded prCount:0/rankUps:[].
   * Reset whenever the active workoutId actually changes: a session resumed after an app reload
   * (store.restore()) gets a fresh workoutId only if it differs from whatever was here before,
   * so a crash-recovered session under-counts whatever XP/rank-ups it earned in the previous app
   * session before the reload. A minor, documented simplification, not a claim of exact lifetime
   * accounting.
   */
  const sessionXp = ref(0);
  const sessionRankUps = ref<RankUpSummary[]>([]);
  /** Unlike sessionRankUps (filtered to rankedUp/newPr, for the celebration beat), this covers
   *  every touched exercise's verdict: a same-band recovery LP gain or a plausibility note is
   *  exactly the case that never trips rankedUp/newPr, so it needs its own list. */
  const sessionCaptions = ref<SessionCaption[]>([]);
  /**
   * Unlike sessionXp above (accumulated client-side, live, per logged set), these two bonuses
   * only exist server-side and are computed once at finish time; they arrive in store.finish()'s
   * result and are populated in finishWorkout() below, not accumulated here.
   */
  const consistencyBonusXp = ref(0);
  const varietyBonusXp = ref(0);
  const newMuscleSlugs = ref<string[]>([]);
  watch(
    () => store.workoutId,
    (id, prev) => {
      if (id && id !== prev) {
        sessionXp.value = 0;
        sessionRankUps.value = [];
        sessionCaptions.value = [];
        consistencyBonusXp.value = 0;
        varietyBonusXp.value = 0;
        newMuscleSlugs.value = [];
      }
    },
  );

  /** Snapshot of xpStore's level/progress right before finishWorkout() triggers a reload:
   *  xpStore is only ever refreshed at app boot (App.vue), after a finish (below), and after a
   *  Health Connect import (useCardioDerivedStores.ts), so its state at the moment
   *  finishWorkout() runs *is* "before this session's XP was added." levelAfter/progressAfter
   *  are read live off xpStore instead, so they update reactively the moment the post-finish
   *  reload lands. */
  const finishXpSnapshot = ref<{ levelBefore: number; progressBefore: number } | null>(null);

  /** If a user made changes to the routine while in the workout (more weight/reps than the
   *  default), the app should ask to overwrite the routine. Populated in finishWorkout(), before
   *  store.finish() resets the session. */
  const routineBeats = ref<RoutineBeat[]>([]);
  const beatRoutine = ref<Routine | null>(null);
  const beatActiveExercises = ref<ActiveExercise[]>([]);
  const routineUpdated = ref(false);
  const updatingRoutine = ref(false);

  /** Client-side echo of a just-logged set's XP, for the live sessionXp total and the "+N XP"
   *  chip; the real total is recomputed server-side at finish() above. Lives here (not
   *  WorkoutPage.vue) since it mutates the same sessionXp this composable owns. */
  function logSetXp(weightKg: number | null, reps: number, tier: Tier | null): number {
    // One set, no history here: the first-occurrence estimate. Finishing replaces the session
    // total with the server's figure, which includes the repeat decay.
    const amount = roundXp(
      computePerSetXp([{ id: "set", exerciseId: "", weightKg, reps, tier, loggedAt: 0 }]).get("set") ?? 0,
    );
    sessionXp.value += amount;
    return amount;
  }

  /** sessionCaptions carries the honest copy but not the badge/next-target data to render a
   *  RankProgress card; that lives on ranksStore's row for the exercise (already refreshed by
   *  applyVerdict() in finishWorkout() above). Joined here rather than left in WorkoutPage.vue so
   *  ranksStore stays the single source of truth for "what's this exercise's rank right now",
   *  the same pattern RanksPage.vue and ExerciseInfoPanel.vue already use. A caption whose
   *  exercise has no ranksStore row yet (shouldn't happen: applyVerdict() runs for every touched
   *  exercise before this: but kept defensive) is simply dropped rather than rendered with
   *  guessed data. */
  const captionRows = computed(() =>
    sessionCaptions.value.flatMap((c) => {
      const row = ranksStore.ranks.find((r) => r.exerciseId === c.exerciseId);
      if (!row) return [];
      return [{ ...c, tier: row.tier, division: row.division, lp: row.lp, nextTargetWeightKg: row.nextTargetWeightKg, nextTargetReps: row.nextTargetReps, trust: row.trust }];
    }),
  );

  async function updateRoutineWithBeats() {
    if (!beatRoutine.value || updatingRoutine.value) return;
    updatingRoutine.value = true;
    try {
      const exercises = buildRoutineUpdate(beatRoutine.value, beatActiveExercises.value);
      await routineStore.update(beatRoutine.value.id, { exercises });
      routineUpdated.value = true;
    } finally {
      updatingRoutine.value = false;
    }
  }

  const finishedDay = ref<string | null>(null);

  /** Last 7 calendar days, oldest first. A day is active if a workout of the loaded history ended
   *  on it, or the workout just finished, which that history does not hold yet. Runs and the
   *  streak's rules are not shown here: the streak number comes from the server. */
  const streakDays = computed<StreakDay[]>(() => {
    const activeDates = new Set(
      historyStore.items
        .filter((i) => i.kind === "workout")
        .map((i) => localDateString(new Date((i.meta?.endedAt as string | undefined) ?? i.at))),
    );
    if (finishedDay.value) activeDates.add(finishedDay.value);
    const today = new Date();
    return Array.from({ length: 7 }, (_, idx) => {
      const d = new Date(today);
      d.setDate(d.getDate() - (6 - idx));
      return { label: DAY_ABBR[d.getDay()]!, active: activeDates.has(localDateString(d)) };
    });
  });

  async function finishWorkout() {
    // A second tap would replace the summary with the empty result of an ignored finish.
    if (store.finishing || store.isHeldElsewhere()) return;
    // store.finish() resets the store's state, so snapshot everything the summary/share panel
    // needs first.
    const routineId = store.routineId;
    finishSequenceDone.value = false;
    finishXpSnapshot.value = { levelBefore: xpStore.level, progressBefore: xpStore.progressPercent };
    const elapsedS = Math.max(
      0,
      Math.floor(((store.pausedAt ?? Date.now()) - (store.startedAt ?? Date.now()) - store.totalPausedMs) / 1000),
    );
    const volumeKg = store.exercises.reduce(
      (sum, ex) => sum + ex.sets.filter((s) => s.logged).reduce((s2, s) => s2 + (s.weightKg ?? 0) * s.reps, 0),
      0,
    );
    const setCount = store.exercises.reduce((sum, ex) => sum + ex.sets.filter((s) => s.logged && !s.isWarmup).length, 0);
    const routineName = store.routineName || t("common.workout");
    const muscles = { primary: [...sessionMuscles.value.primary], secondary: [...sessionMuscles.value.secondary] };
    const exercisesSnapshot = store.exercises.map((ex) => ({
      name: ex.name,
      sets: ex.sets.filter((s) => s.logged).map((s) => ({ weightKg: s.weightKg, reps: s.reps, isWarmup: s.isWarmup })),
    }));

    // If a user made changes to the routine while in the workout (more weight/reps than the
    // default), the app should ask to overwrite the routine. Snapshotted here, before
    // store.finish() resets the session, since that's the last point store.exercises still
    // reflects what was actually logged. JSON round-trip strips Pinia's reactive Proxy, same
    // reason persist() does it in activeWorkoutStore.ts, so the plain snapshot survives past
    // finish() for the "update routine" button below to use.
    const sourceRoutine = routineId ? routineStore.routines.find((r) => r.id === routineId) ?? null : null;
    beatRoutine.value = sourceRoutine;
    beatActiveExercises.value = sourceRoutine ? (JSON.parse(JSON.stringify(store.exercises)) as ActiveExercise[]) : [];
    routineBeats.value = sourceRoutine ? findRoutineBeats(sourceRoutine, beatActiveExercises.value) : [];
    routineUpdated.value = false;

    // Rank is now recomputed once, here, rather than after every set. store.finish() awaits the
    // real network round trip (unlike every other mutation in this store) so the verdicts are
    // known before finishedSummary is set below. Setting finishedSummary first and populating
    // sessionRankUps afterward would race FinishSequence's onMounted, which decides whether to
    // show the "Rangaufstiege" beat the instant it mounts.
    const endDay = localDateString();
    const finishResult = await store.finish();
    finishedDay.value = endDay;
    const ranks = finishResult.ranks;
    consistencyBonusXp.value = finishResult.consistencyBonusXp;
    varietyBonusXp.value = finishResult.varietyBonusXp;
    if (finishResult.setXp != null) sessionXp.value = finishResult.setXp;
    newMuscleSlugs.value = finishResult.newMuscleSlugs;

    sessionRankUps.value = ranks
      .filter((r) => r.rankedUp || r.newPr)
      .map((r) => {
        const ex = catalogStore.byId(r.exerciseId);
        return {
          exerciseName: ex ? exerciseName(ex.slug, ex.name) : "",
          tier: r.tier,
          division: r.division,
          isPr: r.newPr != null,
          lp: r.lp,
          prevLp: r.prevLp,
          plausibilityNote: plausibilityNote(r.plausibilityReason),
        };
      });
    // Every touched exercise's rank is refreshed here too (not just the ones that ranked up), so
    // the Ränge tab / next session's RankProgress bar reflect this workout without a separate
    // /api/ranks round trip.
    for (const r of ranks) {
      ranksStore.applyVerdict(r.exerciseId, { tier: r.tier, division: r.division, lp: r.lp });
    }

    // Recovery-gain / plausibility captions for the post-finish summary panel. A recovery gain
    // is exactly a same-band LP increase with no tier/division change: this is deliberately not
    // restricted to "was this specifically a decay-recovery climb", since the server doesn't
    // return that distinction; a normal (non-decayed) session that simply logs a better set and
    // gains LP in the same band also satisfies this and will show the same label. Known,
    // accepted simplification rather than scope creep to add a new server field for it.
    sessionCaptions.value = ranks
      .map((r) => {
        const recoveryGainLabel =
          !r.rankedUp && r.lp > r.prevLp ? t("workoutFinish.recoveryBonus", { lp: Math.round(r.lp - r.prevLp) }) : null;
        const note = plausibilityNote(r.plausibilityReason);
        const ex = catalogStore.byId(r.exerciseId);
        return { exerciseId: r.exerciseId, exerciseName: ex ? exerciseName(ex.slug, ex.name) : "", recoveryGainLabel, plausibilityNote: note };
      })
      .filter((c) => c.recoveryGainLabel != null || c.plausibilityNote != null);

    finishedSummary.value = { routineName, durationLabel: formatDurationMinutes(elapsedS), volumeKg, setCount, muscles, exercises: exercisesSnapshot };

    // store.finish() already awaited the network round trip, so the streaks row and this
    // session's XP are already reflected server-side: no more guessing with a timeout.
    void streakStore.load();
    void xpStore.load();
    void overallRankStore.load();
    // The finished workout is in the server's history now: the overview and its weekly volume
    // would otherwise miss it until the next visit.
    void historyStore.load();
    void historyStore.loadWeeklyVolume();

    // The server advances the mesocycle when it applies the finish.
    if (sourceRoutine?.mesocycle) void routineStore.load();
  }

  return {
    finishedSummary,
    finishSequenceDone,
    sessionXp,
    sessionRankUps,
    sessionCaptions,
    captionRows,
    logSetXp,
    consistencyBonusXp,
    varietyBonusXp,
    newMuscleSlugs,
    finishXpSnapshot,
    routineBeats,
    updatingRoutine,
    routineUpdated,
    updateRoutineWithBeats,
    streakDays,
    finishWorkout,
  };
}
