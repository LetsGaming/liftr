import { Readable } from "node:stream";
import type { AppDb } from "../db.js";
import { userRateLimit } from "../lib/rateLimit.js";
import { exportExceedsZipLimits, exportZipStream } from "../services/exportService.js";
import type { ZodFastifyInstance } from "../types.js";

/** An export reads a whole history and compresses it: three a minute per user is far more than a
 *  person needs and keeps a loop of requests from keeping the server busy. */
const exportRateLimit = userRateLimit(3, "1 minute");

/** Users with an export in progress on this process. One at a time per user: a second tap, or a
 *  second device, gets a clear 409 instead of doubling the work. */
const exportsRunning = new Set<string>();

async function* releaseWhenDone(userId: string, stream: AsyncGenerator<Buffer>): AsyncGenerator<Buffer> {
  try {
    yield* stream;
  } finally {
    exportsRunning.delete(userId);
  }
}

/**
 * Data export. See services/exportService.ts for what is included and why. No response schema
 * here: this returns a binary zip, not JSON. The zip is streamed, so a long history never sits in
 * memory; the response has no Content-Length. The URL keeps its old name for older clients.
 */
export function registerExportRoutes(app: ZodFastifyInstance, db: AppDb) {
  app.get("/api/export.zip", { config: exportRateLimit }, async (req, reply) => {
    if (exportsRunning.has(req.userId)) return reply.code(409).send({ error: "export_in_progress" });
    if (exportExceedsZipLimits(db, req.userId)) return reply.code(413).send({ error: "export_too_large" });

    exportsRunning.add(req.userId);
    const userId = req.userId;
    // The generator's own cleanup does not run when the response closes before the first read.
    reply.raw.on("close", () => exportsRunning.delete(userId));
    const date = new Date().toISOString().slice(0, 10);
    return reply
      .header("Content-Type", "application/zip")
      .header("Content-Disposition", `attachment; filename="liftr-export-${date}.zip"`)
      .send(Readable.from(releaseWhenDone(userId, exportZipStream(db, userId))));
  });
}
