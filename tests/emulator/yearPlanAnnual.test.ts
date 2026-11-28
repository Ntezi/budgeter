// BUDG-45 emulator tests: annual-cost activation (createPeriodWithAnnualCosts). Client SDK signed in
// as the seeded owner, so firestore.rules apply. Months 2041-xx only; synthetic data.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import { collection, connectFirestoreEmulator, doc, getDoc, getDocs, getFirestore, setDoc, terminate, updateDoc, type Firestore } from 'firebase/firestore';
import { connectAuthEmulator, getAuth, signInWithEmailAndPassword } from 'firebase/auth';
import { resolveFirebaseTarget } from '../../lib/firebaseEmulator';
import { emulatorPorts } from '../../lib/emulatorPorts';
import { createPeriodDocIfAbsent } from '../../lib/repo/periodCreateCore';
import { createPeriodWithAnnualCosts, createYearItem, includeYearItem, type YearCtx } from '../../lib/repo/yearPlanCore';
import { budgetMonthMode, offersForDraft, type YearItem, type YearItemInput } from '../../lib/rules/yearPlan';

const target = resolveFirebaseTarget({ useEmulators: '1', projectId: 'demo-budgeta', host: '127.0.0.1', authPort: String(emulatorPorts().auth), firestorePort: String(emulatorPorts().firestore) });
if (!target.useEmulators) throw new Error('emulator target required');
let app: FirebaseApp;
let db: Firestore;
let uid = '';
let c: YearCtx;
const T = Date.now().toString(36); // unique ids per run: no reseed needed between reruns

const lines = async (pid: string, sub = 'planItems') => (await getDocs(collection(db, 'users', uid, 'periods', pid, sub))).docs.map((d) => d.id).sort();
const get = async (...p: string[]) => (await getDoc(doc(db, 'users', uid, ...p))).data() as any;
const linked = (over: Partial<YearItemInput> & { annualCostId?: string } = {}): YearItemInput => ({
  title: 'Passport renewal',
  // BUDG-46: due date follows the Budget-in month unless the test gives one (an override needs an explicit dueDate).
  dueDate: over.dueDate ?? (over.budgetInPeriodId ? `${over.budgetInPeriodId}-15` : '2041-05-14'),
  budgetInPeriodId: '2041-03',
  estimateMinor: 15050,
  group: 'NEED',
  fundingAccountId: 'acc-household',
  annualCostId: 'exp-passport',
  sourceExpenseItemId: 'exp-passport',
  ...over,
});
/**
 * BUDG-46: createYearItem refuses an override, so an item whose Budget-in month differs from its due month is made
 * the way an old release stored it: created derived, then the legacy fields written directly (revision stays 1).
 */
async function createLegacy(input: YearItemInput, ctx: YearCtx = c) {
  if (budgetMonthMode(input) !== 'OVERRIDE') return createYearItem(ctx, input);
  const id = await createYearItem(ctx, { ...input, budgetInPeriodId: undefined, dueDate: `${input.budgetInPeriodId}-15` });
  await updateDoc(doc(db, 'users', uid, 'yearItems', id), { dueDate: input.dueDate, budgetInPeriodId: input.budgetInPeriodId });
  return id;
}
async function item(over: Partial<YearItemInput> = {}) {
  return createLegacy(linked(over));
}

before(async () => {
  app = initializeApp({ projectId: 'demo-budgeta', apiKey: 'demo-api-key' }, `emu-ac-${Date.now()}`);
  db = getFirestore(app);
  connectFirestoreEmulator(db, target.host, target.firestorePort);
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${target.host}:${target.authPort}`, { disableWarnings: true });
  uid = (await signInWithEmailAndPassword(auth, 'owner@example.test', 'seed-owner-pass')).user.uid;
  c = { firestore: db, userId: uid, appCurrency: 'GHS' };
});
after(async () => {
  await terminate(db);
  await deleteApp(app);
});

test('activation writes one linked line in the Budget-in month only; the due month is untouched', async () => {
  const due = '2041-05';
  await createPeriodDocIfAbsent(db, uid, due, due, due);
  const id = await item({ budgetInPeriodId: '2041-03', dueDate: '2041-05-14' }); // legacy override: due May, budgeted in March
  const res = await createPeriodWithAnnualCosts(c, '2041-03', 'March 2041');
  assert.deepEqual([res.created, res.added], [true, 1]);
  const line = await get('periods', '2041-03', 'planItems', `year_${id}`);
  assert.equal(line.amount, 150.5);
  assert.equal(line.sourceType, 'YEAR_ITEM');
  assert.equal(line.sourceId, id);
  assert.equal(line.annualCostId, 'exp-passport');
  assert.equal(line.plannedAccountId, 'acc-household');
  assert.equal(line.periodId, '2041-03');
  assert.equal((await get('periods', '2041-03', 'allocations', `item_plan_year_${id}`)).amount, 150.5);
  const dec = await get('periods', '2041-03', 'yearDecisions', id);
  assert.deepEqual([dec.decision, dec.by], ['INCLUDED', 'ACTIVATION']);
  assert.deepEqual((await get('yearItems', id)).linkedPeriodIds, ['2041-03']);
  assert.deepEqual(await lines(due), [], 'due month has no line');
  assert.equal((await get('periods', '2041-03')).status, 'DRAFT');
});

test('retry twice and three concurrent starts give one line and one decision', async () => {
  const pid = '2041-04';
  const id = await item({ budgetInPeriodId: pid, title: 'Car insurance', annualCostId: 'exp-carins-a', sourceExpenseItemId: 'exp-carins-a' });
  const first = await createPeriodWithAnnualCosts(c, pid, 'April 2041');
  const again = await createPeriodWithAnnualCosts(c, pid, 'April 2041');
  assert.deepEqual([first.created, first.added, again.created, again.added], [true, 1, false, 0]);
  const pid2 = '2041-08';
  const id2 = await item({ budgetInPeriodId: pid2, title: 'Car tax', annualCostId: 'exp-tax', sourceExpenseItemId: 'exp-tax' });
  const runs = await Promise.all([1, 2, 3].map(() => createPeriodWithAnnualCosts(c, pid2, 'August 2041')));
  assert.equal(runs.filter((r) => r.created).length, 1);
  assert.equal(runs.reduce((n, r) => n + r.added, 0), 1);
  assert.ok((await lines(pid)).includes(`year_${id}`));
  assert.equal((await lines(pid2)).filter((x) => x === `year_${id2}`).length, 1);
  assert.deepEqual(await lines(pid2, 'yearDecisions'), [id2]);
});

test('a month that is already DRAFT gets no silent write; the item stays offered and Add is idempotent', async () => {
  const pid = '2041-06';
  await createPeriodDocIfAbsent(db, uid, pid, pid, pid);
  const id = await item({ budgetInPeriodId: pid, title: 'Licence', annualCostId: 'exp-licence', sourceExpenseItemId: 'exp-licence' });
  const res = await createPeriodWithAnnualCosts(c, pid, 'June 2041');
  assert.deepEqual([res.created, res.added], [false, 0]);
  assert.deepEqual(await lines(pid), []);
  assert.deepEqual(await lines(pid, 'yearDecisions'), []);
  const items = [{ id, ...(await get('yearItems', id)) }] as YearItem[];
  assert.deepEqual(offersForDraft(pid, { status: 'DRAFT' }, items, [], []).map((i) => i.id), [id]);
  const add = { itemId: id, accountId: '', suggestedAccountId: '', group: 'NEED', tag: 'NEEDS' };
  const [a, b] = [await includeYearItem(c, pid, add), await includeYearItem(c, pid, add)];
  assert.deepEqual([a.created, b.created], [true, false]);
});

test('pre-added lines (year_ or exp_) are skipped: no duplicate and no decision', async () => {
  const pid = '2041-07';
  const a = await item({ budgetInPeriodId: pid, title: 'Pre A', annualCostId: 'exp-pre-a', sourceExpenseItemId: 'exp-pre-a' });
  const b = await item({ budgetInPeriodId: pid, title: 'Pre B', annualCostId: 'exp-pre-b', sourceExpenseItemId: 'exp-pre-b' });
  const base = collection(db, 'users', uid, 'periods', pid, 'planItems');
  await setDoc(doc(base, `year_${a}`), { name: 'Pre A', amount: 1, group: 'NEED', tags: [], sourceType: 'YEAR_ITEM', sourceId: a });
  await setDoc(doc(base, 'exp_exp-pre-b'), { name: 'Pre B', amount: 2, group: 'NEED', tags: [], sourceType: 'EXPENSE_ITEM', sourceId: 'exp-pre-b' });
  const res = await createPeriodWithAnnualCosts(c, pid, 'July 2041');
  assert.deepEqual([res.created, res.added], [true, 0]);
  assert.deepEqual(await lines(pid), [`exp_exp-pre-b`, `year_${a}`]);
  assert.equal((await get('periods', pid, 'planItems', `year_${a}`)).amount, 1);
  assert.deepEqual(await lines(pid, 'yearDecisions'), []);
  assert.equal(b.length > 0, true);
  // a draft offer for b is hidden while exp_ exists (offersForDraft)
  const rows = [{ id: b, ...(await get('yearItems', b)) }] as YearItem[];
  assert.deepEqual(offersForDraft(pid, { status: 'DRAFT' }, rows, [{ id: 'exp_exp-pre-b' }], []), []);
});

test('paused, done, cancelled, no-estimate and other-month items are skipped; an unlinked item with an estimate is now included (BUDG-46 AC-5, was skipped)', async () => {
  const pid = '2041-09';
  const ok = await item({ budgetInPeriodId: pid, title: 'Only me', annualCostId: 'exp-only', sourceExpenseItemId: 'exp-only' });
  for (const status of ['PAUSED', 'DONE', 'CANCELLED'] as const) {
    await item({ budgetInPeriodId: pid, title: `S ${status}`, status, annualCostId: `exp-${status}`, sourceExpenseItemId: `exp-${status}` });
  }
  await item({ budgetInPeriodId: pid, title: 'No estimate', estimateMinor: undefined, annualCostId: 'exp-noest' });
  const oldShape = await item({ budgetInPeriodId: pid, title: 'Old shape', annualCostId: undefined, sourceExpenseItemId: 'exp-water' });
  await item({ budgetInPeriodId: '2041-10', title: 'Other month', annualCostId: 'exp-other' });
  const res = await createPeriodWithAnnualCosts(c, pid, 'September 2041');
  // BUDG-46 flipped this: the old-shape item (estimate, no annualCostId) used to be skipped; it now gets its planned line too.
  assert.deepEqual([res.created, res.added], [true, 2]);
  assert.deepEqual(await lines(pid), [`year_${ok}`, `year_${oldShape}`].sort());
  assert.equal((await get('periods', pid, 'planItems', `year_${oldShape}`)).annualCostId, undefined, 'unlinked line carries no annualCostId');
  assert.equal((await get('yearItems', oldShape)).annualCostId, undefined);
  assert.deepEqual((await get('yearItems', oldShape)).linkedPeriodIds, [pid]);
  assert.equal((await getDoc(doc(db, 'users', uid, 'periods', '2041-10'))).exists(), false, 'other month not created');
});

test('a DECIDED month is never written', async () => {
  const pid = '2041-11';
  await createPeriodDocIfAbsent(db, uid, pid, pid, pid);
  await updateDoc(doc(db, 'users', uid, 'periods', pid), { status: 'DECIDED' });
  await item({ budgetInPeriodId: pid, title: 'Closed month', annualCostId: 'exp-closed', sourceExpenseItemId: 'exp-closed' });
  const res = await createPeriodWithAnnualCosts(c, pid, 'November 2041');
  assert.deepEqual([res.created, res.status, res.added], [false, 'DECIDED', 0]);
  assert.deepEqual(await lines(pid), []);
});

test('an unusable funding account does not fail activation: line without account, suggestion kept', async () => {
  const pid = '2041-12';
  const id = await item({ budgetInPeriodId: pid, title: 'Gone account', annualCostId: 'exp-gone', sourceExpenseItemId: 'exp-gone', fundingAccountId: 'acc-gone-45' });
  const res = await createPeriodWithAnnualCosts(c, pid, 'December 2041');
  assert.equal(res.added, 1);
  const line = await get('periods', pid, 'planItems', `year_${id}`);
  assert.equal(line.plannedAccountId, undefined);
  assert.equal(line.suggestedAccountId, 'acc-gone-45');
  assert.deepEqual(await lines(pid, 'allocations'), []);
});

test('workspace scope is stamped and a legacy item is not activated in a workspace', async () => {
  const pid = '2042-01';
  const cw: YearCtx = { ...c, workspaceId: `ws45${T}` };
  const own = await createLegacy(linked({ budgetInPeriodId: pid, title: 'WS item', annualCostId: 'exp-ws', sourceExpenseItemId: 'exp-ws' }), cw);
  const legacy = await createLegacy(linked({ budgetInPeriodId: pid, title: 'Legacy item', annualCostId: 'exp-legacy', sourceExpenseItemId: 'exp-legacy' }));
  const res = await createPeriodWithAnnualCosts(cw, pid, 'January 2042', { workspaceId: cw.workspaceId! });
  assert.equal(res.added, 1);
  assert.equal((await get('periods', pid)).workspaceId, cw.workspaceId);
  assert.equal((await get('periods', pid, 'planItems', `year_${own}`)).workspaceId, cw.workspaceId);
  assert.equal((await get('periods', pid, 'yearDecisions', own)).workspaceId, cw.workspaceId);
  assert.equal((await getDoc(doc(db, 'users', uid, 'periods', pid, 'planItems', `year_${legacy}`))).exists(), false);
});

test('Repeats lines and other months are untouched by an activation', async () => {
  const other = '2042-02';
  await createPeriodDocIfAbsent(db, uid, other, other, other);
  await setDoc(doc(db, 'users', uid, 'periods', other, 'planItems', 'recbudget_plan_rec1_2042-02'), { name: 'Internet', amount: 45, group: 'NEED', tags: [] });
  const before = JSON.stringify(await Promise.all([lines(other), get('periods', other)]));
  await item({ budgetInPeriodId: '2042-03', title: 'Next month', annualCostId: 'exp-next', sourceExpenseItemId: 'exp-next' });
  const res = await createPeriodWithAnnualCosts(c, '2042-03', 'March 2042');
  assert.equal(res.added, 1);
  assert.equal(JSON.stringify(await Promise.all([lines(other), get('periods', other)])), before);
  assert.deepEqual(await lines('2042-03'), (await lines('2042-03')).filter((x) => x.startsWith('year_')));
});

test('a month with no linked items is created exactly as before', async () => {
  const res = await createPeriodWithAnnualCosts(c, '2042-04', 'April 2042');
  assert.deepEqual([res.created, res.status, res.added], [true, 'DRAFT', 0]);
  const p = await get('periods', '2042-04');
  assert.deepEqual([p.status, p.incomeTotal], ['DRAFT', 0]);
  assert.deepEqual(await lines('2042-04'), []);
});

// ---- Addendum v2: per-period identity guard (release blocker: two items, one cost, one month) ----
import { deleteDoc } from 'firebase/firestore';
import { applyYearItemEdit, monthCtx, removeYearLine } from '../../lib/repo/yearPlanCore';
import { addLinkedExpenseLine } from '../../lib/repo/planLinesCore';

const COST = (n: string) => ({ annualCostId: `g-${n}-${T}`, sourceExpenseItemId: `g-${n}-${T}` });
const guardIds = async (pid: string) => (await getDocs(collection(db, 'users', uid, 'periods', pid, 'annualCostGuards'))).docs.map((d) => d.id).sort();
const mkPeriod = (pid: string) => createPeriodDocIfAbsent(db, uid, pid, pid, pid);
const addIn = (pid: string, itemId: string) => includeYearItem(c, pid, { itemId, accountId: '', suggestedAccountId: '', group: 'NEED', tag: 'NEEDS' });
const dup = /already has this annual cost/;

test('repro pair: two items, one cost, one month -> one line, one guard, one allocation (sequential and x3 concurrent)', async () => {
  const pid = '2051-02';
  const cost = COST('pair');
  const a = await item({ budgetInPeriodId: pid, title: 'Pair A', ...cost });
  const b = await item({ budgetInPeriodId: pid, title: 'Pair B', ...cost });
  const res = await createPeriodWithAnnualCosts(c, pid, 'Feb 2051');
  assert.equal(res.added, 1);
  const ls = (await lines(pid)).filter((x) => x.startsWith('year_'));
  assert.equal(ls.length, 1);
  assert.deepEqual(await guardIds(pid), [cost.annualCostId]);
  assert.equal((await lines(pid, 'allocations')).length, 1);
  assert.deepEqual(await lines(pid, 'yearDecisions'), [ls[0].slice(5)], 'the loser gets no decision');
  assert.ok([a, b].includes(ls[0].slice(5)));
  // concurrent, new month
  const pid2 = '2051-03';
  const c2 = COST('pair2');
  await item({ budgetInPeriodId: pid2, title: 'P2 A', ...c2 });
  await item({ budgetInPeriodId: pid2, title: 'P2 B', ...c2 });
  await Promise.all([1, 2, 3].map(() => createPeriodWithAnnualCosts(c, pid2, 'Mar 2051')));
  assert.equal((await lines(pid2)).filter((x) => x.startsWith('year_')).length, 1);
  assert.deepEqual(await guardIds(pid2), [c2.annualCostId]);
  assert.equal((await lines(pid2, 'allocations')).length, 1);
});

test('activation then explicit Add of the other item is refused; retry of the winner is a no-op', async () => {
  const pid = '2051-04';
  const cost = COST('act');
  const a = await item({ budgetInPeriodId: pid, title: 'Act A', ...cost });
  const b = await item({ budgetInPeriodId: pid, title: 'Act B', ...cost });
  await createPeriodWithAnnualCosts(c, pid, 'Apr 2051');
  const winner = (await lines(pid)).find((x) => x.startsWith('year_'))!.slice(5);
  const loser = winner === a ? b : a;
  await assert.rejects(addIn(pid, loser), dup);
  assert.equal((await addIn(pid, winner)).created, false);
  assert.equal((await lines(pid)).filter((x) => x.startsWith('year_')).length, 1);
  assert.equal((await lines(pid, 'allocations')).length, 1);
});

test('two explicit Adds of different items at once: one line, one DUPLICATE_COST', async () => {
  const pid = '2051-05';
  const cost = COST('adds');
  const a = await item({ budgetInPeriodId: pid, title: 'Add A', ...cost });
  const b = await item({ budgetInPeriodId: pid, title: 'Add B', ...cost });
  await mkPeriod(pid);
  const out = await Promise.allSettled([addIn(pid, a), addIn(pid, b)]);
  assert.equal(out.filter((r) => r.status === 'fulfilled' && r.value.created).length, 1);
  assert.equal(out.filter((r) => r.status === 'rejected').length, 1);
  assert.match(String((out.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason.message), dup);
  assert.equal((await lines(pid)).filter((x) => x.startsWith('year_')).length, 1);
  assert.deepEqual(await guardIds(pid), [cost.annualCostId]);
});

test('same cost in two months and two years gets one line each; two costs with one label get two', async () => {
  const cost = COST('span');
  const ids: string[] = [];
  for (const pid of ['2052-02', '2052-03', '2053-02']) {
    ids.push(await item({ budgetInPeriodId: pid, title: 'Span', ...cost, dueDate: `${pid}-20` }));
    await createPeriodWithAnnualCosts(c, pid, pid);
    assert.equal((await lines(pid)).filter((x) => x.startsWith('year_')).length, 1, pid);
    assert.deepEqual(await guardIds(pid), [cost.annualCostId]);
  }
  const pid = '2052-04';
  await item({ budgetInPeriodId: pid, title: 'Same label', ...COST('lab1') });
  await item({ budgetInPeriodId: pid, title: 'Same label', ...COST('lab2') });
  await createPeriodWithAnnualCosts(c, pid, pid);
  assert.equal((await lines(pid)).filter((x) => x.startsWith('year_')).length, 2);
  assert.equal((await guardIds(pid)).length, 2);
});

test('legacy random-id line under a missing period: month created, no annual line added', async () => {
  const pid = '2052-05';
  await item({ budgetInPeriodId: pid, title: 'Legacy cost', ...COST('leg') });
  await setDoc(doc(db, 'users', uid, 'periods', pid, 'planItems', 'legacyrandom1'), { name: 'Legacy cost', amount: 5, group: 'NEED', tags: [] });
  const res = await createPeriodWithAnnualCosts(c, pid, pid);
  assert.deepEqual([res.created, res.added], [true, 0]);
  assert.deepEqual(await lines(pid), ['legacyrandom1']);
  assert.deepEqual(await guardIds(pid), []);
});

test('picker path and year path share the guard; stale guard (line deleted) is taken over', async () => {
  const pid = '2052-06';
  const cost = COST('pick');
  await mkPeriod(pid);
  const m = monthCtx(c, pid);
  const first = await addLinkedExpenseLine(m, { expenseItemId: cost.annualCostId, name: 'Picker', amount: 10, group: 'NEED', tag: 'NEEDS', accountId: '', suggestedAccountId: '' });
  assert.equal(first.created, true);
  const y = await item({ budgetInPeriodId: pid, title: 'Year item', ...cost });
  await assert.rejects(addIn(pid, y), dup);
  // manual delete of the picker line leaves a stale guard that is free
  await deleteDoc(doc(db, 'users', uid, 'periods', pid, 'planItems', `exp_${cost.annualCostId}`));
  assert.equal((await addIn(pid, y)).created, true);
  assert.equal((await get('periods', pid, 'annualCostGuards', cost.annualCostId)).lineId, `year_${y}`);
  // reverse: picker add refused while the year line holds the guard
  await assert.rejects(addLinkedExpenseLine(m, { expenseItemId: cost.annualCostId, name: 'Picker', amount: 10, group: 'NEED', tag: 'NEEDS', accountId: '', suggestedAccountId: '' }), dup);
});

test('relink moves the guard of a DRAFT month or is refused; unlink keeps line and guard', async () => {
  const pid = '2052-07';
  const costA = COST('relA');
  const costB = COST('relB');
  const costC = COST('relC');
  const x = await item({ budgetInPeriodId: pid, title: 'Relink me', ...costA });
  const other = await item({ budgetInPeriodId: pid, title: 'Holds C', ...costC });
  await mkPeriod(pid);
  await addIn(pid, x);
  await addIn(pid, other);
  const rev = async () => Number((await get('yearItems', x)).revision);
  const input = (cost?: { annualCostId: string; sourceExpenseItemId: string }): YearItemInput => linked({ budgetInPeriodId: pid, title: 'Relink me', ...(cost ?? { annualCostId: undefined, sourceExpenseItemId: undefined }) });
  // taken -> refused, nothing changes
  await assert.rejects(applyYearItemEdit(c, x, input(costC), { expectedRevision: await rev(), applyToDrafts: false }), dup);
  assert.equal((await get('periods', pid, 'planItems', `year_${x}`)).annualCostId, costA.annualCostId);
  // free -> guard moves
  await applyYearItemEdit(c, x, input(costB), { expectedRevision: await rev(), applyToDrafts: false });
  assert.equal((await get('periods', pid, 'planItems', `year_${x}`)).annualCostId, costB.annualCostId);
  assert.deepEqual((await guardIds(pid)).sort(), [costB.annualCostId, costC.annualCostId].sort());
  // unlink keeps line and guard
  await applyYearItemEdit(c, x, input(), { expectedRevision: await rev(), applyToDrafts: false });
  assert.equal((await getDoc(doc(db, 'users', uid, 'periods', pid, 'planItems', `year_${x}`))).exists(), true);
  assert.ok((await guardIds(pid)).includes(costB.annualCostId));
});

test('remove frees the guard; a line with spending is not removed', async () => {
  const pid = '2052-08';
  const cost = COST('rm');
  const a = await item({ budgetInPeriodId: pid, title: 'Rm A', ...cost });
  const b = await item({ budgetInPeriodId: pid, title: 'Rm B', ...cost });
  await mkPeriod(pid);
  await addIn(pid, a);
  await setDoc(doc(db, 'users', uid, 'periods', pid, 'transactions', `tx-${T}`), { planItemId: `year_${a}`, amount: 1, type: 'EXPENSE' });
  await assert.rejects(removeYearLine(c, pid, a), /spending/);
  assert.equal((await getDoc(doc(db, 'users', uid, 'periods', pid, 'planItems', `year_${a}`))).exists(), true);
  await deleteDoc(doc(db, 'users', uid, 'periods', pid, 'transactions', `tx-${T}`));
  await removeYearLine(c, pid, a);
  assert.deepEqual(await guardIds(pid), []);
  assert.equal((await addIn(pid, b)).created, true);
  assert.equal((await lines(pid, 'allocations')).length, 0, 'no allocation without a line');
});

// ---- BUDG-46 AC-5: the month's Year Plan items with an estimate land once in a NEW draft ----
const Y = (n: number) => 2060 + n; // one year per test: months never collide with the BUDG-45 tests above
const plain = (over: Partial<YearItemInput>): YearItemInput => ({ title: 'Plain', dueDate: '2060-03-12', estimateMinor: 12345, group: 'WANT', ...over });

test('BUDG-46 AC-5 a new month adds linked and unlinked estimate items once as planned lines; amounts exact; reminders, PAUSED/DONE and other months excluded', async () => {
  const pid = `${Y(1)}-03`;
  const linkedId = await item({ budgetInPeriodId: pid, dueDate: `${pid}-20`, title: 'Linked one', ...COST('a5l'), estimateMinor: 10001 });
  const unl = await createYearItem(c, plain({ title: 'Birthday gift', dueDate: `${pid}-12`, estimateMinor: 12345 }));
  const unl2 = await createYearItem(c, plain({ title: 'Cents', dueDate: `${pid}-02`, estimateMinor: 1 }));
  const reminder = await createYearItem(c, plain({ title: 'Reminder only', dueDate: `${pid}-05`, estimateMinor: undefined }));
  const paused = await createYearItem(c, plain({ title: 'Paused', dueDate: `${pid}-06`, status: 'PAUSED' }));
  const done = await createYearItem(c, plain({ title: 'Done', dueDate: `${pid}-07`, status: 'DONE' }));
  const other = await createYearItem(c, plain({ title: 'Other month', dueDate: `${Y(1)}-04-01` }));
  const prev = await createYearItem(c, plain({ title: 'Previous month', dueDate: `${Y(1)}-02-28` }));
  const res = await createPeriodWithAnnualCosts(c, pid, 'March');
  assert.deepEqual([res.created, res.added, res.overCap], [true, 3, 0]);
  assert.deepEqual(await lines(pid), [linkedId, unl, unl2].map((i) => `year_${i}`).sort());
  const l = await get('periods', pid, 'planItems', `year_${unl}`);
  assert.deepEqual([l.amount, l.name, l.group, l.sourceType, l.sourceId, l.periodId, l.annualCostId], [123.45, 'Birthday gift', 'WANT', 'YEAR_ITEM', unl, pid, undefined]);
  assert.equal((await get('periods', pid, 'planItems', `year_${unl2}`)).amount, 0.01, 'one minor unit is exact');
  assert.equal((await get('periods', pid, 'planItems', `year_${linkedId}`)).amount, 100.01);
  assert.equal((await get('periods', pid, 'planItems', `year_${linkedId}`)).annualCostId, `g-a5l-${T}`);
  for (const id of [unl, unl2, linkedId]) {
    const dec = await get('periods', pid, 'yearDecisions', id);
    assert.deepEqual([dec.decision, dec.by], ['INCLUDED', 'ACTIVATION']);
    assert.deepEqual((await get('yearItems', id)).linkedPeriodIds, [pid]);
  }
  for (const id of [reminder, paused, done, other, prev]) assert.deepEqual((await get('yearItems', id)).linkedPeriodIds, [], 'not linked');
  assert.deepEqual(await lines(pid, 'transactions'), [], 'planned lines only, never an actual');
  assert.deepEqual(await guardIds(pid), [`g-a5l-${T}`], 'only linked items take the BUDG-45 guard');
  assert.equal((await getDoc(doc(db, 'users', uid, 'periods', `${Y(1)}-02`))).exists(), false, 'previous month not created (no catch-up)');
  assert.equal((await getDoc(doc(db, 'users', uid, 'periods', `${Y(1)}-04`))).exists(), false);
});

test('BUDG-46 AC-5 retries: x2 sequential and x3 concurrent give one line and one decision per item; explicit Add afterwards returns created:false', async () => {
  const pid = `${Y(2)}-05`;
  const a = await createYearItem(c, plain({ title: 'Retry A', dueDate: `${pid}-10` }));
  const b = await createYearItem(c, plain({ title: 'Retry B', dueDate: `${pid}-11`, estimateMinor: 500 }));
  const runs = await Promise.all([1, 2, 3].map(() => createPeriodWithAnnualCosts(c, pid, 'May')));
  assert.equal(runs.filter((r) => r.created).length, 1);
  assert.equal(runs.reduce((n, r) => n + r.added, 0), 2);
  const again = await createPeriodWithAnnualCosts(c, pid, 'May');
  assert.deepEqual([again.created, again.added], [false, 0]);
  assert.deepEqual(await lines(pid), [a, b].map((i) => `year_${i}`).sort());
  assert.deepEqual(await lines(pid, 'yearDecisions'), [a, b].sort());
  const add = await addIn(pid, a);
  assert.equal(add.created, false, 'Add after activation is a no-op');
  assert.deepEqual((await get('yearItems', a)).linkedPeriodIds, [pid], 'linkedPeriodIds not duplicated');
  assert.equal((await lines(pid)).length, 2);
});

test('BUDG-46 AC-5 existing DRAFT and DECIDED months are untouched; the items stay offered or skipped by the closed rule', async () => {
  const draft = `${Y(3)}-06`;
  const closed = `${Y(3)}-07`;
  await mkPeriod(draft);
  await mkPeriod(closed);
  await updateDoc(doc(db, 'users', uid, 'periods', closed), { status: 'DECIDED' });
  const d = await createYearItem(c, plain({ title: 'In draft', dueDate: `${draft}-10` }));
  const k = await createYearItem(c, plain({ title: 'In closed', dueDate: `${closed}-10` }));
  const snapshot = async (pid: string) => JSON.stringify([await get('periods', pid), await lines(pid), await lines(pid, 'yearDecisions')]);
  const before = [await snapshot(draft), await snapshot(closed)];
  const r1 = await createPeriodWithAnnualCosts(c, draft, 'June');
  const r2 = await createPeriodWithAnnualCosts(c, closed, 'July');
  assert.deepEqual([r1.created, r1.added, r2.created, r2.status, r2.added], [false, 0, false, 'DECIDED', 0]);
  assert.deepEqual([await snapshot(draft), await snapshot(closed)], before);
  assert.deepEqual((await get('yearItems', d)).linkedPeriodIds, []);
  assert.deepEqual((await get('yearItems', k)).linkedPeriodIds, []);
  assert.equal((await addIn(draft, d)).created, true, 'explicit Add still works in an existing DRAFT');
});

test('BUDG-46 AC-5 a legacy override item lands in its Budget-in month, not its due month; the due month gets nothing', async () => {
  const budgetIn = `${Y(4)}-02`;
  const due = `${Y(4)}-03`;
  const id = await createLegacy(plain({ title: 'Override', dueDate: `${due}-15`, budgetInPeriodId: budgetIn }));
  const res = await createPeriodWithAnnualCosts(c, due, 'Due month');
  assert.deepEqual([res.created, res.added], [true, 0], 'the due month does not get it');
  const res2 = await createPeriodWithAnnualCosts(c, budgetIn, 'Budget-in month');
  assert.deepEqual([res2.created, res2.added], [true, 1]);
  assert.deepEqual(await lines(budgetIn), [`year_${id}`]);
  assert.deepEqual(await lines(due), []);
});

test('BUDG-46 AC-5 the cap of 50 is reported, not silent (overCap)', async () => {
  const pid = `${Y(5)}-08`;
  for (let i = 0; i < 52; i += 1) await createYearItem(c, plain({ title: `Cap ${i}`, dueDate: `${pid}-${String((i % 28) + 1).padStart(2, '0')}`, estimateMinor: 100 + i }));
  const res = await createPeriodWithAnnualCosts(c, pid, 'Aug');
  assert.deepEqual([res.created, res.added, res.overCap], [true, 50, 2]);
  assert.equal((await lines(pid)).length, 50);
});
