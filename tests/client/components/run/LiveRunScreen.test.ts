import { flushPromises } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import { fakeIdb } from "../../helpers/fakeIdb";
import { mountWithProviders } from "../../helpers/mountWithProviders";

const { geo, native, platform, submitLiveRunMock } = vi.hoisted(() => ({
  native: { start: vi.fn(), stop: vi.fn(), status: vi.fn(), readAfter: vi.fn(), clear: vi.fn(), addListener: vi.fn() },
  platform: { android: false },
  geo: {
    checkPermissions: vi.fn(),
    requestPermissions: vi.fn(),
    watchPosition: vi.fn(),
    clearWatch: vi.fn(),
  },
  submitLiveRunMock: vi.fn(),
}));

vi.mock("idb", async () => ({ openDB: (await import("../../helpers/fakeIdb")).openDB }));
vi.mock("@capacitor/geolocation", () => ({ Geolocation: geo }));
vi.mock("@capacitor/core", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  registerPlugin: () => native,
}));
vi.mock("~client/lib/platform", () => ({ isAndroid: () => platform.android, isNative: () => false }));
vi.mock("@capacitor/local-notifications", () => ({
  LocalNotifications: { checkPermissions: async () => ({ display: "granted" }) },
}));
vi.mock("~client/services/runService", () => ({
  submitLiveRun: submitLiveRunMock,
  getRuns: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
}));
vi.mock("~client/components/run/LiveRunMap.vue", () => ({ default: { name: "LiveRunMap", render: () => null } }));

import LiveRunScreen from "~client/components/run/LiveRunScreen.vue";

/** SheetModal's real `close` follows Ionic's teardown; here `dismiss()` emits it at once. */
const SheetModalStub = defineComponent({
  name: "SheetModal",
  props: { backAction: { type: Function, default: undefined } },
  emits: ["close"],
  methods: {
    dismiss() {
      this.$emit("close");
    },
  },
  render() {
    return h("div", { class: "sheet-modal-stub" }, [this.$slots.header?.(), this.$slots.default?.()]);
  },
});

type Position = { timestamp: number; coords: { latitude: number; longitude: number; accuracy: number; altitude: null } };
let watch: (pos: Position) => void = () => {};

async function fix(lat: number, accuracy = 5) {
  watch({ timestamp: Date.now(), coords: { latitude: lat, longitude: 13, accuracy, altitude: null } });
  await flushPromises();
}

async function open(props: { restoreOnly?: boolean } = {}) {
  const wrapper = mountWithProviders(LiveRunScreen, { props, global: { stubs: { SheetModal: SheetModalStub } } });
  await flushPromises();
  return wrapper;
}

const button = (wrapper: Awaited<ReturnType<typeof open>>, label: string) => {
  const found = wrapper.findAll("button").find((b) => b.text() === label);
  if (!found) throw new Error(`no button ${label}`);
  return found;
};

beforeEach(() => {
  localStorage.clear();
  fakeIdb.reset();
  vi.clearAllMocks();
  geo.checkPermissions.mockResolvedValue({ location: "granted", coarseLocation: "granted" });
  geo.watchPosition.mockImplementation((_opts, cb) => {
    watch = cb;
    return Promise.resolve("watch-1");
  });
  geo.clearWatch.mockResolvedValue(undefined);
  platform.android = false;
  native.status.mockResolvedValue({ running: false, session: null, gpsEnabled: true, writeFailed: false });
  native.addListener.mockResolvedValue({ remove: async () => {} });
  native.readAfter.mockRejectedValue(new Error("the recording cannot be read"));
});

let wrapper: Awaited<ReturnType<typeof open>> | null = null;
afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

describe("LiveRunScreen", () => {
  it("shows waiting for accurate fix", async () => {
    wrapper = await open();
    expect(wrapper.text()).toContain("Warte auf ein genaues GPS-Signal");

    await fix(52, 80);
    expect(wrapper.text()).toContain("±80 m");

    await fix(52.0001);
    expect(wrapper.text()).not.toContain("Warte auf ein genaues GPS-Signal");
  });

  it("a failed save shows its error inside the modal and keeps the run", async () => {
    submitLiveRunMock.mockRejectedValue(new TypeError("Failed to fetch"));
    wrapper = await open();
    await fix(52);

    await button(wrapper, "Lauf beenden").trigger("click");
    await flushPromises();

    expect(wrapper.find(".sheet-modal-stub [role='alert']").text()).toContain("Der Lauf bleibt auf diesem Gerät");
    expect(wrapper.emitted("close")).toBeUndefined();
    expect(wrapper.emitted("finished")).toBeUndefined();
    expect([...fakeIdb.stores.liveRun!.keys()].length).toBeGreaterThan(0);

    submitLiveRunMock.mockResolvedValue({ id: "run-1" });
    await button(wrapper, "Erneut speichern").trigger("click");
    await flushPromises();

    expect(submitLiveRunMock.mock.calls[1]![0].clientId).toBe(submitLiveRunMock.mock.calls[0]![0].clientId);
    expect(wrapper.emitted("finished")).toHaveLength(1);
    expect(fakeIdb.stores.liveRun!.size).toBe(0);
  });

  it("discard asks for confirm while unsaved", async () => {
    submitLiveRunMock.mockRejectedValue(new TypeError("Failed to fetch"));
    wrapper = await open();
    await fix(52);
    await button(wrapper, "Lauf beenden").trigger("click");
    await flushPromises();

    await wrapper.find(".close-btn").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("Lauf wirklich verwerfen?");
    expect(wrapper.emitted("close")).toBeUndefined();
    expect(fakeIdb.stores.liveRun!.size).toBeGreaterThan(0);

    await button(wrapper, "Ja, verwerfen").trigger("click");
    await flushPromises();
    expect(wrapper.emitted("close")).toHaveLength(1);
    expect(fakeIdb.stores.liveRun!.size).toBe(0);
  });

  it("keeps a run that could not be saved for later", async () => {
    submitLiveRunMock.mockRejectedValue(new TypeError("Failed to fetch"));
    wrapper = await open();
    await fix(52);
    await button(wrapper, "Lauf beenden").trigger("click");
    await flushPromises();
    await wrapper.find(".close-btn").trigger("click");
    await flushPromises();

    await button(wrapper, "Später speichern").trigger("click");
    await flushPromises();

    expect(wrapper.emitted("close")).toHaveLength(1);
    expect(fakeIdb.stores.liveRun!.size).toBeGreaterThan(0);
  });

  it("closes without a question when nothing was recorded", async () => {
    wrapper = await open();

    await wrapper.find(".close-btn").trigger("click");
    await flushPromises();

    expect(wrapper.emitted("close")).toHaveLength(1);
    expect(fakeIdb.stores.liveRun!.size).toBe(0);
  });

  it("asks before it discards an older run, also when no point of it can be shown", async () => {
    const session = { clientId: "older-run-1", name: null, plannedRouteId: null, startedAtMs: 1, pauses: [], finishedAtMs: 2 };
    fakeIdb.stores.liveRun!.set("session|", session);
    wrapper = await open();

    await wrapper.find(".close-btn").trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("Lauf wirklich verwerfen?");
    expect(fakeIdb.stores.liveRun!.size).toBe(1);
  });

  it("says that there is nothing to save instead of closing", async () => {
    wrapper = await open();

    await button(wrapper, "Lauf beenden").trigger("click");
    await flushPromises();

    expect(wrapper.emitted("close")).toBeUndefined();
    expect(wrapper.text()).toContain("Noch keine genaue Position aufgezeichnet");
  });

  it("uploads nothing while the recording cannot be read, and says why", async () => {
    platform.android = true;
    wrapper = await open();

    await button(wrapper, "Lauf beenden").trigger("click");
    await flushPromises();

    expect(wrapper.find("[role='alert']").text()).toContain("Die Aufzeichnung konnte nicht gelesen werden");
    expect(wrapper.text()).not.toContain("es gibt nichts zu speichern");
    expect(submitLiveRunMock).not.toHaveBeenCalled();
    expect(native.clear).not.toHaveBeenCalled();
  });

  it("asks before it closes a new run whose recording cannot be read", async () => {
    platform.android = true;
    wrapper = await open();

    await wrapper.find(".close-btn").trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("Lauf wirklich verwerfen?");
    expect(wrapper.emitted("close")).toBeUndefined();
    expect(native.clear).not.toHaveBeenCalled();
  });

  it("offers a retry when a stored run cannot be read, and keeps it on later", async () => {
    platform.android = true;
    fakeIdb.stores.liveRun!.set("session|", { clientId: "stored-run-1", name: null, plannedRouteId: null, startedAtMs: 1, pauses: [], finishedAtMs: null });
    wrapper = await open();
    expect(wrapper.text()).toContain("Die Aufzeichnung konnte nicht gelesen werden");
    expect(button(wrapper, "Erneut versuchen").exists()).toBe(true);

    await wrapper.find(".close-btn").trigger("click");
    await flushPromises();
    await button(wrapper, "Später speichern").trigger("click");
    await flushPromises();

    expect(wrapper.emitted("close")).toHaveLength(1);
    expect(fakeIdb.stores.liveRun!.size).toBe(1);
  });

  it("only restores when it was opened for a stored run", async () => {
    wrapper = await open({ restoreOnly: true });

    expect(geo.watchPosition).not.toHaveBeenCalled();
    expect(wrapper.emitted("close")).toHaveLength(1);
  });
});

describe("LiveRunScreen: Android back button", () => {
  const back = async (screen: Awaited<ReturnType<typeof open>>) => {
    (screen.findComponent(SheetModalStub).props("backAction") as () => void)();
    await flushPromises();
  };

  it.each([["with", true], ["without", false]])("asks and keeps a recording %s points", async (_label, withFix) => {
    wrapper = await open();
    if (withFix) await fix(52);

    await back(wrapper);
    expect(wrapper.text()).toContain("Lauf wirklich verwerfen?");

    await back(wrapper);
    expect(wrapper.text()).not.toContain("Lauf wirklich verwerfen?");
    expect(wrapper.emitted("close")).toBeUndefined();
    expect(geo.clearWatch).not.toHaveBeenCalled();
    expect(fakeIdb.stores.liveRun!.size).toBeGreaterThan(0);
  });

  it("closes a screen on which no run started", async () => {
    geo.checkPermissions.mockResolvedValue({ location: "denied", coarseLocation: "denied" });
    geo.requestPermissions.mockResolvedValue({ location: "denied", coarseLocation: "denied" });
    wrapper = await open();

    await back(wrapper);

    expect(wrapper.emitted("close")).toHaveLength(1);
  });
});
