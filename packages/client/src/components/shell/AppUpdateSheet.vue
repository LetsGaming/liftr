<script setup lang="ts">
/**
 * The update popup (Android app only). One sheet for every step of the flow in
 * useAppUpdateFlow.ts: release summary, download with progress, checking, the install question,
 * the "Install unknown apps" hint, the wait for Android's dialog, a failure, and "Update applied".
 */
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { formatBytes, summarizeNotes } from "../../lib/appUpdate";
import { useAppUpdateFlow } from "../../composables/useAppUpdateFlow";
import Button from "../base/Button.vue";
import SheetModal from "../patterns/SheetModal.vue";

const { t } = useI18n();
const flow = useAppUpdateFlow();
const { state, progress, errorMessageKey, canRetry, systemDialog, installStalled, appliedVersion, latestVersion, releaseNotes, apkSize } = flow;

const percent = computed(() => {
  const { done, total } = progress.value;
  return total > 0 ? Math.min(100, Math.floor((done / total) * 100)) : null;
});
const progressText = computed(() => {
  const { done, total } = progress.value;
  return total > 0
    ? t("update.progress", { percent: percent.value, done: formatBytes(done), total: formatBytes(total) })
    : t("update.progressUnknownTotal", { done: formatBytes(done) });
});
const notes = computed(() => summarizeNotes(releaseNotes.value));
const title = computed(() => {
  switch (state.value) {
    case "downloading":
    case "verifying":
      return t("update.downloadingTitle");
    case "confirm":
      return t("update.confirmTitle");
    case "needsPermission":
      return t("update.permissionTitle");
    case "installing":
      return t("update.installingTitle");
    case "failed":
      return t("update.failedTitle");
    case "applied":
      return t("update.appliedTitle");
    default:
      return t("update.title");
  }
});
</script>

<template>
  <SheetModal :title="title" height="auto" :backdrop-dismiss="state !== 'installing'" @close="flow.closeSheet">
    <div class="update-body" data-testid="app-update-sheet" :data-state="state">
      <template v-if="state === 'available' || state === 'idle'">
        <p class="version">{{ t("update.version", { version: latestVersion }) }}</p>
        <p v-if="apkSize" class="hint">{{ t("update.size", { size: formatBytes(apkSize) }) }}</p>
        <template v-if="notes">
          <h3 class="eyebrow">{{ t("update.notesTitle") }}</h3>
          <p class="notes">{{ notes }}</p>
        </template>
        <div class="actions">
          <Button variant="secondary" @click="flow.later">{{ t("update.later") }}</Button>
          <Button @click="flow.start">{{ t("update.updateNow") }}</Button>
        </div>
      </template>

      <template v-else-if="state === 'downloading'">
        <div
          class="bar"
          role="progressbar"
          :aria-label="t('update.progressAriaLabel')"
          :aria-valuenow="percent ?? undefined"
          aria-valuemin="0"
          aria-valuemax="100"
        >
          <div class="bar-fill" :class="{ indeterminate: percent === null }" :style="{ width: `${percent ?? 100}%` }" />
        </div>
        <p class="hint" data-testid="app-update-progress">{{ progressText }}</p>
        <div class="actions">
          <Button variant="secondary" @click="flow.cancel">{{ t("update.cancel") }}</Button>
        </div>
      </template>

      <template v-else-if="state === 'verifying'">
        <div class="bar" role="progressbar" :aria-label="t('update.verifying')">
          <div class="bar-fill indeterminate" style="width: 100%" />
        </div>
        <p class="hint">{{ t("update.verifying") }}</p>
      </template>

      <template v-else-if="state === 'confirm'">
        <p>{{ t("update.confirmText") }}</p>
        <p class="hint">{{ t("update.restartHint") }}</p>
        <div class="actions">
          <Button variant="secondary" @click="flow.later">{{ t("update.later") }}</Button>
          <Button @click="flow.install">{{ t("update.install") }}</Button>
        </div>
      </template>

      <template v-else-if="state === 'needsPermission'">
        <p>{{ t("update.permissionText") }}</p>
        <div class="actions">
          <Button variant="secondary" @click="flow.closeSheet">{{ t("update.close") }}</Button>
          <Button @click="flow.openSettings">{{ t("update.openSettings") }}</Button>
        </div>
      </template>

      <template v-else-if="state === 'installing'">
        <p>{{ systemDialog ? t("update.systemDialog") : t("update.installing") }}</p>
        <p class="hint">{{ t("update.restartHint") }}</p>
        <template v-if="installStalled">
          <p class="hint" role="status">{{ t("update.stalledHint") }}</p>
          <div class="actions">
            <Button variant="secondary" @click="flow.later">{{ t("update.later") }}</Button>
            <Button @click="flow.openInstaller">{{ t("update.openInstaller") }}</Button>
          </div>
        </template>
      </template>

      <template v-else-if="state === 'failed'">
        <p class="error" role="alert">{{ errorMessageKey ? t(errorMessageKey) : "" }}</p>
        <div class="actions">
          <Button variant="secondary" @click="flow.closeSheet">{{ t("update.close") }}</Button>
          <Button v-if="canRetry" @click="flow.retry">{{ t("update.retry") }}</Button>
        </div>
      </template>

      <template v-else-if="state === 'applied'">
        <p class="applied" role="status">{{ t("update.applied", { version: appliedVersion }) }}</p>
        <div class="actions">
          <Button @click="flow.closeSheet">{{ t("update.done") }}</Button>
        </div>
      </template>
    </div>
  </SheetModal>
</template>

<style scoped>
.update-body {
  display: flex;
  flex-direction: column;
  gap: var(--sp3);
  padding-bottom: var(--sp3);
}
.version {
  font-weight: 700;
  font-size: 16px;
}
.hint {
  color: var(--text-dim);
  font-size: 13px;
}
.notes {
  white-space: pre-wrap;
  font-size: 13.5px;
  max-height: 30vh;
  overflow-y: auto;
}
.error {
  color: var(--danger);
  font-size: 14px;
}
.applied {
  color: var(--blue-hi);
  font-weight: 700;
}
.bar {
  height: 10px;
  border-radius: 999px;
  background: var(--surface-2);
  overflow: hidden;
}
.bar-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--blue);
  transition: width 0.2s linear;
}
.bar-fill.indeterminate {
  opacity: 0.6;
  animation: update-pulse 1.2s ease-in-out infinite;
}
@keyframes update-pulse {
  50% {
    opacity: 0.25;
  }
}
@media (prefers-reduced-motion: reduce) {
  .bar-fill,
  .bar-fill.indeterminate {
    transition: none;
    animation: none;
  }
}
.actions {
  display: flex;
  gap: var(--sp2);
  justify-content: flex-end;
  flex-wrap: wrap;
}
</style>
