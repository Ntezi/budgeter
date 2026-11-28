import assert from 'node:assert/strict';
import test from 'node:test';
import { catalogDefaultUnit, suggestCatalogUnit } from '../../lib/rules/catalogUnits';

test('catalog uses known shopping units without converting old pack sizes', () => {
  assert.equal(catalogDefaultUnit('kg'), 'kg');
  assert.equal(catalogDefaultUnit('gallon'), '');
  assert.equal(catalogDefaultUnit(undefined), '');
});

test('suggest only an exact unit that agrees across non-return receipts', () => {
  assert.equal(suggestCatalogUnit([{ unit: 'kg' }, { unit: 'kg' }, { unit: 'pc', isReturn: true }]), 'kg');
  assert.equal(suggestCatalogUnit([{ unit: 'kg' }]), '');
  assert.equal(suggestCatalogUnit([{ unit: 'g' }, { unit: 'kg' }]), '');
  assert.equal(suggestCatalogUnit([{ unit: 'unknown' }, { unit: 'unknown' }]), '');
});
