/**
 * Offline data belongs to one user on one server. The scope `<server origin>|<userId>` marks every
 * local record: outbox items, the active workout, the Health Connect scan time and the sync log.
 */
import { api, apiBase, getToken, getUserId, setToken, setUserId } from "./api";
import { adoptUnscopedRecords } from "./idb";

export const LAST_CHECK_KEY = "liftr.healthconnect.lastCheck";
export const SYNC_LOG_KEY = "liftr.healthconnect.syncLog";

/** "" without a session, or while its user is unknown. */
export function currentScope(): string {
  const userId = getUserId();
  if (!userId || !getToken()) return "";
  return `${new URL(apiBase() || window.location.origin).origin}|${userId}`;
}

/** The storage key of one scope. "" gives the key that older versions used. */
export function scopedKey(key: string, scope: string): string {
  return scope ? `${key}|${scope}` : key;
}

/** Records written before scopes existed go to the first user that is known afterwards. */
async function adoptUnscoped(scope: string) {
  for (const key of [LAST_CHECK_KEY, SYNC_LOG_KEY]) {
    const value = localStorage.getItem(key);
    if (value === null) continue;
    if (localStorage.getItem(scopedKey(key, scope)) === null) localStorage.setItem(scopedKey(key, scope), value);
    localStorage.removeItem(key);
  }
  try {
    await adoptUnscopedRecords(scope);
  } catch (err) {
    console.warn("adopting older offline data failed", err);
  }
}

/** Asks the server who owns the current token. */
export async function refreshOwner(): Promise<void> {
  const token = getToken();
  // The service worker caches GET /api/* by URL, not by token. A URL that was never requested
  // before cannot be answered with another user's cached response.
  const { id } = await api.get<{ id: string }>(`/api/auth/me?fresh=${crypto.randomUUID()}`);
  if (!id || getToken() !== token) return;
  setUserId(id);
  const scope = currentScope();
  if (scope) await adoptUnscoped(scope);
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
