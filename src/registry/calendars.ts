// Business-day calendars (GCL-AUT-04) and deadline computation (GCL-SCH-04).
//
// Holidays are data: rules a calendar record carries, expanded per year. A
// calendar is itself a claim about the law, so each one carries a citation
// and a verification status like a requirement does. Deadline computation is
// a pure function of the timing, the anchor date and the calendar.

export type HolidayRule =
  | { readonly kind: "fixed"; readonly name: string; readonly month: number; readonly day: number; readonly observed?: "us_federal" | "none" }
  | { readonly kind: "nth_weekday"; readonly name: string; readonly month: number; readonly weekday: number; readonly n: number }
  | { readonly kind: "last_weekday"; readonly name: string; readonly month: number; readonly weekday: number }
  | { readonly kind: "day_after"; readonly name: string; readonly of: string };

export interface CalendarRecord {
  readonly calendar_id: string;
  readonly authority_id: string;
  readonly name: string;
  /** 0 = Sunday ... 6 = Saturday. */
  readonly weekend: ReadonlyArray<number>;
  readonly rules: ReadonlyArray<HolidayRule>;
  readonly valid_from_year: number;
  readonly citation: string;
  readonly verification: "unverified" | "verified";
  readonly notes?: string;
}

// Weekday constants
const MON = 1;
const THU = 4;
const FRI = 5;

/** 5 U.S.C. 6103. Juneteenth added in 2021 (Pub. L. 117-17). */
export const US_FEDERAL: CalendarRecord = {
  calendar_id: "cal_us_federal",
  authority_id: "auth_us",
  name: "United States federal holidays",
  weekend: [0, 6],
  rules: [
    { kind: "fixed", name: "New Year's Day", month: 1, day: 1, observed: "us_federal" },
    { kind: "nth_weekday", name: "Birthday of Martin Luther King, Jr.", month: 1, weekday: MON, n: 3 },
    { kind: "nth_weekday", name: "Washington's Birthday", month: 2, weekday: MON, n: 3 },
    { kind: "last_weekday", name: "Memorial Day", month: 5, weekday: MON },
    { kind: "fixed", name: "Juneteenth National Independence Day", month: 6, day: 19, observed: "us_federal" },
    { kind: "fixed", name: "Independence Day", month: 7, day: 4, observed: "us_federal" },
    { kind: "nth_weekday", name: "Labor Day", month: 9, weekday: MON, n: 1 },
    { kind: "nth_weekday", name: "Columbus Day", month: 10, weekday: MON, n: 2 },
    { kind: "fixed", name: "Veterans Day", month: 11, day: 11, observed: "us_federal" },
    { kind: "nth_weekday", name: "Thanksgiving Day", month: 11, weekday: THU, n: 4 },
    { kind: "fixed", name: "Christmas Day", month: 12, day: 25, observed: "us_federal" },
  ],
  valid_from_year: 2021,
  citation: "5 U.S.C. 6103(a)",
  verification: "unverified",
  notes: "Weekend observance follows 5 U.S.C. 6103(b) and Executive Order 11582. Needs reviewer sign-off like any other record.",
};

/**
 * California state holidays. This is a Draft: the list must be verified
 * against Gov. Code 6700 and CalHR before any deadline relies on it.
 */
export const US_CA: CalendarRecord = {
  calendar_id: "cal_us_ca",
  authority_id: "auth_us_ca",
  name: "California state holidays (draft)",
  weekend: [0, 6],
  rules: [
    { kind: "fixed", name: "New Year's Day", month: 1, day: 1, observed: "us_federal" },
    { kind: "nth_weekday", name: "Martin Luther King, Jr. Day", month: 1, weekday: MON, n: 3 },
    { kind: "nth_weekday", name: "Presidents' Day", month: 2, weekday: MON, n: 3 },
    { kind: "fixed", name: "Cesar Chavez Day", month: 3, day: 31, observed: "us_federal" },
    { kind: "last_weekday", name: "Memorial Day", month: 5, weekday: MON },
    { kind: "fixed", name: "Independence Day", month: 7, day: 4, observed: "us_federal" },
    { kind: "nth_weekday", name: "Labor Day", month: 9, weekday: MON, n: 1 },
    { kind: "fixed", name: "Veterans Day", month: 11, day: 11, observed: "us_federal" },
    { kind: "nth_weekday", name: "Thanksgiving Day", month: 11, weekday: THU, n: 4 },
    { kind: "day_after", name: "Day after Thanksgiving", of: "Thanksgiving Day" },
    { kind: "fixed", name: "Christmas Day", month: 12, day: 25, observed: "us_federal" },
  ],
  valid_from_year: 2024,
  citation: "Cal. Gov. Code 6700 (to be confirmed)",
  verification: "unverified",
  notes: "Draft. Confirm whether Juneteenth, Native American Day and Lincoln's Birthday apply to private-employer deadlines; most CA employment deadlines run in calendar days.",
};

/** Saturday/Sunday weekend, no holidays. Used for authorities with no calendar yet; resolution flags it. */
export const WEEKEND_ONLY: CalendarRecord = {
  calendar_id: "cal_weekend_only",
  authority_id: "*",
  name: "Weekends only (no holiday data)",
  weekend: [0, 6],
  rules: [],
  valid_from_year: 1970,
  citation: "none",
  verification: "unverified",
};

export const CALENDARS: ReadonlyArray<CalendarRecord> = [US_FEDERAL, US_CA, WEEKEND_ONLY];

// ---------------------------------------------------------------------------
// Date helpers on plain YYYY-MM-DD strings (UTC, no time-of-day).
// ---------------------------------------------------------------------------

export const toDate = (iso: string): Date => {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d));
};
export const toIso = (d: Date): string => d.toISOString().slice(0, 10);
export const addDays = (iso: string, n: number): string => {
  const d = toDate(iso);
  d.setUTCDate(d.getUTCDate() + n);
  return toIso(d);
};
export const addMonths = (iso: string, n: number): string => {
  const d = toDate(iso);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + n);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return toIso(d);
};
const weekday = (iso: string) => toDate(iso).getUTCDay();
const ymd = (y: number, m: number, d: number) => toIso(new Date(Date.UTC(y, m - 1, d)));

const nthWeekday = (year: number, month: number, wd: number, n: number): string => {
  const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const day = 1 + ((wd - first + 7) % 7) + (n - 1) * 7;
  return ymd(year, month, day);
};
const lastWeekday = (year: number, month: number, wd: number): string => {
  const last = new Date(Date.UTC(year, month, 0));
  const diff = (last.getUTCDay() - wd + 7) % 7;
  return ymd(year, month, last.getUTCDate() - diff);
};

export interface Holiday {
  readonly date: string;
  readonly name: string;
  readonly observed: boolean;
}

export const holidaysFor = (cal: CalendarRecord, year: number): ReadonlyArray<Holiday> => {
  if (year < cal.valid_from_year) return [];
  const out: Holiday[] = [];
  const byName = new Map<string, string>();
  for (const rule of cal.rules) {
    let date: string;
    switch (rule.kind) {
      case "fixed":
        date = ymd(year, rule.month, rule.day);
        break;
      case "nth_weekday":
        date = nthWeekday(year, rule.month, rule.weekday, rule.n);
        break;
      case "last_weekday":
        date = lastWeekday(year, rule.month, rule.weekday);
        break;
      case "day_after": {
        const of = byName.get(rule.of);
        if (!of) continue;
        date = addDays(of, 1);
        break;
      }
    }
    byName.set(rule.name, date);
    let observedDate = date;
    if (rule.kind === "fixed" && rule.observed === "us_federal") {
      if (weekday(date) === 6) observedDate = addDays(date, -1);
      else if (weekday(date) === 0) observedDate = addDays(date, 1);
    }
    out.push({ date: observedDate, name: rule.name, observed: observedDate !== date });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
};

const holidayCache = new Map<string, Set<string>>();
const holidaySet = (cal: CalendarRecord, year: number): Set<string> => {
  const key = `${cal.calendar_id}:${year}`;
  let set = holidayCache.get(key);
  if (!set) {
    // Observed dates can spill into the neighbouring year (Jan 1 on a Saturday is observed Dec 31).
    set = new Set([year - 1, year, year + 1].flatMap((y) => holidaysFor(cal, y).map((h) => h.date)));
    holidayCache.set(key, set);
  }
  return set;
};

export const isBusinessDay = (iso: string, cal: CalendarRecord): boolean =>
  !cal.weekend.includes(weekday(iso)) && !holidaySet(cal, toDate(iso).getUTCFullYear()).has(iso);

/** Move n business days from a date (n > 0 forward, n < 0 back). The start day does not count. */
export const addBusinessDays = (iso: string, n: number, cal: CalendarRecord): string => {
  let date = iso;
  let remaining = Math.abs(n);
  const step = n >= 0 ? 1 : -1;
  while (remaining > 0) {
    date = addDays(date, step);
    if (isBusinessDay(date, cal)) remaining--;
  }
  return date;
};

export interface TimingInput {
  readonly offset: number;
  readonly unit: "calendar_days" | "business_days" | "hours" | "months";
  readonly bound: "before" | "on_or_before" | "after" | "within";
}

export interface Deadline {
  /** Last day (inclusive) the action may happen, for before/within bounds. */
  readonly due: string;
  /** Earliest day the action may happen, for after bounds. */
  readonly earliest?: string;
  readonly basis: string;
}

/**
 * Compute a deadline. Hours are rounded up to whole days, because anchors are
 * dates; a placement's time zone only matters once anchors carry times.
 */
export const computeDeadline = (timing: TimingInput, anchorDate: string, cal: CalendarRecord): Deadline => {
  const move = (n: number): string => {
    switch (timing.unit) {
      case "calendar_days":
        return addDays(anchorDate, n);
      case "business_days":
        return addBusinessDays(anchorDate, n, cal);
      case "hours":
        return addDays(anchorDate, Math.sign(n) * Math.ceil(Math.abs(n) / 24));
      case "months":
        return addMonths(anchorDate, n);
    }
  };
  const basis = `${timing.bound} ${timing.offset} ${timing.unit.replace("_", " ")} of ${anchorDate} (${cal.calendar_id})`;
  switch (timing.bound) {
    case "within":
      return { due: move(timing.offset), basis };
    case "on_or_before":
      return { due: move(-timing.offset), basis };
    case "before":
      return { due: addDays(move(-timing.offset), -1), basis };
    case "after":
      return { due: move(timing.offset), earliest: move(timing.offset), basis };
  }
};
