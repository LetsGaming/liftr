// @vitest-environment jsdom
//
// activeWorkoutStore.ts now calls i18n.ts's t() (progressLabel), which reads localStorage at
// module load (needs a DOM): jsdom's navigator.language always reports "en-US", so i18n.ts's
// getStoredLocale() would otherwise default the shared i18n singleton to "en" for the rest of
// the test process.
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "~client/i18n";

// persist() (idb.ts) hits real IndexedDB, which doesn't exist under Vitest's default node
// environment: stub it the same way every mutation in this store already treats it: a
// fire-and-forget write whose success/failure isn't observed by the caller.
vi.mock("~client/lib/idb", () => ({
  saveActiveWorkout: vi.fn(),
  loadActiveWorkout: vi.fn(),
  clearActiveWorkout: vi.fn(),
}));

const enqueueMock = vi.fn();
const enqueueAndAwaitFlushMock = vi.fn();

vi.mock("~client/stores/syncStore", () => ({
  useSyncStore: () => ({
    enqueue: enqueueMock,
    enqueueAndAwaitFlush: enqueueAndAwaitFlushMock,
  }),
}));

import { loadActiveWorkout } from "~client/lib/idb";
import { useActiveWorkoutStore, type ActiveExercise } from "~client/stores/activeWorkoutStore";

/** Builds a minimal one-exercise, one-set active session directly via $patch: avoids
 *  exercising start()'s own sync.enqueue call (already covered by its own concerns), since
 *  these tests only care about logCurrentSet()'s rpe/notes plumbing. */
function seedOneSetExercise(store: ReturnType<typeof useActiveWorkoutStore>) {
  const exercise: ActiveExercise = {
    workoutExerciseId: "we-1",
    exerciseId: "ex-1",
    name: "Bench Press",
    isBodyweight: false,
    supersetGroup: null,
    restBetweenSetsSeconds: 90,
    restAfterExerciseSeconds: 120,
    sets: [
      {
        index: 0,
        weightKg: 60,
        reps: 0,
        isWarmup: false,
        kind: "normal",
        logged: false,
        loggedAt: null,
        clientId: null,
        prevWeightKg: null,
        prevReps: null,
        rpe: null,
        notes: null,
      },
    ],
  };
  store.$patch({
    workoutId: "workout-1",
    routineId: null,
    routineName: "Test",
    startedAt: Date.now(),
    pausedAt: null,
    totalPausedMs: 0,
    currentExerciseIndex: 0,
    exercises: [exercise],
    workoutNotes: null,
  });
}

beforeEach(() => {
  i18n.global.locale.value = "de";
  setActivePinia(createPinia());
  enqueueMock.mockClear();
  enqueueAndAwaitFlushMock.mockClear();
  localStorage.setItem("liftr.token", "test-token");
});

describe("activeWorkoutStore: rpe/notes plumbing (Task 1)", () => {
  it("setCurrentSetRpe/setCurrentSetNotes write to currentSet without enqueueing sync", () => {
    const store = useActiveWorkoutStore();
    seedOneSetExercise(store);

    store.setCurrentSetRpe(8);
    store.setCurrentSetNotes("felt heavy");

    expect(store.currentSet?.rpe).toBe(8);
    expect(store.currentSet?.notes).toBe("felt heavy");
    // Global Constraint 1: RPE/notes capture never enqueues on its own: only logCurrentSet()
    // (via the log_set payload) or finish() sends anything over the wire.
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it("logCurrentSet() includes rpe/notes in the log_set sync payload when both are set", async () => {
    const store = useActiveWorkoutStore();
    seedOneSetExercise(store);
    store.setCurrentSetValue("reps", 5);
    store.setCurrentSetRpe(8);
    store.setCurrentSetNotes("felt heavy");

    await store.logCurrentSet();

    expect(enqueueMock).toHaveBeenCalledTimes(1);
    const call = enqueueMock.mock.calls[0]![0];
    expect(call.type).toBe("log_set");
    expect(call.payload).toMatchObject({ rpe: 8, notes: "felt heavy" });
  });

  it("logCurrentSet() sends explicit null for rpe/notes when neither was set", async () => {
    const store = useActiveWorkoutStore();
    seedOneSetExercise(store);
    store.setCurrentSetValue("reps", 5);

    await store.logCurrentSet();

    expect(enqueueMock).toHaveBeenCalledTimes(1);
    const call = enqueueMock.mock.calls[0]![0];
    expect(call.payload).toMatchObject({ rpe: null, notes: null });
  });
});

describe("activeWorkoutStore: workout-level notes (Task 2)", () => {
  it("setWorkoutNotes writes workoutNotes", () => {
    const store = useActiveWorkoutStore();
    seedOneSetExercise(store);

    store.setWorkoutNotes("leg day, felt strong");

    expect(store.workoutNotes).toBe("leg day, felt strong");
  });

  it("finish() includes notes in the enqueueAndAwaitFlush payload when workoutNotes is set", async () => {
    const store = useActiveWorkoutStore();
    seedOneSetExercise(store);
    store.setWorkoutNotes("leg day, felt strong");
    enqueueAndAwaitFlushMock.mockResolvedValue({ ranks: [] });

    await store.finish();

    expect(enqueueAndAwaitFlushMock).toHaveBeenCalledTimes(1);
    const call = enqueueAndAwaitFlushMock.mock.calls[0]![0];
    expect(call.type).toBe("finish_workout");
    expect(call.payload).toMatchObject({ notes: "leg day, felt strong" });
  });

  it("finish() sends null notes when workoutNotes was never set", async () => {
    const store = useActiveWorkoutStore();
    seedOneSetExercise(store);
    enqueueAndAwaitFlushMock.mockResolvedValue({ ranks: [] });

    await store.finish();

    const call = enqueueAndAwaitFlushMock.mock.calls[0]![0];
    expect(call.payload).toMatchObject({ notes: null });
  });
});

describe("activeWorkoutStore: plain http page", () => {
  it("starts a workout when crypto.randomUUID does not exist", async () => {
    const real = globalThis.crypto;
    vi.stubGlobal("crypto", { getRandomValues: real.getRandomValues.bind(real) });
    try {
      const store = useActiveWorkoutStore();
      await store.start(null, "Test", [
        { exerciseId: "ex-1", name: "Bench Press", isBodyweight: false, targetSets: [{ reps: 8, weightKg: null }] },
      ]);
      expect(store.workoutId).toMatch(/^[0-9a-f]{32}$/);
      expect(store.exercises[0]!.workoutExerciseId).toMatch(/^[0-9a-f]{32}$/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// Bug fix (user report): reps was defaulting to last time's *actual* reps performed, which could
// silently drift the target down (e.g. a failed/short set became the new "default" forever):
// unlike weightKg, reps should always start at the routine's prescribed target, editable from
// there via the stepper, never at whatever happened to be logged last time.
describe("activeWorkoutStore: reps defaulting on start (bug fix)", () => {
  it("start() always defaults reps to the routine's target, ignoring last time's actual reps", async () => {
    const store = useActiveWorkoutStore();
    await store.start(null, "Test", [
      {
        exerciseId: "ex-1",
        name: "Bench Press",
        isBodyweight: false,
        targetSets: [{ reps: 8, weightKg: null }],
        lastTime: [{ weightKg: 60, reps: 10 }],
      },
    ]);

    expect(store.exercises[0]!.sets[0]!.reps).toBe(8);
  });

  it("start() defaults reps to the routine's target when there's no history for that set index", async () => {
    const store = useActiveWorkoutStore();
    await store.start(null, "Test", [
      {
        exerciseId: "ex-1",
        name: "Bench Press",
        isBodyweight: false,
        targetSets: [{ reps: 8, weightKg: null }],
        lastTime: [{ weightKg: null, reps: null }],
      },
    ]);

    expect(store.exercises[0]!.sets[0]!.reps).toBe(8);
  });

  it("start() defaults reps to the routine's target when lastTime is undefined entirely (e.g. offline)", async () => {
    const store = useActiveWorkoutStore();
    await store.start(null, "Test", [
      {
        exerciseId: "ex-1",
        name: "Bench Press",
        isBodyweight: false,
        targetSets: [{ reps: 12, weightKg: null }],
      },
    ]);

    expect(store.exercises[0]!.sets[0]!.reps).toBe(12);
  });

  it("addExercise() applies the same reps-defaulting as start(), ignoring last time's actual reps", async () => {
    const store = useActiveWorkoutStore();
    seedOneSetExercise(store);

    await store.addExercise({
      exerciseId: "ex-2",
      name: "Squat",
      isBodyweight: false,
      targetSets: [{ reps: 5, weightKg: null }],
      lastTime: [{ weightKg: 100, reps: 7 }],
    });

    expect(store.exercises[1]!.sets[0]!.reps).toBe(5);
  });
});

describe("activeWorkoutStore: last time arriving after the start", () => {
  const input = {
    exerciseId: "ex-1",
    name: "Bench Press",
    isBodyweight: false,
    targetSets: [
      { reps: 8, weightKg: 40 },
      { reps: 8, weightKg: 40 },
    ],
  };
  const lastTime = [
    { weightKg: 60, reps: 10 },
    { weightKg: 65, reps: 9 },
  ];

  it("fills the previous values and the weight of untouched sets", async () => {
    const store = useActiveWorkoutStore();
    await store.start(null, "Test", [input]);

    store.applyLastTime(store.workoutId!, { ...input, lastTime });

    const sets = store.exercises[0]!.sets;
    expect(sets.map((s) => s.weightKg)).toEqual([60, 65]);
    expect(sets.map((s) => s.prevReps)).toEqual([10, 9]);
    expect(sets.map((s) => s.reps)).toEqual([8, 8]);
  });

  it("keeps a weight that the user changed and a set that is logged", async () => {
    const store = useActiveWorkoutStore();
    await store.start(null, "Test", [input]);
    store.setCurrentSetValue("weightKg", 50);
    store.exercises[0]!.sets[1]!.logged = true;

    store.applyLastTime(store.workoutId!, { ...input, lastTime });

    const sets = store.exercises[0]!.sets;
    expect(sets[0]!.weightKg).toBe(50);
    expect(sets[0]!.prevWeightKg).toBe(60);
    expect(sets[1]!.weightKg).toBe(40);
    expect(sets[1]!.prevWeightKg).toBeNull();
  });

  it("ignores a result for another workout", async () => {
    const store = useActiveWorkoutStore();
    await store.start(null, "Test", [input]);

    store.applyLastTime("some-other-workout", { ...input, lastTime });

    expect(store.exercises[0]!.sets.map((s) => s.weightKg)).toEqual([40, 40]);
  });
});

describe("activeWorkoutStore: server limits", () => {
  const outOfRange = {
    exerciseId: "ex-1",
    name: "Bench Press",
    isBodyweight: false,
    targetSets: [
      { reps: 5000, weightKg: 9000 },
      { reps: 8, weightKg: -5 },
    ],
  };
  const clamped = [
    { reps: 200, weightKg: 500 },
    { reps: 8, weightKg: 0 },
  ];
  const targets = (ex: ActiveExercise) => ex.sets.map(({ reps, weightKg }) => ({ reps, weightKg }));

  it("clamps pausedSeconds to 86400", async () => {
    const store = useActiveWorkoutStore();
    seedOneSetExercise(store);
    store.$patch({ totalPausedMs: 2 * 86_400_000 });

    await store.finish();

    expect(enqueueAndAwaitFlushMock.mock.calls[0]![0].payload.pausedSeconds).toBe(86_400);
  });

  it("sends a pausedSeconds of 0 when the clock moved back during a pause", async () => {
    const store = useActiveWorkoutStore();
    seedOneSetExercise(store);
    store.$patch({ totalPausedMs: -60_000 });

    await store.finish();

    expect(enqueueAndAwaitFlushMock.mock.calls[0]![0].payload.pausedSeconds).toBe(0);
  });

  it("start() clamps out-of-range routine targets", async () => {
    const store = useActiveWorkoutStore();

    await store.start("routine-1", "Test", [outOfRange]);

    expect(targets(store.exercises[0]!)).toEqual(clamped);
  });

  it("start() clamps a seeded weight that comes from last time", async () => {
    const store = useActiveWorkoutStore();

    await store.start(null, "Test", [
      { ...outOfRange, targetSets: [{ reps: 5, weightKg: 100 }], lastTime: [{ weightKg: 600, reps: 5 }] },
    ]);

    expect(store.exercises[0]!.sets[0]!.weightKg).toBe(500);
  });

  it("start() keeps a null weight for a plain bodyweight set", async () => {
    const store = useActiveWorkoutStore();

    await store.start(null, "Test", [{ ...outOfRange, isBodyweight: true, targetSets: [{ reps: 8, weightKg: null }] }]);

    expect(store.exercises[0]!.sets[0]!.weightKg).toBeNull();
  });

  it("addExercise() clamps out-of-range targets", async () => {
    const store = useActiveWorkoutStore();
    seedOneSetExercise(store);

    await store.addExercise(outOfRange);

    expect(targets(store.exercises[1]!)).toEqual(clamped);
  });
});

describe("activeWorkoutStore: one workout at a time", () => {
  const bench = { exerciseId: "ex-2", name: "Squat", isBodyweight: false, targetSets: [{ reps: 5, weightKg: 100 }] };

  it("start refuses while a workout is active", async () => {
    const store = useActiveWorkoutStore();
    seedOneSetExercise(store);

    await expect(store.start("routine-2", "Legs", [bench])).resolves.toBe(false);

    expect(store.workoutId).toBe("workout-1");
    expect(store.routineName).toBe("Test");
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it("start restores the stored workout before it decides", async () => {
    const running = useActiveWorkoutStore();
    seedOneSetExercise(running);
    const saved = JSON.parse(JSON.stringify(running.$state));
    setActivePinia(createPinia());
    vi.mocked(loadActiveWorkout).mockResolvedValue(saved);
    const cold = useActiveWorkoutStore();

    await expect(cold.start("routine-2", "Legs", [bench])).resolves.toBe(false);

    expect(cold.workoutId).toBe("workout-1");
    expect(enqueueMock).not.toHaveBeenCalled();
    vi.mocked(loadActiveWorkout).mockReset();
  });

  it("starts only one of two workouts requested at once", async () => {
    const store = useActiveWorkoutStore();

    const results = await Promise.all([store.start(null, "Push", [bench]), store.start(null, "Legs", [bench])]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(enqueueMock).toHaveBeenCalledOnce();
  });
});

describe("activeWorkoutStore: typed values", () => {
  it("keeps a typed weight and rep count as typed", () => {
    const store = useActiveWorkoutStore();
    seedOneSetExercise(store);

    store.setCurrentSetValue("weightKg", 82.5);
    expect(store.currentSet?.weightKg).toBe(82.5);
    store.setCurrentSetValue("weightKg", 12);
    expect(store.currentSet?.weightKg).toBe(12);
    store.setCurrentSetValue("weightKg", 83.3);
    expect(store.currentSet?.weightKg).toBe(83.3);
    store.setCurrentSetValue("reps", 7);
    expect(store.currentSet?.reps).toBe(7);
  });

  it("ignores a value that is not a number", () => {
    const store = useActiveWorkoutStore();
    seedOneSetExercise(store);
    store.setCurrentSetValue("weightKg", 70);

    store.setCurrentSetValue("weightKg", Number.NaN);

    expect(store.currentSet?.weightKg).toBe(70);
  });

  it("still steps by the plate step with the buttons", () => {
    const store = useActiveWorkoutStore();
    seedOneSetExercise(store);
    store.setCurrentSetValue("weightKg", 12);

    store.adjustCurrentSet("weightKg", 1);

    expect(store.currentSet?.weightKg).toBe(13.25);
  });
});

describe("activeWorkoutStore: undo and correct a logged set", () => {
  async function loggedOnce() {
    const store = useActiveWorkoutStore();
    seedOneSetExercise(store);
    store.setCurrentSetValue("weightKg", 82.5);
    store.setCurrentSetValue("reps", 5);
    await store.logCurrentSet();
    enqueueMock.mockClear();
    return store;
  }

  it("undo returns the set to the steppers with its values and queues delete_set", async () => {
    const store = await loggedOnce();
    const logged = store.exercises[0]!.sets[0]!;
    const setClientId = logged.clientId!;

    await store.undoSet("we-1", 0);

    expect(store.currentSet).toMatchObject({ index: 0, logged: false, clientId: null, loggedAt: null, weightKg: 82.5, reps: 5 });
    expect(enqueueMock).toHaveBeenCalledTimes(1);
    const [item, , scope] = enqueueMock.mock.calls[0]!;
    expect(item).toMatchObject({ type: "delete_set", payload: { workoutId: "workout-1", setClientId } });
    expect(typeof item.clientId).toBe("string");
    expect(scope).toBeDefined();
  });

  it("a corrected set is logged again with a new client id", async () => {
    const store = await loggedOnce();
    const first = store.exercises[0]!.sets[0]!.clientId;
    await store.undoSet("we-1", 0);
    store.setCurrentSetValue("weightKg", 85);
    enqueueMock.mockClear();

    await store.logCurrentSet();

    const item = enqueueMock.mock.calls[0]![0];
    expect(item).toMatchObject({ type: "log_set", payload: { weightKg: 85, setIndex: 0 } });
    expect(item.clientId).not.toBe(first);
  });

  it("does nothing for a set that is not logged", () => {
    const store = useActiveWorkoutStore();
    seedOneSetExercise(store);
    return store.undoSet("we-1", 0).then(() => expect(enqueueMock).not.toHaveBeenCalled());
  });

  it("puts the set back when it cannot be queued", async () => {
    const store = await loggedOnce();
    enqueueMock.mockRejectedValueOnce(new Error("disk full"));

    await expect(store.undoSet("we-1", 0)).rejects.toThrow("disk full");

    expect(store.exercises[0]!.sets[0]).toMatchObject({ logged: true });
    expect(store.exercises[0]!.sets[0]!.clientId).not.toBeNull();
  });

  it("a logged set without a client id raises instead of staying silent", async () => {
    const store = await loggedOnce();
    store.exercises[0]!.sets[0]!.clientId = null;

    await expect(store.undoSet("we-1", 0)).rejects.toThrow("set_without_client_id");
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it("does nothing once the workout is older than the server accepts sets", async () => {
    const store = await loggedOnce();
    store.startedAt = Date.now() - 25 * 60 * 60 * 1000;

    await store.undoSet("we-1", 0);

    expect(enqueueMock).not.toHaveBeenCalled();
    expect(store.exercises[0]!.sets[0]!.logged).toBe(true);
  });

  it("lastLoggedSet names the most recently logged set", async () => {
    const store = await loggedOnce();
    expect(store.lastLoggedSet).toEqual({ workoutExerciseId: "we-1", setIndex: 0 });
    await store.undoSet("we-1", 0);
    expect(store.lastLoggedSet).toBeNull();
  });
});
