// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { runUploadErrorMessage } from "~client/lib/errorMessages";

describe("runUploadErrorMessage", () => {
  it("names the size limit and the FIT export", () => {
    const message = runUploadErrorMessage("payload_too_large", "fallback");

    expect(message).toContain("10 MiB");
    expect(message).toContain("FIT");
  });

  it("translates a file that is too complex to read, and a busy server", () => {
    for (const code of ["file_too_complex", "server_busy"]) {
      const message = runUploadErrorMessage(code, "fallback");
      expect(message, code).not.toBe("fallback");
      expect(message, code).not.toContain("_");
    }
  });

  it("falls back for any other code", () => {
    expect(runUploadErrorMessage("no trackpoints found in GPX file", "fallback")).toBe("fallback");
  });
});
