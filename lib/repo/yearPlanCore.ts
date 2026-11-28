// Year plan data (BUDG-2). Firestore instance is injected so emulator tests run the same
// code as the app. Rules:
// - Year items live in users/{owner}/yearItems and never create a period or a transaction.
// - Including an item writes plan line year_{itemId} and decision yearDecisions/{itemId} in
//   one runTransaction that reads the period (DRAFT required) and the line (absent) first,
//   so retry, double tap, concurrent calls or reopening give one line (SEC-20).
// - Edits reach included lines only through applyYearItemEdit, after a preview; DECIDED
//   months are read and never written (SEC-14: a client-transaction guarantee, not a rule).
import {
  arrayRemove,
  arrayUnion,
  collection,
  deleteField,
  limit,
  query,
  where,
  doc,
  getDoc,
  getDocs,
  runTransaction,
  serverTimestamp,
  type Firestore,
} from 'firebase/firestore';
import { fromMinor, isMinor } from '../money';
import { planGroupToTag } from '../groups';
import { accountIneligibility, isSafeId, linkedLineIdForExpense } from '../rules/defaultAccount';
import { blankPeriodDoc, createPeriodDocIfAbsent, type PeriodCreateOptions, type PeriodCreateResult } from './periodCreateCore';
import {
  activationCandidates,
  activationOverflow,
  budgetInOf,
  budgetMonthMode,
  budgetMonthProblems,
  isMonthId,
  editPreview,
  hasEstimate,
  statusOf,
  validateYearItem,
  yearLineId,
  type LinkedLine,
  type PreviewRow,
  type YearItem,
  type YearItemInput,
} from '../rules/yearPlan';
import {
  PlanLineError,
  allocationRef,
  duplicateCostMessage,
  guardRef,
  lineRef,
  readGuard,
  requireDraft,
  requireUsableAccount,
  writeGuard,
  writeLineAllocation,
  type Ctx,
} from './planLinesCore';

export type YearCtx = {
  firestore: Firestore;
  userId: string;
  appCurrency: string;
  workspaceId?: string | null;
  /** Period doc id for a logical month (scopedPeriodDocId in the app; identity in tests). */
  periodDocIdFor?: (periodId: string) => string;
};

export class YearPlanError extends Error {
  constructor(public code: 'INVALID' | 'NO_ITEM' | 'STALE' | 'NOT_OFFERED' | 'DUPLICATE_COST', message: string) {
    super(message);
    this.name = 'YearPlanError';
  }
}

const ws = (c: { workspaceId?: string | null }) => (c.workspaceId ? { workspaceId: c.workspaceId } : {});
export const itemsCol = (c: YearCtx) => collection(c.firestore, 'users', c.userId, 'yearItems');
const itemRef = (c: YearCtx, itemId: string) => doc(c.firestore, 'users', c.userId, 'yearItems', itemId);
export function monthCtx(c: YearCtx, periodId: string): Ctx {
  return {
    firestore: c.firestore,
    userId: c.userId,
    periodId,
    periodDocId: c.periodDocIdFor ? c.periodDocIdFor(periodId) : periodId,
    appCurrency: c.appCurrency,
    workspaceId: c.workspaceId,
  };
}
const decisionRef = (m: Ctx, itemId: string) => doc(m.firestore, 'users', m.userId, 'periods', m.periodDocId, 'yearDecisions', itemId);

/** The legacy override of an input, or undefined when the item is derived (budget month = due month). */
const overrideOf = (i: Pick<YearItemInput, 'budgetInPeriodId' | 'dueDate'>) => (budgetMonthMode(i) === 'OVERRIDE' ? i.budgetInPeriodId : undefined);

/** Normalised fields for a write: optional fields cleared with deleteField on update. */
function itemFields(input: YearItemInput, forUpdate: boolean) {
  const opt = (v: unknown) => (v === undefined || v === '' ? (forUpdate ? deleteField() : undefined) : v);
  const out: Record<string, unknown> = {
    title: input.title.trim(),
    kind: input.kind ?? (input.estimateMinor ? 'EXPENSE' : 'EVENT'),
    dueDate: input.dueDate,
    // BUDG-46: derived items store no budgetInPeriodId; only a kept legacy override is written.
    budgetInPeriodId: opt(overrideOf(input)),
    estimateMinor: opt(input.estimateMinor),
    group: opt(input.group),
    sourceExpenseItemId: opt(input.sourceExpenseItemId),
    annualCostId: opt(input.annualCostId),
    fundingAccountId: opt(input.fundingAccountId),
    status: input.status ?? 'ACTIVE',
    note: opt(input.note?.trim()),
  };
  Object.keys(out).forEach((k) => out[k] === undefined && delete out[k]);
  return out;
}

function assertValid(input: YearItemInput, saved?: YearItem | null, planYear?: number, withMonthRules = true) {
  const errors = [...validateYearItem(input), ...(withMonthRules ? budgetMonthProblems(input, saved, planYear) : [])];
  if (errors.length) throw new YearPlanError('INVALID', errors.join(' '));
}

/**
 * Creates a dated item (random stable id). Writes users/{owner}/yearItems only. BUDG-46: no override on
 * create (INVALID), and with opts.planYear the due date must lie inside that year.
 */
export async function createYearItem(c: YearCtx, input: YearItemInput, opts?: { planYear?: number }) {
  assertValid(input, null, opts?.planYear);
  const ref = doc(itemsCol(c));
  await runTransaction(c.firestore, async (tx) => {
    tx.set(ref, {
      ...itemFields(input, false),
      currencyCode: c.appCurrency,
      revision: 1,
      linkedPeriodIds: [],
      ...ws(c),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });
  return ref.id;
}

/** Lines of months that already include the item (read only). */
export async function linkedLinesOf(c: YearCtx, item: YearItem & { id: string }) {
  const out: (LinkedLine & { periodStatus?: string })[] = [];
  for (const pid of item.linkedPeriodIds ?? []) {
    if (!isSafeId(pid)) continue;
    const m = monthCtx(c, pid);
    const [p, l] = await Promise.all([
      getDoc(doc(c.firestore, 'users', c.userId, 'periods', m.periodDocId)),
      getDoc(lineRef(m, yearLineId(item.id))),
    ]);
    if (l.exists()) out.push({ id: l.id, ...(l.data() as any), periodId: pid, periodStatus: p.exists() ? p.data()?.status ?? 'DRAFT' : undefined });
  }
  return out;
}

/** Preview of an edit (AC-6). Nothing is written. */
export async function previewYearItemEdit(c: YearCtx, itemId: string, input: YearItemInput): Promise<PreviewRow[]> {
  assertValid(input, undefined, undefined, false);
  const snap = await getDoc(itemRef(c, itemId));
  if (!snap.exists()) throw new YearPlanError('NO_ITEM', 'Year item not found.');
  const item = { id: itemId, ...(snap.data() as YearItem) };
  assertValid(input, item);
  const lines = await linkedLinesOf(c, item);
  const status: Record<string, string | undefined> = {};
  lines.forEach((l) => (status[l.periodId] = l.periodStatus));
  // budgetInPeriodId is set explicitly: a cleared override must not survive the spread.
  return editPreview({ ...item, ...input, budgetInPeriodId: overrideOf(input), title: input.title }, lines, status);
}

/**
 * Saves an edited item; with applyToDrafts it also updates the linked lines of DRAFT months
 * that still belong to the item (same month, estimate present, line not edited since:
 * sourceRevision matches). All in one transaction, re-checking each month's status, so a
 * month locked meanwhile is left unchanged. Never creates a month or a transaction.
 */
export async function applyYearItemEdit(
  c: YearCtx,
  itemId: string,
  input: YearItemInput,
  opts: { expectedRevision: number; applyToDrafts: boolean }
) {
  assertValid(input, undefined, undefined, false); // basic shape here; the budget-month rules run against the saved doc below
  if (!isSafeId(itemId)) throw new YearPlanError('INVALID', 'Invalid item id.');
  return runTransaction(c.firestore, async (tx) => {
    const ref = itemRef(c, itemId);
    const snap = await tx.get(ref);
    if (!snap.exists()) throw new YearPlanError('NO_ITEM', 'Year item not found.');
    const item = snap.data() as YearItem;
    const revision = Number(item.revision ?? 0);
    if (revision !== opts.expectedRevision) throw new YearPlanError('STALE', 'This item changed meanwhile. Reopen it and try again.');
    assertValid(input, item); // BUDG-46: override rules against the saved doc
    const next: YearItem = { ...item, ...input, budgetInPeriodId: overrideOf(input) };
    const updates: { m: Ctx; lineId: string; hasAlloc: boolean }[] = [];
    const locked: string[] = [];
    if (opts.applyToDrafts && statusOf(next) === 'ACTIVE' && hasEstimate(next)) {
      for (const pid of item.linkedPeriodIds ?? []) {
        if (!isSafeId(pid) || budgetInOf(next) !== pid) continue;
        const m = monthCtx(c, pid);
        const p = await tx.get(doc(c.firestore, 'users', c.userId, 'periods', m.periodDocId));
        if (!p.exists()) continue;
        if (p.data()?.status === 'DECIDED') {
          locked.push(pid);
          continue;
        }
        const lineId = yearLineId(itemId);
        const line = await tx.get(lineRef(m, lineId));
        if (!line.exists() || Number(line.data()?.sourceRevision ?? 0) !== revision) continue;
        const alloc = await tx.get(allocationRef(m, lineId));
        updates.push({ m, lineId, hasAlloc: alloc.exists() });
      }
    }
    // BUDG-45 relink: DRAFT months that hold this item's line move their guard to the new cost, or the edit is refused.
    const nextCost = isSafeId(input.annualCostId) ? input.annualCostId : '';
    const prevCost = isSafeId(item.annualCostId) ? item.annualCostId : '';
    const relinks: { m: Ctx; lineId: string; dropPrev: boolean }[] = [];
    if (nextCost && nextCost !== prevCost) {
      for (const pid of item.linkedPeriodIds ?? []) {
        if (!isSafeId(pid)) continue;
        const m = monthCtx(c, pid);
        const p = await tx.get(doc(c.firestore, 'users', c.userId, 'periods', m.periodDocId));
        if (!p.exists() || p.data()?.status === 'DECIDED') continue;
        const lineId = yearLineId(itemId);
        const line = await tx.get(lineRef(m, lineId));
        if (!line.exists()) continue;
        const guard = await readGuard(tx, m, nextCost);
        if (guard.taken && guard.lineId !== lineId) throw new YearPlanError('DUPLICATE_COST', duplicateCostMessage(pid, guard.lineName));
        const prev = prevCost ? await tx.get(guardRef(m, prevCost)) : null;
        relinks.push({ m, lineId, dropPrev: Boolean(prev?.exists() && prev.data()?.lineId === lineId) });
      }
    }
    tx.update(ref, { ...itemFields(input, true), revision: revision + 1, updatedAt: serverTimestamp() });
    for (const r of relinks) {
      if (r.dropPrev) tx.delete(guardRef(r.m, prevCost));
      writeGuard(tx, r.m, nextCost, { lineId: r.lineId, sourceType: 'YEAR_ITEM', sourceId: itemId });
      tx.update(lineRef(r.m, r.lineId), { annualCostId: nextCost, updatedAt: serverTimestamp() });
    }
    for (const u of updates) {
      const amount = fromMinor(next.estimateMinor!);
      tx.update(lineRef(u.m, u.lineId), {
        name: next.title.trim(),
        amount,
        ...(next.group ? { group: next.group } : {}),
        sourceRevision: revision + 1,
        updatedAt: serverTimestamp(),
      });
      if (u.hasAlloc) tx.update(allocationRef(u.m, u.lineId), { amount, sourceItemName: next.title.trim(), updatedAt: serverTimestamp() });
    }
    return { revision: revision + 1, updated: updates.map((u) => u.m.periodId), locked };
  });
}

export type IncludeInput = {
  itemId: string;
  /** Account chosen ('' = none). */
  accountId: string;
  /** Account suggested from the item or its category default ('' = none). */
  suggestedAccountId: string;
  /** Review/edit values; absent = the item's own values. */
  amountMinor?: number;
  name?: string;
  group?: string;
  priority?: number;
  tag: string;
};

/**
 * Adds a year item to month ctx.periodId as plan line year_{itemId}, once. Requires the month
 * to exist and be DRAFT and the item to be ACTIVE, with an estimate, budgeted in this month.
 * Pressing Add is the explicit act: with an account it writes the item_plan_* allocation like
 * every other plan line. Never writes a transaction.
 */
export async function includeYearItem(c: YearCtx, periodId: string, input: IncludeInput) {
  const m = monthCtx(c, periodId);
  const lineId = yearLineId(input.itemId);
  if (input.amountMinor !== undefined && !(isMinor(input.amountMinor) && input.amountMinor > 0)) {
    throw new PlanLineError('INVALID', 'Plan amount must be greater than 0.');
  }
  return runTransaction(c.firestore, async (tx) => {
    await requireDraft(tx, m);
    const existing = await tx.get(lineRef(m, lineId));
    if (existing.exists()) return { created: false, lineId };
    const itemSnap = await tx.get(itemRef(c, input.itemId));
    if (!itemSnap.exists()) throw new YearPlanError('NO_ITEM', 'Year item not found.');
    const item = itemSnap.data() as YearItem;
    // BUDG-45: a linked item whose annual cost line is already in the month is not added twice.
    let guardTaken: { lineId: string; lineName: string } | null = null;
    if (isSafeId(item.annualCostId)) {
      const pre = await tx.get(lineRef(m, linkedLineIdForExpense(item.annualCostId)));
      const guard = await readGuard(tx, m, item.annualCostId);
      if (pre.exists()) throw new YearPlanError('DUPLICATE_COST', duplicateCostMessage(periodId, String(pre.data()?.name || '')));
      if (guard.taken && guard.lineId !== lineId) guardTaken = { lineId: guard.lineId, lineName: guard.lineName };
    }
    if (guardTaken) throw new YearPlanError('DUPLICATE_COST', duplicateCostMessage(periodId, guardTaken.lineName));
    if (statusOf(item) !== 'ACTIVE' || !hasEstimate(item) || budgetInOf(item) !== periodId) {
      throw new YearPlanError('NOT_OFFERED', 'This item is not planned for this month.');
    }
    if (input.accountId) await requireUsableAccount(tx, m, input.accountId);
    const amount = fromMinor(input.amountMinor ?? item.estimateMinor!);
    const name = String(input.name ?? item.title).trim().slice(0, 80) || item.title;
    const group = input.group || item.group || 'NEED';
    const choice = !input.accountId ? undefined : input.accountId === input.suggestedAccountId ? 'DEFAULT' : 'EXPLICIT';
    tx.set(lineRef(m, lineId), {
      name,
      amount,
      group,
      tags: [],
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      sourceType: 'YEAR_ITEM',
      sourceId: input.itemId,
      sourceRevision: Number(item.revision ?? 0),
      ...(isSafeId(item.annualCostId) ? { annualCostId: item.annualCostId } : {}),
      ...(input.accountId ? { plannedAccountId: input.accountId, accountChoice: choice } : {}),
      ...(input.suggestedAccountId ? { suggestedAccountId: input.suggestedAccountId } : {}),
      periodId,
      ...ws(c),
      createdAt: serverTimestamp(),
    });
    if (isSafeId(item.annualCostId)) writeGuard(tx, m, item.annualCostId, { lineId, sourceType: 'YEAR_ITEM', sourceId: input.itemId });
    if (input.accountId) await writeLineAllocation(tx, m, lineId, { name, amount, tag: input.tag }, input.accountId);
    tx.set(decisionRef(m, input.itemId), { decision: 'INCLUDED', at: serverTimestamp(), periodId, ...ws(c) });
    tx.update(itemRef(c, input.itemId), { linkedPeriodIds: arrayUnion(periodId), updatedAt: serverTimestamp() });
    return { created: true, lineId };
  });
}

/** Skip: the item is no longer offered in this month (decision doc, deterministic id). */
export async function skipYearItem(c: YearCtx, periodId: string, itemId: string) {
  const m = monthCtx(c, periodId);
  const lineId = yearLineId(itemId);
  return runTransaction(c.firestore, async (tx) => {
    await requireDraft(tx, m);
    const line = await tx.get(lineRef(m, lineId));
    if (line.exists()) return { skipped: false, reason: 'already included' };
    const dec = await tx.get(decisionRef(m, itemId));
    if (dec.exists() && dec.data()?.decision === 'SKIPPED') return { skipped: true };
    tx.set(decisionRef(m, itemId), { decision: 'SKIPPED', at: serverTimestamp(), periodId, ...ws(c) });
    return { skipped: true };
  });
}

/** Undo a skip in a DRAFT month (the item is offered again). */
export async function unskipYearItem(c: YearCtx, periodId: string, itemId: string) {
  const m = monthCtx(c, periodId);
  if (!isSafeId(itemId)) throw new YearPlanError('INVALID', 'Invalid item id.');
  return runTransaction(c.firestore, async (tx) => {
    await requireDraft(tx, m);
    const dec = await tx.get(decisionRef(m, itemId));
    if (dec.exists() && dec.data()?.decision === 'SKIPPED') tx.delete(decisionRef(m, itemId));
  });
}

/** "Remove from <Month>": deletes the year line (and its allocation) of a DRAFT month, on request only. */
export async function removeYearLine(c: YearCtx, periodId: string, itemId: string) {
  const m = monthCtx(c, periodId);
  const lineId = yearLineId(itemId);
  // Spending posted against the line blocks the removal (checked before the transaction; a residual race remains).
  const spent = await getDocs(query(collection(c.firestore, 'users', c.userId, 'periods', m.periodDocId, 'transactions'), where('planItemId', '==', lineId), limit(1)));
  if (!spent.empty) throw new YearPlanError('INVALID', 'This line has spending. Remove or move the spending first.');
  return runTransaction(c.firestore, async (tx) => {
    await requireDraft(tx, m);
    const line = await tx.get(lineRef(m, lineId));
    const alloc = await tx.get(allocationRef(m, lineId));
    const item = await tx.get(itemRef(c, itemId));
    const costId = line.exists() && isSafeId(line.data()?.annualCostId) ? String(line.data()?.annualCostId) : '';
    const guardSnap = costId ? await tx.get(guardRef(m, costId)) : null;
    if (line.exists()) tx.delete(lineRef(m, lineId));
    if (alloc.exists()) tx.delete(allocationRef(m, lineId));
    if (guardSnap?.exists() && guardSnap.data()?.lineId === lineId) tx.delete(guardRef(m, costId));
    tx.delete(decisionRef(m, itemId));
    if (item.exists()) tx.update(itemRef(c, itemId), { linkedPeriodIds: arrayRemove(periodId), updatedAt: serverTimestamp() });
    return { removed: line.exists() };
  });
}

const MAX_OUTLINE = 2000;
const outlineStale = (what: string) => new YearPlanError('STALE', `This ${what} changed somewhere else. Reload to see it; your text is still here.`);

/**
 * Annual outline text for a calendar year (users/{owner}/yearOutline/{YYYY}). BUDG-46: with
 * expectedRevision (missing revision = 0) a mismatch throws STALE and writes nothing; every save
 * bumps revision. Without it the save is blind, as before. Returns the new revision.
 */
export async function saveYearOutline(c: YearCtx, year: number, notes: string, expectedRevision?: number) {
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new YearPlanError('INVALID', 'Invalid year.');
  const text = String(notes ?? '').slice(0, MAX_OUTLINE);
  return runTransaction(c.firestore, async (tx) => {
    const ref = doc(c.firestore, 'users', c.userId, 'yearOutline', String(year));
    const snap = await tx.get(ref);
    const revision = Number(snap.data()?.revision ?? 0);
    if (expectedRevision !== undefined && revision !== expectedRevision) throw outlineStale('outline');
    tx.set(ref, { notes: text, revision: revision + 1, ...ws(c), updatedAt: serverTimestamp() }, { merge: true });
    return { revision: revision + 1 };
  });
}

/** Monthly outline doc: users/{owner}/monthOutlines/{periodDocId} (workspace-scoped id, so goals never cross workspaces). */
const monthOutlineRef = (c: YearCtx, periodId: string) => doc(c.firestore, 'users', c.userId, 'monthOutlines', monthCtx(c, periodId).periodDocId);
const sameScope = (c: YearCtx, data: { workspaceId?: string } | undefined) => String(data?.workspaceId || '') === String(c.workspaceId || '');
export type MonthOutline = { notes: string; revision: number };
/** Reads one doc's data into an outline (absent = empty, revision 0). */
export const outlineOf = (data: { notes?: unknown; revision?: unknown; periodId?: string; workspaceId?: string } | undefined): MonthOutline => ({ notes: String(data?.notes ?? ''), revision: Number(data?.revision ?? 0) });

/**
 * Saves the goals text of one month (BUDG-46). One transaction with expectedRevision (missing = 0): a
 * mismatch throws STALE and the stored text is untouched. Never creates a period. Max 2000 characters.
 */
export async function saveMonthOutline(c: YearCtx, periodId: string, notes: string, expectedRevision: number) {
  if (!isMonthId(periodId)) throw new YearPlanError('INVALID', 'Invalid month.');
  const text = String(notes ?? '');
  if (text.length > MAX_OUTLINE) throw new YearPlanError('INVALID', `Goals are limited to ${MAX_OUTLINE} characters.`);
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) throw new YearPlanError('INVALID', 'Invalid revision.');
  const ref = monthOutlineRef(c, periodId);
  return runTransaction(c.firestore, async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists() && !sameScope(c, snap.data() as { workspaceId?: string })) throw new YearPlanError('INVALID', 'Invalid month.');
    const revision = Number(snap.data()?.revision ?? 0);
    if (revision !== expectedRevision) throw outlineStale("month's goals");
    tx.set(ref, { year: Number(periodId.slice(0, 4)), periodId, notes: text, revision: revision + 1, ...ws(c), updatedAt: serverTimestamp() });
    return { revision: revision + 1 };
  });
}

/** Month outlines of a year in this scope, keyed by month id ('YYYY-MM'); months without a doc are absent. */
export async function listMonthOutlines(c: YearCtx, year: number): Promise<Record<string, MonthOutline>> {
  const snap = await getDocs(query(collection(c.firestore, 'users', c.userId, 'monthOutlines'), where('year', '==', year)));
  const out: Record<string, MonthOutline> = {};
  for (const d of snap.docs) {
    const data = d.data() as { periodId?: string; workspaceId?: string };
    if (sameScope(c, data) && isMonthId(String(data.periodId || ''))) out[String(data.periodId)] = outlineOf(data);
  }
  return out;
}
/** Scope test for the app-side watchers (same rule as the core readers). */
export const outlineInScope = (workspaceId: string | null | undefined, data: { workspaceId?: string } | undefined) => sameScope({ workspaceId } as YearCtx, data);

/**
 * Month activation with year items (BUDG-45, widened by BUDG-46). Creates the DRAFT month once and, in
 * the same transaction, one year_{itemId} plan line (planned, never an actual) for each ACTIVE year item
 * with an estimate whose Budget-in month is this one, linked to an annual cost or not. Reminders (no
 * estimate) are excluded. A month that already exists (DRAFT or DECIDED) is returned untouched: nothing
 * is written, so retry, double tap and concurrent starts give one line (the period is the guard).
 * Linked items keep the BUDG-45 guard (one line per annual cost and month, first by createdAt wins);
 * unlinked items are deduped by year_{itemId} and the decision doc. Pre-added (year_ or exp_ line),
 * decided and paused items are skipped. Never writes a transaction, never touches another month.
 * overCap = matching items beyond the cap of 50 that got no line (they stay offered through Add).
 */
export async function createPeriodWithAnnualCosts(
  c: YearCtx,
  periodId: string,
  title: string,
  options?: PeriodCreateOptions
): Promise<PeriodCreateResult & { added: number; overCap: number }> {
  if (!c.userId) throw new Error('createPeriodIfAbsent: missing workspace');
  if (!/^[A-Za-z0-9_-]+$/.test(periodId)) throw new Error(`createPeriodIfAbsent: invalid period id "${periodId}"`);
  const m = monthCtx(c, periodId);
  let overCap = 0;
  const plain = async () => ({ ...(await createPeriodDocIfAbsent(c.firestore, c.userId, m.periodDocId, periodId, title, options)), added: 0, overCap });
  let candidates: (YearItem & { id: string })[] = [];
  try {
    const snap = await getDocs(itemsCol(c));
    const rows = snap.docs
      .map((d) => ({ ...(d.data() as YearItem), id: d.id }))
      .filter((row) => (c.workspaceId ? String((row as { workspaceId?: string }).workspaceId || '') === c.workspaceId : true));
    candidates = activationCandidates(periodId, rows) as (YearItem & { id: string })[];
    overCap = activationOverflow(periodId, rows);
    // Orphan lines under a missing period are pre-existing lines we cannot match by id (old "Add to month"
    // lines have a random id): create the month, add no annual lines; the items stay offered for an explicit Add.
    if (candidates.length) {
      const orphan = await getDocs(query(collection(c.firestore, 'users', c.userId, 'periods', m.periodDocId, 'planItems'), limit(1)));
      if (!orphan.empty) candidates = [];
    }
  } catch {
    // Items unreadable: the month is still created; items stay offered through the explicit Add.
    return plain();
  }
  if (!candidates.length) return plain();
  const periodRef = doc(c.firestore, 'users', c.userId, 'periods', m.periodDocId);
  return runTransaction(c.firestore, async (tx) => {
    // All reads first, then all writes.
    const period = await tx.get(periodRef);
    if (period.exists()) return { created: false, status: period.data()?.status === 'DECIDED' ? 'DECIDED' : 'DRAFT', added: 0, overCap } as PeriodCreateResult & { added: number; overCap: number };
    const reads = [];
    for (const cand of candidates) {
      const itemSnap = await tx.get(itemRef(c, cand.id));
      const yearLine = await tx.get(lineRef(m, yearLineId(cand.id)));
      const expLine = isSafeId(cand.annualCostId) ? await tx.get(lineRef(m, linkedLineIdForExpense(cand.annualCostId))) : null; // unlinked: no exp_ line to collide with
      const decision = await tx.get(decisionRef(m, cand.id));
      const fundingId = isSafeId(itemSnap.data()?.fundingAccountId) ? String(itemSnap.data()?.fundingAccountId) : '';
      const account = fundingId ? await tx.get(doc(c.firestore, 'users', c.userId, 'accounts', fundingId)) : null;
      reads.push({ itemSnap, yearLine, expLine, decision, fundingId, account });
    }
    // Winner order comes from the data read here: createdAt (missing = last), then id.
    const millis = (v: unknown) => (v && typeof (v as { toMillis?: () => number }).toMillis === 'function' ? (v as { toMillis: () => number }).toMillis() : Number.MAX_SAFE_INTEGER);
    const eligible = reads
      .filter((r) => {
        if (!r.itemSnap.exists() || r.yearLine.exists() || r.expLine?.exists() || r.decision.exists()) return false;
        const item = r.itemSnap.data() as YearItem;
        if (statusOf(item) !== 'ACTIVE' || !hasEstimate(item) || budgetInOf(item) !== periodId) return false;
        return !(c.workspaceId && String((item as { workspaceId?: string }).workspaceId || '') !== c.workspaceId);
      })
      .sort(
        (a, b) =>
          millis((a.itemSnap.data() as { createdAt?: unknown }).createdAt) - millis((b.itemSnap.data() as { createdAt?: unknown }).createdAt) ||
          a.itemSnap.id.localeCompare(b.itemSnap.id)
      );
    const guards = new Map<string, boolean>(); // annualCostId -> taken
    for (const r of eligible) {
      const cost = String((r.itemSnap.data() as YearItem).annualCostId || '');
      if (cost && isSafeId(cost) && !guards.has(cost)) guards.set(cost, (await readGuard(tx, m, cost)).taken);
    }
    tx.set(periodRef, { ...blankPeriodDoc(periodId, title, options), createdAt: serverTimestamp() });
    let added = 0;
    for (const r of eligible) {
      const item = r.itemSnap.data() as YearItem;
      const cost = isSafeId(item.annualCostId) ? String(item.annualCostId) : ''; // '' = unlinked: no guard
      if (cost) {
        if (guards.get(cost)) continue; // the first eligible item per cost wins; the others get no line and no decision
        guards.set(cost, true);
      }
      const itemId = r.itemSnap.id;
      const lineId = yearLineId(itemId);
      const usable =
        r.fundingId && r.account?.exists() && !accountIneligibility(r.fundingId, [{ id: r.fundingId, ...(r.account.data() as object) }], c.appCurrency)
          ? r.fundingId
          : '';
      const amount = fromMinor(item.estimateMinor!);
      const name = String(item.title).trim().slice(0, 80) || item.title;
      const group = item.group || 'NEED';
      tx.set(lineRef(m, lineId), {
        name,
        amount,
        group,
        tags: [],
        sourceType: 'YEAR_ITEM',
        sourceId: itemId,
        sourceRevision: Number(item.revision ?? 0),
        ...(cost ? { annualCostId: cost } : {}),
        ...(usable ? { plannedAccountId: usable, accountChoice: 'DEFAULT' } : {}),
        ...(r.fundingId ? { suggestedAccountId: r.fundingId } : {}),
        periodId,
        ...ws(c),
        createdAt: serverTimestamp(),
      });
      if (cost) writeGuard(tx, m, cost, { lineId, sourceType: 'YEAR_ITEM', sourceId: itemId });
      if (usable) await writeLineAllocation(tx, m, lineId, { name, amount, tag: planGroupToTag(group as Parameters<typeof planGroupToTag>[0]) }, usable);
      tx.set(decisionRef(m, itemId), { decision: 'INCLUDED', by: 'ACTIVATION', at: serverTimestamp(), periodId, ...ws(c) });
      tx.update(itemRef(c, itemId), { linkedPeriodIds: arrayUnion(periodId), updatedAt: serverTimestamp() });
      added += 1;
    }
    return { created: true, status: 'DRAFT', added, overCap } as PeriodCreateResult & { added: number; overCap: number };
  });
}
