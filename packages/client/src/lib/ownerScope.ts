/**
 * Offline data belongs to one user on one server. The scope `<server origin>|<userId>` marks every
 * local record: outbox items, the active workout, the sync log, and the Health Connect scan time with
 * its imported, rejected and failed workouts.
 *
 * While the user of a token is unknown, new records carry a random marker of that token. They get
 * the scope when the server names the user of the same token, or later when a user claims them
 * (lib/syncQueue.ts). Records without any scope come from older versions.
 */
import { api, apiBase, getPendingScope, getToken, getUserId, setPendingScope, setToken, setUserId } from "./api";
import { newPendingScope } from "./id";
import { moveRecords } from "./idb";

export const LAST_CHECK_KEY = "liftr.healthconnect.lastCheck";
export const SYNC_LOG_KEY = "liftr.healthconnect.syncLog";
export const IMPORTED_WORKOUTS_KEY = "liftr.healthconnect.imported";
export const REJECTED_WORKOUTS_KEY = "liftr.healthconnect.rejected";
export const FAILED_WORKOUTS_KEY = "liftr.healthconnect.failed";

/** "" without a session, or while its user is unknown. */
export function currentScope(): string {
  const userId = getUserId();
  if (!userId || !getToken()) return "";
  return `${new URL(apiBase() || window.location.origin).origin}|${userId}`;
}

export function parseScope(scope: string): { origin: string; userId: string } {
  const split = scope.lastIndexOf("|");
  return { origin: scope.slice(0, split), userId: scope.slice(split + 1) };
}

/** The scope of a new record. "" only without a session. */
export function recordScope(): string {
  const scope = currentScope();
  if (scope || !getToken()) return scope;
  if (!getPendingScope()) setPendingScope(newPendingScope());
  return getPendingScope();
}

/** What `scope` stands for now: a marker of the current token becomes its user's scope. */
export function resolveScope(scope: string): string {
  if (!scope) return recordScope();
  return scope === getPendingScope() ? currentScope() || scope : scope;
}

/** The storage key of one scope. "" gives the key that older versions used. */
export function scopedKey(key: string, scope: string): string {
  return scope ? `${key}|${scope}` : key;
}

/** Gives `scope` the records of the current token's marker, and those of older versions, which go
 *  to the first user that is known after the update. */
async function adoptRecords(scope: string) {
  for (const key of [LAST_CHECK_KEY, SYNC_LOG_KEY]) {
    const value = localStorage.getItem(key);
    if (value === null) continue;
    if (localStorage.getItem(scopedKey(key, scope)) === null) localStorage.setItem(scopedKey(key, scope), value);
    localStorage.removeItem(key);
  }
  try {
    const pending = getPendingScope();
    if (pending) await moveRecords(pending, scope);
    await moveRecords("", scope);
  } catch (err) {
    console.warn("adopting offline data failed", err);
  }
}

/** The account of the current token. */
export const fetchOwner = () => api.get<{ id: string; name: string; username: string }>("/api/auth/me");

/** Asks the server who owns the current token. */
export async function refreshOwner(): Promise<void> {
  const token = getToken();
  const { id } = await fetchOwner();
  if (!id || getToken() !== token) return;
  setUserId(id);
  const scope = currentScope();
  if (scope) await adoptRecords(scope);
}

/** For a session whose user is still unknown, as after an update from an older version. */
export async function learnScope(): Promise<string> {
  if (getToken()) await refreshOwner();
  return currentScope();
}

/** Stores a new token and its user. Leaves no token behind if the user cannot be read. */
export async function startSession(token: string): Promise<void> {
  setToken(token);
  try {
    await refreshOwner();
  } catch (err) {
    clearSession();
    throw err;
  }
}

/** Offline records stay on the device: their owner finds them at the next login. */
export function clearSession(): void {
  setToken("");
}
