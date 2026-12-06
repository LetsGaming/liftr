import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~client/lib/offlineCopy", () => import("../helpers/noOfflineCopy"));
vi.mock("~client/lib/api", () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    del: vi.fn(),
  },
  // runService's importRunFile builds a multipart request directly (JSON-only `api` wrapper
  // can't carry a File), so it imports apiBase/getToken straight from ~client/lib/api too.
  apiBase: vi.fn(() => ""),
  getToken: vi.fn(() => ""),
}));

import { api, apiBase, getToken } from "~client/lib/api";
import { deleteRun, getRunDetail, getRuns, importRunFile, logManualRun, submitLiveRun } from "~client/services/runService";

const mockGet = vi.mocked(api.get);
const mockPost = vi.mocked(api.post);
const mockDel = vi.mocked(api.del);
const mockApiBase = vi.mocked(apiBase);
const mockGetToken = vi.mocked(getToken);

function fakeResponse(status: number, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as Response;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockApiBase.mockReturnValue("");
  mockGetToken.mockReturnValue("");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("getRuns", () => {
  it("requests the first page of 50 and returns it", async () => {
    const body = { items: [], nextCursor: "c1" };
    mockGet.mockResolvedValue(body);

    const result = await getRuns();

    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(mockGet).toHaveBeenCalledWith("/api/runs?limit=50");
    expect(result).toBe(body);
  });

  it("appends the encoded cursor for a later page", async () => {
    mockGet.mockResolvedValue({ items: [], nextCursor: null });

    await getRuns("a b&c");

    expect(mockGet).toHaveBeenCalledWith("/api/runs?limit=50&cursor=a%20b%26c");
  });

  it("wraps a plain array (a copy stored by an older version) as a last page", async () => {
    const run = { id: "run1" };
    mockGet.mockResolvedValue([run]);

    expect(await getRuns()).toEqual({ items: [run], nextCursor: null });
  });
});

describe("getRunDetail", () => {
  it("GETs /api/runs/:id and returns the parsed detail", async () => {
    const body = {
      id: "run1",
      source: "manual" as const,
      name: "Morning run",
      startedAt: "2026-09-01T00:00:00.000Z",
      distanceM: 5000,
      durationS: 1800,
      avgPaceSPerKm: 360,
      avgHr: null,
      elevationGainM: null,
      points: [],
    };
    mockGet.mockResolvedValue(body);

    const result = await getRunDetail("run1");

    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(mockGet).toHaveBeenCalledWith("/api/runs/run1");
    expect(result).toBe(body);
  });
});

describe("logManualRun", () => {
  it("POSTs the manual-run input verbatim to /api/runs", async () => {
    const input = { name: "Evening run", startedAt: "2026-09-01T18:00:00.000Z", distanceM: 3000, durationS: 900 };
    const created = { id: "run2", source: "manual" as const, ...input, avgPaceSPerKm: 300, avgHr: null, elevationGainM: null };
    mockPost.mockResolvedValue(created);

    const result = await logManualRun(input);

    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost).toHaveBeenCalledWith("/api/runs", { ...input, localDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
    expect(result).toBe(created);
  });
});

describe("deleteRun", () => {
  it("DELETEs /api/runs/:id", async () => {
    mockDel.mockResolvedValue(undefined);

    await deleteRun("run1");

    expect(mockDel).toHaveBeenCalledTimes(1);
    expect(mockDel).toHaveBeenCalledWith("/api/runs/run1");
  });
});

describe("importRunFile", () => {
  it("POSTs the file as multipart/form-data to /api/runs/import without going through the api wrapper", async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(200, { id: "run3", source: "gpx" }));
    vi.stubGlobal("fetch", fetchMock);
    const file = new File(["gpx contents"], "run.gpx", { type: "application/gpx+xml" });

    const result = await importRunFile(file);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/runs/import");
    expect(init.method).toBe("POST");
    expect(init.body).toBeInstanceOf(FormData);
    expect((init.body as FormData).get("file")).toBe(file);
    // Never a JSON api.post call: this bypasses the shared wrapper entirely.
    expect(mockPost).not.toHaveBeenCalled();
    expect(result).toEqual({ id: "run3", source: "gpx" });
  });

  it("sends the SHA-256 of the file before the file, and reports an already imported run", async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(200, { id: "run3", alreadyImported: true }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await importRunFile(new File(["abc"], "run.gpx"));

    const form = fetchMock.mock.calls[0]![1].body as FormData;
    expect(form.get("fileHash")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect([...form.keys()].indexOf("fileHash")).toBeLessThan([...form.keys()].indexOf("file"));
    expect(result.alreadyImported).toBe(true);
  });

  it("sends no file hash for a run that carries its own upload id", async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(201, {}));
    vi.stubGlobal("fetch", fetchMock);

    await importRunFile(new File(["abc"], "live-run.gpx"), { clientId: "live-run-0001" });

    expect((fetchMock.mock.calls[0]![1].body as FormData).has("fileHash")).toBe(false);
  });

  it("omits the Authorization header when no token is set", async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(200, {}));
    vi.stubGlobal("fetch", fetchMock);

    await importRunFile(new File(["x"], "run.gpx"));

    const [, init] = fetchMock.mock.calls[0]!;
    expect(init.headers).toEqual({});
  });

  it("sends a Bearer Authorization header once a token is set", async () => {
    mockGetToken.mockReturnValue("my-token");
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(200, {}));
    vi.stubGlobal("fetch", fetchMock);

    await importRunFile(new File(["x"], "run.gpx"));

    const [, init] = fetchMock.mock.calls[0]!;
    expect(init.headers).toEqual({ Authorization: "Bearer my-token" });
  });

  it("prefixes the request with apiBase() (native/Capacitor case)", async () => {
    mockApiBase.mockReturnValue("http://192.168.1.5:3000");
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(200, {}));
    vi.stubGlobal("fetch", fetchMock);

    await importRunFile(new File(["x"], "run.gpx"));

    const [url] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://192.168.1.5:3000/api/runs/import");
  });

  it("throws with the server's `detail` message on a non-ok JSON response", async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(422, { detail: "unsupported file format" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(importRunFile(new File(["x"], "run.gpx"))).rejects.toThrow("unsupported file format");
  });

  it("falls back to `error` when `detail` is absent", async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(400, { error: "bad request" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(importRunFile(new File(["x"], "run.gpx"))).rejects.toThrow("bad request");
  });

  it("falls back to a generic status message when the error body isn't parseable JSON", async () => {
    const res = {
      ok: false,
      status: 500,
      json: () => Promise.reject(new Error("not json")),
    } as unknown as Response;
    const fetchMock = vi.fn().mockResolvedValue(res);
    vi.stubGlobal("fetch", fetchMock);

    await expect(importRunFile(new File(["x"], "run.gpx"))).rejects.toThrow("import failed: 500");
  });
});

describe("the local day of an upload", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("sends the device's time zone with a file, as a field before it", async () => {
    vi.stubEnv("TZ", "Europe/Berlin");
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(201, {}));
    vi.stubGlobal("fetch", fetchMock);

    await importRunFile(new File(["x"], "run.gpx"));

    const form = fetchMock.mock.calls[0]![1].body as FormData;
    expect([...form.keys()]).toEqual(["timeZone", "fileHash", "file"]);
    expect(form.get("timeZone")).toBe("Europe/Berlin");
  });

  it("sends the local day of a manual run", async () => {
    vi.stubEnv("TZ", "Europe/Berlin");
    mockPost.mockResolvedValue({});
    const input = { name: null, startedAt: "2026-03-09T23:30:00.000Z", distanceM: 5000, durationS: 1500 };

    await logManualRun(input);

    expect(mockPost).toHaveBeenCalledWith("/api/runs", { ...input, localDate: "2026-03-10" });
  });
});

describe("submitLiveRun", () => {
  async function upload(input: Partial<Parameters<typeof submitLiveRun>[0]>) {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(201, {}));
    vi.stubGlobal("fetch", fetchMock);
    const point = { t: "2026-12-05T08:00:00.000Z", lat: 52.123456789012, lon: 13.5, ele: 34.56789, hr: null, cadence: null };
    await submitLiveRun({ clientId: "client-123", name: "Loop", plannedRouteId: "route-1", points: [point], ...input });
    return fetchMock.mock.calls[0]![1].body as FormData;
  }

  it("sends the name, route and clientId as fields before the file", async () => {
    const form = await upload({});

    expect([...form.keys()]).toEqual(["timeZone", "clientId", "name", "plannedRouteId", "file"]);
    expect(form.get("clientId")).toBe("client-123");
    expect(form.get("name")).toBe("Loop");
    expect(form.get("plannedRouteId")).toBe("route-1");
    expect((form.get("file") as File).name).toBe("live-run.gpx");
  });

  it("sends an empty name and no route for a free run", async () => {
    const form = await upload({ name: null, plannedRouteId: null });

    expect(form.get("name")).toBe("");
    expect(form.has("plannedRouteId")).toBe(false);
  });

  it("keeps the file small enough for a long recording", async () => {
    const form = await upload({});
    const gpx = await (form.get("file") as File).text();

    expect(gpx).toContain('<trkpt lat="52.1234568" lon="13.5"><ele>34.6</ele><time>2026-12-05T08:00:00.000Z</time></trkpt>');
  });
});
