<script setup lang="ts">
/**
 * Auth entry screen. Blocks the app behind one of three states depending on server/URL state:
 * setup (fresh install, no owner password yet), join (URL carries `?invite=CODE`), or login
 * (default). All three exchange credentials for a bearer token via `startSession`, then flush the
 * offline queue. A session that ends during use brings the login form back.
 */
import { computed, onMounted, onUnmounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { ApiError, api, getToken, onSessionExpired } from "../../lib/api";
import { currentScope, refreshOwner, startSession } from "../../lib/ownerScope";
import { isInsecurePage } from "../../lib/serverSecurity";
import { useActiveWorkoutStore } from "../../stores/activeWorkoutStore";
import { useSyncStore } from "../../stores/syncStore";
import AppIcon from "../base/AppIcon.vue";
import Button from "../base/Button.vue";

type Status = "checking" | "ok" | "setup" | "join" | "login" | "offline";

const emit = defineEmits<{ authenticated: [] }>();
const { t } = useI18n();
const insecurePage = isInsecurePage();

const status = ref<Status>("checking");
const username = ref("");
const password = ref("");
const inviteCode = ref("");
const setupCode = ref("");
const submitting = ref(false);
const error = ref<string | null>(null);
const passwordVisible = ref(false);

function getInviteCodeFromUrl(): string | null {
  return new URLSearchParams(window.location.search).get("invite");
}

/**
 * Names the rejections the user can act on: a busy server (retry soon), a spent login limit
 * (wait), a wrong setup code, and `password_too_common`. Every other failure (bad invite code,
 * taken username, plain validation failures) falls through to `fallback`.
 */
function describeAuthError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    if (err.code === "server_busy") return t("profile.errors.serverBusy");
    if (err.status === 429) return t("profile.errors.tooManyAttempts");
    if (err.code === "invalid_setup_code") return t("shell.authGate.invalidSetupCode");
    if (err.status === 400 && err.code === "password_too_common") {
      return t("profile.errors.passwordTooWeak");
    }
  }
  return fallback;
}

const sync = useSyncStore();
const activeWorkout = useActiveWorkoutStore();
/** The scope whose data the app can hold in memory. */
let shownScope = currentScope();

/** This component stays mounted: the next person must not find the password in the form. */
function clearCredentials() {
  password.value = "";
  setupCode.value = "";
  passwordVisible.value = false;
  error.value = null;
}

function showLogin() {
  inviteCode.value = getInviteCodeFromUrl() ?? "";
  status.value = inviteCode.value ? "join" : "login";
}

/** False if the page reloads instead. */
function enterApp(): boolean {
  const scope = currentScope();
  // Another user: only a reload surely drops the previous user's data from memory.
  if (shownScope && scope && scope !== shownScope) {
    window.location.reload();
    return false;
  }
  shownScope = scope || shownScope;
  status.value = "ok";
  void sync.flush();
  return true;
}

onUnmounted(
  onSessionExpired(() => {
    activeWorkout.endSession();
    if (status.value === "checking" || status.value === "ok" || status.value === "offline") {
      clearCredentials();
      status.value = "login";
    }
  }),
);

async function check() {
  status.value = "checking";
  try {
    const { needsSetup } = await api.get<{ needsSetup: boolean }>("/api/auth/status");
    if (needsSetup) {
      status.value = "setup";
      return;
    }
    // /api/health is intentionally public (see app.ts) and would succeed with no token: check an
    // authenticated route instead, so an owner already existing on the server doesn't skip login.
    const scopeKnown = currentScope() !== "";
    await refreshOwner();
    // A scope that becomes known only now (first start after an update) lets the stores keep
    // offline copies: they load once more.
    if (enterApp() && !scopeKnown && currentScope()) emit("authenticated");
  } catch (err) {
    if ((err instanceof ApiError && err.status === 401) || !getToken()) {
      showLogin();
    } else {
      // Offline with a session: let the app through; the PWA shell + cached catalog still work,
      // and API calls retry once online.
      status.value = "offline";
    }
  }
}

onMounted(check);

async function signIn(path: string, body: unknown, fallbackKey: string) {
  submitting.value = true;
  error.value = null;
  try {
    let token: string;
    try {
      ({ token } = await api.post<{ token: string }>(path, body));
    } catch (err) {
      error.value = describeAuthError(err, t(fallbackKey));
      return;
    }
    try {
      await startSession(token);
    } catch {
      // The account exists now, so setup and join cannot be repeated: only a login can.
      status.value = "login";
      error.value = t("shell.authGate.loginFailed");
      return;
    }
    clearCredentials();
    if (enterApp()) emit("authenticated");
  } finally {
    submitting.value = false;
  }
}

function submitSetup() {
  return signIn(
    "/api/auth/setup",
    { password: password.value, setupCode: setupCode.value.trim() },
    "shell.authGate.setupFailed",
  );
}

function submitLogin() {
  return signIn(
    "/api/auth/login",
    { username: username.value.trim().toLowerCase(), password: password.value },
    "shell.authGate.loginFailed",
  );
}

function submitJoin() {
  return signIn(
    "/api/auth/register",
    { code: inviteCode.value.trim().toUpperCase(), username: username.value.trim().toLowerCase(), password: password.value },
    "shell.authGate.joinFailed",
  );
}

const canSubmit = computed(
  () =>
    !submitting.value &&
    !!password.value.trim() &&
    (status.value === "setup" ? !!setupCode.value.trim() : !!username.value.trim()) &&
    (status.value !== "join" || !!inviteCode.value.trim()),
);

function submit() {
  if (!canSubmit.value) return;
  if (status.value === "setup") return submitSetup();
  if (status.value === "join") return submitJoin();
  return submitLogin();
}
</script>

<template>
  <div v-if="status === 'setup' || status === 'login' || status === 'join'" class="gate">
    <div class="card surface-hybrid">
      <h1>Liftr</h1>
      <p v-if="status === 'setup'">{{ t("shell.authGate.setupIntro") }}</p>
      <p v-else-if="status === 'join'">{{ t("shell.authGate.joinIntro") }}</p>
      <p v-else>{{ t("shell.authGate.loginIntro") }}</p>
      <p v-if="insecurePage" class="insecure" role="alert" data-insecure>{{ t("shell.insecureConnection") }}</p>

      <template v-if="status === 'setup'">
        <input
          v-model="setupCode"
          type="text"
          :placeholder="t('shell.authGate.setupCodePlaceholder')"
          :aria-label="t('shell.authGate.setupCodePlaceholder')"
          aria-describedby="setup-code-hint"
          autocomplete="off"
          autocapitalize="characters"
          spellcheck="false"
        />
        <p id="setup-code-hint" class="field-hint">
          {{ t("shell.authGate.setupCodeHint") }} <code>docker compose logs liftr</code>
        </p>
      </template>
      <input
        v-if="status === 'join'"
        v-model="inviteCode"
        type="text"
        :placeholder="t('shell.authGate.inviteCodePlaceholder')"
        :aria-label="t('shell.authGate.inviteCodePlaceholder')"
      />
      <input
        v-if="status !== 'setup'"
        v-model="username"
        type="text"
        :placeholder="t('shell.authGate.usernamePlaceholder')"
        :aria-label="t('shell.authGate.usernamePlaceholder')"
        autocomplete="username"
      />
      <div class="password-row">
        <input
          v-model="password"
          :type="passwordVisible ? 'text' : 'password'"
          :placeholder="t('shell.authGate.passwordPlaceholder')"
          :aria-label="t('shell.authGate.passwordPlaceholder')"
          autocomplete="current-password"
          @keyup.enter="submit"
        />
        <Button
          variant="secondary"
          :aria-label="passwordVisible ? t('shell.authGate.hidePassword') : t('shell.authGate.showPassword')"
          @click="passwordVisible = !passwordVisible"
        >
          <AppIcon :name="passwordVisible ? 'eye-off' : 'eye'" />
        </Button>
      </div>
      <p v-if="error" class="error">{{ error }}</p>
      <Button
        size="lg"
        block
        :disabled="!canSubmit"
        @click="submit"
      >
        {{
          submitting
            ? t("shell.authGate.submitting")
            : status === "setup"
              ? t("shell.authGate.submitSetup")
              : status === "join"
                ? t("shell.authGate.submitJoin")
                : t("shell.authGate.submitLogin")
        }}
      </Button>
      <p v-if="status === 'login'" class="hint">
        {{ t("shell.authGate.forgotPasswordHint") }}
      </p>
    </div>
  </div>
  <slot v-else />
</template>

<style scoped>
/* No background here: an opaque fill would sit in front of tokens.css's body::before cosmic
   sweep, which paints behind body's children and gets hidden by any opaque child on top of it:
   this is the first screen a locked-down server shows, so it needs to let the sweep show through
   like every other screen. */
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
/* .surface-hybrid (tokens.css) instead of a flat --surface-2 fill + --line border, so this card
   reads as a translucent object floating over the sweep instead of an opaque box painted over it. */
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
  margin-bottom: var(--sp2);
}
.card .field-hint {
  margin: 0 0 var(--sp3);
  color: var(--faint);
  font-size: 12px;
  text-align: left;
}
.field-hint code {
  display: block;
}
.password-row {
  display: flex;
  gap: var(--sp2);
  margin-bottom: var(--sp3);
}
.password-row input {
  flex: 1;
  min-width: 0;
  padding: 12px 14px;
  border-radius: var(--r-md);
  background: var(--surface-3);
  border: 1px solid var(--line);
  color: var(--text);
  font-size: 14px;
}
.error {
  color: var(--danger);
}
.card .insecure {
  color: var(--danger);
  text-align: left;
}
.hint {
  margin: var(--sp3) 0 0;
  color: var(--faint);
  font-size: 12px;
}
</style>
