import { describe, expect, it } from "vitest";
import { createSetupCode } from "~server/lib/setupCode.js";

describe("createSetupCode with a preset", () => {
  it("accepts 12 characters or more, up to the length the setup route takes", () => {
    expect(createSetupCode("abcd-efgh-ijkl")).toBe("abcd-efgh-ijkl");
    expect(createSetupCode("a".repeat(128))).toBe("a".repeat(128));
  });

  it("treats a blank preset as none", () => {
    expect(createSetupCode(" - ")).toMatch(/^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
  });

  // Separators do not count: the comparison ignores them.
  it.each(["short", "abcd-efgh-ijk", "a-b-c-d-e-f-g-h-i-j-k", "a".repeat(129)])(
    "refuses %s without repeating it in the message",
    (preset) => {
      expect(() => createSetupCode(preset)).toThrow(/LIFTR_SETUP_CODE/);
      try {
        createSetupCode(preset);
      } catch (err) {
        expect((err as Error).message).not.toContain(preset);
      }
    },
  );
});
