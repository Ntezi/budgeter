import { expect, test } from '@playwright/test';
import { reseed, signIn } from './helpers';

test('shopping transactions show item names instead of the shared Groceries budget line', async ({ page }, info) => {
  reseed();
  const guard = await signIn(page, info);
  const date = new Date();
  const month = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
  await page.goto(`/transactions?month=${month}&account=acc-household`);
  const activity = page.getByTestId('activity-list');
  await expect(activity.getByText('Rice 5 kg', { exact: true })).toBeVisible();
  await expect(activity.getByText('Rice 1 kg', { exact: true })).toBeVisible();
  guard.assertOnlyLoopback();
});
