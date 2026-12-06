import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OWNER_USER_ID, settings, type LiftrDb } from "@liftr/db";
import { and, eq } from "drizzle-orm";
import { EXPORTABLE_SETTING_KEYS, SETTING_KEYS, type SettingKey } from "@liftr/shared";
import { createTestDb } from "../helpers/testDb.js";
import { readSetting, writeSetting } from "~server/repositories/settingsRepository.js";

let db: LiftrDb;

beforeEach(() => {
  db = createTestDb();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const SAMPLES: { [K in SettingKey]: unknown } = {
  profile: { sex: "female", birthYear: 1990, experienceLevel: "intermediate", workoutsPerWeek: 4 },
  ownedEquipment: ["barbell", "dumbbell"],
  gymSetup: { barWeights: { barbell: 20, "ez-bar": 8 }, plates: [{ weightKg: 5, count: 4 }] },
  defaultBodyweightKg: 80,
};

async function storeRaw(key: string, value: string) {
  await db.insert(settings).values({ userId: OWNER_USER_ID, key, value });
}

describe("settings keys", () => {
  it.each(Object.values(SETTING_KEYS))("%s round-trips through writeSetting and readSetting", async (key) => {
    await writeSetting(db, OWNER_USER_ID, key, SAMPLES[key] as never);

    expect(readSetting(db, OWNER_USER_ID, key)).toEqual(SAMPLES[key]);
  });

  it("returns null for a key that was never written", () => {
    expect(readSetting(db, OWNER_USER_ID, SETTING_KEYS.profile)).toBeNull();
  });

  it("only exports the keys the definition marks", () => {
    expect([...EXPORTABLE_SETTING_KEYS].sort()).toEqual(["gymSetup", "ownedEquipment", "profile"]);
  });
});

describe("writeSetting", () => {
  it("rejects an unknown key and stores nothing", async () => {
    await expect(writeSetting(db, OWNER_USER_ID, "units" as never, "metric" as never)).rejects.toThrow(/unknown setting/i);

    const rows = db.select().from(settings).where(eq(settings.userId, OWNER_USER_ID)).all();
    expect(rows).toHaveLength(0);
  });

  it("rejects a value of the wrong shape and keeps the old one", async () => {
    await writeSetting(db, OWNER_USER_ID, "ownedEquipment", ["barbell"]);

    await expect(writeSetting(db, OWNER_USER_ID, "ownedEquipment", "barbell" as never)).rejects.toThrow();

    expect(readSetting(db, OWNER_USER_ID, "ownedEquipment")).toEqual(["barbell"]);
  });

  it("overwrites an existing key rather than erroring on conflict", async () => {
    await writeSetting(db, OWNER_USER_ID, "ownedEquipment", ["barbell"]);
    await writeSetting(db, OWNER_USER_ID, "ownedEquipment", ["barbell", "kettlebell"]);

    expect(readSetting(db, OWNER_USER_ID, "ownedEquipment")).toEqual(["barbell", "kettlebell"]);
  });

  it("does not affect other keys", async () => {
    await writeSetting(db, OWNER_USER_ID, "profile", { sex: "male" });
    await writeSetting(db, OWNER_USER_ID, "ownedEquipment", ["barbell"]);

    expect(readSetting(db, OWNER_USER_ID, "profile")).toEqual({ sex: "male" });
    expect(readSetting(db, OWNER_USER_ID, "ownedEquipment")).toEqual(["barbell"]);
  });
});

describe("readSetting", () => {
  it("falls back to null with a log line when the stored value has the wrong shape", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await storeRaw("profile", JSON.stringify({ sex: "robot", workoutsPerWeek: 99 }));

    expect(readSetting(db, OWNER_USER_ID, "profile")).toBeNull();
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0]![0])).toContain("profile");
  });

  it("falls back to null with a log line when the stored value is not JSON", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await storeRaw("defaultBodyweightKg", "not json{");

    expect(readSetting(db, OWNER_USER_ID, "defaultBodyweightKg")).toBeNull();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("keeps a stored value that carries fields this version does not know", async () => {
    await storeRaw("profile", JSON.stringify({ sex: "male", futureField: 1 }));

    expect(readSetting(db, OWNER_USER_ID, "profile")).toEqual({ sex: "male" });
  });

  it("returns null for an unknown key without touching the table", async () => {
    await storeRaw("units", JSON.stringify("metric"));

    expect(readSetting(db, OWNER_USER_ID, "units" as never)).toBeNull();
  });

  it("reads only the row of the given user", async () => {
    await writeSetting(db, OWNER_USER_ID, "profile", { sex: "male" });

    const row = db.select().from(settings).where(and(eq(settings.userId, OWNER_USER_ID), eq(settings.key, "profile"))).all();
    expect(row).toHaveLength(1);
    expect(readSetting(db, "someone-else", "profile")).toBeNull();
  });
});
