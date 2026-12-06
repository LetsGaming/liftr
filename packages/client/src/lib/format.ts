import { SOURCE_LOCALE, type Locale } from "@liftr/shared";
import { i18n } from "../i18n";

/** The one place that maps a UI language to an Intl tag. A new language adds a line here. */
const INTL_TAGS: Record<Locale, string> = {
  de: "de-DE",
  en: "en-GB",
};

/** Intl tag of the active UI language. Read at call time, so a language switch applies to the
 *  next render without a reload. */
function intlTag(): string {
  return INTL_TAGS[i18n.global.locale.value as Locale] ?? INTL_TAGS[SOURCE_LOCALE];
}

/** Number in the active language, e.g. 12345.6 -> "12.346" (de) or "12,346" (en). Whole numbers
 *  by default. */
export function formatNumber(value: number, options: Intl.NumberFormatOptions = { maximumFractionDigits: 0 }): string {
  return value.toLocaleString(intlTag(), options);
}

/** Number with up to `maxFractionDigits` decimals and no trailing zeros, e.g. 82.5 -> "82,5" (de).
 *  For weights and similar values that are whole most of the time. */
export function formatDecimal(value: number, maxFractionDigits = 2): string {
  return formatNumber(value, { maximumFractionDigits: maxFractionDigits });
}

/** Number with exactly `digits` decimals, e.g. 5.2 -> "5,20" (de). `grouping: false` leaves out the
 *  thousands separator, for text a person edits in an input field. */
export function formatFixed(value: number, digits: number, grouping = true): string {
  return formatNumber(value, { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: grouping });
}

/** Date and time in the active language's default numeric form. */
export function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString(intlTag());
}

/** Timestamp (ms) with Intl date and time styles in the active language, e.g. "short"/"short". */
export function formatDateTimeStyle(
  ms: number,
  dateStyle: "short" | "medium",
  timeStyle: "short",
): string {
  return new Date(ms).toLocaleString(intlTag(), { dateStyle, timeStyle });
}

/** Day and short month, e.g. "16. Sept." (de) or "16 Sept" (en). */
export function formatMonthDay(iso: string): string {
  return new Date(iso).toLocaleDateString(intlTag(), { day: "2-digit", month: "short" });
}

/** Sort comparator for display names, using the active language's collation rules. */
export function compareNames(a: string, b: string): number {
  return a.localeCompare(b, intlTag());
}

/** `m:ss`, e.g. 95 -> "1:35". Was reimplemented separately in RestTimer.vue, ArrangeStep.vue,
 *  and RunDetail.vue's pace formatter. */
export function formatClock(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** Long date in the active language, e.g. "16. September 2026" (de) or "16 September 2026" (en). Was reimplemented separately in
 *  ExerciseHistoryList.vue, RunDetail.vue, WorkoutDetail.vue, and useWorkoutShareCard.ts. */
export function formatDateLong(iso: string): string {
  return new Date(iso).toLocaleDateString(intlTag(), { day: "2-digit", month: "long", year: "numeric" });
}

/** `m:ss`, rolling over to `h:mm:ss` once it crosses an hour (race/run durations can). Was
 *  reimplemented separately in RecordsPage.vue's formatRaceTime and LiveRunScreen.vue's
 *  fmtDuration. */
export function formatClockLong(seconds: number): string {
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  if (hours <= 0) return formatClock(total);
  const minutes = Math.floor((total % 3600) / 60);
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

/** Pace (seconds/km) as `mm:ss/km`, or an em dash when unknown. Was reimplemented separately in
 *  RunDetail.vue, LiveRunScreen.vue, and RunReplay.vue. */
export function formatPace(sPerKm: number | null): string {
  if (sPerKm == null) return "–";
  return `${formatClock(Math.round(sPerKm))}/km`;
}

/** Duration rounded to the nearest whole minute, e.g. "42 min". Was reimplemented separately in
 *  RunDetail.vue, WorkoutDetail.vue, and useWorkoutFinish.ts. */
export function formatDurationMinutes(seconds: number): string {
  return `${Math.round(seconds / 60)} min`;
}

/** Speed (km/h) to one decimal, or an em dash when unknown. */
export function formatSpeedKmh(kmh: number | null): string {
  if (kmh == null) return "–";
  return `${formatFixed(kmh, 1)} km/h`;
}

/** Short numeric date in the active language, e.g. "16.09.2026" (de) or "16/09/2026" (en). Was reimplemented separately in
 *  RecordsPage.vue's formatDate and RankRunnerSection.vue's formatPrDate. */
export function formatDateShort(iso: string): string {
  return new Date(iso).toLocaleDateString(intlTag(), { day: "2-digit", month: "2-digit", year: "numeric" });
}

/** Distance in meters to km, e.g. "5.20 km", or an em dash when unknown. Was reimplemented
 *  separately in RunDetailPage.vue, OverviewPage.vue's runLabel, LiveRunScreen.vue's distanceKm,
 *  and DiagnosticsPage.vue's workoutSummary: the last of those at a different precision (1
 *  decimal instead of 2), so the same run's distance rendered differently depending on the
 *  screen. */
export function formatDistanceKm(meters: number | null, decimals = 2): string {
  if (meters == null) return "–";
  return `${formatFixed(meters / 1000, decimals)} km`;
}
