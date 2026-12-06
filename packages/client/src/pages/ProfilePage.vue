<script setup lang="ts">
// Profil & Einstellungen. Bodyweight log lives here: enough to close the rank-engine's
// hardcoded-75kg fallback gap. Account login/logout now happens via AuthGate's setup/login/join
// forms and the member management below: no more raw token entry.
// Split into composables (each owns its own loading/error state) since this page used to mix
// six+ unrelated concerns directly in its script setup: see composables/use{ProfileForm,
// GymSetup,HealthConnectImport,DataExport}.ts.
import { formatDateShort, formatDecimal, formatNumber } from "../lib/format";
import BasePage from "../components/patterns/BasePage.vue";
import { computed, nextTick, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { useRoute } from "vue-router";
import BodyweightTrend from "../components/overview/BodyweightTrend.vue";
import CollapsibleCard from "../components/patterns/CollapsibleCard.vue";
import StatTile from "../components/patterns/StatTile.vue";
import Button from "../components/base/Button.vue";
import Chip from "../components/base/Chip.vue";
import Input from "../components/base/Input.vue";
import FormField from "../components/patterns/FormField.vue";
import ListRow from "../components/patterns/ListRow.vue";
import { useAppUpdate } from "../composables/useAppUpdate";
import { useAppUpdateFlow } from "../composables/useAppUpdateFlow";
import { useThirdPartyRequests } from "../composables/useThirdPartyRequests";
import { useConfirmTap } from "../composables/useConfirmTap";
import { useDataExport } from "../composables/useDataExport";
import { useGymSetup, PLATE_SIZES_KG, supportEquipmentSlugs } from "../composables/useGymSetup";
import { useHealthConnectImport } from "../composables/useHealthConnectImport";
import { useProfileForm } from "../composables/useProfileForm";
import { checkVersionMismatch, useServerConnection, useServerVersionInfo } from "../composables/useServerConnection";
import { useToast } from "../composables/useToast";
import { equipmentLabel, EQUIPMENT_SLUGS, supportEquipmentLabel } from "../lib/equipmentIcons";
import { ApiError } from "../lib/api";
import { isAndroid, isNative } from "../lib/platform";
import { isInsecurePage } from "../lib/serverSecurity";
import { countNeedingAttention } from "../lib/syncQueue";
import { hasUnsavedRun } from "../lib/liveRunLifecycle";
import { useSyncStore } from "../stores/syncStore";
import {
  changeDisplayName,
  changePassword,
  changeUsername,
  createInvite,
  deleteMyAccount,
  getMe,
  listMembers,
  listSessions,
  logout,
  removeMember,
  revokeOtherSessions,
  revokeSession,
  type Me,
  type Member,
  type Session,
} from "../services/authService";
import { useBodyweightStore } from "../stores/bodyweightStore";
import { LOCALES, useLocaleStore, type Locale } from "../stores/localeStore";
import { useSettingsStore } from "../stores/settingsStore";
import { useThemeStore } from "../stores/themeStore";
import { useXpStore } from "../stores/xpStore";

const route = useRoute();
const { t } = useI18n();
const accountAppCardOpen = ref(false);

const bodyweight = useBodyweightStore();
const theme = useThemeStore();
const locale = useLocaleStore();
// Language names are shown as their own endonym ("Deutsch"/"English") regardless of the active
// UI locale: the universal convention for a language picker, not something to translate.
const localeLabel: Record<Locale, string> = { de: "Deutsch", en: "English" };
const xp = useXpStore();
const settingsStore = useSettingsStore();
const weightInput = ref("");
const saving = ref(false);

const { sex, birthYearInput, experienceLevel, workoutsPerWeek, profileSaving, saveProfileCard } = useProfileForm(settingsStore);
const {
  equipment,
  equipmentSaving,
  toggleEquipment,
  barLabel,
  ownedBarTypes,
  gymSaving,
  plateCount,
  adjustPlateCount,
  barWeight,
  adjustBarWeight,
  saveEquipmentAndGymCard,
} = useGymSetup(settingsStore);
const {
  healthConnectStatus,
  healthConnectBusy,
  healthConnectAvailable,
  healthConnectConnected,
  connectHealthConnect,
} = useHealthConnectImport();
const { exporting, exportError, exportData } = useDataExport();

// Native-only: the web build always talks to whatever origin it's served from, no server
// concept to show/change here. See ServerGate.vue for the first-launch counterpart of this flow.
const isNativePlatform = isNative();
const insecurePage = isInsecurePage();
const { serverUrl, checking: serverChecking, error: serverError, verifyAndSave: verifyAndSaveServer } = useServerConnection();
const { serverVersion, versionMismatch } = useServerVersionInfo();
const editingServer = ref(false);
const serverInput = ref("");

const sync = useSyncStore();

/** Entries of this account that only this device holds. 0 if the queue cannot be read. */
async function countUnsent(): Promise<number> {
  try {
    await sync.refreshPendingCount();
    return sync.pendingCount;
  } catch {
    return 0;
  }
}

const unsentOnServerChange = ref(0);

const syncAttention = ref(0);

async function startEditingServer() {
  serverInput.value = serverUrl.value;
  editingServer.value = true;
  unsentOnServerChange.value = await countUnsent();
}

async function saveServer() {
  if (await verifyAndSaveServer(serverInput.value)) {
    // Every store/composable already reads apiBase() fresh per-request, but reloading is the
    // simplest way to guarantee nothing in memory (already-fetched stores, in-flight requests)
    // is left pointing at the old server.
    window.location.reload();
  }
}

// Android-only: the update is an APK asset, meaningless on iOS/web. App.vue already runs one
// check on launch (silently); this page's own effectively re-checks on open too (shared module
// state, see useAppUpdate.ts's header comment) so the section is never stuck showing a stale
// "no update" from before a release went out mid-session.
const isAndroidPlatform = isAndroid();
const { updateCheckEnabled, mapTilesEnabled } = useThirdPartyRequests();
const {
  currentVersion: appVersion,
  latestVersion: appLatestVersion,
  updateAvailable: appUpdateAvailable,
  checking: appUpdateChecking,
  error: appUpdateError,
  lastChecked: appUpdateLastChecked,
  check: checkForAppUpdate,
} = useAppUpdate();
const appUpdateFlow = useAppUpdateFlow();
/** The card opens the update sheet; the steps run there. */
function openAppUpdateSheet() {
  appUpdateFlow.openSheet();
}

/** The manual "Nach Updates suchen" button always needs *some* visible reaction to a tap: the
 *  automatic on-launch check (App.vue) usually already settled `updateAvailable`/`error` before
 *  the user gets here, so re-running check() alone can look like a dead button when it finds
 *  nothing new. A toast makes every tap visibly do something regardless of the outcome. */
async function checkForAppUpdateManually() {
  if (!updateCheckEnabled.value) return;
  await checkForAppUpdate();
  appUpdateFlow.refreshAvailability();
  if (!appUpdateAvailable.value && !appUpdateError.value) {
    useToast().toast(t("profile.update.upToDate"));
  }
}

const serverVersionLine = computed(
  () =>
    `${t("profile.accountApp.server.versionPrefix")}${serverVersion.value}${
      appVersion.value ? t("profile.accountApp.server.appVersionSuffix", { version: appVersion.value }) : ""
    }`,
);

const diagnosticsHint = computed(
  () =>
    `${t("profile.diagnostics.syncLog")}${me.value?.role === "owner" ? t("profile.diagnostics.andServerErrors") : ""}${t(
      "profile.diagnostics.hintRest",
    )}`,
);

const me = ref<Me | null>(null);
const members = ref<Member[]>([]);
const inviteCode = ref<string | null>(null);
const inviteBusy = ref(false);

async function generateInvite() {
  inviteBusy.value = true;
  try {
    const invite = await createInvite();
    inviteCode.value = invite.code;
  } finally {
    inviteBusy.value = false;
  }
}

async function removeMemberAndRefresh(id: string) {
  await removeMember(id);
  members.value = await listMembers();
}

/** Same shape as AuthGate.vue's `describeAuthError`: a 401 here means "wrong current password"
 *  rather than "not logged in" (the app-wide auth hook already let the request through), so it
 *  gets its own message per call site instead of AuthGate's generic one. */
function describeCredentialError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    if (err.code === "server_busy") return t("profile.errors.serverBusy");
    if (err.status === 429) return t("profile.errors.tooManyAttempts");
    if (err.status === 409) return t("profile.errors.usernameTaken");
    if (err.status === 400 && err.code === "password_too_common") {
      return t("profile.errors.passwordTooWeak");
    }
  }
  return fallback;
}

const displayNameInput = ref("");
const displayNameSaving = ref(false);
const displayNameError = ref<string | null>(null);
const displayNameSuccess = ref(false);

async function saveDisplayName() {
  const name = displayNameInput.value.trim();
  if (!name || !me.value) return;
  displayNameSaving.value = true;
  displayNameError.value = null;
  displayNameSuccess.value = false;
  try {
    me.value = await changeDisplayName(name);
    displayNameSuccess.value = true;
  } catch (err) {
    displayNameError.value = describeCredentialError(err, t("profile.errors.displayNameChangeFailed"));
  } finally {
    displayNameSaving.value = false;
  }
}

const usernameInput = ref("");
const usernameCurrentPassword = ref("");
const usernameSaving = ref(false);
const usernameError = ref<string | null>(null);
const usernameSuccess = ref(false);

async function saveUsername() {
  const username = usernameInput.value.trim().toLowerCase();
  if (!username || !usernameCurrentPassword.value || !me.value) return;
  usernameSaving.value = true;
  usernameError.value = null;
  usernameSuccess.value = false;
  try {
    me.value = await changeUsername(usernameCurrentPassword.value, username);
    usernameCurrentPassword.value = "";
    usernameSuccess.value = true;
  } catch (err) {
    usernameError.value = describeCredentialError(err, t("profile.errors.wrongPassword"));
  } finally {
    usernameSaving.value = false;
  }
}

const currentPasswordInput = ref("");
const newPasswordInput = ref("");
const passwordSaving = ref(false);
const passwordError = ref<string | null>(null);
const passwordSuccess = ref(false);

async function savePassword() {
  if (!currentPasswordInput.value || !newPasswordInput.value) return;
  passwordSaving.value = true;
  passwordError.value = null;
  passwordSuccess.value = false;
  try {
    await changePassword(currentPasswordInput.value, newPasswordInput.value);
    currentPasswordInput.value = "";
    newPasswordInput.value = "";
    passwordSuccess.value = true;
  } catch (err) {
    passwordError.value = describeCredentialError(err, t("profile.errors.wrongPassword"));
  } finally {
    passwordSaving.value = false;
  }
}

const sessions = ref<Session[]>([]);
const sessionsLoading = ref(false);
const revokingSessionId = ref<string | null>(null);

/** Composes the session-list device string from the server's structured `{os, browser}` (see
 *  server/lib/deviceLabel.ts): `null` means no User-Agent was recorded; a present-but-unknown
 *  `os`/`browser` field falls back to `profile.sessions.unknown` per field, same granularity the
 *  server used to bake into its own German sentence. */
function deviceLabel(device: Session["device"]): string {
  if (!device) return t("profile.sessions.unknownDevice");
  return t("profile.sessions.deviceLabel", {
    browser: device.browser ?? t("profile.sessions.unknown"),
    os: device.os ?? t("profile.sessions.unknown"),
  });
}

async function loadSessions() {
  sessionsLoading.value = true;
  try {
    sessions.value = await listSessions();
  } finally {
    sessionsLoading.value = false;
  }
}

async function revokeOneSession(id: string) {
  revokingSessionId.value = id;
  try {
    await revokeSession(id);
    sessions.value = sessions.value.filter((s) => s.id !== id);
  } finally {
    revokingSessionId.value = null;
  }
}

const revokingOthers = ref(false);
const { trigger: triggerRevokeOthers, isArmed: isRevokeOthersArmed } = useConfirmTap(async () => {
  revokingOthers.value = true;
  try {
    await revokeOtherSessions();
    sessions.value = sessions.value.filter((s) => s.current);
  } finally {
    revokingOthers.value = false;
  }
});

/** Set by the first tap if entries are unsent or a live run is unsaved: the second tap logs out. */
const unsentOnLogout = ref(0);
const unsavedRunOnLogout = ref(false);
const logoutWarned = computed(() => unsentOnLogout.value > 0 || unsavedRunOnLogout.value);

function stayLoggedIn() {
  unsentOnLogout.value = 0;
  unsavedRunOnLogout.value = false;
}

async function handleLogout() {
  if (!logoutWarned.value) {
    unsentOnLogout.value = await countUnsent();
    unsavedRunOnLogout.value = await hasUnsavedRun().catch(() => false);
    if (logoutWarned.value) return;
  }
  await logout();
  window.location.reload();
}

const deletingAccount = ref(false);
const { trigger: triggerDeleteAccount, isArmed: isDeleteAccountArmed } = useConfirmTap(async () => {
  deletingAccount.value = true;
  try {
    await deleteMyAccount();
    window.location.reload();
  } finally {
    deletingAccount.value = false;
  }
});

onMounted(async () => {
  countNeedingAttention().then(
    (count) => (syncAttention.value = count),
    () => {},
  );
  void bodyweight.load();
  if (!settingsStore.profileLoaded) void settingsStore.load();
  try {
    me.value = await getMe();
    displayNameInput.value = me.value.name;
    usernameInput.value = me.value.username;
    if (me.value.role === "owner") {
      members.value = await listMembers();
    }
  } catch (err) {
    // The account data has no offline copy: its cards stay empty.
    console.warn("loading the account failed", err);
  }
  void loadSessions();
  if (isAndroidPlatform) void checkForAppUpdate().then(appUpdateFlow.refreshAvailability);
  if (isNativePlatform) void checkVersionMismatch();

  // Lets a toast/notification elsewhere ("Update verfügbar: siehe Profil") link straight to
  // the section it's talking about instead of just naming it and leaving the user to find it.
  if (route.query.focus === "account-app") {
    accountAppCardOpen.value = true;
    await nextTick();
    document.getElementById("account-app-card")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
});

const canSave = computed(() => {
  const v = Number(weightInput.value.replace(",", "."));
  return !Number.isNaN(v) && v > 0 && v < 400;
});

async function saveWeight() {
  if (!canSave.value) return;
  saving.value = true;
  try {
    await bodyweight.log(Number(weightInput.value.replace(",", ".")));
    weightInput.value = "";
  } finally {
    saving.value = false;
  }
}

</script>

<template>
  <BasePage :title="t('profile.title')">
    <div class="profile-content">
    <p v-if="insecurePage" class="insecure-warning" role="alert" data-insecure>{{ t("shell.insecureConnection") }}</p>
    <p style="color: var(--dim)">{{ t("profile.subtitle") }}</p>

    <h2 class="group-header">{{ t("profile.groups.training") }}</h2>

    <section class="card surface-hybrid">
      <h2 class="eyebrow bw-eyebrow">{{ t("profile.bodyweight.title") }}</h2>
      <p class="hint">{{ t("profile.bodyweight.hint") }}</p>
      <div class="bw-row">
        <Input
          v-model="weightInput"
          type="text"
          inputmode="decimal"
          :placeholder="t('profile.bodyweight.placeholder')"
          :aria-label="t('profile.bodyweight.ariaLabel')"
        />
        <span class="unit">kg</span>
        <Button :disabled="!canSave || saving" @click="saveWeight">{{ t("common.save") }}</Button>
      </div>
      <p v-if="bodyweight.latest" class="current">
        {{ t("profile.bodyweight.current") }} <b class="tnum">{{ formatDecimal(bodyweight.latest.weightKg) }} kg</b> ({{ formatDateShort(`${bodyweight.latest.date}T12:00:00`) }})
      </p>
      <p v-else class="current" style="color: var(--faint)">
        {{ t("profile.bodyweight.noEntry") }}
      </p>
      <BodyweightTrend v-if="bodyweight.entries.length > 1" :entries="bodyweight.entries" />
    </section>

    <section class="card surface-hybrid">
      <CollapsibleCard :title="t('profile.trainingProfile.title')">
        <p class="hint">{{ t("profile.trainingProfile.hint") }}</p>
        <FormField :label="t('profile.trainingProfile.sex.label')" class="profile-field">
          <div class="chip-row">
            <button class="chip" :class="{ active: sex === 'male' }" @click="sex = 'male'">{{ t("profile.trainingProfile.sex.male") }}</button>
            <button class="chip" :class="{ active: sex === 'female' }" @click="sex = 'female'">{{ t("profile.trainingProfile.sex.female") }}</button>
          </div>
        </FormField>
        <FormField :label="t('profile.trainingProfile.birthYear.label')" class="profile-field">
          <Input v-model="birthYearInput" class="profile-input" type="text" inputmode="numeric" :placeholder="t('profile.trainingProfile.birthYear.placeholder')" />
        </FormField>
        <FormField :label="t('profile.trainingProfile.experience.label')" class="profile-field">
          <div class="chip-row">
            <button class="chip" :class="{ active: experienceLevel === 'beginner' }" @click="experienceLevel = 'beginner'">{{ t("profile.trainingProfile.experience.beginner") }}</button>
            <button class="chip" :class="{ active: experienceLevel === 'intermediate' }" @click="experienceLevel = 'intermediate'">{{ t("profile.trainingProfile.experience.intermediate") }}</button>
            <button class="chip" :class="{ active: experienceLevel === 'advanced' }" @click="experienceLevel = 'advanced'">{{ t("profile.trainingProfile.experience.advanced") }}</button>
          </div>
        </FormField>
        <FormField :label="t('profile.trainingProfile.workoutsPerWeek.label')" class="profile-field">
          <div class="stepper-row">
            <button type="button" :aria-label="t('profile.trainingProfile.workoutsPerWeek.decrease')" @click="workoutsPerWeek = Math.max(1, workoutsPerWeek - 1)">−</button>
            <span class="tnum">{{ workoutsPerWeek }}</span>
            <button type="button" :aria-label="t('profile.trainingProfile.workoutsPerWeek.increase')" @click="workoutsPerWeek = Math.min(14, workoutsPerWeek + 1)">+</button>
          </div>
        </FormField>
        <Button class="profile-save" :disabled="profileSaving" @click="saveProfileCard">
          {{ profileSaving ? t("common.savingEllipsis") : t("common.save") }}
        </Button>
      </CollapsibleCard>
    </section>

    <section class="card surface-hybrid">
      <CollapsibleCard :title="t('profile.equipment.title')">
        <p class="hint">{{ t("profile.equipment.hint") }}</p>
        <span class="profile-label">{{ t("profile.equipment.gearLabel") }}</span>
        <div class="chip-row wrap">
          <button
            v-for="slug in EQUIPMENT_SLUGS"
            :key="slug"
            class="chip"
            :class="{ active: equipment.has(slug), locked: slug === 'bodyweight' }"
            :aria-disabled="slug === 'bodyweight' ? 'true' : undefined"
            :title="slug === 'bodyweight' ? t('profile.equipment.bodyweightAlwaysActive') : undefined"
            @click="toggleEquipment(slug)"
          >
            {{ equipmentLabel(slug) }}<span v-if="slug === 'bodyweight'" class="lock-mark" aria-hidden="true"> 🔒</span>
          </button>
        </div>
        <span class="profile-label support-label">{{ t("profile.equipment.supportLabel") }}</span>
        <div class="chip-row wrap">
          <button
            v-for="slug in supportEquipmentSlugs"
            :key="slug"
            class="chip"
            :class="{ active: equipment.has(slug) }"
            @click="toggleEquipment(slug)"
          >
            {{ supportEquipmentLabel(slug) }}
          </button>
        </div>

        <template v-if="ownedBarTypes.length > 0">
          <span class="profile-label support-label">{{ t("profile.equipment.barWeightLabel") }}</span>
          <div class="plate-rows">
            <div v-for="type in ownedBarTypes" :key="type" class="plate-row">
              <span>{{ barLabel(type) }}</span>
              <div class="stepper-row">
                <button type="button" :aria-label="t('profile.equipment.decreaseBar', { name: barLabel(type) })" @click="adjustBarWeight(type, -1)">−</button>
                <span class="tnum">{{ barWeight(type) }} kg</span>
                <button type="button" :aria-label="t('profile.equipment.increaseBar', { name: barLabel(type) })" @click="adjustBarWeight(type, 1)">+</button>
              </div>
            </div>
          </div>
          <span class="profile-label support-label">{{ t("profile.equipment.plateSizesLabel") }}</span>
          <div class="plate-rows">
            <div v-for="size in PLATE_SIZES_KG" :key="size" class="plate-row">
              <span class="tnum">{{ size }} kg</span>
              <div class="stepper-row">
                <button type="button" :aria-label="t('profile.equipment.decreasePlates', { size })" @click="adjustPlateCount(size, -1)">−</button>
                <span class="tnum">{{ plateCount(size) }}</span>
                <button type="button" :aria-label="t('profile.equipment.increasePlates', { size })" @click="adjustPlateCount(size, 1)">+</button>
              </div>
            </div>
          </div>
        </template>

        <Button class="profile-save" :disabled="equipmentSaving || gymSaving" @click="saveEquipmentAndGymCard">
          {{ equipmentSaving || gymSaving ? t("common.savingEllipsis") : t("common.save") }}
        </Button>
      </CollapsibleCard>
    </section>

    <h2 class="group-header">{{ t("profile.groups.progress") }}</h2>

    <section class="card surface-hybrid">
      <h2 class="eyebrow">{{ t("profile.xp.title") }}</h2>
      <p class="hint">{{ t("profile.xp.hint") }}</p>
      <div v-if="xp.loaded" class="stat-row">
        <StatTile :value="t('profile.xp.levelValue', { level: xp.level })" :label="t('profile.xp.levelLabel')" />
        <StatTile :value="formatNumber(xp.totalXp)" :label="t('profile.xp.totalLabel')" />
      </div>
      <div class="bw-row">
        <span style="flex: 1">{{ xp.showXp ? t("profile.xp.visible") : t("profile.xp.hidden") }}</span>
        <Button @click="xp.toggleShowXp()">
          {{ xp.showXp ? t("profile.xp.hideAction") : t("profile.xp.showAction") }}
        </Button>
      </div>
    </section>

    <h2 class="group-header">{{ t("profile.groups.appearance") }}</h2>

    <section class="card card--quiet surface-hybrid">
      <h2 class="eyebrow">{{ t("profile.appearance.title") }}</h2>
      <div class="chip-row">
        <button class="chip" :class="{ active: theme.theme === 'dark' }" @click="theme.theme === 'light' && theme.toggle()">{{ t("profile.appearance.dark") }}</button>
        <button class="chip" :class="{ active: theme.theme === 'light' }" @click="theme.theme === 'dark' && theme.toggle()">{{ t("profile.appearance.light") }}</button>
      </div>
      <p class="hint">{{ t("profile.appearance.language") }}</p>
      <div class="chip-row">
        <button
          v-for="code in LOCALES"
          :key="code"
          class="chip"
          :class="{ active: locale.locale === code }"
          @click="locale.setLocale(code)"
        >
          {{ localeLabel[code] }}
        </button>
      </div>
    </section>

    <h2 class="group-header">{{ t("profile.groups.account") }}</h2>

    <section v-if="me?.role === 'owner'" class="card card--quiet surface-hybrid">
      <h2 class="eyebrow">{{ t("profile.members.title") }}</h2>
      <ul v-if="members.length" class="member-list">
        <ListRow v-for="member in members" :key="member.id" as="li" class="member-row">
          <span>{{ member.name }} ({{ member.username }})</span>
          <template v-if="member.role !== 'owner'" #trailing>
            <Button variant="secondary" @click="removeMemberAndRefresh(member.id)">
              {{ t("profile.members.remove") }}
            </Button>
          </template>
        </ListRow>
      </ul>
      <Button :disabled="inviteBusy" @click="generateInvite">
        {{ inviteBusy ? "…" : t("profile.members.invite") }}
      </Button>
      <p v-if="inviteCode" class="invite-code">{{ t("profile.members.inviteCodeLabel") }} <strong>{{ inviteCode }}</strong> {{ t("profile.members.inviteValidity") }}</p>
    </section>

    <section class="card card--quiet surface-hybrid">
      <CollapsibleCard :title="t('profile.credentials.title')">
        <div class="profile-field">
          <span class="profile-label">{{ t("profile.credentials.displayName.label") }}</span>
          <Input v-model="displayNameInput" class="profile-input" type="text" autocomplete="name" />
          <p v-if="displayNameError" class="error">{{ displayNameError }}</p>
          <p v-else-if="displayNameSuccess" class="hint success">{{ t("profile.credentials.displayName.saved") }}</p>
        </div>
        <Button
          class="profile-save"
          :disabled="displayNameSaving || !displayNameInput.trim()"
          @click="saveDisplayName"
        >
          {{ displayNameSaving ? t("common.savingEllipsis") : t("profile.credentials.displayName.save") }}
        </Button>

        <h3 class="eyebrow sub-eyebrow">{{ t("profile.credentials.username.title") }}</h3>
        <FormField :label="t('profile.credentials.username.newLabel')" class="profile-field">
          <Input v-model="usernameInput" class="profile-input" type="text" autocomplete="username" autocapitalize="off" />
        </FormField>
        <FormField :label="t('profile.credentials.currentPasswordLabel')" class="profile-field">
          <Input v-model="usernameCurrentPassword" class="profile-input" type="password" autocomplete="current-password" />
        </FormField>
        <p v-if="usernameError" class="error">{{ usernameError }}</p>
        <p v-else-if="usernameSuccess" class="hint success">{{ t("profile.credentials.username.success") }}</p>
        <Button
          class="profile-save"
          :disabled="usernameSaving || !usernameInput.trim() || !usernameCurrentPassword"
          @click="saveUsername"
        >
          {{ usernameSaving ? t("profile.credentials.changingEllipsis") : t("profile.credentials.username.change") }}
        </Button>

        <h3 class="eyebrow sub-eyebrow">{{ t("profile.credentials.password.title") }}</h3>
        <FormField :label="t('profile.credentials.currentPasswordLabel')" class="profile-field">
          <Input v-model="currentPasswordInput" class="profile-input" type="password" autocomplete="current-password" />
        </FormField>
        <FormField :label="t('profile.credentials.password.newLabel')" class="profile-field">
          <Input v-model="newPasswordInput" class="profile-input" type="password" autocomplete="new-password" />
        </FormField>
        <p v-if="passwordError" class="error">{{ passwordError }}</p>
        <p v-else-if="passwordSuccess" class="hint success">{{ t("profile.credentials.password.success") }}</p>
        <Button
          class="profile-save"
          :disabled="passwordSaving || !currentPasswordInput || !newPasswordInput"
          @click="savePassword"
        >
          {{ passwordSaving ? t("profile.credentials.changingEllipsis") : t("profile.credentials.password.change") }}
        </Button>
      </CollapsibleCard>
    </section>

    <section class="card card--quiet surface-hybrid">
      <CollapsibleCard :title="t('profile.sessions.title')">
        <p v-if="sessionsLoading" class="hint">{{ t("profile.sessions.loading") }}</p>
        <ul v-else class="member-list">
          <ListRow v-for="session in sessions" :key="session.id" as="li" class="member-row">
            <span>
              {{ deviceLabel(session.device) }}
              <Chip v-if="session.current" size="sm" class="session-badge">{{ t("profile.sessions.thisDevice") }}</Chip>
            </span>
            <template v-if="!session.current" #trailing>
              <Button
                variant="secondary"
                :disabled="revokingSessionId === session.id"
                @click="revokeOneSession(session.id)"
              >
                {{ t("profile.sessions.revoke") }}
              </Button>
            </template>
          </ListRow>
        </ul>
        <Button
          v-if="sessions.length > 1"
          variant="secondary"
          block
          class="danger"
          :class="{ confirming: isRevokeOthersArmed() }"
          :disabled="revokingOthers"
          @click="triggerRevokeOthers()"
        >
          {{ revokingOthers ? t("profile.sessions.revokingAll") : isRevokeOthersArmed() ? t("profile.sessions.confirmRevokeAll") : t("profile.sessions.revokeAll") }}
        </Button>
      </CollapsibleCard>
    </section>

    <section id="account-app-card" class="card card--quiet surface-hybrid">
      <CollapsibleCard v-model:open="accountAppCardOpen" :title="t('profile.accountApp.title')">
        <template v-if="isNativePlatform">
          <h3 class="eyebrow sub-eyebrow">{{ t("profile.accountApp.server.title") }}</h3>
          <template v-if="!editingServer">
            <p class="hint">{{ serverUrl }}</p>
            <Button variant="secondary" @click="startEditingServer">{{ t("profile.accountApp.server.change") }}</Button>
          </template>
          <template v-else>
            <Input
              v-model="serverInput"
              class="server-address-input"
              type="text"
              placeholder="liftr.example.com"
              :aria-label="t('profile.accountApp.server.addressAriaLabel')"
              autocapitalize="off"
              autocorrect="off"
              spellcheck="false"
            />
            <p v-if="unsentOnServerChange" class="error">
              {{ t("profile.accountApp.server.changeUnsent", unsentOnServerChange) }}
            </p>
            <p v-if="serverError" class="error">{{ serverError }}</p>
            <div class="server-actions">
              <Button variant="secondary" @click="editingServer = false">{{ t("profile.accountApp.server.cancel") }}</Button>
              <Button :disabled="serverChecking || !serverInput.trim()" @click="saveServer">
                {{ serverChecking ? t("profile.checkingEllipsis") : t("common.save") }}
              </Button>
            </div>
          </template>
          <p v-if="serverVersion" class="hint" :class="{ error: versionMismatch }">
            {{ serverVersionLine }}
          </p>
          <p v-if="versionMismatch" class="error">
            {{ t("profile.accountApp.server.versionMismatch") }}
          </p>
        </template>

        <h3 class="eyebrow sub-eyebrow">{{ t("profile.accountApp.version.title") }}</h3>
        <p class="hint">{{ appVersion ? `v${appVersion}` : "…" }}</p>
        <template v-if="isAndroidPlatform">
          <p v-if="appUpdateAvailable" class="update-line">{{ t("profile.accountApp.update.available", { version: appLatestVersion }) }}</p>
          <p v-else-if="appUpdateError" class="error">{{ appUpdateError }}</p>
          <p v-else-if="appUpdateLastChecked" class="hint">{{ t("profile.update.upToDate") }}</p>
          <p v-if="appUpdateAvailable && !updateCheckEnabled" class="hint">{{ t("update.cardDisabledHint") }}</p>
          <div class="server-actions">
            <Button variant="secondary" :disabled="appUpdateChecking || !updateCheckEnabled" @click="checkForAppUpdateManually">
              {{ appUpdateChecking ? t("profile.checkingEllipsis") : t("profile.accountApp.update.check") }}
            </Button>
            <Button v-if="appUpdateAvailable" :disabled="!updateCheckEnabled" @click="openAppUpdateSheet">
              {{ appUpdateFlow.state.value === "available" ? t("update.cardOpen") : t("update.cardProgress") }}
            </Button>
          </div>
        </template>

        <h3 class="eyebrow sub-eyebrow">{{ t("profile.thirdParty.title") }}</h3>
        <label v-if="isAndroidPlatform" class="switch-row">
          <input v-model="updateCheckEnabled" type="checkbox" />
          <span>{{ t("profile.thirdParty.updateCheck") }}</span>
        </label>
        <p v-if="isAndroidPlatform" class="hint">{{ t("profile.thirdParty.updateCheckHint") }}</p>
        <label class="switch-row">
          <input v-model="mapTilesEnabled" type="checkbox" />
          <span>{{ t("profile.thirdParty.mapTiles") }}</span>
        </label>
        <p class="hint">{{ t("profile.thirdParty.mapTilesHint") }}</p>

        <h3 class="eyebrow sub-eyebrow">{{ t("profile.diagnostics.title") }}</h3>
        <p class="hint">
          {{ diagnosticsHint }}
        </p>
        <Button as="router-link" to="/diagnostics" variant="secondary" block>{{ t("profile.diagnostics.open") }}</Button>

        <template v-if="logoutWarned">
          <p v-if="unsentOnLogout" class="error" role="alert">{{ t("profile.logoutUnsent.warning", unsentOnLogout) }}</p>
          <p v-if="unsavedRunOnLogout" class="error" role="alert">{{ t("profile.logoutUnsent.run") }}</p>
          <Button variant="secondary" block @click="stayLoggedIn">{{ t("profile.logoutUnsent.stay") }}</Button>
        </template>
        <Button variant="secondary" block class="logout-btn" @click="handleLogout">
          {{ logoutWarned ? t("profile.logoutUnsent.confirm") : t("profile.logoutLabel") }}
        </Button>
      </CollapsibleCard>
    </section>

    <section v-if="me && me.role !== 'owner'" class="card card--quiet surface-hybrid">
      <h2 class="eyebrow">{{ t("profile.deleteAccount.title") }}</h2>
      <p class="hint">
        {{ t("profile.deleteAccount.hint") }}
      </p>
      <Button
        variant="secondary"
        block
        class="danger"
        :class="{ confirming: isDeleteAccountArmed() }"
        :disabled="deletingAccount"
        @click="triggerDeleteAccount()"
      >
        {{ deletingAccount ? t("profile.deleteAccount.deleting") : isDeleteAccountArmed() ? t("profile.deleteAccount.confirm") : t("profile.deleteAccount.cta") }}
      </Button>
    </section>

    <h2 class="group-header">{{ t("profile.groups.data") }}</h2>

    <section v-if="healthConnectAvailable" class="card card--quiet surface-hybrid">
      <h2 class="eyebrow">{{ t("profile.healthConnect.title") }}</h2>
      <p class="hint">
        {{ t("profile.healthConnect.hint") }}
      </p>
      <Button :disabled="healthConnectBusy" @click="connectHealthConnect">
        {{ healthConnectBusy ? t("profile.healthConnect.syncing") : healthConnectConnected ? t("profile.healthConnect.syncNow") : t("profile.healthConnect.connect") }}
      </Button>
      <p v-if="healthConnectStatus" class="current">{{ healthConnectStatus }}</p>
    </section>

    <section class="card card--quiet surface-hybrid">
      <h2 class="eyebrow">{{ t("profile.syncQueue.title") }}</h2>
      <p class="hint">{{ t("profile.syncQueue.hint") }}</p>
      <Button as="router-link" to="/sync-queue" variant="secondary" block>
        {{ t("profile.syncQueue.open") }}
        <Chip v-if="syncAttention" size="sm" class="attention-badge" data-sync-attention>{{ syncAttention }}</Chip>
      </Button>
    </section>

    <section class="card card--quiet surface-hybrid">
      <h2 class="eyebrow">{{ t("profile.export.title") }}</h2>
      <p class="hint">{{ t("profile.export.hint") }}</p>
      <Button :disabled="exporting" @click="exportData">
        {{ exporting ? t("profile.export.creating") : t("profile.export.download") }}
      </Button>
      <p v-if="exportError" class="current" style="color: var(--danger)">{{ exportError }}</p>
    </section>

    <h2 class="group-header">{{ t("profile.groups.about") }}</h2>

    <RouterLink to="/attributions" class="attributions-link">{{ t("profile.about.attributions") }}</RouterLink>
    </div>
  </BasePage>
</template>

<style scoped>
/* .surface-hybrid (applied in the template alongside .card, tokens.css) gives every settings
   section a translucent panel look over the cosmic sweep instead of an opaque box. border-radius
   stays local since .surface-hybrid doesn't set one: it's layered over whatever shape the host
   already uses. */
.card {
  position: relative;
  border-radius: var(--r-lg);
  padding: var(--sp4);
  margin-top: var(--sp4);
  /* Entrance stagger: a single-column settings list, so a plain top-to-bottom cascade fits.
     --ease-out, not --ease-spring: the overshoot easing is reserved for earned moments
     (rank-up, PR, level-up) per motion.css's own convention. */
  animation: pop-in var(--dur-base) var(--ease-out) both;
}
/* The 1px gradient hairline ring (tokens.css's .panel::after technique, reproduced here:
   see that comment for the mask-composite mechanics). Replaces the old flat `border: 1px
   solid var(--line)` on .card itself. */
.card::after {
  content: "";
  position: absolute;
  inset: 0;
  border-radius: inherit;
  padding: 1px;
  background: var(--surface-hybrid-edge-grad);
  -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
  -webkit-mask-composite: xor;
  mask-composite: exclude;
  pointer-events: none;
}
.card:nth-of-type(1) {
  animation-delay: 0ms;
}
.card:nth-of-type(2) {
  animation-delay: 40ms;
}
.card:nth-of-type(3) {
  animation-delay: 80ms;
}
.card:nth-of-type(n + 4) {
  animation-delay: 120ms;
}
/* Settings are genuinely single-column here: centering the whole column (not stretching any
   individual card) is the correct desktop fix. */
@media (min-width: 900px) {
  .profile-content {
    max-width: var(--content-w-narrow);
    margin: 0 auto;
  }
}
/* Every other page uses .eyebrow, tokens.css's canonical small-caps section label, for its
   card/section headers. Headings stay semantic <h2> elements (a11y: still real headings, screen
   readers still get section structure) but are visually demoted to the app's eyebrow treatment,
   same as ErholungszoneCard/RankDistributionDonut/RunCard: the label names the section, the
   controls underneath carry the visual weight, not the heading. */
.card .eyebrow {
  display: block;
  margin-bottom: var(--sp2);
  margin-top: 0;
}
/* Sub-section labels inside the merged "Konto & App" card (Server/Version/Diagnose used to each
   be their own card with their own .eyebrow h2; now one card, so each block needs its own small
   heading without re-adding a whole new card). */
.sub-eyebrow {
  margin-top: var(--sp4);
}
.sub-eyebrow:first-child {
  margin-top: 0;
}
.logout-btn {
  margin-top: var(--sp4);
}
/* Bodyweight directly feeds the rank engine (see .hint below it): the one accent tying this
   settings card back to the app's core mechanic, using the same blue the rank bar itself falls
   back to (tokens.css's .rankbar fallback) rather than inventing a new hue. */
.bw-eyebrow {
  --eyebrow-color: var(--blue-hi);
}
.stat-row {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: var(--sp2);
  margin-bottom: var(--sp3);
}
.hint {
  font-size: 12px;
  color: var(--faint);
  margin-bottom: var(--sp3);
}
.switch-row {
  display: flex;
  align-items: center;
  gap: var(--sp2);
  min-height: 44px;
}
input.server-address-input {
  margin-bottom: var(--sp2);
}
.server-actions {
  display: flex;
  gap: var(--sp2);
}
.server-actions .btn-primary {
  flex: 1;
}
.insecure-warning {
  color: var(--danger);
  border: 1px solid var(--danger);
  border-radius: var(--r-md);
  padding: var(--sp3);
  margin: 0 0 var(--sp3);
  font-size: 13px;
}
.error {
  color: var(--danger);
  font-size: 12px;
  margin-bottom: var(--sp2);
}
.update-line {
  color: var(--blue-hi);
  font-weight: 700;
  font-size: 13px;
  margin-bottom: var(--sp2);
}
.bw-row {
  display: flex;
  gap: var(--sp2);
  align-items: center;
}
.bw-row :deep(.input-wrap) {
  flex: 1;
  min-width: 0;
}
.member-list {
  list-style: none;
  padding: 0;
  margin: 0 0 var(--sp3);
  display: flex;
  flex-direction: column;
  gap: var(--sp2);
}
.member-row {
  gap: var(--sp2);
  font-size: 14px;
}
.invite-code {
  margin-top: var(--sp3);
  font-size: 13px;
  color: var(--dim);
}
.hint.success {
  color: var(--blue-hi);
}
.session-badge {
  margin-left: var(--sp2);
  padding: 2px 8px;
  background: var(--surface-3);
  border: none;
  color: var(--faint);
}
.unit {
  color: var(--faint);
  font-size: 13px;
}
.profile-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: var(--sp3);
}
.profile-label {
  font-size: 12.5px;
  color: var(--dim);
  font-weight: 700;
}
.profile-save {
  width: 100%;
  margin-top: var(--sp2);
}
.chip-row {
  display: flex;
  gap: var(--sp2);
}
.chip-row.wrap {
  flex-wrap: wrap;
}
.chip {
  padding: 8px 14px;
  border-radius: 999px;
  background: var(--surface-3);
  border: 1px solid var(--line-2);
  color: var(--dim);
  font-size: 13px;
  font-weight: 600;
  min-height: var(--touch-target-min);
  transition: transform var(--dur-fast) var(--ease-out), background var(--dur-fast) var(--ease-out),
    border-color var(--dur-fast) var(--ease-out);
}
.chip:active:not(.locked) {
  transform: scale(0.96);
}
/* Selected state now takes the app's actual accent: the CTA/reward gradient (.btn-primary,
   .chip's onboarding sibling could use this too): instead of a flat --blue-lo fill, so a
   selected chip visually agrees with every other "this is the active/primary thing" surface
   in the app rather than inventing its own one-off blue. */
.chip.active {
  background: var(--nebula-grad);
  border-color: transparent;
  color: var(--nebula-ink-on-fill);
  font-weight: 800;
  box-shadow: 0 4px 14px -6px var(--nebula-glow);
}
/* Bodyweight equipment chip: always owned, never deselectable (fix: it could previously be
   toggled off, silently breaking exercise suggestions for a piece of "equipment" everyone
   always has). Kept visually active but with a locked affordance instead of just disabling
   the button outright, so it still reads as "on" rather than as dead UI. */
.chip.locked {
  cursor: default;
}
.lock-mark {
  font-size: 11px;
  opacity: 0.85;
}
@media (hover: hover) {
  .chip:not(.active):not(.locked):hover {
    background: var(--surface-2);
    border-color: var(--nebula-m);
  }
}
/* After .chip: same specificity, so the order decides. */
.attention-badge {
  margin-left: var(--sp2);
  min-height: 0;
  padding: 2px 8px;
  background: transparent;
  border-color: var(--danger);
  color: var(--danger);
  font-weight: 800;
}
.support-label {
  display: block;
  margin-top: var(--sp3);
  margin-bottom: 6px;
}
.plate-rows {
  display: flex;
  flex-direction: column;
  gap: var(--sp2);
  margin-bottom: var(--sp2);
}
.plate-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--sp2) var(--sp3);
  border-radius: var(--r-md);
  background: var(--surface-3);
  border: 1px solid var(--line-2);
}
.stepper-row {
  display: flex;
  align-items: center;
  gap: var(--sp3);
  background: var(--surface-3);
  border-radius: var(--r-md);
  padding: 4px;
  width: fit-content;
}
.stepper-row button {
  width: 32px;
  height: 32px;
  border-radius: var(--r-sm);
  background: var(--surface);
  border: 1px solid var(--line-2);
  color: var(--text);
  font-size: 17px;
  font-weight: 700;
  transition: transform var(--dur-fast) var(--ease-out), border-color var(--dur-fast) var(--ease-out);
}
.stepper-row button:active {
  transform: scale(0.9);
  border-color: var(--nebula-m);
}
@media (hover: hover) {
  .stepper-row button:hover {
    border-color: var(--nebula-m);
  }
}
.stepper-row span {
  min-width: 24px;
  text-align: center;
  font-weight: 700;
  font-size: 14px;
}
.current {
  margin-top: var(--sp3);
  font-size: 13px;
}
.attributions-link {
  display: inline-block;
  margin-top: var(--sp5);
  color: var(--dim);
  font-size: 13px;
  text-decoration: none;
}
.attributions-link:hover {
  color: var(--text);
}
.group-header {
  font-size: 13px;
  font-weight: 800;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--faint);
  margin: var(--sp6) 0 0;
}
.group-header:first-of-type {
  margin-top: var(--sp2);
}
/* Shares the same .surface-hybrid fill as .card; reduced opacity alone recedes this section
   relative to the profile/equipment cards above. */
.card--quiet {
  opacity: 0.92;
}
/* Same armed-confirm-tap treatment as list-card.css's `.card-menu button.danger`: reused here
   since this is the only full-width (not menu-row) destructive button in the app so far. */
.btn-secondary.danger {
  color: var(--danger);
}
.btn-secondary.danger.confirming {
  background: var(--danger-lo);
  color: var(--text);
  font-weight: 700;
}
</style>
