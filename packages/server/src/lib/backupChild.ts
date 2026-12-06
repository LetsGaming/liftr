/** Entry point of the process that copies and checks the database for backupInChild.ts. */
import { copyDatabase, verifyDatabaseCopy } from "./copyDatabase.js";

// The server owns the channel. If it goes away, so does this process.
process.on("disconnect", () => process.exit(1));

process.once("message", (job) => {
  const { source, target } = job as { source: string; target: string };
  let result: { ok: true } | { error: string };
  try {
    copyDatabase(source, target);
    verifyDatabaseCopy(target);
    result = { ok: true };
  } catch (err) {
    result = { error: err instanceof Error ? err.message : String(err) };
  }
  process.send!(result, undefined, {}, () => process.disconnect!());
});
