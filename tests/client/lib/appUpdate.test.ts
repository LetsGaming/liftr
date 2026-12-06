// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  errorKey,
  formatBytes,
  isSnoozed,
  readPending,
  snooze,
  summarizeNotes,
  writePending,
  clearPending,
} from "~client/lib/appUpdate";

const DAY = 24 * 3600_000;

beforeEach(() => localStorage.clear());

describe("snooze", () => {
  it("hides the popup for the same tag for one day", () => {
    snooze("v1.2.0", 1000);
    expect(isSnoozed("v1.2.0", 1000 + DAY - 1)).toBe(true);
    expect(isSnoozed("v1.2.0", 1000 + DAY)).toBe(false);
  });

  it("does not hide a newer tag", () => {
    snooze("v1.2.0", 1000);
    expect(isSnoozed("v1.3.0", 2000)).toBe(false);
  });

  it("survives broken storage content", () => {
    localStorage.setItem("liftr.update.snoozed", "{nope");
    expect(isSnoozed("v1.2.0", 1)).toBe(false);
  });
});

describe("pending install", () => {
  it("stores the tag and clears it", () => {
    writePending("v1.2.0", 5);
    expect(readPending()).toEqual({ tag: "v1.2.0", at: 5 });
    clearPending();
    expect(readPending()).toBeNull();
  });

  it("ignores broken content", () => {
    localStorage.setItem("liftr.update.pending", JSON.stringify({ tag: 3 }));
    expect(readPending()).toBeNull();
  });
});

describe("summarizeNotes", () => {
  it("drops headings and blank lines and keeps at most 8 lines", () => {
    const notes = ["## Added", "", ...Array.from({ length: 12 }, (_, i) => `- item ${i}`)].join("\n");
    const lines = summarizeNotes(notes).split("\n");
    expect(lines).toHaveLength(8);
    expect(lines[0]).toBe("- item 0");
  });

  it("returns an empty string for empty notes", () => {
    expect(summarizeNotes("")).toBe("");
  });
});

describe("formatBytes", () => {
  it("shows megabytes with one decimal", () => {
    expect(formatBytes(6_773_895)).toMatch(/6[.,]5 MB/);
    expect(formatBytes(512 * 1024)).toMatch(/512 KB/);
  });
});

describe("errorKey", () => {
  it("maps native codes to message keys and falls back to unknown", () => {
    expect(errorKey("digest_mismatch")).toBe("update.errors.digestMismatch");
    expect(errorKey("signature_mismatch")).toBe("update.errors.signatureMismatch");
    expect(errorKey("something_new")).toBe("update.errors.unknown");
    expect(errorKey(undefined)).toBe("update.errors.unknown");
  });
});
