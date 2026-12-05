/**
 * Live phone-GPS run tracking, as opposed to the manual-entry quick-start in
 * useStartPlannedRoute.ts. Start/pause/finish, live distance and pace work from phone GPS alone,
 * with zero dependency on a smartwatch.
 *
 * A run survives the screen lock, an app restart and a failed upload: the fixes are in the
 * recorder's log (lib/runRecorder.ts), the times of the run in a stored session
 * (lib/liveRunSession.ts), and both stay until the server has the run or the user discards it.
 * `start()` takes up a stored run again before it ever begins a new one.
 *
 * Submitting the finished run and leaving the screen are the caller's job (LiveRunScreen.vue).
 */
import { computed, onUnmounted, ref, shallowRef } from "vue";
import { t } from "../i18n";
import { randomId } from "../lib/id";
import { deleteLiveRunSession, loadLiveRunSession, saveLiveRunSession } from "../lib/idb";
import { elapsedMsAt, isRecordedAt, openPause, trackDistanceM, type LiveRunSession } from "../lib/liveRunSession";
import { recordScope, resolveScope } from "../lib/ownerScope";
import { createRunRecorder, RecorderError, type RecorderErrorCode, type RecorderProblem } from "../lib/runRecorder";
import type { PhoneGpsRunPoint } from "../services/runService";

export type LiveRunStatus = "idle" | "tracking" | "paused" | "finished";

/** Below this accuracy (meters, per `Position.coords.accuracy`), a fix is dropped rather than
 *  folded into the trace: an indoor/urban-canyon fix can jump 50m+ in one sample, which would
 *  register as a burst of fake pace. Generous enough that ordinary open-sky GPS noise (typically
 *  3–15m) never gets rejected. */
const MAX_FIX_ACCURACY_M = 30;

/** Without a usable fix for this long, the screen says that it waits for one. */
const FIX_STALE_MS = 15_000;

const RECORDER_ERROR_KEYS: Record<RecorderErrorCode, string> = {
  permission_denied: "liveRun.locationDenied",
  precise_location_needed: "liveRun.preciseLocationNeeded",
  gps_disabled: "liveRun.gpsDisabled",
  recorder_busy: "liveRun.recorderBusy",
};

function startErrorMessage(err: unknown): string {
  if (err instanceof RecorderError) return t(RECORDER_ERROR_KEYS[err.code]);
  return globalThis.isSecureContext ? t("liveRun.startFailedDevice") : t("liveRun.startFailedInsecure");
}

export function useLiveRun() {
  const recorder = createRunRecorder();
  const status = ref<LiveRunStatus>("idle");
  const session = shallowRef<LiveRunSession | null>(null);
  const points = shallowRef<PhoneGpsRunPoint[]>([]);
  const error = ref<string | null>(null);
  /** The screen shows a run that an earlier screen began. */
  const restored = ref(false);
  /** Recording stopped without the user asking, as after an app restart. */
  const interrupted = ref(false);
  const rejectedAccuracyM = ref<number | null>(null);
  /** The last read of the log failed, so the points on screen can be a part of the run only. */
  const readFailed = ref(false);
  const problem = ref<Exclude<RecorderProblem, "stopped"> | null>(null);
  const lastAccurateMs = ref<number | null>(null);
  const now = ref(Date.now());

  let scope = "";
  let lastReadId = 0;
  let lastFixMs: number | null = null;
  /** Raised when the screen closes, so that a pending start undoes itself. */
  let generation = 0;
  let starting = false;
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  let queuedRead: Promise<boolean> | null = null;
  let reading: Promise<unknown> = Promise.resolve();
  let resuming = false;

  const distanceM = computed(() => trackDistanceM(points.value, session.value?.pauses ?? []));
  const elapsedS = computed(() => (session.value ? Math.floor(elapsedMsAt(session.value, now.value) / 1000) : 0));
  const paceSPerKm = computed(() => {
    const km = distanceM.value / 1000;
    if (km < 0.05 || elapsedS.value === 0) return null; // too little distance yet for a meaningful pace
    return elapsedS.value / km;
  });
  const waitingForFix = computed(
    () =>
      status.value === "tracking" &&
      !problem.value &&
      (lastAccurateMs.value === null || now.value - lastAccurateMs.value > FIX_STALE_MS),
  );

  async function readNewFixes() {
    const current = session.value;
    if (!current) return;
    const fixes = await recorder.readAfter(current.clientId, lastReadId);
    const latest = session.value;
    if (!latest || latest.clientId !== current.clientId || !fixes.length) return;

    const accepted: PhoneGpsRunPoint[] = [];
    for (const fix of fixes) {
      if (fix.id <= lastReadId) continue;
      lastReadId = fix.id;
      lastFixMs = fix.t;
      if (!isRecordedAt(latest, fix.t)) continue;
      if (fix.accuracy != null && fix.accuracy > MAX_FIX_ACCURACY_M) {
        rejectedAccuracyM.value = Math.round(fix.accuracy);
        continue;
      }
      lastAccurateMs.value = fix.t;
      error.value = null;
      // Phone GPS has no heart rate or cadence: a later Health Connect sync can add them.
      accepted.push({ t: new Date(fix.t).toISOString(), lat: fix.lat, lon: fix.lon, ele: fix.ele, hr: null, cadence: null });
    }
    now.value = Date.now();
    if (accepted.length) points.value = points.value.concat(accepted);
  }

  /** Appends everything that the recorder has written since the last read, and answers false if the
   *  log could not be read. Calls that arrive while a read waits share it: a resumed web view
   *  delivers many held-back events at once. */
  function catchUp(): Promise<boolean> {
    if (queuedRead) return queuedRead;
    queuedRead = reading.then(async () => {
      queuedRead = null;
      try {
        await readNewFixes();
        readFailed.value = false;
        return true;
      } catch (err) {
        console.warn("reading recorded positions failed", err);
        readFailed.value = true;
        return false;
      }
    });
    reading = queuedRead;
    return queuedRead;
  }

  /** The time since the last fix was not recorded, so it does not count. */
  function markInterrupted(current: LiveRunSession) {
    interrupted.value = true;
    status.value = "paused";
    if (openPause(current)) return;
    const from = lastFixMs === null ? current.startedAtMs : Math.max(current.startedAtMs, lastFixMs + 1);
    storeQuietly({ ...current, pauses: [...current.pauses, { from, to: null }] });
  }

  async function checkRecorder() {
    const current = session.value;
    const active = () => status.value === "tracking" || status.value === "paused";
    if (!current || !active() || resuming) return;
    try {
      const found = await recorder.problem(current.clientId);
      if (session.value?.clientId !== current.clientId || !active() || resuming) return;
      problem.value = found === "stopped" ? null : found;
      if (found !== "stopped" || !(await catchUp())) return;
      if (session.value && active()) markInterrupted(session.value);
    } catch (err) {
      console.warn("asking the recorder for its state failed", err);
    }
  }

  const events = {
    // While the screen is off there is nothing to draw: the next look reads everything at once.
    onUpdate: () => {
      if (document.visibilityState === "visible") void catchUp();
    },
    onSignalLost: () => (error.value = t("liveRun.gpsSignalLost")),
    onStateChange: () => void checkRecorder(),
  };

  function onVisibilityChange() {
    if (document.visibilityState !== "visible") return;
    now.value = Date.now();
    void catchUp();
    void checkRecorder();
  }

  function watchClock() {
    stopWatchingClock();
    tickTimer = setInterval(() => (now.value = Date.now()), 1000);
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  function stopWatchingClock() {
    if (tickTimer !== null) clearInterval(tickTimer);
    tickTimer = null;
    document.removeEventListener("visibilitychange", onVisibilityChange);
  }

  async function store(next: LiveRunSession) {
    session.value = next;
    now.value = Date.now();
    scope = resolveScope(scope);
    await saveLiveRunSession(next, scope);
  }

  /** For changes during a run: a storage failure must not stop the recording. */
  function storeQuietly(next: LiveRunSession) {
    void store(next).catch((err) => console.warn("saving the live run failed", err));
  }

  function forget() {
    stopWatchingClock();
    session.value = null;
    points.value = [];
    status.value = "idle";
    restored.value = false;
    interrupted.value = false;
    rejectedAccuracyM.value = null;
    lastAccurateMs.value = null;
    lastFixMs = null;
    lastReadId = 0;
    readFailed.value = false;
    problem.value = null;
  }

  /** Removes one run. The stored run and the recorder can belong to a newer one meanwhile. */
  async function removeRun(clientId: string) {
    await recorder.stop(clientId);
    await recorder.clear(clientId);
    const owner = resolveScope(scope);
    if ((await loadLiveRunSession(owner))?.clientId === clientId) await deleteLiveRunSession(owner);
  }

  async function restore(stored: LiveRunSession, startGeneration: number) {
    session.value = stored;
    restored.value = true;
    // Without the whole log, nothing about this run may change: `start()` tries again.
    if (!(await catchUp())) return;
    const finished = stored.finishedAtMs !== null;
    const running = !finished && (await recorder.attach(stored.clientId, events));
    if (startGeneration !== generation) return void (await recorder.detach());

    watchClock();
    if (finished) {
      status.value = "finished";
      return;
    }
    if (!running) return markInterrupted(stored);
    status.value = openPause(stored) ? "paused" : "tracking";
    void checkRecorder();
  }

  async function begin(meta: { name: string | null; plannedRouteId: string | null }, startGeneration: number) {
    await recorder.requestPermission();
    if (startGeneration !== generation) return;
    const next: LiveRunSession = {
      clientId: randomId(),
      ...meta,
      startedAtMs: Date.now(),
      pauses: [],
      finishedAtMs: null,
    };
    try {
      await store(next);
      await recorder.start(next.clientId, events);
    } catch (err) {
      session.value = null;
      await removeRun(next.clientId).catch(() => {});
      throw err;
    }
    if (startGeneration !== generation) {
      session.value = null;
      await removeRun(next.clientId);
      return;
    }
    status.value = "tracking";
    watchClock();
    void catchUp();
    void checkRecorder();
  }

  /** Takes up the stored run, or begins a new one. With `restoreOnly` it never begins one, and
   *  answers false when there is nothing to restore. */
  async function start(
    meta: { name: string | null; plannedRouteId: string | null } = { name: null, plannedRouteId: null },
    { restoreOnly = false } = {},
  ): Promise<boolean> {
    if (status.value !== "idle" || starting) return true;
    starting = true;
    const startGeneration = generation;
    error.value = null;
    try {
      scope = recordScope();
      const stored = await loadLiveRunSession(scope);
      if (startGeneration !== generation) return true;
      if (stored) await restore(stored, startGeneration);
      else if (restoreOnly) return false;
      else await begin(meta, startGeneration);
    } catch (err) {
      console.warn("starting the live run failed", err);
      error.value = startErrorMessage(err);
    } finally {
      starting = false;
    }
    return true;
  }

  function pause() {
    const current = session.value;
    if (status.value !== "tracking" || !current) return;
    status.value = "paused";
    storeQuietly({ ...current, pauses: [...current.pauses, { from: Date.now(), to: null }] });
  }

  async function resume() {
    const current = session.value;
    if (status.value !== "paused" || !current) return;
    error.value = null;
    const to = Date.now();
    storeQuietly({ ...current, pauses: current.pauses.map((p) => (p.to === null ? { ...p, to } : p)) });
    status.value = "tracking";
    const resumeGeneration = generation;
    resuming = true;
    try {
      await recorder.start(current.clientId, events);
      if (resumeGeneration !== generation) return void (await recorder.detach());
      interrupted.value = false;
    } catch (err) {
      status.value = "paused";
      storeQuietly(current);
      error.value = startErrorMessage(err);
    } finally {
      resuming = false;
    }
    void checkRecorder();
  }

  function result() {
    const current = session.value!;
    return {
      clientId: current.clientId,
      name: current.name,
      plannedRouteId: current.plannedRouteId,
      durationS: elapsedS.value,
      distanceM: distanceM.value,
      points: points.value,
    };
  }

  /** Stops recording and returns the run to submit. null while there is nothing to save, or while
   *  the log cannot be read (`readFailed`): a part of a run is never submitted. The recording stays
   *  until `markSaved()` or `discard()`, so a failed upload can run again. */
  async function finish() {
    if (status.value === "idle") return null;
    if (!(await catchUp())) return null;
    const current = session.value;
    if (!current || !points.value.length) return null;
    if (status.value === "finished") return result();

    status.value = "finished";
    interrupted.value = false;
    storeQuietly({ ...current, finishedAtMs: Date.now() });
    problem.value = null;
    await recorder.stop(current.clientId).catch((err) => console.warn("stopping the recorder failed", err));
    return (await catchUp()) ? result() : null;
  }

  /** The server has the run: the recording can go. */
  async function markSaved() {
    const current = session.value;
    if (!current) return;
    stopWatchingClock();
    await removeRun(current.clientId);
  }

  async function discard() {
    generation++;
    const current = session.value;
    forget();
    if (current) await removeRun(current.clientId);
  }

  /** The screen closes without a decision about the run, so it stays. */
  async function dispose() {
    generation++;
    stopWatchingClock();
    await recorder.detach();
  }

  onUnmounted(() => void dispose());

  return {
    status,
    session,
    points,
    error,
    restored,
    interrupted,
    waitingForFix,
    rejectedAccuracyM,
    readFailed,
    problem,
    distanceM,
    elapsedS,
    paceSPerKm,
    start,
    pause,
    resume,
    finish,
    markSaved,
    discard,
    dispose,
    catchUp,
  };
}
