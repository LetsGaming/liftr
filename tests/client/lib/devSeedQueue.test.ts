// @vitest-environment jsdom
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeIdb } from "../helpers/fakeIdb";

vi.mock("idb", async () => ({ openDB: (await import("../helpers/fakeIdb")).openDB }));

import { seedDevLiveRun, seedDevQueue } from "~client/lib/devSeedQueue";
import { loadLiveRunFixes, loadLiveRunSession } from "~client/lib/idb";
import { currentScope, startSession } from "~client/lib/ownerScope";
import { loadSyncQueue } from "~client/lib/syncQueue";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("dev seed of the sync queue", () => {
  it("fills every section of the screen, also when it runs twice", async () => {
    setActivePinia(createPinia());
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ id: "owner" })));
    Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
    fakeIdb.reset();
    await startSession("token");

    await seedDevQueue();
    await seedDevQueue();

    const queue = await loadSyncQueue();
    expect(queue.own.map((item) => item.firstRejectedAt !== undefined)).toEqual([true, true]);
    expect(queue.moved).toHaveLength(1);
    expect(queue.moved[0]!.hasRun).toBe(true);
    expect(queue.unassigned).toHaveLength(1);
    expect(queue.unassigned[0]!.hasWorkout).toBe(true);
  });
});

describe("dev seed of the unsaved live run", () => {
  it("stores a finished run with a track, also when it runs twice", async () => {
    setActivePinia(createPinia());
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ id: "owner" })));
    fakeIdb.reset();
    await startSession("token");

    await seedDevLiveRun();
    await seedDevLiveRun();

    const session = await loadLiveRunSession(currentScope());
    expect(session?.finishedAtMs).not.toBeNull();
    expect(await loadLiveRunFixes(session!.clientId)).toHaveLength(60);
  });
});
