#!/usr/bin/env node
/**
 * Run this BEFORE doing any manual/dashboard work in this repo. Starts an isolated backend
 * (Fastify) + dashboard (Vue/Vite) pair — own SQLite file, own log dir, own free ports — then
 * migrates that database, ingests the exercise catalog into it, seeds
 * it with realistic mock data (profile, equipment, bodyweight trend, a routine + mesocycle,
 * several weeks of workout history across multiple exercises, a run, a custom exercise), and
 * prints the URLs to use.
 *
 * `--id <name>` (default: "default") namespaces everything — data/agent-<id>/,
 * logs/agent-<id>/ — so multiple agents/sessions working in this same checkout at once never
 * collide on the same database file or port. Always pair with `scripts/dev-down.mjs --id <name>`
 * when done.
 *
 * By default, the printed dashboard URL logs itself in as the seeded owner (see "auto-login"
 * below) — pass `--loggedout` to get a plain URL that lands on the login screen instead, e.g. to
 * manually exercise the login/logout flow itself.
 *
 * Exercise catalog images (photos, muscle-diagram SVGs) are the one thing NOT namespaced per
 * session — they're static, network-fetched, content-identical assets, not session data, so they
 * live in the ordinary shared data/images/ dir (the same one plain `pnpm dev` already uses) and
 * are only ever downloaded once, the first time any session needs them.
 *
 * The other thing not namespaced per session is the *seed cache*: catalog ingest + the full mock-
 * data seed pipeline (scripts/seed-mock-data.ts) are the slow part of this script, and their
 * output is fully determined by code/schema/catalog state, not by which session is running it —
 * see scripts/lib/seedCache.mjs. On a cache hit, this script copies a previously-seeded database
 * straight into this session's own private dbPath instead of re-running the seed pipeline; the
 * cache itself is read-only from a session's perspective, so this never couples one session's
 * database to another's. Pass `--fresh` to bypass the cache (still repopulates it afterward) when
 * you specifically need today-relative mock-data timestamps.
 *
 * Usage: node scripts/dev-up.mjs [--id <name>] [--verbose] [--fresh] [--loggedout]
 */
import { parseArgs } from "./lib/parseArgs.mjs";
import { DEV_OWNER_USERNAME, DEV_OWNER_PASSWORD } from "./lib/devOwner.mjs";
import { DevSessionError, startDevSession } from "./lib/devSession.mjs";

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { id } = args;
  const log = (msg) => console.log(`[dev-up:${id}] ${msg}`);

  const { backendPort, logDir, devToken, dashboardUrl } = await startDevSession(args, log);

  console.log("");
  log("ready.");
  console.log(`  Dashboard:  ${dashboardUrl}`);
  console.log(`  Backend:    http://localhost:${backendPort}`);
  console.log(`  Auth:       ${DEV_OWNER_USERNAME} / ${DEV_OWNER_PASSWORD}${devToken ? " (already logged in via the dashboard URL above)" : ""}`);
  const queueUrl = new URL(dashboardUrl);
  queueUrl.pathname = "/sync-queue";
  queueUrl.searchParams.set("devQueue", "1");
  console.log(`  Unsynced:   ${queueUrl}  (fills the browser's unsent entries)`);
  const liveRunUrl = new URL(dashboardUrl);
  liveRunUrl.searchParams.set("devLiveRun", "1");
  console.log(`  Unsaved run: ${liveRunUrl}  (stores a live run that was never uploaded)`);
  console.log(`  Logs:       ${logDir}`);
  console.log(`  When done:  node scripts/dev-down.mjs --id ${id}`);
  // Deliberately no process.exit(0) here: both children are already detached + unref'd, so the
  // event loop has nothing left keeping it alive and node exits on its own once this function
  // returns. A forced process.exit() right after spawning detached children tears libuv down
  // before their process handles finish detaching on Windows, which is what was producing
  // `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c` after this
  // script's own "ready." line — letting the loop drain naturally avoids that abrupt teardown.
}

main().catch((err) => {
  if (!(err instanceof DevSessionError)) console.error(err);
  process.exit(1);
});
