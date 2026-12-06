import { describe, expect, it } from "vitest";
import { parseNumberInput } from "~client/lib/parseNumberInput";

describe("parseNumberInput", () => {
  it.each([
    ["82,5", 82.5],
    ["82.5", 82.5],
    [" 12 ", 12],
    [",5", 0.5],
    ["7.", 7],
    ["0", 0],
  ])("reads %j as %d", (text, expected) => {
    expect(parseNumberInput(text)).toBe(expected);
  });

  it.each(["", "  ", "abc", "0x10", "1e3", "Infinity", "NaN", "1,2,3", "8 2", "--5", "+5"])("returns null for %j", (text) => {
    expect(parseNumberInput(text)).toBeNull();
  });
});
