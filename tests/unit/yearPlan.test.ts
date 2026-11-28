// BUDG-2 pure rules and ADR-1 money helpers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromMinor, parseMinorInput, sumMinor, toMinor, minorToInput } from '../../lib/money';
import {
  budgetInChoices,
  budgetInOf,
  editPreview,
  expensesByBudgetMonth,
  itemsByDueMonth,
  offersForDraft,
  upcoming,
  validateYearItem,
  yearLineId,
  yearTotals,
  type YearItem,
} from '../../lib/rules/yearPlan';

const renewal: YearItem = { id: 'yr-a', title: 'Residence card renewal', dueDate: '2027-06-14', budgetInPeriodId: '2027-05', estimateMinor: 15000, group: 'NEED', status: 'ACTIVE', revision: 1 };
const dateOnly: YearItem = { id: 'yr-b', title: 'Visa appointment', dueDate: '2027-05-20' };

test('ADR-1 money: integer minor units, exact sums, 2-decimal writes', () => {
  assert.equal(toMinor(1.005), 101);
  assert.equal(toMinor(0.1 + 0.2), 30);
  assert.equal(fromMinor(12345), 123.45);
  assert.throws(() => fromMinor(1.5));
  assert.equal(sumMinor([10, 20, 30]), 60);
  assert.deepEqual(parseMinorInput('1,250.5'), { minor: 125050 });
  assert.deepEqual(parseMinorInput(''), { minor: null });
  assert.ok(parseMinorInput('12.345').error);
  assert.ok(parseMinorInput('abc').error);
  assert.equal(minorToInput(15000), '150.00');
});

test('AC-2 date-only item is valid without an estimate; due date and Budget-in month are separate', () => {
  assert.deepEqual(validateYearItem({ title: 'Visa appointment', dueDate: '2027-05-20' }), []);
  assert.deepEqual(validateYearItem({ title: 'Renewal', dueDate: '2027-06-14', budgetInPeriodId: '2027-05', estimateMinor: 15000, group: 'NEED' }), []);
  assert.equal(budgetInOf(renewal), '2027-05');
  assert.equal(budgetInOf(dateOnly), '2027-05', 'absent Budget-in = due month');
  assert.ok(validateYearItem({ title: '', dueDate: '2027-02-30' }).length >= 2);
  assert.ok(validateYearItem({ title: 'x', dueDate: '2027-01-01', estimateMinor: 12.5 }).length);
  assert.ok(validateYearItem({ title: 'x', dueDate: '2027-01-01', estimateMinor: 0 }).length);
  assert.ok(validateYearItem({ title: 'x', dueDate: '2027-01-01', fundingAccountId: 'a/b' }).length);
  assert.deepEqual(budgetInChoices('2027-06-14'), ['2026-12', '2027-01', '2027-02', '2027-03', '2027-04', '2027-05', '2027-06', '2027-07']);
});

test('AC-3 offersForDraft: only DRAFT months, active items with an estimate budgeted in that month, not linked or skipped', () => {
  const items = [renewal, dateOnly, { ...renewal, id: 'yr-c', status: 'CANCELLED' as const }, { ...renewal, id: 'yr-d', budgetInPeriodId: '2027-06' }, { ...renewal, id: 'yr-e' }, { ...renewal, id: 'yr-f' }];
  const ids = (xs: YearItem[]) => xs.map((x) => x.id);
  assert.deepEqual(ids(offersForDraft('2027-05', { status: 'DRAFT' }, items, [{ id: 'year_yr-e' }], [{ id: 'yr-f', decision: 'SKIPPED' }])), ['yr-a']);
  assert.deepEqual(offersForDraft('2027-05', { status: 'DECIDED' }, items, [], []), []);
  assert.deepEqual(offersForDraft('2027-05', null, items, [], []), [], 'missing month: nothing, never created');
  assert.deepEqual(ids(offersForDraft('2027-05', {}, [renewal], [], [])), ['yr-a'], 'pre-change period without status = DRAFT');
});

test('AC-4 stable link id from the item id only', () => {
  assert.equal(yearLineId('yr-a'), 'year_yr-a');
  assert.throws(() => yearLineId('../x'));
  assert.throws(() => yearLineId('a/b'));
});

test('AC-6 yearTotals counts each item once: linked line amount, else estimate', () => {
  const items = [renewal, { ...renewal, id: 'yr-g', estimateMinor: 5000 }, dateOnly, { ...renewal, id: 'yr-x', status: 'CANCELLED' as const }];
  const lines = [{ id: 'year_yr-a', amount: 160, sourceType: 'YEAR_ITEM', sourceId: 'yr-a', periodId: '2027-05' }, { id: 'plan-rent', amount: 1000, periodId: '2027-05' }];
  const t = yearTotals(items, lines);
  assert.equal(t.totalMinor, 16000 + 5000);
  assert.equal(t.inBudgetsMinor, 16000);
  assert.equal(t.estimatesMinor, 5000);
  assert.notEqual(t.totalMinor, 15000 + 16000 + 5000, 'never annual estimate + linked line');
});

test('AC-6 editPreview: draft update, locked unchanged, moved month offered, nothing else', () => {
  const lines = [
    { id: 'year_yr-a', amount: 150, name: renewal.title, group: 'NEED', periodId: '2027-05' },
    { id: 'year_yr-a', amount: 150, name: renewal.title, group: 'NEED', periodId: '2027-04' },
  ];
  const status = { '2027-05': 'DRAFT', '2027-04': 'DECIDED' };
  const up = editPreview({ ...renewal, estimateMinor: 18000 }, lines, status);
  assert.deepEqual(up.map((r) => [r.pid, r.action, r.from, r.to]), [['2027-04', 'locked-unchanged', 150, 150], ['2027-05', 'update', 150, 180]]);
  const moved = editPreview({ ...renewal, budgetInPeriodId: '2027-03' }, lines, status);
  assert.deepEqual(moved.map((r) => r.action), ['locked-unchanged', 'move-offer']);
  assert.deepEqual(editPreview(renewal, [lines[0]], status), [], 'no change, no row');
  assert.equal(editPreview({ ...renewal, estimateMinor: undefined }, [lines[0]], status)[0].action, 'move-offer');
});

test('AC-1 upcoming window and month grouping', () => {
  const items = [renewal, dateOnly, { ...renewal, id: 'late', dueDate: '2027-09-01' }, { ...renewal, id: 'done', dueDate: '2027-05-25', status: 'DONE' as const }];
  assert.deepEqual(upcoming(items, '2027-05-01', 60).map((i) => i.id), ['yr-b', 'yr-a']);
  const by = itemsByDueMonth(items, 2027);
  assert.equal(Object.keys(by).length, 12);
  assert.deepEqual(by['2027-05'].map((i) => i.id), ['yr-b', 'done']);
});

// BUDG-45
import { ACTIVATION_CAP, activationCandidates, activationOverflow, budgetMonthMode, budgetMonthProblems, closedMonthLinkedError, closedMonthUnlinkedNote, linkNeedsOpenMonth, overrideFits, yearBounds, offersForDraft as offersBudg45, suggestAnnualCosts, validateYearItem as validateBudg45, type YearItem as YearItemBudg45 } from '../../lib/rules/yearPlan';

const linkedItem = (over: Partial<YearItemBudg45> = {}): YearItemBudg45 => ({ id: 'y1', title: 'Passport', dueDate: '2033-05-14', budgetInPeriodId: '2033-03', estimateMinor: 12000, annualCostId: 'exp-passport', ...over });

test('BUDG-45 validation: annualCostId must be a safe id; PAUSED is a status', () => {
  const base = { title: 'x', dueDate: '2033-05-14' };
  assert.deepEqual(validateBudg45({ ...base, annualCostId: 'exp-passport', status: 'PAUSED' }), []);
  assert.ok(validateBudg45({ ...base, annualCostId: 'a/b' }).includes('Invalid reference.'));
  assert.deepEqual(validateBudg45(base), [], 'old docs without the field stay valid');
});

test('BUDG-46 (was BUDG-45) activationCandidates: unlinked items with an estimate now count; reminders, PAUSED/DONE, other months do not; capped', () => {
  const pid = '2033-03';
  const items = [
    linkedItem({ id: 'ok' }),
    linkedItem({ id: 'paused', status: 'PAUSED' }),
    linkedItem({ id: 'done', status: 'DONE' }),
    linkedItem({ id: 'noest', estimateMinor: undefined }),
    linkedItem({ id: 'unlinked', annualCostId: undefined }),
    linkedItem({ id: 'other', budgetInPeriodId: '2033-04' }),
    linkedItem({ id: 'due', budgetInPeriodId: undefined, dueDate: '2033-03-20' }),
    linkedItem({ id: 'bad id', }),
  ];
  // BUDG-46 AC-5 flipped this: 'unlinked' (estimate, no annualCostId) is now a candidate; 'noest' (reminder) still is not.
  assert.deepEqual(activationCandidates(pid, items).map((i) => i.id), ['ok', 'unlinked', 'due']);
  const many = Array.from({ length: ACTIVATION_CAP + 5 }, (_, i) => linkedItem({ id: `m${i}` }));
  assert.equal(activationCandidates(pid, many).length, ACTIVATION_CAP);
  assert.equal(activationOverflow(pid, many), 5, 'R4: the items over the cap are counted, not silent');
  assert.equal(activationOverflow(pid, items), 0);
});

test('BUDG-45 offersForDraft hides a linked item whose exp_ line is already in the month; unlinked unchanged', () => {
  const draft = { status: 'DRAFT' };
  const items = [linkedItem({ id: 'l' }), linkedItem({ id: 'u', annualCostId: undefined })];
  assert.deepEqual(offersBudg45('2033-03', draft, items, [], []).map((i) => i.id), ['l', 'u']);
  assert.deepEqual(offersBudg45('2033-03', draft, items, [{ id: 'exp_exp-passport' }], []).map((i) => i.id), ['u']);
  assert.deepEqual(offersBudg45('2033-03', draft, [linkedItem({ id: 'p', status: 'PAUSED' })], [], []), []);
});

test('BUDG-45 suggestAnnualCosts: case and accents, prefix first, paused last, duplicates kept, cap 5', () => {
  const rows = [
    { id: 'a', name: 'Car insurance', amount: 360, active: true },
    { id: 'b', name: 'Car insurance', amount: 410, active: true },
    { id: 'p', name: 'Passport renewal', amount: 120, active: true },
    { id: 'l', name: 'Driving licence', amount: 80, active: false },
    { id: 'e', name: 'Éco tax', amount: 5, active: true, tags: ['car'] },
    { id: 'x', name: 'Scarcity fund', amount: 1, active: false },
  ];
  assert.deepEqual(suggestAnnualCosts(rows, 'PASS').map((r) => r.id), ['p']);
  assert.deepEqual(suggestAnnualCosts(rows, 'car').map((r) => r.id), ['a', 'b', 'e', 'x'], 'prefix, then tag match, then paused');
  assert.deepEqual(suggestAnnualCosts(rows, 'eco').map((r) => r.id), ['e'], 'accent folded');
  assert.deepEqual(suggestAnnualCosts(rows, 'c').map((r) => r.id), [], 'under 2 characters shows nothing');
  assert.deepEqual(suggestAnnualCosts(rows, 'zzz'), []);
  assert.equal(suggestAnnualCosts(Array.from({ length: 9 }, (_, i) => ({ id: `r${i}`, name: `Cost ${i}` })), 'cost').length, 5);
});

import { linkNeedsOpenMonth } from '../../lib/rules/yearPlan';
test('BUDG-45 F2: closed-month check only for a new or changed link or Budget-in month', () => {
  const saved = { annualCostId: 'c1', budgetInPeriodId: '2030-03', dueDate: '2030-05-01' };
  assert.equal(linkNeedsOpenMonth({ ...saved }, saved), false, 'unchanged historical item stays editable');
  assert.equal(linkNeedsOpenMonth({ ...saved, annualCostId: 'c2' }, saved), true);
  assert.equal(linkNeedsOpenMonth({ ...saved, budgetInPeriodId: '2030-04' }, saved), true);
  assert.equal(linkNeedsOpenMonth({ annualCostId: 'c1', dueDate: '2030-03-09' }, { ...saved, budgetInPeriodId: undefined, dueDate: '2030-03-01' }), false, 'default month same');
  assert.equal(linkNeedsOpenMonth(saved, null), true, 'new item');
  assert.equal(linkNeedsOpenMonth({ ...saved, annualCostId: undefined }, saved), false, 'unlinked');
});
test('BUDG-45 offersForDraft: any line carrying the annual cost covers the item', () => {
  const it = { id: 'z', title: 'Z', dueDate: '2030-03-01', estimateMinor: 100, annualCostId: 'c9' } as YearItemBudg45;
  assert.deepEqual(offersBudg45('2030-03', { status: 'DRAFT' }, [it], [{ id: 'year_other', annualCostId: 'c9' }], []), []);
  assert.deepEqual(offersBudg45('2030-03', { status: 'DRAFT' }, [it], [{ id: 'year_other' }], []).map((i) => i.id), ['z']);
});

// BUDG-46 AC-2: derived vs legacy override budget month
test('BUDG-46 budgetMonthMode: absent or equal = DERIVED, different = OVERRIDE; budgetInOf unchanged', () => {
  assert.equal(budgetMonthMode({ dueDate: '2034-06-14' }), 'DERIVED');
  assert.equal(budgetMonthMode({ dueDate: '2034-06-14', budgetInPeriodId: '2034-06' }), 'DERIVED', 'every pre-BUDG-46 doc stores the field; equal counts as derived');
  assert.equal(budgetMonthMode({ dueDate: '2034-06-14', budgetInPeriodId: '2034-05' }), 'OVERRIDE');
  assert.equal(budgetMonthMode({ dueDate: '2034-06-14', budgetInPeriodId: 'junk' }), 'DERIVED');
  assert.equal(budgetInOf({ dueDate: '2034-06-14', budgetInPeriodId: '2034-05' }), '2034-05');
  assert.equal(budgetInOf({ dueDate: '2034-06-14' }), '2034-06');
});

test('BUDG-46 overrideFits edges: -6 and +1 fit, -7 and +2 do not (year boundary too)', () => {
  assert.equal(overrideFits('2034-01', '2034-07-10'), true);
  assert.equal(overrideFits('2034-08', '2034-07-10'), true);
  assert.equal(overrideFits('2033-12', '2034-07-10'), false);
  assert.equal(overrideFits('2034-09', '2034-07-10'), false);
  assert.equal(overrideFits('2033-12', '2034-01-05'), true, 'one month before January is in the previous year');
  assert.equal(overrideFits('2034-07', 'not-a-date'), false);
});

test('BUDG-46 yearBounds and budgetMonthProblems: create has no override and stays in the plan year; edit keeps, clears or refuses', () => {
  assert.deepEqual(yearBounds(2034), { min: '2034-01-01', max: '2034-12-31' });
  assert.deepEqual(budgetMonthProblems({ dueDate: '2034-12-31' }, null, 2034), []);
  assert.deepEqual(budgetMonthProblems({ dueDate: '2034-01-01' }, null, 2034), []);
  assert.equal(budgetMonthProblems({ dueDate: '2035-01-01' }, null, 2034).length, 1, 'Dec 31 / Jan 1: the next year is another year');
  assert.equal(budgetMonthProblems({ dueDate: '2033-12-31' }, null, 2034).length, 1);
  assert.equal(budgetMonthProblems({ dueDate: '2034-06-14', budgetInPeriodId: '2034-05' }, null, 2034).length, 1, 'create with override');
  const saved = { dueDate: '2034-06-14', budgetInPeriodId: '2034-05' };
  assert.deepEqual(budgetMonthProblems({ dueDate: '2034-06-20', budgetInPeriodId: '2034-05' }, saved), [], 'override kept on a date edit');
  assert.deepEqual(budgetMonthProblems({ dueDate: '2034-06-14' }, saved), [], 'Use due month clears it');
  assert.equal(budgetMonthProblems({ dueDate: '2034-06-14', budgetInPeriodId: '2034-04' }, saved).length, 1, 'a different override is new');
  assert.equal(budgetMonthProblems({ dueDate: '2035-02-14', budgetInPeriodId: '2034-05' }, saved).length, 1, 'kept override now out of the window: never silent');
  assert.equal(budgetMonthProblems({ dueDate: '2034-07-14', budgetInPeriodId: '2034-06' }, { dueDate: '2034-06-14', budgetInPeriodId: '2034-06' }).length, 1, 'saved derived-by-equality is not an override to keep');
});

test('BUDG-46 legacy override outside the window: title or cost edits pass, only a date change that stays out of reach blocks', () => {
  const far = { dueDate: '2034-09-10', budgetInPeriodId: '2034-01' }; // 8 months before: legacy, outside -6/+1
  assert.deepEqual(budgetMonthProblems({ ...far }, far), [], 'same date, same override (title or cost edit)');
  const moved = budgetMonthProblems({ dueDate: '2034-09-12', budgetInPeriodId: '2034-01' }, far);
  assert.equal(moved.length, 1, 'a date edit that leaves the override out of reach blocks');
  assert.match(moved[0], /January 2034 is too far/);
  assert.deepEqual(budgetMonthProblems({ dueDate: '2034-07-12', budgetInPeriodId: '2034-01' }, far), [], 'a date edit that brings it back into the window is fine');
  assert.deepEqual(budgetMonthProblems({ dueDate: '2034-09-10' }, far), [], 'Use due month still clears it');
});

test('BUDG-46 closed month: linked blocked only when link or month is new/changed; copy', () => {
  const linkedIn = { annualCostId: 'exp-a', dueDate: '2034-03-10' };
  assert.equal(linkNeedsOpenMonth(linkedIn, null), true);
  assert.equal(linkNeedsOpenMonth(linkedIn, linkedIn), false, 'historical linked item stays editable');
  assert.equal(linkNeedsOpenMonth({ ...linkedIn, dueDate: '2034-04-10' }, linkedIn), true, 'derived month moved by a date edit');
  assert.equal(linkNeedsOpenMonth({ dueDate: '2034-03-10' }, null), false, 'unlinked is never blocked');
  assert.equal(closedMonthLinkedError('March 2034'), 'March 2034 is closed. Pick a date in another month.');
  assert.equal(closedMonthUnlinkedNote('March 2034'), 'March 2034 is closed, so this stays out of its budget.');
});

test('expense calendar has twelve months, uses funding month and omits date-only and cancelled items', () => {
  const crossYear: YearItem = { id: 'yr-c', title: 'Annual fee', dueDate: '2028-01-08', budgetInPeriodId: '2027-12', estimateMinor: 500 };
  const cancelled: YearItem = { ...renewal, id: 'yr-d', status: 'CANCELLED' };
  const map = expensesByBudgetMonth([dateOnly, renewal, cancelled, crossYear], 2027);
  assert.equal(Object.keys(map).length, 12);
  assert.deepEqual(map['2027-05'].map(item => item.id), ['yr-a']);
  assert.deepEqual(map['2027-06'], []);
  assert.deepEqual(map['2027-12'].map(item => item.id), ['yr-c']);
});
