import { z } from "zod";
import type { LiftrDb } from "@liftr/db";
import { requireOwner } from "../lib/requireOwner.js";
import { findRecentErrorLogs } from "../repositories/errorLogRepository.js";
import { getInstallHealth } from "../services/installHealthService.js";
import type { ZodFastifyInstance } from "../types.js";

const errorLogResponse = z.object({
  id: z.string(),
  occurredAt: z.date(),
  method: z.string(),
  url: z.string(),
  statusCode: z.number(),
  message: z.string(),
  stack: z.string().nullable(),
});

/** Owner-only, mirroring routes/members.ts's `requireOwner` gating (same reasoning as the
 *  in-app self-hosted Sentry-alternative doc comment in lib/errorReporting.ts): the last N
 *  unexpected-error occurrences, visible from inside the app, no server/log access needed. */
export function registerDiagnosticsRoutes(app: ZodFastifyInstance, db: LiftrDb, imagesDir: string) {
  app.get(
    "/api/diagnostics/errors",
    { onRequest: requireOwner, schema: { response: { 200: z.array(errorLogResponse) } } },
    async () => findRecentErrorLogs(db),
  );

  app.get(
    "/api/diagnostics/health",
    {
      onRequest: requireOwner,
      schema: {
        response: {
          200: z.object({
            pendingSeedSteps: z.array(z.enum(["catalog", "standards", "runStandards", "images", "muscles"])),
            catalog: z.enum(["current", "outdated", "unknown"]),
            recalculation: z.enum(["done", "pending"]),
          }),
        },
      },
    },
    async () => getInstallHealth(db, imagesDir),
  );
}
