/** `crypto.randomUUID` exists only in secure contexts; `getRandomValues` also works over plain
 *  HTTP. */
export function randomId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const PENDING_PREFIX = "pending:";

/** Marks records of a session whose user is not known yet (lib/ownerScope.ts). */
export const newPendingScope = (): string => PENDING_PREFIX + randomId();

export const isPendingScope = (scope: string): boolean => scope.startsWith(PENDING_PREFIX);
