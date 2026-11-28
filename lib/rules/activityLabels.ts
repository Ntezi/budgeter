type ActivityEntry = { type?: string; name?: string; shoppingItemName?: string; note?: string };
/** Prefer the purchased item, retaining the budget-line label as context. Does not change any records. */
export function activityLabels(entry: ActivityEntry, fallback = 'Expense') {
  if (entry.type === 'TRANSFER') return { title: 'Moved money', budgetLine: '' };
  const budgetLine = String(entry.name ?? '').trim();
  const note = String(entry.note ?? '');
  const marker = ' · Item: ';
  const match = note.startsWith('Shopping: ') ? note.lastIndexOf(marker) : -1;
  const product = String(entry.shoppingItemName ?? '').trim() || (match >= 0 ? note.slice(match + marker.length).trim() : '');
  return {
    title: product || budgetLine || fallback,
    budgetLine: product && budgetLine.toLowerCase() !== product.toLowerCase() ? budgetLine : '',
  };
}
