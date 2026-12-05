// @vitest-environment jsdom
//
// Real services, api.ts, ownerScope.ts and idb.ts: only the `idb` package and `fetch` are fakes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeIdb } from "../helpers/fakeIdb";

const platform = vi.hoisted(() => ({ native: false }));
vi.mock("~client/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~client/lib/platform")>()),
  isNative: () => platform.native,
}));
vi.mock("idb", async () => ({ openDB: (await import("../helpers/fakeIdb")).openDB }));

import { api, getToken, setServerUrl, setToken, setUserId } from "~client/lib/api";
import { deleteMyAccount, getMe, logout } from "~client/services/authService";
import { getBodyweightLogs } from "~client/services/bodyweightService";
import { getExerciseHistory } from "~client/services/exerciseService";
import { getHistoryPage } from "~client/services/historyService";
import { getOverallRank } from "~client/services/overallRankService";
import { getPlannedRouteDetail, getPlannedRoutes } from "~client/services/plannedRouteService";
import { getPrs } from "~client/services/prService";
import { getRankEvents } from "~client/services/rankEventsService";
import { getRanks } from "~client/services/rankService";
import { getReadiness } from "~client/services/readinessService";
import { getRoutines } from "~client/services/routineService";
import { getRunOverallRank, getRunPrs, getRunRanks } from "~client/services/runRankService";
import { getRunDetail, getRuns, importRunFile } from "~client/services/runService";
import { getGymSetup, getOwnedEquipment, getProfile, saveProfile } from "~client/services/settingsService";
import { getStreak } from "~client/services/streakService";
import { getWorkout } from "~client/services/workoutService";
import { getXp } from "~client/services/xpService";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let respond: (url: string) => Promise<Response>;
const online = (marker: string) => {
  respond = async (url) => json({ marker, url, sets: [marker], equipment: [marker] });
};
const offline = () => {
  respond = async () => {
    throw new TypeError("Failed to fetch");
  };
};
const status = (code: number, error = "x") => {
  respond = async () => json({ error }, code);
};

const signIn = (user: string) => {
  setToken(`token-${user}`);
  setUserId(user);
};

beforeEach(() => {
  platform.native = false;
  localStorage.clear();
  fakeIdb.reset();
  vi.stubGlobal("fetch", vi.fn((url: string) => respond(url)));
  signIn("anna");
  online("first");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const READABLE_OFFLINE: [string, () => Promise<unknown>][] = [
  ["routines", getRoutines],
  ["profile", getProfile],
  ["owned equipment", getOwnedEquipment],
  ["gym setup", getGymSetup],
  ["exercise history", () => getExerciseHistory("e1")],
  ["ranks", getRanks],
  ["overall rank", getOverallRank],
  ["XP", getXp],
  ["streak", getStreak],
  ["readiness", getReadiness],
  ["bodyweight", getBodyweightLogs],
  ["first history page", () => getHistoryPage()],
  ["records", getPrs],
  ["rank events", getRankEvents],
  ["run ranks", () => getRunRanks("run")],
  ["run records", getRunPrs],
  ["run overall rank", getRunOverallRank],
  ["runs", getRuns],
  ["planned routes", getPlannedRoutes],
];

const ONLINE_ONLY: [string, () => Promise<unknown>][] = [
  ["account", getMe],
  ["workout detail", () => getWorkout("w1")],
  ["run detail", () => getRunDetail("r1")],
  ["planned route detail", () => getPlannedRouteDetail("p1")],
  ["older history page", () => getHistoryPage("c1")],
];

describe("offline copy", () => {
  it.each(READABLE_OFFLINE)("%s: shows the last answer while the server is unreachable", async (_name, read) => {
    const first = await read();
    offline();

    expect(await read()).toEqual(first);
  });

  it.each(ONLINE_ONLY)("%s: needs the server", async (_name, read) => {
    await read();
    offline();

    await expect(read()).rejects.toThrow("Failed to fetch");
  });

  it("asks the server first, so a copy never hides newer data", async () => {
    await getRoutines();
    online("second");

    expect(await getRoutines()).toMatchObject({ marker: "second" });
    offline();
    expect(await getRoutines()).toMatchObject({ marker: "second" });
  });

  it.each([502, 503, 504])("uses the copy for a %i of a proxy without its server", async (code) => {
    await getRoutines();
    status(code);

    expect(await getRoutines()).toMatchObject({ marker: "first" });
  });

  it.each([401, 403, 404, 500])("does not hide an answer %i behind the copy", async (code) => {
    await getRoutines();
    status(code, code === 401 ? "unauthorized" : "x");

    await expect(getRoutines()).rejects.toMatchObject({ status: code });
  });

  it("uses the copy after 5 seconds without an answer, and keeps the late answer", async () => {
    await getRoutines();
    vi.useFakeTimers();
    let answer!: (response: Response) => void;
    respond = () => new Promise((resolve) => (answer = resolve));

    const read = getRoutines();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await read).toMatchObject({ marker: "first" });

    answer(json({ marker: "late" }));
    await vi.advanceTimersByTimeAsync(0);
    offline();
    expect(await getRoutines()).toMatchObject({ marker: "late" });
  });

  it("never gives one user the copy of another user", async () => {
    await getRoutines();
    signIn("ben");
    offline();

    await expect(getRoutines()).rejects.toThrow("Failed to fetch");
  });

  it("never gives one server the copy of another server", async () => {
    platform.native = true;
    setServerUrl("https://one.example");
    await getRoutines();
    setServerUrl("https://other.example");
    offline();

    await expect(getRoutines()).rejects.toThrow("Failed to fetch");
    setServerUrl("https://one.example");
    await expect(getRoutines()).resolves.toBeDefined();
  });

  it("does not store an answer for a session that ended meanwhile", async () => {
    let answer!: (response: Response) => void;
    respond = () => new Promise((resolve) => (answer = resolve));
    const read = getRoutines();
    await vi.waitFor(() => expect(answer).toBeDefined());
    signIn("ben");
    answer(json({ marker: "anna" }));
    await read;
    offline();

    await expect(getRoutines()).rejects.toThrow("Failed to fetch");
    signIn("anna");
    await expect(getRoutines()).rejects.toThrow("Failed to fetch");
  });

  /** A request that gets its answer only when the test calls `answer`. */
  const hold = () => {
    const held = { answer: (_response: Response) => {}, fail: (_err: Error) => {} };
    respond = () =>
      new Promise((resolve, reject) => {
        held.answer = resolve;
        held.fail = reject;
      });
    return held;
  };

  /** Stores a copy, then moves the clock on. */
  const readAndWait = async () => {
    vi.useFakeTimers();
    await getRoutines();
    await vi.advanceTimersByTimeAsync(1_000);
  };

  const settled = (read: Promise<unknown>) => {
    const state = { done: false };
    read.then(
      () => (state.done = true),
      () => (state.done = true),
    );
    return state;
  };

  it.each([
    ["a write", async () => void (await api.post("/api/routines", {}))],
    [
      "a rejected write",
      async () => {
        status(500);
        await api.patch("/api/routines/r1", {}).catch(() => {});
      },
    ],
    [
      "a write that never got an answer",
      async () => {
        offline();
        await api.del("/api/routines/r1").catch(() => {});
      },
    ],
    ["a run import", async () => void (await importRunFile(new File(["x"], "a.gpx")))],
  ])("after %s, a slow read does not return the older copy", async (_name, write) => {
    await readAndWait();
    await write();
    const held = hold();

    const read = getRoutines();
    const state = settled(read);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(state.done).toBe(false);

    held.answer(json({ marker: "new" }));
    expect(await read).toMatchObject({ marker: "new" });
  });

  it("after a write, an unreachable server still gives the older copy", async () => {
    await readAndWait();
    await api.post("/api/routines", {});
    offline();

    expect(await getRoutines()).toMatchObject({ marker: "first" });
  });

  it("a copy from a request that started before a write counts as older than it", async () => {
    vi.useFakeTimers();
    const held = hold();
    const early = getRoutines();
    await vi.advanceTimersByTimeAsync(1_000);
    online("write");
    await api.post("/api/routines", {});
    await vi.advanceTimersByTimeAsync(1_000);
    held.answer(json({ marker: "before the write" }));
    await early;
    hold();

    const state = settled(getRoutines());
    await vi.advanceTimersByTimeAsync(6_000);

    expect(state.done).toBe(false);
  });

  it("a read after a write gives a copy that may stand in for a slow server again", async () => {
    await readAndWait();
    await api.post("/api/routines", {});
    await vi.advanceTimersByTimeAsync(1_000);
    await getRoutines();
    hold();

    const read = getRoutines();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(await read).toMatchObject({ marker: "first" });
  });

  it("a saved profile replaces the copy, also the one that says there is none", async () => {
    respond = async () => json(null);
    await getProfile();
    respond = async () => json({ workoutsPerWeek: 3 });
    await saveProfile({ workoutsPerWeek: 3 });
    offline();

    expect(await getProfile()).toEqual({ workoutsPerWeek: 3 });
  });

  it("asks the server without waiting for the copy", async () => {
    await getRoutines();
    vi.mocked(fetch).mockClear();

    const read = getRoutines();

    expect(fetch).toHaveBeenCalledTimes(1);
    await read;
  });

  it("does not give the copy of a session that ended while the server was slow", async () => {
    await readAndWait();
    const held = hold();
    const read = getRoutines();
    const state = settled(read);
    await vi.advanceTimersByTimeAsync(1_000);
    setToken("");

    await vi.advanceTimersByTimeAsync(6_000);
    expect(state.done).toBe(false);

    held.answer(json({ error: "unauthorized" }, 401));
    await expect(read).rejects.toMatchObject({ status: 401 });
  });

  it("a 401 that arrives after the copy was shown still ends the session and removes the copies", async () => {
    await readAndWait();
    const held = hold();
    const read = getRoutines();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await read).toMatchObject({ marker: "first" });

    held.answer(json({ error: "unauthorized" }, 401));
    await vi.advanceTimersByTimeAsync(0);

    expect(getToken()).toBe("");
    signIn("anna");
    offline();
    await expect(getRoutines()).rejects.toThrow("Failed to fetch");
  });

  it.each([
    ["logout", logout],
    ["account deletion", deleteMyAccount],
  ])("%s removes the copies from the device", async (_name, end) => {
    await getRoutines();

    await end();

    expect(getToken()).toBe("");
    signIn("anna");
    offline();
    await expect(getRoutines()).rejects.toThrow("Failed to fetch");
  });
});
