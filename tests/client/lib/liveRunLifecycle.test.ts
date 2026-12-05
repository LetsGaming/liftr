// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeIdb } from "../helpers/fakeIdb";

const { native } = vi.hoisted(() => ({
  native: { stop: vi.fn(), clear: vi.fn(), status: vi.fn(), start: vi.fn(), readAfter: vi.fn(), addListener: vi.fn() },
}));

vi.mock("idb", async () => ({ openDB: (await import("../helpers/fakeIdb")).openDB }));
vi.mock("@capacitor/core", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  registerPlugin: () => native,
}));
vi.mock("~client/lib/platform", () => ({ isAndroid: () => true, isNative: () => false }));

import { saveLiveRunSession } from "~client/lib/idb";
import { currentScope, startSession } from "~client/lib/ownerScope";
import { hasUnsavedRun } from "~client/lib/liveRunLifecycle";
import { deleteMyAccount, logout } from "~client/services/authService";

const session = { clientId: "run-of-anna", name: null, plannedRouteId: null, startedAtMs: 1, pauses: [], finishedAtMs: null };

beforeEach(async () => {
  localStorage.clear();
  fakeIdb.reset();
  vi.clearAllMocks();
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ id: "anna" })));
  await startSession("token-anna");
  await saveLiveRunSession(session, currentScope());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the live run at the end of a session", () => {
  it("counts as unsaved data", async () => {
    expect(await hasUnsavedRun()).toBe(true);
    fakeIdb.stores.liveRun!.clear();
    expect(await hasUnsavedRun()).toBe(false);
  });

  it("stops recording at logout and stays", async () => {
    await logout();

    expect(native.stop).toHaveBeenCalled();
    expect(native.clear).not.toHaveBeenCalled();
    expect(fakeIdb.stores.liveRun!.size).toBe(1);
  });

  it("goes with a deleted account", async () => {
    await deleteMyAccount();

    expect(native.stop).toHaveBeenCalled();
    expect(native.clear).toHaveBeenCalledWith({ session: "run-of-anna" });
    expect(fakeIdb.stores.liveRun!.size).toBe(0);
  });
});
