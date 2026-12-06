import { Readable } from "node:stream";
import type { AppDb } from "../db.js";
import { exportZipStream } from "../services/exportService.js";
import type { ZodFastifyInstance } from "../types.js";

/**
 * Data export. See services/exportService.ts for what is included and why. No response schema
 * here: this returns a binary zip, not JSON. The zip is streamed, so a long history never sits in
 * memory; the response has no Content-Length. The URL keeps its old name for older clients.
 */
export function registerExportRoutes(app: ZodFastifyInstance, db: AppDb) {
  app.get("/api/export.zip", async (req, reply) => {
    const date = new Date().toISOString().slice(0, 10);
    return reply
      .header("Content-Type", "application/zip")
      .header("Content-Disposition", `attachment; filename="liftr-export-${date}.zip"`)
      .send(Readable.from(exportZipStream(db, req.userId)));
  });
}
