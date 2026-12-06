import { afterEach, describe, expect, it, vi } from "vitest";
import { creditedDay, dayInTimeZone, localDateString } from "@liftr/shared";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("localDateString", () => {
  it("gives the local day, not the UTC day", () => {
    vi.stubEnv("TZ", "Europe/Berlin");
    expect(localDateString(new Date("2026-03-09T23:30:00Z"))).toBe("2026-03-10");
    vi.stubEnv("TZ", "America/New_York");
    expect(localDateString(new Date("2026-03-10T02:00:00Z"))).toBe("2026-03-09");
  });
});

describe("creditedDay", () => {
  const instant = new Date("2026-03-01T23:30:00Z");

  it("takes a local day within one day of the UTC day", () => {
    for (const local of ["2026-02-28", "2026-03-01", "2026-03-02"]) {
      expect(creditedDay(local, instant)).toBe(local);
    }
  });

  it("falls back to the UTC day without a local day or with an implausible one", () => {
    for (const local of [undefined, "2026-03-03", "2026-02-27", "yesterday", ""]) {
      expect(creditedDay(local, instant), String(local)).toBe("2026-03-01");
    }
  });
});

describe("dayInTimeZone", () => {
  const instant = new Date("2026-03-09T23:30:00Z");

  it("gives the day of the instant in that zone", () => {
    expect(dayInTimeZone(instant, "Europe/Berlin")).toBe("2026-03-10");
    expect(dayInTimeZone(instant, "America/New_York")).toBe("2026-03-09");
  });

  it("gives nothing without a zone or with an unknown one", () => {
    expect(dayInTimeZone(instant, undefined)).toBeUndefined();
    expect(dayInTimeZone(instant, "Nowhere/Town")).toBeUndefined();
  });
});
