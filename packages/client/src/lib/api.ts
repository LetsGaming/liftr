/**
 * Thin fetch wrapper. The bearer token lives in localStorage, together with the id of the user it
 * belongs to (lib/ownerScope.ts). A 401 for the current session ends it and tells AuthGate.vue.
 *
 * `apiBase()` matters once the client runs inside a Capacitor WebView: there's no dev-server
 * proxy and no same-origin server to fall back to on-device, so every request needs an absolute
 * server URL. On native, that's whatever the user entered and verified via ServerGate.vue
 * (composables/useServerConnection.ts): never baked in at build time, so moving/rebuilding the
 * backend never requires a new APK. On web, this stays "" (same-origin; the existing Vite dev
 * proxy or the server's own single-origin static serving handles the rest).
 */
import { beginEdit } from "./copyInvalidation";
import { clearResponseCopies } from "./idb";
import { isNative } from "./platform";
import { assertSecureServer } from "./serverSecurity";

const TOKEN_KEY = "liftr.token";
const USER_ID_KEY = "liftr.userId";
const PENDING_SCOPE_KEY = "liftr.pendingScope";
const SERVER_URL_KEY = "liftr.serverUrl";
const SERVER_VERSION_KEY = "liftr.serverVersion";

export function apiBase(): string {
  return isNative() ? getServerUrl() : "";
}

export function getServerUrl(): string {
  return localStorage.getItem(SERVER_URL_KEY) ?? "";
}

export function setServerUrl(url: string) {
  localStorage.setItem(SERVER_URL_KEY, url);
}

/** Last version the saved server reported via /api/health (useServerConnection.ts's
 *  checkVersionMismatch): persisted so ProfilePage can show it immediately on open, before that
 *  boot's own re-check has finished. */
export function getServerVersion(): string | null {
  return localStorage.getItem(SERVER_VERSION_KEY);
}

export function setServerVersion(version: string) {
  localStorage.setItem(SERVER_VERSION_KEY, version);
}

export function getToken(): string {
  return localStorage.getItem(TOKEN_KEY) ?? "";
}

const sessionEndedListeners = new Set<() => void>();

/** Called for every end of a session: logout, expiry, account deletion and another server. Returns
 *  the function that removes the listener again. */
export function onSessionEnded(listener: () => void): () => void {
  sessionEndedListeners.add(listener);
  return () => void sessionEndedListeners.delete(listener);
}

export function setToken(token: string) {
  const previous = getToken();
  // A new token can belong to another user.
  if (token !== previous) {
    localStorage.removeItem(USER_ID_KEY);
    localStorage.removeItem(PENDING_SCOPE_KEY);
  }
  localStorage.setItem(TOKEN_KEY, token);
  if (previous && token !== previous) sessionEndedListeners.forEach((listener) => listener());
}

export function getUserId(): string {
  return localStorage.getItem(USER_ID_KEY) ?? "";
}

export function setUserId(userId: string) {
  localStorage.setItem(USER_ID_KEY, userId);
}

/** The marker of this token's records while its user is unknown. */
export function getPendingScope(): string {
  return localStorage.getItem(PENDING_SCOPE_KEY) ?? "";
}

export function setPendingScope(scope: string) {
  localStorage.setItem(PENDING_SCOPE_KEY, scope);
}

const sessionExpiredListeners = new Set<() => void>();

/** Returns the function that removes the listener again. */
export function onSessionExpired(listener: () => void): () => void {
  sessionExpiredListeners.add(listener);
  return () => void sessionExpiredListeners.delete(listener);
}

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    // Server error bodies are `{ error: string, detail?: string }` (see app.ts's error handler):
    // carried here so callers (e.g. AuthGate.vue) can distinguish *why* a 400 happened instead of
    // showing one generic message for every 400 cause.
    public detail?: string,
    // The body's own `error` field: a stable machine-readable code (e.g. "password_too_common",
    // "parse_failed"). See lib/errorMessages.ts's serverErrorMessage() for mapping this to a
    // translated message instead of showing `detail` (which is sometimes prose, sometimes itself
    // a code) raw.
    public code?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

// A reachable-but-hung server (weak wifi, captive portal) would otherwise never settle, so every
// request has a timeout. 20s is generous for a small JSON call on a slow mobile connection while
// still bounding syncStore's `flushing` flag (which this timeout, surfaced as a rejection, resets
// via its existing try/finally). A caller with a large body or answer passes its own `timeoutMs`:
// UPLOAD_TIMEOUT_MS and DOWNLOAD_TIMEOUT_MS below. Same AbortController + setTimeout pattern as
// useServerConnection.ts's checkServerIdentity() (VERIFY_TIMEOUT_MS) rather than
// AbortSignal.timeout(), since that native timer doesn't run on vitest's fake-timer clock, and a
// request that hangs by design is exactly what a fake-timer test needs to simulate.
const REQUEST_TIMEOUT_MS = 20_000;
/** A file of 10 MiB needs about 3 minutes on a 0.5 Mbit/s uplink. */
export const UPLOAD_TIMEOUT_MS = 180_000;
/** The server builds the whole export before the first byte, and the ZIP can be large. */
export const DOWNLOAD_TIMEOUT_MS = 300_000;

/** `timeoutMs` replaces the default for a request with a large body or answer. It runs until the
 *  body has arrived. `responseType` "blob" returns the body as a Blob instead of JSON. */
export type RequestOptions = RequestInit & { timeoutMs?: number; responseType?: "json" | "blob" };

async function request<T>(path: string, options?: RequestOptions): Promise<T> {
  const { timeoutMs = REQUEST_TIMEOUT_MS, responseType = "json", ...init }: RequestOptions = options ?? {};
  assertSecureServer(apiBase());
  const token = getToken();
  const edit = beginEdit(init.method ?? "GET", path);
  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const callerSignal = init.signal;
  const forwardAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal?.aborted) forwardAbort();
  else callerSignal?.addEventListener("abort", forwardAbort, { once: true });
  const timeoutError = () => new ApiError(`${init.method ?? "GET"} ${path} timed out`, 0, "timeout");
  const isAbort = (err: unknown) => err instanceof Error && err.name === "AbortError";
  try {
    let res: Response;
    try {
      res = await fetch(apiBase() + path, {
        ...init,
        signal: controller.signal,
        headers: {
          // Only set Content-Type for a JSON body: Fastify's default JSON body parser rejects an
          // empty body sent with this header (400), which silently broke every bodyless DELETE
          // (e.g. routine deletion). A FormData body gets its multipart boundary from fetch.
          ...(typeof init.body === "string" ? { "Content-Type": "application/json" } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...init.headers,
        },
      });
    } catch (err) {
      const hung = timedOut && isAbort(err);
      await edit?.(hung);
      if (hung) throw timeoutError();
      throw err;
    }
    // A 504 is the timeout of a proxy, so the result is unknown.
    await edit?.(res.ok || res.status === 504);
    if (!res.ok) {
      let detail: string | undefined;
      let code: string | undefined;
      try {
        const body: unknown = await res.clone().json();
        if (body && typeof body === "object") {
          if (typeof (body as { detail?: unknown }).detail === "string") {
            detail = (body as { detail: string }).detail;
          }
          if (typeof (body as { error?: unknown }).error === "string") {
            code = (body as { error: string }).error;
          }
        }
      } catch {
        // Non-JSON or empty error body (e.g. a 429 with no body): no detail/code available.
      }
      // "invalid_credentials" is a 401 too, but means a wrong password, not a dead session. The token
      // check ignores a late answer to a request of an earlier session, and a request sent without any token.
      if (res.status === 401 && code === "unauthorized" && token && token === getToken()) {
        setToken("");
        void clearResponseCopies().catch((err) => console.warn("removing offline copies failed", err));
        for (const listener of sessionExpiredListeners) listener();
      }
      throw new ApiError(`${init.method ?? "GET"} ${path} failed: ${res.status}`, res.status, detail, code);
    }
    if (res.status === 204) return undefined as T;
    try {
      return (responseType === "blob" ? await res.blob() : await res.json()) as T;
    } catch (err) {
      if (timedOut && isAbort(err)) throw timeoutError();
      if (responseType === "blob" && !isAbort(err)) {
        throw new ApiError(`${init.method ?? "GET"} ${path} body failed`, 0, "incomplete");
      }
      throw err;
    }
  } finally {
    clearTimeout(timeout);
    callerSignal?.removeEventListener("abort", forwardAbort);
  }
}

export const api = {
  get: <T>(path: string, init?: RequestOptions) => request<T>(path, init),
  post: <T>(path: string, body: unknown, init?: RequestOptions) =>
    request<T>(path, { ...init, method: "POST", body: JSON.stringify(body) }),
  put: <T>(path: string, body: unknown) => request<T>(path, { method: "PUT", body: JSON.stringify(body) }),
  patch: <T>(path: string, body: unknown) => request<T>(path, { method: "PATCH", body: JSON.stringify(body) }),
  del: <T>(path: string) => request<T>(path, { method: "DELETE" }),
  /** Multipart upload: pass a FormData and no Content-Type, fetch adds the boundary. */
  upload: <T>(path: string, body: FormData, init?: RequestOptions) =>
    request<T>(path, { timeoutMs: UPLOAD_TIMEOUT_MS, ...init, method: "POST", body }),
  download: (path: string, init?: RequestOptions) =>
    request<Blob>(path, { timeoutMs: DOWNLOAD_TIMEOUT_MS, ...init, responseType: "blob" }),
};
