export const PROJECT_URL = "https://github.com/LetsGaming/liftr";

/** The only hosts the server contacts for relayed content. A URL is built from a fixed table and
 *  checked again here, so a bug in a table can never reach another host. */
export const ALLOWED_UPSTREAM_HOSTS: ReadonlySet<string> = new Set([
  "tile.openstreetmap.org",
  "tiles.maps.eox.at",
  "api.github.com",
  // Official orthophoto services of the states (packages/shared/src/map/stateImagery.ts).
  "www.wmts.nrw.de",
  "wmtsod1.bayernwolke.de",
  "www.gds-srv.hessen.de",
  "geo4.service24.rlp.de",
  "opendata.lgln.niedersachsen.de",
  "geodienste.hamburg.de",
  "dienste.gdi-sh.de",
  "geodienste.bremen.de",
  "gdi.berlin.de",
  "isk.geobasis-bb.de",
  "www.geodaten-mv.de",
  "geodienste.sachsen.de",
  "www.geoproxy.geoportal-th.de",
  "geoportal.saarland.de",
]);

export const UPSTREAM_TIMEOUT_MS = 5_000;
export const MAX_TILE_BYTES = 200 * 1024;
/** A PNG border tile is larger than the JPEG of the same view (measured 120 to 150 KB). */
export const MAX_PNG_TILE_BYTES = 512 * 1024;
export const MAX_JSON_BYTES = 512 * 1024;

const CONTACT = /^[!-~]([ -~]{0,198}[!-~])?$/;

/** `Liftr/<version> (+<project url>; contact: <operator contact>)`. A contact with control
 *  characters, non-ASCII text or an odd length is ignored, so it cannot add a header line. */
export function buildUserAgent(version: string, contact: string | undefined): string {
  const safe = contact !== undefined && CONTACT.test(contact.trim()) ? contact.trim() : PROJECT_URL;
  return `Liftr/${version} (+${PROJECT_URL}; contact: ${safe})`;
}

export class UpstreamError extends Error {
  constructor(
    readonly kind: "not_found" | "not_modified" | "unavailable" | "rejected" | "busy",
    readonly status?: number,
  ) {
    super(`upstream ${kind}${status ? ` ${status}` : ""}`);
  }
}

export interface UpstreamOptions {
  fetchImpl: typeof fetch;
  userAgent: string;
  accept: string;
  etag?: string;
  extraHeaders?: Record<string, string>;
  maxBytes: number;
}

export function assertAllowedUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password || !ALLOWED_UPSTREAM_HOSTS.has(url.hostname)) {
    throw new UpstreamError("rejected");
  }
  return url;
}

async function readLimited(res: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > maxBytes) throw new UpstreamError("rejected");
  if (!res.body) throw new UpstreamError("rejected");
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new UpstreamError("rejected");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export interface UpstreamBody {
  body: Buffer;
  contentType: string;
  etag: string | null;
  /** Seconds from upstream `Cache-Control: max-age`, or null. */
  maxAgeSeconds: number | null;
}

/** One GET to an allow-listed https host: no redirects, a timeout, a size cap, no cookies or
 *  caller data. A 404 or 304 and any other failure come back as an `UpstreamError`. */
export async function fetchUpstream(raw: string, opts: UpstreamOptions): Promise<UpstreamBody> {
  const url = assertAllowedUrl(raw);
  const headers: Record<string, string> = { ...opts.extraHeaders, "User-Agent": opts.userAgent, Accept: opts.accept };
  if (opts.etag) headers["If-None-Match"] = opts.etag;
  let res: Response;
  try {
    res = await opts.fetchImpl(url.href, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      headers,
    });
  } catch {
    throw new UpstreamError("unavailable");
  }
  if (res.status === 304) throw new UpstreamError("not_modified", 304);
  if (res.status === 404) {
    await res.body?.cancel().catch(() => undefined);
    throw new UpstreamError("not_found", 404);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new UpstreamError("unavailable", res.status);
  }
  let body: Buffer;
  try {
    body = await readLimited(res, opts.maxBytes);
  } catch (err) {
    throw err instanceof UpstreamError ? err : new UpstreamError("unavailable");
  }
  const maxAge = /max-age=(\d+)/.exec(res.headers.get("cache-control") ?? "");
  return {
    body,
    contentType: (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase(),
    etag: res.headers.get("etag"),
    maxAgeSeconds: maxAge ? Number(maxAge[1]) : null,
  };
}

/** The image type the first bytes declare, so a body labelled as an image but holding anything
 *  else never reaches the cache or a client. */
export function sniffImage(body: Buffer): "image/png" | "image/jpeg" | null {
  if (body.length >= 8 && body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (body.length >= 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) return "image/jpeg";
  return null;
}

/** Runs at most `max` upstream requests at once and queues the rest. The queue serves the user with
 *  that was served longest ago first (ties: first come), so one user cannot fill it alone. A request
 *  that waits longer than `waitMs`, or finds the queue full, is refused with a 503 so that nothing
 *  waits without limit. */
export function createLimiter(max: number, maxQueue = 200, waitMs = 8_000) {
  let active = 0;
  let turn = 0;
  const lastServed = new Map<string, number>();
  const waiting: Array<{ user: string; start: () => void }> = [];
  return async function run<T>(task: () => Promise<T>, user = ""): Promise<T> {
    if (active >= max) {
      if (waiting.length >= maxQueue) throw new UpstreamError("busy", 503);
      await new Promise<void>((resolve, reject) => {
        const entry = {
          user,
          // The turn is taken at the handoff, so the next release already sees it.
          start: () => (clearTimeout(timer), lastServed.set(user, ++turn), resolve()),
        };
        const timer = setTimeout(() => {
          const at = waiting.indexOf(entry);
          if (at >= 0) waiting.splice(at, 1);
          reject(new UpstreamError("busy", 503));
        }, waitMs);
        waiting.push(entry);
      });
    } else {
      active++;
      lastServed.set(user, ++turn);
    }
    try {
      return await task();
    } finally {
      let next = -1;
      for (let i = 0; i < waiting.length; i++) {
        if (next < 0 || (lastServed.get(waiting[i]!.user) ?? 0) < (lastServed.get(waiting[next]!.user) ?? 0)) next = i;
      }
      if (next >= 0) waiting.splice(next, 1)[0]!.start();
      else active--;
    }
  };
}

/** Caps how many uncached upstream fetches start in a minute: one budget per user and one for all
 *  users. A user may always make its first `floor` fetches of a window, even when the budget of all
 *  users is spent, so a few heavy users cannot lock out everyone else. A fixed one minute window is
 *  enough here. */
export function createFetchBudget(perUser: number, global: number, floor: number, now: () => number) {
  let windowStart = now();
  let total = 0;
  const users = new Map<string, number>();
  return {
    take(user: string): boolean {
      if (now() - windowStart >= 60_000) {
        windowStart = now();
        total = 0;
        users.clear();
      }
      const mine = users.get(user) ?? 0;
      if (mine >= perUser || (total >= global && mine >= floor)) return false;
      total++;
      users.set(user, mine + 1);
      return true;
    },
  };
}

/** A url that is safe to log: the tile token in `?t=` is a credential for an hour. Every `t`
 *  parameter goes, whatever the case or the encoding of its name, in any url. */
export function redactedUrl(url: string): string {
  return url.replace(/([?&;])(?:t|%74)=[^&#]*/gi, "$1t=redacted");
}

/** Runs `task` once per key at a time: callers that arrive while it runs share its result. */
export function createCoalescer<T>() {
  const running = new Map<string, Promise<T>>();
  return (key: string, task: () => Promise<T>): Promise<T> => {
    const existing = running.get(key);
    if (existing) return existing;
    const promise = task().finally(() => running.delete(key));
    running.set(key, promise);
    return promise;
  };
}
