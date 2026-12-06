<script setup lang="ts">
/**
 * Offers to take up an unsaved live run again, after an app restart or a closed run screen. The
 * run screen is loaded on demand, so that this prompt keeps the map out of the first bundle.
 */
import { formatDateTimeStyle } from "../../lib/format";
import { computed, defineAsyncComponent, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { useRouter } from "vue-router";
import Button from "../base/Button.vue";
import IconButton from "../patterns/IconButton.vue";
import { useLiveRunRecovery } from "../../composables/useLiveRunRecovery";

// A deploy or an app update can remove the chunk under a running page (lib/chunkReload.ts covers
// routes only). Without a reload, "Open" would then do nothing.
const LiveRunScreen = defineAsyncComponent(() =>
  import("./LiveRunScreen.vue").catch((err) => {
    window.location.reload();
    throw err;
  }),
);

const { t } = useI18n();
const router = useRouter();
const { unsaved, refresh } = useLiveRunRecovery();

const open = ref(false);
/** "Later" hides the prompt for this run until the app starts again. */
const postponed = ref<string | null>(null);
const prompt = computed(() => (unsaved.value?.session.clientId === postponed.value ? null : unsaved.value));

const message = computed(() => {
  if (!prompt.value) return "";
  if (prompt.value.recording) return t("run.recovery.recording");
  const date = formatDateTimeStyle(prompt.value.session.startedAtMs, "short", "short");
  return t("run.recovery.unsaved", { date });
});

onMounted(() => void refresh());

function onFinished() {
  open.value = false;
  void router.push("/runs");
}
</script>

<template>
  <div v-if="prompt && !open" class="recovery panel" role="status">
    <span>{{ message }}</span>
    <Button @click="open = true">{{ t("run.recovery.open") }}</Button>
    <IconButton
      icon="close"
      :label="t('patterns.sheetModal.closeAriaLabel')"
      variant="close"
      @click="postponed = prompt.session.clientId"
    />
  </div>
  <LiveRunScreen v-if="open" restore-only @close="open = false" @finished="onFinished" />
</template>

<style scoped>
/* Below the page header, not above the tab bar: the bottom of a page holds its start buttons. */
.recovery {
  position: fixed;
  left: var(--sp3);
  right: var(--sp3);
  top: calc(env(safe-area-inset-top, 0px) + 60px);
  z-index: 8;
  display: flex;
  align-items: center;
  gap: var(--sp3);
  padding: var(--sp3);
  background: var(--surface-2);
  font-size: 13.5px;
}
.recovery span {
  flex: 1;
  min-width: 0;
}
@media (min-width: 900px) {
  .recovery {
    left: auto;
    right: var(--sp5);
    max-width: 420px;
  }
}
</style>
