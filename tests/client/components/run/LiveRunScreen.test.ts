import { flushPromises } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import { fakeIdb } from "../../helpers/fakeIdb";
import { mountWithProviders } from "../../helpers/mountWithProviders";

const { geo, submitLiveRunMock } = vi.hoisted(() => ({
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
vi.mock("~client/services/runService", () => ({
  submitLiveRun: submitLiveRunMock,
  getRuns: vi.fn().mockResolvedValue([]),
}));
vi.mock("~client/components/run/LiveRunMap.vue", () => ({ default: { name: "LiveRunMap", render: () => null } }));

import LiveRunScreen from "~client/components/run/LiveRunScreen.vue";

/** SheetModal's real `close` follows Ionic's teardown; here `dismiss()` emits it at once. */
const SheetModalStub = defineComponent({
  name: "SheetModal",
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

async function open() {
  const wrapper = mountWithProviders(LiveRunScreen, { global: { stubs: { SheetModal: SheetModalStub } } });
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
});
