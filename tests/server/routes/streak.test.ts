import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OWNER_USER_ID, settings, streaks, type LiftrDb } from "@liftr/db";
import { registerStreakRoutes } from "~server/routes/streak.js";
import { createTestApp } from "../helpers/testApp.js";

describe("GET /api/streak", () => {
  let app: Awaited<ReturnType<typeof createTestApp>>["app"];
  let db: LiftrDb;

  beforeEach(async () => {
    const testApp = await createTestApp();
    app = testApp.app;
    db = testApp.db;
    registerStreakRoutes(app, db);
    // a Monday, late in the evening in UTC
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-09T23:30:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const credit = (...dates: string[]) =>
    db.insert(streaks).values(dates.map((date) => ({ userId: OWNER_USER_ID, date, kind: "workout" as const })));
  const get = async (query = "") => {
    const res = await app.inject({ method: "GET", url: `/api/streak${query}` });
    expect(res.statusCode).toBe(200);
    return res.json();
  };

  it("returns a zero streak with the allowance for 3 per week when nothing has ever been logged", async () => {
    expect(await get()).toEqual({ streak: 0, tokensRemaining: 4 });
  });

  it("counts back-to-back activity days ending today as the streak", async () => {
    await credit("2026-03-08", "2026-03-09");

    expect(await get()).toEqual({ streak: 2, tokensRemaining: 4 });
  });

  it("derives the weekly allowance from workoutsPerWeek in the onboarding profile", async () => {
    await db.insert(settings).values({ userId: OWNER_USER_ID, key: "profile", value: JSON.stringify({ workoutsPerWeek: 2 }) });

    expect(await get()).toEqual({ streak: 0, tokensRemaining: 5 });
  });

  it("counts a local day that is already tomorrow in UTC terms", async () => {
    await credit("2026-03-09", "2026-03-10");

    expect((await get()).streak).toBe(2);
  });

  describe("with the client's date", () => {
    beforeEach(async () => {
      // Tuesday in UTC, still Monday west of it. At 7 per week every finished rest day ends the streak.
      vi.setSystemTime(new Date("2026-03-10T02:00:00Z"));
      await db.insert(settings).values({ userId: OWNER_USER_ID, key: "profile", value: JSON.stringify({ workoutsPerWeek: 7 }) });
      await credit("2026-03-08");
    });

    it("does not treat the unfinished local day as a rest day", async () => {
      expect((await get("?date=2026-03-09")).streak).toBe(1);
    });

    it("keeps the server's own day without a date or with an unusable one", async () => {
      for (const query of ["", "?date=2026-03-01", "?date=soon", "?date=2026-03-09&date=2026-03-09"]) {
        expect((await get(query)).streak, query).toBe(0);
      }
    });
  });
});
