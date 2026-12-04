import { SYNC_MAX_BATCH, syncItemSchema } from "@liftr/shared";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";
import type { AppDb } from "../db.js";
import { userRateLimit } from "../lib/rateLimit.js";
import { applySyncBatch, type SyncItem, type SyncResult } from "../services/syncService.js";
import type { ZodFastifyInstance } from "../types.js";

/**
 * The heart of offline support: see services/syncService.ts for the actual per-item decisions.
 * This route is just: validate the envelope and then each item, call the service, return one
 * result per item.
 */

// The envelope checks only what a per-item result needs. A schema for the whole item here would
// reject the batch for one bad item, and the client would send the same batch again forever.
const syncBody = z.object({ items: z.array(z.looseObject({ clientId: z.string().min(1) })).min(1).max(SYNC_MAX_BATCH) });

// 60/min per user: the offline outbox can flush a large backlog after reconnecting, so this
// stays generous; it's a resource-abuse backstop, not a normal-usage limit.
const syncRateLimit = userRateLimit(60, "1 minute");

async function applyItems(
  db: AppDb,
  userId: string,
  items: z.infer<typeof syncBody>["items"],
  log: FastifyBaseLogger,
): Promise<SyncResult[]> {
  const parsed = items.map((item) => ({ clientId: item.clientId, ...syncItemSchema.safeParse(item) }));
  const valid: SyncItem[] = [];
  for (const p of parsed) {
    if (p.success) valid.push(p.data);
    else {
      // Paths and codes only: payload values can hold the user's own notes.
      const issues = p.error.issues.map((i) => `${i.path.join(".")}: ${i.code}`);
      log.warn({ clientId: p.clientId, issues }, "invalid sync item");
    }
  }

  // applySyncBatch returns one result per valid item, in order.
  const applied = await applySyncBatch(db, userId, valid, log);
  let next = 0;
  return parsed.map((p) => (p.success ? applied[next++]! : { clientId: p.clientId, status: "error", error: "invalid_item" }));
}

export function registerSyncRoutes(app: ZodFastifyInstance, db: AppDb) {
  app.post("/api/sync", { config: syncRateLimit, schema: { body: syncBody } }, async (req) => {
    const results = await applyItems(db, req.userId, req.body.items, req.log);
    return { results };
  });
}
