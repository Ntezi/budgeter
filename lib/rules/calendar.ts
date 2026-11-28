// Pure calendar rules for the Year Plan date picker (BUDG-46 AC-1). Dates are local calendar days
// as 'YYYY-MM-DD'. They are built from integers and never go through toISOString or Date.parse on
// output, so no time zone can shift a day (a UTC round trip would, e.g. at Pacific/Kiritimati).

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** 'YYYY-MM-DD' from integers (no validation of the calendar day beyond padding). */
export function localIsoDate(y: number, m: number, d: number): string {
  return `${pad(y, 4)}-${pad(m)}-${pad(d)}`;
}

/** Today in the device's local calendar. */
export function todayLocalIso(now: Date = new Date()): string {
  return localIsoDate(now.getFullYear(), now.getMonth() + 1, now.getDate());
}

const parts = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number);
  return { y, m, d };
};
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m is 1..12; day 0 of next month
const weekdayMon0 = (y: number, m: number, d: number) => (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7; // Monday = 0

/** Weeks of a month, Monday first; null pads the days that belong to the neighbouring months. */
export function monthGrid(year: number, month1to12: number): (string | null)[][] {
  const lead = weekdayMon0(year, month1to12, 1);
  const total = daysIn(year, month1to12);
  const cells: (string | null)[] = Array(lead).fill(null);
  for (let d = 1; d <= total; d += 1) cells.push(localIsoDate(year, month1to12, d));
  while (cells.length % 7) cells.push(null);
  const weeks: (string | null)[][] = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return weeks;
}

/** Keeps a date inside [min, max] (ISO strings compare correctly as text). */
export function clampDate(iso: string, min: string, max: string): string {
  if (iso < min) return min;
  if (iso > max) return max;
  return iso;
}

/** Shifts a date by whole days using UTC integer arithmetic only (no local time zone involved). */
function addDays(iso: string, days: number): string {
  const { y, m, d } = parts(iso);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return localIsoDate(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}
/** Same day number one month on, clamped to the length of the target month (31 Jan + 1 = 28/29 Feb). */
function addMonths(iso: string, months: number): string {
  const { y, m, d } = parts(iso);
  const idx = y * 12 + (m - 1) + months;
  const ty = Math.floor(idx / 12);
  const tm = (idx % 12) + 1;
  return localIsoDate(ty, tm, Math.min(d, daysIn(ty, tm)));
}

export type PickerKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown' | 'Home' | 'End' | 'PageUp' | 'PageDown';

/**
 * Keyboard move of the focused day: arrows +-1 and +-7 days, Home/End = Monday/Sunday of the week,
 * PageUp/PageDown = previous/following month. The result is clamped to [min, max], so a move that
 * would leave the plan year stays on the nearest allowed day (PageUp in January stays in January).
 */
export function moveDate(iso: string, key: PickerKey, min: string, max: string): string {
  let next = iso;
  if (key === 'ArrowLeft') next = addDays(iso, -1);
  else if (key === 'ArrowRight') next = addDays(iso, 1);
  else if (key === 'ArrowUp') next = addDays(iso, -7);
  else if (key === 'ArrowDown') next = addDays(iso, 7);
  else if (key === 'Home' || key === 'End') {
    const { y, m, d } = parts(iso);
    const w = weekdayMon0(y, m, d);
    next = addDays(iso, key === 'Home' ? -w : 6 - w);
  } else if (key === 'PageUp') next = addMonths(iso, -1);
  else if (key === 'PageDown') next = addMonths(iso, 1);
  return clampDate(next, min, max);
}

/**
 * Month ('YYYY-MM') the picker opens in: the selected day's month; else the current local month when
 * planYear is the current year; else January of planYear.
 */
export function initialMonth(planYear: number, todayIso: string, selected?: string): string {
  if (selected && /^\d{4}-\d{2}-\d{2}$/.test(selected)) return selected.slice(0, 7);
  if (Number(todayIso.slice(0, 4)) === planYear) return todayIso.slice(0, 7);
  return `${pad(planYear, 4)}-01`;
}
