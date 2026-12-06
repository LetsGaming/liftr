/* eslint-disable vue/one-component-per-file -- test stubs */
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, reactive, ref } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import ExerciseDetailContent from "~client/components/exercise/ExerciseDetailContent.vue";
import ExerciseRail from "~client/components/exercise/ExerciseRail.vue";
import FinishSequence from "~client/components/workout/FinishSequence.vue";
import RestTimer from "~client/components/workout/RestTimer.vue";
import SetEntry from "~client/components/workout/SetEntry.vue";
import SheetModal from "~client/components/patterns/SheetModal.vue";
import RankProgress from "~client/components/rank/RankProgress.vue";
import RoutineList from "~client/components/routine/RoutineList.vue";
import { i18n } from "~client/i18n";
import type { useCatalogStore } from "~client/stores/catalogStore";
import type { useRoutineStore } from "~client/stores/routineStore";
import type { useStreakStore } from "~client/stores/streakStore";
import type { useRanksStore } from "~client/stores/ranksStore";
import type { useXpStore } from "~client/stores/xpStore";
import type { useOverallRankStore } from "~client/stores/overallRankStore";
import type { useHistoryStore } from "~client/stores/historyStore";
import type { ActiveExercise, ActiveSet, useActiveWorkoutStore } from "~client/stores/activeWorkoutStore";
import { refusedStartWorkoutId } from "~client/composables/useWorkoutChrome";
import WorkoutPage from "~client/pages/WorkoutPage.vue";
import { mountWithProviders } from "../../helpers/mountWithProviders";

// Plain top-of-file consts (not vi.hoisted: `reactive`/`ref` aren't available inside that
// factory, see RunsPage.test.ts's comment) referenced only inside uninvoked closures below, so
// vi.mock's own hoisting above these declarations never dereferences them before they exist.
type RealStore = ReturnType<typeof useActiveWorkoutStore>;

const store = reactive({
  isActive: false as boolean,
  workoutId: null as string | null,
  routineName: "",
  currentExercise: null as ActiveExercise | null,
  currentExerciseIndex: 0,
  exercises: [] as ActiveExercise[],
  currentSet: null as ActiveSet | null,
  allSetsLogged: false as boolean,
  progressLabel: "0/0 Sätze",
  isStale: false as boolean,
  finishing: false as boolean,
  isExpired: vi.fn(() => false),
  isHeldElsewhere: vi.fn(() => false),
  elapsedSeconds: 0,
  startedAt: null as number | null,
  pausedAt: null as number | null,
  totalPausedMs: 0,
  isPaused: false as boolean,
  workoutNotes: null as string | null,
  canInsertWarmup: false as boolean,
  restore: vi.fn(),
  togglePause: vi.fn(),
  logCurrentSet: vi.fn(),
  cancelWorkout: vi.fn(),
  skipCurrentExercise: vi.fn(),
  jumpToExercise: vi.fn(),
  removeSet: vi.fn(),
  setSetKind: vi.fn(),
  setCurrentSetRpe: vi.fn(),
  setWorkoutNotes: vi.fn(),
  setCurrentSetNotes: vi.fn(),
} satisfies Partial<RealStore>);
const catalogState = reactive({
  exercises: [] as ReturnType<typeof useCatalogStore>["exercises"],
  loaded: false,
  load: vi.fn(),
  byId: () => undefined,
  bySlug: () => undefined,
} satisfies Partial<ReturnType<typeof useCatalogStore>>);
const routineState = reactive({ routines: [] as ReturnType<typeof useRoutineStore>["routines"], loaded: false, error: false, load: vi.fn() } satisfies Partial<ReturnType<typeof useRoutineStore>>);
const streakState = reactive({ streak: 0, tokensRemaining: 2, loaded: false, error: false, load: vi.fn() } satisfies Partial<ReturnType<typeof useStreakStore>>);
const ranksState = reactive({ ranks: [] as ReturnType<typeof useRanksStore>["ranks"], loaded: false, error: false, load: vi.fn() } satisfies Partial<ReturnType<typeof useRanksStore>>);
const xpState = reactive({ level: 4, progressPercent: 30, loaded: false, error: false, showXp: true, load: vi.fn() } satisfies Partial<ReturnType<typeof useXpStore>>);
const overallRankState = reactive({ current: null as ReturnType<typeof useOverallRankStore>["current"], loaded: false, error: false, load: vi.fn() } satisfies Partial<ReturnType<typeof useOverallRankStore>>);
const historyState = reactive({ items: [] as ReturnType<typeof useHistoryStore>["items"], loaded: false, error: false, load: vi.fn() } satisfies Partial<ReturnType<typeof useHistoryStore>>);

const finish = {
  finishedSummary: ref<null | {
    routineName: string;
    durationLabel: string;
    volumeKg: number;
    setCount: number;
    muscles: { primary: string[]; secondary: string[] };
    exercises: unknown[];
  }>(null),
  finishSequenceDone: ref(false),
  sessionXp: ref(0),
  sessionRankUps: ref<{ tier: string; plausibilityNote: string | null }[]>([]),
  sessionCaptions: ref<unknown[]>([]),
  captionRows: ref<unknown[]>([]),
  logSetXp: vi.fn((_weightKg: number | null, _reps: number, _tier: unknown) => {
    finish.sessionXp.value += 5;
    return 5;
  }),
  consistencyBonusXp: ref(0),
  varietyBonusXp: ref(0),
  newMuscleSlugs: ref<string[]>([]),
  finishXpSnapshot: ref<{ levelBefore: number; progressBefore: number } | null>(null),
  routineBeats: ref<unknown[]>([]),
  updatingRoutine: ref(false),
  routineUpdated: ref(false),
  updateRoutineWithBeats: vi.fn(),
  streakDays: ref<unknown[]>([]),
  finishWorkout: vi.fn(),
};
const mesocycle = { activeMesocycle: ref<{ currentWeek: number; totalWeeks: number; weekPercents: number[] } | null>(null) };
const addExercise = { showAddExercise: ref(false), addExerciseSearch: ref(""), addExerciseCandidates: ref<unknown[]>([]), addExerciseToSession: vi.fn() };
const shareCard = { finishedCanvas: ref<HTMLCanvasElement | null>(null), sharingFinished: ref(false), shareFinished: vi.fn(), copyingFinished: ref(false), copyFinished: vi.fn() };

vi.mock("~client/stores/activeWorkoutStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~client/stores/activeWorkoutStore")>();
  return { ...actual, useActiveWorkoutStore: () => store };
});
vi.mock("~client/stores/catalogStore", () => ({ useCatalogStore: () => catalogState }));
vi.mock("~client/stores/routineStore", () => ({ useRoutineStore: () => routineState }));
vi.mock("~client/stores/streakStore", () => ({ useStreakStore: () => streakState }));
vi.mock("~client/stores/ranksStore", () => ({ useRanksStore: () => ranksState }));
vi.mock("~client/stores/xpStore", () => ({ useXpStore: () => xpState }));
vi.mock("~client/stores/overallRankStore", () => ({ useOverallRankStore: () => overallRankState }));
vi.mock("~client/stores/historyStore", () => ({ useHistoryStore: () => historyState }));

vi.mock("~client/composables/useWorkoutFinish", () => ({ useWorkoutFinish: () => finish }));
vi.mock("~client/composables/useStartRoutine", () => ({ useStartRoutine: () => ({ exerciseName: (slug: string) => slug }) }));
vi.mock("~client/composables/useMesocycleControls", () => ({ useMesocycleControls: () => mesocycle }));
vi.mock("~client/composables/useAddExerciseToSession", () => ({ useAddExerciseToSession: () => addExercise }));
vi.mock("~client/composables/useWorkoutShareCard", () => ({ useWorkoutShareCard: () => shareCard }));

// Heavy feature components with their own store/service reads, already covered at their own
// layer: stubbed so this page's test only asserts *whether/how* they're wired in, not their
// internals.
const STUBS = {
  FinishSequence: true,
  RoutineList: true,
  SetEntry: true,
  RestTimer: true,
  ExerciseRail: true,
  ExerciseDetailContent: true,
  SheetModal: true,
  SetKindPicker: true,
  RpeCapture: true,
  NoteCapture: true,
  SyncIndicator: true,
};

// SheetModal.vue wraps @ionic/vue's real <IonModal> (a lazily-defined Stencil custom element):
// tests/README.md's convention is to stub that specific element rather than load it for real
// under jsdom, same as SheetModal.test.ts/NoteCapture.test.ts/RpeCapture.test.ts's own stubs.
const IonModalStub = defineComponent({
  name: "IonModal",
  props: {
    isOpen: { type: Boolean, default: false },
    breakpoints: { type: Array, default: undefined },
    initialBreakpoint: { type: Number, default: undefined },
    backdropDismiss: { type: Boolean, default: undefined },
  },
  emits: ["did-dismiss"],
  template: `<div class="ion-modal-stub"><slot name="header" /><slot /></div>`,
});

function makeSet(overrides: Partial<ActiveSet> = {}): ActiveSet {
  return {
    index: 0,
    logged: false,
    loggedAt: null,
    clientId: null,
    isWarmup: false,
    kind: "normal",
    weightKg: 80,
    reps: 0,
    prevWeightKg: null,
    prevReps: null,
    rpe: null,
    notes: null,
    ...overrides,
  };
}

function makeExercise(overrides: Partial<ActiveExercise> = {}): ActiveExercise {
  return {
    workoutExerciseId: "we1",
    exerciseId: "ex1",
    name: "Bankdrücken",
    supersetGroup: null,
    isBodyweight: false,
    restBetweenSetsSeconds: 90,
    restAfterExerciseSeconds: 120,
    sets: [makeSet({ weightKg: 80, reps: 0 })],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(store, {
    isActive: false,
    currentExercise: null,
    currentExerciseIndex: 0,
    exercises: [],
    currentSet: null,
    allSetsLogged: false,
    progressLabel: "0/0 Sätze",
    isStale: false,
    finishing: false,
    isExpired: vi.fn(() => false),
    isHeldElsewhere: vi.fn(() => false),
    startedAt: null,
    pausedAt: null,
    totalPausedMs: 0,
    isPaused: false,
    workoutNotes: null,
    canInsertWarmup: false,
  });
  Object.assign(catalogState, { exercises: [], loaded: false });
  Object.assign(routineState, { routines: [], loaded: false, error: false });
  Object.assign(streakState, { streak: 0, loaded: false, error: false });
  Object.assign(ranksState, { ranks: [], loaded: false, error: false });
  Object.assign(xpState, { level: 4, loaded: false, error: false });
  Object.assign(overallRankState, { current: null, loaded: false, error: false });
  Object.assign(historyState, { items: [], loaded: false, error: false });
  finish.finishedSummary.value = null;
  finish.finishSequenceDone.value = false;
  finish.sessionXp.value = 0;
  finish.sessionRankUps.value = [];
});

describe("WorkoutPage", () => {
  it("loads catalog/routines/ranks/history/overall-rank and restores the active session on mount", () => {
    mountWithProviders(WorkoutPage, { global: { stubs: STUBS } });
    expect(catalogState.load).toHaveBeenCalledOnce();
    expect(store.restore).toHaveBeenCalledOnce();
    expect(routineState.load).toHaveBeenCalledOnce();
    expect(ranksState.load).toHaveBeenCalledOnce();
    expect(historyState.load).toHaveBeenCalledOnce();
    expect(overallRankState.load).toHaveBeenCalledOnce();
  });

  it("renders the routine list when idle (no finish recap, no active session)", () => {
    const wrapper = mountWithProviders(WorkoutPage, { global: { stubs: STUBS } });
    expect(wrapper.findComponent(RoutineList).exists()).toBe(true);
    expect(wrapper.find(".active-workout").exists()).toBe(false);
    expect(wrapper.find(".finished-summary").exists()).toBe(false);
  });

  it("renders the finish sequence, wired with this session's rewards, once a workout has finished", () => {
    finish.finishedSummary.value = {
      routineName: "Push Day",
      durationLabel: "45 min",
      volumeKg: 3200,
      setCount: 12,
      muscles: { primary: [], secondary: [] },
      exercises: [],
    };
    finish.sessionXp.value = 120;
    finish.sessionRankUps.value = [{ tier: "silver", plausibilityNote: null }];
    const wrapper = mountWithProviders(WorkoutPage, { global: { stubs: STUBS } });

    const sequence = wrapper.findComponent(FinishSequence);
    expect(sequence.exists()).toBe(true);
    expect(sequence.props("sessionXp")).toBe(120);
    expect(sequence.props("rankUps")).toStrictEqual([{ tier: "silver", plausibilityNote: null }]);
    expect(wrapper.findComponent(RoutineList).exists()).toBe(false);
  });

  it("falls through to the reward recap once the finish sequence completes, and 'Fertig' clears it", async () => {
    finish.finishedSummary.value = {
      routineName: "Push Day",
      durationLabel: "45 min",
      volumeKg: 3200,
      setCount: 12,
      muscles: { primary: [], secondary: [] },
      exercises: [],
    };
    finish.finishSequenceDone.value = true;
    const wrapper = mountWithProviders(WorkoutPage, { global: { stubs: STUBS } });

    expect(wrapper.findComponent(FinishSequence).exists()).toBe(false);
    expect(wrapper.text()).toContain("Geschafft");
    expect(wrapper.text()).toContain("Push Day");
    expect(wrapper.text()).toContain("45 min");

    const doneBtn = wrapper.findAll(".finished-summary button").find((b) => b.text() === "Fertig")!;
    await doneBtn.trigger("click");
    expect(finish.finishedSummary.value).toBeNull();
  });

  it("shows the active session's focus column for the current exercise, and hides the stale/complete states", () => {
    store.isActive = true;
    store.currentExercise = makeExercise();
    store.exercises = [store.currentExercise];
    store.currentSet = makeSet({ weightKg: 80, reps: 0, prevWeightKg: 77.5, prevReps: 8, rpe: null, notes: null });
    const wrapper = mountWithProviders(WorkoutPage, { global: { stubs: STUBS } });

    expect(wrapper.find(".active-workout").exists()).toBe(true);
    expect(wrapper.find(".focus-col").exists()).toBe(true);
    expect(wrapper.text()).toContain("Bankdrücken");
    expect(wrapper.findComponent(SetEntry).exists()).toBe(true);
    expect(wrapper.find(".workout-complete").exists()).toBe(false);
    expect(wrapper.find(".stale-banner").exists()).toBe(false);
  });

  it("shows the workout-complete state (not the focus column) once every set is logged", () => {
    store.isActive = true;
    store.currentExercise = makeExercise();
    store.allSetsLogged = true;
    const wrapper = mountWithProviders(WorkoutPage, { global: { stubs: STUBS } });

    expect(wrapper.find(".focus-col").exists()).toBe(false);
    expect(wrapper.find(".workout-complete").exists()).toBe(true);
  });

  it("finishing the workout from the complete state calls finishWorkout", async () => {
    store.isActive = true;
    store.allSetsLogged = true;
    const wrapper = mountWithProviders(WorkoutPage, { global: { stubs: STUBS } });

    await wrapper.find(".workout-complete button").trigger("click");
    expect(finish.finishWorkout).toHaveBeenCalledOnce();
  });

  it("shows a stale-session prompt when the restored workout has been running for hours, and 'Jetzt beenden' finishes it", async () => {
    store.isActive = true;
    store.isStale = true;
    store.currentExercise = makeExercise();
    const wrapper = mountWithProviders(WorkoutPage, { global: { stubs: STUBS } });
    // onMounted's `showStalePrompt.value = store.isStale` runs after the async Promise.all([...])
    // of store loads above it: mount() itself doesn't await that, so give it a couple of
    // microtask turns to actually land before asserting on its result.
    await flushAsync();

    const banner = wrapper.find(".stale-banner");
    expect(banner.exists()).toBe(true);

    const finishBtn = banner.findAll("button").find((b) => b.text() === "Jetzt beenden")!;
    await finishBtn.trigger("click");
    expect(wrapper.find(".stale-banner").exists()).toBe(false);
    expect(finish.finishWorkout).toHaveBeenCalledOnce();
  });

  it("offers only finish or discard for a workout older than 24 h", async () => {
    store.isActive = true;
    store.isStale = true;
    store.isExpired = vi.fn(() => true);
    store.currentExercise = makeExercise();
    const wrapper = mountWithProviders(WorkoutPage, { global: { stubs: STUBS } });
    await flushAsync();

    const buttons = wrapper.find(".stale-banner").findAll("button");
    expect(buttons.map((b) => b.text())).toEqual(["Verwerfen", "Jetzt beenden"]);

    await buttons[0]!.trigger("click");
    expect(wrapper.find(".cancel-confirm").exists()).toBe(true);
    expect(store.cancelWorkout).not.toHaveBeenCalled();
  });

  it("accepts no set when the workout expires while the page is open", async () => {
    store.isActive = true;
    store.currentExercise = makeExercise();
    store.currentSet = makeSet({ weightKg: 80, reps: 5, prevWeightKg: null, prevReps: null, rpe: null, notes: null });
    const wrapper = mountWithProviders(WorkoutPage, { global: { stubs: STUBS } });
    await flushAsync();
    expect(wrapper.find(".stale-banner").exists()).toBe(false);

    store.isExpired = vi.fn(() => true);
    await wrapper.find(".log-set-btn").trigger("click");

    expect(store.logCurrentSet).not.toHaveBeenCalled();
    expect(finish.logSetXp).not.toHaveBeenCalled();
    expect(wrapper.find(".stale-banner").exists()).toBe(true);
  });

  it("disables the finish button while a finish is in flight", async () => {
    store.isActive = true;
    store.allSetsLogged = true;
    store.finishing = true;
    const wrapper = mountWithProviders(WorkoutPage, { global: { stubs: STUBS } });

    expect(wrapper.find(".workout-complete button").attributes("disabled")).toBeDefined();
  });

  it("requires an explicit confirmation before actually cancelling the workout", async () => {
    store.isActive = true;
    store.currentExercise = makeExercise();
    const wrapper = mountWithProviders(WorkoutPage, { global: { stubs: STUBS } });

    expect(wrapper.find(".cancel-confirm").exists()).toBe(false);

    await wrapper.find(".cancel-btn").trigger("click");
    expect(store.cancelWorkout).not.toHaveBeenCalled();

    const confirmBanner = wrapper.find(".cancel-confirm");
    expect(confirmBanner.exists()).toBe(true);

    const confirmBtn = confirmBanner.findAll("button").find((b) => b.text() === "Ja, abbrechen")!;
    await confirmBtn.trigger("click");
    expect(store.cancelWorkout).toHaveBeenCalledOnce();
    expect(wrapper.find(".cancel-confirm").exists()).toBe(false);
  });

  it("dismisses the cancel-workout confirmation without cancelling when 'Nein' is tapped", async () => {
    store.isActive = true;
    store.currentExercise = makeExercise();
    const wrapper = mountWithProviders(WorkoutPage, { global: { stubs: STUBS } });

    await wrapper.find(".cancel-btn").trigger("click");
    const confirmBanner = wrapper.find(".cancel-confirm");
    const cancelDismissBtn = confirmBanner.findAll("button").find((b) => b.text() === "Nein")!;
    await cancelDismissBtn.trigger("click");

    expect(store.cancelWorkout).not.toHaveBeenCalled();
    expect(wrapper.find(".cancel-confirm").exists()).toBe(false);
  });

  it("reveals the current exercise's cached rank card only after the rank-reveal toggle is tapped", async () => {
    store.isActive = true;
    store.currentExercise = makeExercise({ exerciseId: "ex1" });
    // Real tier id (@liftr/shared's TIERS), not the pre-migration "gold": TierBadge's emblem
    // geometry indexes TIER_PALETTE by this string and throws on an unknown key, where the old
    // CSS-only badge silently no-op'd on a class like `t-gold` that matched nothing.
    ranksState.ranks = [
      { exerciseId: "ex1", slug: "bench-press", name: "Bankdrücken", isBodyweight: false, tier: "advanced", division: 1, lp: 55, e1rm: 100, nextTargetWeightKg: 90, nextTargetReps: 8, trust: "real", peakTier: null, peakDivision: null },
    ];
    const wrapper = mountWithProviders(WorkoutPage, { global: { stubs: STUBS } });

    expect(wrapper.findComponent(RankProgress).exists()).toBe(false);
    await wrapper.find(".rank-toggle-btn").trigger("click");

    const rank = wrapper.findComponent(RankProgress);
    expect(rank.exists()).toBe(true);
    expect(rank.props("tier")).toBe("advanced");
    expect(rank.props("lp")).toBe(55);
  });

  it("opens the exercise detail content in a sheet from the ⓘ button, without navigating away from the workout screen", async () => {
    store.isActive = true;
    store.currentExercise = makeExercise({ exerciseId: "ex1" });
    catalogState.byId = () => ({ id: "ex1", slug: "bench-press", name: "Bankdrücken" }) as never;
    catalogState.bySlug = () => ({ id: "ex1", slug: "bench-press", name: "Bankdrücken" }) as never;
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/workout", name: "workout", component: WorkoutPage },
        { path: "/exercises/:slug", name: "exercise-detail", component: { template: "<div />" } },
      ],
    });
    await router.push("/workout");
    await router.isReady();
    const wrapper = mount(WorkoutPage, {
      global: { plugins: [createPinia(), i18n, router], stubs: { ...STUBS, SheetModal: false, IonModal: IonModalStub } },
    });

    expect(wrapper.findComponent(ExerciseDetailContent).exists()).toBe(false);

    await wrapper.find('[aria-label="Übungsinfo"]').trigger("click");
    await wrapper.vm.$nextTick();

    // Still on the workout screen: the active workout's own DOM (rest timer, scroll position,
    // set rows) never unmounted, unlike a route navigation.
    expect(router.currentRoute.value.path).toBe("/workout");
    const content = wrapper.findComponent(ExerciseDetailContent);
    expect(content.exists()).toBe(true);
    expect(content.props("slug")).toBe("bench-press");
    expect(wrapper.findComponent(SheetModal).props("title")).toBe("bench-press");
  });

  it("opens the full exercise-jump sheet from the overview affordance", async () => {
    const exA = makeExercise({ workoutExerciseId: "we1", exerciseId: "ex1" });
    const exB = makeExercise({ workoutExerciseId: "we2", exerciseId: "ex2", name: "Kniebeuge" });
    store.isActive = true;
    store.currentExercise = exA;
    store.exercises = [exA, exB];
    const wrapper = mountWithProviders(WorkoutPage, { global: { stubs: STUBS } });

    expect(wrapper.findComponent(ExerciseRail).exists()).toBe(true); // desktop rail, always present
    expect(wrapper.findComponent(SheetModal).exists()).toBe(false);
    await wrapper.find(".next-ex-overview-btn").trigger("click");
    expect(wrapper.findComponent(SheetModal).exists()).toBe(true);
  });

  it("logging a set accumulates session XP and triggers the rest timer with the store's rest duration", async () => {
    store.isActive = true;
    store.currentExercise = makeExercise({ sets: [makeSet({ weightKg: 80, reps: 8 })] });
    store.exercises = [store.currentExercise];
    store.currentSet = makeSet({ weightKg: 80, reps: 8, prevWeightKg: null, prevReps: null, rpe: null, notes: null });
    store.logCurrentSet.mockResolvedValue(120);
    const wrapper = mountWithProviders(WorkoutPage, { global: { stubs: STUBS } });

    await wrapper.find(".log-set-btn").trigger("click");
    await Promise.resolve();
    await Promise.resolve();

    expect(store.logCurrentSet).toHaveBeenCalledOnce();
    const timer = wrapper.findComponent(RestTimer);
    expect(timer.props("seconds")).toBe(120);
    expect(timer.props("restKind")).toBe("after-exercise"); // the fixture's only unlogged set
    expect(wrapper.text()).toContain("XP");
  });
});

async function flushAsync() {
  await Promise.resolve();
  await Promise.resolve();
}

describe("WorkoutPage: sheets close through dismiss()", () => {
  const dismissed = vi.fn();
  const DismissableModal = defineComponent({
    name: "IonModal",
    emits: ["did-dismiss"],
    mounted() {
      (this.$el as HTMLElement & { dismiss?: () => Promise<boolean> }).dismiss = () => {
        dismissed();
        return Promise.resolve(true);
      };
    },
    template: `<div class="ion-modal-stub"><slot /></div>`,
  });

  function mountActive() {
    const exercise = makeExercise();
    Object.assign(store, { isActive: true, workoutId: "w1", exercises: [exercise, makeExercise({ workoutExerciseId: "we2" })], currentExercise: exercise });
    return mountWithProviders(WorkoutPage, { global: { stubs: { ...STUBS, SheetModal: false, IonModal: DismissableModal } } });
  }

  it("the workout menu, which opens the next sheet only once it is gone", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
    dismissed.mockClear();
    const wrapper = mountActive();
    const noteCapture = () => wrapper.findComponent({ name: "NoteCapture" });
    await wrapper.find(".overflow-btn").trigger("click");

    await wrapper.findAll(".menu-item")[1]!.trigger("click");

    expect(dismissed).toHaveBeenCalledOnce();
    expect(noteCapture().exists()).toBe(false);

    wrapper.findComponent(SheetModal).findComponent(DismissableModal).vm.$emit("did-dismiss");
    await flushPromises();
    expect(wrapper.findComponent(SheetModal).exists()).toBe(false);
    expect(noteCapture().exists()).toBe(true);
    vi.unstubAllGlobals();
  });

  it("the exercise overview after a jump", async () => {
    const wrapper = mountActive();
    await wrapper.find(".next-ex-overview-btn").trigger("click");

    wrapper.findComponent(SheetModal).findComponent(ExerciseRail).vm.$emit("jump");
    await wrapper.vm.$nextTick();

    expect(dismissed).toHaveBeenCalledOnce();
    expect(wrapper.findComponent(SheetModal).exists()).toBe(true);
  });

  it("the set kind picker stays mounted until it has closed", async () => {
    const wrapper = mountActive();
    await wrapper.find("button.sn").trigger("click");
    const picker = wrapper.findComponent({ name: "SetKindPicker" });

    picker.vm.$emit("pick", "warmup");
    await wrapper.vm.$nextTick();

    expect(store.setSetKind).toHaveBeenCalledWith("we1", 0, "warmup");
    expect(wrapper.findComponent({ name: "SetKindPicker" }).exists()).toBe(true);
  });
});

describe("WorkoutPage: a refused start", () => {
  it("keeps the offer in view instead of scrolling to the log button", async () => {
    const scrolled: string[] = [];
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this.className);
    };
    const exercise = makeExercise();
    Object.assign(store, { isActive: true, workoutId: "w1", exercises: [exercise], currentExercise: exercise });
    refusedStartWorkoutId.value = "w1";

    const wrapper = mountWithProviders(WorkoutPage, { global: { stubs: STUBS } });
    await flushPromises();

    expect(scrolled.at(-1)).toContain("stale-banner");
    wrapper.unmount();
    delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it("offers to resume, finish or discard the running workout", async () => {
    Object.assign(store, { isActive: true, workoutId: "w1", routineName: "Push Day" });
    refusedStartWorkoutId.value = "w1";
    const wrapper = mountWithProviders(WorkoutPage, { global: { stubs: STUBS } });

    const banner = wrapper.find(".stale-banner");
    expect(banner.text()).toContain("Push Day");
    expect(banner.findAll("button").map((b) => b.text())).toEqual(["Weitermachen", "Jetzt beenden", "Verwerfen"]);

    await banner.findAll("button")[2]!.trigger("click");
    expect(wrapper.find(".cancel-confirm").exists()).toBe(true);
    expect(store.cancelWorkout).not.toHaveBeenCalled();

    await banner.findAll("button")[0]!.trigger("click");
    expect(wrapper.find(".stale-banner").exists()).toBe(false);
    expect(refusedStartWorkoutId.value).toBeNull();
  });
});
