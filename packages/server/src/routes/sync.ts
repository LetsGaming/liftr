import { SYNC_MAX_BATCH, syncItemSchema } from "@liftr/shared";
import { z } from "zod";
import type { AppDb } from "../db.js";
import { userRateLimit } from "../lib/rateLimit.js";
import { applySyncBatch } from "../services/syncService.js";
import type { ZodFastifyInstance } from "../types.js";

/**
 * The heart of offline support: see services/syncService.ts for the actual per-item decisions.
 * This route is just: validate the batch shape, call the service, return its results.
 */

const syncBody = z.object({ items: z.array(syncItemSchema).min(1).max(SYNC_MAX_BATCH) });

// 60/min per user: the offline outbox can flush a large backlog after reconnecting, so this
// stays generous; it's a resource-abuse backstop, not a normal-usage limit.
const syncRateLimit = userRateLimit(60, "1 minute");

export function registerSyncRoutes(app: ZodFastifyInstance, db: AppDb) {
  app.post("/api/sync", { config: syncRateLimit, schema: { body: syncBody } }, async (req) => {
    const results = await applySyncBatch(db, req.userId, req.body.items, req.log);
    return { results };
  });
}
