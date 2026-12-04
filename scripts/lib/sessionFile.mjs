/** Where a dev session keeps its state, and how its session file is read and written. */
import fs from "node:fs";
import path from "node:path";

export function sessionPaths(repoRoot, id) {
  const dataDir = path.join(repoRoot, "data", `agent-${id}`);
  return {
    dataDir,
    logDir: path.join(repoRoot, "logs", `agent-${id}`),
    sessionFile: path.join(dataDir, "dev-session.json"),
  };
}

/** Returns null when there is no session file. */
export function readSessionFile(file) {
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function writeSessionFile(file, session) {
  fs.writeFileSync(file, JSON.stringify(session, null, 2));
}

/** Adds `patch` to the session file, creating it if necessary. */
export function updateSessionFile(file, patch) {
  const session = { ...readSessionFile(file), ...patch };
  writeSessionFile(file, session);
  return session;
}
