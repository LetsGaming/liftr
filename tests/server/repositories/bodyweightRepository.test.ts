import { beforeEach, describe, expect, it } from "vitest";
import { bodyweightLogs, OWNER_USER_ID, type LiftrDb } from "@liftr/db";
import { findAllBodyweightLogs, findLatestBodyweightLog, findRecentBodyweightLogs, upsertBodyweightLog } from "~server/repositories/bodyweightRepository.js";
import { getCurrentBodyweightKg } from "~server/services/rankService.js";
import { createTestDb } from "../helpers/testDb.js";

let db: LiftrDb;

beforeEach(() => {
  db = createTestDb();
});

async function insertLog(date: string, weightKg: number) {
  const [row] = await db.insert(bodyweightLogs).values({ userId: OWNER_USER_ID, date, weightKg }).returning();
  return row!;
}

describe("findRecentBodyweightLogs", () => {
  it("returns an empty array when there are no logs", async () => {
    const result = await findRecentBodyweightLogs(db, OWNER_USER_ID);
    expect(result).toEqual([]);
  });

  it("orders logs most-recent-date first", async () => {
    await insertLog("2026-09-01", 80);
    await insertLog("2026-09-05", 81);
    await insertLog("2026-09-03", 80.5);

    const result = await findRecentBodyweightLogs(db, OWNER_USER_ID);

    expect(result.map((r) => r.date)).toEqual(["2026-09-05", "2026-09-03", "2026-09-01"]);
  });

  it("caps the returned rows at the given limit", async () => {
    await insertLog("2026-09-01", 80);
    await insertLog("2026-09-02", 80);
    await insertLog("2026-09-03", 80);

    const result = await findRecentBodyweightLogs(db, OWNER_USER_ID, 2);

    expect(result).toHaveLength(2);
    expect(result.map((r) => r.date)).toEqual(["2026-09-03", "2026-09-02"]);
  });

  it("defaults the limit to 60", async () => {
    for (let i = 0; i < 61; i++) {
      const date = new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
      await insertLog(date, 80);
    }

    const result = await findRecentBodyweightLogs(db, OWNER_USER_ID);

    expect(result).toHaveLength(60);
  });
});

describe("findLatestBodyweightLog", () => {
  it("returns undefined when there are no logs", async () => {
    const result = await findLatestBodyweightLog(db, OWNER_USER_ID);
    expect(result).toBeUndefined();
  });

  it("returns the log with the most recent date", async () => {
    await insertLog("2026-08-01", 79);
    await insertLog("2026-09-01", 82);

    const result = await findLatestBodyweightLog(db, OWNER_USER_ID);

    expect(result?.date).toBe("2026-09-01");
    expect(result?.weightKg).toBe(82);
  });
});

describe("upsertBodyweightLog", () => {
  it("inserts a new row when no log exists for that date", async () => {
    const row = await upsertBodyweightLog(db, OWNER_USER_ID, "2026-09-07", 78.5);

    expect(row.date).toBe("2026-09-07");
    expect(row.weightKg).toBe(78.5);

    const all = await db.query.bodyweightLogs.findMany();
    expect(all).toHaveLength(1);
  });

  it("overwrites the existing row's weight for that date rather than inserting a duplicate", async () => {
    const first = await upsertBodyweightLog(db, OWNER_USER_ID, "2026-09-07", 78.5);

    const second = await upsertBodyweightLog(db, OWNER_USER_ID, "2026-09-07", 79.2);

    expect(second.id).toBe(first.id);
    expect(second.weightKg).toBe(79.2);

    const all = await db.query.bodyweightLogs.findMany();
    expect(all).toHaveLength(1);
    expect(all[0]?.weightKg).toBe(79.2);
  });

  it("does not affect a log on a different date", async () => {
    await upsertBodyweightLog(db, OWNER_USER_ID, "2026-09-06", 78);
    await upsertBodyweightLog(db, OWNER_USER_ID, "2026-09-07", 79);

    const all = await db.query.bodyweightLogs.findMany();
    expect(all).toHaveLength(2);
  });
});

describe("two rows for one day", () => {
  it("every read lets the row written later win", async () => {
    await insertLog("2026-09-01", 70);
    for (let i = 0; i < 20; i++) {
      await insertLog("2026-09-02", 80 + i);
    }

    expect((await findLatestBodyweightLog(db, OWNER_USER_ID))?.weightKg).toBe(99);
    expect(getCurrentBodyweightKg(db, OWNER_USER_ID)).toBe(99);
    const recent = await findRecentBodyweightLogs(db, OWNER_USER_ID);
    expect(recent[0]?.weightKg).toBe(99);
    const all = await findAllBodyweightLogs(db, OWNER_USER_ID);
    expect(all.at(-1)?.weightKg).toBe(99);
    expect(all.map((r) => r.date)).toEqual(["2026-09-01", ...Array<string>(20).fill("2026-09-02")]);
  });

  it("the current weight equals the one with only the winner", async () => {
    await insertLog("2026-09-02", 60);
    await insertLog("2026-09-02", 85);
    const withDuplicate = getCurrentBodyweightKg(db, OWNER_USER_ID);

    const clean = createTestDb();
    await clean.insert(bodyweightLogs).values({ userId: OWNER_USER_ID, date: "2026-09-02", weightKg: 85 });

    expect(withDuplicate).toBe(getCurrentBodyweightKg(clean, OWNER_USER_ID));
  });

  it("an upsert changes the row that reads see, and never adds one", async () => {
    await insertLog("2026-09-02", 60);
    const second = await insertLog("2026-09-02", 85);

    const row = await upsertBodyweightLog(db, OWNER_USER_ID, "2026-09-02", 90);

    expect(row.id).toBe(second.id);
    expect((await findLatestBodyweightLog(db, OWNER_USER_ID))?.weightKg).toBe(90);
    expect(await db.query.bodyweightLogs.findMany()).toHaveLength(2);
  });
});
