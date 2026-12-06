import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~client/lib/api", () => ({
  api: { download: vi.fn() },
  apiBase: vi.fn(() => ""),
  ApiError: class ApiError extends Error {
    constructor(
      message: string,
      public status: number,
      public detail?: string,
      public code?: string,
    ) {
      super(message);
    }
  },
}));

import { api, ApiError, apiBase } from "~client/lib/api";
import { ExportError, fetchExportZip } from "~client/services/exportService";

const mockDownload = vi.mocked(api.download);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(apiBase).mockReturnValue("");
});

const refused = (status: number, code?: string) => new ApiError(`GET /api/export.zip failed: ${status}`, status, undefined, code);

describe("fetchExportZip", () => {
  it("downloads /api/export.zip through api.download", async () => {
    mockDownload.mockResolvedValue(new Blob());

    await fetchExportZip();

    expect(mockDownload).toHaveBeenCalledExactlyOnceWith("/api/export.zip");
  });

  it("resolves with the blob on success", async () => {
    const blob = new Blob(["zip-bytes"]);
    mockDownload.mockResolvedValue(blob);

    expect(await fetchExportZip()).toBe(blob);
  });

  it("throws an ExportError with reason failed on a plain server error", async () => {
    mockDownload.mockRejectedValue(refused(500));

    await expect(fetchExportZip()).rejects.toMatchObject({ name: "ExportError", reason: "failed" });
  });

  it("maps a refused second export to busy, a spent rate limit to rateLimited, and 413 to tooLarge", async () => {
    mockDownload.mockRejectedValueOnce(refused(409, "export_in_progress"));
    await expect(fetchExportZip()).rejects.toMatchObject({ reason: "busy" });

    mockDownload.mockRejectedValueOnce(refused(429, "rate_limited"));
    await expect(fetchExportZip()).rejects.toMatchObject({ reason: "rateLimited" });

    mockDownload.mockRejectedValueOnce(refused(413, "export_too_large"));
    await expect(fetchExportZip()).rejects.toMatchObject({ reason: "tooLarge" });
  });

  it("maps a body that breaks off or does not fit in memory to incomplete", async () => {
    mockDownload.mockRejectedValue(new ApiError("GET /api/export.zip body failed", 0, "incomplete"));

    const err = await fetchExportZip().catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ExportError);
    expect(err).toMatchObject({ reason: "incomplete" });
  });

  it("maps a timeout and a network failure before any response to failed", async () => {
    mockDownload.mockRejectedValueOnce(new ApiError("GET /api/export.zip timed out", 0, "timeout"));
    await expect(fetchExportZip()).rejects.toMatchObject({ reason: "failed" });

    mockDownload.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(fetchExportZip()).rejects.toMatchObject({ reason: "failed" });
  });
});
