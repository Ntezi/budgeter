// BUDG-45 seed addition (lane-owned, one line in seed.mjs): synthetic annual costs (expenses
// docs) for the title suggestions: a plain one, two with the same name (duplicates), one paused.
export async function seedBudg45({ db, owner, FieldValue }) {
  const ts = FieldValue.serverTimestamp();
  const rows = [
    ['exp-passport', { name: 'Passport renewal', amount: 120, group: 'NEED', active: true }],
    ['exp-carins-a', { name: 'Car insurance', amount: 360, group: 'NEED', active: true }],
    ['exp-carins-b', { name: 'Car insurance', amount: 410, group: 'WANT', active: true }],
    ['exp-licence', { name: 'Driving licence', amount: 80, group: 'NEED', active: false }],
  ];
  const batch = db.batch();
  for (const [id, data] of rows) batch.set(db.collection('users').doc(owner).collection('expenses').doc(id), { ...data, createdAt: ts, updatedAt: ts });
  await batch.commit();
  console.log(`[seed] BUDG-45: ${rows.length} synthetic annual costs (one paused, two with the same name)`);
}
