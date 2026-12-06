// @vitest-environment jsdom
// The way from a saved http:// server address to https://: real stores, idb.ts and api.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeIdb } from "../helpers/fakeIdb";

vi.mock("idb", async () => ({ openDB: (await import("../helpers/fakeIdb")).openDB }));
vi.mock("~client/lib/platform", () => ({ isNative: () => true, isAndroid: () => false }));

import { useServerConnection } from "~client/composables/useServerConnection";
import { startSession } from "~client/lib/ownerScope";
import { claimGroup, countNeedingAttention, loadSyncQueue } from "~client/lib/syncQueue";

const OLD = "http://192.168.1.5:3001|anna";
const NEW = "https://liftr.example.com|anna";

const store = (name: "outbox" | "activeWorkout") => fakeIdb.stores[name] as Map<string, { scope?: string }>;
const requested: string[] = [];

beforeEach(() => {
  localStorage.clear();
  fakeIdb.reset();
  requested.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      requested.push(url);
      const body = url.endsWith("/api/health") ? { service: "liftr" } : { id: "anna", name: "Anna", username: "anna" };
      return new Response(JSON.stringify(body), { status: 200 });
    }),
  );
});

afterEach(() => vi.unstubAllGlobals());

describe("moving from an http to an https server address", () => {
  it("keeps the unsent entries and offers to move them to the new address", async () => {
    localStorage.setItem("liftr.serverUrl", "http://192.168.1.5:3001");
    localStorage.setItem("liftr.token", "old-token");
    localStorage.setItem("liftr.userId", "anna");
    store("outbox").set("set-1", { clientId: "set-1", type: "log_set", payload: {}, queuedAt: 1, scope: OLD } as never);
    store("activeWorkout").set(`current|${OLD}`, { workoutId: "w1", scope: OLD, exercises: [] } as never);

    expect(await useServerConnection().verifyAndSave("liftr.example.com")).toBe(true);
    await startSession("new-token");

    const queue = await loadSyncQueue();
    expect(queue.moved).toMatchObject([{ scope: OLD, hasWorkout: true, items: [{ clientId: "set-1" }] }]);
    expect(await countNeedingAttention()).toBe(2);

    expect(await claimGroup(queue.moved[0]!, NEW)).toBe(true);
    expect(store("outbox").get("set-1")?.scope).toBe(NEW);
    expect(store("activeWorkout").get(`current|${NEW}`)?.scope).toBe(NEW);
    expect(requested.filter((url) => url.startsWith("http://"))).toEqual([]);
  });
});
