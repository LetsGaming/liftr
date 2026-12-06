<script setup lang="ts">
/**
 * A −/+ control adjusting a number, in the two sizes the app actually uses: `lg` (SetEntry's
 * big card stepper, number on top with a row of two large buttons below) and `sm` (the routine
 * wizard's compact inline stepper: button/number/button in one row, also used for the
 * mesocycle-weeks input). A stepper is more touch-friendly for a quick ±1 than triggering the
 * OS numeric keyboard. One shared component keeps the minus glyph ("−") consistent everywhere
 * it's used.
 *
 * Emits the delta (±1), not the new value; the caller owns clamping/rounding/step-size (e.g.
 * SetEntry's 1.25kg weight step vs. a plain ±1 rep step), since that varies per use.
 *
 * Named `NumberStepper` (not `Stepper`) per the project's multi-word-component-name convention,
 * to avoid colliding with the current/future HTML `<stepper>`-shaped custom elements.
 */
import { formatDecimal, formatNumber } from "../../lib/format";
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { parseNumberInput } from "../../lib/parseNumberInput";

const { t } = useI18n();

const props = withDefaults(
  defineProps<{
    modelValue: number;
    unit?: string;
    size?: "lg" | "sm";
    label?: string;
    /** Colors the number to flag "this needs your attention". Used for the reps stepper while
     *  it's still at its unset starting value (feedback: reps must always be actively entered,
     *  never silently defaulted). */
    emphasize?: boolean;
    /** Displays `formatValue(modelValue)` instead of the bare number, for a value whose natural
     *  display isn't its raw number (e.g. a duration in seconds shown as "1:30"). Direct numeric
     *  entry (`lg` size) still edits/emits the raw underlying number; only the display changes. */
    formatValue?: (value: number) => string;
  }>(),
  { size: "sm" },
);

const display = (value: number) => props.formatValue?.(value) ?? formatDecimal(value);
const emit = defineEmits<{ adjust: [delta: 1 | -1]; set: [value: number] }>();

// The label prop is caller-supplied and already translated (e.g. SetEntry.vue passes
// t("workoutUi.setEntry.weightLabel")); these compose it into a full aria-label via i18n
// interpolation rather than a hardcoded German string concatenation, so the result isn't a
// German/English mix regardless of what locale the label itself came from.
const decreaseAriaLabel = computed(() =>
  props.label ? t("patterns.numberStepper.decreaseLabel", { label: props.label }) : t("patterns.numberStepper.decrease"),
);
const increaseAriaLabel = computed(() =>
  props.label ? t("patterns.numberStepper.increaseLabel", { label: props.label }) : t("patterns.numberStepper.increase"),
);
function editAriaLabel(value: number): string {
  const shownValue = display(value) + (props.unit ? ` ${props.unit}` : "");
  return props.label
    ? t("patterns.numberStepper.editValueLabel", { label: props.label, value: shownValue })
    : t("patterns.numberStepper.editValue", { value: shownValue });
}

/**
 * Long-press repeat: plain ±1-per-tap alone would take ~64 taps to go from a 20kg default to
 * 100kg at a 1.25kg step. Holding a button fires the same 'adjust' delta the caller already
 * handles: no new event, no change to step size or clamping, both owned by the caller
 * (activeWorkoutStore's adjustCurrentSet) exactly as before. A normal tap is unaffected: the
 * hold timer only starts accelerated repetition after `holdDelayMs`, and holdFired suppresses
 * the click handler's own emit so a completed hold never double-fires on release.
 */
const holdDelayMs = 400;
const holdFired = ref(false);
let holdTimer: ReturnType<typeof setTimeout> | null = null;
let repeatTimer: ReturnType<typeof setInterval> | null = null;

function clearHold() {
  if (holdTimer != null) clearTimeout(holdTimer);
  if (repeatTimer != null) clearInterval(repeatTimer);
  holdTimer = null;
  repeatTimer = null;
}

function startHold(delta: 1 | -1) {
  clearHold();
  holdFired.value = false;
  holdTimer = setTimeout(() => {
    holdFired.value = true;
    let intervalMs = 150;
    let ticks = 0;
    const tick = () => {
      emit("adjust", delta);
      ticks++;
      // Accelerates from 150ms down to a 60ms floor after ~1.2s of holding, so a long hold
      // covers a large range without the repeat feeling uncontrollable at the start.
      if (ticks === 8 && intervalMs > 60) {
        intervalMs = 60;
        if (repeatTimer != null) clearInterval(repeatTimer);
        repeatTimer = setInterval(tick, intervalMs);
      }
    };
    if (repeatTimer != null) clearInterval(repeatTimer);
    repeatTimer = setInterval(tick, intervalMs);
  }, holdDelayMs);
}

function onClick(delta: 1 | -1) {
  if (holdFired.value) {
    // The hold sequence already emitted every delta for this press; the browser's own
    // click-after-pointerup would otherwise add one extra, unrequested step.
    holdFired.value = false;
    return;
  }
  emit("adjust", delta);
}

/** Direct numeric entry: tapping the big number itself (lg size only; the compact sm stepper
 *  has no room for this) opens a text input with the decimal keyboard (a number input drops a comma in some locales). The caller's existing clamping path is NOT
 *  bypassed: the caller (e.g. SetEntry.vue) is expected to route this through the same
 *  validation adjustCurrentSet uses for deltas, not write the raw value straight to state. */
const editing = ref(false);
const editValue = ref("");
function startEdit() {
  if (props.size !== "lg") return;
  editValue.value = formatNumber(props.modelValue, { maximumFractionDigits: 2, useGrouping: false });
  editing.value = true;
}
function commitEdit() {
  editing.value = false;
  const parsed = parseNumberInput(editValue.value);
  if (parsed !== null) emit("set", parsed);
}
</script>

<template>
  <div class="stepper" :class="size">
    <div v-if="label && size === 'lg'" class="eyebrow">{{ label }}</div>
    <input
      v-if="size === 'lg' && editing"
      :value="editValue"
      type="text"
      inputmode="decimal"
      class="num-input tnum"
      autofocus
      @focus="($event.target as HTMLInputElement).select()"
      @input="editValue = ($event.target as HTMLInputElement).value"
      @blur="commitEdit"
      @keydown.enter="commitEdit"
      @keydown.escape="editing = false"
    />
    <button
      v-else-if="size === 'lg'"
      type="button"
      class="num tnum num-edit"
      :class="{ emphasize }"
      :aria-label="editAriaLabel(modelValue)"
      @click="startEdit"
    >
      {{ display(modelValue) }}<small v-if="unit"> {{ unit }}</small>
    </button>
    <div class="ctrls">
      <button
        type="button"
        :aria-label="decreaseAriaLabel"
        @pointerdown="startHold(-1)"
        @pointerup="clearHold"
        @pointerleave="clearHold"
        @pointercancel="clearHold"
        @click="onClick(-1)"
      >
        −
      </button>
      <span v-if="size === 'sm'" class="tnum">{{ display(modelValue) }}<small v-if="unit">{{ unit }}</small></span>
      <button
        type="button"
        :aria-label="increaseAriaLabel"
        @pointerdown="startHold(1)"
        @pointerup="clearHold"
        @pointerleave="clearHold"
        @pointercancel="clearHold"
        @click="onClick(1)"
      >
        +
      </button>
    </div>
    <slot />
  </div>
</template>

<style scoped>
.stepper.lg {
  background: var(--surface-2);
  border: 1px solid var(--line);
  border-radius: var(--r-lg);
  padding: var(--sp4);
  text-align: center;
}
.stepper.lg .num {
  font-size: 34px;
  font-weight: 800;
  margin-top: 8px;
}
.stepper.lg .num small {
  font-size: 15px;
  color: var(--faint);
  font-weight: 600;
}
.stepper.lg .num.emphasize {
  color: var(--warning-hi);
  transition: color var(--dur-base) var(--ease-out);
}
/* .num-edit is the same number, just as a <button> (direct-entry affordance): background
   transparent so it stays visually identical to the old plain <div> until touched. */
.num-edit {
  background: none;
  border: none;
  color: var(--text);
  padding: 4px 8px;
  border-radius: var(--r-sm);
}
.num-edit:active {
  background: var(--surface-3);
}
.num-input {
  width: 100%;
  font-size: 34px;
  font-weight: 800;
  margin-top: 8px;
  background: var(--surface-3);
  border: 1px solid var(--line-2);
  border-radius: var(--r-sm);
  color: var(--text);
  text-align: center;
  padding: 2px 8px;
}
.stepper.lg .ctrls {
  display: flex;
  gap: var(--sp2);
  margin-top: var(--sp3);
}
.stepper.lg .ctrls button {
  flex: 1;
  font-size: 22px;
  font-weight: 800;
  padding: 10px;
  border-radius: var(--r-md);
  background: var(--surface-3);
  border: 1px solid var(--line-2);
  color: var(--text);
  transition: transform var(--dur-fast) var(--ease-out);
}
.stepper.lg .ctrls button:active {
  transform: scale(0.94);
}

.stepper.sm .ctrls {
  display: flex;
  align-items: center;
  gap: var(--sp2);
  background: var(--surface-3);
  border-radius: var(--r-md);
  padding: 4px;
}
.stepper.sm .ctrls button {
  /* 44px meets the WCAG 2.5.5 touch-target floor: only ever used two-up (mesocycle-weeks +/-),
     so there's room without crowding. Reads --touch-target-min instead of a bare literal. */
  width: var(--touch-target-min);
  height: var(--touch-target-min);
  border-radius: var(--r-sm);
  background: var(--surface);
  border: 1px solid var(--line);
  color: var(--text);
  font-size: 17px;
  font-weight: 700;
  transition: transform var(--dur-fast) var(--ease-out);
}
.stepper.sm .ctrls button:active {
  transform: scale(0.9);
}
.stepper.sm .ctrls span {
  /* Fixed, not min-width: a value going from "8" to "182.5" must not change this span's width:
     that would shift every button to its right (the +/- controls, remove/kind buttons in the
     parent row) on every adjustment. Wide enough for most realistic values (a 3-digit weight
     plus unit); nowrap + visible overflow lets a rare longer decimal (e.g. "93.75kg") spill past
     the box, centered, rather than line-wrapping mid-number. */
  display: inline-block;
  width: 44px;
  overflow: visible;
  white-space: nowrap;
  text-align: center;
  font-weight: 700;
  font-size: 14px;
}
.stepper.sm .ctrls span small {
  font-size: 10px;
  font-weight: 600;
  color: var(--faint);
  margin-left: 1px;
}
</style>
