/**
 * Reads that must also work without the server. The server is always asked first. The last answer
 * is stored per scope (lib/ownerScope.ts), so no other user and no other server ever gets it.
 * An edit removes the copies that it makes wrong (lib/copyInvalidation.ts).
 */
import { api, ApiError, getToken } from "./api";
import { editedSince, readMark } from "./copyInvalidation";
import { loadResponseCopy, saveResponseCopy } from "./idb";
import { currentScope } from "./ownerScope";

/** A weak signal must not hold a screen for the whole request timeout while a copy exists. */
const SLOW_NETWORK_MS = 5_000;

/** No answer at all, or a proxy that cannot reach the server. */
const isUnreachable = (err: unknown) => !(err instanceof ApiError) || [0, 502, 503, 504].includes(err.status);

const copyKey = (scope: string, path: string) => `${scope}|${path}`;

const store = (scope: string, path: string, value: unknown) => saveResponseCopy(copyKey(scope, path), value).catch(() => {});

/** `path` names the copy. `requestPath` is for a query that must not split the copies, for example
 *  today's date. */
export async function getWithCopy<T>(path: string, requestPath = path): Promise<T> {
  const scope = currentScope();
  if (!scope) return api.get<T>(requestPath);

  const token = getToken();
  const mark = readMark();
  const fresh = api.get<T>(requestPath).then(async (value) => {
    if (getToken() === token && !editedSince(path, mark)) await store(scope, path, value);
    return value;
  });

  // Read only when needed: an edit during the request has removed or replaced it by then.
  const copy = async () => {
    const value = await loadResponseCopy<T>(copyKey(scope, path)).catch(() => undefined);
    return currentScope() === scope ? value : undefined;
  };
  const answered = fresh.catch(async (err: unknown) => {
    const value = isUnreachable(err) ? await copy() : undefined;
    if (value === undefined) throw err;
    return value;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      void copy().then((value) => {
        if (value !== undefined) resolve(value);
      });
    }, SLOW_NETWORK_MS);
  });
  try {
    return await Promise.race([answered, slow]);
  } finally {
    clearTimeout(timer);
  }
}

/** For a write that answers with the new value of `path`: the copy gets it at once. */
export async function writeThroughCopy<T>(path: string, write: () => Promise<T>): Promise<T> {
  const scope = currentScope();
  const token = getToken();
  const value = await write();
  if (scope && getToken() === token) await store(scope, path, value);
  return value;
}
