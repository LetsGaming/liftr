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
import { changeDisplayName, deleteMyAccount, getMe, logout } from "~client/services/authService";
import { getBodyweightLogs, logBodyweight } from "~client/services/bodyweightService";
import { createExercise, getExerciseHistory } from "~client/services/exerciseService";
import { getHistoryPage, getWeeklyVolume } from "~client/services/historyService";
import { getOverallRank } from "~client/services/overallRankService";
import {
  createPlannedRoute,
  deletePlannedRoute,
  getPlannedRouteDetail,
  getPlannedRoutes,
  previewPlannedRoute,
  updatePlannedRoute,
} from "~client/services/plannedRouteService";
import { getPrs } from "~client/services/prService";
import { getRankEvents } from "~client/services/rankEventsService";
import { getRanks } from "~client/services/rankService";
import { getReadiness } from "~client/services/readinessService";
import { createRoutine, deleteRoutine, endMesocycle, getRoutines, startMesocycle, suggestExercises, updateRoutine } from "~client/services/routineService";
import { getRunOverallRank, getRunPrs, getRunRanks } from "~client/services/runRankService";
import { deleteRun, getRunDetail, getRuns, importRunFile, logManualRun } from "~client/services/runService";
import { getGymSetup, getOwnedEquipment, getProfile, saveGymSetup, saveOwnedEquipment, saveProfile } from "~client/services/settingsService";
import { getStreak } from "~client/services/streakService";
import { postSyncBatch } from "~client/services/syncService";
import { deleteWorkout, getWorkout } from "~client/services/workoutService";
import { getXp } from "~client/services/xpService";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let respond: (url: string, init?: RequestInit) => Promise<Response>;
const online = (marker: string) => {
  respond = async (url) => json({ marker, url, sets: [marker], equipment: [marker], results: [], exercises: [] });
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
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => respond(url, init)));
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
  ["weekly volume", getWeeklyVolume],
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


const RUN_COPIES = ["runs", "run ranks", "run records", "run overall rank", "first history page", "weekly volume", "XP", "streak"];

const EDITS: [string, () => Promise<unknown>, string[]][] = [
  ["creating a routine", () => createRoutine("Push", []), ["routines"]],
  ["changing a routine", () => updateRoutine("r1", { name: "Pull" }), ["routines", "first history page", "weekly volume"]],
  ["deleting a routine", () => deleteRoutine("r1"), ["routines"]],
  ["starting a mesocycle", () => startMesocycle("r1", 4), ["routines"]],
  ["ending a mesocycle", () => endMesocycle("r1"), ["routines"]],
  ["creating a planned route", () => createPlannedRoute("Park", []), ["planned routes"]],
  ["changing a planned route", () => updatePlannedRoute("p1", { name: "Wald" }), ["planned routes"]],
  ["deleting a planned route", () => deletePlannedRoute("p1"), ["planned routes"]],
  ["saving the profile", () => saveProfile({ workoutsPerWeek: 3 }), ["streak", "bodyweight"]],
  ["logging bodyweight", () => logBodyweight("2026-12-05", 80), ["bodyweight"]],
  ["logging a run", () => logManualRun({ name: null, startedAt: "2026-12-05T10:00:00Z", distanceM: 5000, durationS: 1500 }), RUN_COPIES],
  ["importing a run file", () => importRunFile(new File(["x"], "a.gpx")), RUN_COPIES],
  ["importing a watch workout", () => api.post("/api/runs/healthconnect", {}), RUN_COPIES],
  ["deleting a run", () => deleteRun("r1"), RUN_COPIES],
  [
    "deleting a workout",
    () => deleteWorkout("w1"),
    ["first history page", "weekly volume", "exercise history", "ranks", "overall rank", "records", "rank events", "XP", "streak", "readiness"],
  ],
];

const HARMLESS: [string, () => Promise<unknown>][] = [
  ["a sync of the unsent entries", () => postSyncBatch([])],
  ["a route preview", () => previewPlannedRoute([])],
  ["a routine suggestion", () => suggestExercises(["chest"])],
  ["a new custom exercise", () => createExercise({ slug: "x", name: "X", movementPattern: "squat", isBodyweight: false })],
  ["a new display name", () => changeDisplayName("Anna")],
];

/** A server that answers neither way until the request is aborted. */
const silent = () => {
  respond = (_url, init) =>
    new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
};

const readAll = async () => {
  for (const [, read] of READABLE_OFFLINE) await read();
};

/** The names of the reads that have no copy now. */
const withoutCopy = async () => {
  offline();
  const missing: string[] = [];
  for (const [name, read] of READABLE_OFFLINE) await read().catch(() => missing.push(name));
  return missing.sort();
};

describe("offline copy after a change", () => {
  it.each(EDITS)("%s: a failed reload does not return the data from before", async (_name, edit, dropped) => {
    await readAll();
    online("after");

    await edit();

    expect(await withoutCopy()).toEqual([...dropped].sort());
  });

  it.each(HARMLESS)("%s keeps every copy", async (_name, write) => {
    await readAll();

    await write();

    expect(await withoutCopy()).toEqual([]);
  });

  it.each([
    ["rejected", () => status(400)],
    ["failed on the server", () => status(500)],
    ["sent without a connection", () => offline()],
  ])("an edit that was %s keeps the copy", async (_name, fail) => {
    await getRoutines();
    fail();

    await createRoutine("Push", []).catch(() => {});
    offline();

    expect(await getRoutines()).toMatchObject({ marker: "first" });
  });

  it("an edit with a 504 of a proxy has an unknown result and drops the copy", async () => {
    await getRoutines();
    status(504);

    await createRoutine("Push", []).catch(() => {});
    offline();

    await expect(getRoutines()).rejects.toThrow("Failed to fetch");
  });

  it("an edit that timed out has an unknown result and drops the copy", async () => {
    vi.useFakeTimers();
    await getRoutines();
    silent();

    const edit = expect(createRoutine("Push", [])).rejects.toMatchObject({ status: 0 });
    await vi.advanceTimersByTimeAsync(20_000);
    await edit;
    offline();

    await expect(getRoutines()).rejects.toThrow("Failed to fetch");
  });

  it("a sync that times out keeps every copy, and a slow server still gives them after 5 seconds", async () => {
    vi.useFakeTimers();
    await readAll();
    silent();
    const sync = expect(postSyncBatch([])).rejects.toMatchObject({ status: 0 });
    await vi.advanceTimersByTimeAsync(20_000);
    await sync;

    for (const [name, read] of READABLE_OFFLINE) {
      let shown = false;
      const result = read().then(() => (shown = true), () => {});
      await vi.advanceTimersByTimeAsync(5_000);
      expect(shown, name).toBe(true);
      await vi.advanceTimersByTimeAsync(15_000);
      await result;
    }
  });

  it("the streak copy of one day is still shown on the next day, and an edit still drops it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 2, 9, 12));
    await getStreak();
    expect(fetch).toHaveBeenLastCalledWith("/api/streak?date=2026-03-09", expect.anything());
    vi.setSystemTime(new Date(2026, 2, 10, 12));
    offline();

    expect(await getStreak()).toMatchObject({ marker: "first" });
    expect(fetch).toHaveBeenLastCalledWith("/api/streak?date=2026-03-10", expect.anything());

    online("after");
    await saveProfile({ workoutsPerWeek: 3 });
    offline();
    await expect(getStreak()).rejects.toThrow("Failed to fetch");
  });

  /** Answers a GET only when the test says so, and everything else at once. */
  const holdReads = (writeAnswer: unknown = { marker: "written" }) => {
    const held: ((response: Response) => void)[] = [];
    respond = (_url, init) => ((init?.method ?? "GET") === "GET" ? new Promise((resolve) => held.push(resolve)) : Promise.resolve(json(writeAnswer)));
    return held;
  };

  it("a read that was in flight during an edit does not store its older answer", async () => {
    await getRoutines();
    const held = holdReads();
    const read = getRoutines();
    await updateRoutine("r1", { name: "Pull" });

    held[0]!(json({ marker: "older" }));
    await read;
    offline();

    await expect(getRoutines()).rejects.toThrow("Failed to fetch");
  });

  it("a read that started during an edit does not store its answer either", async () => {
    let finishWrite!: (response: Response) => void;
    let finishRead!: (response: Response) => void;
    respond = (_url, init) =>
      new Promise((resolve) => ((init?.method ?? "GET") === "GET" ? (finishRead = resolve) : (finishWrite = resolve)));
    const edit = updateRoutine("r1", { name: "Pull" });
    const read = getRoutines();
    finishWrite(json({}));
    await edit;

    finishRead(json({ marker: "perhaps older" }));
    await read;
    offline();

    await expect(getRoutines()).rejects.toThrow("Failed to fetch");
  });

  it("an older read does not replace the saved profile", async () => {
    await getProfile();
    const held = holdReads({ workoutsPerWeek: 3 });
    const read = getProfile();
    await saveProfile({ workoutsPerWeek: 3 });

    held[0]!(json(null));
    await read;
    offline();

    expect(await getProfile()).toEqual({ workoutsPerWeek: 3 });
  });

  it("a read that fails after an edit does not return the data from before", async () => {
    await getRoutines();
    let failRead!: (err: Error) => void;
    respond = (_url, init) =>
      (init?.method ?? "GET") === "GET" ? new Promise((_resolve, reject) => (failRead = reject)) : Promise.resolve(json({}));
    const read = expect(getRoutines()).rejects.toThrow("Failed to fetch");
    await deleteRoutine("r1");

    failRead(new TypeError("Failed to fetch"));

    await read;
  });

  it.each([
    ["equipment", () => saveOwnedEquipment(["kettlebell"]), getOwnedEquipment, ["kettlebell"], { equipment: ["kettlebell"] }],
    ["gym setup", () => saveGymSetup({ plates: [] } as never), getGymSetup, { plates: [] }, { plates: [] }],
  ])("saved %s replaces the copy", async (_name, save, read, expected, answer) => {
    await read();
    respond = async () => json(answer);
    await save();
    offline();

    expect(await read()).toEqual(expected);
  });
});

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
