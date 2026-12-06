/** Entry point of the process that copies and checks the database for backupInChild.ts. */
import { renameSync, rmSync } from "node:fs";
import { copyDatabase, verifyDatabaseCopy } from "./copyDatabase.js";

// The server owns the channel. If it goes away, so does this process.
process.on("disconnect", () => process.exit(1));

process.once("message", (job) => {
  const { source, target } = job as { source: string; target: string };
  let result: { ok: true } | { error: string };
  try {
    // The final name appears only for a copy that was checked.
    const partial = `${target}.partial`;
    try {
      copyDatabase(source, partial);
      verifyDatabaseCopy(partial);
      renameSync(partial, target);
    } finally {
      for (const suffix of ["", "-wal", "-shm"]) rmSync(partial + suffix, { force: true });
    }
    result = { ok: true };
  } catch (err) {
    result = { error: err instanceof Error ? err.message : String(err) };
  }
  process.send!(result, undefined, {}, () => process.disconnect!());
});
