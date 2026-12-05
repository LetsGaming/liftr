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

import { getToken, setServerUrl, setToken, setUserId } from "~client/lib/api";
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
import { getRunDetail, getRuns } from "~client/services/runService";
import { getGymSetup, getOwnedEquipment, getProfile } from "~client/services/settingsService";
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
