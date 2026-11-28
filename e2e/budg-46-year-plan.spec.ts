// BUDG-46 e2e (emulators, synthetic seed): inline calendar bound to the plan year, derived budget month,
// "Expected cost (optional)" help, an annual outline and an expenses-only month grid, new draft inclusion, and the
// AC-6 release smoke (device date in 2026, plan year 2027, also under America/Los_Angeles).
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { ensureYear, expectSheetClosesFromAnywhere, listIds, noPageScroll, pickDate, reseed, shot, signIn } from './helpers';

const Y = new Date().getFullYear() + 1; // plan year: the seed's "next calendar year" (2027 while the device date is in 2026)
const str = (row: { fields: Record<string, any> } | undefined, key: string) => row?.fields?.[key]?.stringValue;
const num = (row: { fields: Record<string, any> } | undefined, key: string) => {
  const v = row?.fields?.[key];
  return v ? Number(v.integerValue ?? v.doubleValue) : undefined;
};
const itemByTitle = async (title: string) => (await listIds('yearItems')).find((r) => str(r, 'title') === title);

test.describe.configure({ mode: 'serial' });
test.beforeEach(() => reseed());

async function openYear(page: Page) {
  await page.goto('/budgets');
  await page.getByText('Year', { exact: true }).first().click();
  await expect(page.getByTestId('year-plan-view')).toBeVisible();
  await ensureYear(page, Y);
}
async function openNew(page: Page) {
  await page.getByText('Add dated item', { exact: true }).first().click();
  await expect(page.getByTestId('year-item-sheet')).toBeVisible();
}

/** AC-6 steps 1 and 2: blank form shows January of the plan year; Jan 1 -> "Budget in January"; save; reopen reads 1 Jan. */
async function smoke(page: Page, info: TestInfo, title: string) {
  const guard = await signIn(page, info);
  await openYear(page);
  await openNew(page);
  await expect(page.getByTestId('year-item-date-month')).toHaveText(`January ${Y}`);
  await expect(page.getByTestId('year-item-date-prev')).toBeDisabled();
  await page.getByLabel('Title').fill(title);
  await page.getByLabel('Expected cost (optional)').fill('12.50');
  await pickDate(page, `${Y}-01-01`);
  await expect(page.getByTestId('year-item-budget-note')).toContainText(`Budget in January ${Y}`);
  await expect(page.getByTestId('year-item-date-button')).toContainText(`1 Jan ${Y}`);
  await page.getByText('Save', { exact: true }).click();
  await expect.poll(() => itemByTitle(title)).toBeTruthy();
  expect(str(await itemByTitle(title), 'dueDate')).toBe(`${Y}-01-01`);
  await page.getByRole('button', { name: `Edit ${title}`, exact: true }).first().click();
  await expect(page.getByTestId('year-item-date-button')).toContainText(`1 Jan ${Y}`);
  await expect(page.getByTestId('year-item-date-button')).toHaveAttribute('aria-label', `Due date, Friday 1 January ${Y}`);
  guard.assertOnlyLoopback();
}

test('AC-6 smoke: blank form opens in January of the plan year, Jan 1 saves and reads back', async ({ page }, info) => {
  await smoke(page, info, 'Smoke January first');
});

test.describe('AC-6 smoke under America/Los_Angeles', () => {
  test.use({ timezoneId: 'America/Los_Angeles' });
  test('same smoke at 390 px, no day shift', async ({ page }, info) => {
    test.skip(info.project.name !== 'w390', 'the Los Angeles run is one 390 px project');
    await smoke(page, info, 'Smoke Los Angeles');
  });
});

test('AC-1/2/3 calendar: plan year only, edge days, keyboard, Escape order, labels, help line, derived month', async ({ page }, info) => {
  const guard = await signIn(page, info);
  await openYear(page);
  await openNew(page);
  await expect(page.getByTestId('year-item-cost-help')).toHaveText('A rough amount adds a planned expense to that month; leave it blank for a reminder only.');
  await expect(page.getByText('Expected cost (optional)', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Expected cost (optional)')).toHaveAttribute('placeholder', 'Reminder only');
  await expect(page.getByText('Nothing is added to a month until you add it from that month')).toHaveCount(0);
  // no 2026 day anywhere: Previous is disabled in January, and December 31 is the last reachable day
  await expect(page.getByTestId('year-item-date-prev')).toBeDisabled();
  await expect(page.getByRole('gridcell', { name: new RegExp(`${Y - 1}$`) })).toHaveCount(0);
  // reminder: no Budget in line until a cost exists
  await page.getByLabel('Title').fill('Edge Dec');
  await pickDate(page, `${Y}-12-31`);
  await expect(page.getByTestId('year-item-budget-note')).toHaveCount(0);
  await page.getByLabel('Expected cost (optional)').fill('9');
  await expect(page.getByTestId('year-item-budget-note')).toContainText(`Budget in December ${Y}`);
  await page.getByTestId('year-item-date-button').click();
  await expect(page.getByTestId('year-item-date-next')).toBeDisabled();
  await shot(page, info, 'AC-1-calendar-december');
  const scroll = await noPageScroll(page);
  expect(scroll.scrollWidth).toBeLessThanOrEqual(scroll.innerWidth);
  await page.getByText('Save', { exact: true }).click();
  await expect.poll(() => itemByTitle('Edge Dec')).toBeTruthy();
  const dec = await itemByTitle('Edge Dec');
  expect([str(dec, 'dueDate'), str(dec, 'budgetInPeriodId'), num(dec, 'estimateMinor')]).toEqual([`${Y}-12-31`, undefined, 900]);

  // keyboard: arrows, End, PageDown, Enter; Escape collapses the grid first, then the sheet
  await openNew(page);
  await page.getByTestId(`year-item-date-day-${Y}-01-01`).focus();
  await page.keyboard.press('End'); // Friday 1 Jan -> Sunday 3 Jan
  await expect(page.getByTestId(`year-item-date-day-${Y}-01-03`)).toBeFocused();
  await page.keyboard.press('ArrowDown'); // 10 Jan
  await page.keyboard.press('PageDown'); // 10 Feb
  await expect(page.getByTestId('year-item-date-month')).toHaveText(`February ${Y}`);
  await expect(page.getByTestId(`year-item-date-day-${Y}-02-10`)).toBeFocused();
  await expect(page.getByRole('gridcell', { name: `Wednesday 10 February ${Y}` })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('year-item-date-panel')).toHaveCount(0);
  await expect(page.getByTestId('year-item-sheet')).toBeVisible();
  await expect(page.getByTestId('year-item-date-button')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('year-item-sheet')).toHaveCount(0, { timeout: 3000 });
  await openNew(page);
  await page.getByTestId(`year-item-date-day-${Y}-01-01`).focus();
  await page.keyboard.press('PageUp'); // January stays January
  await expect(page.getByTestId('year-item-date-month')).toHaveText(`January ${Y}`);
  await page.getByTestId(`year-item-date-day-${Y}-01-01`).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('year-item-date-button')).toContainText(`1 Jan ${Y}`);
  await expect(page.getByTestId('year-item-date-panel')).toHaveCount(0);
  guard.assertOnlyLoopback();
});

test('AC-2 legacy override is shown with Use due month; a title edit keeps it, Use due month clears it', async ({ page }, info) => {
  const guard = await signIn(page, info);
  await openYear(page);
  await page.getByTestId('year-months-toggle').click();
  await page.getByTestId(`year-month-${Y}-03`).click();
  await page.getByRole('button', { name: 'Edit Legacy override item', exact: true }).first().click();
  await expect(page.getByTestId('year-item-budget-note')).toContainText(`Budget in March ${Y}. You chose this earlier; it is due in April ${Y}.`);
  await page.getByLabel('Title').fill('Legacy override item 2');
  await page.getByText('Save', { exact: true }).click();
  await expect.poll(async () => str(await itemByTitle('Legacy override item 2'), 'budgetInPeriodId')).toBe(`${Y}-03`);
  await page.getByLabel('Edit Legacy override item 2').first().click();
  await page.getByTestId('year-item-use-due-month').click();
  await expect(page.getByTestId('year-item-budget-note')).toContainText(`Budget in April ${Y}. Added when that month starts.`);
  await page.getByText('Save', { exact: true }).click();
  await expect.poll(async () => (await itemByTitle('Legacy override item 2'))?.fields?.budgetInPeriodId).toBeUndefined();
  guard.assertOnlyLoopback();
});

test('Yearly outline saves by year; monthly goals are absent', async ({ page }, info) => {
  const guard = await signIn(page, info);
  await openYear(page);
  const field = page.getByLabel(`Outline ${Y}`, { exact: true });
  await expect(field).toBeEditable();
  const months = page.getByTestId("year-months-toggle");
  await expect(months).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator(`[data-testid^="year-month-${Y}-"]`)).toHaveCount(0);
  await months.click();
  await expect(page.locator(`[data-testid^="year-month-${Y}-"]`)).toHaveCount(12);
  for (const month of ['01', '02']) {
    const tile = page.getByTestId(`year-month-${Y}-${month}`);
    await tile.click();
    await expect(tile).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('year-calendar-month-detail')).toBeVisible();
    await expect(page.getByTestId('year-calendar-month-detail').locator('textarea')).toHaveCount(0);
  }
  await page.getByTestId(`year-month-${Y}-03`).click();
  const march = page.getByTestId('year-calendar-month-detail');
  await expect(march).toContainText('Wedding gift');
  await expect(march).toContainText('Course fees');
  await expect(march).toContainText('Legacy override item');
  await expect(march).not.toContainText('Renew library card');
  const size = await noPageScroll(page);
  expect(size.scrollWidth).toBeLessThanOrEqual(size.innerWidth);
  await shot(page, info, 'expense-calendar-sample');
  await page.getByTestId(`year-month-${Y}-04`).click();
  await expect(march).not.toContainText('Legacy override item');
  await months.click();
  await expect(march).toHaveCount(0);
  await expect(page.locator('[data-testid^="month-goals-"]')).toHaveCount(0);
  const goal = 'Pay down the card\nStart the annual savings plan';
  await field.fill(goal);
  await page.getByRole('button', { name: 'Save outline' }).click();
  await expect(page.getByTestId(`notes-status-annual:${Y}`)).toHaveText('Saved');
  await ensureYear(page, Y - 1);
  await expect(page.getByLabel(`Outline ${Y - 1}`, { exact: true })).not.toHaveValue(goal);
  await ensureYear(page, Y);
  await expect(field).toHaveValue(goal);
  await page.reload();
  await page.getByText('Year', { exact: true }).first().click();
  await ensureYear(page, Y);
  await expect(field).toHaveValue(goal);
  await page.goto(`/budgets/${Y}-02`);
  await expect(page.getByTestId('month-plan').or(page.getByTestId('plan-not-started'))).toBeVisible();
  await expect(page.getByTestId('month-goals-card')).toHaveCount(0);
  guard.assertOnlyLoopback();
});

test('AC-5 a new draft month includes estimated year items once as planned lines and leaves reminders out', async ({ page }, info) => {
  const guard = await signIn(page, info);
  const pid = `${Y}-03`;
  expect((await listIds('periods')).map((p) => p.id)).not.toContain(pid);
  await page.goto(`/budgets/${pid}`);
  await page.getByText(`Create March ${Y} draft`).dblclick();
  await expect.poll(async () => (await listIds('periods', pid, 'planItems')).length).toBe(4);
  await page.waitForTimeout(1500);
  const lines = await listIds('periods', pid, 'planItems');
  expect(lines.map((l) => l.id).sort()).toEqual(['year_yr-holiday', 'year_yr46-fees', 'year_yr46-gift', 'year_yr46-legacy']);
  const amount = Object.fromEntries(lines.map((l) => [l.id, num(l, 'amount')]));
  expect(amount).toEqual({ 'year_yr-holiday': 1200, 'year_yr46-gift': 80, 'year_yr46-fees': 250.5, 'year_yr46-legacy': 40 });
  expect(lines.some((l) => /library/i.test(str(l, 'name') ?? ''))).toBe(false);
  expect(await listIds('periods', pid, 'transactions')).toHaveLength(0);
  await expect(page.getByText('Wedding gift').first()).toBeVisible();
  await expect(page.getByTestId('month-goals-card')).toHaveCount(0); // monthly goals are no longer shown
  await shot(page, info, 'AC-5-new-draft-with-year-items');
  guard.assertOnlyLoopback();
});

test('AC-1 Escape collapses the grid only; focus on the field button, Tab moves on and stays; a second Escape closes the sheet', async ({ page }, info) => {
  const guard = await signIn(page, info);
  await openYear(page);
  await openNew(page);
  await expect(page.getByTestId('year-item-date-panel')).toBeVisible();
  await page.getByTestId(`year-item-date-day-${Y}-01-01`).focus();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('year-item-date-panel')).toHaveCount(0);
  await expect(page.getByTestId('year-item-sheet')).toBeVisible();
  await expect(page.getByTestId('year-item-date-button')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('year-item-date-button')).not.toBeFocused();
  const moved = await page.evaluate(() => (document.activeElement as HTMLElement | null)?.outerHTML.slice(0, 120));
  await page.waitForTimeout(1500);
  expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.outerHTML.slice(0, 120)), 'focus stays where Tab put it').toBe(moved);
  await expect(page.getByTestId('year-item-sheet')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('year-item-sheet')).toHaveCount(0, { timeout: 3000 });
  guard.assertOnlyLoopback();
});

test('AC-1 the year item sheet still closes from anywhere', async ({ page }, info) => {
  const guard = await signIn(page, info);
  await openYear(page);
  await expectSheetClosesFromAnywhere(page, 'year-item-sheet', page.getByRole('button', { name: 'Add dated item' }).first());
  guard.assertOnlyLoopback();
});
