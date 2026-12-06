<script setup lang="ts">
/**
 * Native-only server-connection gate, wrapping AuthGate.vue in App.vue (must resolve before
 * AuthGate can call anything, since apiBase() reads the URL this screen collects). No-op
 * passthrough on web/PWA: same-origin already gives the right server, nothing to ask.
 *
 * A saved http address of another machine brings the gate back, because the app cannot reach it
 * (lib/serverSecurity.ts). The address stays stored until an https one is verified.
 *
 * Trusts a previously-saved URL without re-verifying it on every launch (same model as Home
 * Assistant/Jellyfin's own server pickers): AuthGate.vue's existing "offline" fallback already
 * covers "the saved server can't be reached right now" once past this gate.
 */
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { isNative } from "../../lib/platform";
import { normalizeServerUrl, useServerConnection } from "../../composables/useServerConnection";
import { isInsecureUrl } from "../../lib/serverSecurity";
import Button from "../base/Button.vue";

const { t } = useI18n();
const native = isNative();
const { serverUrl, checking, error, verifyAndSave } = useServerConnection();
const input = ref("");

const savedInsecure = computed(() => isInsecureUrl(serverUrl.value));
const inputInsecure = computed(() => isInsecureUrl(normalizeServerUrl(input.value) ?? ""));
const canConnect = computed(() => !checking.value && !!input.value.trim() && !inputInsecure.value);

function connect() {
  if (canConnect.value) void verifyAndSave(input.value);
}
</script>

<template>
  <div v-if="native && (!serverUrl || savedInsecure)" class="gate">
    <div class="card surface-hybrid">
      <h1>Liftr</h1>
      <p v-if="savedInsecure" class="notice" role="alert" data-saved-insecure>
        {{ t("shell.serverGate.savedHttp", { url: serverUrl }) }}
      </p>
      <p v-else>{{ t("shell.serverGate.prompt") }}</p>
      <input
        v-model="input"
        type="text"
        :placeholder="t('shell.serverGate.placeholder')"
        :aria-label="t('profile.accountApp.server.addressAriaLabel')"
        autocapitalize="off"
        autocorrect="off"
        spellcheck="false"
        @keyup.enter="connect"
      />
      <p v-if="inputInsecure" class="error" role="alert" data-insecure>{{ t("serverConnection.httpsRequired") }}</p>
      <p v-else-if="error" class="error">{{ error }}</p>
      <Button size="lg" block :disabled="!canConnect" @click="connect">
        {{ checking ? t("shell.serverGate.connecting") : t("shell.serverGate.connect") }}
      </Button>
    </div>
  </div>
  <slot v-else />
</template>

<style scoped>
/* Same look as AuthGate.vue's own gate/card: see that file's comments for why .surface-hybrid
   (not an opaque fill) and no background on .gate itself: this is the very first screen a native
   install shows, so it needs to let tokens.css's body::before cosmic sweep show through too. */
/* body does not scroll (Ionic's structure.css), so the gate does. The auto margins of .card centre
   it, and a card taller than the screen still starts at the top. */
.gate {
  height: 100vh;
  height: 100dvh;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  padding: var(--sp4) 0;
}
.card {
  border-radius: var(--r-xl);
  padding: var(--sp8);
  width: min(320px, 100% - 2 * var(--sp4));
  margin: auto;
  flex-shrink: 0;
  text-align: center;
}
.card h1 {
  font-size: 22px;
  margin-bottom: var(--sp2);
}
.card p {
  color: var(--dim);
  font-size: 13px;
  margin-bottom: var(--sp4);
}
.card input[type="text"] {
  width: 100%;
  padding: 12px 14px;
  border-radius: var(--r-md);
  background: var(--surface-3);
  border: 1px solid var(--line);
  color: var(--text);
  font-size: 14px;
  margin-bottom: var(--sp3);
}
/* .card p sets the dim colour, so these need the higher specificity. */
.card .error {
  color: var(--danger);
  margin-bottom: var(--sp2);
}
.card .notice {
  color: var(--text);
  text-align: left;
  overflow-wrap: anywhere;
}
</style>
