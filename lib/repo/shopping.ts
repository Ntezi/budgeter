import {
  addDoc,
  arrayUnion,
  collection,
  deleteDoc,
  doc,
  getDocs,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import { db } from '../firebase';
import type { Group } from './periods';
import { catalogDefaultUnit } from '@/lib/rules/catalogUnits';
import type { ShoppingUnit } from '@/lib/rules/catalogMatch';
import { docMatchesActiveScope, withWorkspaceWrite } from './scope';
import { toSharedItemFields, toSharedPatch } from './sharedListsCore';

import { pendingFields, type PendingFields, type PendingInput } from '@/lib/rules/catalogPending';
import type { CloseShoppingOptions, ShoppingImportBatch, ShoppingItemMatchResult } from '@/lib/shopping/import/shoppingImportTypes';

/** BUDG-4 design: a household write to a shared list goes to the private item and its chef twin in one writeBatch. */
export type SharedMirror = { shareId: string; actorUid: string };
const sharedItemRef = (m: SharedMirror, itemId: string) => doc(db, 'sharedLists', m.shareId, 'items', itemId);

export type ShoppingList = {
  id?: string;
  name: string;
  status?: 'open' | 'closed' | 'completed';
  plannedTotal?: number;
  actualTotal?: number;
  variance?: number;
  closedAt?: unknown;
  closedBy?: string;
  archived?: boolean;
  /** BUDG-4: set while the list is shared with a chef (sharedLists/{shareId}). */
  shareId?: string;
  sharedWithLabel?: string;
  workspaceId?: string;
  periodId?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
};

export type ShoppingListItem = {
  id?: string;
  name: string;
  quantity?: number;
  /** BUDG-4: pc, g, kg, ml, l, pack. */
  unit?: string;
  price?: number;
  category?: string;
  /** BUDG-4: the catalog item this list item reuses (absent = list-only). */
  catalogItemId?: string;
  /** BUDG-4: added by the chef on the shared list, no private twin yet. */
  fromChef?: boolean;
  ownerUid?: string;
  tags?: string[];
  tag?: string;
  bought?: boolean;
  status?: 'planned' | 'purchased' | 'not_purchased';
  actualPrice?: number;
  actualQuantity?: number;
  isUnplanned?: boolean;
  source?: 'manual' | 'whatsapp_import' | 'purchase_import';
  importBatchId?: string;
  cost?: number;
  completed?: boolean;
  note?: string;
  assignedPeriodId?: string;
  assignedPlanItemId?: string;
  assignedPlanItemName?: string;
  assignedGroup?: Group;
  assignedTxId?: string;
  workspaceId?: string;
  periodId?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
};

/** BUDG-43: PendingFields are additive (pending, addedFrom, addedBy, addedAt, source*); absent = approved as before. */
export type ShoppingCatalogItem = PendingFields & {
  id?: string;
  name: string;
  /** BUDG-4: new items get random ids; legacy ids derive from the name. */
  normalizedName?: string;
  aliases?: string[];
  variant?: { packSize?: number; unit?: string } | null;
  defaultUnit?: ShoppingUnit | null;
  category?: string;
  tags?: string[];
  lastPrice?: number;
  assignedPlanItemId?: string;
  assignedPlanItemName?: string;
  assignedGroup?: Group;
  workspaceId?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
};

export type ShoppingCategory = {
  id?: string;
  name: string;
  workspaceId?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
};

export function shoppingListsCol(uid: string) {
  return collection(db, 'users', uid, 'shoppingLists');
}

export function shoppingItemsCol(uid: string, listId: string) {
  return collection(db, 'users', uid, 'shoppingLists', listId, 'items');
}

export function shoppingCatalogCol(uid: string) {
  return collection(db, 'users', uid, 'shoppingCatalog');
}

export function shoppingCategoriesCol(uid: string) {
  return collection(db, 'users', uid, 'shoppingCategories');
}

export function shoppingImportBatchesCol(uid: string, listId: string) {
  return collection(db, 'users', uid, 'shoppingLists', listId, 'importBatches');
}

function compactFields<T extends Record<string, unknown>>(input: T): Partial<T> {
  const out: Record<string, unknown> = {};
  Object.entries(input).forEach(([key, value]) => {
    if (value !== undefined) out[key] = value;
  });
  return out as Partial<T>;
}

function removeUndefinedDeep<T>(input: T): T {
  if (Array.isArray(input)) {
    return input.map((value) => removeUndefinedDeep(value)).filter((value) => value !== undefined) as T;
  }
  if (input && typeof input === 'object') {
    const out: Record<string, unknown> = {};
    Object.entries(input as Record<string, unknown>).forEach(([key, value]) => {
      if (value === undefined) return;
      out[key] = removeUndefinedDeep(value);
    });
    return out as T;
  }
  return input;
}

function normalizeCategory(input?: string) {
  const value = String(input || '').trim();
  return value || '';
}

function normalizeTags(input?: string[]) {
  return Array.isArray(input) ? input.map((tag) => String(tag).trim().toLowerCase()).filter(Boolean) : [];
}

function normalizeItemTag(input?: string) {
  if (input === undefined) return undefined;
  const value = String(input || '').trim();
  if (!value) return '';
  if (value.length < 1 || value.length > 20) {
    throw new Error('Item tag must be 1 to 20 characters.');
  }
  return value;
}

function normalizeItemName(input?: string) {
  return String(input || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function normalizeGroup(input?: Group) {
  const value = String(input || '').trim();
  if (!value) return undefined;
  if (value === 'NEED' || value === 'WANT' || value === 'SAVINGS_DEBT') return value;
  return value as Group;
}

async function assertShoppingListItemNameAvailable(uid: string, listId: string, name: string, excludeId?: string) {
  const normalizedName = normalizeItemName(name);
  if (!normalizedName) throw new Error('Item name is required.');

  const snap = await getDocs(shoppingItemsCol(uid, listId));
  for (const row of snap.docs) {
    if (excludeId && row.id === excludeId) continue;
    const data = row.data() as Omit<ShoppingListItem, 'id'>;
    if (!docMatchesActiveScope(data as any)) continue;
    if (normalizeItemName(data.name) !== normalizedName) continue;
    throw new Error('Item already exists in this shopping list.');
  }
}

function catalogDocId(name: string) {
  return encodeURIComponent(name.trim().toLowerCase()).replace(/%/g, '_').slice(0, 180);
}

function parseCsvRecord(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (ch === ',' && !inQuotes) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

export function watchShoppingLists(uid: string, cb: (rows: ShoppingList[]) => void) {
  const q = query(shoppingListsCol(uid));
  return onSnapshot(q, (snap) => {
    const rows: ShoppingList[] = [];
    snap.forEach((d) => {
      const row = { id: d.id, ...(d.data() as Omit<ShoppingList, 'id'>) };
      if (!docMatchesActiveScope(row as any)) return;
      rows.push(row);
    });
    rows.sort((a, b) => String(a.id || '').localeCompare(String(b.id || '')));
    cb(rows);
  });
}

export function watchShoppingListItems(uid: string, listId: string, cb: (rows: ShoppingListItem[]) => void) {
  const q = query(shoppingItemsCol(uid, listId));
  return onSnapshot(q, (snap) => {
    const rows: ShoppingListItem[] = [];
    snap.forEach((d) => {
      const row = { id: d.id, ...(d.data() as Omit<ShoppingListItem, 'id'>) };
      if (!docMatchesActiveScope(row as any)) return;
      rows.push(row);
    });
    rows.sort((a, b) => String(a.id || '').localeCompare(String(b.id || '')));
    cb(rows);
  });
}

export async function addShoppingList(uid: string, name: string, periodId?: string) {
  return addDoc(shoppingListsCol(uid), withWorkspaceWrite({
    name: name.trim(),
    periodId: String(periodId || '').trim(),
    archived: false,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  }));
}

export async function updateShoppingList(uid: string, id: string, patch: Partial<ShoppingList>) {
  return updateDoc(doc(shoppingListsCol(uid), id), withWorkspaceWrite({
    ...patch,
    updatedAt: serverTimestamp(),
  } as Partial<ShoppingList>));
}

export async function deleteShoppingList(uid: string, id: string) {
  const itemsSnap = await getDocs(shoppingItemsCol(uid, id));
  for (const item of itemsSnap.docs) {
    const data = item.data() as Omit<ShoppingListItem, 'id'>;
    if (!docMatchesActiveScope(data as any)) continue;
    throw new Error('Only empty shopping lists can be deleted.');
  }
  return deleteDoc(doc(shoppingListsCol(uid), id));
}

export async function listShoppingLists(uid: string) {
  const snap = await getDocs(shoppingListsCol(uid));
  const rows: ShoppingList[] = [];
  snap.forEach((d) => {
    const row = { id: d.id, ...(d.data() as Omit<ShoppingList, 'id'>) };
    if (!docMatchesActiveScope(row as any)) return;
    rows.push(row);
  });
  return rows;
}

export async function listShoppingListItems(uid: string, listId: string) {
  const snap = await getDocs(shoppingItemsCol(uid, listId));
  const rows: ShoppingListItem[] = [];
  snap.forEach((d) => {
    const row = { id: d.id, ...(d.data() as Omit<ShoppingListItem, 'id'>) };
    if (!docMatchesActiveScope(row as any)) return;
    rows.push(row);
  });
  return rows;
}

export async function listShoppingCatalogItems(uid: string) {
  const snap = await getDocs(shoppingCatalogCol(uid));
  const rows: ShoppingCatalogItem[] = [];
  snap.forEach((d) => {
    const row = { id: d.id, ...(d.data() as Omit<ShoppingCatalogItem, 'id'>) };
    if (!docMatchesActiveScope(row as any)) return;
    rows.push(row);
  });
  return rows;
}

function catalogBudgetPatch(catalog?: ShoppingCatalogItem): Partial<ShoppingListItem> {
  const assignedPlanItemId = String(catalog?.assignedPlanItemId || '').trim();
  const assignedPlanItemName = String(catalog?.assignedPlanItemName || '').trim();
  const assignedGroup = normalizeGroup(catalog?.assignedGroup);
  if (!assignedPlanItemId && !assignedPlanItemName && !assignedGroup) return {};
  return compactFields({
    assignedPlanItemId,
    assignedPlanItemName,
    assignedGroup,
  } as Partial<ShoppingListItem>) as Partial<ShoppingListItem>;
}

export async function addShoppingListItem(
  uid: string,
  listId: string,
  input: Omit<ShoppingListItem, 'id' | 'createdAt' | 'updatedAt'>,
  mirror?: SharedMirror
) {
  const name = String(input.name || '').trim();
  if (!name) throw new Error('Item name is required.');
  await assertShoppingListItemNameAvailable(uid, listId, name);
  const price = Math.max(0, Number(input.price || 0));
  const tag = normalizeItemTag(input.tag);
  const ref = doc(shoppingItemsCol(uid, listId));
  const data = withWorkspaceWrite(
      compactFields({
        ...input,
        ownerUid: uid,
        name,
        quantity: Math.max(1, Number(input.quantity || 1)),
        price,
        category: normalizeCategory(input.category),
        tags: normalizeTags(input.tags),
        ...(tag !== undefined ? { tag } : {}),
        bought: input.bought === true,
        completed: input.completed === true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      }) as any
  );
  const batch = writeBatch(db);
  batch.set(ref, data);
  if (mirror) {
    batch.set(sharedItemRef(mirror, ref.id), {
      ...toSharedItemFields({ ...input, name }),
      createdBy: mirror.actorUid,
      updatedBy: mirror.actorUid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  }
  await batch.commit();
  return ref;
}

function addSharedPatch(batch: ReturnType<typeof writeBatch>, mirror: SharedMirror | undefined, id: string, patch: Partial<ShoppingListItem>) {
  if (!mirror) return;
  const shared = toSharedPatch(patch);
  if (Object.keys(shared).length) batch.update(sharedItemRef(mirror, id), { ...shared, updatedBy: mirror.actorUid, updatedAt: serverTimestamp() });
}

export async function updateShoppingListItem(uid: string, listId: string, id: string, patch: Partial<ShoppingListItem>, mirror?: SharedMirror) {
  const name =
    patch.name === undefined
      ? undefined
      : String(patch.name || '').trim();
  if (name !== undefined) {
    if (!name) throw new Error('Item name is required.');
    await assertShoppingListItemNameAvailable(uid, listId, name, id);
  }
  const tags = Array.isArray(patch.tags) ? normalizeTags(patch.tags) : patch.tags;
  const tag = patch.tag === undefined ? undefined : normalizeItemTag(patch.tag);
  const quantity =
    patch.quantity === undefined ? undefined : Math.max(1, Number(patch.quantity || 1));
  const price =
    patch.price === undefined ? undefined : Math.max(0, Number(patch.price || 0));
  const category =
    patch.category === undefined ? undefined : normalizeCategory(patch.category);
  const batch = writeBatch(db);
  batch.update(
    doc(shoppingItemsCol(uid, listId), id),
    withWorkspaceWrite(
      compactFields({
        ...patch,
        ...(name !== undefined ? { name } : {}),
        ...(quantity !== undefined ? { quantity } : {}),
        ...(price !== undefined ? { price } : {}),
        ...(category !== undefined ? { category } : {}),
        ...(tags ? { tags } : {}),
        ...(tag !== undefined ? { tag } : {}),
        updatedAt: serverTimestamp(),
      }) as any
    )
  );
  addSharedPatch(batch, mirror, id, { ...patch, ...(name !== undefined ? { name } : {}), ...(category !== undefined ? { category } : {}) });
  return batch.commit();
}

export async function deleteShoppingListItem(uid: string, listId: string, id: string, mirror?: SharedMirror) {
  if (!mirror) return deleteDoc(doc(shoppingItemsCol(uid, listId), id));
  const batch = writeBatch(db);
  batch.delete(doc(shoppingItemsCol(uid, listId), id));
  batch.delete(sharedItemRef(mirror, id));
  return batch.commit();
}

function parsedItemTotal(match: ShoppingItemMatchResult) {
  const parsed = match.parsedItem;
  if (parsed.totalPrice !== undefined) return Math.max(0, Number(parsed.totalPrice || 0));
  if (parsed.unitPrice !== undefined) return Math.max(0, Number(parsed.unitPrice || 0)) * Math.max(1, Number(parsed.quantity || 1));
  return 0;
}

function importItemPatch(match: ShoppingItemMatchResult, mode: ShoppingImportBatch['mode'], importBatchId: string): Partial<ShoppingListItem> {
  const parsed = match.parsedItem;
  const total = parsedItemTotal(match);
  const quantity = Math.max(1, Number(parsed.quantity || match.matchedItem?.quantity || 1));
  const unitPrice = parsed.unitPrice || (total > 0 ? total / quantity : match.matchedItem?.price || 0);
  if (mode === 'purchase') {
    return compactFields({
      name: match.matchedItem?.name || parsed.name,
      actualPrice: total,
      actualQuantity: quantity,
      quantity,
      price: unitPrice,
      cost: total,
      bought: true,
      completed: true,
      status: 'purchased',
      source: match.matchedItem ? match.matchedItem.source : 'purchase_import',
      importBatchId,
    } as Partial<ShoppingListItem>) as Partial<ShoppingListItem>;
  }

  return compactFields({
    name: match.matchedItem?.name || parsed.name,
    quantity,
    price: unitPrice,
    cost: total || match.matchedItem?.cost || 0,
    bought: match.matchedItem?.bought === true,
    completed: match.matchedItem?.completed === true,
    status: match.matchedItem?.status || 'planned',
    source: match.matchedItem ? match.matchedItem.source : 'whatsapp_import',
    importBatchId,
  } as Partial<ShoppingListItem>) as Partial<ShoppingListItem>;
}

function purchaseCatalogPriceUpdate(match: ShoppingItemMatchResult) {
  const parsed = match.parsedItem;
  const total = parsedItemTotal(match);
  const quantity = Math.max(1, Number(parsed.quantity || match.matchedItem?.quantity || 1));
  const unitPrice = parsed.unitPrice ?? (total > 0 ? total / quantity : undefined);
  const name = String(match.matchedItem?.name || parsed.name || '').trim();

  if (!name || unitPrice === undefined || !Number.isFinite(unitPrice) || unitPrice <= 0) return undefined;

  return {
    name,
    unitPrice,
    quantity,
    category: match.matchedItem?.category || '',
    tags: match.matchedItem?.tags || [],
    assignedPlanItemId: match.matchedItem?.assignedPlanItemId || '',
    assignedPlanItemName: match.matchedItem?.assignedPlanItemName || '',
    assignedGroup: match.matchedItem?.assignedGroup,
  };
}

export async function applyShoppingImportBatch(
  uid: string,
  listId: string,
  importBatch: Omit<ShoppingImportBatch, 'id' | 'createdAt' | 'appliedAt'>,
  reviewedMatches?: Record<string, string>
) {
  const batchRef = doc(shoppingImportBatchesCol(uid, listId));
  const batch = writeBatch(db);

  batch.set(
    batchRef,
    removeUndefinedDeep(
      withWorkspaceWrite({
        ...importBatch,
        createdAt: serverTimestamp(),
        appliedAt: serverTimestamp(),
      } as any)
    )
  );

  const currentItems = await listShoppingListItems(uid, listId);
  const catalogRows = await listShoppingCatalogItems(uid);
  const catalogByName = new Map<string, ShoppingCatalogItem>();
  catalogRows.forEach((row) => {
    const key = normalizeItemName(row.name);
    if (key && !catalogByName.has(key)) catalogByName.set(key, row);
  });
  const usedExistingIds = new Set<string>();

  importBatch.matches.forEach((match) => {
    const reviewedId = reviewedMatches?.[match.parsedItem.id];
    const targetId = reviewedId || (match.confidenceLabel === 'auto' ? match.matchedItemId : undefined);
    const target = targetId ? currentItems.find((item) => item.id === targetId) : undefined;
    const effectiveMatch = target
      ? { ...match, matchedItem: target, matchedItemId: target.id, confidenceLabel: 'auto' as const }
      : match;
    const catalog = catalogByName.get(normalizeItemName(effectiveMatch.matchedItem?.name || match.parsedItem.name));
    const catalogPatch = catalogBudgetPatch(catalog);
    const patch = {
      ...importItemPatch(effectiveMatch, importBatch.mode, batchRef.id),
      ...catalogPatch,
    };

    const priceUpdate = importBatch.mode === 'purchase' ? purchaseCatalogPriceUpdate(effectiveMatch) : undefined;
    if (priceUpdate) {
      const catalogId = catalog?.id || catalogDocId(priceUpdate.name);
      const catalogRef = doc(shoppingCatalogCol(uid), catalogId);
      const historyRef = doc(collection(catalogRef, 'priceHistory'));
      const assignedGroup = normalizeGroup(priceUpdate.assignedGroup);
      batch.set(
        catalogRef,
        withWorkspaceWrite(
          compactFields({
            name: priceUpdate.name,
            category: normalizeCategory(catalog?.category || priceUpdate.category),
            tags: normalizeTags(catalog?.tags?.length ? catalog.tags : priceUpdate.tags),
            lastPrice: priceUpdate.unitPrice,
            assignedPlanItemId: catalog?.assignedPlanItemId || priceUpdate.assignedPlanItemId,
            assignedPlanItemName: catalog?.assignedPlanItemName || priceUpdate.assignedPlanItemName,
            assignedGroup: catalog?.assignedGroup || assignedGroup,
            ...(catalog ? {} : { createdAt: serverTimestamp() }),
            updatedAt: serverTimestamp(),
          })
        ),
        { merge: true }
      );
      batch.set(historyRef, {
        price: priceUpdate.unitPrice,
        quantity: priceUpdate.quantity,
        createdAt: serverTimestamp(),
      });
    }

    if (target?.id && !usedExistingIds.has(target.id)) {
      usedExistingIds.add(target.id);
      batch.update(doc(shoppingItemsCol(uid, listId), target.id), withWorkspaceWrite({ ...patch, updatedAt: serverTimestamp() } as any));
      return;
    }

    const newRef = doc(shoppingItemsCol(uid, listId));
    batch.set(
      newRef,
      withWorkspaceWrite({
        ...patch,
        ownerUid: uid,
        name: match.parsedItem.name,
        quantity: match.parsedItem.quantity || 1,
        price: patch.price || 0,
        category: catalog?.category || '',
        tags: catalog?.tags || [],
        ...catalogPatch,
        bought: importBatch.mode === 'purchase',
        completed: importBatch.mode === 'purchase',
        status: importBatch.mode === 'purchase' ? 'purchased' : 'planned',
        isUnplanned: importBatch.mode === 'purchase',
        source: importBatch.mode === 'purchase' ? 'purchase_import' : 'whatsapp_import',
        importBatchId: batchRef.id,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      } as any)
    );
  });

  await batch.commit();
  return batchRef.id;
}

export async function closeShoppingList(uid: string, listId: string, options: CloseShoppingOptions) {
  const rows = await listShoppingListItems(uid, listId);
  const plannedTotal = rows.reduce((sum, item) => {
    if (item.isUnplanned) return sum;
    return sum + Math.max(0, Number(item.price || 0)) * Math.max(1, Number(item.quantity || 1));
  }, 0);
  const actualTotal = rows.reduce((sum, item) => {
    if (item.status !== 'purchased' && !item.bought) return sum;
    const actual = Number(item.actualPrice ?? item.cost ?? 0);
    return sum + Math.max(0, actual);
  }, 0);
  const purchasedIds = new Set(rows.filter((item) => item.status === 'purchased' || item.bought).map((item) => item.id).filter(Boolean));
  const batch = writeBatch(db);

  rows.forEach((item) => {
    if (!item.id || purchasedIds.has(item.id)) return;
    batch.update(doc(shoppingItemsCol(uid, listId), item.id), withWorkspaceWrite({
      status: 'not_purchased',
      bought: false,
      completed: false,
      updatedAt: serverTimestamp(),
    } as any));
  });

  batch.update(doc(shoppingListsCol(uid), listId), withWorkspaceWrite({
    status: 'closed',
    plannedTotal,
    actualTotal,
    variance: actualTotal - plannedTotal,
    closedAt: serverTimestamp(),
    closedBy: options.closedBy,
    updatedAt: serverTimestamp(),
  } as any));

  await batch.commit();
  return { plannedTotal, actualTotal, variance: actualTotal - plannedTotal };
}

export function watchShoppingCatalog(uid: string, cb: (rows: ShoppingCatalogItem[]) => void) {
  const q = query(shoppingCatalogCol(uid));
  return onSnapshot(q, (snap) => {
    const rows: ShoppingCatalogItem[] = [];
    snap.forEach((d) => {
      const row = { id: d.id, ...(d.data() as Omit<ShoppingCatalogItem, 'id'>) };
      if (!docMatchesActiveScope(row as any)) return;
      rows.push(row);
    });
    rows.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
    cb(rows);
  });
}

export async function upsertShoppingCatalogItem(
  uid: string,
  input: Omit<ShoppingCatalogItem, 'id' | 'createdAt' | 'updatedAt'> & { price?: number; quantity?: number }
) {
  const name = String(input.name || '').trim();
  if (!name) throw new Error('Shopping item name is required.');
  const id = catalogDocId(name);
  const category = normalizeCategory(input.category);
  const tags = normalizeTags(input.tags);
  const assignedPlanItemId = String(input.assignedPlanItemId || '').trim();
  const assignedPlanItemName = String(input.assignedPlanItemName || '').trim();
  const assignedGroup = normalizeGroup(input.assignedGroup);
  const storedAssignedGroup = assignedPlanItemId ? assignedGroup ?? null : null;
  
  const docRef = doc(shoppingCatalogCol(uid), id);
  await setDoc(
    docRef,
    withWorkspaceWrite(
      compactFields({
        name,
        category,
        tags,
        lastPrice: input.price,
        ...(input.defaultUnit !== undefined ? { defaultUnit: catalogDefaultUnit(input.defaultUnit) || null } : {}),
        assignedPlanItemId,
        assignedPlanItemName,
        assignedGroup: storedAssignedGroup as any,
        updatedAt: serverTimestamp(),
        createdAt: serverTimestamp(),
      })
    ),
    { merge: true }
  );

  if (input.price !== undefined) {
    await addDoc(collection(docRef, 'priceHistory'), {
      price: input.price,
      quantity: input.quantity || 1,
      createdAt: serverTimestamp(),
    });
  }

  return id;
}

export async function updateShoppingCatalogItem(uid: string, id: string, patch: Partial<ShoppingCatalogItem>) {
  const tags = patch.tags ? normalizeTags(patch.tags) : patch.tags;
  const category = patch.category !== undefined ? normalizeCategory(patch.category) : undefined;
  const assignedPlanItemId =
    patch.assignedPlanItemId !== undefined ? String(patch.assignedPlanItemId || '').trim() : undefined;
  const assignedPlanItemName =
    patch.assignedPlanItemName !== undefined ? String(patch.assignedPlanItemName || '').trim() : undefined;
  const assignedGroup = patch.assignedGroup !== undefined ? normalizeGroup(patch.assignedGroup) ?? null : undefined;
  const normalizedAssignedGroup =
    assignedPlanItemId !== undefined && !assignedPlanItemId ? null : assignedGroup;
  return updateDoc(
    doc(shoppingCatalogCol(uid), id),
    withWorkspaceWrite(
      compactFields({
        ...patch,
        ...(tags ? { tags } : {}),
        ...(category !== undefined ? { category } : {}),
        ...(assignedPlanItemId !== undefined ? { assignedPlanItemId } : {}),
        ...(assignedPlanItemName !== undefined ? { assignedPlanItemName } : {}),
        ...(normalizedAssignedGroup !== undefined ? { assignedGroup: normalizedAssignedGroup as any } : {}),
        updatedAt: serverTimestamp(),
      }) as any
    )
  );
}

/** Updates only the preference for future lists; never changes item identity or prices. */
export async function setShoppingCatalogDefaultUnit(uid: string, id: string, unit: ShoppingUnit | '') {
  if (!uid || !id) throw new Error('Choose a catalog item first.');
  return updateDoc(doc(shoppingCatalogCol(uid), id), { defaultUnit: catalogDefaultUnit(unit) || null, updatedAt: serverTimestamp() });
}

/** Guarded backfill: fills a missing unit without overwriting a concurrent edit. */
export async function fillMissingCatalogUnit(uid: string, id: string, unit: ShoppingUnit) {
  if (!uid || !id || !catalogDefaultUnit(unit)) throw new Error('Choose a valid catalog unit.');
  const ref = doc(shoppingCatalogCol(uid), id);
  return runTransaction(db, async tx => {
    const snap = await tx.get(ref);
    if (!snap.exists() || !docMatchesActiveScope(snap.data()) || snap.data().defaultUnit) return false;
    tx.update(ref, { defaultUnit: unit, updatedAt: serverTimestamp() });
    return true;
  });
}

export async function deleteShoppingCatalogItem(uid: string, id: string) {
  return deleteDoc(doc(shoppingCatalogCol(uid), id));
}

export function watchShoppingCategories(uid: string, cb: (rows: ShoppingCategory[]) => void) {
  const q = query(shoppingCategoriesCol(uid));
  return onSnapshot(q, (snap) => {
    const rows: ShoppingCategory[] = [];
    snap.forEach((d) => {
      const row = { id: d.id, ...(d.data() as Omit<ShoppingCategory, 'id'>) };
      if (!docMatchesActiveScope(row as any)) return;
      rows.push(row);
    });
    rows.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
    cb(rows);
  });
}

export async function addShoppingCategory(uid: string, name: string) {
  const clean = normalizeCategory(name);
  if (!clean) throw new Error('Category name is required.');
  const id = catalogDocId(clean);
  await setDoc(
    doc(shoppingCategoriesCol(uid), id),
    withWorkspaceWrite({
      name: clean,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }),
    { merge: true }
  );
  return id;
}

export async function deleteShoppingCategory(uid: string, id: string) {
  return deleteDoc(doc(shoppingCategoriesCol(uid), id));
}

export const shoppingCatalogCsvHeader = 'name,category,tags,budgetItemName';
const shoppingCatalogCsvLegacyHeader = 'name,category,tags';

function csvCell(value: unknown) {
  const text = String(value ?? '');
  if (!/[",\n\r]/.test(text)) return text;
  return `"${text.replace(/"/g, '""')}"`;
}

export function buildShoppingCatalogCsv(rows: ShoppingCatalogItem[]) {
  const lines = [shoppingCatalogCsvHeader];
  rows.forEach((row) => {
    lines.push(
      [
        row.name || '',
        row.category || '',
        (row.tags || []).join('|'),
        row.assignedPlanItemName || '',
      ].map(csvCell).join(',')
    );
  });
  return `${lines.join('\n')}\n`;
}

export function parseShoppingCatalogCsv(csvText: string): Omit<ShoppingCatalogItem, 'id' | 'createdAt' | 'updatedAt'>[] {
  const rawLines = csvText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!rawLines.length) return [];
  const [headerRaw, ...lines] = rawLines;
  const header = headerRaw.replace(/^\uFEFF/, '');
  const headerNormalized = header.toLowerCase();
  const isLegacy = headerNormalized === shoppingCatalogCsvLegacyHeader.toLowerCase();
  if (headerNormalized !== shoppingCatalogCsvHeader.toLowerCase() && !isLegacy) {
    throw new Error(
      `Invalid CSV header. Expected:\n${shoppingCatalogCsvHeader}\n(legacy supported: ${shoppingCatalogCsvLegacyHeader})`
    );
  }

  return lines.map((line, idx) => {
    const [nameRaw, categoryRaw, tagsRaw, budgetItemNameRaw] = parseCsvRecord(line);
    const name = String(nameRaw || '').trim();
    if (!name) throw new Error(`Line ${idx + 2}: name is required`);
    const tags = String(tagsRaw || '')
      .split('|')
      .map((tag) => tag.trim().toLowerCase())
      .filter(Boolean);
    const assignedPlanItemName = String(budgetItemNameRaw || '').trim();
    return {
      name,
      category: normalizeCategory(categoryRaw),
      tags,
      assignedPlanItemName,
    };
  });
}

export async function importShoppingCatalogCsv(uid: string, csvText: string) {
  const rows = parseShoppingCatalogCsv(csvText);
  for (const row of rows) {
    await upsertShoppingCatalogItem(uid, row);
    if (row.category) await addShoppingCategory(uid, row.category);
  }
  return rows.length;
}

export type PriceHistoryEntry = {
  id: string;
  price: number;
  quantity: number;
  createdAt: number; // millis
};

export function watchPriceHistory(uid: string, itemId: string, cb: (rows: PriceHistoryEntry[]) => void) {
  const q = query(collection(db, 'users', uid, 'shoppingCatalog', itemId, 'priceHistory'));
  return onSnapshot(q, (snap) => {
    const rows: PriceHistoryEntry[] = [];
    snap.forEach((d) => {
      const data = d.data();
      rows.push({
        id: d.id,
        price: data.price ?? 0,
        quantity: data.quantity ?? 1,
        createdAt: data.createdAt?.toMillis?.() ?? Date.now(),
      });
    });
    rows.sort((a, b) => a.createdAt - b.createdAt);
    cb(rows);
  });
}

export async function backfillShoppingCatalogFromLists(uid: string) {
  const lists = await listShoppingLists(uid);
  let count = 0;
  for (const list of lists) {
    if (!list.id) continue;
    const rows = await listShoppingListItems(uid, list.id);
    for (const row of rows) {
      if (!row.name?.trim()) continue;
      await upsertShoppingCatalogItem(uid, {
        name: row.name,
        category: row.category || '',
        tags: row.tags || [],
        assignedPlanItemId: row.assignedPlanItemId || '',
        assignedPlanItemName: row.assignedPlanItemName || '',
        assignedGroup: row.assignedGroup,
      });
      if (row.category?.trim()) await addShoppingCategory(uid, row.category);
      count += 1;
    }
  }
  return count;
}

/** BUDG-4 AC-2: save a new item to the permanent catalog with its own id (never merges by name). */
export async function createShoppingCatalogItem(
  uid: string,
  input: { name: string; category?: string; unit?: string; packSize?: number; /** BUDG-43 AC-1: kept "to approve" */ pending?: PendingInput }
) {
  const name = String(input.name || '').trim();
  if (!name) throw new Error('Shopping item name is required.');
  const ref = doc(shoppingCatalogCol(uid));
  await setDoc(ref, withWorkspaceWrite(compactFields({
    name,
    normalizedName: normalizeItemName(name),
    category: normalizeCategory(input.category),
    tags: [],
    aliases: [],
    variant: input.unit ? compactFields({ unit: input.unit, packSize: input.packSize }) : undefined,
    ...(input.pending ? pendingFields(input.pending, serverTimestamp()) : {}),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  })) as any);
  return ref.id;
}

/** BUDG-4 AC-3: "Use existing" remembers the typed spelling as an alias of the chosen item. */
export async function addShoppingCatalogAlias(uid: string, id: string, alias: string) {
  const value = String(alias || '').trim().slice(0, 120);
  if (!value) return;
  return updateDoc(doc(shoppingCatalogCol(uid), id), withWorkspaceWrite({ aliases: arrayUnion(value), updatedAt: serverTimestamp() } as any));
}

/** BUDG-4: write fields of a list item whether or not its private twin exists yet (chef-added items). */
export async function setShoppingListItemFields(uid: string, listId: string, id: string, patch: Partial<ShoppingListItem>, mirror?: SharedMirror) {
  const batch = writeBatch(db);
  batch.set(
    doc(shoppingItemsCol(uid, listId), id),
    withWorkspaceWrite(compactFields({ ...patch, ownerUid: uid, updatedAt: serverTimestamp() }) as any),
    { merge: true }
  );
  addSharedPatch(batch, mirror, id, patch);
  return batch.commit();
}
