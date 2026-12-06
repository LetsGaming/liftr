// healthConnect.ts's requestHealthConnectPermissions() used to crash with "permissions.every is
// not a function": capacitor-health@8.2.0's TS types claim `permissions` is an array of
// per-permission objects, but the real native Kotlin (HealthPlugin.kt grantedPermissionResult)
// returns one flat object keyed by permission name. This regression-tests the real runtime shape,
// not the (wrong) declared type.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "~client/i18n";

const requestHealthPermissionsMock = vi.fn();
const checkHealthPermissionsMock = vi.fn();
const isHealthAvailableMock = vi.fn();
const queryWorkoutsMock = vi.fn();
const apiPostMock = vi.fn();
const apiGetMock = vi.fn();

vi.mock("capacitor-health", () => ({
  Health: {
    requestHealthPermissions: requestHealthPermissionsMock,
    checkHealthPermissions: checkHealthPermissionsMock,
    isHealthAvailable: isHealthAvailableMock,
    queryWorkouts: queryWorkoutsMock,
  },
}));

vi.mock("~client/lib/ownerScope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~client/lib/ownerScope")>()),
  currentScope: () => "scope-1",
}));

vi.mock("~client/lib/platform", () => ({
  isAndroid: () => true,
}));

vi.mock("~client/lib/api", () => ({
  api: { post: apiPostMock, get: apiGetMock },
  ApiError: class ApiError extends Error {
    constructor(
      message: string,
      public status: number,
      public detail?: string,
    ) {
      super(message);
    }
  },
}));

const GRANTED = { READ_WORKOUTS: true, READ_ROUTE: true, READ_HEART_RATE: true, READ_DISTANCE: true };

function workout(
  overrides: Partial<{
    id: string;
    sourceName: string | null;
    title: string;
    workoutType: string;
    startDate: string;
    endDate: string;
    duration: number;
    distance: number;
    route: unknown[];
    routeStatus: "data" | "consent_required" | "no_data";
  }> = {},
) {
  return {
    id: "hc-1",
    sourceName: "Morning Run",
    title: "Morning Run",
    workoutType: "RUNNING",
    startDate: "2026-09-20T08:00:00.000Z",
    endDate: "2026-09-20T08:30:00.000Z",
    duration: 1800,
    distance: 5000,
    route: [{ timestamp: "2026-09-20T08:00:00.000Z", lat: 52.5, lng: 13.4, alt: 34 }],
    routeStatus: "data" as const,
    heartRate: [],
    ...overrides,
  };
}

beforeEach(() => {
  // jsdom's navigator.language always reports "en-US", so i18n.ts's getStoredLocale() would
  // otherwise default the shared i18n singleton to "en" for the rest of the test process.
  // mountWithProviders.ts resets this for component tests, but this file drives healthConnect.ts
  // directly, bypassing that helper.
  i18n.global.locale.value = "de";
  requestHealthPermissionsMock.mockReset();
  checkHealthPermissionsMock.mockReset();
  isHealthAvailableMock.mockReset();
  queryWorkoutsMock.mockReset();
  apiPostMock.mockReset();
  apiGetMock.mockReset().mockResolvedValue({ ok: true });
  isHealthAvailableMock.mockResolvedValue({ available: true });
  localStorage.clear();
});

describe("requestHealthConnectPermissions", () => {
  it("grants when every permission in the flat object response is true", async () => {
    requestHealthPermissionsMock.mockResolvedValue({ permissions: GRANTED });
    const { requestHealthConnectPermissions } = await import("~client/health/healthConnect");
    await expect(requestHealthConnectPermissions()).resolves.toEqual({
      granted: true,
      missing: [],
    });
  });

  it("denies when any permission in the flat object response is false", async () => {
    requestHealthPermissionsMock.mockResolvedValue({
      permissions: { ...GRANTED, READ_ROUTE: false },
    });

    const { requestHealthConnectPermissions } = await import("~client/health/healthConnect");

    await expect(requestHealthConnectPermissions()).resolves.toEqual({
      granted: false,
      missing: ["Strecken"],
    });
  });
});

describe("checkHealthConnectPermissions", () => {
  it("reports the current grant without prompting (calls checkHealthPermissions, not requestHealthPermissions)", async () => {
    checkHealthPermissionsMock.mockResolvedValue({ permissions: GRANTED });
    const { checkHealthConnectPermissions } = await import("~client/health/healthConnect");

    await expect(checkHealthConnectPermissions()).resolves.toEqual({ granted: true, missing: [] });
    expect(checkHealthPermissionsMock).toHaveBeenCalledTimes(1);
    expect(requestHealthPermissionsMock).not.toHaveBeenCalled();
  });
});

describe("importNewHealthConnectWorkouts", () => {
  it("imports a workout with a valid route (routeStatus: 'data') and advances lastCheck", async () => {
    queryWorkoutsMock.mockResolvedValue({ workouts: [workout()] });
    apiPostMock.mockResolvedValue({ id: "run-1" });
    const { importNewHealthConnectWorkouts } = await import("~client/health/healthConnect");

    const result = await importNewHealthConnectWorkouts();
    expect(result.imported).toBe(1);
    expect(result.failed).toBe(0);
    expect(result.skipped).toBe(0);
    expect(result.workouts).toHaveLength(1);
    expect(result.workouts[0]!.outcome).toEqual({ kind: "imported", runId: "run-1" });
    expect(result.workouts[0]!.routeStatus).toBe("data");
    expect(apiPostMock).toHaveBeenCalledWith(
      "/api/runs/healthconnect",
      expect.objectContaining({
        platformId: "hc-1",
        workoutType: "RUNNING",
        points: [expect.objectContaining({ lat: 52.5, lon: 13.4 })],
      }),
      expect.anything(),
    );
    expect(localStorage.getItem("liftr.healthconnect.lastCheck|scope-1")).toBeTruthy();
  });

  it("sends the local day of the run's own start", async () => {
    vi.stubEnv("TZ", "Europe/Berlin");
    queryWorkoutsMock.mockResolvedValue({
      workouts: [
        workout({ id: "hc-route", route: [{ timestamp: "2026-09-19T22:30:00.000Z", lat: 52.5, lng: 13.4 }] }),
        workout({ id: "hc-total", route: [], startDate: "2026-09-17T22:30:00.000Z", duration: 1800, distance: 5000 }),
      ],
    });
    apiPostMock.mockResolvedValue({ id: "run-1" });
    const { importNewHealthConnectWorkouts } = await import("~client/health/healthConnect");

    await importNewHealthConnectWorkouts();

    expect(apiPostMock.mock.calls.map(([, body]) => (body as { localDate: string }).localDate)).toEqual(["2026-09-20", "2026-09-18"]);
    vi.unstubAllEnvs();
  });

  it("coerces a stringified altitude from the native bridge to a number", async () => {
    queryWorkoutsMock.mockResolvedValue({
      workouts: [
        workout({
          route: [{ timestamp: "2026-09-20T08:00:00.000Z", lat: 52.5, lng: 13.4, alt: "34" as unknown as number }],
        }),
      ],
    });
    apiPostMock.mockResolvedValue({ id: "run-1" });
    const { importNewHealthConnectWorkouts } = await import("~client/health/healthConnect");

    await importNewHealthConnectWorkouts();
    expect(apiPostMock).toHaveBeenCalledWith(
      "/api/runs/healthconnect",
      expect.objectContaining({ points: [expect.objectContaining({ ele: 34 })] }),
      expect.anything(),
    );
  });

  it("sends null for an altitude or heart rate that the server would reject", async () => {
    const at = (second: number) => `2026-09-20T08:0${second}:00.000Z`;
    queryWorkoutsMock.mockResolvedValue({
      workouts: [
        {
          ...workout({
            route: [20_000, -3000, 34].map((alt, i) => ({ timestamp: at(i), lat: 52.5, lng: 13.4, alt })),
          }),
          heartRate: [301, -1, 140].map((bpm, i) => ({ timestamp: at(i), bpm })),
        },
      ],
    });
    apiPostMock.mockResolvedValue({ id: "run-1" });
    const { importNewHealthConnectWorkouts } = await import("~client/health/healthConnect");

    await importNewHealthConnectWorkouts();

    expect(apiPostMock.mock.calls[0]![1].points).toMatchObject([
      { ele: null, hr: null },
      { ele: null, hr: null },
      { ele: 34, hr: 140 },
    ]);
  });

  it("routeStatus 'consent_required' with no fallback aggregate: skipped with reason route_consent_required", async () => {
    queryWorkoutsMock.mockResolvedValue({
      workouts: [workout({ route: [], distance: undefined, duration: undefined, routeStatus: "consent_required" })],
    });
    const { importNewHealthConnectWorkouts } = await import("~client/health/healthConnect");

    const result = await importNewHealthConnectWorkouts();
    expect(result.skipped).toBe(1);
    expect(result.workouts[0]!.outcome).toEqual({ kind: "skipped", reason: "route_consent_required" });
    expect(apiPostMock).not.toHaveBeenCalled();
  });

  it("routeStatus 'consent_required' WITH a fallback aggregate: imports route-less (distance/duration only)", async () => {
    queryWorkoutsMock.mockResolvedValue({
      workouts: [workout({ route: [], routeStatus: "consent_required", distance: 5000, duration: 3000 })],
    });
    apiPostMock.mockResolvedValue({ id: "run-2" });
    const { importNewHealthConnectWorkouts } = await import("~client/health/healthConnect");

    const result = await importNewHealthConnectWorkouts();
    expect(result.imported).toBe(1);
    expect(result.workouts[0]!.outcome).toEqual({ kind: "imported", runId: "run-2" });
    expect(apiPostMock).toHaveBeenCalledWith(
      "/api/runs/healthconnect",
      expect.objectContaining({ platformId: "hc-1", distanceM: 5000, durationS: 3000, startedAt: "2026-09-20T08:00:00.000Z" }),
      expect.anything(),
    );
    const [, body] = apiPostMock.mock.calls[0]!;
    expect(body.points).toBeUndefined();
  });

  it("routeStatus 'no_data' with no fallback aggregate: skipped with reason route_missing", async () => {
    queryWorkoutsMock.mockResolvedValue({
      workouts: [workout({ route: [], distance: undefined, duration: undefined, routeStatus: "no_data" })],
    });
    const { importNewHealthConnectWorkouts } = await import("~client/health/healthConnect");

    const result = await importNewHealthConnectWorkouts();
    expect(result.skipped).toBe(1);
    expect(result.workouts[0]!.outcome).toEqual({ kind: "skipped", reason: "route_missing" });
    expect(apiPostMock).not.toHaveBeenCalled();
  });

  it("routeStatus 'no_data' WITH a fallback aggregate: imports route-less", async () => {
    queryWorkoutsMock.mockResolvedValue({
      workouts: [workout({ route: [], routeStatus: "no_data", distance: 5000, duration: 3000 })],
    });
    apiPostMock.mockResolvedValue({ id: "run-3" });
    const { importNewHealthConnectWorkouts } = await import("~client/health/healthConnect");

    const result = await importNewHealthConnectWorkouts();
    expect(result.imported).toBe(1);
    expect(apiPostMock).toHaveBeenCalledWith(
      "/api/runs/healthconnect",
      expect.objectContaining({ distanceM: 5000, durationS: 3000 }),
      expect.anything(),
    );
  });

  it("drops individually invalid points (missing coordinates) instead of failing the whole workout", async () => {
    queryWorkoutsMock.mockResolvedValue({
      workouts: [
        workout({
          route: [
            { timestamp: "2026-09-20T08:00:00.000Z", lat: 52.5, lng: 13.4 },
            { timestamp: "2026-09-20T08:00:05.000Z", lat: Number.NaN, lng: 13.4 },
            { timestamp: "not-a-date", lat: 52.6, lng: 13.5 },
          ],
        }),
      ],
    });
    apiPostMock.mockResolvedValue({ id: "run-4" });
    const { importNewHealthConnectWorkouts } = await import("~client/health/healthConnect");

    const result = await importNewHealthConnectWorkouts();
    expect(result.imported).toBe(1);
    const points = apiPostMock.mock.calls[0]![1].points;
    expect(points).toHaveLength(1);
  });

  it("every point invalid, no fallback aggregate: skipped with reason invalid_points", async () => {
    queryWorkoutsMock.mockResolvedValue({
      workouts: [
        workout({
          route: [{ timestamp: "bad", lat: Number.NaN, lng: Number.NaN }],
          distance: undefined,
          duration: undefined,
        }),
      ],
    });
    const { importNewHealthConnectWorkouts } = await import("~client/health/healthConnect");

    const result = await importNewHealthConnectWorkouts();
    expect(result.skipped).toBe(1);
    expect(result.workouts[0]!.outcome).toEqual({ kind: "skipped", reason: "invalid_points" });
    expect(apiPostMock).not.toHaveBeenCalled();
  });

  it("isolates a per-workout API failure: other workouts still import", async () => {
    queryWorkoutsMock.mockResolvedValue({
      workouts: [workout({ id: "hc-bad" }), workout({ id: "hc-good" })],
    });
    apiPostMock.mockRejectedValueOnce(new Error("400")).mockResolvedValueOnce({ id: "run-good" });
    const { importNewHealthConnectWorkouts } = await import("~client/health/healthConnect");

    const result = await importNewHealthConnectWorkouts();
    expect(result.imported).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.workouts.find((w) => w.workoutId === "hc-bad")?.outcome).toMatchObject({ kind: "failed" });
    expect(result.workouts.find((w) => w.workoutId === "hc-good")?.outcome).toEqual({ kind: "imported", runId: "run-good" });
  });

  it("records every check in the sync log, even a run with only skips", async () => {
    queryWorkoutsMock.mockResolvedValue({
      workouts: [workout({ route: [], distance: undefined, duration: undefined, routeStatus: "no_data" })],
    });
    const { importNewHealthConnectWorkouts } = await import("~client/health/healthConnect");
    const { readSyncLog } = await import("~client/lib/syncLog");

    await importNewHealthConnectWorkouts("manual");
    const log = readSyncLog();
    expect(log).toHaveLength(1);
    expect(log[0]!.trigger).toBe("manual");
    expect(log[0]!.result.skipped).toBe(1);
  });
});

describe("importNewHealthConnectWorkouts: in-flight guard", () => {
  it("a second concurrent call awaits the first call's result instead of starting its own run", async () => {
    let resolveQuery!: (v: { workouts: unknown[] }) => void;
    queryWorkoutsMock.mockReturnValue(new Promise((resolve) => (resolveQuery = resolve)));
    const { importNewHealthConnectWorkouts } = await import("~client/health/healthConnect");

    const first = importNewHealthConnectWorkouts("manual");
    const second = importNewHealthConnectWorkouts("resume");
    resolveQuery({ workouts: [] });

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(queryWorkoutsMock).toHaveBeenCalledTimes(1);
    expect(firstResult).toBe(secondResult);
  });

  it("allows a fresh run once the in-flight one has completed", async () => {
    queryWorkoutsMock.mockResolvedValue({ workouts: [] });
    const { importNewHealthConnectWorkouts } = await import("~client/health/healthConnect");

    await importNewHealthConnectWorkouts();
    await importNewHealthConnectWorkouts();

    expect(queryWorkoutsMock).toHaveBeenCalledTimes(2);
  });
});

describe("waitForInFlightHealthConnectImport", () => {
  it("resolves immediately when nothing is in flight", async () => {
    const { waitForInFlightHealthConnectImport } = await import("~client/health/healthConnect");
    await expect(waitForInFlightHealthConnectImport()).resolves.toBeUndefined();
  });

  it("resolves only once the in-flight run settles", async () => {
    let resolveQuery!: (v: { workouts: unknown[] }) => void;
    queryWorkoutsMock.mockReturnValue(new Promise((resolve) => (resolveQuery = resolve)));
    const { importNewHealthConnectWorkouts, waitForInFlightHealthConnectImport } = await import(
      "~client/health/healthConnect"
    );

    const importPromise = importNewHealthConnectWorkouts();
    let waited = false;
    const waitPromise = waitForInFlightHealthConnectImport().then(() => {
      waited = true;
    });

    await Promise.resolve();
    expect(waited).toBe(false);

    resolveQuery({ workouts: [] });
    await importPromise;
    await waitPromise;
    expect(waited).toBe(true);
  });
});

const LAST_CHECK = "liftr.healthconnect.lastCheck|scope-1";
const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString();
const uploadedIds = () => apiPostMock.mock.calls.map((call) => call[1].platformId);

async function check() {
  const { importNewHealthConnectWorkouts } = await import("~client/health/healthConnect");
  return importNewHealthConnectWorkouts();
}

describe("retrying and overlapping the scan window", () => {
  it("does not advance the scan time past a failed upload", async () => {
    const lastCheck = daysAgo(2);
    localStorage.setItem(LAST_CHECK, lastCheck);
    queryWorkoutsMock.mockResolvedValue({ workouts: [workout({ id: "hc-bad" }), workout({ id: "hc-good" })] });
    apiPostMock.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ id: "run-1" });

    await check();

    expect(localStorage.getItem(LAST_CHECK)).toBe(lastCheck);
  });

  it("keeps the window of a first check that failed from sliding forward", async () => {
    queryWorkoutsMock.mockResolvedValue({ workouts: [workout()] });
    apiPostMock.mockRejectedValue(new Error("offline"));
    const before = Date.now();

    await check();

    const stored = Date.parse(localStorage.getItem(LAST_CHECK)!);
    expect(Math.abs(stored - (before - 30 * DAY_MS))).toBeLessThan(5000);
  });

  it("scans 7 days before the last check", async () => {
    localStorage.setItem(LAST_CHECK, "2026-09-20T12:00:00.000Z");
    queryWorkoutsMock.mockResolvedValue({ workouts: [] });

    await check();

    expect(queryWorkoutsMock.mock.calls[0]![0].startDate).toBe("2026-09-13T12:00:00.000Z");
    expect(Date.parse(localStorage.getItem(LAST_CHECK)!)).toBeGreaterThan(Date.parse("2026-09-20T12:00:00.000Z"));
  });

  it("uploads only the failed workout again, and counts the others once", async () => {
    queryWorkoutsMock.mockResolvedValue({ workouts: [workout({ id: "hc-good" }), workout({ id: "hc-bad" })] });
    apiPostMock.mockResolvedValueOnce({ id: "run-1" }).mockRejectedValueOnce(new Error("offline"));
    await check();
    apiPostMock.mockReset().mockResolvedValue({ id: "run-2" });

    const retry = await check();
    const third = await check();

    expect(uploadedIds()).toEqual(["hc-bad"]);
    expect(retry).toMatchObject({ imported: 1, failed: 0 });
    expect(third).toMatchObject({ imported: 0, failed: 0, workouts: [] });
  });

  it("uploads an imported workout again after a manual recheck", async () => {
    queryWorkoutsMock.mockResolvedValue({ workouts: [workout()] });
    apiPostMock.mockResolvedValue({ id: "run-1" });
    const { resetHealthConnectScanWindow } = await import("~client/health/healthConnect");
    await check();

    resetHealthConnectScanWindow(30);
    await check();

    expect(uploadedIds()).toEqual(["hc-1", "hc-1"]);
  });

  it("gives the upload more time than an ordinary request", async () => {
    queryWorkoutsMock.mockResolvedValue({ workouts: [workout()] });
    apiPostMock.mockResolvedValue({ id: "run-1" });

    await check();

    expect(apiPostMock.mock.calls[0]![2]).toEqual({ timeoutMs: 180_000 });
  });

  it("skips a route-less workout whose distance the server would always reject", async () => {
    queryWorkoutsMock.mockResolvedValue({ workouts: [workout({ route: [], routeStatus: "no_data", distance: 0 })] });

    const result = await check();

    expect(result).toMatchObject({ skipped: 1, failed: 0 });
    expect(apiPostMock).not.toHaveBeenCalled();
  });
});

async function apiError(status: number, detail?: string) {
  const { ApiError } = await import("~client/lib/api");
  return new ApiError(`POST failed: ${status}`, status, detail);
}

const REJECTED = "liftr.healthconnect.rejected|scope-1";

describe("uploads that the server rejects for good", () => {
  it("records a 400 as skipped with the reason, and advances the scan time", async () => {
    const lastCheck = daysAgo(2);
    localStorage.setItem(LAST_CHECK, lastCheck);
    queryWorkoutsMock.mockResolvedValue({ workouts: [workout()] });
    apiPostMock.mockRejectedValue(await apiError(400, "no_route_or_distance"));

    const result = await check();

    expect(result).toMatchObject({ skipped: 1, failed: 0 });
    expect(result.workouts[0]!.outcome).toEqual({
      kind: "skipped",
      reason: "upload_rejected",
      message: "Health Connect hat für dieses Workout weder eine Strecke noch eine Distanz geliefert.",
    });
    expect(localStorage.getItem(LAST_CHECK)).not.toBe(lastCheck);
  });

  it("records a 413 as too large", async () => {
    queryWorkoutsMock.mockResolvedValue({ workouts: [workout()] });
    apiPostMock.mockRejectedValue(await apiError(413));

    const result = await check();

    expect(result.workouts[0]!.outcome).toEqual({ kind: "skipped", reason: "upload_too_large" });
    expect(result.failed).toBe(0);
  });

  it("does not send a rejected workout again, until a manual recheck", async () => {
    queryWorkoutsMock.mockResolvedValue({ workouts: [workout()] });
    apiPostMock.mockRejectedValueOnce(await apiError(400, "bad point")).mockResolvedValue({ id: "run-1" });
    const { resetHealthConnectScanWindow } = await import("~client/health/healthConnect");
    await check();

    const second = await check();

    expect(apiPostMock).toHaveBeenCalledTimes(1);
    expect(second).toMatchObject({ imported: 0, skipped: 1, failed: 0 });
    expect(second.workouts[0]!.outcome).toEqual({ kind: "skipped", reason: "upload_rejected", message: "bad point" });

    resetHealthConnectScanWindow(30);
    expect(await check()).toMatchObject({ imported: 1, skipped: 0 });
  });

  it("forgets a rejected workout that the query no longer returns", async () => {
    queryWorkoutsMock.mockResolvedValueOnce({ workouts: [workout()] }).mockResolvedValue({ workouts: [] });
    apiPostMock.mockRejectedValue(await apiError(400, "bad point"));
    await check();

    await check();

    expect(localStorage.getItem(REJECTED)).not.toContain("hc-1");
  });

  it.each([401, 429, 500, 503])("treats a %i as a failure that is tried again", async (status) => {
    queryWorkoutsMock.mockResolvedValue({ workouts: [workout()] });
    apiPostMock.mockRejectedValue(await apiError(status));

    expect(await check()).toMatchObject({ skipped: 0, failed: 1 });
    await check();

    expect(apiPostMock).toHaveBeenCalledTimes(2);
  });
});

describe("an unreachable server", () => {
  it.each([
    ["a timeout", () => apiError(0, "timeout")],
    ["a network error", async () => new TypeError("Failed to fetch")],
  ])("stops uploading after %s and counts the rest as failed", async (_name, error) => {
    apiGetMock.mockRejectedValue(new TypeError("Failed to fetch"));
    queryWorkoutsMock.mockResolvedValue({
      workouts: [
        workout({ id: "hc-1" }),
        workout({ id: "hc-2" }),
        workout({ id: "hc-3", route: [], distance: undefined, duration: undefined }),
      ],
    });
    apiPostMock.mockRejectedValue(await error());

    const result = await check();

    expect(apiPostMock).toHaveBeenCalledTimes(1);
    expect(apiGetMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ failed: 2, skipped: 1 });
  });
});

describe("a workout whose upload always fails without an answer", () => {
  const failOnlyBad = () =>
    apiPostMock.mockImplementation(async (_path: string, body: { platformId: string }) => {
      if (body.platformId === "hc-bad") throw new TypeError("Failed to fetch");
      return { id: "run-1" };
    });

  it("does not block the later ones while the server answers", async () => {
    queryWorkoutsMock.mockResolvedValue({ workouts: [workout({ id: "hc-bad" }), workout({ id: "hc-good" })] });
    failOnlyBad();

    const result = await check();

    expect(apiGetMock).toHaveBeenCalledWith("/api/health", { timeoutMs: 5000 });
    expect(result).toMatchObject({ imported: 1, failed: 1 });
  });

  it("is sent after the others on a later check", async () => {
    queryWorkoutsMock.mockResolvedValue({ workouts: [workout({ id: "hc-bad" }), workout({ id: "hc-good" })] });
    failOnlyBad();
    apiGetMock.mockRejectedValue(new TypeError("Failed to fetch"));
    await check();
    apiPostMock.mockClear();

    const second = await check();

    expect(uploadedIds()).toEqual(["hc-good", "hc-bad"]);
    expect(second).toMatchObject({ imported: 1, failed: 1 });
  });
});

describe("a full storage", () => {
  it("does not count a successful upload as failed", async () => {
    queryWorkoutsMock.mockResolvedValue({ workouts: [workout()] });
    apiPostMock.mockResolvedValue({ id: "run-1" });
    const setItem = Storage.prototype.setItem;
    const storage = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key.startsWith("liftr.healthconnect.imported")) throw new DOMException("full", "QuotaExceededError");
      setItem.call(this, key, value);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await check();

    expect(result).toMatchObject({ imported: 1, failed: 0 });
    expect(warn).toHaveBeenCalled();
    storage.mockRestore();
    warn.mockRestore();
  });
});

describe("heart rate pairing", () => {
  const START = Date.parse("2026-09-20T08:00:00.000Z");
  const iso = (ms: number) => new Date(START + ms).toISOString();

  /** The nearest sample within 30 s, the first listed one on a tie. */
  function nearestByScan(samples: { at: number; bpm: number }[], at: number) {
    let best = samples[0]!;
    for (const s of samples) if (Math.abs(s.at - at) < Math.abs(best.at - at)) best = s;
    return Math.abs(best.at - at) <= 30_000 ? best.bpm : null;
  }

  it("pairs heart rate in one pass", async () => {
    // Unsorted, with equal timestamps, equidistant neighbors and a gap of more than 30 s.
    const samples = [10_000, 2_000, 6_000, 6_000, 200_000, 14_000, 90_000, 0].map((at, i) => ({ at, bpm: 100 + i }));
    const pointTimes = [0, 1_000, 4_000, 6_000, 8_000, 12_000, 44_000, 45_000, 60_000, 59_000, 170_000, 231_000, 3_000];
    let reads = 0;
    const heartRate = samples.map(({ at, bpm }) => ({
      get timestamp() {
        reads++;
        return iso(at);
      },
      bpm,
    }));
    queryWorkoutsMock.mockResolvedValue({
      workouts: [{ ...workout({ route: pointTimes.map((at) => ({ timestamp: iso(at), lat: 52.5, lng: 13.4 })) }), heartRate }],
    });
    apiPostMock.mockResolvedValue({ id: "run-1" });

    await check();

    expect(apiPostMock.mock.calls[0]![1].points.map((p: { hr: number | null }) => p.hr)).toEqual(
      pointTimes.map((at) => nearestByScan(samples, at)),
    );
    expect(reads).toBe(samples.length);
  });
});

describe("resetHealthConnectScanWindow", () => {
  it("winds lastCheck back by the given number of days", async () => {
    const { resetHealthConnectScanWindow } = await import("~client/health/healthConnect");
    const before = Date.now();
    resetHealthConnectScanWindow(90);
    const stored = new Date(localStorage.getItem("liftr.healthconnect.lastCheck|scope-1")!).getTime();
    const expectedMs = before - 90 * 24 * 60 * 60 * 1000;
    expect(Math.abs(stored - expectedMs)).toBeLessThan(5000);
  });
});
