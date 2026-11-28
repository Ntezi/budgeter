// App-side wrappers for the year plan (BUDG-2, see yearPlanCore.ts).
import { collection, doc, onSnapshot, query, where } from 'firebase/firestore';
import { db } from '../firebase';
import { planGroupToTag } from '../groups';
import { yearLineId, type DecisionLike, type LinkedLine, type YearItem, type YearItemInput } from '../rules/yearPlan';
import { APP_CURRENCY } from './planLines';
import { activeWorkspaceId, docMatchesActiveScope, scopedPeriodDocId } from './scope';
import {
  applyYearItemEdit,
  createYearItem,
  includeYearItem,
  previewYearItemEdit,
  removeYearLine,
  outlineInScope,
  outlineOf,
  saveMonthOutline as saveMonthOutlineCore,
  saveYearOutline,
  skipYearItem,
  unskipYearItem,
  type IncludeInput,
  type YearCtx,
} from './yearPlanCore';

export { YearPlanError } from './yearPlanCore';

function ctx(userId: string): YearCtx {
  return { firestore: db, userId, appCurrency: APP_CURRENCY, workspaceId: activeWorkspaceId(), periodDocIdFor: scopedPeriodDocId };
}

export type YearItemRow = YearItem & { id: string };

export function watchYearItems(userId: string, cb: (rows: YearItemRow[]) => void) {
  return onSnapshot(collection(db, 'users', userId, 'yearItems'), (snap) => {
    const rows: YearItemRow[] = [];
    snap.forEach((d) => {
      const data = d.data() as YearItem;
      if (docMatchesActiveScope(data as any)) rows.push({ ...data, id: d.id });
    });
    rows.sort((a, b) => String(a.dueDate).localeCompare(String(b.dueDate)));
    cb(rows);
  });
}

/** Annual outline; revision (missing = 0) is the 2nd argument, for saveOutline's lost-update check. */
export function watchYearOutline(userId: string, year: number, cb: (notes: string, revision: number) => void) {
  return onSnapshot(doc(db, 'users', userId, 'yearOutline', String(year)), (snap) => cb(String(snap.data()?.notes ?? ''), Number(snap.data()?.revision ?? 0)));
}

/** BUDG-46: goals text of a month; loaded=false until the first read, so blank text cannot overwrite saved text. */
export type OutlineDoc = { notes: string; revision: number; loaded: boolean };

/** Goals of the 12 months of a year (query year ==, then scope filter), keyed by 'YYYY-MM'; months without a doc are absent. */
export function watchMonthOutlines(userId: string, year: number, cb: (byMonth: Record<string, OutlineDoc>) => void) {
  return onSnapshot(query(collection(db, 'users', userId, 'monthOutlines'), where('year', '==', year)), (snap) => {
    const out: Record<string, OutlineDoc> = {};
    snap.forEach((d) => {
      const data = d.data() as { periodId?: string; workspaceId?: string };
      if (outlineInScope(activeWorkspaceId(), data) && data.periodId) out[data.periodId] = { ...outlineOf(data), loaded: true };
    });
    cb(out);
  });
}

/** Goals of one month (read-only card in Month Plan). */
export function watchMonthOutline(userId: string, periodId: string, cb: (d: OutlineDoc) => void) {
  return onSnapshot(doc(db, 'users', userId, 'monthOutlines', scopedPeriodDocId(periodId)), (snap) =>
    cb({ ...outlineOf(snap.exists() && outlineInScope(activeWorkspaceId(), snap.data() as { workspaceId?: string }) ? snap.data() : undefined), loaded: true })
  );
}

export function watchYearDecisions(userId: string, periodId: string, cb: (rows: DecisionLike[]) => void) {
  return onSnapshot(collection(db, 'users', userId, 'periods', scopedPeriodDocId(periodId), 'yearDecisions'), (snap) =>
    cb(snap.docs.map((d) => ({ id: d.id, ...(d.data() as DecisionLike) })))
  );
}

/** Linked lines of the given items (one doc listener per item and month; for year totals). */
export function watchYearLines(userId: string, items: YearItemRow[], cb: (rows: LinkedLine[]) => void) {
  const found: Record<string, LinkedLine> = {};
  const unsubs: (() => void)[] = [];
  const emit = () => cb(Object.values(found));
  for (const item of items) {
    for (const pid of item.linkedPeriodIds ?? []) {
      const key = `${pid}/${item.id}`;
      const ref = doc(db, 'users', userId, 'periods', scopedPeriodDocId(pid), 'planItems', yearLineId(item.id));
      unsubs.push(
        onSnapshot(ref, (snap) => {
          if (snap.exists()) found[key] = { id: snap.id, ...(snap.data() as any), periodId: pid };
          else delete found[key];
          emit();
        }, () => undefined)
      );
    }
  }
  if (!unsubs.length) emit();
  return () => unsubs.forEach((u) => u());
}

export const addYearItem = (userId: string, input: YearItemInput, opts?: { planYear?: number }) => createYearItem(ctx(userId), input, opts);
export const previewYearEdit = (userId: string, itemId: string, input: YearItemInput) => previewYearItemEdit(ctx(userId), itemId, input);
export const saveYearEdit = (userId: string, itemId: string, input: YearItemInput, opts: { expectedRevision: number; applyToDrafts: boolean }) =>
  applyYearItemEdit(ctx(userId), itemId, input, opts);
export const includeYearItemInMonth = (userId: string, periodId: string, input: Omit<IncludeInput, 'tag'> & { group: string }) =>
  includeYearItem(ctx(userId), periodId, { ...input, tag: planGroupToTag(input.group) });
export const skipYearItemInMonth = (userId: string, periodId: string, itemId: string) => skipYearItem(ctx(userId), periodId, itemId);
export const unskipYearItemInMonth = (userId: string, periodId: string, itemId: string) => unskipYearItem(ctx(userId), periodId, itemId);
export const removeYearItemFromMonth = (userId: string, periodId: string, itemId: string) => removeYearLine(ctx(userId), periodId, itemId);
export const saveOutline = (userId: string, year: number, notes: string, expectedRevision?: number) => saveYearOutline(ctx(userId), year, notes, expectedRevision);
export const saveMonthOutline = (userId: string, periodId: string, notes: string, expectedRevision: number) => saveMonthOutlineCore(ctx(userId), periodId, notes, expectedRevision);
