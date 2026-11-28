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
import { offersForDraft, type YearItem, type YearItemInput } from '../../lib/rules/yearPlan';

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
  dueDate: '2041-05-14',
  budgetInPeriodId: '2041-03',
  estimateMinor: 15050,
  group: 'NEED',
  fundingAccountId: 'acc-household',
  annualCostId: 'exp-passport',
  sourceExpenseItemId: 'exp-passport',
  ...over,
});
/** Same item doc, id chosen by the test (so months can be unique per test). */
async function item(over: Partial<YearItemInput> = {}) {
  const id = await createYearItem(c, linked(over));
  return id;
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
  const id = await item({ budgetInPeriodId: '2041-03' });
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

test('paused, done, cancelled, no-estimate, unlinked and other-month items are skipped; old-shape items unchanged', async () => {
  const pid = '2041-09';
  const ok = await item({ budgetInPeriodId: pid, title: 'Only me', annualCostId: 'exp-only', sourceExpenseItemId: 'exp-only' });
  for (const status of ['PAUSED', 'DONE', 'CANCELLED'] as const) {
    await item({ budgetInPeriodId: pid, title: `S ${status}`, status, annualCostId: `exp-${status}`, sourceExpenseItemId: `exp-${status}` });
  }
  await item({ budgetInPeriodId: pid, title: 'No estimate', estimateMinor: undefined, annualCostId: 'exp-noest' });
  const oldShape = await item({ budgetInPeriodId: pid, title: 'Old shape', annualCostId: undefined, sourceExpenseItemId: 'exp-water' });
  await item({ budgetInPeriodId: '2041-10', title: 'Other month', annualCostId: 'exp-other' });
  const res = await createPeriodWithAnnualCosts(c, pid, 'September 2041');
  assert.deepEqual([res.created, res.added], [true, 1]);
  assert.deepEqual(await lines(pid), [`year_${ok}`]);
  assert.equal((await get('yearItems', oldShape)).annualCostId, undefined);
  assert.deepEqual((await get('yearItems', oldShape)).linkedPeriodIds, []);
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
  const own = await createYearItem(cw, linked({ budgetInPeriodId: pid, title: 'WS item', annualCostId: 'exp-ws', sourceExpenseItemId: 'exp-ws' }));
  const legacy = await createYearItem(c, linked({ budgetInPeriodId: pid, title: 'Legacy item', annualCostId: 'exp-legacy', sourceExpenseItemId: 'exp-legacy' }));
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
