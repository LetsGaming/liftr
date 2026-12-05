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
import { LocalNotifications } from "@capacitor/local-notifications";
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
  /** `problem()` may answer differently now. */
  onStateChange: () => void;
}

/** Why a recording that should go on records nothing. */
export type RecorderProblem = "gps_disabled" | "write_failed" | "stopped";

const RECORDER_ERROR_CODES = ["permission_denied", "precise_location_needed", "gps_disabled", "recorder_busy"] as const;
export type RecorderErrorCode = (typeof RECORDER_ERROR_CODES)[number];

export class RecorderError extends Error {
  constructor(readonly code: RecorderErrorCode) {
    super(code);
  }
}

export interface RunRecorder {
  requestPermission(): Promise<void>;
  /** Records into the log of `session`. A second call for the same session changes nothing, and a
   *  recording of another session is never taken over. */
  start(session: string, events: RecorderEvents): Promise<void>;
  /** Whether a recording of `session` goes on without a screen. */
  isRecording(session: string): Promise<boolean>;
  /** Listens again to a recording that went on without this screen. false if none records. */
  attach(session: string, events: RecorderEvents): Promise<boolean>;
  /** Stops the recording of `session`, or without one whatever records. */
  stop(session?: string): Promise<void>;
  problem(session: string): Promise<RecorderProblem | null>;
  /** The screen goes away. A recording that can go on without it does so. */
  detach(): Promise<void>;
  readAfter(session: string, id: number): Promise<RawFix[]>;
  clear(session: string): Promise<void>;
}

interface NativeRunRecorder {
  start(options: {
    session: string;
    title: string;
    text: string;
    channelName: string;
    gpsOffText: string;
    writeFailedText: string;
  }): Promise<void>;
  stop(options: { session?: string }): Promise<void>;
  status(): Promise<{ running: boolean; session: string | null; gpsEnabled: boolean; writeFailed: boolean }>;
  readAfter(options: { session: string; id: number }): Promise<{ fixes: RawFix[] }>;
  clear(options: { session: string }): Promise<void>;
  addListener(event: "fix" | "state", listener: () => void): Promise<PluginListenerHandle>;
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

/** Without this permission, Android 13 and newer hide the recording notification. The recording
 *  works either way, so nothing here stops a start. */
async function requestNotificationPermission() {
  try {
    const { display } = await LocalNotifications.checkPermissions();
    if (display === "prompt") await LocalNotifications.requestPermissions();
  } catch (err) {
    console.warn("requesting the notification permission failed", err);
  }
}

function createNativeRecorder(): RunRecorder {
  let listeners: PluginListenerHandle[] = [];

  async function listen(events: RecorderEvents) {
    await unlisten();
    listeners = [
      await NativeRecorder.addListener("fix", events.onUpdate),
      await NativeRecorder.addListener("state", events.onStateChange),
    ];
  }
  async function unlisten() {
    const current = listeners;
    listeners = [];
    await Promise.all(current.map((listener) => listener.remove()));
  }

  async function isRecording(session: string) {
    const status = await NativeRecorder.status();
    return status.running && status.session === session;
  }

  return {
    isRecording,
    async requestPermission() {
      await requestLocationPermission({ precise: true });
      await requestNotificationPermission();
    },
    async start(session, events) {
      await listen(events);
      try {
        await NativeRecorder.start({
          session,
          title: t("liveRun.notification.title"),
          text: t("liveRun.notification.text"),
          channelName: t("liveRun.notification.channel"),
          gpsOffText: t("liveRun.notification.gpsOff"),
          writeFailedText: t("liveRun.notification.writeFailed"),
        });
      } catch (err) {
        await unlisten();
        const { code } = err as { code?: string };
        const known = RECORDER_ERROR_CODES.find((candidate) => candidate === code);
        throw known ? new RecorderError(known) : err;
      }
    },
    async attach(session, events) {
      if (!(await isRecording(session))) return false;
      await listen(events);
      return true;
    },
    async stop(session) {
      await unlisten();
      await NativeRecorder.stop({ session });
    },
    async problem(session) {
      const status = await NativeRecorder.status();
      if (!status.running || status.session !== session) return "stopped";
      if (!status.gpsEnabled) return "gps_disabled";
      return status.writeFailed ? "write_failed" : null;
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
  let writeFailed = false;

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
    const reportWrite = (failed: boolean) => {
      if (writeFailed === failed) return;
      writeFailed = failed;
      events.onStateChange();
    };
    void saveLiveRunFix(session, fix).then(
      () => reportWrite(false),
      (err) => {
        console.warn("saving a GPS fix failed", err);
        reportWrite(true);
      },
    );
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
    problem: async () => (writeFailed ? "write_failed" : null),
    detach: stop,
    readAfter: async (session, id) => (await openLog(session)).fixes.filter((fix) => fix.id > id),
    async clear(session) {
      log = null;
      await deleteLiveRunFixes(session);
    },
  };
}

export const createRunRecorder = (): RunRecorder => (isAndroid() ? createNativeRecorder() : createWebRecorder());
