/**
 * Records GPS fixes for a live run into an append-only log with increasing ids. The log is the
 * source of truth: `onUpdate` only says that there may be more to read.
 *
 * The Android app records in a foreground service (RunRecorderService.java), which goes on while
 * the screen is off and the web view is paused, and writes to a file of the app. A browser can only
 * record while the page is visible, so it keeps the screen awake and stores each fix in IndexedDB.
 */
import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import { Geolocation, type Position } from "@capacitor/geolocation";
import { t } from "../i18n";
import { deleteLiveRunFixes, loadLiveRunFixes, saveLiveRunFix } from "./idb";
import { isAndroid } from "./platform";

export interface RawFix {
  id: number;
  /** unix ms */
  t: number;
  lat: number;
  lon: number;
  ele: number | null;
  accuracy: number | null;
}

export interface RecorderEvents {
  onUpdate: () => void;
  onSignalLost: () => void;
}

export type RecorderErrorCode = "permission_denied" | "precise_location_needed" | "gps_disabled";

export class RecorderError extends Error {
  constructor(readonly code: RecorderErrorCode) {
    super(code);
  }
}

export interface RunRecorder {
  requestPermission(): Promise<void>;
  /** Records into the log of `session`. A second call for the same session changes nothing. */
  start(session: string, events: RecorderEvents): Promise<void>;
  /** Whether a recording of `session` goes on without a screen. */
  isRecording(session: string): Promise<boolean>;
  /** Listens again to a recording that went on without this screen. false if none records. */
  attach(session: string, events: RecorderEvents): Promise<boolean>;
  stop(): Promise<void>;
  /** The screen goes away. A recording that can go on without it does so. */
  detach(): Promise<void>;
  readAfter(session: string, id: number): Promise<RawFix[]>;
  clear(session: string): Promise<void>;
}

interface NativeRunRecorder {
  start(options: { session: string; title: string; text: string; channelName: string }): Promise<void>;
  stop(): Promise<void>;
  status(): Promise<{ running: boolean; session: string | null }>;
  readAfter(options: { session: string; id: number }): Promise<{ fixes: RawFix[] }>;
  clear(options: { session: string }): Promise<void>;
  addListener(event: "fix", listener: () => void): Promise<PluginListenerHandle>;
}

const NativeRecorder = registerPlugin<NativeRunRecorder>("RunRecorder");

async function requestLocationPermission({ precise }: { precise: boolean }) {
  const granted = (state: { location: string; coarseLocation: string }) =>
    state.location === "granted" || (!precise && state.coarseLocation === "granted");
  let state = await Geolocation.checkPermissions();
  if (granted(state)) return;
  // A browser has no permission request of its own: the watch asks.
  if (precise) state = await Geolocation.requestPermissions();
  else if (state.location !== "denied") return;
  if (!granted(state)) {
    throw new RecorderError(state.coarseLocation === "granted" ? "precise_location_needed" : "permission_denied");
  }
}

function createNativeRecorder(): RunRecorder {
  let listener: PluginListenerHandle | null = null;

  async function listen(events: RecorderEvents) {
    await unlisten();
    listener = await NativeRecorder.addListener("fix", events.onUpdate);
  }
  async function unlisten() {
    const current = listener;
    listener = null;
    await current?.remove();
  }

  async function isRecording(session: string) {
    const status = await NativeRecorder.status();
    return status.running && status.session === session;
  }

  return {
    isRecording,
    requestPermission: () => requestLocationPermission({ precise: true }),
    async start(session, events) {
      await listen(events);
      try {
        await NativeRecorder.start({
          session,
          title: t("liveRun.notification.title"),
          text: t("liveRun.notification.text"),
          channelName: t("liveRun.notification.channel"),
        });
      } catch (err) {
        await unlisten();
        if ((err as { code?: string }).code === "gps_disabled") throw new RecorderError("gps_disabled");
        throw err;
      }
    },
    async attach(session, events) {
      if (!(await isRecording(session))) return false;
      await listen(events);
      return true;
    },
    async stop() {
      await unlisten();
      await NativeRecorder.stop();
    },
    detach: unlisten,
    readAfter: async (session, id) => (await NativeRecorder.readAfter({ session, id })).fixes,
    clear: (session) => NativeRecorder.clear({ session }),
  };
}

function createWebRecorder(): RunRecorder {
  let watchId: string | null = null;
  let log: { session: string; fixes: RawFix[] } | null = null;
  let wakeLock: WakeLockSentinel | null = null;
  let recording = false;

  async function openLog(session: string) {
    if (log?.session !== session) log = { session, fixes: await loadLiveRunFixes(session) };
    return log;
  }

  /** The browser drops the lock whenever the page is hidden. */
  async function keepScreenOn() {
    if (!recording || document.visibilityState !== "visible") return;
    try {
      const lock = await navigator.wakeLock?.request("screen");
      if (recording) wakeLock = lock ?? null;
      else await lock?.release();
    } catch {
      // Denied, for example on a low battery: recording goes on.
    }
  }

  function append(session: string, position: Position, events: RecorderEvents) {
    if (log?.session !== session) return;
    const fix: RawFix = {
      id: (log.fixes.at(-1)?.id ?? 0) + 1,
      t: position.timestamp,
      lat: position.coords.latitude,
      lon: position.coords.longitude,
      ele: position.coords.altitude ?? null,
      accuracy: position.coords.accuracy ?? null,
    };
    log.fixes.push(fix);
    void saveLiveRunFix(session, fix).catch((err) => console.warn("saving a GPS fix failed", err));
    events.onUpdate();
  }

  async function stop() {
    recording = false;
    document.removeEventListener("visibilitychange", keepScreenOn);
    const lock = wakeLock;
    wakeLock = null;
    await lock?.release().catch(() => {});
    const id = watchId;
    watchId = null;
    if (id !== null) await Geolocation.clearWatch({ id });
  }

  return {
    requestPermission: () => requestLocationPermission({ precise: false }).catch((err) => {
      // Without the Permissions API the watch itself reports a refusal.
      if (err instanceof RecorderError) throw err;
    }),
    async start(session, events) {
      if (watchId !== null) return;
      await openLog(session);
      watchId = await Geolocation.watchPosition({ enableHighAccuracy: true, timeout: 10000 }, (position, err) => {
        if (err) events.onSignalLost();
        else if (position) append(session, position, events);
      });
      recording = true;
      document.addEventListener("visibilitychange", keepScreenOn);
      void keepScreenOn();
    },
    isRecording: async () => false,
    attach: async () => false,
    stop,
    detach: stop,
    readAfter: async (session, id) => (await openLog(session)).fixes.filter((fix) => fix.id > id),
    async clear(session) {
      log = null;
      await deleteLiveRunFixes(session);
    },
  };
}

export const createRunRecorder = (): RunRecorder => (isAndroid() ? createNativeRecorder() : createWebRecorder());
