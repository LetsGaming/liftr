/**
 * IndexedDB layer for offline support. Two stores:
 *  - `outbox`: queued mutations, flushed to POST /api/sync on reconnect.
 *  - `activeWorkout`: the in-progress workout, written on every mutation so a crash or a
 *    locked phone mid-set loses nothing.
 * Every record belongs to one scope (lib/ownerScope.ts): outbox items carry it, and each scope has
 * its own active workout. Records without a scope come from older versions. A session whose user is
 * still unknown reads such a workout, and its first write replaces it.
 * A second database, `liftr-offline`, holds copies of server answers (lib/offlineCopy.ts). It can be
 * emptied at any time, and its changes never touch the database with the unsent data.
 * A third database, `liftr-liverun`, holds the unsaved live run: one session per scope, and the GPS
 * fixes that the browser recorded (the Android app keeps those in a native file). It is its own
 * database so that an open tab of an older version cannot block it behind a version change.
 * This is the only place raw IndexedDB access happens: everything else goes through the
 * Pinia stores in ./stores/, lib/offlineCopy.ts for the copies, or the live-run modules.
 */
import type { SyncItem } from "@liftr/shared";
import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import { isPendingScope } from "./id";
import type { LiveRunSession } from "./liveRunSession";
import type { RawFix } from "./runRecorder";

/** `firstRejectedAt` is set on the first per-item error from the server, `rejectedError` holds the
 *  code of the latest one. Items stored by older versions can lack all three optional fields. */
export type OutboxItem = SyncItem & { queuedAt: number; scope?: string; firstRejectedAt?: number; rejectedError?: string };

interface LiftrIDB extends DBSchema {
  outbox: {
    key: string; // clientId
    value: OutboxItem;
  };
  activeWorkout: {
    key: string; // activeWorkoutKey()
    value: unknown; // ActiveWorkoutState, typed in the store: kept loose here to avoid a cycle
  };
}

let dbPromise: Promise<IDBPDatabase<LiftrIDB>> | null = null;

function getDb() {
  dbPromise ??= openDB<LiftrIDB>("liftr", 1, {
    upgrade(db) {
      db.createObjectStore("outbox", { keyPath: "clientId" });
      db.createObjectStore("activeWorkout");
    },
  });
  return dbPromise;
}

let copyDbPromise: Promise<IDBPDatabase> | null = null;

function getCopyDb() {
  copyDbPromise ??= openDB("liftr-offline", 1, {
    upgrade(db) {
      db.createObjectStore("responses");
    },
  });
  return copyDbPromise;
}

export async function saveResponseCopy(key: string, value: unknown) {
  await (await getCopyDb()).put("responses", value, key);
}

/** `undefined` without a copy. */
export async function loadResponseCopy<T>(key: string): Promise<T | undefined> {
  return (await (await getCopyDb()).get("responses", key)) as T | undefined;
}

export async function deleteResponseCopies(matches: (key: string) => boolean) {
  const db = await getCopyDb();
  const keys = (await db.getAllKeys("responses")) as string[];
  await Promise.all(keys.filter(matches).map((key) => db.delete("responses", key)));
}

export async function clearResponseCopies() {
  await (await getCopyDb()).clear("responses");
}

let liveRunDbPromise: Promise<IDBPDatabase> | null = null;

function getLiveRunDb() {
  liveRunDbPromise ??= openDB("liftr-liverun", 1, {
    upgrade(db) {
      db.createObjectStore("liveRun");
    },
  });
  return liveRunDbPromise;
}

const sessionKey = (scope: string) => `session|${scope}`;
const fixPrefix = (clientId: string) => `fix|${clientId}|`;

export async function saveLiveRunSession(session: LiveRunSession, scope: string) {
  await (await getLiveRunDb()).put("liveRun", session, sessionKey(scope));
}

export async function loadLiveRunSession(scope: string): Promise<LiveRunSession | undefined> {
  return (await (await getLiveRunDb()).get("liveRun", sessionKey(scope))) as LiveRunSession | undefined;
}

export async function deleteLiveRunSession(scope: string) {
  await (await getLiveRunDb()).delete("liveRun", sessionKey(scope));
}

export async function saveLiveRunFix(clientId: string, fix: RawFix) {
  await (await getLiveRunDb()).put("liveRun", fix, fixPrefix(clientId) + fix.id);
}

async function liveRunFixKeys(clientId: string): Promise<string[]> {
  const keys = (await (await getLiveRunDb()).getAllKeys("liveRun")) as string[];
  return keys.filter((key) => key.startsWith(fixPrefix(clientId)));
}

export async function loadLiveRunFixes(clientId: string): Promise<RawFix[]> {
  const db = await getLiveRunDb();
  const fixes = await Promise.all((await liveRunFixKeys(clientId)).map((key) => db.get("liveRun", key)));
  return (fixes as RawFix[]).sort((a, b) => a.id - b.id);
}

export async function deleteLiveRunFixes(clientId: string) {
  const db = await getLiveRunDb();
  await Promise.all((await liveRunFixKeys(clientId)).map((key) => db.delete("liveRun", key)));
}

/** The scopes that have an unsaved live run. */
export async function listLiveRunScopes(): Promise<string[]> {
  const prefix = sessionKey("");
  const keys = (await (await getLiveRunDb()).getAllKeys("liveRun")) as string[];
  return keys.filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
}

/** Gives the unsaved run of `from` to `to`, unless `to` has one of its own. */
async function moveLiveRunSession(from: string, to: string) {
  const source = await loadLiveRunSession(from);
  if (!source || from === to || (await loadLiveRunSession(to))) return;
  await saveLiveRunSession(source, to);
  await deleteLiveRunSession(from);
}

const UNSCOPED_WORKOUT_KEY = "current";

function activeWorkoutKey(scope: string): string {
  return scope ? `${UNSCOPED_WORKOUT_KEY}|${scope}` : UNSCOPED_WORKOUT_KEY;
}

export async function enqueueOutboxItem(item: OutboxItem) {
  const db = await getDb();
  await db.put("outbox", item);
}

/** Queues `item` and stores the active workout that already reflects it, in one transaction, so a
 *  crash keeps both or neither. `null` removes the active workout. Both belong to the item's scope. */
export async function enqueueWithActiveWorkout(item: OutboxItem, activeWorkout: unknown) {
  const db = await getDb();
  const tx = db.transaction(["outbox", "activeWorkout"], "readwrite");
  const workouts = tx.objectStore("activeWorkout");
  const key = activeWorkoutKey(item.scope ?? "");
  await Promise.all([
    ...(isPendingScope(item.scope ?? "") ? [workouts.delete(UNSCOPED_WORKOUT_KEY)] : []),
    tx.objectStore("outbox").put(item),
    activeWorkout === null ? workouts.delete(key) : workouts.put(activeWorkout, key),
    tx.done,
  ]);
}

export async function listOutboxItems(): Promise<OutboxItem[]> {
  const db = await getDb();
  const items = await db.getAll("outbox");
  // ponytail: in-memory sort, fine up to a few hundred items; add an IDB index if the outbox
  // ever grows large. getAll() returns rows in clientId (UUID) key order, not queue order.
  return items.sort((a, b) => a.queuedAt - b.queuedAt);
}

export async function removeOutboxItem(clientId: string) {
  const db = await getDb();
  await db.delete("outbox", clientId);
}

export async function saveActiveWorkout(state: unknown, scope: string) {
  const db = await getDb();
  await db.put("activeWorkout", state, activeWorkoutKey(scope));
  if (isPendingScope(scope)) await db.delete("activeWorkout", UNSCOPED_WORKOUT_KEY);
}

/**
 * `isValid` is a caller-supplied runtime shape guard, not just a type param: a stale/mid-migration
 * persisted value (an older app version's shape) must not be trusted straight into typed state.
 * The store type (ActiveWorkoutState) can't be imported here without a cycle, so the check lives
 * with the caller; a value that fails it is treated the same as "not cached" rather than crashing.
 */
export async function loadActiveWorkout<T>(isValid: (value: unknown) => value is T, scope: string): Promise<T | undefined> {
  const db = await getDb();
  let value = await db.get("activeWorkout", activeWorkoutKey(scope));
  if (value === undefined && isPendingScope(scope)) value = await db.get("activeWorkout", UNSCOPED_WORKOUT_KEY);
  return isValid(value) ? value : undefined;
}

export async function clearActiveWorkout(scope: string) {
  const db = await getDb();
  await db.delete("activeWorkout", activeWorkoutKey(scope));
  if (isPendingScope(scope)) await db.delete("activeWorkout", UNSCOPED_WORKOUT_KEY);
}

/** The scopes that have an active workout. */
export async function listWorkoutScopes(): Promise<string[]> {
  const db = await getDb();
  const prefix = activeWorkoutKey("x").slice(0, -1);
  return (await db.getAllKeys("activeWorkout")).filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
}

/** The same entry without the server's verdict, so that it is sent again. */
export function withoutRejection(item: OutboxItem): OutboxItem {
  const copy = { ...item };
  delete copy.firstRejectedAt;
  delete copy.rejectedError;
  return copy;
}

/** Gives `to` the listed outbox items of `from`, without their rejection, and the active workout and
 *  unsaved live run of `from`. Those of `to` are never replaced: then `from` keeps its own. */
export async function claimRecords(from: string, clientIds: string[], to: string) {
  const db = await getDb();
  const tx = db.transaction(["outbox", "activeWorkout"], "readwrite");
  const outbox = tx.objectStore("outbox");
  const chosen = new Set(clientIds);
  for (const item of await outbox.getAll()) {
    if (item.scope === from && chosen.has(item.clientId)) await outbox.put({ ...withoutRejection(item), scope: to });
  }
  const workouts = tx.objectStore("activeWorkout");
  const source = (await workouts.get(activeWorkoutKey(from))) as object | undefined;
  if (source && !(await workouts.get(activeWorkoutKey(to)))) {
    await workouts.put({ ...source, scope: to }, activeWorkoutKey(to));
    await workouts.delete(activeWorkoutKey(from));
  }
  await tx.done;
  await moveLiveRunSession(from, to);
}

/** Gives every record of `from` to `scope`. "" stands for the records of older versions. */
export async function moveRecords(from: string, scope: string) {
  const db = await getDb();
  const tx = db.transaction(["outbox", "activeWorkout"], "readwrite");
  const outbox = tx.objectStore("outbox");
  for (const item of await outbox.getAll()) {
    if ((item.scope ?? "") === from) await outbox.put({ ...item, scope });
  }
  const workouts = tx.objectStore("activeWorkout");
  const source = (await workouts.get(activeWorkoutKey(from))) as { workoutId?: string } | undefined;
  if (source) {
    const own = (await workouts.get(activeWorkoutKey(scope))) as { workoutId?: string } | undefined;
    if (!own) await workouts.put({ ...source, scope }, activeWorkoutKey(scope));
    if (!own || own.workoutId === source.workoutId) await workouts.delete(activeWorkoutKey(from));
  }
  await tx.done;
  await moveLiveRunSession(from, scope);
}
