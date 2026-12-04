// @vitest-environment jsdom
import { syncItemSchema } from "@liftr/shared";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OutboxItem } from "~client/lib/idb";

const outbox = vi.hoisted(() => new Map<string, unknown>());

// IndexedDB is the only fake: both stores run for real. put() clones through JSON, so the test
// sees what the server would receive.
vi.mock("~client/lib/idb", () => ({
  enqueueOutboxItem: vi.fn(async (item: { clientId: string }) => {
    outbox.set(item.clientId, JSON.parse(JSON.stringify(item)));
  }),
  listOutboxItems: vi.fn(async () => Array.from(outbox.values())),
  removeOutboxItem: vi.fn(),
  saveActiveWorkout: vi.fn(),
  loadActiveWorkout: vi.fn(),
  clearActiveWorkout: vi.fn(),
}));

import { useActiveWorkoutStore } from "~client/stores/activeWorkoutStore";

beforeEach(() => {
  outbox.clear();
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
