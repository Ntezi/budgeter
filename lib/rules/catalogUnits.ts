import { SHOPPING_UNITS, type ShoppingUnit } from './catalogMatch';

export const CATALOG_UNIT_LABELS: Record<ShoppingUnit, string> = {
  pc: 'Pieces (pc)', g: 'Grams (g)', kg: 'Kilograms (kg)', ml: 'Millilitres (ml)', l: 'Litres (l)', pack: 'Packs',
};

export function catalogDefaultUnit(value: unknown): ShoppingUnit | '' {
  return (SHOPPING_UNITS as readonly unknown[]).includes(value) ? value as ShoppingUnit : '';
}

/** Suggest only from consistent, non-return receipts; a package size is not a buying unit. */
export function suggestCatalogUnit(receipts: readonly { unit?: string; isReturn?: boolean }[]): ShoppingUnit | '' {
  const units = receipts.filter(r => !r.isReturn && r.unit).map(r => catalogDefaultUnit(r.unit));
  return units.length >= 2 && units[0] && units.every(unit => unit === units[0]) ? units[0] : '';
}
