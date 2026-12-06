// @vitest-environment jsdom
//
// When the workout store sets and cancels the rest alert.
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const alert = vi.hoisted(() => ({ scheduleRestAlert: vi.fn(), cancelRestAlert: vi.fn() }));
vi.mock("~client/lib/restAlert", () => alert);
const idb = vi.hoisted(() => ({
  saveActiveWorkout: vi.fn(),
  loadActiveWorkout: vi.fn(),
  clearActiveWorkout: vi.fn(),
}));
vi.mock("~client/lib/idb", () => idb);
vi.mock("~client/lib/ownerScope", () => ({
  recordScope: () => "scope",
  resolveScope: (scope: string) => scope || "scope",
  scopedKey: (key: string) => key,
}));
const lock = vi.hoisted(() => ({ writer: true }));
vi.mock("~client/lib/tabLock", () => ({
  claimWriter: async () => lock.writer,
  lostWriter: () => false,
  releaseWriter: () => {},
}));
const sync = vi.hoisted(() => ({ enqueue: vi.fn(), enqueueAndAwaitFlush: vi.fn() }));
vi.mock("~client/stores/syncStore", () => ({ useSyncStore: () => sync }));

import { i18n } from "~client/i18n";
import { useActiveWorkoutStore, type ActiveExercise, type ActiveSet } from "~client/stores/activeWorkoutStore";

const NOW = new Date("2026-01-01T10:00:00Z").getTime();

const set = (index: number): ActiveSet => ({
  index,
  weightKg: 60,
  reps: 5,
  isWarmup: false,
  kind: "normal",
  logged: false,
  loggedAt: null,
  clientId: null,
  prevWeightKg: null,
  prevReps: null,
  rpe: null,
  notes: null,
});

const exercise = (id: string, supersetGroup: number | null = null): ActiveExercise => ({
  workoutExerciseId: id,
  exerciseId: id,
  name: id,
  isBodyweight: false,
  supersetGroup,
  restBetweenSetsSeconds: 90,
  restAfterExerciseSeconds: 120,
  sets: [set(0), set(1)],
});

function activeStore(exercises = [exercise("a")]) {
  const store = useActiveWorkoutStore();
  store.$patch({ workoutId: "w-1", scope: "scope", startedAt: Date.now(), exercises });
  return store;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.resetAllMocks();
  lock.writer = true;
  i18n.global.locale.value = "de";
  setActivePinia(createPinia());
});

afterEach(() => {
  vi.useRealTimers();
});

describe("rest alert of the active workout", () => {
  it("schedules the notification at the end time and stores it with the workout", async () => {
    const store = activeStore();

    await store.logCurrentSet();

    expect(alert.scheduleRestAlert).toHaveBeenCalledWith(NOW + 90_000, "Pause vorbei", "Zeit für den nächsten Satz.");
    expect(store.rest).toEqual({ endsAt: NOW + 90_000, totalSeconds: 90 });
    expect(idb.saveActiveWorkout.mock.lastCall![0].rest).toEqual(store.rest);
  });

  it("a set without rest cancels the running one", async () => {
    const store = activeStore([exercise("a", 1), exercise("b", 1)]);
    store.startRest(90);

    await store.logCurrentSet();

    expect(alert.cancelRestAlert).toHaveBeenCalled();
    expect(store.rest).toBeNull();
  });

  it("the last set of the workout starts no rest and cancels the running one", async () => {
    const store = activeStore([{ ...exercise("a"), sets: [set(0)] }]);
    store.startRest(90);
    alert.scheduleRestAlert.mockClear();

    await store.logCurrentSet();

    expect(alert.scheduleRestAlert).not.toHaveBeenCalled();
    expect(alert.cancelRestAlert).toHaveBeenCalled();
    expect(store.rest).toBeNull();
  });

  it("removing the last open set cancels it", () => {
    const store = activeStore([{ ...exercise("a"), sets: [{ ...set(0), logged: true }, set(1)] }]);
    store.startRest(90);

    store.removeSet("a", 1);

    expect(alert.cancelRestAlert).toHaveBeenCalled();
    expect(store.rest).toBeNull();
  });

  it("removing a set keeps it while another one is open", () => {
    const store = activeStore();
    store.startRest(90);

    store.removeSet("a", 1);

    expect(alert.cancelRestAlert).not.toHaveBeenCalled();
    expect(store.rest).not.toBeNull();
  });

  it("undo of the last set cancels the rest and its alert", async () => {
    const store = activeStore();
    await store.logCurrentSet();
    expect(store.rest).not.toBeNull();
    alert.cancelRestAlert.mockClear();

    await store.undoSet("a", 0);

    expect(alert.cancelRestAlert).toHaveBeenCalled();
    expect(store.rest).toBeNull();
    expect(idb.saveActiveWorkout.mock.lastCall![0].rest).toBeNull();
  });

  it("correcting an earlier set keeps the rest of the later one", async () => {
    const store = activeStore([{ ...exercise("a"), sets: [set(0), set(1), set(2)] }]);
    await store.logCurrentSet();
    vi.setSystemTime(NOW + 1000);
    await store.logCurrentSet();
    alert.cancelRestAlert.mockClear();

    await store.undoSet("a", 0);

    expect(alert.cancelRestAlert).not.toHaveBeenCalled();
    expect(store.rest).not.toBeNull();
  });

  it.each(["finish", "cancelWorkout"] as const)("%s also removes an alert when no rest is stored", async (action) => {
    const store = activeStore();

    await store[action]();

    expect(alert.cancelRestAlert).toHaveBeenCalled();
  });

  it("finish cancels it", async () => {
    const store = activeStore();
    store.startRest(90);

    await store.finish();

    expect(alert.cancelRestAlert).toHaveBeenCalled();
  });

  it("discarding the workout cancels it", async () => {
    const store = activeStore();
    store.startRest(90);

    await store.cancelWorkout();

    expect(alert.cancelRestAlert).toHaveBeenCalled();
  });

  it("ending the session cancels it", () => {
    const store = activeStore();
    store.startRest(90);

    store.endSession();

    expect(alert.cancelRestAlert).toHaveBeenCalled();
  });

  const stored = (endsAt: number) => ({
    workoutId: "w-1",
    scope: "scope",
    startedAt: NOW - 60_000,
    totalPausedMs: 0,
    pausedAt: null,
    currentExerciseIndex: 0,
    exercises: [exercise("a")],
    rest: { endsAt, totalSeconds: 90 },
  });

  it("sets it again for a rest that still runs after a restart", async () => {
    idb.loadActiveWorkout.mockResolvedValue(stored(NOW + 40_000));
    const store = useActiveWorkoutStore();

    await store.restore();

    expect(store.rest?.endsAt).toBe(NOW + 40_000);
    expect(alert.scheduleRestAlert).toHaveBeenCalledWith(NOW + 40_000, "Pause vorbei", "Zeit für den nächsten Satz.");
  });

  it("does not alert again for a rest that ended before the restart", async () => {
    idb.loadActiveWorkout.mockResolvedValue(stored(NOW - 1000));

    await useActiveWorkoutStore().restore();

    expect(alert.scheduleRestAlert).not.toHaveBeenCalled();
  });

  it("leaves the alert to the tab that writes the workout", async () => {
    lock.writer = false;
    idb.loadActiveWorkout.mockResolvedValue(stored(NOW + 40_000));

    await useActiveWorkoutStore().restore();

    expect(alert.scheduleRestAlert).not.toHaveBeenCalled();
  });
});
