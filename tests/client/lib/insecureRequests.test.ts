// @vitest-environment jsdom
// A saved http:// address must get nothing from the app: no password, token or file.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~client/lib/platform", () => ({ isNative: () => true, isAndroid: () => false }));
vi.mock("~client/lib/offlineCopy", () => import("../helpers/noOfflineCopy"));

import { checkVersionMismatch } from "~client/composables/useServerConnection";
import { api } from "~client/lib/api";
import { fetchExportZip } from "~client/services/exportService";
import { importRunFile } from "~client/services/runService";

const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));

const requests: [string, () => Promise<unknown>][] = [
  ["api.get", () => api.get("/api/auth/me")],
  ["api.post", () => api.post("/api/auth/login", { password: "secret" })],
  ["the export", () => fetchExportZip()],
  ["a run import", () => importRunFile(new File(["x"], "run.gpx"))],
];

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("liftr.token", "token");
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => vi.unstubAllGlobals());

describe("requests to a saved http address", () => {
  it.each(requests)("%s fails like an unreachable server and sends nothing", async (_name, send) => {
    localStorage.setItem("liftr.serverUrl", "http://192.168.1.5:3001");

    await expect(send()).rejects.toThrow(TypeError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(localStorage.getItem("liftr.token")).toBe("token");
  });

  it("the version check sends nothing", async () => {
    localStorage.setItem("liftr.serverUrl", "http://192.168.1.5:3001");

    expect(await checkVersionMismatch()).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("still reaches an http address on the device itself", async () => {
    localStorage.setItem("liftr.serverUrl", "http://localhost:3001");

    await api.get("/api/auth/me");

    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
