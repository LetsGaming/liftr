import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { resolveDbPath } from "@liftr/db";

// Anchored to this file's own location (packages/server/src or .../dist, both 3 levels below
// the repo root), not process.cwd(): a cwd-relative "../../data/liftr.db" only resolved
// correctly when launched with cwd=packages/server (pnpm --filter's convention); run from the
// repo root instead (`pnpm test`, `vitest`) it escaped the repo entirely, onto a stray db file
// outside version control that then drifted out of sync with the tracked migrations.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** Same package.json scripts/bump-version.mjs keeps in sync with the git release tag: the
 *  single source of truth for "what version is this server", exposed via /api/health so a
 *  self-hosted client can detect it was upgraded independently of the server. */
const serverVersion = (
  JSON.parse(readFileSync(path.join(repoRoot, "packages/server/package.json"), "utf8")) as { version: string }
).version;

function commaList(value: string | undefined): string[] {
  return value?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];
}

function parseCacheMb(value: string | undefined): number {
  const n = Number(value);
  return value !== undefined && value.trim() !== "" && Number.isFinite(n) && n >= 0 ? n : 500;
}

const trustedProxies = commaList(process.env.LIFTR_TRUST_PROXY);

/** Minimal env config. Auth stays deliberately simple: present, not elaborate. */
export const env = {
  port: Number(process.env.PORT ?? 3001),
  version: serverVersion,
  dbPath: resolveDbPath(repoRoot).path,
  imagesDir: process.env.LIFTR_IMAGES_DIR ?? path.join(repoRoot, "data/images"),
  clientDistDir: process.env.LIFTR_CLIENT_DIST ?? path.join(repoRoot, "packages/client/dist"),
  /** Comma-separated allow-list, e.g. "https://liftr.example.com,capacitor://localhost". Unset
   *  (the default) keeps CORS reflecting any origin: low-risk today since auth is a bearer
   *  token in a header, not a cookie, so a malicious page gaining "permission" to call the API
   *  still can't read the token out of another origin's localStorage. Set this once the server
   *  is reachable beyond the reverse proxy's own trusted network to lock CORS down to known
   *  origins for real. */
  allowedOrigins: process.env.LIFTR_ALLOWED_ORIGINS === undefined ? null : commaList(process.env.LIFTR_ALLOWED_ORIGINS),
  /** Addresses or CIDR ranges of the reverse proxy whose `X-Forwarded-For` header names the real
   *  client. Off by default: a client that connects directly could otherwise claim any address and
   *  get a new login budget on each try. */
  trustProxy: trustedProxies.length > 0 ? trustedProxies : (false as const),
  /** Presets the first-time setup code (lib/setupCode.ts). Unset: a random one per start. */
  setupCode: process.env.LIFTR_SETUP_CODE,
  /** OpenRouteService: BYO API key for planned-route road-snapping + elevation. Unset is a fully
   *  supported degraded state (straight-line distance, no elevation), since self-hosting without
   *  this key is a legitimate, deliberate choice. */
  orsApiKey: process.env.LIFTR_ORS_API_KEY,
  orsBaseUrl: process.env.LIFTR_ORS_BASE_URL ?? "https://api.openrouteservice.org",
  orsProfile: process.env.LIFTR_ORS_PROFILE ?? "foot-walking",
  /** Optional contact (an address or a URL) that goes into the User-Agent of the server's requests to
   *  map tile providers and GitHub. Unset: the project URL. OpenStreetMap asks for a contactable
   *  identity so it can reach an operator whose server causes trouble. */
  operatorContact: process.env.LIFTR_OPERATOR_CONTACT,
  /** Folder of the map tile cache. Default: next to the database, so it lives on the data volume. */
  tileCacheDir: process.env.LIFTR_TILE_CACHE_DIR,
  /** Development only, honoured only when NODE_ENV is development or test: see ExternalProxyOptions.devReleaseFile. */
  devReleaseFile: process.env.LIFTR_DEV_RELEASE_FILE,
  /** Size cap of the tile cache in megabytes. 0 turns the disk cache off. */
  tileCacheMb: parseCacheMb(process.env.LIFTR_TILE_CACHE_MB),
  /** Off by default: full per-request pino logging is muted (errors/warnings, meaning 4xx/5xx
   *  responses, still log) so routine dev/seed runs don't bloat the log file with a line per
   *  request. Set
   *  to "1" for full request-level logging when actually debugging server behavior. */
  verboseLogging: process.env.LIFTR_LOG_VERBOSE === "1",
};
