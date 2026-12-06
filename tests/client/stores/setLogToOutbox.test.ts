// @vitest-environment jsdom
//
// One path with no fake store: set log -> active workout store -> sync store -> outbox.
// Only IndexedDB (in memory) and the network (offline) are replaced.
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeIdb } from "../helpers/fakeIdb";

vi.mock("idb", async () => ({ openDB: (await import("../helpers/fakeIdb")).openDB }));
vi.mock("~client/lib/restAlert", () => ({ alertAtRestEnd: vi.fn(), cancelRestAlert: vi.fn(), requestNotificationPermission: vi.fn() }));

import { i18n } from "~client/i18n";
import { startSession } from "~client/lib/ownerScope";
import { useActiveWorkoutStore } from "~client/stores/activeWorkoutStore";

interface Queued {
  clientId: string;
  type: string;
  payload: Record<string, unknown>;
}
const outbox = () => Array.from(fakeIdb.stores.outbox!.values()) as Queued[];

beforeEach(async () => {
  i18n.global.locale.value = "de";
  localStorage.clear();
  fakeIdb.reset();
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ id: "anna", service: "liftr" })));
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  await startSession("token-anna");
  setActivePinia(createPinia());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function startOneSetWorkout() {
  const store = useActiveWorkoutStore();
  const started = await store.start(null, "Push", [
    { exerciseId: "ex-1", name: "Bench Press", isBodyweight: false, targetSets: [{ reps: 8, weightKg: 60 }] },
  ]);
  expect(started).toBe(true);
  return store;
}

describe("set log to outbox with the real stores", () => {
  it("queues start_workout, log_set and finish_workout with the right payloads", async () => {
    const store = await startOneSetWorkout();
    const workoutId = store.workoutId!;
    const workoutExerciseId = store.exercises[0]!.workoutExerciseId;
    expect(outbox().map((i) => i.type)).toEqual(["start_workout"]);

    await store.logCurrentSet();
    const logged = outbox().find((i) => i.type === "log_set")!;
    expect(logged.payload).toMatchObject({ workoutExerciseId, setIndex: 0, weightKg: 60, reps: 8, kind: "normal", rpe: null, notes: null });
    expect(logged.clientId).toBe(store.exercises[0]!.sets[0]!.clientId);

    await store.finish();
    const finished = outbox().find((i) => i.type === "finish_workout")!;
    expect(finished.payload).toMatchObject({ workoutId, notes: null, pausedSeconds: 0 });
    expect(outbox().map((i) => i.type).sort()).toEqual(["finish_workout", "log_set", "start_workout"]);
  });

  it("queues delete_set for the logged set when it is taken back", async () => {
    const store = await startOneSetWorkout();
    const workoutId = store.workoutId!;
    await store.logCurrentSet();
    const set = store.exercises[0]!.sets[0]!;
    const setClientId = set.clientId;

    await store.undoSet(store.exercises[0]!.workoutExerciseId, 0);
    const deleted = outbox().find((i) => i.type === "delete_set")!;
    expect(deleted.payload).toEqual({ workoutId, setClientId });
    expect(store.exercises[0]!.sets[0]!.logged).toBe(false);
  });
});
