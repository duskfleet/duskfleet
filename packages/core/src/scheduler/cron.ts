/**
 * Minimal 5-field cron (minute hour day-of-month month day-of-week) with an IANA
 * time zone. No dependency: Duskfleet only needs "weekdays at :30, 08–20,
 * London time", not Quartz.
 *
 * Supported per field: `*`, `N`, `A-B`, `A,B,C`, `* /S` and `A-B/S` steps, names
 * for months (jan–dec) and weekdays (sun–sat). Day-of-week 7 = Sunday. Day fields
 * follow Vixie cron: when neither day-of-month nor day-of-week starts with `*`,
 * either one matching fires (`0 9 1 * 1` = the 1st and every Monday); when one of
 * them starts with `*` (a step such as `* /2` included), both must match
 * (`0 9 * /2 * 1-5` = odd days that are weekdays).
 *
 * `nextFire` walks forward one minute (or one hour when the hour cannot match)
 * and re-derives the local time of each candidate through Intl, so DST shifts
 * cannot make it skip a valid instant. A fixed-time job (`fixedTime`) skips the second
 * occurrence of a local time repeated when clocks go back, so it fires once that night.
 */

export interface CronSpec {
  expression: string;
  minute: Set<number>;
  hour: Set<number>;
  dayOfMonth: Set<number>;
  month: Set<number>;
  dayOfWeek: Set<number>;
  domRestricted: boolean;
  dowRestricted: boolean;
  /** The field starts with `*` (Vixie's DOM_STAR / DOW_STAR): day fields then AND, never OR. */
  domStar: boolean;
  dowStar: boolean;
  /**
   * Neither the minute nor the hour field contains `*` (as in Vixie cron): a fixed local
   * time such as `30 1 * * *`. On the night clocks go back it fires once, at the first
   * occurrence of the repeated local time; jobs with `*` there (every N minutes, `0 * * * *`)
   * fire on both, since they count elapsed time.
   */
  fixedTime: boolean;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

export class CronError extends Error {}

export function parseCron(expression: string): CronSpec {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new CronError(
      `cron expression must have 5 fields (minute hour day month weekday), got ${fields.length}: "${expression}"`,
    );
  }
  const [min, hr, dom, mon, dow] = fields as [string, string, string, string, string];
  return {
    expression: fields.join(" "),
    minute: parseField(min, 0, 59, null, "minute"),
    hour: parseField(hr, 0, 23, null, "hour"),
    dayOfMonth: parseField(dom, 1, 31, null, "day-of-month"),
    month: parseField(mon, 1, 12, MONTHS, "month"),
    dayOfWeek: normalizeDow(parseField(dow, 0, 7, DAYS, "day-of-week")),
    domRestricted: dom !== "*",
    dowRestricted: dow !== "*",
    domStar: dom.startsWith("*"),
    dowStar: dow.startsWith("*"),
    fixedTime: !min.includes("*") && !hr.includes("*"),
  };
}

function normalizeDow(set: Set<number>): Set<number> {
  if (set.has(7)) {
    set.delete(7);
    set.add(0);
  }
  return set;
}

/** Days in each month (1-12), February counted with its leap day. */
const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/**
 * Refuse a cron with no calendar day to fire on: a day-of-month that none of its months has
 * (`0 9 31 2 *`, `0 9 31 4 *`, `0 9 31 2 * /1`). A restricted day-of-week saves it only when the
 * two day fields OR (neither starts with `*`): it then fires on its weekdays too. 29 February is
 * a real day: `nextFire` reaches the next leap day.
 */
export function assertCronFires(spec: CronSpec): void {
  if (!spec.domRestricted) return;
  if (spec.dowRestricted && !spec.domStar && !spec.dowStar) return;
  const months = [...spec.month];
  if (months.some((m) => [...spec.dayOfMonth].some((d) => d <= MONTH_DAYS[m - 1]!))) return;
  const names = months.sort((a, b) => a - b).map((m) => MONTHS[m - 1]);
  throw new CronError(
    `cron "${spec.expression}" never fires: day ${[...spec.dayOfMonth].sort((a, b) => a - b).join(",")} does not exist in ${names.join(",")}`,
  );
}

function parseField(field: string, min: number, max: number, names: string[] | null, label: string): Set<number> {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const m = /^(\*|[a-z0-9]+(?:-[a-z0-9]+)?)(?:\/(\d+))?$/i.exec(part.trim());
    if (!m) throw new CronError(`invalid ${label} field "${part}" in "${field}"`);
    const [, rangeRaw, stepRaw] = m;
    const step = stepRaw ? Number(stepRaw) : 1;
    if (!Number.isInteger(step) || step < 1) throw new CronError(`invalid step "${stepRaw}" in ${label}`);
    let lo: number;
    let hi: number;
    if (rangeRaw === "*") {
      lo = min;
      hi = max;
    } else if (rangeRaw!.includes("-")) {
      const [a, b] = rangeRaw!.split("-") as [string, string];
      lo = toNumber(a, names, min, max, label);
      hi = toNumber(b, names, min, max, label);
      if (lo > hi) throw new CronError(`range "${rangeRaw}" is reversed in ${label}`);
    } else {
      lo = toNumber(rangeRaw!, names, min, max, label);
      hi = stepRaw ? max : lo;
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  if (out.size === 0) throw new CronError(`empty ${label} field`);
  return out;
}

function toNumber(token: string, names: string[] | null, min: number, max: number, label: string): number {
  let n: number;
  if (/^\d+$/.test(token)) n = Number(token);
  else if (names) {
    const i = names.indexOf(token.toLowerCase().slice(0, 3));
    if (i < 0) throw new CronError(`unknown name "${token}" in ${label}`);
    n = names === MONTHS ? i + 1 : i;
  } else throw new CronError(`"${token}" is not a number in ${label}`);
  if (n < min || n > max) throw new CronError(`${label} value ${n} out of range ${min}-${max}`);
  return n;
}

// ---- time zone helpers ----------------------------------------------------------

export interface LocalParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number;
  minute: number;
  weekday: number; // 0 = Sunday
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        weekday: "short",
      });
    } catch {
      throw new CronError(`unknown time zone "${timeZone}"`);
    }
    formatters.set(timeZone, f);
  }
  return f;
}

export function assertTimeZone(timeZone: string): void {
  formatter(timeZone);
}

export function localParts(date: Date, timeZone: string): LocalParts {
  const parts = formatter(timeZone).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: Number(get("hour")) % 24,
    minute: Number(get("minute")),
    weekday: DAYS.indexOf(get("weekday").toLowerCase().slice(0, 3)),
  };
}

function matches(spec: CronSpec, p: LocalParts): boolean {
  return spec.minute.has(p.minute) && spec.hour.has(p.hour) && dayMatches(spec, p);
}

/** The local day of `p` (month, day-of-month, weekday) is one the spec fires on. */
function dayMatches(spec: CronSpec, p: LocalParts): boolean {
  if (!spec.month.has(p.month)) return false;
  const domOk = spec.dayOfMonth.has(p.day);
  const dowOk = spec.dayOfWeek.has(p.weekday);
  // Vixie cron: OR only when neither day field starts with `*`; a bare `*` holds every value, so AND is exact.
  if (spec.domStar || spec.dowStar) return domOk && dowOk;
  return domOk || dowOk;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Local wall time of `p` read as if it were UTC, in ms (minute precision). */
function wallMs(p: LocalParts): number {
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
}

/**
 * True when the local wall time `p` of the whole-minute instant `t` already occurred earlier,
 * i.e. `t` is in the hour repeated after clocks go back. The UTC offset three hours before is
 * the pre-change one (no zone changes twice within three hours); when it is larger, the same
 * wall time happened `offset difference` ms earlier, provided that earlier instant still shows it.
 */
function isRepeatedWallTime(t: number, p: LocalParts, timeZone: string): boolean {
  const offset = wallMs(p) - t;
  const before = t - 3 * HOUR;
  const offsetBefore = wallMs(localParts(new Date(before), timeZone)) - before;
  if (offsetBefore <= offset) return false;
  const earlier = t - (offsetBefore - offset);
  return wallMs(localParts(new Date(earlier), timeZone)) === wallMs(p);
}

/**
 * First instant strictly after `after` that matches the spec in `timeZone`.
 * Returns null when nothing matches within `horizonDays`. The default covers the longest gap
 * between two matching 29 Februaries on the same weekday (40 years across a non-leap century year such as 2100).
 */
export function nextFire(spec: CronSpec, after: Date, timeZone: string, horizonDays = 40 * 366 + 1): Date | null {
  let t = Math.floor(after.getTime() / MINUTE) * MINUTE + MINUTE; // next whole minute
  const limit = after.getTime() + horizonDays * 24 * HOUR;
  while (t <= limit) {
    const d = new Date(t);
    const p = localParts(d, timeZone);
    if (matches(spec, p) && !(spec.fixedTime && isRepeatedWallTime(t, p, timeZone))) return d;
    // Nothing in this hour can match: jump to the next hour boundary (DST-safe, re-derived each loop).
    // When nothing on this local day can match, first jump to 23:00 (a clock change on the way lands
    // an hour early or at midnight, never past it): years of non-matching days stay cheap.
    const dayOk = dayMatches(spec, p);
    if (!dayOk && p.hour < 23) t += ((23 - p.hour) * 60 - p.minute) * MINUTE;
    else if (!dayOk || !spec.hour.has(p.hour)) t += (60 - p.minute) * MINUTE;
    else t += MINUTE;
  }
  return null;
}

/**
 * Human-ish description for dashboards, e.g. "weekdays 08–20 at :30", "every day, every 30 min
 * (:00, :30)", "weekdays 08–20, every 20 min". An hour range names the hours it fires in
 * (`8-20` = "08–20": the last fires are in the 20:00 hour; a step in one hour: "09:00–09:59"). Null when the shape has no short
 * description (a day of month, some months, scattered hours, many scattered minutes): callers
 * then show the expression alone, never the expression twice.
 */
export function describeCron(spec: CronSpec): string | null {
  const list = (s: Set<number>) => [...s].sort((a, b) => a - b);
  const dows = list(spec.dayOfWeek);
  const hours = list(spec.hour);
  const minutes = list(spec.minute);
  let days: string;
  if (!spec.dowRestricted && !spec.domRestricted) days = "every day";
  else if (spec.dowRestricted && !spec.domRestricted) {
    if (dows.length === 7) days = "every day";
    else if (dows.join() === "1,2,3,4,5") days = "weekdays";
    else if (dows.join() === "0,6") days = "weekends";
    else days = dows.map((d) => DAYS[d]!).join(",");
  } else return null;
  if (spec.month.size !== 12) return null;

  const allHours = hours.length === 24;
  const step = evenStep(minutes);
  // "every 20 min" (a step over the whole hour); two minutes read better listed: ":00, :30".
  if (step !== null && minutes.length > 2) {
    const every =
      step === 1 ? "every minute" : `every ${step} min${minutes[0] === 0 ? "" : ` from :${pad(minutes[0]!)}`}`;
    if (allHours) return `${days}, ${every}`;
    if (isContiguous(hours)) return `${days} ${hourRange(hours)}, ${every}`;
    return null;
  }
  if (minutes.length > 4) return null;
  const mins = minutes.map((m) => `:${pad(m)}`);
  if (allHours) {
    if (step !== null) return `${days}, every ${step} min (${mins.join(", ")})`;
    return `${days} hourly at ${joinAnd(mins)}`;
  }
  if (hours.length === 1) return `${days} at ${joinAnd(minutes.map((m) => `${pad(hours[0]!)}:${pad(m)}`))}`;
  if (isContiguous(hours)) return `${days} ${hourRange(hours)} at ${joinAnd(mins)}`;
  return null;
}

/** The step of minutes evenly spaced over the whole hour (`0,30` = 30, `* /20` = 20), else null. */
function evenStep(minutes: number[]): number | null {
  if (minutes.length < 2 || 60 % minutes.length !== 0) return null;
  const step = 60 / minutes.length;
  return minutes.every((m, i) => m === minutes[0]! + i * step) ? step : null;
}

/** `8-20` = "08–20"; a single hour is spelled out ("09:00–09:59"), never "09–09". */
function hourRange(hours: number[]): string {
  const first = pad(hours[0]!);
  if (hours.length === 1) return `${first}:00–${first}:59`;
  return `${first}–${pad(hours[hours.length - 1]!)}`;
}

function joinAnd(xs: string[]): string {
  return xs.length < 2 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
}

function isContiguous(xs: number[]): boolean {
  return xs.every((v, i) => i === 0 || v === xs[i - 1]! + 1);
}
function pad(n: number): string {
  return String(n).padStart(2, "0");
}
