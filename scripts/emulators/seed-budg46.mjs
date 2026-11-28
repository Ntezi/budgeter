// BUDG-46 seed addition (lane-owned, one line in seed.mjs). Synthetic only. All rows are in March and April
// of the NEXT calendar year, so no existing spec that creates the current or following month picks them up.
// Year items (money in integer minor units, ADR-1) and one monthly goals doc for the seeded owner.
export async function seedBudg46({ db, owner, FieldValue, curId }) {
  const ts = FieldValue.serverTimestamp();
  const year = Number(curId.slice(0, 4)) + 1;
  const m3 = `${year}-03`;
  const u = db.collection('users').doc(owner);
  const items = [
    ['yr46-gift', { title: 'Wedding gift', kind: 'EXPENSE', dueDate: `${m3}-12`, estimateMinor: 8000, group: 'WANT' }], // derived, unlinked, estimate: lands in a new March
    ['yr46-fees', { title: 'Course fees', kind: 'EXPENSE', dueDate: `${m3}-20`, estimateMinor: 25050, group: 'NEED' }], // derived, exact cents
    ['yr46-reminder', { title: 'Renew library card', kind: 'EVENT', dueDate: `${m3}-25` }], // reminder: no estimate, never a line
    ['yr46-legacy', { title: 'Legacy override item', kind: 'EXPENSE', dueDate: `${year}-04-18`, budgetInPeriodId: m3, estimateMinor: 4000, group: 'NEED' }], // due April, budgeted in March
  ];
  const batch = db.batch();
  for (const [id, data] of items) {
    batch.set(u.collection('yearItems').doc(id), { currencyCode: 'GHS', status: 'ACTIVE', revision: 1, linkedPeriodIds: [], ...data, createdAt: ts, updatedAt: ts });
  }
  batch.set(u.collection('monthOutlines').doc(m3), { year, periodId: m3, notes: 'Pay the course fees\nPlan the wedding trip', revision: 1, updatedAt: ts });
  await batch.commit();
  console.log(`[seed] BUDG-46: ${items.length} year items and 1 month goals doc in ${m3}/${year}-04 (one reminder, one legacy override)`);
}
