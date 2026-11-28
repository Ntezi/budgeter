// BUDG-46 AC-1: pure calendar rules for the Year Plan date picker. Run also with TZ=Pacific/Kiritimati and TZ=America/Los_Angeles.
import test from 'node:test';
import assert from 'node:assert/strict';
import { clampDate, initialMonth, localIsoDate, monthGrid, moveDate, todayLocalIso } from '../../lib/rules/calendar';
import { yearBounds } from '../../lib/rules/yearPlan';

const { min, max } = yearBounds(2028);

test('localIsoDate pads and never shifts; todayLocalIso uses the local calendar day, not UTC', () => {
  assert.equal(localIsoDate(2028, 2, 9), '2028-02-09');
  assert.equal(localIsoDate(7, 1, 1), '0007-01-01');
  // late evening and early morning local times on Dec 31 / Jan 1, built from local parts so every TZ agrees
  assert.equal(todayLocalIso(new Date(2027, 11, 31, 23, 59, 59)), '2027-12-31');
  assert.equal(todayLocalIso(new Date(2028, 0, 1, 0, 0, 1)), '2028-01-01');
  assert.equal(todayLocalIso(new Date(2028, 1, 29, 12)), '2028-02-29');
});

test('monthGrid: Monday first, leap February has 29 days, padding is null, weeks are full rows', () => {
  const weeks = monthGrid(2028, 2);
  const days = weeks.flat().filter(Boolean) as string[];
  assert.equal(days.length, 29);
  assert.equal(days[0], '2028-02-01');
  assert.equal(days[28], '2028-02-29');
  assert.ok(weeks.every((w) => w.length === 7));
  assert.equal(weeks[0].indexOf('2028-02-01'), 1, '2028-02-01 is a Tuesday: one empty cell before it');
  assert.equal(monthGrid(2027, 2).flat().filter(Boolean).length, 28);
  assert.equal(monthGrid(2028, 1)[0].indexOf('2028-01-01'), 5, '2028-01-01 is a Saturday');
});

test('clampDate keeps a day inside the plan year (Dec 31 and Jan 1 are the edges)', () => {
  assert.equal(clampDate('2027-12-31', min, max), '2028-01-01');
  assert.equal(clampDate('2029-01-01', min, max), '2028-12-31');
  assert.equal(clampDate('2028-06-15', min, max), '2028-06-15');
});

test('moveDate: arrows, week keys, months; stops at the bounds', () => {
  assert.equal(moveDate('2028-03-01', 'ArrowLeft', min, max), '2028-02-29');
  assert.equal(moveDate('2028-02-29', 'ArrowRight', min, max), '2028-03-01');
  assert.equal(moveDate('2028-03-10', 'ArrowUp', min, max), '2028-03-03');
  assert.equal(moveDate('2028-03-10', 'ArrowDown', min, max), '2028-03-17');
  assert.equal(moveDate('2028-03-10', 'Home', min, max), '2028-03-06', 'Friday 10 March: Monday is the 6th');
  assert.equal(moveDate('2028-03-10', 'End', min, max), '2028-03-12');
  assert.equal(moveDate('2028-03-31', 'PageDown', min, max), '2028-04-30', 'day number clamps to the shorter month');
  assert.equal(moveDate('2028-03-31', 'PageUp', min, max), '2028-02-29');
  assert.equal(moveDate('2028-01-15', 'PageUp', min, max), '2028-01-01', 'PageUp in January stays in the plan year');
  assert.equal(moveDate('2028-01-01', 'ArrowLeft', min, max), '2028-01-01');
  assert.equal(moveDate('2028-12-31', 'ArrowRight', min, max), '2028-12-31');
  assert.equal(moveDate('2028-12-20', 'PageDown', min, max), '2028-12-31', 'PageDown in December stays');
  assert.equal(moveDate('2028-12-31', 'ArrowDown', min, max), '2028-12-31');
});

test('all 12 months of the plan year are reachable by PageDown from January and back by PageUp', () => {
  const seen: string[] = [];
  let d = '2028-01-31';
  for (let i = 0; i < 14; i += 1) {
    seen.push(d.slice(0, 7));
    d = moveDate(d, 'PageDown', min, max);
  }
  assert.deepEqual([...new Set(seen)], ['2028-01', '2028-02', '2028-03', '2028-04', '2028-05', '2028-06', '2028-07', '2028-08', '2028-09', '2028-10', '2028-11', '2028-12']);
  for (let i = 0; i < 14; i += 1) d = moveDate(d, 'PageUp', min, max);
  assert.equal(d.slice(0, 7), '2028-01');
});

test('initialMonth: selected day first, else this month in the current year, else January of the plan year', () => {
  assert.equal(initialMonth(2027, '2026-11-28'), '2027-01', 'planning next year opens in that year, not today');
  assert.equal(initialMonth(2026, '2026-11-28'), '2026-11');
  assert.equal(initialMonth(2027, '2026-11-28', '2027-08-09'), '2027-08');
  assert.equal(initialMonth(2027, '2027-12-31'), '2027-12');
  assert.equal(initialMonth(2028, '2027-12-31'), '2028-01', 'Dec 31 today, planning the coming year');
});
