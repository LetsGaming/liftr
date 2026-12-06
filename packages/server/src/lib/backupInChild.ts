/**
 * Copies the database and checks the copy in a child process, so that the server keeps answering
 * while a large file is written. A thread would do too, but this reuses the start pattern of
 * parseRunFile.ts, which already works from source (tsx, Vitest) and from the built image.
 * `VACUUM INTO` reads through a second connection, and the server's writes go on in the meantime.
 */
import { fork } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

/** What Node and the TypeScript loader need. The server's secrets stay behind. */
function childEnv(): NodeJS.ProcessEnv {
  const names = ["SystemRoot", "TEMP", "TMP", "TMPDIR"];
  return Object.fromEntries(names.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
}

export function backupInChild(source: string, target: string): Promise<void> {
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
    child.on("error", reject);
    child.on("close", (code) => {
      if (result && "ok" in result) return resolve();
      if (result) return reject(new Error(result.error));
      reject(new Error(`the backup process exited with code ${code}: ${stderrTail}`));
    });
    child.send({ source, target }, () => {});
  });
}
