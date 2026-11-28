import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, type Locator, type Page, type TestInfo } from '@playwright/test';
import { emulatorPorts } from '../lib/emulatorPorts';

export const FIRESTORE = `http://127.0.0.1:${emulatorPorts().firestore}/v1/projects/demo-budgeta/databases/(default)/documents`;
export const OWNER = { uid: 'seed-owner', email: 'owner@example.test', password: 'seed-owner-pass' };
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
export const EVIDENCE = process.env.BUDG_EVIDENCE_DIR || path.resolve('test-results/evidence');

export function reseed() {
  execFileSync(process.execPath, ['scripts/emulators/seed.mjs'], { stdio: 'inherit' });
}

/** Admin read through the emulator REST API ("Bearer owner" bypasses rules, emulator only). */
export async function listIds(...segments: string[]) {
  const res = await fetch(`${FIRESTORE}/${['users', OWNER.uid, ...segments].join('/')}?pageSize=300`, { headers: { Authorization: 'Bearer owner' } });
  const body = (await res.json()) as { documents?: { name: string; fields: Record<string, any> }[] };
  return (body.documents ?? []).map((d) => ({ id: d.name.split('/').pop()!, fields: d.fields }));
}

/** Installs the host guard, marks onboarding done and signs in as the seeded owner. */
export async function signIn(page: Page, testInfo: TestInfo, who: { email: string; password: string } = OWNER) {
  const hosts = new Set<string>();
  const blocked: string[] = [];
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.protocol === 'data:' || url.protocol === 'blob:') return route.continue();
    hosts.add(url.host);
    if (LOOPBACK.has(url.hostname)) return route.continue();
    blocked.push(url.href);
    return route.abort();
  });
  await page.addInitScript(() => window.localStorage.setItem('budgeter:onboarding-complete', 'true'));
  await page.goto('/');
  await page.waitForFunction(() => typeof (window as any).__budgetaEmulatorSignIn === 'function', null, { timeout: 90_000 });
  await page.evaluate(({ email, password }) => (window as any).__budgetaEmulatorSignIn(email, password), who);
  await page.waitForURL(/\/(dashboard|shopping|budgets|transactions)/, { timeout: 60_000 });
  return {
    assertOnlyLoopback: () => {
      fs.mkdirSync(EVIDENCE, { recursive: true });
      fs.appendFileSync(path.join(EVIDENCE, 'AC-1-network-hosts.jsonl'), JSON.stringify({ test: testInfo.title, project: testInfo.project.name, hosts: [...hosts].sort(), blocked }) + '\n');
      expect(blocked, 'requests to non-loopback hosts').toEqual([]);
    },
  };
}

export async function shot(page: Page, testInfo: TestInfo, name: string) {
  fs.mkdirSync(EVIDENCE, { recursive: true });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(EVIDENCE, `${name}-${testInfo.project.name}.png`), fullPage: true });
}

export async function noPageScroll(page: Page) {
  return page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));
}

/**
 * Q-1 rule: an open sheet or dialog closes on Escape and on Back from wherever focus is, and focus
 * returns to the control that opened it. Escape is pressed the moment the sheet is visible (RN Modal
 * alone ignores Escape until its open animation ends, which a wait or a screenshot hides), then again
 * with focus moved to the page body; Back must close it and keep the route.
 */
/** `open` overrides how the sheet is opened (a sheet reached through another sheet, like the receipt sheet
 * from an Activity row's detail sheet); focus must still come back to `trigger`. */
export async function expectSheetClosesFromAnywhere(page: Page, sheetId: string, trigger: Locator, open?: () => Promise<void>) {
  const openIt = open ?? (() => trigger.click());
  const sheet = page.getByTestId(sheetId);
  const route = () => new URL(page.url()).pathname + new URL(page.url()).search;
  const r0 = route();
  await openIt();
  await expect(sheet).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet, `${sheetId}: Escape at once closes`).toHaveCount(0, { timeout: 3000 });
  await expect(trigger, `${sheetId}: focus back on the control that opened it`).toBeFocused({ timeout: 3000 });
  expect(route(), `${sheetId}: Escape keeps route`).toBe(r0);
  await openIt();
  await expect(sheet).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('Escape');
  await expect(sheet, `${sheetId}: Escape with focus on body closes`).toHaveCount(0, { timeout: 3000 });
  await openIt();
  await expect(sheet).toBeVisible();
  await page.goBack();
  await expect(sheet, `${sheetId}: Back closes`).toHaveCount(0, { timeout: 3000 });
  expect(route(), `${sheetId}: Back keeps route`).toBe(r0);
}

/** BUDG-42: every list action lives in the three-dots "List options" sheet. */
export async function listAction(page: Page, label: string) {
  await page.getByLabel('List options').first().click();
  const sheet = page.getByTestId('list-options');
  await expect(sheet).toBeVisible();
  await sheet.getByText(label, { exact: true }).click();
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** BUDG-46: selects the plan year in Year view (the sheet's picker is bound to it). */
export async function ensureYear(page: Page, year: number) {
  const trigger = page.getByTestId('year-plan-view').getByText(/^20\d\d$/).first();
  if ((await trigger.textContent()) === String(year)) return;
  await trigger.click();
  await page.getByText(String(year), { exact: true }).last().click();
  await expect(page.getByTestId('year-plan-view').getByText(`${year} by month`)).toBeVisible();
}

/** BUDG-46: picks a day in the open Add/Edit year item sheet through the inline calendar (month buttons, then the day). */
export async function pickDate(page: Page, iso: string) {
  if (!(await page.getByTestId('year-item-date-panel').isVisible())) await page.getByTestId('year-item-date-button').click();
  const month = page.getByTestId('year-item-date-month');
  const want = Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7)) - 1;
  for (let i = 0; i < 14; i += 1) {
    const [name, y] = ((await month.textContent()) ?? '').split(' ');
    const have = Number(y) * 12 + MONTH_NAMES.indexOf(name);
    if (have === want) break;
    await page.getByTestId(have < want ? 'year-item-date-next' : 'year-item-date-prev').click();
  }
  await page.getByTestId(`year-item-date-day-${iso}`).click();
}
