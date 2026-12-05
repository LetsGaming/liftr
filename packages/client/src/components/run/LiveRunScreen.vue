<script setup lang="ts">
/**
 * Active-run screen for phone-GPS live tracking (useLiveRun.ts): the live-tracking counterpart
 * to RunsPage.vue's manual-entry form. Opened for a new run, or to take up an unsaved one again
 * (LiveRunRecovery.vue); finishing here submits straight to runsStore.submitLiveRun instead of
 * the manual form.
 */
import { computed, onMounted, onUnmounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import SheetModal from "../patterns/SheetModal.vue";
import AppIcon from "../base/AppIcon.vue";
import LiveRunMap from "./LiveRunMap.vue";
import Chip from "../base/Chip.vue";
import Button from "../base/Button.vue";
import IconButton from "../patterns/IconButton.vue";
import { useLiveRun } from "../../composables/useLiveRun";
import { liveRunScreenClosed, liveRunScreenOpened } from "../../composables/useLiveRunRecovery";
import { useRunsStore } from "../../stores/runsStore";
import { runUploadErrorMessage } from "../../lib/errorMessages";
import { useToast } from "../../composables/useToast";
import { formatClockLong, formatDistanceKm, formatPace } from "../../lib/format";
import type { PlannedRoute } from "../../services/plannedRouteService";
import type { RunSummary } from "../../services/runService";

const props = defineProps<{
  route?: PlannedRoute | null;
  initialCenter?: { lat: number; lon: number };
  /** Opened to take up a stored run: never begins a new one. */
  restoreOnly?: boolean;
}>();
const emit = defineEmits<{ finished: [run: RunSummary]; close: [] }>();
const { t, locale } = useI18n();

const runsStore = useRunsStore();
const { toast } = useToast();
const live = useLiveRun();

/** A restored run keeps its own name, whatever route this screen was opened for. */
const title = computed(() => {
  const name = live.session.value ? live.session.value.name : props.route?.name;
  return name || t("run.liveRunScreen.freeRun");
});
const startedAt = computed(() =>
  live.session.value
    ? new Date(live.session.value.startedAtMs).toLocaleString(locale.value, { dateStyle: "short", timeStyle: "short" })
    : "",
);

const sheet = ref<InstanceType<typeof SheetModal> | null>(null);
let savedRun: RunSummary | null = null;
/** SheetModal.vue: close through its dismiss(), and report only once it has closed. */
const close = () => sheet.value?.dismiss();
function onClosed() {
  if (savedRun) emit("finished", savedRun);
  else emit("close");
}

function startRun() {
  return live.start({ name: props.route?.name ?? null, plannedRouteId: props.route?.id ?? null }, { restoreOnly: props.restoreOnly });
}
onMounted(async () => {
  liveRunScreenOpened();
  // The stored run can be gone, for example after another tab saved it.
  if (!(await startRun())) close();
});
onUnmounted(() => void live.dispose().finally(liveRunScreenClosed));

/** Visible inline confirm card, not a silent tap-twice-on-the-close-icon pattern: same reasoning
 *  as WorkoutPage.vue's "Workout abbrechen" confirm: discarding an unsaved run is destructive
 *  and unrecoverable, so it needs an explicit dialog the user can't trigger by accident. */
const showDiscardConfirm = ref(false);
async function confirmDiscard() {
  showDiscardConfirm.value = false;
  await live.discard();
  close();
}

async function requestClose() {
  if (submitting.value) return;
  const idle = live.status.value === "idle";
  // A log that cannot be read can hold a whole run, so closing needs a decision.
  if (idle ? live.readFailed.value : !(await live.catchUp())) {
    showDiscardConfirm.value = true;
    return;
  }
  // Idle: a start is still pending, or it failed. Either way no decision about a run is due.
  if (idle) return close();
  // A new run without a point holds nothing. An older one is never dropped unasked.
  if (live.points.value.length === 0 && !live.restored.value) {
    await live.discard();
    return close();
  }
  showDiscardConfirm.value = true;
}

/** Android's back button never discards or stops a recording: it asks, or takes the question back. */
function onBackButton() {
  if (submitting.value) return;
  if (showDiscardConfirm.value) {
    showDiscardConfirm.value = false;
  } else if (live.status.value !== "idle" || live.readFailed.value) {
    showDiscardConfirm.value = true;
  } else if (!live.session.value) {
    // With a session but still idle, a start or a restore is under way: leave it alone.
    close();
  }
}

const submitting = ref(false);
const submitError = ref<string | null>(null);
const nothingRecorded = ref(false);
async function finishRun() {
  if (submitting.value) return;
  submitting.value = true;
  submitError.value = null;
  showDiscardConfirm.value = false;
  try {
    const result = await live.finish();
    nothingRecorded.value = !result && !live.readFailed.value;
    if (!result) return;
    const run = await runsStore.submitLiveRun({
      clientId: result.clientId,
      name: result.name,
      plannedRouteId: result.plannedRouteId,
      points: result.points,
    });
    // The run is on the server now. A leftover recording uploads as the same run again.
    await live.markSaved().catch((err) => console.warn("removing the saved recording failed", err));
    savedRun = run;
    toast(t("runsPage.toast.runSaved"));
    close();
  } catch (err) {
    // Stays on screen: a toast is gone before a message of this length is read.
    submitError.value = runUploadErrorMessage((err as Error).message, t("run.liveRunScreen.saveFailed"));
  } finally {
    submitting.value = false;
  }
}

const distanceKm = computed(() => formatDistanceKm(live.distanceM.value));
/** Closing without a decision keeps the run: offered once nothing records for this screen. */
const canSaveLater = computed(() => live.status.value === "finished" || (live.status.value === "idle" && live.readFailed.value));
const PROBLEM_KEYS = { gps_disabled: "run.liveRunScreen.gpsOff", write_failed: "run.liveRunScreen.writeFailed" } as const;
const finishLabel = computed(() => {
  if (submitting.value) return t("run.liveRunScreen.submitting");
  if (live.status.value !== "finished") return t("run.liveRunScreen.finishRun");
  return submitError.value ? t("run.liveRunScreen.retrySave") : t("run.liveRunScreen.saveRun");
});
</script>

<template>
  <SheetModal ref="sheet" :sheet="false" fill-body :back-action="onBackButton" background="var(--bg)" @close="onClosed">
    <template #header>
      <header class="live-head">
        <div class="live-head-title">
          <b>{{ title }}</b>
          <Chip v-if="live.status.value === 'paused'" class="status-chip" size="sm">{{ t("run.liveRunScreen.paused") }}</Chip>
        </div>
        <IconButton icon="close" :label="t('patterns.sheetModal.closeAriaLabel')" variant="close" class="close-btn" @click="requestClose" />
      </header>
    </template>

    <div v-if="showDiscardConfirm" class="discard-confirm panel">
      <p>{{ t("run.liveRunScreen.discardConfirm") }}</p>
      <div class="discard-confirm-actions">
        <Button variant="secondary" @click="showDiscardConfirm = false">{{ t("run.liveRunScreen.discardNo") }}</Button>
        <Button v-if="canSaveLater" variant="secondary" @click="close">
          {{ t("run.liveRunScreen.saveLater") }}
        </Button>
        <button class="btn-cancel-confirm" @click="confirmDiscard">{{ t("run.liveRunScreen.discardYes") }}</button>
      </div>
    </div>

    <p v-if="live.error.value" class="notice">{{ live.error.value }}</p>
    <p v-if="submitError" class="notice" role="alert">{{ submitError }}</p>
    <p v-if="live.readFailed.value" class="notice" role="alert">{{ t("run.liveRunScreen.readFailed") }}</p>
    <p v-if="live.problem.value" class="notice" role="alert">{{ t(PROBLEM_KEYS[live.problem.value]) }}</p>
    <p v-if="live.restored.value && live.status.value !== 'tracking' && startedAt" class="notice">{{ t("run.liveRunScreen.restored", { date: startedAt }) }}</p>
    <p v-if="live.interrupted.value" class="notice">{{ t("run.liveRunScreen.interrupted") }}</p>
    <p v-if="nothingRecorded && !live.points.value.length" class="notice" role="alert">
      {{ t("run.liveRunScreen.nothingRecorded") }}
    </p>
    <p v-if="live.waitingForFix.value" class="notice" role="status">
      {{
        live.rejectedAccuracyM.value === null
          ? t("run.liveRunScreen.waitingForFix")
          : t("run.liveRunScreen.waitingForFixAccuracy", { meters: live.rejectedAccuracyM.value })
      }}
    </p>

    <LiveRunMap class="live-map" :points="live.points.value" :initial-center="initialCenter" />

    <div class="hud">
      <div class="hud-stat">
        <span class="eyebrow">{{ t("run.liveRunScreen.distanceLabel") }}</span>
        <b class="tnum">{{ distanceKm }}</b>
      </div>
      <div class="hud-stat">
        <span class="eyebrow">{{ t("run.liveRunScreen.timeLabel") }}</span>
        <b class="tnum">{{ formatClockLong(live.elapsedS.value) }}</b>
      </div>
      <div class="hud-stat">
        <span class="eyebrow">{{ t("run.liveRunScreen.paceLabel") }}</span>
        <b class="tnum">{{ formatPace(live.paceSPerKm.value) }}</b>
      </div>
    </div>

    <footer class="live-foot">
      <Button v-if="live.status.value === 'tracking'" variant="secondary" block @click="live.pause()">
        <template #leading><AppIcon name="pause" /></template>
        {{ t("run.liveRunScreen.pauseAction") }}
      </Button>
      <Button v-else-if="live.status.value === 'paused'" variant="secondary" block @click="live.resume()">
        <template #leading><AppIcon name="play" /></template>
        {{ t("run.liveRunScreen.resumeAction") }}
      </Button>
      <Button v-if="live.status.value === 'idle' && live.readFailed.value" variant="primary" block @click="startRun">
        {{ t("run.liveRunScreen.retryRead") }}
      </Button>
      <Button v-else variant="primary" block :disabled="submitting || live.status.value === 'idle'" @click="finishRun">
        {{ finishLabel }}
      </Button>
    </footer>
  </SheetModal>
</template>

<style scoped>
.live-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp3);
  padding: 10px 12px;
  /* Full-bleed modal header (see SheetModal.vue): without this the run title/close button sit
     under the notch/status bar on Android during an active run. */
  padding-top: calc(10px + env(safe-area-inset-top, 0px));
}
.live-head-title {
  display: flex;
  align-items: center;
  gap: var(--sp2);
}
/* Same visible-confirm-card treatment as WorkoutPage.vue's .cancel-confirm: .panel (tokens.css)
   supplies background/border/radius. */
.discard-confirm {
  margin: 0 12px;
  padding: var(--sp4);
  display: flex;
  flex-direction: column;
  gap: var(--sp3);
}
.discard-confirm p {
  font-size: 13.5px;
  color: var(--text);
}
.discard-confirm-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--sp2);
}
.discard-confirm-actions button {
  flex: 1;
}
.btn-cancel-confirm {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 10px 16px;
  min-height: var(--touch-target-min);
  border-radius: var(--r-md);
  background: var(--danger);
  border: 1px solid var(--danger);
  color: var(--k-failure-text);
  font-size: 13.5px;
  font-weight: 700;
}
.notice {
  margin: 0 12px var(--sp2);
  padding: var(--sp3);
  border-radius: var(--r-md);
  background: var(--surface-2);
  color: var(--dim);
  font-size: 13px;
}
.live-map {
  flex: 1;
  min-height: 0;
}
.hud {
  display: flex;
  justify-content: space-around;
  padding: var(--sp4);
  gap: var(--sp3);
}
.hud-stat {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
}
.hud-stat b {
  white-space: nowrap;
  font-size: 1.4rem;
}
.live-foot {
  display: flex;
  gap: var(--sp3);
  padding: 10px 12px;
  border-top: 1px solid var(--line);
}
</style>
