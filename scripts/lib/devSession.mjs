/**
 * The backend + dashboard half of a dev session, shared by dev-up.mjs/dev-down.mjs and their
 * Android emulator counterparts (android-dev-up.mjs/android-dev-down.mjs).
 */
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeSeedHash, readSeedCache } from "./seedCache.mjs";
import { DEV_OWNER_USERNAME, DEV_OWNER_PASSWORD } from "./devOwner.mjs";
import { readSessionFile, sessionPaths, writeSessionFile } from "./sessionFile.mjs";
import { stopEmulator } from "./androidDevice.mjs";
import { startedAsRecorded } from "./processIdentity.mjs";
import { isAlive, processInfo } from "./processInfo.mjs";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** A failure that has already been reported to the user, so no stack trace is needed. */
export class DevSessionError extends Error {}

export function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

export async function waitForHttp(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return true;
    } catch {
      // Not listening yet: keep polling.
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
}

/** Detached + unref'd so the child outlives this script's own process, with its output going straight to a log file instead of a pipe this process would otherwise need to stay alive to drain. */
function spawnBackground(command, args, { cwd, env, logFile }) {
  const fd = fs.openSync(logFile, "a");
  const child = spawn(command, args, {
    cwd,
    env,
    stdio: ["ignore", fd, fd],
    detached: true,
    // Windows-only: pnpm resolves to a .CMD shim there, and Node's spawn() no longer
    // auto-resolves PATHEXT-based shims without shell:true (a security hardening change in
    // recent Node releases): without this every spawn("pnpm", ...) call below fails with
    // "spawn pnpm ENOENT" on Windows, even though `pnpm` is on PATH and works fine from a
    // real shell. No-op on other platforms. Args are never interpolated into a shell string
    // here (spawn still passes them as an argv array), so this doesn't reopen the injection
    // risk that prompted Node's change.
    shell: process.platform === "win32",
  });
  child.unref();
  return child;
}

/** `pnpm exec tsx ...` doesn't resolve here: tsx isn't a root-level devDependency (only
 *  packages/{server,db,ingest} depend on it directly), and `pnpm exec` only looks at the *current*
 *  package's node_modules/.bin: the workspace root has none: so this fails on every platform,
 *  not just Windows, with "Command \"tsx\" not found". Invoking the packages/server copy's bin
 *  shim directly sidesteps that. */
function tsxBinPath() {
  return path.join(repoRoot, "packages", "server", "node_modules", ".bin", process.platform === "win32" ? "tsx.CMD" : "tsx");
}

/** Runs a repoRoot-relative tsx script to completion, inheriting stdio. cwd stays repoRoot since
 *  these scripts' own imports are file-relative, not cwd-relative: only `scriptPath` needs to
 *  resolve against repoRoot, which it already does as a relative path passed straight through (no
 *  shell involved). */
function runTsxScript(scriptPath, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(tsxBinPath(), ["--conditions=development", scriptPath], {
      cwd: repoRoot,
      env,
      stdio: "inherit",
      // Same Windows shim-resolution issue as spawnBackground above: tsx.CMD needs shell:true.
      shell: process.platform === "win32",
    });
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${scriptPath} exited with code ${code}`))));
  });
}

/** Returns the owner's session token, or null with the HTTP status when the login failed. */
export async function loginAsDevOwner(backendPort) {
  const res = await fetch(`http://localhost:${backendPort}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: DEV_OWNER_USERNAME, password: DEV_OWNER_PASSWORD }),
  });
  if (!res.ok) return { token: null, status: res.status };
  return { token: (await res.json()).token, status: res.status };
}

/**
 * Wipes this id's state, then starts its seeded backend and dashboard and writes its session file.
 * `onSpawn` receives each process id as soon as it exists, for callers that must clean up a
 * half-started session. `viteArgs` are extra arguments for the dashboard's Vite server. Once
 * `signal` aborts, nothing more is started or written.
 */
export async function startDevSession({ id, verbose, fresh, loggedout }, log, { onSpawn, viteArgs = [], signal } = {}) {
  const { dataDir, logDir, sessionFile } = sessionPaths(repoRoot, id);
  // Deliberately NOT namespaced: shared across every session, same dir plain `pnpm dev` uses.
  const sharedImagesDir = path.join(repoRoot, "data", "images");

  // Defensive: a previous run under this id may have crashed before dev-down.mjs ran. Start from
  // an actually-clean slate either way. Never touches sharedImagesDir.
  const previous = readSessionFile(sessionFile);
  if (previous?.android && !(await stopEmulator(previous.android, { id, dataDir }, log))) {
    throw new Error(`the emulator of the previous "${id}" session still runs: stop it first`);
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(logDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });

  const backendPort = await getFreePort();
  const vitePort = await getFreePort();
  signal?.throwIfAborted();
  const dbPath = path.join(dataDir, "liftr.db");

  const env = {
    ...process.env,
    PORT: String(backendPort),
    LIFTR_DB_PATH: dbPath,
    LIFTR_IMAGES_DIR: sharedImagesDir,
  };
  // CI-only switch: an inherited value would seed without equipment data and poison the seed cache.
  delete env.LIFTR_SEED_OFFLINE;
  // Muted by default (see app.ts): a dev/seed session otherwise logs a line per request for
  // every asset/API call the dashboard makes, bloating logDir for no real benefit. --verbose
  // restores full request logging when actually debugging server behavior.
  if (verbose) env.LIFTR_LOG_VERBOSE = "1";

  // Computed before the backend ever touches dbPath: on a hit, the cached snapshot is copied in
  // as this session's own private dbPath *before* anything opens it, so the backend's own startup
  // migration (see below) runs against an already-fully-seeded file and is simply a no-op.
  const seedHash = computeSeedHash(repoRoot);
  const cacheHit = !fresh && readSeedCache(repoRoot, seedHash, dbPath);
  if (cacheHit) {
    log(`seed cache hit (${seedHash}): reusing a previously-seeded database, skipping full reseed.`);
  } else if (fresh) {
    log(`--fresh passed: skipping seed cache, reseeding from scratch.`);
  } else {
    log(`seed cache miss (${seedHash}): will run the full seed pipeline.`);
  }

  log(`starting backend on :${backendPort} (db: ${dbPath})`);
  const backendLog = path.join(logDir, "backend.out.log");
  // buildApp() runs migrations at module-load time (packages/server/src/db.ts), so the backend
  // is also what brings this fresh SQLite file up to schema: nothing else needs to migrate it.
  const backend = spawnBackground("pnpm", ["exec", "tsx", "watch", "--conditions=development", "src/index.ts"], {
    cwd: path.join(repoRoot, "packages", "server"),
    // Only the backend: a NODE_ENV in the shared env would also reach the web build. The server honours
    // LIFTR_DEV_RELEASE_FILE only for "development" or "test".
    env: { ...env, NODE_ENV: "development" },
    logFile: backendLog,
  });
  const backendSpawnedAt = new Date().toISOString();
  onSpawn?.({ backendPid: backend.pid, backendSpawnedAt });

  const backendReady = await waitForHttp(`http://localhost:${backendPort}/api/health`, 20000);
  if (!backendReady) {
    log(`backend did not respond within 20s: check ${backendLog}`);
    throw new DevSessionError("backend did not start");
  }
  log("backend ready");
  signal?.throwIfAborted();

  if (cacheHit) {
    // The cached database already has everything except exercise/muscle images, which live in the
    // shared images dir rather than in the cached db file: still need to fetch those on a
    // machine that's never seeded before.
    log("ensuring catalog images are present (first run on this machine only)...");
    await runTsxScript("scripts/ensure-images.ts", env);
  } else {
    log("ingesting exercise catalog + seeding mock data (first run on this machine also fetches catalog images: may take a while)...");
    // LIFTR_SEED_CACHE_HASH tells seed-mock-data.ts to publish its result to the seed cache under
    // this hash once seeding succeeds, so the next dev-up.mjs run (any session, this hash) hits
    // the fast path above instead of repeating all of this.
    await runTsxScript("scripts/seed-mock-data.ts", { ...env, LIFTR_SEED_CACHE_HASH: seedHash });
  }

  // The dashboard reads this token off the URL once (main.ts, dev-only) and stores it via the
  // same setToken() AuthGate.vue itself calls, then strips it from the URL: so by default the
  // very first paint is already past the login screen, matching what a human actually wants from
  // a disposable per-session seeded database. --loggedout skips this to deliberately land on the
  // login screen instead (e.g. to exercise the login flow itself).
  let devToken = null;
  if (!loggedout) {
    const { token, status } = await loginAsDevOwner(backendPort);
    if (token) {
      devToken = token;
    } else {
      log(`auto-login failed (${status}): printing a plain URL instead; check ${backendLog}`);
    }
  }

  signal?.throwIfAborted();
  log(`starting dashboard on :${vitePort}`);
  const viteLog = path.join(logDir, "vite.out.log");
  // --bypass-lock: Vite otherwise refuses a second dev server for this project, and with it a second
  // session.
  const viteCommand = ["exec", "vite", "--port", String(vitePort), "--strictPort", "--bypass-lock", ...viteArgs];
  const vite = spawnBackground("pnpm", viteCommand, {
    cwd: path.join(repoRoot, "packages", "client"),
    env: { ...env, BACKEND_PORT: String(backendPort) },
    logFile: viteLog,
  });
  const viteSpawnedAt = new Date().toISOString();
  onSpawn?.({ vitePid: vite.pid, viteSpawnedAt });

  const viteReady = await waitForHttp(`http://localhost:${vitePort}/`, 20000);
  if (!viteReady) {
    log(`dashboard did not respond within 20s: check ${viteLog}`);
  }

  signal?.throwIfAborted();
  writeSessionFile(sessionFile, {
    id,
    backendPort,
    vitePort,
    backendPid: backend.pid,
    backendSpawnedAt,
    vitePid: vite.pid,
    viteSpawnedAt,
    dataDir,
    logDir,
    startedAt: new Date().toISOString(),
  });

  const dashboardUrl = devToken ? `http://localhost:${vitePort}/?devToken=${devToken}` : `http://localhost:${vitePort}`;

  return { backendPort, vitePort, dataDir, logDir, sessionFile, devToken, dashboardUrl, viteReady };
}

/** Kills exactly this one PID (and, on Windows, its child processes): never a pattern/name-based
 *  kill. `recorded` must match the process's start time, because the PID can belong to another
 *  process by now. */
function killPid(pid, label, log, recorded) {
  if (!pid) return;
  if (!isAlive(pid)) {
    log(`${label} (pid ${pid}) was already stopped`);
    return;
  }
  const info = processInfo(pid);
  if (!info || !startedAsRecorded(info.startedMs, recorded)) {
    log(`pid ${pid} is not this session's ${label}: left it running`);
    return;
  }
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      process.kill(pid, "SIGTERM");
    }
    log(`stopped ${label} (pid ${pid})`);
  } catch {
    log(`${label} (pid ${pid}) was already stopped`);
  }
}

/** Stops what the session file of this id records, then deletes the id's data and logs. */
export async function stopDevSession(id, log) {
  const { dataDir, logDir, sessionFile } = sessionPaths(repoRoot, id);

  const session = readSessionFile(sessionFile);
  let emulatorStopped = true;
  if (session) {
    if (session.android) emulatorStopped = await stopEmulator(session.android, { id, dataDir }, log);
    const { startedAt: sessionStartedAt } = session;
    killPid(session.backendPid, "backend", log, { spawnedAt: session.backendSpawnedAt, sessionStartedAt });
    killPid(session.vitePid, "dashboard", log, { spawnedAt: session.viteSpawnedAt, sessionStartedAt });
  } else {
    log("no dev-session.json found: nothing to stop (already clean, or dev-up.mjs was never run with this id).");
  }

  // The data dir holds the AVD and the record needed to try again.
  if (!emulatorStopped) throw new Error(`kept ${dataDir}: stop the emulator, then run this again`);

  // Windows releases a stopped process's file handles late.
  const removal = { recursive: true, force: true, maxRetries: 20, retryDelay: 500 };
  fs.rmSync(dataDir, removal);
  fs.rmSync(logDir, removal);
  log(`removed ${dataDir}`);
  log(`removed ${logDir}`);
  log("clean state.");
}
