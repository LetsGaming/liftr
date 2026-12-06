import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~client/lib/api", () => ({
  apiBase: vi.fn(() => ""),
  getToken: vi.fn(() => ""),
}));

import { apiBase, getToken } from "~client/lib/api";
import { ExportError, fetchExportZip } from "~client/services/exportService";

const mockApiBase = vi.mocked(apiBase);
const mockGetToken = vi.mocked(getToken);

function fakeResponse(status: number, blob?: Blob, body: unknown = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    blob: () => Promise.resolve(blob ?? new Blob()),
    json: () => Promise.resolve(body),
  } as Response;
}

beforeEach(() => {
  mockApiBase.mockReturnValue("");
  mockGetToken.mockReturnValue("");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("fetchExportZip", () => {
  it("fetches apiBase() + /api/export.zip", async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(200));
    vi.stubGlobal("fetch", fetchMock);

    await fetchExportZip();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/export.zip");
  });

  it("prefixes the URL with a non-empty apiBase() (native/Capacitor case)", async () => {
    mockApiBase.mockReturnValue("https://lan-server:3000");
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(200));
    vi.stubGlobal("fetch", fetchMock);

    await fetchExportZip();

    const [url] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://lan-server:3000/api/export.zip");
  });

  it("sends an empty headers object when no token is set", async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(200));
    vi.stubGlobal("fetch", fetchMock);

    await fetchExportZip();

    const [, init] = fetchMock.mock.calls[0]!;
    expect(init.headers).toEqual({});
  });

  it("sends a Bearer Authorization header once a token is set", async () => {
    mockGetToken.mockReturnValue("my-token");
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(200));
    vi.stubGlobal("fetch", fetchMock);

    await fetchExportZip();

    const [, init] = fetchMock.mock.calls[0]!;
    expect(init.headers).toEqual({ Authorization: "Bearer my-token" });
  });

  it("resolves with the response's blob on success", async () => {
    const blob = new Blob(["zip-bytes"]);
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(200, blob));
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchExportZip();

    expect(result).toBe(blob);
  });

  it("throws an ExportError with reason failed on a plain server error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(fakeResponse(500)));

    await expect(fetchExportZip()).rejects.toMatchObject({ name: "ExportError", reason: "failed" });
  });

  it("maps a refused second export to busy, a spent rate limit to rateLimited, and 413 to tooLarge", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(fakeResponse(409, undefined, { error: "export_in_progress" })));
    await expect(fetchExportZip()).rejects.toMatchObject({ reason: "busy" });

    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(fakeResponse(429, undefined, { error: "rate_limited" })));
    await expect(fetchExportZip()).rejects.toMatchObject({ reason: "rateLimited" });

    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(fakeResponse(413, undefined, { error: "export_too_large" })));
    await expect(fetchExportZip()).rejects.toMatchObject({ reason: "tooLarge" });
  });

  it("maps a body that breaks off or does not fit in memory to incomplete, not a raw TypeError", async () => {
    const res = { ...fakeResponse(200), blob: () => Promise.reject(new TypeError("network error")) } as Response;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(res));

    const err = await fetchExportZip().catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ExportError);
    expect(err).toMatchObject({ reason: "incomplete" });
  });

  it("maps a network failure before any response to failed", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    await expect(fetchExportZip()).rejects.toMatchObject({ reason: "failed" });
  });
});
