// Must run before ./router, and therefore be imported before it: see devAutoLogin.ts's own doc comment.
import "./lib/devAutoLogin";

import { IonicVue } from "@ionic/vue";
import { createPinia } from "pinia";
import { createApp } from "vue";
import App from "./App.vue";
import { useLiveRunRecovery } from "./composables/useLiveRunRecovery";
import { installRecorderStopOnSessionEnd } from "./lib/liveRunLifecycle";
import { installNativeCleanupOnSessionEnd } from "./lib/sessionCleanup";
import { i18n } from "./i18n";
import { router } from "./router";
import { applyLocale, getStoredLocale } from "./stores/localeStore";
import { applyTheme, getStoredTheme } from "./stores/themeStore";
import { useSyncStore } from "./stores/syncStore";

// Ionic's structural/typography CSS only, deliberately not its color/palette CSS, since
// tokens.css (ported verbatim from the mockup) stays the single source of truth for the
// visual design. Ionic is themed to it (see styles/ionic-theme.css), not the other way round.
import "@ionic/vue/css/core.css";
import "@ionic/vue/css/normalize.css";
import "@ionic/vue/css/structure.css";
import "@ionic/vue/css/typography.css";
import "@ionic/vue/css/padding.css";
import "./styles/tokens.css";
import "./styles/motion.css";
import "./styles/ionic-theme.css";
import "./styles/list-card.css";
import "./styles/rank-card.css";

// Sets both `data-theme` and the theme-color meta tag (see themeStore.ts's applyTheme) before
// first paint, so boot-time theme resolution (OS preference or a stored user choice) is reflected
// in the browser/OS chrome color from the very first frame, not just on a later explicit toggle.
applyTheme(getStoredTheme());
applyLocale(getStoredLocale());

installRecorderStopOnSessionEnd();
installNativeCleanupOnSessionEnd();

const app = createApp(App);
const pinia = createPinia();
app.use(IonicVue).use(pinia).use(router).use(i18n).mount("#app");

// starts flushing the offline write queue as soon as we're online
useSyncStore(pinia).startAutoFlush();

// scripts/dev-up.mjs prints a URL with ?devQueue=1: the unsent entries exist only in the browser,
// so the server seed cannot create them. The same holds for an unsaved live run (?devLiveRun=1),
// which must be stored before the app looks for one.
if (import.meta.env.DEV && new URLSearchParams(window.location.search).has("devLiveRun")) {
  void import("./lib/devSeedQueue").then(async ({ seedDevLiveRun }) => {
    await seedDevLiveRun();
    await useLiveRunRecovery().refresh();
  });
}
if (import.meta.env.DEV && new URLSearchParams(window.location.search).has("devQueue")) {
  void import("./lib/devSeedQueue").then(async ({ seedDevQueue }) => {
    await seedDevQueue();
    await useSyncStore(pinia).flushAfterCurrent();
  });
}
