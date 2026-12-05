/**
 * Reads that must also work without the server. The server is always asked first. The last answer
 * is stored per scope (lib/ownerScope.ts), so no other user and no other server ever gets it.
 */
import { api, ApiError, getLastWrite, getToken } from "./api";
import { loadResponseCopy, saveResponseCopy } from "./idb";
import { currentScope } from "./ownerScope";

/** A weak signal must not hold a screen for the whole request timeout while a copy exists. */
const SLOW_NETWORK_MS = 5_000;

interface Copy<T> {
  value: T;
  /** When the request that gave `value` started. */
  startedAt: number;
}

/** No answer at all, or a proxy that cannot reach the server. */
const isUnreachable = (err: unknown) => !(err instanceof ApiError) || [0, 502, 503, 504].includes(err.status);

const copyKey = (scope: string, path: string) => `${scope}|${path}`;

const store = <T>(scope: string, path: string, copy: Copy<T>) => saveResponseCopy(copyKey(scope, path), copy).catch(() => {});

export async function getWithCopy<T>(path: string): Promise<T> {
  const scope = currentScope();
  if (!scope) return api.get<T>(path);

  const token = getToken();
  const startedAt = Date.now();
  const stored = loadResponseCopy<Copy<T>>(copyKey(scope, path)).catch(() => undefined);
  const fresh = api.get<T>(path).then(async (value) => {
    if (getToken() === token) await store(scope, path, { value, startedAt });
    return value;
  });

  const answered = fresh.catch(async (err: unknown) => {
    const copy = await stored;
    if (!copy || !isUnreachable(err) || currentScope() !== scope) throw err;
    return copy.value;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done = false;
  const slow = new Promise<T>((resolve) => {
    void stored.then((copy) => {
      if (!copy || done) return;
      timer = setTimeout(
        () => {
          // A copy from before the last write can undo that write on screen, and the next edit
          // would then overwrite it on the server.
          if (currentScope() === scope && copy.startedAt >= getLastWrite()) resolve(copy.value);
        },
        Math.max(0, startedAt + SLOW_NETWORK_MS - Date.now()),
      );
    });
  });
  try {
    return await Promise.race([answered, slow]);
  } finally {
    done = true;
    clearTimeout(timer);
  }
}

/** For a write that answers with the new value of `path`: the copy gets it at once. */
export async function writeThroughCopy<T>(path: string, write: () => Promise<T>): Promise<T> {
  const scope = currentScope();
  const token = getToken();
  const value = await write();
  if (scope && getToken() === token) await store(scope, path, { value, startedAt: Date.now() });
  return value;
}
