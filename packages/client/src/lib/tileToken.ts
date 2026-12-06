/**
 * Map tiles come from the Liftr server, not from a third party. An image tag cannot send an
 * Authorization header, so the server hands out a short-lived signed token that goes into the tile
 * URL (`?t=`). This module fetches it, keeps one per signed-in session and renews it before the
 * server's one-hour lifetime ends.
 */
import { api, apiBase, getToken } from "./api";
import type { TileProvider } from "@liftr/shared";

/** The server lets a token live for an hour. Renewing after 50 minutes by the local clock keeps the
 *  check independent of any clock difference between phone and server. */
const REUSE_MS = 50 * 60_000;

interface Held {
  token: string;
  fetchedAt: number;
  session: string;
}

let held: Held | null = null;
let inflight: Promise<string | null> | null = null;

/** The token for tile URLs, or null when the server cannot be reached. */
export function getTileToken(force = false): Promise<string | null> {
  const session = getToken();
  if (!force && held && held.session === session && Date.now() - held.fetchedAt < REUSE_MS) {
    return Promise.resolve(held.token);
  }
  if (inflight && !force) return inflight;
  const request = api
    .get<{ token: string; expiresAt: number }>("/api/tiles/token")
    .then((res) => {
      held = { token: res.token, fetchedAt: Date.now(), session };
      return res.token;
    })
    .catch(() => null)
    .finally(() => {
      if (inflight === request) inflight = null;
    });
  inflight = request;
  return request;
}

/** Leaflet fills `{z}`, `{x}`, `{y}` and the `t` option of the layer into `{t}`. */
export function tileUrlTemplate(provider: TileProvider): string {
  return `${apiBase()}/api/tiles/${provider}/{z}/{x}/{y}?t={t}`;
}
