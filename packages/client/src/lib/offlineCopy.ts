/**
 * Reads that must also work without the server. The server is always asked first. The last answer
 * is stored per scope (lib/ownerScope.ts), so no other user and no other server ever gets it.
 */
import { api, ApiError, getToken } from "./api";
import { loadResponseCopy, saveResponseCopy } from "./idb";
import { currentScope } from "./ownerScope";

/** A weak signal must not hold a screen for the whole request timeout while a copy exists. */
const SLOW_NETWORK_MS = 5_000;

/** No answer at all, or a proxy that cannot reach the server. */
const isUnreachable = (err: unknown) => !(err instanceof ApiError) || [0, 502, 503, 504].includes(err.status);

export async function getWithCopy<T>(path: string): Promise<T> {
  const scope = currentScope();
  if (!scope) return api.get<T>(path);
  const key = `${scope}|${path}`;
  const copy = await loadResponseCopy<T>(key).catch(() => undefined);
  // The session changed while the copy loaded.
  if (currentScope() !== scope) return api.get<T>(path);

  const token = getToken();
  const fresh = api.get<T>(path).then(async (result) => {
    if (getToken() === token) await saveResponseCopy(key, result).catch(() => {});
    return result;
  });
  if (copy === undefined) return fresh;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fresh.catch((err: unknown) => {
        if (!isUnreachable(err) || currentScope() !== scope) throw err;
        return copy;
      }),
      new Promise<T>((resolve) => (timer = setTimeout(() => resolve(copy), SLOW_NETWORK_MS))),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
