// BUDG-2: add/edit a dated year item. Existing controls only (AppInput, DropdownField,
// AppButton, AppModal). Editing an item that months already include shows a preview of the
// affected lines before anything is applied (AC-6).
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, Text, View, type TextInput } from 'react-native';
import { AppButton } from '@/components/ui/AppButton';
import { AppInput } from '@/components/ui/AppInput';
import { AppModal } from '@/components/ui/AppModal';
import { DropdownField } from '@/components/ui/DropdownField';
import { DatePickerField } from '@/components/plan/DatePickerField';
import type { Account } from '@/lib/repo/accounts';
import type { ExpenseItem } from '@/lib/repo/expenses';
import { APP_CURRENCY } from '@/lib/repo/planLines';
import { addYearItem, previewYearEdit, removeYearItemFromMonth, saveYearEdit, type YearItemRow } from '@/lib/repo/yearPlan';
import { minorToInput, parseMinorInput, toMinor } from '@/lib/money';
import { GROUP_LABEL, type RegularGroup } from '@/components/regular/types';
import { fmtMoney } from '@/lib/format';
import { PLAN_GROUP_OPTIONS } from '@/lib/groups';
import { monthTitle } from '@/lib/rules/months';
import { suggestionForSource } from '@/lib/rules/defaultAccount';
import { budgetInOf, budgetMonthMode, budgetMonthProblems, closedMonthLinkedError, closedMonthUnlinkedNote, isDateOnly, linkNeedsOpenMonth, suggestAnnualCosts, validateYearItem, yearBounds, type PreviewRow, type YearGroup, type YearItemInput, type YearItemStatus } from '@/lib/rules/yearPlan';

type Props = {
  uid: string;
  open: boolean;
  onClose: () => void;
  item: YearItemRow | null;
  /** Plan year chosen in Year view: new items can only be dated inside it. */
  planYear: number;
  accounts: Account[];
  expenses: ExpenseItem[];
  /** Months that exist ('DECIDED' = closed); lets a linked item avoid a closed Budget-in month. */
  periods?: { id: string; status?: string }[];
};

const STATUS_OPTIONS = [
  { label: 'Active', value: 'ACTIVE' },
  { label: 'Done', value: 'DONE' },
  { label: 'Cancelled', value: 'CANCELLED' },
  { label: 'Paused', value: 'PAUSED' },
];

export function YearItemForm({ uid, open, onClose, item, planYear, accounts, expenses, periods = [] }: Props) {
  const [title, setTitle] = useState('');
  const [dueDate, setDueDate] = useState('');
  // BUDG-46: only a saved legacy override is kept (and cleared with "Use due month"); there is no Budget-in picker.
  const [keepOverride, setKeepOverride] = useState('');
  const [pickerKey, setPickerKey] = useState(0);
  const [estimate, setEstimate] = useState('');
  const [group, setGroup] = useState<string>('NEED');
  const [categoryId, setCategoryId] = useState('');
  const [accountId, setAccountId] = useState('');
  const [status, setStatus] = useState<string>('ACTIVE');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<PreviewRow[] | null>(null);
  const [annualCostId, setAnnualCostId] = useState('');
  const [titleFocused, setTitleFocused] = useState(false);
  const [listClosed, setListClosed] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  const [groupTouched, setGroupTouched] = useState(false);
  const titleRef = useRef<TextInput>(null);

  useEffect(() => {
    if (!open) return;
    setTitle(item?.title ?? '');
    setDueDate(item?.dueDate ?? '');
    setKeepOverride(item && budgetMonthMode(item) === 'OVERRIDE' ? String(item.budgetInPeriodId) : '');
    setPickerKey((n) => n + 1);
    setEstimate(minorToInput(item?.estimateMinor));
    setGroup(item?.group ?? 'NEED');
    setCategoryId(item?.sourceExpenseItemId ?? '');
    setAnnualCostId(item?.annualCostId ?? '');
    setListClosed(false);
    setActiveIdx(-1);
    setGroupTouched(false);
    setAccountId(item?.fundingAccountId ?? '');
    setStatus(item?.status ?? 'ACTIVE');
    setError('');
    setPreview(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, item?.id, planYear]);

  const bounds = yearBounds(item && isDateOnly(item.dueDate) ? Number(item.dueDate.slice(0, 4)) : planYear);
  const dueOk = isDateOnly(dueDate) && dueDate >= bounds.min && dueDate <= bounds.max;
  const category = expenses.find((row) => row.id === categoryId) ?? null;
  const suggestion = suggestionForSource(category, accounts, APP_CURRENCY);
  const accountOptions = [
    { label: 'No account', value: '' },
    ...accounts.filter((a) => a.id && !a.archived).map((a) => ({ label: a.name, value: a.id! })),
  ];

  const linkedCost = annualCostId ? expenses.find((row) => row.id === annualCostId) ?? null : null;
  const matches = useMemo(
    () => (titleFocused && !listClosed && !(linkedCost && linkedCost.name === title.trim()) ? suggestAnnualCosts(expenses, title) : []),
    [expenses, title, titleFocused, listClosed, linkedCost]
  );
  const listId = 'year-item-suggestions-list';
  const optionId = (id: string) => `year-item-suggestion-opt-${id}`;
  const budgetInPid = dueOk ? keepOverride || dueDate.slice(0, 7) : '';
  const budgetInRow = periods.find((row) => row.id === budgetInPid);
  const budgetInStatus = budgetInRow ? budgetInRow.status ?? 'DRAFT' : undefined;

  function onTitleChange(next: string) {
    setTitle(next);
    setTitleFocused(true);
    setListClosed(false);
    setActiveIdx(-1);
  }

  function pickAnnualCost(row: ExpenseItem) {
    if (!row.id) return;
    setTitle(row.name.slice(0, 80));
    setAnnualCostId(row.id);
    setCategoryId(row.id); // keeps the BUDG-3 account suggestion working
    if (!estimate.trim() && Number(row.amount) > 0) setEstimate(minorToInput(toMinor(Number(row.amount))));
    if (!groupTouched && row.group) setGroup(String(row.group));
    const s = suggestionForSource(row, accounts, APP_CURRENCY);
    if (!accountId && s.accountId) setAccountId(s.accountId);
    setListClosed(true);
    setActiveIdx(-1);
    setTimeout(() => titleRef.current?.focus(), 0);
  }

  function unlink() {
    setAnnualCostId('');
    setCategoryId('');
  }

  function onTitleKey(e: any) {
    const key = e?.nativeEvent?.key;
    const open = matches.length > 0;
    const stop = () => {
      e.preventDefault?.();
      e.stopPropagation?.();
    };
    if (key === 'ArrowDown' && open) {
      stop();
      setActiveIdx((i) => Math.min(i + 1, matches.length - 1));
    } else if (key === 'ArrowUp' && open) {
      stop();
      setActiveIdx((i) => Math.max(i - 1, -1));
    } else if (key === 'Enter' && open && activeIdx >= 0 && matches[activeIdx]) {
      stop();
      pickAnnualCost(matches[activeIdx]);
    } else if (key === 'Escape' && open) {
      stop();
      setListClosed(true);
      setActiveIdx(-1);
    } else if (key === 'Tab' && open) {
      setListClosed(true);
      setActiveIdx(-1);
    }
  }

  function onCategory(next: string) {
    setCategoryId(next);
    const row = expenses.find((e) => e.id === next);
    if (row?.group) setGroup(String(row.group));
    const s = suggestionForSource(row, accounts, APP_CURRENCY);
    if (!accountId && s.accountId) setAccountId(s.accountId); // BUDG-3 default suggestion
  }

  function buildInput(): YearItemInput | null {
    const parsed = parseMinorInput(estimate);
    if (parsed.error) {
      setError(parsed.error);
      return null;
    }
    const input: YearItemInput = {
      title: title.trim(),
      kind: parsed.minor ? 'EXPENSE' : 'EVENT',
      dueDate: dueDate.trim(),
      budgetInPeriodId: keepOverride || undefined,
      estimateMinor: parsed.minor ?? undefined,
      group: group as YearGroup,
      sourceExpenseItemId: categoryId || undefined,
      annualCostId: annualCostId || undefined,
      fundingAccountId: accountId || undefined,
      status: status as YearItemStatus,
      note: item?.note,
    };
    const errors: string[] = [];
    if (!dueOk) errors.push(dueDate ? `Pick a day in ${bounds.min.slice(0, 4)}.` : 'Choose a due date.');
    else errors.push(...validateYearItem(input), ...budgetMonthProblems(input, item, item ? undefined : planYear));
    if (!errors.length && budgetInStatus === 'DECIDED' && linkNeedsOpenMonth(input, item)) {
      errors.push(closedMonthLinkedError(monthTitle(budgetInOf(input))));
    }
    if (errors.length) {
      setError(errors.join(' '));
      return null;
    }
    return input;
  }

  async function save() {
    if (busy) return;
    setError('');
    const input = buildInput();
    if (!input) return;
    setBusy(true);
    try {
      if (!item) {
        await addYearItem(uid, input);
        onClose();
      } else if (!preview && (item.linkedPeriodIds ?? []).length) {
        const rows = await previewYearEdit(uid, item.id, input);
        if (rows.length) setPreview(rows);
        else {
          await saveYearEdit(uid, item.id, input, { expectedRevision: Number(item.revision ?? 0), applyToDrafts: false });
          onClose();
        }
      } else {
        await saveYearEdit(uid, item.id, input, { expectedRevision: Number(item.revision ?? 0), applyToDrafts: false });
        onClose();
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function apply(applyToDrafts: boolean) {
    const input = buildInput();
    if (!input || !item || busy) return;
    setBusy(true);
    try {
      await saveYearEdit(uid, item.id, input, { expectedRevision: Number(item.revision ?? 0), applyToDrafts });
      onClose();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function removeFrom(pid: string) {
    if (!item || busy) return;
    setBusy(true);
    try {
      await removeYearItemFromMonth(uid, pid, item.id);
      setPreview((rows) => (rows ? rows.filter((r) => r.pid !== pid) : rows));
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  // One read-only line under the date; no dropdown. Shown when money lands in a budget (an expected cost) or a legacy override exists.
  const hasCost = estimate.trim() !== '' && !parseMinorInput(estimate).error;
  let budgetLine: React.ReactNode = null;
  if (dueOk && keepOverride) {
    budgetLine = (
      <View className="flex-row flex-wrap items-center gap-2">
        <Text nativeID="year-item-budget-note" testID="year-item-budget-note" aria-live="polite" className="min-w-0 shrink text-xs text-muted-foreground dark:text-zinc-400">
          {`Budget in ${monthTitle(keepOverride)}. You chose this earlier; it is due in ${monthTitle(dueDate.slice(0, 7))}.`}
        </Text>
        <AppButton label="Use due month" variant="ghost" size="touch" onPress={() => setKeepOverride('')} testID="year-item-use-due-month" />
      </View>
    );
  } else if (dueOk && hasCost) {
    const label = monthTitle(budgetInPid);
    const closed = budgetInStatus === 'DECIDED';
    budgetLine = (
      <Text
        nativeID="year-item-budget-note"
        testID="year-item-budget-note"
        aria-live="polite"
        className={closed ? 'text-xs text-amber-700 dark:text-amber-300' : 'text-xs text-muted-foreground dark:text-zinc-400'}
      >
        {closed
          ? closedMonthUnlinkedNote(label)
          : budgetInStatus
            ? `Budget in ${label}. That month has started; add it from its draft.`
            : `Budget in ${label}. Added when that month starts.`}
      </Text>
    );
  }

  const hasUpdates = Boolean(preview?.some((r) => r.action === 'update'));

  return (
    <AppModal presentation="sheet" open={open} onClose={onClose} title={item ? 'Edit year item' : 'Add dated item'} testID="year-item-sheet">
      {preview ? (
        <View className="gap-3" testID="year-edit-preview">
          <Text className="text-sm font-semibold text-foreground dark:text-zinc-50">Months that include this item</Text>
          {preview.map((row) => (
            <View key={row.pid} className="gap-1 rounded-lg border border-border p-3 dark:border-zinc-800">
              <Text className="text-sm font-medium text-foreground dark:text-zinc-50">{monthTitle(row.pid)}</Text>
              {row.action === 'update' ? (
                <Text className="text-xs text-muted-foreground">{`Will change ${fmtMoney(row.from)} → ${fmtMoney(row.to)}`}</Text>
              ) : row.action === 'locked-unchanged' ? (
                <Text className="text-xs text-muted-foreground">{`Locked · stays ${fmtMoney(row.from)}`}</Text>
              ) : (
                <View className="gap-2">
                  <Text className="text-xs text-amber-700 dark:text-amber-300">{`Item is ${row.reason}; this month keeps ${fmtMoney(row.from)} until you remove it`}</Text>
                  <AppButton label={`Remove from ${monthTitle(row.pid)}`} variant="outline" size="touch" onPress={() => removeFrom(row.pid)} disabled={busy} />
                </View>
              )}
            </View>
          ))}
          {error ? <Text className="text-xs text-red-600 dark:text-red-300">{error}</Text> : null}
          <View className="flex-row flex-wrap justify-end gap-2">
            <AppButton label="Back" variant="outline" size="touch" onPress={() => setPreview(null)} disabled={busy} />
            <AppButton label="Save year plan only" variant="outline" size="touch" onPress={() => apply(false)} disabled={busy} />
            {hasUpdates ? <AppButton label="Apply to drafts" size="touch" onPress={() => apply(true)} disabled={busy} textClassName="text-white" /> : null}
          </View>
        </View>
      ) : (
        <View className="gap-3">
          <View className="gap-1">
            <Text className="text-sm font-medium text-foreground dark:text-zinc-50">Title</Text>
            <AppInput
              ref={titleRef}
              className=""
              value={title}
              onChangeText={onTitleChange}
              onFocus={() => setTitleFocused(true)}
              onBlur={() => setTitleFocused(false)}
              onKeyPress={onTitleKey}
              placeholder="e.g. Residence card renewal"
              accessibilityLabel="Title"
              maxLength={80}
              testID="year-item-title"
              {...({
                role: 'combobox',
                'aria-expanded': matches.length > 0,
                'aria-controls': listId,
                'aria-autocomplete': 'list',
                'aria-activedescendant': activeIdx >= 0 && matches[activeIdx]?.id ? optionId(matches[activeIdx].id!) : undefined,
              } as object)}
            />
            {matches.length ? (
              <View
                nativeID={listId}
                testID="year-item-suggestions"
                accessibilityLabel="Matching annual costs"
                className="overflow-hidden rounded-xl border border-border bg-card dark:border-zinc-800 dark:bg-zinc-900"
                {...({ role: 'listbox' } as object)}
              >
                {matches.map((row, i) => {
                  const accountName = accounts.find((a) => a.id === row.defaultAccountId && !a.archived)?.name;
                  const groupLabel = GROUP_LABEL[row.group as RegularGroup] ?? row.group;
                  const detail = [fmtMoney(Number(row.amount || 0)), groupLabel, accountName, row.active === false ? 'Paused' : ''].filter(Boolean).join(' · ');
                  return (
                    <Pressable
                      key={row.id}
                      nativeID={optionId(row.id!)}
                      testID={`year-item-suggestion-${row.id}`}
                      onPress={() => pickAnnualCost(row)}
                      accessibilityLabel={`${row.name}, ${fmtMoney(Number(row.amount || 0))}, ${groupLabel}`}
                      className={`min-h-11 justify-center px-4 py-2 lg:min-h-9 ${i > 0 ? 'border-t border-border dark:border-zinc-800' : ''} ${i === activeIdx ? 'bg-secondary dark:bg-zinc-800' : ''}`}
                      {...({ role: 'option', 'aria-selected': i === activeIdx, onMouseDown: (e: { preventDefault?: () => void }) => e.preventDefault?.() } as object)}
                    >
                      <Text className="text-sm text-foreground dark:text-zinc-50" numberOfLines={1}>{row.name}</Text>
                      <Text className="text-xs text-muted-foreground dark:text-zinc-400" numberOfLines={1}>{detail}</Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}
            <Text role="status" aria-live="polite" style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', opacity: 0 }}>
              {matches.length ? `${matches.length} annual ${matches.length === 1 ? 'cost matches' : 'costs match'}` : ''}
            </Text>
            {annualCostId ? (
              <View className="flex-row flex-wrap items-center gap-2" testID="year-item-linked">
                <Text className="text-xs text-muted-foreground dark:text-zinc-400">
                  {linkedCost ? `Linked to annual cost: ${linkedCost.name}` : 'Linked annual cost not found'}
                </Text>
                <AppButton label="Unlink" variant="ghost" size="touch" onPress={unlink} testID="year-item-unlink" />
              </View>
            ) : null}
          </View>
          <View className="gap-1">
            <Text className="text-sm font-medium text-foreground dark:text-zinc-50">Due date</Text>
            <DatePickerField
              key={pickerKey}
              value={dueDate}
              onChange={(iso) => {
                setDueDate(iso);
                setError('');
              }}
              min={bounds.min}
              max={bounds.max}
              planYear={Number(bounds.min.slice(0, 4))}
              startExpanded={!item}
              describedBy={budgetLine ? 'year-item-budget-note' : undefined}
              testID="year-item-date"
            />
            {budgetLine}
          </View>
          <View className="gap-1">
            <Text className="text-sm font-medium text-foreground dark:text-zinc-50">Expected cost (optional)</Text>
            <AppInput
              className=""
              value={estimate}
              onChangeText={setEstimate}
              placeholder="Reminder only"
              keyboardType="decimal-pad"
              accessibilityLabel="Expected cost (optional)"
              testID="year-item-cost"
              {...({ 'aria-describedby': 'year-item-cost-help' } as object)}
            />
            <Text nativeID="year-item-cost-help" testID="year-item-cost-help" className="text-xs text-muted-foreground dark:text-zinc-400">
              A rough amount adds a planned expense to that month; leave it blank for a reminder only.
            </Text>
          </View>
          {estimate.trim() ? (
            <>
              {annualCostId ? null : (
              <View className="z-10 gap-1">
                <Text className="text-sm font-medium text-foreground dark:text-zinc-50">Category</Text>
                <DropdownField
                  value={categoryId}
                  options={[{ label: 'No category', value: '' }, ...expenses.filter((e) => e.id).map((e) => ({ label: e.name, value: e.id! }))]}
                  onChange={onCategory}
                  placeholder="No category"
                  menuStrategy="inline" triggerClassName="h-11 lg:h-9"
                  menuClassName="max-h-44"
                />
              </View>
              )}
              <View className="gap-1">
                <Text className="text-sm font-medium text-foreground dark:text-zinc-50">Group</Text>
                <DropdownField value={group} options={PLAN_GROUP_OPTIONS as any} onChange={(v) => { setGroupTouched(true); setGroup(v); }} menuStrategy="inline" triggerClassName="h-11 lg:h-9" />
              </View>
              <View className="gap-1">
                <Text className="text-sm font-medium text-foreground dark:text-zinc-50">Funding account (optional)</Text>
                <DropdownField value={accountId} options={accountOptions} onChange={setAccountId} placeholder="No account" menuStrategy="inline" triggerClassName="h-11 lg:h-9" menuClassName="max-h-44" />
                {category && !annualCostId && suggestion.accountId ? (
                  <Text className="text-xs text-muted-foreground">{`Default for ${category.name}: ${accounts.find((a) => a.id === suggestion.accountId)?.name ?? ''}`}</Text>
                ) : null}
              </View>
            </>
          ) : null}
          {item ? (
            <View className="gap-1">
              <Text className="text-xs text-muted-foreground">Status</Text>
              <DropdownField value={status} options={STATUS_OPTIONS} onChange={setStatus} menuStrategy="inline" triggerClassName="h-11 lg:h-9" />
            </View>
          ) : null}
          {error ? <Text className="text-xs text-red-600 dark:text-red-300">{error}</Text> : null}
          <View className="flex-row flex-wrap justify-end gap-2">
            <AppButton label="Cancel" variant="outline" size="touch" onPress={onClose} />
            <AppButton label={busy ? 'Saving…' : 'Save'} size="touch" onPress={save} disabled={busy} textClassName="text-white" />
          </View>
        </View>
      )}
    </AppModal>
  );
}
