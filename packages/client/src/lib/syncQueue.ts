/**
 * The unsent offline records that SyncQueuePage.vue shows, and the two ways to take over records
 * that no flush would ever send: those of the same user id under another server address, and those
 * of a `pending:` marker whose token is gone. Records of another user id are never listed.
 */
import { listOwnItems } from "../stores/syncStore";
import { getPendingScope, getUserId } from "./api";
import { isPendingScope } from "./id";
import { claimRecords, listOutboxItems, listWorkoutScopes, type OutboxItem } from "./idb";
import { currentScope, parseScope, recordScope } from "./ownerScope";

/** The records of one scope that is not the current one. */
export interface RecordGroup {
  scope: string;
  items: OutboxItem[];
  hasWorkout: boolean;
}

export interface SyncQueue {
  own: OutboxItem[];
  moved: RecordGroup[];
  unassigned: RecordGroup[];
  hasOwnWorkout: boolean;
}

export async function loadSyncQueue(): Promise<SyncQueue> {
  const scope = recordScope();
  const current = currentScope();
  const [own, items, workoutScopes] = await Promise.all([
    scope ? listOwnItems(scope) : [],
    listOutboxItems(),
    listWorkoutScopes(),
  ]);

  const scopes = [...new Set([...items.map((item) => item.scope ?? ""), ...workoutScopes])];
  const groups = (belongs: (scope: string) => boolean): RecordGroup[] =>
    scopes.filter(belongs).map((groupScope) => ({
      scope: groupScope,
      items: items.filter((item) => item.scope === groupScope),
      hasWorkout: workoutScopes.includes(groupScope),
    }));

  return {
    own,
    moved: groups((other) => current !== "" && other !== current && !isPendingScope(other) && parseScope(other).userId === getUserId()),
    unassigned: groups((other) => isPendingScope(other) && other !== getPendingScope()),
    hasOwnWorkout: workoutScopes.includes(current),
  };
}

/** Entries that need the user: rejected ones, and those under an old server address. */
export async function countNeedingAttention(): Promise<number> {
  const { own, moved } = await loadSyncQueue();
  const rejected = own.filter((item) => item.firstRejectedAt !== undefined).length;
  return moved.reduce((sum, group) => sum + group.items.length + Number(group.hasWorkout), rejected);
}

/** Moves the group into `target`, the scope that the user confirmed. False, and nothing moves, if
 *  that is not the current scope any more. */
export async function claimGroup(group: RecordGroup, target: string): Promise<boolean> {
  if (!target || currentScope() !== target) return false;
  await claimRecords(
    group.scope,
    group.items.map((item) => item.clientId),
    target,
  );
  return true;
}
