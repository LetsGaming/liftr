/**
 * Copies the database and checks the copy in a child process, so that the server keeps answering
 * while a large file is written. A thread would do too, but this reuses the start pattern of
 * parseRunFile.ts, which already works from source (tsx, Vitest) and from the built image.
 * `VACUUM INTO` reads through a second connection, and the server's writes go on in the meantime.
 */
import { fork } from "node:child_process";
import { rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

/** What Node and the TypeScript loader need. The server's secrets stay behind. */
function childEnv(): NodeJS.ProcessEnv {
  const names = ["SystemRoot", "TEMP", "TMP", "TMPDIR"];
  return Object.fromEntries(names.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
}

const BASE_TIMEOUT_MS = 10 * 60 * 1000;
/** The allowance for the copy and the check of each 100 MB. */
const TIMEOUT_PER_100_MB_MS = 60 * 1000;

/** A hung child is killed after this long, and the run reports a failed backup. */
export function backupTimeoutMs(sourcePath: string): number {
  try {
    return BASE_TIMEOUT_MS + Math.ceil(statSync(sourcePath).size / (100 * 1024 * 1024)) * TIMEOUT_PER_100_MB_MS;
  } catch {
    return BASE_TIMEOUT_MS;
  }
}

export function backupInChild(source: string, target: string, options: { timeoutMs?: number } = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const fromSource = import.meta.url.endsWith(".ts");
    const loader = fromSource
      ? ["--conditions=development", "--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href]
      : [];
    const entry = new URL(fromSource ? "./backupChild.ts" : "./backupChild.js", import.meta.url);
    const child = fork(fileURLToPath(entry), [], {
      execArgv: loader,
      env: childEnv(),
      serialization: "advanced",
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    let result: { ok: true } | { error: string } | undefined;
    let timedOut = false;
    const deadline = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs ?? backupTimeoutMs(source));
    let stderrTail = "";
    child.stderr!.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-2000);
    });
    // The TypeScript loader sends its own messages over the same channel.
    child.on("message", (message) => {
      if (typeof message === "object" && message !== null && ("ok" in message || "error" in message)) {
        result = message as typeof result;
      }
    });
    child.on("error", (err) => {
      clearTimeout(deadline);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(deadline);
      if (timedOut) {
        for (const suffix of ["", "-wal", "-shm"]) rmSync(`${target}.partial${suffix}`, { force: true });
        return reject(new Error("the backup timed out and was stopped"));
      }
      if (result && "ok" in result) return resolve();
      if (result) return reject(new Error(result.error));
      reject(new Error(`the backup process exited with code ${code}: ${stderrTail}`));
    });
    child.send({ source, target }, () => {});
  });
}
