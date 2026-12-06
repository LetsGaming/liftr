// @vitest-environment jsdom
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useManualRunEntry } from "~client/composables/useManualRunEntry";

beforeEach(() => {
  setActivePinia(createPinia());
  vi.stubEnv("TZ", "Europe/Berlin");
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-03-09T23:30:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("useManualRunEntry", () => {
  it("starts with the local day, not the UTC day", () => {
    expect(useManualRunEntry(() => {}).manualDate.value).toBe("2026-03-10");
  });
});
