/** Calendar days as "YYYY-MM-DD" strings. */

const DAY_MS = 86_400_000;

/** The day on the clock of the machine that runs this: in the client, the user's own day. */
export function localDateString(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function utcDateString(date: Date, offsetDays = 0): string {
  return new Date(date.getTime() + offsetDays * DAY_MS).toISOString().slice(0, 10);
}

/** The day an activity counts for. The client states its local day, which no time zone puts more
 *  than one day away from the UTC day. Anything else, or nothing, gives the UTC day. */
export function creditedDay(localDate: string | undefined, instant: Date): string {
  const nearby = [-1, 1].map((offset) => utcDateString(instant, offset));
  return localDate !== undefined && nearby.includes(localDate) ? localDate : utcDateString(instant);
}
