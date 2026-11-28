# Firestore Schema

This document describes collections used by the app and invariants expected by repository modules.

## Root

## `users/{uid}`

- Owner-scoped user space (all app data lives under this node).

### `users/{uid}/periods/{pid}`

- `pid`: `YYYY-MM` (e.g. `2026-02`)
- Fields:
  - `title?: string`
  - `status?: 'DRAFT' | 'DECIDED'`
  - `incomeTotal: number`
  - `targetPct: { needs: number; wants: number; sd: number }`
  - `manualTargets?: { needs: number; wants: number; sd: number }`
  - `createdAt?: Timestamp`
- Invariants:
  - Missing period is created with `DRAFT` + default target pct `0.5/0.3/0.2`.
  - `DECIDED` periods are locked for plan/income/transaction edits.

### `users/{uid}/periods/{pid}/incomeItems/{incomeId}`

- Fields:
  - `name: string`
  - `amount: number`
  - `createdAt?: Timestamp`

### `users/{uid}/periods/{pid}/planItems/{planId}`

- Fields:
  - `name: string`
  - `amount: number`
  - `group: 'NEED' | 'WANT' | 'SAVINGS_DEBT'`
  - `plannedAccountId?: string`
  - `rolloverMode?: 'NONE' | 'CARRY_LEFTOVER' | 'CARRY_OVERSPEND' | 'CARRY_BOTH' | 'CAPPED'`
  - `rolloverCapAmount?: number`
  - `createdAt?: Timestamp`

### `users/{uid}/periods/{pid}/transactions/{txId}`

- Fields:
  - `name?: string`
  - `amount: number`
  - `group: 'NEED' | 'WANT' | 'SAVINGS_DEBT'`
  - `type?: 'EXPENSE' | 'INCOME' | 'TRANSFER' | 'ADJUSTMENT' | 'REFUND'` (default `EXPENSE`)
  - `paidFromAccountId?: string`
  - `toAccountId?: string` (`TRANSFER`)
  - `transferGroupId?: string`
  - `planItemId?: string`
  - `originalTransactionId?: string` (`REFUND`)
  - `date?: string` (`YYYY-MM-DD`)
  - `accountId?: string` (legacy alias of `paidFromAccountId`)
  - `categoryId?: string`
  - `note?: string`
  - `fromTemplateId?: string`
  - `createdAt?: Timestamp`
- Invariants:
  - Recurring-generated IDs are deterministic: `rec_{templateId}_{pid}_{day}`.
  - Writes blocked when period is `DECIDED`.

### `users/{uid}/periods/{pid}/allocations/{allocationId}`

- Fields:
  - `accountId: string`
  - `amount: number`
  - `tag: 'NEEDS' | 'WANTS' | 'SAVINGS'`
  - `note?: string`
  - `sourceType?: 'PLAN' | 'INCOME'`
  - `sourceItemId?: string`
  - `sourceItemName?: string`
  - `createdAt?: Timestamp`
  - `updatedAt?: Timestamp`
- Invariants:
  - Editable even when period is `DECIDED`.
  - Default-generated IDs are deterministic: `default_{defaultId}`.
  - Budget item allocations are deterministic:
    - `item_plan_{planItemId}`
    - `item_income_{incomeItemId}`

### `users/{uid}/periods/{pid}/walletAccounts/{accountId}`

- Fields:
  - `accountId: string`
  - `createdAt?: Timestamp`
  - `updatedAt?: Timestamp`
- Invariants:
  - Represents accounts selected for a specific period wallet.
  - Doc id equals `accountId`.

### `users/{uid}/recurring/{templateId}`

- Fields:
  - `flow?: 'EXPENSE' | 'INCOME'` (default `EXPENSE`)
  - `name: string`
  - `amount: number`
  - `group?: 'NEED' | 'WANT' | 'SAVINGS_DEBT'` (expense flow)
  - `dayOfMonth: number`
  - `active?: boolean`
  - `start?: string` (`YYYY-MM`)
  - `end?: string` (`YYYY-MM`)
  - `note?: string`
  - `createdAt?: Timestamp`
- Invariants:
  - Generation is idempotent via deterministic IDs:
    - expense tx: `rec_{templateId}_{pid}_{day}`
    - income item: `recinc_{templateId}_{pid}_{day}`
  - Generation blocked if period is `DECIDED`.

### `users/{uid}/accounts/{accountId}`

- Fields:
  - `name: string`
  - `type?: 'BANK' | 'MOMO' | 'CASH' | 'OTHER'`
  - `currencyCode?: string` (default app currency, currently `GHS`)
  - `openingBalance: number`
  - `archived?: boolean`
  - `createdAt?: Timestamp`
  - `updatedAt?: Timestamp`
- Invariants:
  - Computed balance in UI:
    - `openingBalance + sum(all allocations across periods for accountId)`

### `users/{uid}/allocationDefaults/{defaultId}`

- Fields:
  - `accountId: string`
  - `amount: number` (fixed amount MVP)
  - `tag: 'NEEDS' | 'WANTS' | 'SAVINGS'`
  - `active?: boolean`
  - `createdAt?: Timestamp`
  - `updatedAt?: Timestamp`
- Invariants:
  - Applied into period allocations via deterministic allocation IDs.

### `users/{uid}/settings/reminders`

- Fields:
  - `dailyBalanceReminderEnabled?: boolean`
  - `dailyBalanceReminderEmail?: string`
  - `dailyBalanceReminderHourUtc?: number` (`0-23`)
  - `updatedAt?: Timestamp`

## Security Rules

- Rules file: `firestore.rules`
- Access model: authenticated user can read/write only under their own `users/{uid}` subtree.

## Suggested Indexes

Existing schema currently works with simple `orderBy` queries.

Potential future indexes:

1. `users/{uid}/periods/{pid}/transactions` on `date` (already queried).
2. `users/{uid}/periods/{pid}/allocations` on `createdAt`.
3. `users/{uid}/allocationDefaults` on `createdAt`.
4. `users/{uid}/accounts` on `createdAt`.

## Default funding accounts (BUDG-3)

Draft, branch `atelier/BUDG-3-default-accounts`. No migration: old lines and sources simply lack the fields.

- `users/{owner}/expenses/{id}` and `users/{owner}/recurring/{id}` gain `defaultAccountId?: string` (an `accounts/{id}` doc id) and `defaultAccountUpdatedAt?: timestamp`. Links are Firestore doc ids under the workspace owner, never display names, so renaming a category or account keeps the link.
- `periods/{pid}/planItems/{id}` gains `sourceType?: 'EXPENSE_ITEM' | 'RECURRING' | 'YEAR_ITEM'`, `sourceId?`, `accountChoice?: 'DEFAULT' | 'EXPLICIT' | 'REPAIR'`, `repairReason?`, `suggestedAccountId?`.
- Deterministic ids: a line added from an expense item is `exp_{expenseItemId}` (one per month; the month is in the path); template lines keep `recbudget_plan_{templateId}_{pid}`. Ids are built from server ids only (`[A-Za-z0-9_-]`).
- Eligible account: exists, not archived, `currencyCode` absent or equal to the app currency. Otherwise the UI asks the user to choose (repair); it never switches silently.
- Money: applying an account to a line (Add with the pre-filled account, a change on a line, or Review → Apply all) writes the same `allocations/item_plan_{lineId}` the existing account selector writes; this earmarks the line amount in the account's computed balance, as before. Changing a source's default writes the source doc only. Template seeding writes `suggestedAccountId` and no allocation. No code path here creates a transaction or touches another month.
- Locks: every line write runs in `runTransaction` that reads the period and requires `DRAFT`, so a concurrent `DECIDED` aborts it. **This is a client-transaction guarantee, not a rule guarantee (SEC-14):** `firestore.rules` grants every workspace member read/write on `users/{owner}/**`, and Firestore ORs matching allows, so no narrower `match` can restrict these fields while that wildcard exists. Residual risk R-1, for Marius.

## Year plan (BUDG-2)

Additive only (C-10): new collections and optional fields; no existing document is rewritten, moved or migrated.

- `users/{owner}/yearItems/{itemId}` (random, stable id): `title` (≤ 80), `kind` `EVENT|EXPENSE`, `dueDate` `YYYY-MM-DD`, `budgetInPeriodId` `YYYY-MM` (defaults to the due month; may differ, e.g. a June renewal budgeted in May), `estimateMinor?` integer minor units (ADR-1; absent = date-only item), `currencyCode`, `group?` `NEED|WANT|SAVINGS_DEBT`, `sourceExpenseItemId?` (category link, BUDG-3), `fundingAccountId?`, `status` `ACTIVE|DONE|CANCELLED` (absent = ACTIVE), `note?`, `revision` (absent = 0), `linkedPeriodIds` (months that include it), timestamps.
- `users/{owner}/yearOutline/{YYYY}`: `notes` (annual outline text, max 2000), `revision` (absent = 0; BUDG-46: saves may carry expectedRevision, a mismatch is STALE).
- `users/{owner}/monthOutlines/{periodDocId}` (BUDG-46): goals of one month. Id = `scopedPeriodDocId(YYYY-MM)` (workspace-prefixed, so goals never cross workspaces). Fields `year` (number), `periodId` (`YYYY-MM`), `notes` (multiline, max 2000), `revision` (absent = 0), `workspaceId?`, `updatedAt`. Saved in a transaction with `expectedRevision`; a mismatch throws `STALE` and the stored text is untouched. Read by query `year ==` then a workspace filter. Never under `periods/` (viewing must not create a month). Distinct from `yearOutline` (annual notes).
- BUDG-46 budget month: `budgetInPeriodId` is now optional. Absent, or equal to the due month = derived (budget month = due month). Different from the due month = a legacy override, kept and shown, only inside six months before to one month after the due month; new items cannot create one. Derived items store no `budgetInPeriodId`; older clients fall back to the due month.
- BUDG-46 new draft: `createPeriodWithAnnualCosts` (behind `createPeriodIfAbsent`) writes, in the transaction that creates a month, `planItems/year_{itemId}` (planned, never a transaction) + `yearDecisions/{itemId}` (`INCLUDED`, `by: 'ACTIVATION'`) for every ACTIVE year item with an estimate whose budget month is that month, linked to an annual cost or not (linked items keep the BUDG-45 guard; unlinked lines carry no `annualCostId`). Reminders (no estimate) are excluded; an existing month (DRAFT or DECIDED) is never written; at most 50 items per activation, the rest stay offered through Add.
- Monthly link: plan line `periods/{pid}/planItems/year_{itemId}` with `sourceType: 'YEAR_ITEM'`, `sourceId`, `sourceRevision`; `amount` is `fromMinor(estimateMinor)` (major units, 2 decimals, like every existing line). Decision `periods/{pid}/yearDecisions/{itemId}` = `{ decision: 'INCLUDED' | 'SKIPPED', at }`.
- The year plan never creates a period or a transaction. Lines are written only by an explicit "Add to this month" in an existing DRAFT month, in one `runTransaction` that reads the period (DRAFT) and the line (absent) first; edits reach DRAFT lines only through "Apply to drafts" after a preview; DECIDED months are never written.
- Year totals count each item once: its linked monthly lines when it has any, else its estimate. Monthly totals and reports are unchanged.
- SEC-14: these paths sit under the `users/{uid}/{document=**}` wildcard, so every household member may read and write them and a nested `match` cannot narrow that. DRAFT checks, deterministic ids and DECIDED immutability are client-transaction guarantees tested on the emulator (tests/emulator/yearPlan.test.ts), not rule guarantees (residual risk R-1).

## BUDG-5 receipts and price observations (additive, C-10)
New collections only; no existing document changes shape and nothing is migrated.
- `users/{uid}/receipts/{receiptId}`: id is a UUID made when the receipt form opens (retries write the same doc). `status` DRAFT|CONFIRMED, `storeName?` (<= 120), `purchaseDate` YYYY-MM-DD, `currencyCode` (3 letters), `totalMinor` (integer minor units, signed sum of lines; returns subtract), `lines[]` (<= 200: `lineId`, `name` <= 120, `catalogItemId?`, `variant?{packSize,unit,brand}`, `quantity`, `unit` pc|g|kg|ml|l|pack, `lineTotalMinor`, `promo?`, `isReturn?`), `link?{periodId,txId,mode EXISTING|NEW}`, `sourceListId?`, `createdBy`, timestamps. No photo, payer, card, loyalty or address fields (SEC-17).
- `users/{uid}/receiptLinks/{periodId}_{txId}`: `{receiptId, periodId, txId}`; one receipt per expense; written in the same transaction as the CONFIRMED receipt; create-only by client transaction (SEC-14: not a rule guarantee).
- New expense from a receipt: `periods/{periodId}/transactions/rcpt_{receiptId}` in the month of `purchaseDate`, `amount` = `fromMinor(totalMinor)` (existing major-unit field, 2 decimals, ADR-1), plus optional `receiptId`. Linking to an existing expense never modifies it.
- `users/{uid}/priceObservations/{receiptId}_{lineId}`: one per CONFIRMED line with a confirmed `catalogItemId`: `catalogItemId`, `variantKey` (brand, '' if none; pack size is data, not key), `currencyCode`, `observedOn`, `lineTotalMinor`, `baseUnit` g|ml|pc, `baseQty` (integer), `isReturn`, `promo`, `quantity`, `unit`, `packSize`, `storeName?`. Unit prices are never stored; they are compared by cross-multiplication.
- Delete of a receipt removes its receiptLinks doc and its priceObservations in one batch; the expense stays (SEC-18).
- Legacy `shoppingCatalog/{id}/priceHistory` (no currency, no unit) is shown as an estimate and never compared.
