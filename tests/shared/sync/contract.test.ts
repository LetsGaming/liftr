import { SYNC_MAX_BATCH, syncItemSchema } from "@liftr/shared";
import { describe, expect, it } from "vitest";

const logSet = (payload: Record<string, unknown> = {}) => ({
  clientId: "c1",
  type: "log_set",
  payload: { workoutExerciseId: "we-1", setIndex: 0, weightKg: 60, reps: 5, loggedAt: "2026-01-01T10:00:00.000Z", ...payload },
});

const finish = (payload: Record<string, unknown> = {}) => ({
  clientId: "c2",
  type: "finish_workout",
  payload: { workoutId: "w-1", endedAt: "2026-01-01T11:00:00.000Z", ...payload },
});

describe("syncItemSchema", () => {
  it("coerces wire dates to Date and defaults a missing set kind to normal", () => {
    const item = syncItemSchema.parse(logSet());
    expect(item.payload).toMatchObject({ kind: "normal", loggedAt: new Date("2026-01-01T10:00:00.000Z") });
  });

  it("reduces a pausedSeconds above 24h to 24h", () => {
    expect(syncItemSchema.parse(finish({ pausedSeconds: 172_800 })).payload).toMatchObject({ pausedSeconds: 86_400 });
  });

  it("raises a negative pausedSeconds to 0", () => {
    expect(syncItemSchema.parse(finish({ pausedSeconds: -60 })).payload).toMatchObject({ pausedSeconds: 0 });
  });

  it("defaults a missing pausedSeconds to 0", () => {
    expect(syncItemSchema.parse(finish()).payload).toMatchObject({ pausedSeconds: 0 });
  });

  it.each([
    ["weightKg above 1000", logSet({ weightKg: 1000.5 })],
    ["negative weightKg", logSet({ weightKg: -1 })],
    ["reps above 1000", logSet({ reps: 1001 })],
    ["rpe below 1", logSet({ rpe: 0 })],
    ["rpe above 10", logSet({ rpe: 11 })],
    ["set notes above 500 characters", logSet({ notes: "x".repeat(501) })],
    ["a fractional pausedSeconds", finish({ pausedSeconds: 1.5 })],
    ["an unknown type", { clientId: "c3", type: "delete_set", payload: {} }],
    ["an empty clientId", { ...logSet(), clientId: "" }],
  ])("rejects %s", (_label, item) => {
    expect(syncItemSchema.safeParse(item).success).toBe(false);
  });

  it("caps a batch at 200 items", () => {
    expect(SYNC_MAX_BATCH).toBe(200);
  });
});

describe("syncItemSchema: finish_workout localDate", () => {
  const item = (payload: object) => ({
    clientId: "c1",
    type: "finish_workout",
    payload: { workoutId: "w1", endedAt: "2026-03-09T23:30:00Z", ...payload },
  });

  it("keeps localDate and still accepts an item queued without it", () => {
    expect(syncItemSchema.parse(item({ localDate: "2026-03-10" })).payload).toMatchObject({ localDate: "2026-03-10" });
    expect(syncItemSchema.safeParse(item({})).success).toBe(true);
  });
});

describe("syncItemSchema: finish_workout with an unusable localDate", () => {
  it.each([null, 20260310, {}])("drops %j and keeps the finish", (localDate) => {
    const parsed = syncItemSchema.parse(finish({ localDate }));
    expect(parsed.payload).toMatchObject({ workoutId: "w-1" });
    expect((parsed.payload as { localDate?: string }).localDate).toBeUndefined();
  });
});

describe("delete_set", () => {
  const deleteSet = (payload: Record<string, unknown> = {}) => ({
    clientId: "c3",
    type: "delete_set",
    payload: { workoutId: "w-1", setClientId: "c1", ...payload },
  });

  it("parses a delete_set item", () => {
    expect(syncItemSchema.parse(deleteSet()).payload).toEqual({ workoutId: "w-1", setClientId: "c1" });
  });

  it("rejects a delete_set item without the set", () => {
    expect(syncItemSchema.safeParse(deleteSet({ setClientId: "" })).success).toBe(false);
  });
});
