<script setup lang="ts">
/**
 * Shows the rest of the active workout. The store holds its end time and sets the alert
 * (lib/restAlert.ts), so leaving this page changes neither.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { formatClock } from "../../lib/format";
import { allowExactRestAlerts, restAlertMayBeLate } from "../../lib/restAlert";
import { useActiveWorkoutStore } from "../../stores/activeWorkoutStore";

const TICK_MS = 250;

const { t } = useI18n();
const store = useActiveWorkoutStore();

// `restKind` 'between-sets' and 'after-exercise' render the ring, countdown and skip.
// 'superset-continue' renders a compact state: mid-superset there is nothing to count down.
const props = defineProps<{
  seconds?: number;
  restKind: "between-sets" | "after-exercise" | "superset-continue";
}>();

const now = ref(Date.now());
const left = computed(() => (store.rest ? Math.max(0, Math.ceil((store.rest.endsAt - now.value) / 1000)) : 0));
const running = computed(() => left.value > 0);
// A one-shot pulse at zero: a still ring at 00:00 reads as "stopped", a pulse as "time's up".
const justFinished = ref(false);

watch(
  () => store.rest,
  () => {
    now.value = Date.now();
    justFinished.value = false;
  },
);
watch(running, (is, was) => {
  if (was && !is && store.rest) justFinished.value = true;
});

const mayBeLate = ref(false);
async function checkAlert() {
  mayBeLate.value = await restAlertMayBeLate();
}
async function allowExact() {
  await allowExactRestAlerts();
  await checkAlert();
  store.rescheduleRestAlert();
}
watch(running, (is) => {
  if (is) void checkAlert();
});

let interval: ReturnType<typeof setInterval> | null = null;
onMounted(() => {
  now.value = Date.now();
  interval = setInterval(() => (now.value = Date.now()), TICK_MS);
  void checkAlert();
});
onBeforeUnmount(() => {
  if (interval) clearInterval(interval);
});

const progressPercent = computed(() => {
  if (justFinished.value) return 100;
  if (!running.value) return 0;
  return Math.round((1 - left.value / store.rest!.totalSeconds) * 100);
});
</script>

<template>
  <div v-if="restKind === 'superset-continue'" class="rest-timer rest-timer-continue surface-hybrid">
    <div class="meta">
      <b>{{ t("workoutUi.restTimer.continueSuperset") }}</b>
      <span>{{ t("workoutUi.restTimer.noRestNote") }}</span>
    </div>
  </div>
  <template v-else>
    <div class="rest-timer surface-hybrid">
      <div class="ring" :class="{ 'ring-done': justFinished }" :style="{ '--p': progressPercent + '%' }">
        <i class="tnum">{{ formatClock(running ? left : (props.seconds ?? 90)) }}</i>
      </div>
      <div class="meta">
        <b>{{ t("workoutUi.restTimer.pauseLabel") }}</b>
        <span>{{ running ? t("workoutUi.restTimer.running") : t("workoutUi.restTimer.waitingToStart") }}</span>
      </div>
      <button class="skip-btn surface-hybrid" @click="store.clearRest()">{{ t("workoutUi.restTimer.skip") }}</button>
    </div>
    <!-- Hidden, not removed, between rests: the button below must not move under a second tap. -->
    <div v-if="mayBeLate" class="late-note" :class="{ 'late-note-hidden': !running }">
      <span>{{ t("workoutUi.restTimer.lateNote") }}</span>
      <button class="surface-hybrid" @click="allowExact">{{ t("workoutUi.restTimer.allowExact") }}</button>
    </div>
  </template>
</template>

<style scoped>
/* This is the one surface visible in every state of the logging loop (idle / running /
   just-finished / superset-continue), so it uses .surface-hybrid (translucent + blurred
   background, gradient hairline edge via ::after) rather than a flat fill + border, matching
   every other card/panel on this screen. */
.rest-timer {
  display: flex;
  align-items: center;
  gap: var(--sp3);
  border-radius: var(--r-lg);
  padding: var(--sp3) var(--sp4);
}
/* @property registers --p as an animatable <percentage>, so the conic-gradient sweeps
   continuously (engagement rework W3) instead of the 1s-step jump a plain custom property
   gives a browser no interpolation model for. Falls back to the old step behaviour on any
   engine that doesn't support @property: still correct, just not smooth. */
@property --p {
  syntax: "<percentage>";
  inherits: true;
  initial-value: 0%;
}
.ring {
  width: 52px;
  height: 52px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  /* Same var(--tier-accent, var(--blue-hi)) fallback convention as App.vue's nav indicator and
     log-set focus ring, so the ring picks up the user's rank tier where one is in scope. */
  background: conic-gradient(var(--tier-accent, var(--blue-hi)) var(--p, 0%), var(--surface-3) 0);
  flex: none;
  transition: --p var(--dur-base) linear;
}
.ring-done {
  animation: ring-pulse var(--dur-cele) var(--ease-spring) 1;
}
@keyframes ring-pulse {
  0% {
    transform: scale(1);
  }
  30% {
    transform: scale(1.15);
  }
  100% {
    transform: scale(1);
  }
}
/* Deliberately NOT converted to a translucent hybrid fill: this is the countdown digit
   readout itself (a live numeric value the lifter reads mid-rest), and it sits inside the
   already-translucent .surface-hybrid card above it. Stacking a second layer of translucency
   directly behind the one number on this screen someone is actively timing their next set
   against would risk exactly the legibility regression the redesign spec calls out avoiding:
   kept as the opaque --surface fill on purpose. */
.ring i {
  width: 42px;
  height: 42px;
  border-radius: 50%;
  background: var(--surface);
  display: grid;
  place-items: center;
  font-size: 12px;
  font-weight: 800;
}
.meta {
  flex: 1;
  display: flex;
  flex-direction: column;
}
.meta span {
  font-size: 12px;
  color: var(--faint);
}
/* Compact "acknowledged, move on" state: lower visual weight than the ring+countdown states
   (no ring, no skip button, smaller vertical footprint) so it reads as distinct rather than as
   a stripped-down/broken timer. */
.rest-timer-continue {
  padding: var(--sp2) var(--sp4);
  opacity: 0.85;
}
.rest-timer-continue .meta span {
  color: var(--faint);
}
.late-note {
  display: flex;
  align-items: center;
  gap: var(--sp3);
  padding: var(--sp2) var(--sp4) 0;
  font-size: 12px;
  color: var(--faint);
}
.late-note-hidden {
  visibility: hidden;
}
.late-note span {
  flex: 1;
}
.late-note button {
  min-height: 44px;
  padding: 0 14px;
  font-size: 12px;
  border-radius: var(--r-sm);
  color: var(--text);
}
/* .surface-hybrid, same as .rest-timer above. */
.skip-btn {
  padding: 9px 14px;
  font-size: 13px;
  border-radius: var(--r-sm);
  color: var(--text);
}
</style>
