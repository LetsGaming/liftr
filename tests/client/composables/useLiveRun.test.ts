// @vitest-environment jsdom
//
// useLiveRun.ts calls i18n.ts's t(), which reads localStorage at module load (needs a DOM):
// jsdom's navigator.language always reports "en-US", so i18n.ts's getStoredLocale() would
// otherwise default the shared i18n singleton to "en" for the rest of the test process:
// mountWithProviders.ts resets this for component tests, but this file drives the composable
// directly, bypassing that helper.
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { watchEffect } from "vue";
import { i18n } from "~client/i18n";
import { fakeIdb } from "../helpers/fakeIdb";

const { geo, native, notifications, platform } = vi.hoisted(() => ({
  notifications: { checkPermissions: vi.fn(), requestPermissions: vi.fn() },
  geo: {
    checkPermissions: vi.fn(),
    requestPermissions: vi.fn(),
    watchPosition: vi.fn(),
    clearWatch: vi.fn(),
  },
  native: {
    running: null as string | null,
    log: [] as { id: number; t: number; lat: number; lon: number; ele: number | null; accuracy: number | null }[],
    listeners: [] as (() => void)[],
    stateListeners: [] as (() => void)[],
    gpsEnabled: true,
    writeFailed: false,
    start: vi.fn(),
    stop: vi.fn(),
    status: vi.fn(),
    readAfter: vi.fn(),
    clear: vi.fn(),
    addListener: vi.fn(),
  },
  platform: { android: false },
}));

vi.mock("idb", async () => ({ openDB: (await import("../helpers/fakeIdb")).openDB }));
vi.mock("@capacitor/geolocation", () => ({ Geolocation: geo }));
vi.mock("@capacitor/local-notifications", () => ({ LocalNotifications: notifications }));
vi.mock("@capacitor/core", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  registerPlugin: () => native,
}));
vi.mock("~client/lib/platform", () => ({
  isAndroid: () => platform.android,
  isNative: () => platform.android,
}));

import { useLiveRun } from "~client/composables/useLiveRun";
import { setToken } from "~client/lib/api";
import { loadLiveRunSession, saveLiveRunSession } from "~client/lib/idb";
import { installRecorderStopOnSessionEnd } from "~client/lib/liveRunLifecycle";

// Minimal shape of @capacitor/geolocation's `Position`, just what the recorder reads: avoids
// importing that package's types from a test file outside packages/client.
interface Position {
  timestamp: number;
  coords: { latitude: number; longitude: number; accuracy: number | null; altitude: number | null };
}

const START = new Date("2026-12-05T08:00:00Z").getTime();
let watch: (pos: Position | null, err?: Error) => void = () => {};

const fixAt = (lat: number, accuracy = 5): Position => ({
  timestamp: Date.now(),
  coords: { latitude: lat, longitude: 0, accuracy, altitude: null },
});

const after = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);

/** A fix that the native service wrote to its file, `seconds` after the start. */
function nativeFix(seconds: number, accuracy = 5) {
  native.log.push({ id: native.log.length + 1, t: START + seconds * 1000, lat: 52 + seconds / 100_000, lon: 13, ele: 30, accuracy });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function wakeUp() {
  document.dispatchEvent(new Event("visibilitychange"));
  return settle();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  i18n.global.locale.value = "de";
  localStorage.clear();
  fakeIdb.reset();
  vi.clearAllMocks();
  platform.android = false;
  native.running = null;
  native.log = [];
  native.listeners = [];
  native.stateListeners = [];
  native.gpsEnabled = true;
  native.writeFailed = false;
  notifications.checkPermissions.mockResolvedValue({ display: "granted" });
  geo.checkPermissions.mockResolvedValue({ location: "granted", coarseLocation: "granted" });
  geo.watchPosition.mockImplementation((_opts, cb) => {
    watch = cb;
    return Promise.resolve("watch-1");
  });
  geo.clearWatch.mockResolvedValue(undefined);
  native.start.mockImplementation(async ({ session }) => {
    if (native.running !== null && native.running !== session) {
      throw Object.assign(new Error("busy"), { code: "recorder_busy" });
    }
    native.running = session;
  });
  native.stop.mockImplementation(async ({ session }: { session?: string } = {}) => {
    if (session === undefined || session === native.running) native.running = null;
  });
  native.status.mockImplementation(async () => ({
    running: native.running !== null,
    session: native.running,
    gpsEnabled: native.gpsEnabled,
    writeFailed: native.writeFailed,
  }));
  native.readAfter.mockImplementation(async ({ id }) => ({ fixes: native.log.filter((f) => f.id > id) }));
  native.clear.mockImplementation(async () => void (native.log = []));
  native.addListener.mockImplementation(async (event: string, listener: () => void) => {
    const key = event === "fix" ? "listeners" : "stateListeners";
    native[key].push(listener);
    return { remove: async () => void (native[key] = native[key].filter((l) => l !== listener)) };
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useLiveRun start() failure copy", () => {
  beforeEach(() => {
    geo.watchPosition.mockRejectedValue(new Error("Geolocation unavailable"));
  });

  it("gives an HTTPS-specific message when the page is not a secure context", async () => {
    vi.stubGlobal("isSecureContext", false);
    const live = useLiveRun();
    await live.start();
    expect(live.error.value).toBe("GPS braucht eine sichere (HTTPS-)Verbindung, im Browser nur über HTTPS verfügbar.");
  });

  it("keeps the generic device-check message on a secure context and keeps no empty run", async () => {
    vi.stubGlobal("isSecureContext", true);
    const live = useLiveRun();
    await live.start();
    expect(live.error.value).toBe("Standort konnte nicht gestartet werden. GPS auf dem Gerät prüfen.");
    expect(fakeIdb.stores.liveRun!.size).toBe(0);
  });
});

describe("useLiveRun in the browser", () => {
  it("stops recording GPS fixes while paused, and resumes recording them on resume()", async () => {
    const live = useLiveRun();
    await live.start();

    after(1);
    watch(fixAt(1));
    await settle();
    expect(live.points.value).toHaveLength(1);

    after(1);
    live.pause();
    watch(fixAt(2));
    await settle();
    expect(live.points.value).toHaveLength(1);

    after(1);
    await live.resume();
    watch(fixAt(3));
    await settle();
    expect(live.points.value.map((p) => p.lat)).toEqual([1, 3]);
  });

  it("restores recorded points after a reload", async () => {
    const before = useLiveRun();
    await before.start({ name: "Loop", plannedRouteId: "route-1" });
    after(1);
    watch(fixAt(1));
    after(1);
    watch(fixAt(2));
    await settle();
    const clientId = before.session.value!.clientId;

    after(3600);
    const reloaded = useLiveRun();
    await reloaded.start();

    expect(reloaded.points.value.map((p) => p.lat)).toEqual([1, 2]);
    expect(reloaded.session.value).toMatchObject({ clientId, name: "Loop", plannedRouteId: "route-1" });
    expect(reloaded.status.value).toBe("paused");
    expect(reloaded.interrupted.value).toBe(true);
    expect(reloaded.elapsedS.value).toBe(2);

    await reloaded.resume();
    after(1);
    watch(fixAt(3));
    await settle();
    expect(reloaded.points.value.map((p) => p.lat)).toEqual([1, 2, 3]);
    expect(reloaded.elapsedS.value).toBe(3);
  });

  it("closing during start clears the GPS watch", async () => {
    let resolveWatch: (id: string) => void = () => {};
    geo.watchPosition.mockReturnValue(new Promise((resolve) => (resolveWatch = resolve)));
    const live = useLiveRun();
    const starting = live.start();
    await vi.waitFor(() => expect(geo.watchPosition).toHaveBeenCalled());

    live.dispose();
    resolveWatch("watch-9");
    await starting;

    expect(geo.clearWatch).toHaveBeenCalledWith({ id: "watch-9" });
    expect(live.status.value).toBe("idle");
    expect(fakeIdb.stores.liveRun!.size).toBe(0);
  });

  it("keeps recording when there is nothing to save yet", async () => {
    const live = useLiveRun();
    await live.start();
    watch(fixAt(1, 80));
    await settle();

    expect(await live.finish()).toBeNull();
    expect(live.status.value).toBe("tracking");
    expect(live.waitingForFix.value).toBe(true);
    expect(live.rejectedAccuracyM.value).toBe(80);
  });

  it("holds a screen wake lock while it records", async () => {
    const release = vi.fn().mockResolvedValue(undefined);
    const request = vi.fn().mockResolvedValue({ release });
    Object.defineProperty(navigator, "wakeLock", { value: { request }, configurable: true });
    const live = useLiveRun();
    await live.start();
    await settle();
    expect(request).toHaveBeenCalledWith("screen");

    await live.discard();
    expect(release).toHaveBeenCalled();
    Reflect.deleteProperty(navigator, "wakeLock");
  });
});

describe("useLiveRun with the Android recorder", () => {
  beforeEach(() => {
    platform.android = true;
  });

  it("appends replayed fixes in one batch and drops those from a pause", async () => {
    const live = useLiveRun();
    await live.start();
    after(10);
    live.pause();
    after(60);
    await live.resume();
    after(10);

    nativeFix(5);
    nativeFix(9);
    nativeFix(30);
    nativeFix(69);
    nativeFix(75, 90);
    nativeFix(79);
    const seen: number[] = [];
    const stop = watchEffectSync(() => seen.push(live.points.value.length));
    await wakeUp();
    stop();

    expect(live.points.value.map((p) => p.t)).toEqual([5, 9, 79].map((s) => new Date(START + s * 1000).toISOString()));
    expect(seen).toEqual([0, 3]);
  });

  it("does not count the way covered during a pause", async () => {
    const live = useLiveRun();
    await live.start();
    nativeFix(1);
    nativeFix(2);
    after(10);
    live.pause();
    after(600);
    await live.resume();
    nativeFix(611);
    nativeFix(612);
    after(5);
    await wakeUp();

    // 1 s of movement is about 1.1 m here; the straight line over the pause would be about 677 m.
    expect(live.distanceM.value).toBeCloseTo(2.2, 1);
    live.dispose();
  });

  it("does not read the file for events that arrive while the screen is off", async () => {
    const live = useLiveRun();
    await live.start();
    await settle();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    native.readAfter.mockClear();
    nativeFix(1);
    after(1);

    native.listeners.forEach((listener) => listener());
    await settle();
    expect(native.readAfter).not.toHaveBeenCalled();

    visibility.mockReturnValue("visible");
    expect(live.points.value).toHaveLength(0);
    await wakeUp();
    expect(live.points.value).toHaveLength(1);
    visibility.mockRestore();
    live.dispose();
  });

  it("measures the elapsed time from timestamps, not from timer ticks", async () => {
    const live = useLiveRun();
    await live.start();

    after(600);
    await wakeUp();

    expect(live.elapsedS.value).toBe(600);
  });

  it("reattaches to a recording that still runs after a restart", async () => {
    const before = useLiveRun();
    await before.start();
    before.dispose();
    expect(native.stop).not.toHaveBeenCalled();
    nativeFix(5);
    after(10);

    const restarted = useLiveRun();
    await restarted.start();

    expect(restarted.status.value).toBe("tracking");
    expect(restarted.interrupted.value).toBe(false);
    expect(restarted.points.value).toHaveLength(1);
    nativeFix(10);
    native.listeners.forEach((listener) => listener());
    await settle();
    expect(restarted.points.value).toHaveLength(2);
    restarted.dispose();
  });

  it("excludes the time after the recorder died and restarts it on resume", async () => {
    const before = useLiveRun();
    await before.start();
    before.dispose();
    nativeFix(20);
    native.running = null;
    after(3600);

    const restarted = useLiveRun();
    await restarted.start();
    expect(restarted.status.value).toBe("paused");
    expect(restarted.interrupted.value).toBe(true);
    expect(restarted.elapsedS.value).toBe(20);

    native.start.mockClear();
    await restarted.resume();
    expect(native.start).toHaveBeenCalledWith(expect.objectContaining({ session: restarted.session.value!.clientId }));
    restarted.dispose();
  });

  it("keeps the native file until the run is saved", async () => {
    const live = useLiveRun();
    await live.start();
    nativeFix(1);
    after(5);

    const result = await live.finish();

    expect(result?.points).toHaveLength(1);
    expect(native.stop).toHaveBeenCalled();
    expect(native.clear).not.toHaveBeenCalled();
    expect(fakeIdb.stores.liveRun!.size).toBe(1);

    await live.markSaved();
    expect(native.clear).toHaveBeenCalledWith({ session: result!.clientId });
    expect(fakeIdb.stores.liveRun!.size).toBe(0);
  });

  it("needs the precise location", async () => {
    geo.checkPermissions.mockResolvedValue({ location: "prompt", coarseLocation: "granted" });
    geo.requestPermissions.mockResolvedValue({ location: "denied", coarseLocation: "granted" });
    const live = useLiveRun();

    await live.start();

    expect(native.start).not.toHaveBeenCalled();
    expect(live.error.value).toBe(i18n.global.t("liveRun.preciseLocationNeeded"));
  });

  it("says that GPS is switched off", async () => {
    native.start.mockRejectedValue(Object.assign(new Error("gps"), { code: "gps_disabled" }));
    const live = useLiveRun();

    await live.start();

    expect(live.error.value).toBe(i18n.global.t("liveRun.gpsDisabled"));
    expect(live.status.value).toBe("idle");
  });
});

describe("a recording that cannot be read", () => {
  beforeEach(() => {
    platform.android = true;
  });

  const broken = () => native.readAfter.mockRejectedValue(new Error("the recording cannot be read"));

  it("is not finished with only a part of its fixes", async () => {
    const live = useLiveRun();
    await live.start();
    nativeFix(1);
    after(5);
    await wakeUp();
    nativeFix(4);
    broken();

    expect(await live.finish()).toBeNull();

    expect(live.readFailed.value).toBe(true);
    expect(live.status.value).toBe("tracking");
    expect(native.stop).not.toHaveBeenCalled();
    expect(native.clear).not.toHaveBeenCalled();
    live.dispose();
  });

  it("is not returned for upload when the last read after the stop fails", async () => {
    const live = useLiveRun();
    await live.start();
    nativeFix(1);
    after(5);
    await wakeUp();
    native.stop.mockImplementation(async () => {
      native.running = null;
      broken();
    });

    expect(await live.finish()).toBeNull();

    expect(live.readFailed.value).toBe(true);
    expect(native.clear).not.toHaveBeenCalled();
    expect(fakeIdb.stores.liveRun!.size).toBe(1);
  });

  it("gets no pause on restore, and restores after a retry", async () => {
    const before = useLiveRun();
    await before.start();
    before.dispose();
    nativeFix(20);
    native.running = null;
    after(60);
    const read = native.readAfter.getMockImplementation()!;
    broken();

    const restarted = useLiveRun();
    await restarted.start();

    expect(restarted.readFailed.value).toBe(true);
    expect(restarted.status.value).toBe("idle");
    expect((await loadLiveRunSession(""))!.pauses).toEqual([]);

    native.readAfter.mockImplementation(read);
    await restarted.start();
    expect(restarted.readFailed.value).toBe(false);
    expect(restarted.points.value).toHaveLength(1);
    expect(restarted.status.value).toBe("paused");
  });
});

describe("the Android recorder beside other events", () => {
  beforeEach(() => {
    platform.android = true;
  });

  it("stops when the session ends and keeps the run", async () => {
    setToken("token-a");
    const uninstall = installRecorderStopOnSessionEnd();
    const live = useLiveRun();
    await live.start();

    setToken("");
    await settle();

    expect(native.running).toBeNull();
    expect(native.clear).not.toHaveBeenCalled();
    expect(fakeIdb.stores.liveRun!.size).toBe(1);
    uninstall();
    live.dispose();
  });

  it("never takes the recorder over from another recording", async () => {
    native.running = "another-users-run";
    const live = useLiveRun();

    await live.start();

    expect(live.error.value).toBe(i18n.global.t("liveRun.recorderBusy"));
    expect(native.running).toBe("another-users-run");
    expect(fakeIdb.stores.liveRun!.size).toBe(0);
  });

  it("leaves a stored run and a recording of another id alone when it discards its own", async () => {
    const live = useLiveRun();
    await live.start();
    const other = { ...live.session.value!, clientId: "newer-run-id" };
    await saveLiveRunSession(other, "");
    native.running = other.clientId;

    await live.discard();

    expect(native.running).toBe("newer-run-id");
    expect((await loadLiveRunSession(""))!.clientId).toBe("newer-run-id");
  });

  it("asks for the notification permission at a new run, and records when it is denied", async () => {
    notifications.checkPermissions.mockResolvedValue({ display: "prompt" });
    notifications.requestPermissions.mockResolvedValue({ display: "denied" });
    const live = useLiveRun();

    await live.start();

    expect(notifications.requestPermissions).toHaveBeenCalledOnce();
    expect(live.status.value).toBe("tracking");
    live.dispose();

    notifications.requestPermissions.mockClear();
    await useLiveRun().start();
    expect(notifications.requestPermissions).not.toHaveBeenCalled();
  });

  it("starts no recording from a screen that only restores", async () => {
    const live = useLiveRun();

    expect(await live.start(undefined, { restoreOnly: true })).toBe(false);

    expect(native.start).not.toHaveBeenCalled();
    expect(fakeIdb.stores.liveRun!.size).toBe(0);
  });

  it.each([
    ["gps_disabled", { gpsEnabled: false }],
    ["write_failed", { writeFailed: true }],
  ])("reports %s instead of waiting for a fix", async (problem, state) => {
    const live = useLiveRun();
    await live.start();
    Object.assign(native, state);

    native.stateListeners.forEach((listener) => listener());
    await settle();

    expect(live.problem.value).toBe(problem);
    expect(live.waitingForFix.value).toBe(false);

    Object.assign(native, { gpsEnabled: true, writeFailed: false });
    native.stateListeners.forEach((listener) => listener());
    await settle();
    expect(live.problem.value).toBeNull();
    live.dispose();
  });

  it("notices a recorder that stopped by itself", async () => {
    const live = useLiveRun();
    await live.start();
    nativeFix(5);
    after(60);
    native.running = null;

    await wakeUp();
    await settle();

    expect(live.status.value).toBe("paused");
    expect(live.interrupted.value).toBe(true);
    expect(live.elapsedS.value).toBe(5);
    live.dispose();
  });
});

describe("a failed write in the browser", () => {
  it("is reported until a write works again", async () => {
    const live = useLiveRun();
    await live.start();
    after(1);
    fakeIdb.fail = true;
    watch(fixAt(1));
    await settle();
    await settle();
    expect(live.problem.value).toBe("write_failed");

    after(1);
    watch(fixAt(2));
    await settle();
    await settle();
    expect(live.problem.value).toBeNull();
    await live.discard();
  });
});

/** Records every value that a dependency takes, without the batching of a normal watcher. */
function watchEffectSync(effect: () => void) {
  return watchEffect(effect, { flush: "sync" });
}
