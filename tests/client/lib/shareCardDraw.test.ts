// @vitest-environment jsdom
//
// Smoke test for drawWorkoutCard: a recording stand-in for CanvasRenderingContext2D (no native
// canvas package) with a simple width model for measureText. It checks that every model shape
// draws without throwing, produces finite coordinates, and keeps text inside the card.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CARD_DIMENSIONS, TIERS, TIER_DIVISION_COUNT, type WorkoutCardModel } from "@liftr/shared";
import { drawWorkoutCard } from "~client/lib/shareCard";
import { i18n } from "~client/i18n";

interface TextCall {
  text: string;
  x: number;
  y: number;
  font: string;
  align: string;
  width: number;
}

class FakeContext {
  fillStyle: unknown = "#000";
  strokeStyle: unknown = "#000";
  font = "10px sans-serif";
  textAlign = "left";
  textBaseline = "alphabetic";
  lineWidth = 1;
  lineCap = "butt";
  lineJoin = "miter";
  globalAlpha = 1;
  globalCompositeOperation = "source-over";
  texts: TextCall[] = [];
  rects: number[][] = [];
  images = 0;
  strokes = 0;
  fills = 0;
  numbers: number[] = [];
  private stack = 0;
  private track(...n: number[]): void {
    this.numbers.push(...n);
  }
  measureText = (text: string): { width: number } => {
    const size = Number(/(\d+(?:\.\d+)?)px/.exec(this.font)?.[1] ?? 10);
    return { width: text.length * size * 0.6 };
  };
  fillText = (text: string, x: number, y: number): void => {
    this.track(x, y);
    this.texts.push({ text, x, y, font: this.font, align: this.textAlign, width: this.measureText(text).width });
  };
  fillRect = (x: number, y: number, w: number, h: number): void => {
    this.track(x, y, w, h);
    this.rects.push([x, y, w, h]);
  };
  drawImage = (_img: unknown, ...n: number[]): void => {
    this.track(...n);
    this.images++;
  };
  createLinearGradient = (...n: number[]) => (this.track(...n), { addColorStop: vi.fn() });
  createRadialGradient = (...n: number[]) => (this.track(...n), { addColorStop: vi.fn() });
  beginPath = vi.fn();
  closePath = vi.fn();
  moveTo = (...n: number[]): void => this.track(...n);
  lineTo = (...n: number[]): void => this.track(...n);
  arcTo = (...n: number[]): void => this.track(...n);
  arc = (...n: number[]): void => this.track(...n);
  ellipse = (...n: number[]): void => this.track(...n);
  roundRect = (...n: number[]): void => this.track(...n);
  translate = (...n: number[]): void => this.track(...n);
  scale = (...n: number[]): void => this.track(...n);
  rotate = (...n: number[]): void => this.track(...n);
  fill = (): void => void this.fills++;
  stroke = (): void => void this.strokes++;
  save = (): void => void this.stack++;
  restore = (): void => {
    this.stack--;
    expect(this.stack).toBeGreaterThanOrEqual(0);
  };
  get openSaves(): number {
    return this.stack;
  }
}

async function draw(model: WorkoutCardModel): Promise<{ ctx: FakeContext; canvas: { width: number; height: number } }> {
  const ctx = new FakeContext();
  const canvas = { width: 0, height: 0, style: {} as Record<string, string>, getContext: () => ctx };
  await drawWorkoutCard(canvas as unknown as HTMLCanvasElement, model);
  return { ctx, canvas };
}

function baseModel(over: Partial<WorkoutCardModel> = {}): WorkoutCardModel {
  return {
    kind: "workout",
    routineName: "Push Day",
    dateLabel: "4. Dez. 2026",
    durationLabel: "52:10",
    volumeKg: 12345.5,
    setCount: 18,
    prCount: 2,
    exercises: [
      { name: "Bankdrücken", sets: [{ weightKg: 82.5, reps: 8, isWarmup: false }, { weightKg: null, reps: 12, isWarmup: true }] },
      { name: "Schulterdrücken", sets: [{ weightKg: 40, reps: 10, isWarmup: false }] },
    ],
    muscles: { primary: ["chest"], secondary: ["triceps"] },
    tier: { tier: "athlete", division: 2, level: 12 },
    topRankUp: { exerciseName: "Bankdrücken", tier: "lifter", division: 3, isPr: false },
    ...over,
  };
}

function expectSane(ctx: FakeContext, width: number): void {
  expect(ctx.texts.length).toBeGreaterThan(0);
  expect(ctx.rects.length).toBeGreaterThan(0);
  expect(ctx.fills + ctx.strokes).toBeGreaterThan(0);
  expect(ctx.numbers.every((n) => Number.isFinite(n))).toBe(true);
  expect(ctx.openSaves).toBe(0);
  for (const t of ctx.texts) {
    expect(Number.isFinite(t.width)).toBe(true);
    const left = t.align === "center" ? t.x - t.width / 2 : t.align === "right" ? t.x - t.width : t.x;
    expect(left, `"${t.text}" starts left of the card`).toBeGreaterThanOrEqual(0);
    expect(left + t.width, `"${t.text}" runs past the card width`).toBeLessThanOrEqual(width);
  }
}

beforeEach(() => {
  vi.stubGlobal("Path2D", class {});
  vi.stubGlobal(
    "Image",
    class {
      onload: (() => void) | null = null;
      crossOrigin = "";
      set src(_v: string) {
        queueMicrotask(() => this.onload?.());
      }
    },
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  i18n.global.locale.value = "de";
});

const LOCALES = ["de", "en"] as const;

describe.each(LOCALES)("share card drawing (%s)", (locale) => {
  beforeEach(() => {
    i18n.global.locale.value = locale;
  });

  it("empty, long and tiered models draw", async () => {
    const empty = baseModel({
      routineName: "",
      volumeKg: 0,
      setCount: 0,
      prCount: 0,
      exercises: [],
      muscles: { primary: [], secondary: [] },
      tier: null,
      topRankUp: null,
    });
    const { ctx, canvas } = await draw(empty);
    expectSane(ctx, CARD_DIMENSIONS.square.width);
    expect(canvas.width).toBe(CARD_DIMENSIONS.square.width * 2);
  });

  it("keeps very long names and many rows inside the card", async () => {
    const long = baseModel({
      routineName: "Ganzkoerper Kraftausdauer Hypertrophie Spezialtraining Wochenende",
      topRankUp: { exerciseName: "Schraegbankdruecken mit Kurzhanteln und Pause", tier: "elite", division: 2, isPr: false },
      exercises: Array.from({ length: 40 }, (_, i) => ({
        name: `Uebung mit einem extrem langen Namen Nummer ${i} fuer den Test`,
        sets: Array.from({ length: 12 }, (_, s) => ({ weightKg: 100.25 + s, reps: 8 + s, isWarmup: s === 0 })),
      })),
    });
    const { ctx } = await draw(long);
    expectSane(ctx, CARD_DIMENSIONS.story.width);
  });

  it("draws a model with a long exercise list below the compression threshold", async () => {
    const many = baseModel({
      exercises: Array.from({ length: 9 }, (_, i) => ({
        name: `Exercise ${i}`,
        sets: Array.from({ length: 10 }, () => ({ weightKg: 62.5, reps: 10, isWarmup: false })),
      })),
    });
    const { ctx } = await draw(many);
    expectSane(ctx, CARD_DIMENSIONS.square.width);
  });

  it("draws every tier and division, including apex", async () => {
    for (const tier of TIERS) {
      for (let division = 1; division <= TIER_DIVISION_COUNT[tier]; division++) {
        for (const topRankUp of [null, { exerciseName: "Squat", tier, division, isPr: false }, { exerciseName: "Squat", tier, division, isPr: true }]) {
          const { ctx } = await draw(baseModel({ tier: { tier, division, level: 99 }, topRankUp }));
          expectSane(ctx, CARD_DIMENSIONS.square.width);
        }
      }
    }
  });

  it("shows the decimal separator of the locale", async () => {
    const { ctx } = await draw(baseModel());
    const all = ctx.texts.map((t) => t.text).join("|");
    expect(all).toContain(locale === "de" ? "82,5" : "82.5");
  });
});
