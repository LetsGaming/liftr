import type { SyncItem } from "@liftr/shared";
import { api } from "../lib/api";

export type { SyncItem };

export interface SyncResult {
  clientId: string;
  status: "created" | "already_synced" | "error";
  serverId?: string;
  error?: string;
  ranks?: {
    exerciseId: string;
    rankedUp: boolean;
    newPr: { kind: string; value: number } | null;
    tier: string;
    division: number;
    lp: number;
    prevLp: number;
    plausibilityReason: "pace" | "improbable_jump" | "exceeds_ceiling" | null;
  }[];
  /** Set only on finish_workout results: the two session-level XP bonuses frozen onto this
   *  workout's row, plus which muscles actually earned the variety bonus so the client's Finish
   *  Sequence can name them instead of showing a bare count. Mirrors server's SyncResult
   *  (packages/server/src/services/syncService.ts). */
  consistencyBonusXp?: number;
  varietyBonusXp?: number;
  /** Whole XP of the finished workout's sets, as the server's history and summary count them. */
  setXp?: number;
  newMuscleSlugs?: string[];
}

/** POSTs one batch to /api/sync: chunking happens in syncStore.ts's `flush()`, which is the
 *  only caller; this stays a thin one-call wrapper around the endpoint. */
export async function postSyncBatch(items: SyncItem[]): Promise<SyncResult[]> {
  const { results } = await api.post<{ results: SyncResult[] }>("/api/sync", { items });
  return results;
}
