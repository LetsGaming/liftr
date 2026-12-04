/** Decides, from what the OS reports about a PID, whether it is still the process a session
 *  started. PIDs are reused, so a recorded PID alone proves nothing. */

/** A spawned process starts within this time of the moment the session recorded it. */
const SPAWN_TOLERANCE_MS = 10_000;
/** Session files without spawn times record only when the whole start finished. */
const SESSION_TOLERANCE_MS = 5_000;
const LONGEST_SESSION_START_MS = 60 * 60_000;

/** True when the command line is an emulator for this AVD on this console port. */
export function isSessionEmulatorCommand(commandLine, { avdName, consolePort }) {
  if (!commandLine || !/emulator|qemu-system/i.test(commandLine)) return false;
  const argument = (flag, value) => new RegExp(`(^|\\s)${flag}\\s+"?${value}"?(\\s|$)`).test(commandLine);
  return argument("-avd", avdName) && argument("-port", consolePort);
}

export function startedAsRecorded(startedMs, { spawnedAt, sessionStartedAt }) {
  if (spawnedAt) return Math.abs(startedMs - Date.parse(spawnedAt)) <= SPAWN_TOLERANCE_MS;
  const finished = Date.parse(sessionStartedAt);
  return startedMs <= finished + SESSION_TOLERANCE_MS && startedMs >= finished - LONGEST_SESSION_START_MS;
}

/** Parses `ps -o etime= -o command=`, where etime is `[[days-]hours:]minutes:seconds`. */
export function parsePsLine(output, now) {
  const match = /^\s*(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)\s+(.*)$/m.exec(output);
  if (!match) return null;
  const [, days = 0, hours = 0, minutes, seconds, commandLine] = match;
  const elapsed = ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds);
  return { startedMs: now - elapsed * 1000, commandLine };
}
