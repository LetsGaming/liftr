/**
 * The offline write queue. Every mutation from activeWorkoutStore is written to
 * IndexedDB first (optimistic, instant), then enqueued here. `flush()` POSTs the whole queue
 * to /api/sync and removes only the items the server confirms; anything that errors stays
 * queued for the next flush. This is what makes the logging loop survive a dead connection:
 * flush is best-effort and never blocks the UI.
 *
 * An item is sent only in the session of the scope that queued it (lib/ownerScope.ts). Items of
 * other scopes stay queued and are not counted.
 */
import { App as CapacitorApp } from "@capacitor/app";
import { Network } from "@capacitor/network";
import type { SyncItem } from "@liftr/shared";
import { defineStore } from "pinia";
import { refreshCardioDerivedStores } from "../composables/useCardioDerivedStores";
import { useToast } from "../composables/useToast";
import { importNewHealthConnectWorkouts } from "../health/healthConnect";
import { t } from "../i18n";
import {
  enqueueOutboxItem,
  enqueueWithActiveWorkout,
  listOutboxItems,
  removeOutboxItem,
  withoutRejection,
  type OutboxItem,
} from "../lib/idb";
import { isPendingScope } from "../lib/id";
import { currentScope, learnScope, recordScope } from "../lib/ownerScope";
import { isNative } from "../lib/platform";
import { router } from "../router";
import { postSyncBatch, type SyncResult } from "../services/syncService";

export type { SyncResult };

/** One verdict from a finish_workout flush: WorkoutPage.vue reads these straight off
 *  enqueueAndAwaitFlush()'s return value to build the finish sequence's rank-up beat. No queue/
 *  pub-sub needed now that recompute happens once at finish rather than streaming in per set. */
export type RankVerdict = NonNullable<SyncResult["ranks"]>[number];

/** Server's `syncBody` schema (`routes/sync.ts`) caps a single request at `SYNC_MAX_BATCH`
 *  items: chunk comfortably under that so a batch built from a stale/slow-changing `items` snapshot (another
 *  item could enqueue mid-flush) never risks tipping over the server's own limit. An outbox this
 *  large only happens after an extended offline stretch ("gym basement, no signal"), but when
 *  it does, sending the whole thing in one request meant every flush attempt 400'd forever:
 *  chunking is what keeps the queue draining instead of wedging permanently. */
export const SYNC_CHUNK_SIZE = 150;

/** An item that the server still rejects this long after its first rejection stops being sent.
 *  The age in the queue does not count: an item that was never rejected is always sent, however
 *  old it is. Deliberately generous: it has to comfortably outlive the self-resolving
 *  `unknown_workout`/`unknown_workout_exercise` case from 04895e8, where the item is *expected*
 *  to error until its sibling start_workout/add_exercise lands, which normally happens within the
 *  same or next
 *  flush (seconds to minutes), not days. A genuinely permanent error (`implausible_set`, a
 *  workout that will never exist) is rare, but when it happens this is what stops it from
 *  retrying: and cluttering every future flush: forever. The item is never deleted (no data
 *  loss); it just stops being attempted until the user retries it on SyncQueuePage.vue. */
const STUCK_AFTER_MS = 72 * 60 * 60 * 1000; // 72h

export const isStuck = (item: OutboxItem, now = Date.now()): boolean =>
  item.firstRejectedAt !== undefined && now - item.firstRejectedAt > STUCK_AFTER_MS;

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

/** Results that an enqueueAndAwaitFlush() caller waits for. Whichever flush sends the item
 *  records its result here: that can be one that was already running. */
const awaitedResults = new Map<string, SyncResult | null>();

/** A session whose user is unknown also owns the unsent records of older versions. */
export async function listOwnItems(scope: string): Promise<OutboxItem[]> {
  const pending = isPendingScope(scope);
  return (await listOutboxItems()).filter((item) => (item.scope ?? "") === scope || (pending && !item.scope));
}

function queueItem(item: SyncItem, activeWorkout: unknown, scope: string): Promise<void> {
  const queued: OutboxItem = { ...item, queuedAt: Date.now(), ...(scope ? { scope } : {}) };
  return activeWorkout === undefined ? enqueueOutboxItem(queued) : enqueueWithActiveWorkout(queued, activeWorkout);
}

export const useSyncStore = defineStore("sync", {
  state: () => ({
    pendingCount: 0,
    /** Items that the server first rejected more than STUCK_AFTER_MS ago and are no longer being
     *  retried automatically. */
    stuckCount: 0,
    flushing: false,
    lastError: null as string | null,
  }),
  actions: {
    /** `activeWorkout`, when given, is stored in the same transaction as the item. Rejects only if
     *  that write failed, so a caller can safely undo its change. */
    async enqueue(item: SyncItem, activeWorkout?: unknown, scope: string = recordScope()) {
      await queueItem(item, activeWorkout, scope);
      await this.refreshPendingCount().catch(() => {});
      // fire-and-forget: don't make the caller (a set-log tap) wait on the network
      void this.flush();
    },

    /**
     * Same as enqueue(), but awaits the flush and hands back this specific item's own result:
     * used for finish_workout, whose response now carries the workout's rank verdicts (moved
     * from per-set to per-workout). The finish screen needs those verdicts *before* it decides
     * what to show, unlike every other mutation which is fire-and-forget. Returns null if
     * offline (flush() no-ops until connectivity returns) or if no round returned a result for
     * this item: the caller falls back to showing no rank-ups for that session rather than
     * blocking; a later background flush still lands the workout itself either way.
     */
    async enqueueAndAwaitFlush(item: SyncItem, activeWorkout?: unknown, scope: string = recordScope()): Promise<SyncResult | null> {
      awaitedResults.set(item.clientId, null);
      try {
        await queueItem(item, activeWorkout, scope);
        await this.refreshPendingCount().catch(() => {});
        if (!navigator.onLine) return null;
        // An already-running flush (e.g. one triggered by a "focus" event) can send this item
        // itself. Wait for it, and run another round only if the item still has no success.
        while (this.flushing) await new Promise((r) => setTimeout(r, 50));
        const early = awaitedResults.get(item.clientId);
        if (!early || early.status === "error") await this.flush();
        return awaitedResults.get(item.clientId) ?? null;
      } finally {
        awaitedResults.delete(item.clientId);
      }
    },

    async refreshPendingCount() {
      this.pendingCount = (await listOwnItems(recordScope())).length;
    },

    /** Waits for a running flush, which does not send everything that changed meanwhile, then
     *  flushes. */
    async flushAfterCurrent() {
      while (this.flushing) await new Promise((r) => setTimeout(r, 50));
      await this.flush();
    },

    /** Sends every unsent entry of this session again, also those that no longer retry. */
    async retry() {
      // A running flush would stamp the entry again from its older copy.
      while (this.flushing) await new Promise((r) => setTimeout(r, 50));
      for (const item of await listOwnItems(recordScope())) {
        if (item.firstRejectedAt !== undefined) await enqueueOutboxItem(withoutRejection(item));
      }
      await this.flushAfterCurrent();
    },

    async flush(): Promise<SyncResult[] | undefined> {
      if (this.flushing || !navigator.onLine) return undefined;
      this.flushing = true;
      this.lastError = null;
      try {
        const scope = currentScope() || (await learnScope());
        if (!scope) return undefined;
        const allResults: SyncResult[] = [];
        const attempted = new Set<string>();
        // Reads the queue again after each round, so an item queued during this flush is sent now.
        // `attempted` limits a rejected item to one try per flush.
        for (;;) {
          const items = await listOwnItems(scope);
          this.pendingCount = items.length;
          const now = Date.now();
          const retryable = items.filter((item) => !isStuck(item, now));
          this.stuckCount = items.length - retryable.length;
          if (this.stuckCount > 0) {
            this.lastError ??= t("syncStore.stuckWarning", { n: this.stuckCount });
          }
          const sendable = retryable.filter((item) => !attempted.has(item.clientId));
          if (sendable.length === 0) return allResults;

          for (const batch of chunk(sendable, SYNC_CHUNK_SIZE)) {
            // The request takes the token of now: stop if the session changed since the filter.
            if (currentScope() !== scope) return allResults;
            for (const item of batch) attempted.add(item.clientId);
            const results = await postSyncBatch(batch.map(({ clientId, type, payload }) => ({ clientId, type, payload }) as SyncItem));

            for (const r of results) {
              if (awaitedResults.has(r.clientId)) awaitedResults.set(r.clientId, r);
              if (r.status === "created" || r.status === "already_synced") {
                await removeOutboxItem(r.clientId);
              } else if (r.status === "error") {
                // Left queued: retried on the next flush (e.g. a transient 500, or an
                // unknown_workout/unknown_workout_exercise waiting on a sibling item to land, per
                // 04895e8) unless/until it crosses STUCK_AFTER_MS above. Surfaced here (rather
                // than staying silent) so SyncIndicator.vue's "error" state can actually trigger:
                // previously only a thrown/network-level failure set lastError.
                const error = r.error ?? "unknown_error";
                this.lastError = error;
                const rejected = batch.find((item) => item.clientId === r.clientId);
                if (rejected && (rejected.firstRejectedAt === undefined || rejected.rejectedError !== error)) {
                  await enqueueOutboxItem({ ...rejected, firstRejectedAt: rejected.firstRejectedAt ?? Date.now(), rejectedError: error });
                }
              }
            }
            // A delete_set that went through settles its set. A log_set of that set that is still
            // queued was refused or never sent, so the server never held it: sent later, it would
            // bring the set back. The set's clientId is the log_set's own key.
            const applied = new Set(results.filter((r) => r.status !== "error").map((r) => r.clientId));
            for (const item of batch) {
              if (item.type === "delete_set" && applied.has(item.clientId)) await removeOutboxItem(item.payload.setClientId);
            }
            allResults.push(...results);
            this.pendingCount = (await listOwnItems(scope)).length;
          }
        }
      } catch (err) {
        // network failure mid-flush: everything stays queued, retried next time we're online:
        // including any later batch this chunk loop hadn't reached yet.
        this.lastError = (err as Error).message;
        return undefined;
      } finally {
        this.flushing = false;
      }
    },

    startAutoFlush() {
      // Web listeners: fine as a browser fallback, but a WebView's window doesn't reliably
      // get "focus" on app-foreground the way a browser tab does: that's what the Capacitor
      // listeners below are for on native.
      window.addEventListener("online", () => void this.flush());
      window.addEventListener("focus", () => void this.flush());

      if (isNative()) {
        void CapacitorApp.addListener("resume", () => {
          void this.flush();
          // Auto-sync stops being silent: a toast only when something actually happened
          // (imports/failures): a run of pure skips stays quiet (Health Connect withholding a
          // route on every resume isn't news worth interrupting the user for), but every check,
          // toast or not, is always recorded in the sync log (see healthConnect.ts) so it's never
          // truly invisible, just not interrupting.
          void importNewHealthConnectWorkouts("resume").then((result) => {
            // Only an actual import changes XP/streak/rank: a run that only skipped/failed has
            // nothing new for these stores to reflect.
            if (result.imported > 0) refreshCardioDerivedStores();
            if (result.imported === 0 && result.failed === 0) return;
            const parts = [t("healthConnect.status.partSynced", result.imported)];
            if (result.failed > 0) parts.push(t("healthConnect.status.partFailed", result.failed));
            useToast().toast(t("healthConnect.status.resumeSyncToast", { parts: parts.join(", ") }), () => router.push("/diagnostics"));
          });
        });
        void Network.addListener("networkStatusChange", (status) => {
          if (status.connected) void this.flush();
        });
      }

      void this.flush();
      void this.refreshPendingCount();
    },
  },
});
