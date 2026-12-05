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

const { geo, native, platform } = vi.hoisted(() => ({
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
vi.mock("@capacitor/core", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  registerPlugin: () => native,
}));
vi.mock("~client/lib/platform", () => ({
  isAndroid: () => platform.android,
  isNative: () => platform.android,
}));

import { useLiveRun } from "~client/composables/useLiveRun";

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
  geo.checkPermissions.mockResolvedValue({ location: "granted", coarseLocation: "granted" });
  geo.watchPosition.mockImplementation((_opts, cb) => {
    watch = cb;
    return Promise.resolve("watch-1");
  });
  geo.clearWatch.mockResolvedValue(undefined);
  native.start.mockImplementation(async ({ session }) => void (native.running = session));
  native.stop.mockImplementation(async () => void (native.running = null));
  native.status.mockImplementation(async () => ({ running: native.running !== null, session: native.running }));
  native.readAfter.mockImplementation(async ({ id }) => ({ fixes: native.log.filter((f) => f.id > id) }));
  native.clear.mockImplementation(async () => void (native.log = []));
  native.addListener.mockImplementation(async (_event, listener) => {
    native.listeners.push(listener);
    return { remove: async () => void (native.listeners = native.listeners.filter((l) => l !== listener)) };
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

/** Records every value that a dependency takes, without the batching of a normal watcher. */
function watchEffectSync(effect: () => void) {
  return watchEffect(effect, { flush: "sync" });
}
