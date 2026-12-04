import { createHash, randomInt, timingSafeEqual } from "node:crypto";

/** Without 0/O and 1/I, which are easy to confuse when copied from a log by hand. */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const GROUPS = 4;
const GROUP_LENGTH = 4;

function normalize(code: string): string {
  return code.replace(/[\s-]/g, "").toUpperCase();
}

/** The code that proves a first-time setup request comes from someone who can read the server log.
 *  It lives only in memory, so a restart makes a new one unless `preset` is given. */
export function createSetupCode(preset?: string): string {
  if (preset && normalize(preset)) return preset.trim();
  const group = () => Array.from({ length: GROUP_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
  return Array.from({ length: GROUPS }, group).join("-");
}

export function matchesSetupCode(input: string, code: string): boolean {
  const digest = (value: string) => createHash("sha256").update(normalize(value)).digest();
  return timingSafeEqual(digest(input), digest(code));
}
