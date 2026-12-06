// @vitest-environment jsdom
import { syncItemSchema } from "@liftr/shared";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OutboxItem } from "~client/lib/idb";

const { outbox, writes } = vi.hoisted(() => ({
  outbox: new Map<string, unknown>(),
  writes: [] as { clientId: string; activeWorkout: unknown }[],
}));

// IndexedDB is the only fake: both stores run for real. put() clones through JSON, so the test
// sees what the server would receive.
vi.mock("~client/lib/idb", () => ({
  enqueueOutboxItem: vi.fn(async (item: { clientId: string }) => {
    outbox.set(item.clientId, JSON.parse(JSON.stringify(item)));
  }),
  listOutboxItems: vi.fn(async () => Array.from(outbox.values())),
  removeOutboxItem: vi.fn(),
  enqueueWithActiveWorkout: vi.fn(async (item: { clientId: string }, activeWorkout: unknown) => {
    outbox.set(item.clientId, JSON.parse(JSON.stringify(item)));
    writes.push({ clientId: item.clientId, activeWorkout });
  }),
  saveActiveWorkout: vi.fn(),
  loadActiveWorkout: vi.fn(),
  clearActiveWorkout: vi.fn(),
}));

import { useActiveWorkoutStore } from "~client/stores/activeWorkoutStore";

beforeEach(() => {
  outbox.clear();
  writes.length = 0;
  localStorage.setItem("liftr.token", "test-token");
  setActivePinia(createPinia());
  // Offline keeps every item in the outbox: no flush runs.
  Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
});

describe("activeWorkoutStore: sync contract", () => {
  it("every item the active workout store enqueues parses with syncItemSchema", async () => {
    const store = useActiveWorkoutStore();

    await store.start("routine-1", "Push", [
      { exerciseId: "bench", name: "Bench Press", isBodyweight: false, targetSets: [{ reps: 5, weightKg: 60 }] },
      { exerciseId: "pullup", name: "Pull-up", isBodyweight: true, targetSets: [{ reps: 8, weightKg: null, kind: "failure" }] },
    ]);
    store.setCurrentSetRpe(8);
    store.setCurrentSetNotes("felt heavy");
    await store.logCurrentSet();
    await store.logCurrentSet();
    await store.addExercise({ exerciseId: "dip", name: "Dip", isBodyweight: true, targetSets: [{ reps: 8, weightKg: null }] });
    store.setWorkoutNotes("good session");
    await store.finish();

    await store.start(null, "Quick Start", [
      { exerciseId: "squat", name: "Squat", isBodyweight: false, targetSets: [{ reps: 5, weightKg: null }] },
    ]);
    await store.logCurrentSet();
    await store.finish();

    const sent = (Array.from(outbox.values()) as OutboxItem[]).map(({ clientId, type, payload }) => ({ clientId, type, payload }));
    expect(sent.map((item) => item.type)).toEqual([
      "start_workout",
      "log_set",
      "log_set",
      "add_exercise",
      "finish_workout",
      "start_workout",
      "log_set",
      "finish_workout",
    ]);
    // Zod strips unknown keys, so a renamed optional field still parses. Comparing the round trip
    // catches that.
    for (const item of sent) {
      expect(JSON.parse(JSON.stringify(syncItemSchema.parse(item)))).toEqual(item);
    }
  });
});

describe("activeWorkoutStore: undo", () => {
  it("queues a delete_set that parses, together with the active workout", async () => {
    const store = useActiveWorkoutStore();
    await store.start(null, "Push", [
      { exerciseId: "bench", name: "Bench Press", isBodyweight: false, targetSets: [{ reps: 5, weightKg: 60 }, { reps: 5, weightKg: 60 }] },
    ]);
    await store.logCurrentSet();
    const logged = (Array.from(outbox.values()) as OutboxItem[]).find((item) => item.type === "log_set")!;

    await store.undoSet(store.exercises[0]!.workoutExerciseId, 0);

    const del = (Array.from(outbox.values()) as OutboxItem[]).find((item) => item.type === "delete_set")!;
    const { clientId, type, payload } = del;
    expect(syncItemSchema.parse({ clientId, type, payload })).toMatchObject({ payload: { workoutId: store.workoutId, setClientId: logged.clientId } });
    expect(writes.at(-1)!.clientId).toBe(del.clientId);
    expect((writes.at(-1)!.activeWorkout as { exercises: { sets: { logged: boolean }[] }[] }).exercises[0]!.sets[0]!.logged).toBe(false);
  });
});

const bench = {
  exerciseId: "bench",
  name: "Bench Press",
  isBodyweight: false,
  targetSets: [
    { reps: 5, weightKg: 60 },
    { reps: 5, weightKg: 60 },
  ],
};
const queued = () => Array.from(outbox.values()) as OutboxItem[];

describe("activeWorkoutStore: durability", () => {
  it("writes each queued item together with the active workout it belongs to", async () => {
    const store = useActiveWorkoutStore();
    await store.start(null, "Push", [bench]);
    await store.logCurrentSet();
    await store.addExercise({ ...bench, exerciseId: "dip" });
    await store.finish();

    expect(writes.map((w) => w.clientId)).toEqual(queued().map((item) => item.clientId));
    const [started, logged, added, finished] = writes.map((w) => w.activeWorkout) as [
      { exercises: { sets: { logged: boolean }[] }[] },
      { exercises: { sets: { logged: boolean }[] }[] },
      { exercises: unknown[] },
      null,
    ];
    expect(started.exercises[0]!.sets[0]!.logged).toBe(false);
    expect(logged.exercises[0]!.sets[0]!.logged).toBe(true);
    expect(added.exercises).toHaveLength(2);
    expect(finished).toBeNull();
  });

  it("a second tap on finish enqueues one item", async () => {
    const store = useActiveWorkoutStore();
    await store.start(null, "Push", [bench]);

    await Promise.all([store.finish(), store.finish()]);

    expect(queued().filter((item) => item.type === "finish_workout")).toHaveLength(1);
    expect(store.isActive).toBe(false);
  });

  it("accepts no set once finish has started", async () => {
    const store = useActiveWorkoutStore();
    await store.start(null, "Push", [bench]);

    const finishing = store.finish();
    await store.logCurrentSet();
    await finishing;

    expect(queued().map((item) => item.type)).toEqual(["start_workout", "finish_workout"]);
  });

  it("accepts no new set more than 24 h after the start", async () => {
    const store = useActiveWorkoutStore();
    await store.start(null, "Push", [bench]);
    store.$patch({ startedAt: Date.now() - 86_400_000 - 1000 });

    expect(store.isExpired()).toBe(true);
    expect(await store.logCurrentSet()).toBeNull();
    expect(store.currentSet!.index).toBe(0);
    expect(queued().map((item) => item.type)).toEqual(["start_workout"]);
  });

  it("accepts a set shortly before the 24 h limit", async () => {
    const store = useActiveWorkoutStore();
    await store.start(null, "Push", [bench]);
    store.$patch({ startedAt: Date.now() - 86_400_000 + 60_000 });

    await store.logCurrentSet();

    expect(queued().map((item) => item.type)).toEqual(["start_workout", "log_set"]);
  });

  it("sends the local day with a finish", async () => {
    vi.stubEnv("TZ", "Europe/Berlin");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-09T23:30:00Z"));
    const store = useActiveWorkoutStore();
    await store.start(null, "Quick Start", [
      { exerciseId: "squat", name: "Squat", isBodyweight: false, targetSets: [{ reps: 5, weightKg: null }] },
    ]);
    await store.finish();

    const finish = Array.from(outbox.values() as Iterable<OutboxItem>).find((i) => i.type === "finish_workout");
    expect(finish?.payload).toMatchObject({ endedAt: "2026-03-09T23:30:00.000Z", localDate: "2026-03-10" });
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });
});
