// @vitest-environment jsdom
import { defineComponent, ref } from "vue";
import { flushPromises } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "~client/i18n";
import { mountWithProviders } from "../../helpers/mountWithProviders";

const h = vi.hoisted(() => {
  const listeners = new Map<string, (payload: unknown) => void>();
  const plugin = {
    getInfo: vi.fn(),
    download: vi.fn(),
    cancel: vi.fn(),
    verify: vi.fn(),
    install: vi.fn(),
    openInstallSettings: vi.fn(),
    openPendingInstaller: vi.fn(),
    cleanup: vi.fn(),
    addListener: vi.fn(async (event: string, listener: (payload: unknown) => void) => {
      listeners.set(event, listener);
      return { remove: vi.fn() };
    }),
  };
  return { plugin, listeners };
});

vi.mock("~client/lib/appUpdate", async () => ({
  ...(await vi.importActual<typeof import("~client/lib/appUpdate")>("~client/lib/appUpdate")),
  AppUpdate: h.plugin,
}));
vi.mock("@capacitor/app", () => ({ App: { getInfo: vi.fn(), addListener: vi.fn(async () => ({ remove: vi.fn() })) } }));

const update = {
  updateAvailable: ref(true),
  latestTag: ref<string | null>("v1.2.0"),
  latestVersion: ref<string | null>("1.2.0"),
  downloadUrl: ref<string | null>("https://github.com/LetsGaming/liftr/releases/download/v1.2.0/liftr-1.2.0.apk"),
  downloadDigest: ref<string | null>("sha256:" + "a".repeat(64)),
  releaseNotes: ref("## Added\n- a new thing\n- another thing"),
  apkSize: ref<number | null>(6_773_895),
};
vi.mock("~client/composables/useAppUpdate", async () => ({
  ...(await vi.importActual<typeof import("~client/composables/useAppUpdate")>("~client/composables/useAppUpdate")),
  useAppUpdate: () => update,
}));

// SheetModal wraps the real IonModal, a lazily-defined Stencil element: stubbed as the other sheet tests do.
const IonModalStub = defineComponent({
  name: "IonModal",
  props: {
    isOpen: Boolean,
    breakpoints: { type: Array, default: undefined },
    initialBreakpoint: { type: Number, default: undefined },
    backdropDismiss: { type: Boolean, default: undefined },
  },
  emits: ["did-dismiss"],
  template: '<div class="ion-modal-stub"><slot name="header" /><slot /></div>',
});

const rejection = (code: string) => Object.assign(new Error(code), { code });

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  h.listeners.clear();
  for (const fn of Object.values(h.plugin)) fn.mockReset();
  h.plugin.addListener.mockImplementation(async (event: string, listener: (payload: unknown) => void) => {
    h.listeners.set(event, listener);
    return { remove: vi.fn() };
  });
  h.plugin.getInfo.mockResolvedValue({ versionCode: 1, versionName: "1.0.0", canInstall: true, debuggable: false });
  h.plugin.download.mockResolvedValue({ size: 1 });
  h.plugin.verify.mockResolvedValue({ size: 1 });
  h.plugin.install.mockResolvedValue(undefined);
  h.plugin.cancel.mockResolvedValue(undefined);
  h.plugin.cleanup.mockResolvedValue(undefined);
});

async function mountSheet(locale: "de" | "en") {
  const { default: AppUpdateSheet } = await import("~client/components/shell/AppUpdateSheet.vue");
  const { useAppUpdateFlow } = await import("~client/composables/useAppUpdateFlow");
  const wrapper = mountWithProviders(AppUpdateSheet, { global: { stubs: { IonModal: IonModalStub } } });
  i18n.global.locale.value = locale;
  await flushPromises();
  return { wrapper, flow: useAppUpdateFlow() };
}

describe.each(["de", "en"] as const)("AppUpdateSheet (%s)", (locale) => {
  it("shows version, size, notes and the two buttons for an available update", async () => {
    const { wrapper, flow } = await mountSheet(locale);
    flow.refreshAvailability();
    await flushPromises();
    const text = wrapper.text();
    expect(text).toContain("1.2.0");
    expect(text).toMatch(/6[.,]5 MB/);
    expect(text).toContain("a new thing");
    expect(text).not.toContain("## Added");
    expect(wrapper.findAll("button").map((b) => b.text())).toEqual(
      expect.arrayContaining(locale === "de" ? ["Später", "Jetzt aktualisieren"] : ["Later", "Update now"]),
    );
    expect(text).not.toMatch(/update\.[a-z]/i);
  });

  it("shows a progress bar with percent and bytes and a cancel button while downloading", async () => {
    let finish!: (v: { size: number }) => void;
    h.plugin.download.mockReturnValue(new Promise((r) => (finish = r)));
    const { wrapper, flow } = await mountSheet(locale);
    flow.refreshAvailability();
    const running = flow.start();
    await flushPromises();
    h.listeners.get("progress")?.({ done: 3_386_947, total: 6_773_895 });
    await flushPromises();
    const bar = wrapper.find('[role="progressbar"]');
    expect(bar.attributes("aria-valuenow")).toBe("49");
    expect(wrapper.find('[data-testid="app-update-progress"]').text()).toMatch(/49/);
    expect(wrapper.find('[data-testid="app-update-progress"]').text()).toMatch(/3[.,]2 MB/);
    expect(wrapper.findAll("button").map((b) => b.text())).toContain(locale === "de" ? "Abbrechen" : "Cancel");
    finish({ size: 1 });
    await running;
  });

  it("explains what happens before the install, with the install button", async () => {
    const { wrapper, flow } = await mountSheet(locale);
    flow.refreshAvailability();
    await flow.start();
    await flushPromises();
    expect(wrapper.find("[data-state]").attributes("data-state")).toBe("confirm");
    expect(wrapper.text()).toMatch(locale === "de" ? /Android fragt gegebenenfalls noch einmal nach/ : /Android may ask once more/);
    expect(wrapper.findAll("button").map((b) => b.text())).toContain(locale === "de" ? "Installieren" : "Install");
  });

  it("says that the app opens by itself only if Android allows it", async () => {
    const { wrapper, flow } = await mountSheet(locale);
    flow.refreshAvailability();
    await flow.start();
    await flushPromises();
    expect(wrapper.text()).toMatch(locale === "de" ? /nur von selbst, wenn Android das erlaubt/ : /only if Android allows it/);
    expect(wrapper.text()).toMatch(locale === "de" ? /Benachrichtigung/ : /notification/);
  });

  it("offers the installer and Later when the Android dialog never appeared", async () => {
    vi.useFakeTimers();
    const { wrapper, flow } = await mountSheet(locale);
    flow.refreshAvailability();
    await flow.start();
    await flow.install();
    vi.advanceTimersByTime(21_000);
    await flushPromises();
    vi.useRealTimers();
    const labels = wrapper.findAll("button").map((b) => b.text());
    expect(labels).toContain(locale === "de" ? "Installer öffnen" : "Open installer");
    expect(labels).toContain(locale === "de" ? "Später" : "Later");
  });

  it("shows the storage message with a retry", async () => {
    h.plugin.download.mockRejectedValue(rejection("storage"));
    const { wrapper, flow } = await mountSheet(locale);
    flow.refreshAvailability();
    await flow.start();
    await flushPromises();
    expect(wrapper.find('[role="alert"]').text()).toMatch(locale === "de" ? /zu wenig Speicher/ : /too little free storage/);
    expect(wrapper.findAll("button").map((b) => b.text())).toContain(locale === "de" ? "Erneut versuchen" : "Try again");
  });

  it("shows the checksum message and no install button when the checksum does not match", async () => {
    h.plugin.verify.mockRejectedValue(rejection("digest_mismatch"));
    const { wrapper, flow } = await mountSheet(locale);
    flow.refreshAvailability();
    await flow.start();
    await flushPromises();
    expect(wrapper.find('[role="alert"]').text()).toMatch(locale === "de" ? /Prüfsumme/ : /checksum/);
    const labels = wrapper.findAll("button").map((b) => b.text());
    expect(labels).not.toContain(locale === "de" ? "Installieren" : "Install");
    expect(labels).not.toContain(locale === "de" ? "Erneut versuchen" : "Try again");
  });

  it("offers a retry after a lost connection", async () => {
    h.plugin.download.mockRejectedValue(rejection("network"));
    const { wrapper, flow } = await mountSheet(locale);
    flow.refreshAvailability();
    await flow.start();
    await flushPromises();
    expect(wrapper.findAll("button").map((b) => b.text())).toContain(locale === "de" ? "Erneut versuchen" : "Try again");
  });

  it("explains the unknown-apps setting and offers to open it", async () => {
    h.plugin.getInfo.mockResolvedValue({ versionCode: 1, versionName: "1.0.0", canInstall: false, debuggable: false });
    const { wrapper, flow } = await mountSheet(locale);
    flow.refreshAvailability();
    await flow.start();
    await flow.install();
    await flushPromises();
    expect(wrapper.text()).toMatch(locale === "de" ? /Unbekannte Apps installieren/ : /Install unknown apps/);
    expect(wrapper.findAll("button").map((b) => b.text())).toContain(locale === "de" ? "Einstellungen öffnen" : "Open settings");
  });

  it("tells the user to confirm in the Android dialog while installing", async () => {
    const { wrapper, flow } = await mountSheet(locale);
    flow.refreshAvailability();
    await flow.start();
    await flow.install();
    h.listeners.get("installResult")?.({ status: "pending_user_action" });
    await flushPromises();
    expect(wrapper.text()).toMatch(locale === "de" ? /Dialog von Android/ : /Android dialog/);
  });

  it("says that the update was applied, with the new version", async () => {
    localStorage.setItem("liftr.update.pending", JSON.stringify({ tag: "v1.2.0", at: Date.now() }));
    h.plugin.getInfo.mockResolvedValue({ versionCode: 2, versionName: "1.2.0", canInstall: true, debuggable: false });
    const { wrapper, flow } = await mountSheet(locale);
    await flow.announceApplied();
    await flushPromises();
    expect(wrapper.text()).toMatch(locale === "de" ? /Update angewendet/ : /Update applied/);
    expect(wrapper.text()).toContain("1.2.0");
  });
});
