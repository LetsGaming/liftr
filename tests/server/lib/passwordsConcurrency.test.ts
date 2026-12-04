import { describe, expect, it, vi } from "vitest";
import { hashPassword, verifyPassword } from "~server/lib/passwords.js";

const scryptRuns = vi.hoisted(() => ({ active: 0, peak: 0 }));

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  const scrypt = (
    password: string,
    salt: Buffer,
    keylen: number,
    options: import("node:crypto").ScryptOptions,
    callback: (err: Error | null, derived: Buffer) => void,
  ) => {
    scryptRuns.active++;
    scryptRuns.peak = Math.max(scryptRuns.peak, scryptRuns.active);
    actual.scrypt(password, salt, keylen, options, (err, derived) => {
      scryptRuns.active--;
      callback(err, derived);
    });
  };
  return { ...actual, scrypt, default: { ...actual, scrypt } };
});

describe("password hashing load", () => {
  it("runs at most 2 password hashes at once", async () => {
    const stored = await hashPassword("correct horse");
    scryptRuns.peak = 0;
    const results = await Promise.all([
      hashPassword("a"),
      hashPassword("b"),
      hashPassword("c"),
      verifyPassword("correct horse", stored),
      verifyPassword("correct horse", stored),
      verifyPassword("wrong", stored),
    ]);
    expect(scryptRuns.peak).toBe(2);
    expect(results.slice(3)).toEqual([true, true, false]);
  });

  it("rejects with 429 once the queue is full, and accepts work again afterwards", async () => {
    const results = await Promise.allSettled(Array.from({ length: 30 }, () => hashPassword("burst")));
    const rejected = results.filter((r) => r.status === "rejected");
    expect(results.length - rejected.length).toBe(10);
    for (const r of rejected) expect(r.reason).toMatchObject({ statusCode: 429 });
    await expect(hashPassword("after the burst")).resolves.toMatch(/^scrypt:/);
  });

  // A full queue is not a wrong password: a `false` here would answer 401 and hide the overload.
  it("does not report a full queue as a wrong password", async () => {
    const stored = await hashPassword("correct horse");
    const results = await Promise.allSettled(Array.from({ length: 30 }, () => verifyPassword("correct horse", stored)));
    expect(results.some((r) => r.status === "rejected")).toBe(true);
    expect(results.some((r) => r.status === "fulfilled" && r.value === false)).toBe(false);
  });
});
