/**
 * Dev only (main.ts, `?devQueue=1`): fills every section of SyncQueuePage.vue. The fixed ids make a
 * second run replace the same records.
 */
import { enqueueOutboxItem, saveActiveWorkout, type OutboxItem } from "./idb";
import { learnScope, parseScope } from "./ownerScope";

const OLD_ADDRESS = "http://192.168.0.10:8080";
const DEAD_MARKER = "pending:dev-seed";
const HOUR = 60 * 60 * 1000;

function logSet(clientId: string, scope: string, weightKg: number, extra: Partial<OutboxItem> = {}): OutboxItem {
  return {
    clientId,
    type: "log_set",
    payload: { workoutExerciseId: "dev-unknown", setIndex: 0, weightKg, reps: 5, kind: "normal", loggedAt: new Date().toISOString() },
    queuedAt: Date.now() - 100 * HOUR,
    scope,
    ...extra,
  } as OutboxItem;
}

export async function seedDevQueue(): Promise<void> {
  const scope = await learnScope();
  if (!scope) return;
  const now = Date.now();

  await enqueueOutboxItem(
    logSet("dev-stuck", scope, 82.5, { firstRejectedAt: now - 96 * HOUR, rejectedError: "unknown_workout_exercise" }),
  );
  await enqueueOutboxItem({
    clientId: "dev-rejected",
    type: "add_exercise",
    payload: { id: "dev-added", workoutId: "dev-unknown", exerciseId: "dev-unknown", orderIndex: 0 },
    queuedAt: now - HOUR,
    scope,
    firstRejectedAt: now - HOUR,
    rejectedError: "unknown_workout",
  });
  await enqueueOutboxItem(logSet("dev-old-address", `${OLD_ADDRESS}|${parseScope(scope).userId}`, 100));
  await enqueueOutboxItem(logSet("dev-unassigned", DEAD_MARKER, 60));
  const set = { index: 0, weightKg: 60, reps: 5, isWarmup: false, kind: "normal", logged: false, loggedAt: null, clientId: null };
  await saveActiveWorkout(
    {
      workoutId: "dev-stranded-workout",
      routineId: null,
      routineName: "Push",
      startedAt: now - 2 * HOUR,
      pausedAt: null,
      totalPausedMs: 0,
      currentExerciseIndex: 0,
      exercises: [
        {
          workoutExerciseId: "dev-stranded-exercise",
          exerciseId: "dev-unknown",
          name: "Bench Press",
          isBodyweight: false,
          supersetGroup: null,
          sets: [{ ...set, prevWeightKg: null, prevReps: null, rpe: null, notes: null }],
        },
      ],
      workoutNotes: null,
      scope: DEAD_MARKER,
    },
    DEAD_MARKER,
  );
}
