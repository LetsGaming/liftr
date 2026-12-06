import { beforeEach, describe, expect, it } from "vitest";
import { i18n } from "../../../packages/client/src/i18n";
import {
  formatClock,
  formatClockLong,
  formatDateLong,
  formatDateShort,
  formatDateTime,
  formatDateTimeStyle,
  formatMonthDay,
  formatDecimal,
  formatDistanceKm,
  formatFixed,
  formatNumber,
  compareNames,
  formatDurationMinutes,
  formatPace,
  formatSpeedKmh,
} from "../../../packages/client/src/lib/format";

describe("formatClock", () => {
  it("formats sub-minute and multi-minute durations as m:ss", () => {
    expect(formatClock(5)).toBe("0:05");
    expect(formatClock(95)).toBe("1:35");
  });
});

describe("formatClockLong", () => {
  it("matches formatClock under an hour", () => {
    expect(formatClockLong(95)).toBe(formatClock(95));
  });

  it("rolls over to h:mm:ss past an hour", () => {
    expect(formatClockLong(3661)).toBe("1:01:01");
  });

  it("rounds fractional seconds before splitting", () => {
    expect(formatClockLong(3599.6)).toBe("1:00:00");
  });
});

describe("formatPace", () => {
  it("formats seconds/km as mm:ss/km", () => {
    expect(formatPace(330)).toBe("5:30/km");
  });

  it("renders an em dash for unknown pace", () => {
    expect(formatPace(null)).toBe("–");
  });
});

describe("formatSpeedKmh", () => {
  it("formats km/h to one decimal", () => {
    expect(formatSpeedKmh(10.96)).toBe("11,0 km/h");
  });

  it("uses the decimal point in English", () => {
    i18n.global.locale.value = "en";
    expect(formatSpeedKmh(10.96)).toBe("11.0 km/h");
  });

  it("renders an em dash for unknown speed", () => {
    expect(formatSpeedKmh(null)).toBe("–");
  });
});

describe("formatDurationMinutes", () => {
  it("rounds seconds to the nearest whole minute", () => {
    expect(formatDurationMinutes(90)).toBe("2 min");
    expect(formatDurationMinutes(89)).toBe("1 min");
  });
});

beforeEach(() => {
  i18n.global.locale.value = "de";
});

describe("formatDateLong", () => {
  it("formats an ISO date as a German long date", () => {
    expect(formatDateLong("2026-09-16T12:00:00.000Z")).toMatch(/^16\. September 2026$/);
  });

  it("follows the active locale without a reload", () => {
    i18n.global.locale.value = "en";
    expect(formatDateLong("2026-09-16T12:00:00.000Z")).toBe("16 September 2026");
  });
});

describe("formatNumber", () => {
  it("uses the German thousands separator", () => {
    expect(formatNumber(12345.6)).toBe("12.346");
  });

  it("uses the English thousands separator after switching the locale", () => {
    i18n.global.locale.value = "en";
    expect(formatNumber(12345.6)).toBe("12,346");
  });

  it("honours fraction digits with the locale decimal mark", () => {
    expect(formatNumber(1234.5, { maximumFractionDigits: 1 })).toBe("1.234,5");
    i18n.global.locale.value = "en";
    expect(formatNumber(1234.5, { maximumFractionDigits: 1 })).toBe("1,234.5");
  });
});

describe("formatDateShort, formatMonthDay and formatDateTime", () => {
  const iso = "2026-09-16T12:00:00.000Z";

  it("gives German forms", () => {
    expect(formatDateShort(iso)).toBe("16.09.2026");
    expect(formatMonthDay(iso)).toBe("16. Sept.");
    expect(formatDateTime(iso)).toMatch(/^16\.9\.2026, \d{1,2}:\d{2}:\d{2}$/);
  });

  it("gives English forms", () => {
    i18n.global.locale.value = "en";
    expect(formatDateShort(iso)).toBe("16/09/2026");
    expect(formatMonthDay(iso)).toBe("16 Sept");
    expect(formatDateTime(iso)).toMatch(/^16\/09\/2026, \d{2}:\d{2}:\d{2}$/);
  });
});

describe("compareNames", () => {
  it("sorts umlauts by the active locale rules", () => {
    expect(["Zug", "Äpfel", "Apfel"].sort(compareNames)).toEqual(["Apfel", "Äpfel", "Zug"]);
    i18n.global.locale.value = "en";
    expect(["Zug", "Äpfel", "Apfel"].sort(compareNames)).toEqual(["Apfel", "Äpfel", "Zug"]);
  });
});

describe("formatDistanceKm", () => {
  it("uses the German decimal comma and keeps fixed decimals", () => {
    expect(formatDistanceKm(5200)).toBe("5,20 km");
    expect(formatDistanceKm(5200, 1)).toBe("5,2 km");
    expect(formatDistanceKm(null)).toBe("–");
  });

  it("uses the English decimal point", () => {
    i18n.global.locale.value = "en";
    expect(formatDistanceKm(5200)).toBe("5.20 km");
  });
});

describe("formatDecimal and formatFixed", () => {
  it("drops trailing zeros for weights", () => {
    expect(formatDecimal(82.5)).toBe("82,5");
    expect(formatDecimal(80)).toBe("80");
    expect(formatDecimal(1.255)).toBe("1,26");
    i18n.global.locale.value = "en";
    expect(formatDecimal(82.5)).toBe("82.5");
  });

  it("keeps fixed fraction digits and can skip grouping", () => {
    expect(formatFixed(1234.5, 2)).toBe("1.234,50");
    expect(formatFixed(1234.5, 2, false)).toBe("1234,50");
    i18n.global.locale.value = "en";
    expect(formatFixed(1234.5, 2, false)).toBe("1234.50");
  });
});

describe("formatDateTimeStyle", () => {
  const ms = Date.UTC(2026, 11, 6, 9, 5);

  it("gives the German short form", () => {
    expect(formatDateTimeStyle(ms, "short", "short")).toMatch(/^06\.12\.26, \d{2}:\d{2}$/);
  });

  it("gives the English day-first short form like the other dates", () => {
    i18n.global.locale.value = "en";
    expect(formatDateTimeStyle(ms, "short", "short")).toMatch(/^06\/12\/2026, \d{2}:\d{2}$/);
  });
});
