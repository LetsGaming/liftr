/** Asks the OS about one PID. */
import { execFileSync } from "node:child_process";
import { parsePsLine } from "./processIdentity.mjs";

const QUERY_TIMEOUT_MS = 30_000;

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Returns `{ commandLine, startedMs }`, or null when the OS does not tell. */
export function processInfo(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const options = { encoding: "utf8", timeout: QUERY_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] };
  try {
    if (process.platform !== "win32") {
      return parsePsLine(execFileSync("ps", ["-ww", "-p", String(pid), "-o", "etime=", "-o", "command="], options), Date.now());
    }
    const query =
      `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; ` +
      "if ($p) { @{ commandLine = $p.CommandLine; startedMs = ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress }";
    const output = execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", query], options).trim();
    return output ? JSON.parse(output) : null;
  } catch {
    return null;
  }
}
