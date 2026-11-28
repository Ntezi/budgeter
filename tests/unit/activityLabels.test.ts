import assert from 'node:assert/strict';
import test from 'node:test';
import { activityLabels } from '../../lib/rules/activityLabels';

test('shopping entries show different purchased items but keep the same budget line', () => {
  assert.deepEqual(activityLabels({ name: 'Groceries', shoppingItemName: 'Tea' }), { title: 'Tea', budgetLine: 'Groceries' });
  assert.deepEqual(activityLabels({ name: 'Groceries', note: 'Shopping: Weekly list · Item: Chicken breast' }), { title: 'Chicken breast', budgetLine: 'Groceries' });
});

test('ordinary expenses and transfers keep their own display name without false note matches', () => {
  assert.deepEqual(activityLabels({ name: 'Rent', note: 'Reminder · Item: rent' }), { title: 'Rent', budgetLine: '' });
  assert.deepEqual(activityLabels({ type: 'TRANSFER', name: 'Transfer' }), { title: 'Moved money', budgetLine: '' });
});
