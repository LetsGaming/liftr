<script setup lang="ts">
/**
 * Unsent offline changes (lib/syncQueue.ts). Nothing here deletes an entry, and records of another
 * scope move only after a confirm that names the target.
 */
import { formatDateTimeStyle, formatDecimal } from "../lib/format";
import { localDateString } from "@liftr/shared";
import { computed, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import Button from "../components/base/Button.vue";
import EmptyNote from "../components/base/EmptyNote.vue";
import { useLiveRunRecovery } from "../composables/useLiveRunRecovery";
import BasePage from "../components/patterns/BasePage.vue";
import { getUserId } from "../lib/api";
import type { OutboxItem } from "../lib/idb";
import { currentScope, fetchOwner, learnScope, parseScope } from "../lib/ownerScope";
import { shareOrDownloadBlob } from "../lib/shareCard";
import { claimGroup, loadSyncQueue, type RecordGroup, type SyncQueue } from "../lib/syncQueue";
import { isStuck, useSyncStore } from "../stores/syncStore";

const { t } = useI18n();
const sync = useSyncStore();
const recovery = useLiveRunRecovery();

const queue = ref<SyncQueue | null>(null);
const busy = ref(false);
const error = ref("");
/** The group whose confirm is open. `target` and `account` are what the confirm text names. */
const confirming = ref<{ scope: string; target: string; account: string } | null>(null);

const sections = computed(() =>
  (["moved", "unassigned"] as const)
    .map((kind) => ({ kind, groups: queue.value?.[kind] ?? [] }))
    .filter((section) => section.groups.length > 0),
);

async function load() {
  try {
    queue.value = await loadSyncQueue();
  } catch {
    error.value = t("syncQueuePage.loadFailed");
  }
}

onMounted(load);
watch(
  () => sync.flushing,
  (flushing) => {
    if (!flushing) void load();
  },
);

async function run(action: () => Promise<void>, failure: string) {
  busy.value = true;
  error.value = "";
  try {
    await action();
  } catch {
    error.value = t(failure);
  } finally {
    await load();
    busy.value = false;
  }
}

const retry = () => run(() => sync.retry(), "syncQueuePage.actionFailed");

const exportItems = () =>
  run(async () => {
    const items = (queue.value?.own ?? []).map((item) => ({ ...item, scope: undefined }));
    const blob = new Blob([JSON.stringify(items, null, 2)], { type: "application/json" });
    await shareOrDownloadBlob(blob, `liftr-unsent-${localDateString()}.json`, t("syncQueuePage.shareTitle"));
  }, "syncQueuePage.exportFailed");

const startMove = (group: RecordGroup) => {
  error.value = "";
  confirming.value = { scope: group.scope, target: currentScope(), account: "" };
};

/** The account name comes from the server, so that the confirm cannot name a cached other user. */
const startClaim = (group: RecordGroup) =>
  run(async () => {
    const target = currentScope() || (await learnScope());
    const me = await fetchOwner();
    if (!target || me.id !== getUserId() || currentScope() !== target) throw new Error("account changed");
    confirming.value = { scope: group.scope, target, account: `${me.name} (${me.username})` };
  }, "syncQueuePage.unassigned.accountUnknown");

const confirm = (group: RecordGroup) => {
  const target = confirming.value?.target ?? "";
  confirming.value = null;
  return run(async () => {
    if (!(await claimGroup(group, target))) throw new Error("session changed");
    await recovery.refresh();
    await sync.refreshPendingCount();
    await sync.flushAfterCurrent();
  }, "syncQueuePage.actionFailed");
};

const formatTime = (ms: number) => formatDateTimeStyle(ms, "medium", "short");

function itemTitle(item: OutboxItem): string {
  const title = t(`syncQueuePage.types.${item.type}`);
  if (item.type !== "log_set") return title;
  const { weightKg, reps } = item.payload;
  return weightKg == null ? `${title}: ${t("syncQueuePage.reps", { n: reps })}` : `${title}: ${formatDecimal(weightKg)} kg × ${reps}`;
}

function statusLine(item: OutboxItem): string {
  if (item.firstRejectedAt === undefined) return t("syncQueuePage.status.pending");
  return t(isStuck(item) ? "syncQueuePage.status.stuck" : "syncQueuePage.status.rejected");
}

const ERROR_KEYS: Record<string, string> = {
  unknown_exercise: "syncQueuePage.errors.unknownExercise",
  unknown_routine: "syncQueuePage.errors.unknownRoutine",
  unknown_workout: "syncQueuePage.errors.unknownWorkout",
  unknown_workout_exercise: "syncQueuePage.errors.unknownWorkoutExercise",
  implausible_logged_at: "syncQueuePage.errors.implausibleLoggedAt",
  implausible_set: "syncQueuePage.errors.implausibleSet",
  internal_error: "syncQueuePage.errors.internal",
  invalid_item: "syncQueuePage.errors.invalidItem",
};

function errorLine({ rejectedError }: OutboxItem): string {
  if (!rejectedError) return t("syncQueuePage.errors.none");
  const key = ERROR_KEYS[rejectedError];
  return key ? t(key) : t("syncQueuePage.errors.other", { code: rejectedError });
}

const oldAddress = (group: RecordGroup) => parseScope(group.scope).origin;

/** A workout or run that cannot move, because the account has its own, leaves nothing to do. */
const canTake = (group: RecordGroup) =>
  group.items.length > 0 || (group.hasWorkout && !queue.value?.hasOwnWorkout) || (group.hasRun && !queue.value?.hasOwnRun);
</script>

<template>
  <BasePage :title="t('syncQueuePage.title')" back-button>
    <div class="queue-content">
      <p v-if="error" class="error" role="alert">{{ error }}</p>

      <section v-if="queue" class="card surface-hybrid">
        <h2 class="eyebrow">{{ t("syncQueuePage.own.heading") }}</h2>
        <EmptyNote v-if="queue.own.length === 0" align="start">{{ t("syncQueuePage.own.empty") }}</EmptyNote>
        <template v-else>
          <p class="hint">{{ t("syncQueuePage.own.hint") }}</p>
          <ul class="entry-list">
            <li v-for="item in queue.own" :key="item.clientId" class="entry" :data-item="item.clientId">
              <span class="entry-title">{{ itemTitle(item) }}</span>
              <span class="entry-meta">{{ formatTime(item.queuedAt) }}</span>
              <span class="entry-meta">{{ statusLine(item) }}</span>
              <span v-if="item.firstRejectedAt !== undefined" class="entry-error">{{ errorLine(item) }}</span>
            </li>
          </ul>
          <div class="actions">
            <Button :disabled="busy || sync.flushing" data-retry @click="retry">{{ t("syncQueuePage.own.retry") }}</Button>
            <Button variant="secondary" :disabled="busy" data-export @click="exportItems">{{ t("syncQueuePage.own.export") }}</Button>
          </div>
        </template>
      </section>

      <template v-for="section in sections" :key="section.kind">
        <h2 class="section-heading">{{ t(`syncQueuePage.${section.kind}.heading`) }}</h2>
        <p class="hint">{{ t(`syncQueuePage.${section.kind}.hint`) }}</p>
        <section v-for="group in section.groups" :key="group.scope" class="card surface-hybrid" :data-scope="group.scope">
          <p v-if="section.kind === 'moved'" class="address">{{ oldAddress(group) }}</p>
          <p class="entry-title">{{ t("syncQueuePage.group.count", group.items.length) }}</p>
          <ul class="entry-list">
            <li v-for="item in group.items" :key="item.clientId" class="entry">
              <span>{{ itemTitle(item) }}</span>
              <span class="entry-meta">{{ formatTime(item.queuedAt) }}</span>
            </li>
          </ul>
          <p v-if="group.hasWorkout" class="hint">{{ t("syncQueuePage.group.workout") }}</p>
          <p v-if="group.hasRun" class="hint">{{ t("syncQueuePage.group.run") }}</p>

          <div v-if="confirming?.scope === group.scope" class="confirm">
            <div class="warning" role="alert" data-warning>
              <p v-if="section.kind === 'moved'">
                {{ t("syncQueuePage.moved.warning", { from: oldAddress(group), to: parseScope(confirming.target).origin }) }}
              </p>
              <p v-else>{{ t("syncQueuePage.unassigned.warning", { account: confirming.account }) }}</p>
              <p v-if="group.hasWorkout && queue?.hasOwnWorkout">{{ t("syncQueuePage.group.ownWorkout") }}</p>
              <p v-if="group.hasRun && queue?.hasOwnRun">{{ t("syncQueuePage.group.ownRun") }}</p>
            </div>
            <div class="actions">
              <Button :disabled="busy" data-confirm @click="confirm(group)">{{ t(`syncQueuePage.${section.kind}.confirm`) }}</Button>
              <Button variant="secondary" data-cancel @click="confirming = null">{{ t("common.cancel") }}</Button>
            </div>
          </div>
          <template v-else>
            <p v-if="group.hasWorkout && queue?.hasOwnWorkout" class="hint">{{ t("syncQueuePage.group.ownWorkout") }}</p>
            <p v-if="group.hasRun && queue?.hasOwnRun" class="hint">{{ t("syncQueuePage.group.ownRun") }}</p>
            <Button
              v-if="canTake(group)"
              variant="secondary"
              block
              :disabled="busy"
              data-start
              @click="section.kind === 'moved' ? startMove(group) : startClaim(group)"
            >
              {{ t(`syncQueuePage.${section.kind}.start`) }}
            </Button>
          </template>
        </section>
      </template>
    </div>
  </BasePage>
</template>

<style scoped>
.queue-content {
  max-width: var(--content-w-narrow);
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: var(--sp3);
}
.card {
  border-radius: var(--r-lg);
  padding: var(--sp4);
}
.card .eyebrow {
  display: block;
  margin: 0 0 var(--sp2);
}
.section-heading {
  font-size: 13px;
  font-weight: 800;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--faint);
  margin: var(--sp3) 0 0;
}
.hint {
  font-size: 12px;
  color: var(--faint);
  margin: 0 0 var(--sp2);
}
.address {
  font-weight: 700;
  overflow-wrap: anywhere;
  margin: 0 0 var(--sp1);
}
.entry-list {
  list-style: none;
  padding: 0;
  margin: var(--sp2) 0 var(--sp3);
  display: flex;
  flex-direction: column;
  gap: var(--sp2);
}
.entry {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: var(--sp2) var(--sp3);
  border-radius: var(--r-md);
  background: var(--surface-3);
  border: 1px solid var(--line-2);
  font-size: 13px;
  overflow-wrap: anywhere;
}
.entry-title {
  font-size: 13px;
  font-weight: 700;
}
.entry-meta {
  font-size: 12px;
  color: var(--faint);
}
.entry-error,
.error {
  font-size: 12px;
  color: var(--danger);
}
.warning {
  font-size: 13px;
  color: var(--danger);
  overflow-wrap: anywhere;
  margin-bottom: var(--sp2);
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--sp2);
}
.actions > * {
  flex: 1;
}
</style>
