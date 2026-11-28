// BUDG-45 e2e: Annual costs label, title suggestions in the Year Plan form, link by id, and activation
// of the Budget-in month exactly once, in the complete web app against the local emulators
// (npm run web:emulators). Seed: scripts/emulators/seed-budg45.mjs (synthetic annual costs).
import { expect, test, type Page } from '@playwright/test';
import { addMonthsToId, monthIdFromDate, monthTitle } from '../lib/rules/months';
import { ensureYear, expectSheetClosesFromAnywhere, listIds, pickDate, reseed, shot, signIn } from './helpers';

const CUR = monthIdFromDate(new Date());
const BUDGET_IN = addMonthsToId(CUR, 1); // absent in the seed: starting it activates it
const DUE = addMonthsToId(CUR, 2);

test.describe.configure({ mode: 'serial' });
test.beforeEach(() => reseed());

const str = (row: { fields: Record<string, any> } | undefined, key: string) => row?.fields?.[key]?.stringValue;
const num = (row: { fields: Record<string, any> } | undefined, key: string) => {
  const v = row?.fields?.[key];
  return v ? Number(v.integerValue ?? v.doubleValue) : undefined;
};
const itemByTitle = async (title: string) => (await listIds('yearItems')).find((r) => str(r, 'title') === title);
const lineIds = async (pid: string) => (await listIds('periods', pid, 'planItems')).map((r) => r.id).sort();

async function openForm(page: Page) {
  // a just-saved sheet closes with a history step: let it finish so goto is not aborted
  if (page.url().startsWith('http')) await expect(page.getByTestId('year-item-sheet')).toHaveCount(0);
  await page.goto('/budgets');
  await page.getByText('Year', { exact: true }).first().click();
  await expect(page.getByTestId('year-plan-view')).toBeVisible();
  await ensureYear(page, Number(BUDGET_IN.slice(0, 4))); // BUDG-46: the date picker is bound to the plan year
  await page.getByText('Add dated item', { exact: true }).first().click();
  await expect(page.getByTestId('year-item-sheet')).toBeVisible();
}
const titleInput = (page: Page) => page.getByTestId('year-item-title');

test('AC-1 the costs tab reads Annual costs; Repeats and the Plan Add cost picker keep their words', async ({ page }, info) => {
  const guard = await signIn(page, info);
  await page.goto('/expenses');
  await expect(page.getByRole('button', { name: 'Annual costs', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Categories', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Repeats', exact: true })).toBeVisible();
  await expect(page.getByText('Costs that come once a year', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add annual cost' }).first()).toBeVisible();
  await shot(page, info, 'BUDG-45-annual-costs-tab');
  await page.getByRole('button', { name: 'Repeats', exact: true }).click();
  await expect(page).toHaveURL(/\/recurring/);
  await expect(page.getByText('Income and costs that come back every month.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add repeat' }).first()).toBeVisible();
  guard.assertOnlyLoopback();
});

test('AC-2 suggestions: type, arrows and Enter pick, link by id, duplicates, paused, no match, Unlink, Escape', async ({ page }, info) => {
  const textNodeErrors: string[] = []; // F1: no stray text node inside a View
  page.on('console', (m) => /Unexpected text node/.test(m.text()) && textNodeErrors.push(m.text()));
  const guard = await signIn(page, info);
  await openForm(page);
  const title = titleInput(page);

  // Combobox semantics and keyboard pick.
  await title.click();
  await title.pressSequentially('pass');
  const list = page.getByTestId('year-item-suggestions');
  await expect(list).toBeVisible();
  await expect(title).toHaveAttribute('role', 'combobox');
  await expect(title).toHaveAttribute('aria-expanded', 'true');
  await expect(list).toHaveAttribute('role', 'listbox');
  await expect(page.getByTestId('year-item-suggestion-exp-passport')).toBeVisible();
  await expect(page.getByTestId('year-item-suggestion-exp-licence')).toHaveCount(0);
  await page.keyboard.press('ArrowDown');
  const active = await title.getAttribute('aria-activedescendant');
  expect(active).toBe('year-item-suggestion-opt-exp-passport');
  await expect(page.getByTestId('year-item-suggestion-exp-passport')).toHaveAttribute('aria-selected', 'true');
  await shot(page, info, 'BUDG-45-suggestions-open');
  await page.keyboard.press('Enter');
  await expect(list).toHaveCount(0);
  await expect(title).toHaveValue('Passport renewal');
  await expect(title).toBeFocused();
  await expect(page.getByTestId('year-item-linked')).toContainText('Linked to annual cost: Passport renewal');
  await expect(page.getByLabel('Expected cost (optional)')).toHaveValue('120.00');
  // Linked: the Category dropdown is hidden; typing keeps the link.
  await expect(page.getByText('Category', { exact: true })).toHaveCount(0);
  await title.pressSequentially(', child');
  await expect(page.getByTestId('year-item-linked')).toContainText('Passport renewal');
  await shot(page, info, 'BUDG-45-linked');
  // Unlink removes the link only.
  await page.getByTestId('year-item-unlink').click();
  await expect(page.getByTestId('year-item-linked')).toHaveCount(0);
  await expect(title).toHaveValue('Passport renewal, child');
  await expect(page.getByLabel('Expected cost (optional)')).toHaveValue('120.00');

  // Duplicates: both rows, told apart by amount; paused shows after, tagged.
  await title.fill('');
  await title.pressSequentially('car ins');
  await expect(page.getByTestId('year-item-suggestion-exp-carins-a')).toContainText('360');
  await expect(page.getByTestId('year-item-suggestion-exp-carins-b')).toContainText('410');
  await title.fill('');
  await title.pressSequentially('driving');
  await expect(page.getByTestId('year-item-suggestion-exp-licence')).toContainText('Paused');
  // No match: nothing shows, freeform typing undisturbed.
  await title.fill('');
  await title.pressSequentially('zzzz');
  await expect(page.getByTestId('year-item-suggestions')).toHaveCount(0);
  // One character: nothing.
  await title.fill('');
  await title.pressSequentially('p');
  await expect(page.getByTestId('year-item-suggestions')).toHaveCount(0);

  // Tab closes the list without picking; pointer pick works. (Escape follows the Q-1 sheet rule and closes the sheet.)
  await title.fill('');
  await title.pressSequentially('pas');
  await expect(page.getByTestId('year-item-suggestions')).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('year-item-suggestions')).toHaveCount(0);
  await expect(page.getByTestId('year-item-linked')).toHaveCount(0);
  await title.click();
  await title.pressSequentially('s');
  await expect(page.getByTestId('year-item-suggestions')).toBeVisible();
  await page.getByTestId('year-item-suggestion-exp-passport').click();
  await expect(page.getByTestId('year-item-linked')).toBeVisible();
  expect(textNodeErrors).toEqual([]);
  guard.assertOnlyLoopback();
});

test('AC-2 the sheet still closes from anywhere (Escape, Back, focus returns to the opener)', async ({ page }, info) => {
  const guard = await signIn(page, info);
  await page.goto('/budgets');
  await page.getByText('Year', { exact: true }).first().click();
  await expect(page.getByTestId('year-plan-view')).toBeVisible();
  await expectSheetClosesFromAnywhere(page, 'year-item-sheet', page.getByRole('button', { name: 'Add dated item' }).first());
  guard.assertOnlyLoopback();
});

test('AC-4 pick a fixture annual cost, Budget in differs from due, activation adds one line once; other months, freeform and Repeats unaffected', async ({ page }, info) => {
  page.on('dialog', (d) => d.accept());
  const guard = await signIn(page, info);
  const curBefore = await lineIds(CUR);

  // Freeform item budgeted in the same month: must never be activated.
  await openForm(page);
  await page.getByLabel('Title').fill('Birthday cake');
  await pickDate(page, `${BUDGET_IN}-10`); // BUDG-46: the budget month follows the due date (no Budget-in dropdown)
  await page.getByLabel('Expected cost (optional)').fill('25');
  await page.getByText('Save', { exact: true }).click();
  await expect.poll(() => itemByTitle('Birthday cake')).toBeTruthy();

  // Linked item through the suggestions.
  await openForm(page);
  await titleInput(page).click();
  await titleInput(page).pressSequentially('pass');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('year-item-linked')).toBeVisible();
  await pickDate(page, `${BUDGET_IN}-15`);
  await expect(page.getByTestId('year-item-budget-note')).toContainText(`Budget in ${monthTitle(BUDGET_IN)}. Added when that month starts.`);
  await shot(page, info, 'BUDG-45-budget-in-form');
  await page.getByText('Save', { exact: true }).click();
  await expect.poll(() => itemByTitle('Passport renewal')).toBeTruthy();
  const item = (await itemByTitle('Passport renewal'))!;
  expect(str(item, 'annualCostId')).toBe('exp-passport');
  expect(str(item, 'sourceExpenseItemId')).toBe('exp-passport');
  expect(str(item, 'budgetInPeriodId')).toBeUndefined(); // BUDG-46: derived from the due date, no stored override
  expect(str(item, 'dueDate')).toBe(`${BUDGET_IN}-15`);
  expect(num(item, 'estimateMinor')).toBe(12000);


  // Pending: warning chip plus Linked badge; nothing written yet.
  await page.getByTestId('year-months-toggle').click();
  await page.getByTestId(`year-month-${BUDGET_IN}`).click();
  const row = page.getByTestId(`year-item-${item.id}`).first();
  await expect(row).toContainText(`Budget in ${monthTitle(BUDGET_IN)}`);
  await expect(row).toContainText('Linked');
  await shot(page, info, 'BUDG-45-pending-row');
  expect((await listIds('periods')).map((p) => p.id)).not.toContain(BUDGET_IN);
  expect(await lineIds(CUR)).toEqual(curBefore);

  // Activate the month from Repeats (Start <month>): one year line; Repeats lines come too.
  await page.goto('/recurring');
  await page.getByRole('button', { name: `Start ${monthTitle(BUDGET_IN)}` }).click();
  await expect(page).toHaveURL(new RegExp(`/budgets/${BUDGET_IN}`));
  await expect.poll(async () => (await lineIds(BUDGET_IN)).filter((id) => id.startsWith('year_')).length).toBe(2); // BUDG-46 AC-5: the freeform estimate item lands too
  // Repeats still seeds its lines right after the month is created.
  await expect.poll(async () => (await lineIds(BUDGET_IN)).some((id) => id.startsWith('recbudget_plan_'))).toBe(true);
  const ids = await lineIds(BUDGET_IN);
  expect(ids).toContain(`year_${item.id}`);
  const freeform = await itemByTitle('Birthday cake');
  expect(ids.filter((id) => id.startsWith('year_')).sort()).toEqual([`year_${freeform!.id}`, `year_${item.id}`].sort()); // BUDG-46: unlinked estimate items are included once
  const line = (await listIds('periods', BUDGET_IN, 'planItems')).find((r) => r.id === `year_${item.id}`)!;
  expect(num(line, 'amount')).toBe(120);
  expect(str(line, 'sourceId')).toBe(item.id);
  expect(str(line, 'annualCostId')).toBe('exp-passport');
  await shot(page, info, 'BUDG-45-activated-month');

  // Retry: Start again and reload; still exactly one year line and one decision.
  await page.goto('/recurring');
  await page.getByRole('button', { name: `Start ${monthTitle(BUDGET_IN)}` }).click();
  await expect(page).toHaveURL(new RegExp(`/budgets/${BUDGET_IN}`));
  await page.reload();
  await expect(page).toHaveURL(new RegExp(`/budgets/${BUDGET_IN}`));
  expect((await lineIds(BUDGET_IN)).filter((id) => id.startsWith('year_')).sort()).toEqual([`year_${freeform!.id}`, `year_${item.id}`].sort());
  expect((await listIds('periods', BUDGET_IN, 'yearDecisions')).map((d) => d.id).sort()).toEqual([freeform!.id, item.id].sort());

  // Other months untouched: current month lines identical, due month never created.
  expect(await lineIds(CUR)).toEqual(curBefore);
  expect((await listIds('periods')).map((p) => p.id)).not.toContain(DUE);

  // Year Plan now says it is in the budget.
  await page.goto('/budgets');
  await page.getByText('Year', { exact: true }).first().click();
  await ensureYear(page, Number(BUDGET_IN.slice(0, 4)));
  await page.getByTestId('year-months-toggle').click();
  await page.getByTestId(`year-month-${BUDGET_IN}`).click();
  await expect(page.getByTestId(`year-item-${item.id}`).first()).toContainText(`In ${monthTitle(BUDGET_IN)} budget`);
  guard.assertOnlyLoopback();
});

test('F3 Escape closes only the open suggestion list; the next Escape closes the sheet', async ({ page }, info) => {
  const guard = await signIn(page, info);
  await openForm(page);
  const title = titleInput(page);
  await title.click();
  await title.pressSequentially('pas');
  await expect(page.getByTestId('year-item-suggestions')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('year-item-suggestions')).toHaveCount(0);
  await expect(page.getByTestId('year-item-sheet')).toBeVisible();
  // Focus after the first Escape is not asserted: at w390 it can leave the field (recorded in build/README.md).
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('year-item-sheet')).toHaveCount(0, { timeout: 3000 });
  guard.assertOnlyLoopback();
});

test.describe('touch pick', () => {
  test.use({ hasTouch: true });
  test('a tap on a suggestion links it (no keyboard, no timer)', async ({ page }, info) => {
    const guard = await signIn(page, info);
    await openForm(page);
    await titleInput(page).tap();
    await titleInput(page).pressSequentially('pass');
    await page.getByTestId('year-item-suggestion-exp-passport').tap();
    await expect(page.getByTestId('year-item-linked')).toContainText('Passport renewal');
    await expect(page.getByLabel('Expected cost (optional)')).toHaveValue('120.00');
    guard.assertOnlyLoopback();
  });
});

test('Addendum v2: two items on one annual cost and one Budget-in month give one line after Start', async ({ page }, info) => {
  const guard = await signIn(page, info);
  for (const name of ['Passport A', 'Passport B']) {
    await openForm(page);
    await titleInput(page).click();
    await titleInput(page).pressSequentially('pass');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await titleInput(page).fill(name);
    await pickDate(page, `${BUDGET_IN}-15`);
    await page.getByText('Save', { exact: true }).click();
    await expect.poll(() => itemByTitle(name)).toBeTruthy();
    await expect(page.getByTestId('year-item-sheet')).toHaveCount(0);
  }
  await page.goto('/recurring');
  await page.getByRole('button', { name: `Start ${monthTitle(BUDGET_IN)}` }).click();
  await expect(page).toHaveURL(new RegExp(`/budgets/${BUDGET_IN}`));
  await expect.poll(async () => (await lineIds(BUDGET_IN)).filter((id) => id.startsWith('year_')).length).toBe(1);
  await page.goto('/recurring');
  await page.getByRole('button', { name: `Start ${monthTitle(BUDGET_IN)}` }).click();
  await expect(page).toHaveURL(new RegExp(`/budgets/${BUDGET_IN}`));
  expect((await lineIds(BUDGET_IN)).filter((id) => id.startsWith('year_')).length).toBe(1);
  expect((await listIds('periods', BUDGET_IN, 'annualCostGuards')).map((g) => g.id)).toEqual(['exp-passport']);
  expect((await listIds('periods', BUDGET_IN, 'allocations')).filter((a) => a.id.startsWith('item_plan_year_')).length).toBeLessThanOrEqual(1);
  guard.assertOnlyLoopback();
});
