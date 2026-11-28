// BUDG-2 emulator tests (AC-2…AC-6; SEC-13 rules, SEC-14, SEC-20; C-10).
// Run after `npm run emulators:up` (seeded). Client SDK signed in as the seeded owner, so
// firestore.rules apply. Writes to months 2032-xx, new yearItems and the seeded DRAFT month.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import { collection, connectFirestoreEmulator, doc, getDoc, getDocs, getFirestore, setDoc, terminate, updateDoc, type Firestore } from 'firebase/firestore';
import { connectAuthEmulator, getAuth, signInWithEmailAndPassword } from 'firebase/auth';
import { resolveFirebaseTarget } from '../../lib/firebaseEmulator';
import { emulatorPorts } from '../../lib/emulatorPorts';
import { createPeriodDocIfAbsent } from '../../lib/repo/periodCreateCore';
import {
  applyYearItemEdit,
  createPeriodWithAnnualCosts,
  createYearItem,
  listMonthOutlines,
  saveMonthOutline,
  includeYearItem,
  previewYearItemEdit,
  removeYearLine,
  saveYearOutline,
  skipYearItem,
  type YearCtx,
} from '../../lib/repo/yearPlanCore';
import { budgetInOf, budgetMonthMode, offersForDraft, yearTotals, type YearItemInput } from '../../lib/rules/yearPlan';
import { addMonthsToId, monthIdFromDate } from '../../lib/rules/months';

const target = resolveFirebaseTarget({ useEmulators: '1', projectId: 'demo-budgeta', host: '127.0.0.1', authPort: String(emulatorPorts().auth), firestorePort: String(emulatorPorts().firestore) });
if (!target.useEmulators) throw new Error('emulator target required');
const EVIDENCE = process.env.BUDG_EVIDENCE_DIR || path.resolve('test-results/evidence');
const apps: { app: FirebaseApp; db: Firestore }[] = [];

async function client(email: string, password: string) {
  const app = initializeApp({ projectId: 'demo-budgeta', apiKey: 'demo-api-key' }, `emu-yp-${email}-${Date.now()}`);
  const db = getFirestore(app);
  connectFirestoreEmulator(db, target.host, target.firestorePort);
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${target.host}:${target.authPort}`, { disableWarnings: true });
  const cred = await signInWithEmailAndPassword(auth, email, password);
  apps.push({ app, db });
  return { db, uid: cred.user.uid };
}

let db: Firestore;
let uid = '';
const OWNER = 'seed-owner';
const CUR = monthIdFromDate(new Date()); // seeded DRAFT month, pre-change shape
const LOCKED = addMonthsToId(CUR, -1); // seeded DECIDED month
const P1 = '2032-05';
const P2 = '2032-06';
let c: YearCtx;
let preChange: Record<string, unknown> = {};

function plain(v: unknown): unknown {
  return JSON.parse(JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && typeof x.toMillis === 'function' ? `ts:${x.toMillis()}` : x)));
}
/** Every doc of the workspace that existed before BUDG-2 kinds: periods and their subcollections, sources, accounts. */
async function snapshot() {
  const out: Record<string, unknown> = {};
  for (const p of (await getDocs(collection(db, 'users', uid, 'periods'))).docs) {
    out[`periods/${p.id}`] = plain(p.data());
    for (const sub of ['planItems', 'allocations', 'transactions', 'incomeItems', 'yearDecisions']) {
      (await getDocs(collection(db, 'users', uid, 'periods', p.id, sub))).forEach((r) => (out[`periods/${p.id}/${sub}/${r.id}`] = plain(r.data())));
    }
  }
  for (const col of ['expenses', 'recurring', 'accounts', 'yearItems']) {
    (await getDocs(collection(db, 'users', uid, col))).forEach((r) => (out[`${col}/${r.id}`] = plain(r.data())));
  }
  return out;
}
const diffKeys = (a: Record<string, unknown>, b: Record<string, unknown>) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).sort();
const counts = (s: Record<string, unknown>) => ({
  periods: Object.keys(s).filter((k) => /^periods\/[^/]+$/.test(k)).length,
  transactions: Object.keys(s).filter((k) => k.includes('/transactions/')).length,
});
function evidence(name: string, data: unknown) {
  fs.mkdirSync(EVIDENCE, { recursive: true });
  fs.writeFileSync(path.join(EVIDENCE, name), JSON.stringify(data, null, 2));
}
const get = async (...p: string[]) => (await getDoc(doc(db, 'users', uid, ...p))).data() as any;
const lineIds = async (pid: string) => (await getDocs(collection(db, 'users', uid, 'periods', pid, 'planItems'))).docs.map((d) => d.id);

const renewal: YearItemInput = { title: 'Passport renewal', dueDate: '2032-06-14', budgetInPeriodId: P1, estimateMinor: 15050, group: 'NEED', fundingAccountId: 'acc-household' };
/**
 * BUDG-46: createYearItem refuses an override, so a legacy item (Budget-in month differs from the due month) is made the
 * way an old release stored it: created derived, then the legacy fields written directly (revision stays 1).
 */
async function createLegacy(input: YearItemInput) {
  if (budgetMonthMode(input) !== 'OVERRIDE') return createYearItem(c, input);
  const id = await createYearItem(c, { ...input, budgetInPeriodId: undefined, dueDate: `${input.budgetInPeriodId}-15` });
  await updateDoc(doc(db, 'users', uid, 'yearItems', id), { dueDate: input.dueDate, budgetInPeriodId: input.budgetInPeriodId });
  return id;
}
let itemId = '';
let start: Record<string, unknown> = {};

before(async () => {
  ({ db, uid } = await client('owner@example.test', 'seed-owner-pass'));
  assert.equal(uid, OWNER);
  preChange = await snapshot();
  c = { firestore: db, userId: uid, appCurrency: 'GHS' };
  for (const p of [P1, P2]) await createPeriodDocIfAbsent(db, uid, p, p, p);
  start = await snapshot();
});
after(async () => {
  for (const { app, db: d } of apps) {
    await terminate(d);
    await deleteApp(app);
  }
});

test('AC-2 dated item: date-only and estimate items; due date and Budget-in month stored and read back separately', async () => {
  itemId = await createLegacy(renewal); // BUDG-46: a legacy override (due June, budgeted in May) is kept and read back
  const item = await get('yearItems', itemId);
  assert.equal(item.dueDate, '2032-06-14');
  assert.equal(item.budgetInPeriodId, '2032-05');
  assert.equal(item.estimateMinor, 15050);
  assert.ok(Number.isInteger(item.estimateMinor));
  assert.equal(item.fundingAccountId, 'acc-household');
  assert.equal(item.revision, 1);
  const dateOnlyId = await createYearItem(c, { title: 'Residence card appointment', dueDate: '2032-05-20' });
  const d = await get('yearItems', dateOnlyId);
  assert.equal(d.estimateMinor, undefined);
  assert.equal(d.budgetInPeriodId, undefined, 'BUDG-46: a derived item stores no budgetInPeriodId (was the due month)');
  assert.equal(budgetInOf({ ...d }), '2032-05', 'budgetInOf still gives the due month');
  assert.equal(d.kind, 'EVENT');
  await assert.rejects(createYearItem(c, { title: '', dueDate: '2032-02-30' }), /Title is required/);
  await saveYearOutline(c, 2032, 'Renew documents early.');
  assert.equal((await get('yearOutline', '2032')).notes, 'Renew documents early.');
});

test('AC-4/SEC-20 include x2 sequential, x2 concurrent and reopen → one line, one decision', async () => {
  const input = { itemId, accountId: 'acc-household', suggestedAccountId: 'acc-household', group: 'NEED', tag: 'NEEDS' };
  const first = await includeYearItem(c, P1, input);
  const again = await includeYearItem(c, P1, input);
  assert.deepEqual([first.created, again.created], [true, false]);
  const line = await get('periods', P1, 'planItems', `year_${itemId}`);
  assert.equal(line.amount, 150.5);
  assert.equal(line.sourceType, 'YEAR_ITEM');
  assert.equal(line.sourceId, itemId);
  assert.equal(line.sourceRevision, 1);
  assert.equal(line.plannedAccountId, 'acc-household');
  assert.equal((await get('periods', P1, 'allocations', `item_plan_year_${itemId}`)).amount, 150.5);
  // concurrent: a second item in P1
  const other = await createLegacy({ ...renewal, title: 'Car tax', estimateMinor: 9000, fundingAccountId: undefined });
  const both = await Promise.all([1, 2].map(() => includeYearItem(c, P1, { ...input, itemId: other, accountId: '', suggestedAccountId: '' })));
  assert.equal(both.filter((r) => r.created).length, 1);
  // reopen: a fresh client reads the month and sees no offers left
  const re = await client('owner@example.test', 'seed-owner-pass');
  const lines = (await getDocs(collection(re.db, 'users', uid, 'periods', P1, 'planItems'))).docs.map((x) => ({ id: x.id }));
  const decisions = (await getDocs(collection(re.db, 'users', uid, 'periods', P1, 'yearDecisions'))).docs.map((x) => ({ id: x.id, ...(x.data() as any) }));
  const items = (await getDocs(collection(re.db, 'users', uid, 'yearItems'))).docs.map((x) => ({ id: x.id, ...(x.data() as any) }));
  assert.deepEqual(offersForDraft(P1, { status: 'DRAFT' }, items, lines, decisions).map((i) => i.id).filter((id) => id === itemId || id === other), []);
  assert.equal(lines.filter((l) => l.id === `year_${itemId}` || l.id === `year_${other}`).length, 2);
  assert.equal(decisions.filter((x) => x.id === itemId).length, 1);
  assert.deepEqual((await get('yearItems', itemId)).linkedPeriodIds, [P1]);
  evidence('AC-4-idempotent-include.json', { sequential: [first.created, again.created], concurrent: both.map((r) => r.created), linesForItem: 1, decisionsForItem: 1 });
});

test('AC-3 skip and not-offered: skip is stored once; another month or a missing month is refused', async () => {
  const gift = await createYearItem(c, { title: 'Gift', dueDate: '2032-05-28', estimateMinor: 5000, group: 'WANT' });
  assert.deepEqual(await skipYearItem(c, P1, gift), { skipped: true });
  assert.deepEqual(await skipYearItem(c, P1, gift), { skipped: true });
  assert.equal((await get('periods', P1, 'yearDecisions', gift)).decision, 'SKIPPED');
  await assert.rejects(includeYearItem(c, P2, { itemId: gift, accountId: '', suggestedAccountId: '', tag: 'WANTS' }), /not planned for this month/);
  await assert.rejects(includeYearItem(c, '2032-09', { itemId: gift, accountId: '', suggestedAccountId: '', tag: 'WANTS' }), /no budget yet/);
  assert.equal((await getDoc(doc(db, 'users', uid, 'periods', '2032-09'))).exists(), false, 'never creates a month');
});

test('AC-6 edit after inclusion: preview first; apply updates the DRAFT line only; locked month unchanged', async () => {
  const edited = { ...renewal, estimateMinor: 18000 };
  const s0 = await snapshot();
  const preview = await previewYearItemEdit(c, itemId, edited);
  assert.deepEqual(diffKeys(s0, await snapshot()), [], 'preview writes nothing');
  assert.deepEqual(preview.map((r) => [r.pid, r.action, r.from, r.to]), [[P1, 'update', 150.5, 180]]);
  // the item is also linked to the seeded locked month (simulated old inclusion) – it must not change
  await updateDoc(doc(db, 'users', uid, 'yearItems', itemId), { linkedPeriodIds: [P1, LOCKED] });
  const lockedBefore = await snapshot();
  const r = await applyYearItemEdit(c, itemId, edited, { expectedRevision: 1, applyToDrafts: true });
  assert.deepEqual(r.updated, [P1]);
  assert.equal((await get('periods', P1, 'planItems', `year_${itemId}`)).amount, 180);
  assert.equal((await get('periods', P1, 'planItems', `year_${itemId}`)).sourceRevision, 2);
  assert.equal((await get('periods', P1, 'allocations', `item_plan_year_${itemId}`)).amount, 180);
  const changed = diffKeys(lockedBefore, await snapshot());
  assert.deepEqual(changed.filter((k) => k.includes(`periods/${LOCKED}`)), [], 'DECIDED month docs identical');
  await assert.rejects(applyYearItemEdit(c, itemId, edited, { expectedRevision: 1, applyToDrafts: true }), /changed meanwhile/);
  // locked seeded year line: editing the seeded item never touches it
  const schoolBefore = await get('periods', LOCKED, 'planItems', 'year_yr-school');
  const pv = await previewYearItemEdit(c, 'yr-school', { title: 'School fees', dueDate: `${LOCKED}-05`, budgetInPeriodId: LOCKED, estimateMinor: 25000, group: 'NEED' });
  assert.deepEqual(pv.map((x) => x.action), ['locked-unchanged']);
  await applyYearItemEdit(c, 'yr-school', { title: 'School fees', dueDate: `${LOCKED}-05`, budgetInPeriodId: LOCKED, estimateMinor: 25000, group: 'NEED' }, { expectedRevision: 1, applyToDrafts: true });
  assert.deepEqual(await get('periods', LOCKED, 'planItems', 'year_yr-school'), schoolBefore);
  await assert.rejects(includeYearItem(c, LOCKED, { itemId: 'yr-school', accountId: '', suggestedAccountId: '', tag: 'NEEDS' }), /DECIDED/);
  // moved Budget-in month: line stays, offered for removal, removed only on request
  const moved = { ...edited, budgetInPeriodId: P2 }; // BUDG-46: P2 is the due month, so this is "Use due month" (clears the override)
  assert.deepEqual((await previewYearItemEdit(c, itemId, moved)).map((x) => [x.pid, x.action]), [[P1, 'move-offer']]);
  await applyYearItemEdit(c, itemId, moved, { expectedRevision: 2, applyToDrafts: true });
  assert.ok((await lineIds(P1)).includes(`year_${itemId}`), 'old draft line stays until removed');
  await removeYearLine(c, P1, itemId);
  assert.ok(!(await lineIds(P1)).includes(`year_${itemId}`));
  assert.equal(await get('periods', P1, 'allocations', `item_plan_year_${itemId}`), undefined);
  evidence('AC-6-edit-preview-and-lock.json', { preview, applied: r, lockedMonthChangedDocs: changed.filter((k) => k.includes(`periods/${LOCKED}`)) });
});

test('AC-6 totals: annual amount and linked monthly line never counted twice', async () => {
  const items = (await getDocs(collection(db, 'users', uid, 'yearItems'))).docs.map((x) => ({ id: x.id, ...(x.data() as any) }));
  const lines: any[] = [];
  for (const it of items) for (const pid of it.linkedPeriodIds ?? []) {
    const l = await get('periods', pid, 'planItems', `year_${it.id}`);
    if (l) lines.push({ id: `year_${it.id}`, ...l, periodId: pid });
  }
  const t = yearTotals(items, lines);
  const naive = items.reduce((s, i) => s + (i.estimateMinor ?? 0), 0) + lines.reduce((s, l) => s + Math.round(l.amount * 100), 0);
  const once = t.rows.reduce((s, r) => s + r.minor, 0);
  assert.equal(t.totalMinor, once);
  assert.ok(t.totalMinor < naive);
  for (const row of t.rows) if (row.basis === 'LINES') assert.equal(row.minor, lines.filter((l) => l.sourceId === row.itemId).reduce((s, l) => s + Math.round(l.amount * 100), 0));
  evidence('AC-6-totals.json', { totalMinor: t.totalMinor, inBudgetsMinor: t.inBudgetsMinor, estimatesMinor: t.estimatesMinor, naiveDoubleCountMinor: naive });
});

test('AC-5 nothing auto-created: period and transaction counts unchanged by every year-plan operation', async () => {
  const end = await snapshot();
  assert.deepEqual(counts(end), counts(start));
  evidence('AC-5-counts.json', { before: counts(start), after: counts(end) });
});

test('C-10 pre-change documents: never rewritten, moved or deleted; old shapes still work', async () => {
  // Include a seeded item into the seeded DRAFT month (period doc in the pre-change shape).
  const r = await includeYearItem(c, CUR, { itemId: 'yr-gift', accountId: '', suggestedAccountId: '', tag: 'WANTS' });
  assert.equal(r.created, true);
  const now = await snapshot();
  const report: Record<string, string> = {};
  for (const k of Object.keys(preChange)) {
    if (k.startsWith('yearItems/') || k.includes('/yearDecisions/') || k.includes('year_')) continue; // BUDG-2 kinds
    assert.ok(k in now, `${k} still exists`);
    assert.deepEqual(now[k], preChange[k], `${k} unchanged`);
    report[k] = 'unchanged';
  }
  // a minimal legacy-like item (only title + dueDate + estimate) is still offered and includable
  await setDoc(doc(db, 'users', uid, 'yearItems', 'yr-minimal'), { title: 'Minimal', dueDate: `${P2}-02`, estimateMinor: 1000 });
  const minimal = { id: 'yr-minimal', ...(await get('yearItems', 'yr-minimal')) };
  assert.deepEqual(offersForDraft(P2, { status: 'DRAFT' }, [minimal], [], []).map((i) => i.id), ['yr-minimal']);
  assert.equal((await includeYearItem(c, P2, { itemId: 'yr-minimal', accountId: '', suggestedAccountId: '', tag: 'NEEDS' })).created, true);
  evidence('C-10-pre-change-shape.json', { checkedDocs: Object.keys(report).length, allUnchanged: true });
});

test('SEC-13/SEC-14 rules: non-member (chef on this stack) denied yearItems and yearOutline; member allowed (wildcard)', async () => {
  const chef = await client('chef@example.test', 'seed-chef-pass');
  await assert.rejects(getDocs(collection(chef.db, 'users', OWNER, 'yearItems')), /permission/i);
  await assert.rejects(getDoc(doc(chef.db, 'users', OWNER, 'yearOutline', '2032')), /permission/i);
  await assert.rejects(setDoc(doc(chef.db, 'users', OWNER, 'yearItems', 'x'), { title: 'x', dueDate: '2032-01-01' }), /permission/i);
  await assert.rejects(setDoc(doc(chef.db, 'users', OWNER, 'yearOutline', '2032'), { notes: 'x' }), /permission/i);
  const member = await client('member@example.test', 'seed-member-pass');
  assert.ok((await getDocs(collection(member.db, 'users', OWNER, 'yearItems'))).size > 0);
});

// ---- BUDG-46 AC-2: derived vs override on create and edit ----
const base46 = (over: Partial<YearItemInput> = {}): YearItemInput => ({ title: 'Plan item', dueDate: '2034-05-10', estimateMinor: 2500, group: 'NEED', ...over });

test('BUDG-46 AC-2 create: no override stored; an override or a date outside the plan year is INVALID and writes nothing', async () => {
  const id = await createYearItem(c, base46(), { planYear: 2034 });
  const doc1 = await get('yearItems', id);
  assert.equal(doc1.budgetInPeriodId, undefined);
  assert.equal(budgetInOf(doc1), '2034-05');
  const before = (await getDocs(collection(db, 'users', uid, 'yearItems'))).size;
  await assert.rejects(createYearItem(c, base46({ budgetInPeriodId: '2034-04' })), (e: any) => e.code === 'INVALID');
  await assert.rejects(createYearItem(c, base46({ dueDate: '2035-01-01' }), { planYear: 2034 }), (e: any) => e.code === 'INVALID' && /2034/.test(e.message));
  await assert.rejects(createYearItem(c, base46({ dueDate: '2033-12-31' }), { planYear: 2034 }), (e: any) => e.code === 'INVALID');
  assert.equal((await createYearItem(c, base46({ dueDate: '2034-12-31' }), { planYear: 2034 })).length > 0, true, 'Dec 31 is inside');
  assert.equal((await createYearItem(c, base46({ dueDate: '2034-01-01' }), { planYear: 2034 })).length > 0, true, 'Jan 1 is inside');
  assert.equal((await getDocs(collection(db, 'users', uid, 'yearItems'))).size, before + 2);
});

test('BUDG-46 AC-2 edit: a derived date edit moves the month; an override is kept; Use due month clears it; a new or out-of-window override is INVALID', async () => {
  const rev = async (id: string) => Number((await get('yearItems', id)).revision);
  const edit = async (id: string, input: YearItemInput) => applyYearItemEdit(c, id, input, { expectedRevision: await rev(id), applyToDrafts: false });
  // derived: the date edit moves the budget month (the field stays absent)
  const d = await createYearItem(c, base46({ title: 'Derived' }));
  await edit(d, base46({ title: 'Derived', dueDate: '2034-08-02' }));
  assert.equal((await get('yearItems', d)).budgetInPeriodId, undefined);
  assert.equal(budgetInOf({ ...(await get('yearItems', d)) }), '2034-08');
  // a pre-BUDG-46 doc stores budgetInPeriodId equal to the due month: still derived, cleared on the next save
  const eq = await createYearItem(c, base46({ title: 'Equal' }));
  await updateDoc(doc(db, 'users', uid, 'yearItems', eq), { budgetInPeriodId: '2034-05' });
  await edit(eq, base46({ title: 'Equal', dueDate: '2034-09-09' }));
  assert.deepEqual([(await get('yearItems', eq)).budgetInPeriodId, (await get('yearItems', eq)).dueDate], [undefined, '2034-09-09']);
  // override: kept on a date edit while it fits
  const o = await createLegacy(base46({ title: 'Override', dueDate: '2034-06-14', budgetInPeriodId: '2034-05' }));
  await edit(o, base46({ title: 'Override', dueDate: '2034-06-20', budgetInPeriodId: '2034-05' }));
  assert.equal((await get('yearItems', o)).budgetInPeriodId, '2034-05');
  assert.equal((await get('yearItems', o)).dueDate, '2034-06-20');
  // a different override: INVALID, doc unchanged
  const snapBefore = JSON.stringify(plain(await get('yearItems', o)));
  await assert.rejects(edit(o, base46({ title: 'Override', dueDate: '2034-06-20', budgetInPeriodId: '2034-04' })), (e: any) => e.code === 'INVALID');
  await assert.rejects(previewYearItemEdit(c, o, base46({ title: 'Override', dueDate: '2034-06-20', budgetInPeriodId: '2034-04' })), (e: any) => e.code === 'INVALID');
  // kept override out of the window after a date edit: INVALID (never a silent fallback)
  await assert.rejects(edit(o, base46({ title: 'Override', dueDate: '2035-03-01', budgetInPeriodId: '2034-05' })), (e: any) => e.code === 'INVALID' && /too far/.test(e.message));
  assert.equal(JSON.stringify(plain(await get('yearItems', o))), snapBefore, 'unchanged after the refusals');
  // legacy override already outside the window: a title or cost edit saves, a date edit that stays out of reach is INVALID
  const far = await createLegacy(base46({ title: 'Far', dueDate: '2034-09-10', budgetInPeriodId: '2034-01' }));
  await edit(far, base46({ title: 'Far renamed', dueDate: '2034-09-10', estimateMinor: 9900, budgetInPeriodId: '2034-01' }));
  const farDoc = await get('yearItems', far);
  assert.deepEqual([farDoc.title, farDoc.estimateMinor, farDoc.budgetInPeriodId], ['Far renamed', 9900, '2034-01']);
  await assert.rejects(edit(far, base46({ title: 'Far renamed', dueDate: '2034-09-12', budgetInPeriodId: '2034-01' })), (e: any) => e.code === 'INVALID' && /too far/.test(e.message));
  // a new override on a derived item: INVALID
  await assert.rejects(edit(d, base46({ title: 'Derived', dueDate: '2034-08-02', budgetInPeriodId: '2034-07' })), (e: any) => e.code === 'INVALID');
  // Use due month clears the override (field deleted), month follows the due date
  await edit(o, base46({ title: 'Override', dueDate: '2034-06-20' }));
  const cleared = await get('yearItems', o);
  assert.equal(cleared.budgetInPeriodId, undefined);
  assert.equal(budgetInOf(cleared), '2034-06');
});

test('BUDG-46 AC-2 closed month: an unlinked item dated in a DECIDED month saves, gets no line, and is never moved to another month', async () => {
  const closed = '2034-10';
  await createPeriodDocIfAbsent(db, uid, closed, closed, closed);
  await updateDoc(doc(db, 'users', uid, 'periods', closed), { status: 'DECIDED' });
  const id = await createYearItem(c, base46({ title: 'In a closed month', dueDate: '2034-10-15' }));
  assert.equal(budgetInOf({ ...(await get('yearItems', id)) }), closed);
  const res = await createPeriodWithAnnualCosts(c, closed, 'Closed');
  assert.deepEqual([res.created, res.status, res.added], [false, 'DECIDED', 0]);
  assert.deepEqual(await lineIds(closed), []);
  assert.deepEqual((await get('yearItems', id)).linkedPeriodIds, []);
  for (const other of ['2034-09', '2034-11']) assert.equal((await getDoc(doc(db, 'users', uid, 'periods', other))).exists(), false, `${other} not touched`);
});

// ---- BUDG-46 AC-4: outlines per year and month, annual and monthly distinct, no lost update, no leak ----
const T46 = Date.now().toString(36);
const revOf = async (...p: string[]) => Number((await get(...p))?.revision ?? 0);

test('BUDG-46 AC-4 month outlines: 2032-03 and 2033-03 are separate, the annual outline is a different doc, multiline text is kept exactly', async () => {
  const text = 'Pay off the card\n\nSecond line with spaces  and "quotes"';
  const r1 = await saveMonthOutline(c, '2032-03', text, await revOf('monthOutlines', '2032-03'));
  const r2 = await saveMonthOutline(c, '2033-03', 'Next year goal', await revOf('monthOutlines', '2033-03'));
  const annual = await saveYearOutline(c, 2032, `Annual only ${T46}`, await revOf('yearOutline', '2032'));
  assert.ok(r1.revision >= 1 && r2.revision >= 1 && annual.revision >= 1);
  assert.equal((await get('monthOutlines', '2032-03')).notes, text);
  assert.equal((await get('monthOutlines', '2033-03')).notes, 'Next year goal');
  assert.equal((await get('monthOutlines', '2032-03')).year, 2032);
  assert.equal((await get('yearOutline', '2032')).notes, `Annual only ${T46}`);
  assert.notEqual((await get('monthOutlines', '2032-03')).notes, (await get('yearOutline', '2032')).notes);
  const y32 = await listMonthOutlines(c, 2032);
  assert.equal(y32['2032-03'].notes, text);
  assert.equal(y32['2033-03'], undefined, 'another year is not returned');
  assert.equal((await listMonthOutlines(c, 2033))['2033-03'].notes, 'Next year goal');
  assert.equal((await getDoc(doc(db, 'users', uid, 'periods', '2032-03'))).exists(), false, 'saving goals never creates a month');
  await assert.rejects(saveMonthOutline(c, '2032-13', 'x', 0), (e: any) => e.code === 'INVALID');
  await assert.rejects(saveMonthOutline(c, '2032-04', 'x'.repeat(2001), 0), (e: any) => e.code === 'INVALID');
  assert.equal((await saveMonthOutline(c, '2032-04', 'x'.repeat(2000), await revOf('monthOutlines', '2032-04'))).revision >= 1, true, '2000 characters allowed');
});

test('BUDG-46 AC-4 concurrent save: the loser gets STALE and the winner text is intact; same for the annual outline', async () => {
  const pid = '2032-07';
  const rev = await revOf('monthOutlines', pid);
  const out = await Promise.allSettled([saveMonthOutline(c, pid, 'from tab A', rev), saveMonthOutline(c, pid, 'from tab B', rev)]);
  assert.equal(out.filter((r) => r.status === 'fulfilled').length, 1);
  const lost = out.find((r) => r.status === 'rejected') as PromiseRejectedResult;
  assert.equal((lost.reason as any).code, 'STALE');
  assert.match(String((lost.reason as any).message), /changed somewhere else.*your text is still here/);
  const winner = out.findIndex((r) => r.status === 'fulfilled') === 0 ? 'from tab A' : 'from tab B';
  assert.equal((await get('monthOutlines', pid)).notes, winner);
  assert.equal((await get('monthOutlines', pid)).revision, rev + 1);
  // a sequential stale save leaves the stored text alone
  await assert.rejects(saveMonthOutline(c, pid, 'late', rev), (e: any) => e.code === 'STALE');
  assert.equal((await get('monthOutlines', pid)).notes, winner);
  // annual: expectedRevision protects it too; a blind save (no expectedRevision) still works
  const yr = await revOf('yearOutline', '2034');
  await saveYearOutline(c, 2034, 'annual v1', yr);
  await assert.rejects(saveYearOutline(c, 2034, 'annual stale', yr), (e: any) => e.code === 'STALE');
  assert.equal((await get('yearOutline', '2034')).notes, 'annual v1');
  assert.equal((await saveYearOutline(c, 2034, 'annual blind')).revision, yr + 2);
});

test('BUDG-46 AC-4 no leak across workspaces: goals of another workspace are not returned and cannot be overwritten', async () => {
  const a: YearCtx = { ...c, workspaceId: `wsa${T46}`, periodDocIdFor: (p) => `ws_wsa${T46}__${p}` };
  const b: YearCtx = { ...c, workspaceId: `wsb${T46}`, periodDocIdFor: (p) => `ws_wsb${T46}__${p}` };
  await saveMonthOutline(a, '2036-02', 'workspace A goals', 0);
  await saveMonthOutline(b, '2036-02', 'workspace B goals', 0);
  assert.equal((await listMonthOutlines(a, 2036))['2036-02'].notes, 'workspace A goals');
  assert.equal((await listMonthOutlines(b, 2036))['2036-02'].notes, 'workspace B goals');
  const legacyOnly = await listMonthOutlines(c, 2036);
  assert.equal(legacyOnly['2036-02'], undefined, 'the unscoped view does not see workspace goals');
  assert.equal((await get('monthOutlines', `ws_wsa${T46}__2036-02`)).workspaceId, `wsa${T46}`);
  await assert.rejects(saveMonthOutline(a, '2036-02', 'again at revision 0', 0), (e: any) => e.code === 'STALE');
});
