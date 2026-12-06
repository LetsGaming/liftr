// @vitest-environment jsdom
// The switches are module-level singletons backed by localStorage (per device, like useBasemap),
// so every test resets modules and re-imports.
import { beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
});

describe("useThirdPartyRequests", () => {
  it("defaults both switches to on", async () => {
    const { useThirdPartyRequests } = await import("~client/composables/useThirdPartyRequests");
    const { updateCheckEnabled, mapTilesEnabled } = useThirdPartyRequests();
    expect(updateCheckEnabled.value).toBe(true);
    expect(mapTilesEnabled.value).toBe(true);
  });

  it("persists a switch on this device and restores it after a reload", async () => {
    const first = await import("~client/composables/useThirdPartyRequests");
    first.useThirdPartyRequests().updateCheckEnabled.value = false;
    first.useThirdPartyRequests().mapTilesEnabled.value = false;
    await Promise.resolve();

    vi.resetModules();
    const second = await import("~client/composables/useThirdPartyRequests");
    expect(second.useThirdPartyRequests().updateCheckEnabled.value).toBe(false);
    expect(second.useThirdPartyRequests().mapTilesEnabled.value).toBe(false);
  });

  it("switches back on and stores that too", async () => {
    localStorage.setItem("liftr.privacy.mapTiles", "off");
    const { useThirdPartyRequests } = await import("~client/composables/useThirdPartyRequests");
    const { mapTilesEnabled, updateCheckEnabled } = useThirdPartyRequests();
    expect(mapTilesEnabled.value).toBe(false);
    expect(updateCheckEnabled.value).toBe(true);
    mapTilesEnabled.value = true;
    await Promise.resolve();
    expect(localStorage.getItem("liftr.privacy.mapTiles")).not.toBe("off");
  });

  it("deletes the stored map tile caches when tiles are switched off", async () => {
    const deleted: string[] = [];
    vi.stubGlobal("caches", { delete: vi.fn(async (name: string) => void deleted.push(name)) });
    const { useThirdPartyRequests } = await import("~client/composables/useThirdPartyRequests");
    useThirdPartyRequests().mapTilesEnabled.value = false;
    await Promise.resolve();
    await Promise.resolve();
    expect(deleted.sort()).toEqual(["esri-labels-tiles", "esri-satellite-tiles", "osm-tiles"]);
    vi.unstubAllGlobals();
  });

  it("deletes them at startup when tiles are already off", async () => {
    localStorage.setItem("liftr.privacy.mapTiles", "off");
    const del = vi.fn(async () => true);
    vi.stubGlobal("caches", { delete: del });
    await import("~client/composables/useThirdPartyRequests");
    await Promise.resolve();
    expect(del).toHaveBeenCalledWith("osm-tiles");
    vi.unstubAllGlobals();
  });
});
