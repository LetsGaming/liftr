// LeafletMapBase.vue is the single place that creates a Leaflet map instance, attaches the OSM
// tile layer, and keeps it correctly sized. It's mounted by RunMap/RouteMapEditor/RouteThumbnail,
// which is why this suite mocks "leaflet" the same lightweight way those components' own suites
// do (see RunMap.test.ts's header comment for the vi.hoisted()/alias rationale).
import { mount as vtuMount } from "@vue/test-utils";
import { nextTick } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = {
  ioCallback: null as ((entries: { isIntersecting: boolean }[]) => void) | null,
  roCallback: null as (() => void) | null,
};

const fakeMap = {
  setView: vi.fn().mockReturnThis(),
  invalidateSize: vi.fn(),
  remove: vi.fn(),
  on: vi.fn(),
  getCenter: vi.fn(() => ({ lat: 52.5, lng: 13.4 })),
  getZoom: vi.fn(() => 16),
  getBounds: vi.fn(() => {
    const c = fakeMap.getCenter();
    return { getWest: () => c.lng - 0.003, getEast: () => c.lng + 0.003, getSouth: () => c.lat - 0.003, getNorth: () => c.lat + 0.003 };
  }),
  attributionControl: { addAttribution: vi.fn(), removeAttribution: vi.fn() },
};

const { mapMock, tileLayerMock, getTokenMock } = vi.hoisted(() => ({
  mapMock: vi.fn(),
  tileLayerMock: vi.fn(),
  getTokenMock: vi.fn(),
}));

vi.mock("~client/lib/tileToken", () => ({
  getTileToken: getTokenMock,
  tileUrlTemplate: (provider: string) => `/api/tiles/${provider}/{z}/{x}/{y}?t={t}`,
}));

function layer(extra: Record<string, unknown> = {}) {
  return { addTo: vi.fn(), remove: vi.fn(), on: vi.fn(), redraw: vi.fn(), options: { t: "tok" }, ...extra };
}

/** The token request answers on a later microtask: let it settle. */
async function settle() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  await nextTick();
}

vi.mock("leaflet", () => ({
  default: {
    map: mapMock,
    tileLayer: tileLayerMock,
  },
}));
vi.mock("leaflet/dist/leaflet.css", () => ({}));

class FakeIntersectionObserver {
  constructor(cb: (entries: { isIntersecting: boolean }[]) => void) {
    state.ioCallback = cb;
  }
  observe = vi.fn();
  disconnect = vi.fn();
}

class FakeResizeObserver {
  constructor(cb: () => void) {
    state.roCallback = cb;
  }
  observe = vi.fn();
  disconnect = vi.fn();
}

import { useThirdPartyRequests } from "~client/composables/useThirdPartyRequests";
import LeafletMapBase from "~client/components/map/LeafletMapBase.vue";

const mounted: { unmount: () => void }[] = [];
function mount(...args: Parameters<typeof vtuMount>) {
  const w = vtuMount(...args);
  mounted.push(w);
  return w;
}

afterEach(() => {
  for (const w of mounted.splice(0)) w.unmount();
});

beforeEach(() => {
  useThirdPartyRequests().mapTilesEnabled.value = true;
  state.ioCallback = null;
  state.roCallback = null;
  mapMock.mockReset();
  tileLayerMock.mockReset();
  mapMock.mockImplementation(() => fakeMap);
  tileLayerMock.mockImplementation(() => layer());
  getTokenMock.mockReset().mockResolvedValue("tok");
  fakeMap.on.mockClear();
  fakeMap.attributionControl.addAttribution.mockClear();
  fakeMap.attributionControl.removeAttribution.mockClear();
  fakeMap.getCenter.mockReturnValue({ lat: 52.5, lng: 13.4 });
  fakeMap.getZoom.mockReturnValue(16);
  fakeMap.setView.mockClear();
  fakeMap.invalidateSize.mockClear();
  fakeMap.remove.mockClear();
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
    cb();
    return 0;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
});

describe("LeafletMapBase", () => {
  it("no tile layer when maps are off", async () => {
    useThirdPartyRequests().mapTilesEnabled.value = false;
    const wrapper = mount(LeafletMapBase);
    await settle();

    expect(mapMock).toHaveBeenCalledTimes(1);
    expect(tileLayerMock).not.toHaveBeenCalled();
    expect(getTokenMock).not.toHaveBeenCalled();
    expect(wrapper.emitted("ready")).toEqual([[fakeMap]]);
  });

  it("explains the plain map with a note while tiles are off", async () => {
    useThirdPartyRequests().mapTilesEnabled.value = false;
    const wrapper = mount(LeafletMapBase);
    await settle();
    expect(wrapper.find(".leaflet-map-note").text()).toBe("Map tiles are off (Profile)");

    useThirdPartyRequests().mapTilesEnabled.value = true;
    await settle();
    expect(wrapper.find(".leaflet-map-note").exists()).toBe(false);
  });

  it("shows no note on a map that turns it off", async () => {
    useThirdPartyRequests().mapTilesEnabled.value = false;
    const wrapper = mount(LeafletMapBase, { props: { tilesNote: false } });
    await settle();
    expect(wrapper.find(".leaflet-map-note").exists()).toBe(false);
  });

  it("loads tiles through the Liftr server with the token", async () => {
    mount(LeafletMapBase);
    await settle();

    expect(getTokenMock).toHaveBeenCalledTimes(1);
    const [url, options] = tileLayerMock.mock.calls[0]! as [string, Record<string, unknown>];
    expect(url).toBe("/api/tiles/osm/{z}/{x}/{y}?t={t}");
    expect(options.t).toBe("tok");
    expect(options.attribution).toBe("© OpenStreetMap contributors");
  });

  it("keeps the map plain and tries again later when the server gives no token", async () => {
    vi.useFakeTimers();
    getTokenMock.mockResolvedValueOnce(null);
    mount(LeafletMapBase);
    await settle();
    expect(tileLayerMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    expect(tileLayerMock).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("asks for a token after a failed tile without forcing one, and redraws only when it changed", async () => {
    const tiles = layer();
    tileLayerMock.mockImplementation(() => tiles);
    mount(LeafletMapBase);
    await settle();
    const onError = tiles.on.mock.calls.find((c) => c[0] === "tileerror")![1] as () => void;
    getTokenMock.mockClear();

    // the held token is still good: the same one comes back, so nothing is redrawn
    getTokenMock.mockResolvedValue("tok");
    onError();
    await settle();
    expect(getTokenMock).toHaveBeenCalledTimes(1);
    expect(getTokenMock).not.toHaveBeenCalledWith(true);
    expect(tiles.redraw).not.toHaveBeenCalled();

    // the held token was too old: a new one comes back
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 31_000);
    getTokenMock.mockResolvedValue("tok-2");
    onError();
    onError();
    await vi.advanceTimersByTimeAsync(0);
    expect(getTokenMock).toHaveBeenCalledTimes(2);
    expect(getTokenMock).not.toHaveBeenCalledWith(true);
    expect(tiles.options.t).toBe("tok-2");
    expect(tiles.redraw).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("credits the state service from zoom 15 inside Germany and EOX elsewhere or zoomed out", async () => {
    const eox = "<a href=\"https://cloudless.eox.at\" target=\"_blank\" rel=\"noopener\">EOxCloudless https://cloudless.eox.at</a> by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2017)";
    mount(LeafletMapBase, { props: { basemap: "satellite" } });
    await settle();
    // Berlin at zoom 16 is covered by the Berlin service
    expect(fakeMap.attributionControl.addAttribution).toHaveBeenLastCalledWith(`© Geoportal Berlin / True-DOP20 2023, ${eox}`);

    const moveend = fakeMap.on.mock.calls.find((c) => c[0] === "moveend")![1] as () => void;
    fakeMap.getCenter.mockReturnValue({ lat: 50.94, lng: 6.96 });
    moveend();
    expect(fakeMap.attributionControl.addAttribution).toHaveBeenLastCalledWith(`Geobasis NRW, ${eox}`);

    // a view across the Hamburg and Schleswig-Holstein border names both services
    fakeMap.getCenter.mockReturnValue({ lat: 53.6805, lng: 10.0 });
    fakeMap.getBounds.mockReturnValueOnce({ getWest: () => 9.98, getEast: () => 10.02, getSouth: () => 53.67, getNorth: () => 53.69 });
    moveend();
    const border = fakeMap.attributionControl.addAttribution.mock.calls.at(-1)![0] as string;
    expect(border).toContain("Landesbetrieb Geoinformation und Vermessung");
    expect(border).toContain("LVermGeo SH");
    expect(border.endsWith(eox)).toBe(true);

    fakeMap.getZoom.mockReturnValue(12);
    moveend();
    expect(fakeMap.attributionControl.addAttribution).toHaveBeenLastCalledWith(eox);

    fakeMap.getZoom.mockReturnValue(16);
    fakeMap.getCenter.mockReturnValue({ lat: 48.8566, lng: 2.3522 });
    moveend();
    expect(fakeMap.attributionControl.addAttribution).toHaveBeenLastCalledWith(eox);
  });

  it("adds and removes the tile layers at once when the switch changes", async () => {
    const remove = vi.fn();
    tileLayerMock.mockImplementation(() => layer({ remove }));
    mount(LeafletMapBase);
    await settle();
    expect(tileLayerMock).toHaveBeenCalledTimes(1);

    useThirdPartyRequests().mapTilesEnabled.value = false;
    await settle();
    expect(remove).toHaveBeenCalledTimes(1);

    useThirdPartyRequests().mapTilesEnabled.value = true;
    await settle();
    expect(tileLayerMock).toHaveBeenCalledTimes(2);
  });

  it("creates a Leaflet map with an OSM tile layer immediately when not lazy", async () => {
    mount(LeafletMapBase);
    await settle();

    expect(mapMock).toHaveBeenCalledTimes(1);
    expect(mapMock.mock.calls[0]![1]).toEqual({ attributionControl: true, zoomControl: true });
    expect(tileLayerMock).toHaveBeenCalledTimes(1);
  });

  it("merges mapOptions over the defaults", async () => {
    mount(LeafletMapBase, { props: { mapOptions: { zoomControl: false, dragging: false } } });
    await nextTick();

    expect(mapMock.mock.calls[0]![1]).toEqual({ attributionControl: true, zoomControl: false, dragging: false });
  });

  it("applies initialView via setView when provided", async () => {
    mount(LeafletMapBase, { props: { initialView: { center: [52.5, 13.4], zoom: 14 } } });
    await nextTick();

    expect(fakeMap.setView).toHaveBeenCalledWith([52.5, 13.4], 14);
  });

  it("does not create the map until the container intersects when lazy", async () => {
    mount(LeafletMapBase, { props: { lazy: true } });
    await nextTick();

    expect(mapMock).not.toHaveBeenCalled();

    state.ioCallback?.([{ isIntersecting: true }]);
    await nextTick();

    expect(mapMock).toHaveBeenCalledTimes(1);
  });

  it("emits ready with the created map instance", async () => {
    const wrapper = mount(LeafletMapBase);
    await nextTick();

    expect(wrapper.emitted("ready")).toEqual([[fakeMap]]);
  });

  it("invalidates size on a container resize", async () => {
    mount(LeafletMapBase);
    await nextTick();

    state.roCallback?.();
    await nextTick();

    expect(fakeMap.invalidateSize).toHaveBeenCalledTimes(1);
  });

  it("emits resize after invalidating size, for consumers that need to react (e.g. re-fit bounds)", async () => {
    const wrapper = mount(LeafletMapBase);
    await nextTick();

    state.roCallback?.();
    await nextTick();

    expect(wrapper.emitted("resize")).toEqual([[]]);
  });

  it("exposes getMap and invalidateSize", async () => {
    const wrapper = mount(LeafletMapBase);
    await nextTick();

    const vm = wrapper.vm as unknown as { getMap: () => unknown; invalidateSize: () => void };
    expect(vm.getMap()).toBe(fakeMap);

    vm.invalidateSize();
    expect(fakeMap.invalidateSize).toHaveBeenCalledTimes(1);
  });

  it("removes the map and disconnects observers on unmount", async () => {
    const wrapper = mount(LeafletMapBase);
    await nextTick();

    wrapper.unmount();

    expect(fakeMap.remove).toHaveBeenCalledTimes(1);
  });
});
