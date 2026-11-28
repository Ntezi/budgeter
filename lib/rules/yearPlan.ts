// Year plan that feeds monthly drafts (BUDG-2). Pure rules: no Firestore, no money
// movement. A year item never creates a month or a transaction; it is only offered
// to an existing DRAFT month whose id equals its Budget-in month.
import { fromMinor, isMinor, toMinor } from '../money';
import { isSafeId, linkedLineIdForExpense } from './defaultAccount';
import { monthTitle } from './months';

export type YearItemKind = 'EVENT' | 'EXPENSE';
export type YearItemStatus = 'ACTIVE' | 'DONE' | 'CANCELLED' | 'PAUSED';
export type YearGroup = 'NEED' | 'WANT' | 'SAVINGS_DEBT';

export type YearItem = {
  id?: string;
  title: string;
  kind?: YearItemKind;
  /** Due date, date only: 'YYYY-MM-DD'. */
  dueDate: string;
  /** Month whose budget carries it ('YYYY-MM'); absent = the due month. */
  budgetInPeriodId?: string;
  /** Estimate in integer minor units (ADR-1); absent = date-only item. */
  estimateMinor?: number;
  currencyCode?: string;
  group?: YearGroup;
  /** Category link: expense item doc id (BUDG-3). */
  sourceExpenseItemId?: string;
  /** BUDG-45: annual cost (expense doc id) this item is linked to; linked items budget in on activation. */
  annualCostId?: string;
  fundingAccountId?: string;
  status?: YearItemStatus;
  note?: string;
  revision?: number;
  linkedPeriodIds?: string[];
};

export type YearItemInput = Pick<
  YearItem,
  'title' | 'kind' | 'dueDate' | 'budgetInPeriodId' | 'estimateMinor' | 'group' | 'sourceExpenseItemId' | 'annualCostId' | 'fundingAccountId' | 'status' | 'note'
>;

export type LineLike = { id?: string; annualCostId?: string; amount?: number; name?: string; group?: string; sourceType?: string; sourceId?: string; sourceRevision?: number };
export type DecisionLike = { id?: string; decision?: 'SKIPPED' | 'INCLUDED' };
export type PeriodLike = { status?: string } | null | undefined;

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH = /^(\d{4})-(\d{2})$/;
const GROUPS: YearGroup[] = ['NEED', 'WANT', 'SAVINGS_DEBT'];
const STATUSES: YearItemStatus[] = ['ACTIVE', 'DONE', 'CANCELLED', 'PAUSED'];

export function isDateOnly(value: string) {
  const m = DATE.exec(String(value || ''));
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}
export function isMonthId(value: string) {
  const m = MONTH.exec(String(value || ''));
  return Boolean(m && Number(m[2]) >= 1 && Number(m[2]) <= 12);
}

/** Deterministic plan-line id of a year item in a month (the month is in the path, SEC-20). */
export function yearLineId(itemId: string) {
  if (!isSafeId(itemId)) throw new Error(`yearLineId: invalid id "${itemId}"`);
  return `year_${itemId}`;
}

export const statusOf = (item: Pick<YearItem, 'status'>): YearItemStatus => item.status ?? 'ACTIVE';
export const hasEstimate = (item: Pick<YearItem, 'estimateMinor'>) => isMinor(item.estimateMinor) && item.estimateMinor! > 0;
/** Budget-in month; defaults to the due month (old/minimal docs stay valid). */
export function budgetInOf(item: Pick<YearItem, 'budgetInPeriodId' | 'dueDate'>) {
  return isMonthId(item.budgetInPeriodId || '') ? item.budgetInPeriodId! : String(item.dueDate || '').slice(0, 7);
}

/**
 * BUDG-46 budget month model (no new field). DERIVED: budgetInPeriodId absent or equal to the due month
 * (every doc saved before BUDG-46 stores it, so "equal" counts as derived). OVERRIDE: set and different
 * from the due month; kept and shown, never silently rebudgeted. budgetInOf stays the only reader.
 */
export type BudgetMonthMode = 'DERIVED' | 'OVERRIDE';
export function budgetMonthMode(i: Pick<YearItem, 'budgetInPeriodId' | 'dueDate'>): BudgetMonthMode {
  const due = String(i.dueDate || '').slice(0, 7);
  return isMonthId(i.budgetInPeriodId || '') && i.budgetInPeriodId !== due ? 'OVERRIDE' : 'DERIVED';
}
/** An override is allowed only inside the legacy window: six months before the due month up to one month after. */
export function overrideFits(budgetInPid: string, dueDate: string): boolean {
  return budgetInChoices(dueDate).includes(budgetInPid);
}
/** Plan-year bounds for the date picker and for new items: 'YYYY-01-01' .. 'YYYY-12-31'. */
export function yearBounds(year: number): { min: string; max: string } {
  const y = String(Math.trunc(year)).padStart(4, '0');
  return { min: `${y}-01-01`, max: `${y}-12-31` };
}
/** Copy for a closed (DECIDED) Budget-in month; the month is never shifted. label = "March 2027". */
export const closedMonthLinkedError = (label: string) => `${label} is closed. Pick a date in another month.`;
export const closedMonthUnlinkedNote = (label: string) => `${label} is closed, so this stays out of its budget.`;

/**
 * Checks a create or edit against the budget-month rules. Create (no saved): no override, due date inside
 * planYear when given. Edit (saved given): no override, the saved override unchanged, or the override
 * cleared; a new override, or one outside the window, is refused. Returns the problems (empty = valid).
 */
export function budgetMonthProblems(
  input: Pick<YearItem, 'budgetInPeriodId' | 'dueDate'>,
  saved?: Pick<YearItem, 'budgetInPeriodId' | 'dueDate'> | null,
  planYear?: number
): string[] {
  const out: string[] = [];
  if (!isDateOnly(input.dueDate)) return out; // reported by validateYearItem
  if (!saved && planYear !== undefined && String(input.dueDate).slice(0, 4) !== String(Math.trunc(planYear)).padStart(4, '0')) {
    out.push(`Pick a day in ${planYear}.`);
  }
  if (budgetMonthMode(input) === 'OVERRIDE') {
    const b = input.budgetInPeriodId!;
    if (!saved) out.push('A new item budgets in its due month.');
    else if (budgetMonthMode(saved) !== 'OVERRIDE' || saved.budgetInPeriodId !== b) out.push('Budget-in month cannot be set to another month. Use the due month.');
    // A legacy override already outside the window must not block a title or cost edit: only a date change that leaves it out of reach blocks.
    else if (input.dueDate !== saved.dueDate && !overrideFits(b, input.dueDate)) out.push(`${monthTitle(b)} is too far from the new date. Use due month or pick a closer date.`);
  }
  return out;
}

/** Validation at the boundary; returns a list of human-readable problems (empty = valid). */
export function validateYearItem(input: YearItemInput): string[] {
  const errors: string[] = [];
  const title = String(input.title ?? '').trim();
  if (!title) errors.push('Title is required.');
  if (title.length > 80) errors.push('Title is limited to 80 characters.');
  if (!isDateOnly(input.dueDate)) errors.push('Due date must be a real date (YYYY-MM-DD).');
  if (input.budgetInPeriodId !== undefined && !isMonthId(input.budgetInPeriodId)) errors.push('Budget-in month must be YYYY-MM.');
  if (input.estimateMinor !== undefined && !(isMinor(input.estimateMinor) && input.estimateMinor > 0)) {
    errors.push('Estimate must be a positive amount or left empty (date only).');
  }
  if (input.group !== undefined && !GROUPS.includes(input.group)) errors.push('Unknown group.');
  if (input.status !== undefined && !STATUSES.includes(input.status)) errors.push('Unknown status.');
  if (input.kind !== undefined && input.kind !== 'EVENT' && input.kind !== 'EXPENSE') errors.push('Unknown kind.');
  for (const id of [input.sourceExpenseItemId, input.annualCostId, input.fundingAccountId]) {
    if (id !== undefined && id !== '' && !isSafeId(id)) errors.push('Invalid reference.');
  }
  if ((input.note ?? '').length > 500) errors.push('Note is limited to 500 characters.');
  return errors;
}

/**
 * Items offered under "From your year plan" in month pid. Only when the month exists and is
 * DRAFT; items ACTIVE, with an estimate, budgeted in pid, not yet linked and not skipped.
 */
export function offersForDraft(pid: string, period: PeriodLike, items: YearItem[], lines: LineLike[], decisions: DecisionLike[]) {
  if (!period || (period.status ?? 'DRAFT') !== 'DRAFT') return [];
  const lineIds = new Set(lines.map((l) => l.id));
  const coveredCosts = new Set(lines.map((l) => l.annualCostId).filter(Boolean)); // BUDG-45: any line carrying the cost covers it
  const skipped = new Set(decisions.filter((d) => d.decision === 'SKIPPED').map((d) => d.id));
  return items.filter(
    (item) =>
      item.id &&
      isSafeId(item.id) &&
      statusOf(item) === 'ACTIVE' &&
      hasEstimate(item) &&
      budgetInOf(item) === pid &&
      !lineIds.has(yearLineId(item.id)) &&
      // BUDG-45: a linked item is already in the month when its annual cost line (exp_{id}) is.
      !(isSafeId(item.annualCostId) && (lineIds.has(linkedLineIdForExpense(item.annualCostId)) || coveredCosts.has(item.annualCostId))) &&
      !skipped.has(item.id)
  );
}

/**
 * Items an activation of month pid writes (BUDG-45, widened by BUDG-46): ACTIVE (PAUSED, DONE and
 * CANCELLED are skipped), with an estimate (reminders are not), budgeted in pid, linked to an annual
 * cost or not; capped. Pure filter: the transaction re-checks each one.
 */
export const ACTIVATION_CAP = 50;
export function activationCandidates<T extends YearItem>(pid: string, items: T[]): T[] {
  return items
    .filter(
      (item) =>
        item.id &&
        isSafeId(item.id) &&
        statusOf(item) === 'ACTIVE' &&
        hasEstimate(item) &&
        budgetInOf(item) === pid
    )
    .slice(0, ACTIVATION_CAP);
}
/** How many matching items the cap of an activation leaves out (R4: never silent). */
export function activationOverflow<T extends YearItem>(pid: string, items: T[]): number {
  const all = items.filter((item) => item.id && isSafeId(item.id) && statusOf(item) === 'ACTIVE' && hasEstimate(item) && budgetInOf(item) === pid).length;
  return Math.max(0, all - ACTIVATION_CAP);
}

/**
 * BUDG-45 F2: a linked item may not choose a closed month only when its link or Budget-in month is new or changed
 * against the saved item, so historical linked items stay editable.
 */
export function linkNeedsOpenMonth(
  input: Pick<YearItem, 'annualCostId' | 'budgetInPeriodId' | 'dueDate'>,
  saved?: Pick<YearItem, 'annualCostId' | 'budgetInPeriodId' | 'dueDate'> | null
) {
  if (!input.annualCostId) return false;
  if (!saved) return true;
  return saved.annualCostId !== input.annualCostId || budgetInOf(saved) !== budgetInOf(input);
}

export type AnnualCostLike = { id?: string; name: string; amount?: number; group?: string; active?: boolean; tags?: string[]; defaultAccountId?: string };
const fold = (v: string) => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
export const SUGGESTION_MIN_CHARS = 2;
export const SUGGESTION_MAX = 5;
/**
 * Annual costs matching a typed title (BUDG-45): case and diacritic insensitive contains on name
 * or tags, name-prefix matches first then A-Z, paused after active, at most 5, none under 2 chars.
 */
export function suggestAnnualCosts<T extends AnnualCostLike>(rows: T[], text: string, max = SUGGESTION_MAX): T[] {
  const q = fold(text.trim());
  if (q.length < SUGGESTION_MIN_CHARS) return [];
  const rank = (r: T) => (fold(r.name).startsWith(q) ? 0 : 1);
  return rows
    .filter((r) => r.id && isSafeId(r.id) && (fold(r.name).includes(q) || (r.tags ?? []).some((t) => fold(String(t)).includes(q))))
    .sort(
      (a, b) =>
        Number(a.active === false) - Number(b.active === false) ||
        rank(a) - rank(b) ||
        fold(a.name).localeCompare(fold(b.name)) ||
        String(a.id).localeCompare(String(b.id))
    )
    .slice(0, max);
}

export type LinkedLine = LineLike & { periodId: string };

/**
 * Year total without double counting: each item counts once, as the sum of its linked
 * monthly lines when it has any, else as its estimate. Monthly totals are untouched.
 */
export function yearTotals(items: YearItem[], linkedLines: LinkedLine[]) {
  const rows = items
    .filter((item) => item.id && statusOf(item) !== 'CANCELLED')
    .map((item) => {
      const lines = linkedLines.filter((l) => l.sourceType === 'YEAR_ITEM' && l.sourceId === item.id);
      if (lines.length) return { itemId: item.id!, minor: lines.reduce((s, l) => s + toMinor(Number(l.amount || 0)), 0), basis: 'LINES' as const };
      if (hasEstimate(item)) return { itemId: item.id!, minor: item.estimateMinor!, basis: 'ESTIMATE' as const };
      return { itemId: item.id!, minor: 0, basis: 'DATE_ONLY' as const };
    });
  const sum = (basis?: string) => rows.filter((r) => !basis || r.basis === basis).reduce((s, r) => s + r.minor, 0);
  return { totalMinor: sum(), inBudgetsMinor: sum('LINES'), estimatesMinor: sum('ESTIMATE'), rows };
}

export type PreviewAction = 'update' | 'locked-unchanged' | 'move-offer';
export type PreviewRow = { pid: string; lineId: string; from: number; to: number; action: PreviewAction; reason?: string };

/**
 * What saving an edited item would do to months that already include it. Nothing is written here.
 * update: DRAFT line follows the new values · locked-unchanged: DECIDED month, never touched ·
 * move-offer: the item no longer belongs in that month (new Budget-in month, no estimate,
 * not active); the line stays until the user removes it.
 */
export function editPreview(
  newItem: YearItem,
  linkedLines: LinkedLine[],
  periodStatus: Record<string, string | undefined>
): PreviewRow[] {
  const out: PreviewRow[] = [];
  for (const line of linkedLines) {
    if (!line.id) continue;
    const from = Number(line.amount || 0);
    const to = hasEstimate(newItem) ? fromMinor(newItem.estimateMinor!) : from;
    if ((periodStatus[line.periodId] ?? 'DRAFT') === 'DECIDED') {
      out.push({ pid: line.periodId, lineId: line.id, from, to: from, action: 'locked-unchanged' });
      continue;
    }
    let reason = '';
    if (statusOf(newItem) !== 'ACTIVE') reason = 'no longer active';
    else if (!hasEstimate(newItem)) reason = 'now date only';
    else if (budgetInOf(newItem) !== line.periodId) reason = `now budgeted in ${budgetInOf(newItem)}`;
    if (reason) {
      out.push({ pid: line.periodId, lineId: line.id, from, to: from, action: 'move-offer', reason });
      continue;
    }
    const changed = from !== to || line.name !== newItem.title.trim() || (newItem.group && line.group !== newItem.group);
    if (changed) out.push({ pid: line.periodId, lineId: line.id, from, to, action: 'update' });
  }
  return out.sort((a, b) => a.pid.localeCompare(b.pid));
}

/** Items due from today (inclusive) within `days`, soonest first. Cancelled and done items are left out. */
export function upcoming<T extends YearItem>(items: T[], todayIso: string, days = 60): T[] {
  const start = Date.parse(`${todayIso}T00:00:00Z`);
  const end = start + days * 86_400_000;
  return items
    .filter((item) => statusOf(item) === 'ACTIVE' && isDateOnly(item.dueDate))
    .filter((item) => {
      const t = Date.parse(`${item.dueDate}T00:00:00Z`);
      return t >= start && t <= end;
    })
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.title.localeCompare(b.title));
}

/** Items of a calendar year grouped by due month ('YYYY-MM' → items), months in order. */
export function itemsByDueMonth<T extends YearItem>(items: T[], year: number) {
  const map: Record<string, T[]> = {};
  for (let m = 1; m <= 12; m += 1) map[`${year}-${String(m).padStart(2, '0')}`] = [];
  for (const item of items) {
    const key = String(item.dueDate || '').slice(0, 7);
    if (map[key]) map[key].push(item);
  }
  Object.values(map).forEach((rows) => rows.sort((a, b) => a.dueDate.localeCompare(b.dueDate)));
  return map;
}

/** Dated expenses by funding month. Does not include reminders or regular costs. */
export function expensesByBudgetMonth<T extends YearItem>(items: T[], year: number): Record<string, T[]> {
  const months = itemsByDueMonth<T>([], year);
  for (const item of items) {
    if (!hasEstimate(item) || statusOf(item) === 'CANCELLED') continue;
    const pid = budgetInOf(item);
    if (months[pid]) months[pid].push(item);
  }
  Object.values(months).forEach(rows => rows.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.title.localeCompare(b.title)));
  return months;
}

/** Budget-in choices for a due date: six months before it up to the month after. */
export function budgetInChoices(dueDate: string) {
  if (!isDateOnly(dueDate)) return [];
  const y = Number(dueDate.slice(0, 4));
  const m = Number(dueDate.slice(5, 7)) - 1;
  const out: string[] = [];
  for (let k = -6; k <= 1; k += 1) {
    const d = new Date(Date.UTC(y, m + k, 1));
    out.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  return out;
}
