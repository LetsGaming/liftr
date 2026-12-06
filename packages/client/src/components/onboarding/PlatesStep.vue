<script setup lang="ts">
/** Fixed common plate sizes rather than a free-form add/remove list: faster to fill in on a
 *  phone, and covers what actually ships in a home-gym plate set; @liftr/shared's
 *  calculatePlatesFromInventory only needs the counts. */
import { formatDecimal } from "../../lib/format";
import { useI18n } from "vue-i18n";
import { BAR_TYPES, DEFAULT_BAR_WEIGHTS_KG, MAX_BAR_WEIGHT_KG, MIN_BAR_WEIGHT_KG, useOnboardingDraft, type BarType } from "./OnboardingDraft";

const { t } = useI18n();
const draft = useOnboardingDraft();

const BAR_LABEL_KEY: Record<BarType, string> = {
  barbell: "onboarding.platesStep.barLabel.barbell",
  "ez-bar": "onboarding.platesStep.barLabel.ezBar",
  "trap-bar": "onboarding.platesStep.barLabel.trapBar",
  // "Kurzhantel-Griff" (not just "Kurzhantel"): this asks for the adjustable-dumbbell HANDLE's
  // own empty weight, same wording ProfilePage.vue's later-editable copy of this step uses.
  dumbbell: "onboarding.platesStep.barLabel.dumbbell",
};
function barLabel(type: BarType): string {
  return t(BAR_LABEL_KEY[type]);
}
const ownedBarTypes = BAR_TYPES.filter((barType) => draft.equipment.has(barType));
// Loadable-plate inventory only applies to the barbell family: a dumbbell handle's own plates
// are covered by the same PLATE_SIZES_KG count below, but a dumbbell-only user (no barbell-family
// bar) has nothing to load onto a "bar" beyond the handle itself, so the plate-count section
// stays scoped to that case.
const ownedBarbellFamilyTypes = ownedBarTypes.filter((barType) => barType !== "dumbbell");

function barWeight(type: BarType): number {
  return draft.barWeightsKg.get(type) ?? DEFAULT_BAR_WEIGHTS_KG[type];
}
function adjustBarWeight(type: BarType, delta: number) {
  draft.barWeightsKg.set(type, Math.min(MAX_BAR_WEIGHT_KG[type], Math.max(MIN_BAR_WEIGHT_KG[type], barWeight(type) + delta)));
}

const PLATE_SIZES_KG = [25, 20, 15, 10, 5, 2.5, 1.25, 1];

function countFor(weightKg: number): number {
  return draft.plates.get(weightKg) ?? 0;
}
function adjust(weightKg: number, delta: number) {
  const next = Math.max(0, countFor(weightKg) + delta);
  if (next === 0) draft.plates.delete(weightKg);
  else draft.plates.set(weightKg, next);
}
</script>

<template>
  <div class="step">
    <h2>{{ t("onboarding.platesStep.title") }}</h2>
    <p class="step-hint">{{ t("onboarding.platesStep.hint") }}</p>

    <section class="field">
      <label>{{ t("profile.equipment.barWeightLabel") }}</label>
      <div class="plate-rows">
        <div v-for="type in ownedBarTypes" :key="type" class="plate-row">
          <span class="plate-size">{{ barLabel(type) }}</span>
          <div class="plate-stepper">
            <button type="button" :aria-label="t('profile.equipment.decreaseBar', { name: barLabel(type) })" @click="adjustBarWeight(type, -1)">−</button>
            <span class="tnum">{{ formatDecimal(barWeight(type)) }} <small>kg</small></span>
            <button type="button" :aria-label="t('profile.equipment.increaseBar', { name: barLabel(type) })" @click="adjustBarWeight(type, 1)">+</button>
          </div>
        </div>
      </div>
    </section>

    <section v-if="ownedBarbellFamilyTypes.length > 0" class="field">
      <label>{{ t("profile.equipment.plateSizesLabel") }}</label>
      <div class="plate-rows">
        <div v-for="size in PLATE_SIZES_KG" :key="size" class="plate-row">
          <span class="plate-size tnum">{{ formatDecimal(size) }} kg</span>
          <div class="plate-stepper">
            <button type="button" :aria-label="t('profile.equipment.decreasePlates', { size })" @click="adjust(size, -1)">−</button>
            <span class="tnum">{{ countFor(size) }}</span>
            <button type="button" :aria-label="t('profile.equipment.increasePlates', { size })" @click="adjust(size, 1)">+</button>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.step {
  display: flex;
  flex-direction: column;
  gap: var(--sp5);
}
.step h2 {
  font-size: 20px;
}
.step-hint {
  font-size: 12.5px;
  color: var(--faint);
  line-height: 1.5;
  margin-top: -8px;
}
.field {
  display: flex;
  flex-direction: column;
  gap: var(--sp2);
}
.field label {
  font-size: 13px;
  font-weight: 700;
}
.plate-rows {
  display: flex;
  flex-direction: column;
  gap: var(--sp2);
}
.plate-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--sp2) var(--sp3);
  border-radius: var(--r-md);
  background: var(--surface-2);
  border: 1px solid var(--line);
}
.plate-size {
  font-size: 14px;
  font-weight: 700;
}
.plate-stepper {
  display: flex;
  align-items: center;
  gap: var(--sp2);
  background: var(--surface-3);
  border-radius: var(--r-md);
  padding: 4px;
}
.plate-stepper button {
  width: 30px;
  height: 30px;
  border-radius: var(--r-sm);
  background: var(--surface);
  border: 1px solid var(--line);
  color: var(--text);
  font-size: 16px;
  font-weight: 700;
}
.plate-stepper span {
  min-width: 22px;
  text-align: center;
  font-weight: 700;
  font-size: 14px;
}
.plate-stepper span small {
  font-size: 10px;
  color: var(--faint);
  font-weight: 600;
  margin-left: 1px;
}
</style>
