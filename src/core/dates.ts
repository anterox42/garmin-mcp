/** Calendar dates as `YYYY-MM-DD` strings. All arithmetic is done in UTC so DST never shifts a day. */
export type IsoDate = string;

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

export function isIsoDate(value: unknown): value is IsoDate {
  if (typeof value !== "string") return false;
  const m = ISO_DATE_RE.exec(value);
  if (!m) return false;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return new Date(t).toISOString().slice(0, 10) === value;
}

function toEpochDay(date: IsoDate): number {
  if (!isIsoDate(date)) throw new RangeError(`Invalid date: ${String(date)}`);
  return Math.round(Date.parse(`${date}T00:00:00Z`) / DAY_MS);
}

function fromEpochDay(day: number): IsoDate {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

export function addDays(date: IsoDate, days: number): IsoDate {
  return fromEpochDay(toEpochDay(date) + days);
}

/** Days from `a` to `b` (positive when `b` is later). */
export function diffDays(a: IsoDate, b: IsoDate): number {
  return toEpochDay(b) - toEpochDay(a);
}

/** The calendar date in `timeZone` at instant `now`. */
export function todayInZone(timeZone: string, now: Date = new Date()): IsoDate {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export function eachDay(start: IsoDate, end: IsoDate): IsoDate[] {
  const out: IsoDate[] = [];
  for (let d = toEpochDay(start); d <= toEpochDay(end); d++) out.push(fromEpochDay(d));
  return out;
}

export interface DateRange {
  start: IsoDate;
  end: IsoDate;
}

/**
 * Split an inclusive range into blocks of at most `maxDays` days whose boundaries are aligned to
 * a fixed grid (multiples of `maxDays` since the epoch). The last block is clamped to `clampEnd`
 * (normally today), not to `end`, so the same block is produced whatever `end` a caller asks for.
 *
 * Aligned blocks keep cache keys stable from one day to the next: a 60-day baseline asked for
 * today and tomorrow shares every block except the newest one.
 * Blocks may therefore reach outside [start, end]; callers filter by date.
 */
export function alignedBlocks(start: IsoDate, end: IsoDate, maxDays: number, clampEnd: IsoDate = end): DateRange[] {
  if (!Number.isInteger(maxDays) || maxDays < 1) throw new RangeError("maxDays must be a positive integer");
  const s = toEpochDay(start);
  const e = toEpochDay(end);
  const clamp = toEpochDay(clampEnd);
  if (e < s) throw new RangeError("end is before start");
  if (clamp < e) throw new RangeError("clampEnd is before end");
  const out: DateRange[] = [];
  for (let blockStart = Math.floor(s / maxDays) * maxDays; blockStart <= e; blockStart += maxDays) {
    out.push({ start: fromEpochDay(blockStart), end: fromEpochDay(Math.min(blockStart + maxDays - 1, clamp)) });
  }
  return out;
}
