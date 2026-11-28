// BUDG-2 Year view inside Plan: annual outline, upcoming dated items and planned expenses by
// funding month. Reads only; writes happen in YearItemForm (year items, outline) and in a
// month's draft (From your year plan). Existing components and classes only.
import { MaterialCommunityIcons } from '@expo/vector-icons';
import React, { useEffect, useMemo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { AppBadge } from '@/components/ui/AppBadge';
import { AppButton } from '@/components/ui/AppButton';
import { AppCard } from '@/components/ui/AppCard';
import { AppInput } from '@/components/ui/AppInput';
import { DropdownField } from '@/components/ui/DropdownField';
import { YearItemForm } from '@/components/plan/YearItemForm';
import { useSheet } from '@/components/patterns/AppSheet';
import { watchAccounts, type Account } from '@/lib/repo/accounts';
import { watchExpenses, type ExpenseItem } from '@/lib/repo/expenses';
import type { PeriodDoc } from '@/lib/repo/periods';
import { saveOutline, watchYearItems, watchYearLines, watchYearOutline, type YearItemRow } from '@/lib/repo/yearPlan';
import { fmtMoney } from '@/lib/format';
import { fromMinor } from '@/lib/money';
import { monthTitle } from '@/lib/rules/months';
import { budgetInOf, hasEstimate, expensesByBudgetMonth, statusOf, upcoming, yearTotals, type LinkedLine } from '@/lib/rules/yearPlan';

const UPCOMING_DAYS = 60;
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function localIso(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function dueLabel(iso: string) {
  const [y, m, d] = iso.split('-');
  return `${Number(d)} ${MONTHS_SHORT[Number(m) - 1] ?? m} ${y}`;
}

type Props = { uid: string; periods: (PeriodDoc & { id: string })[] };
const GOALS_MAX = 2000;
type Draft = { text: string; base: number };
type Status = { kind: 'saving' | 'saved' | 'error' | 'stale'; msg: string };
const COULD_NOT_SAVE = 'Could not save. Your text is still here. Try again.';

/** The yearly outline with its own Save button and status line. */
function NotesField(p: {
  idKey: string;
  a11yLabel: string;
  placeholder: string;
  saveLabel: string;
  value: string;
  loaded: boolean;
  dirty: boolean;
  status?: Status;
  onChange: (v: string) => void;
  onSave: () => void;
  onReload: () => void;
}) {
  const near = p.value.length >= GOALS_MAX - 100;
  const busy = p.status?.kind === 'saving';
  const stale = p.status?.kind === 'stale';
  return (
    <View className="gap-1">
      <AppInput
        value={p.loaded ? p.value : ''}
        onChangeText={p.onChange}
        editable={p.loaded}
        multiline
        maxLength={GOALS_MAX}
        placeholder={p.loaded ? p.placeholder : 'Loading…'}
        accessibilityLabel={p.a11yLabel}
        className="min-h-20 py-2 text-sm"
        testID={`notes-input-${p.idKey}`}
      />
      {near ? <Text className="text-xs text-muted-foreground dark:text-zinc-400">{`${p.value.length}/${GOALS_MAX}`}</Text> : null}
      <View className="flex-row flex-wrap items-center justify-end gap-2">
        {p.status && p.status.kind !== 'saving' ? (
          <Text
            role={p.status.kind === 'saved' ? 'status' : 'alert'}
            aria-live="polite"
            testID={`notes-status-${p.idKey}`}
            className={p.status.kind === 'saved' ? 'text-xs text-muted-foreground' : 'text-xs text-red-600 dark:text-red-300'}
          >
            {p.status.msg}
          </Text>
        ) : null}
        {stale ? <AppButton label="Reload" variant="ghost" size="touch" onPress={p.onReload} testID={`notes-reload-${p.idKey}`} /> : null}
        <AppButton label={busy ? 'Saving…' : p.saveLabel} variant="outline" size="touch" onPress={p.onSave} disabled={!p.dirty || busy || stale || !p.loaded} testID={`notes-save-${p.idKey}`} />
      </View>
    </View>
  );
}

export function YearPlanView({ uid, periods }: Props) {
  const router = useRouter();
  const today = localIso(new Date());
  const thisYear = new Date().getFullYear();
  const [year, setYear] = useState(thisYear);
  const [items, setItems] = useState<YearItemRow[]>([]);
  const [lines, setLines] = useState<LinkedLine[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [expenses, setExpenses] = useState<ExpenseItem[]>([]);
  const [outline, setOutline] = useState<{ year: number; notes: string; revision: number } | null>(null);
  // Keep one outline draft per year so switching years never mixes or drops text.
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [statuses, setStatuses] = useState<Record<string, Status | undefined>>({});
  // Same sheet rules as every other plan sheet: Escape from anywhere, Back closes it, focus returns to the trigger.
  const form = useSheet();
  const [editing, setEditing] = useState<YearItemRow | null>(null);

  useEffect(() => watchYearItems(uid, setItems), [uid]);
  useEffect(() => watchAccounts(uid, setAccounts, { includeArchived: true }), [uid]);
  useEffect(() => watchExpenses(uid, setExpenses), [uid]);
  useEffect(() => {
    setOutline(null);
    return watchYearOutline(uid, year, (notes, revision) => setOutline({ year, notes, revision }));
  }, [uid, year]);
  const linkKey = items.map((i) => `${i.id}:${(i.linkedPeriodIds ?? []).join(',')}`).join('|');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => watchYearLines(uid, items, setLines), [uid, linkKey]);

  const periodById = useMemo(() => Object.fromEntries(periods.map((p) => [p.id, p])), [periods]);
  const yearItems = useMemo(() => items.filter((i) => String(i.dueDate).startsWith(`${year}-`)), [items, year]);
  const byMonth = useMemo(() => expensesByBudgetMonth(items, year), [items, year]);
  const reminders = useMemo(() => yearItems.filter(item => !hasEstimate(item)), [yearItems]);
  const soon = useMemo(() => upcoming(items, today, UPCOMING_DAYS), [items, today]);
  const totals = useMemo(() => yearTotals(yearItems, lines), [yearItems, lines]);
  const [monthsOpen, setMonthsOpen] = useState(false);
  const [monthSelected, setMonthSelected] = useState<string | null>(null);
  const [remindersOpen, setRemindersOpen] = useState(false);
  const selectedExpenses = monthSelected ? byMonth[monthSelected] ?? [] : [];

  function editDraft(key: string, text: string, baseRevision: number) {
    setDrafts((d) => ({ ...d, [key]: { text, base: d[key]?.base ?? baseRevision } }));
    setStatuses((s) => ({ ...s, [key]: undefined }));
  }
  function dropDraft(key: string) {
    setDrafts((d) => {
      const n = { ...d };
      delete n[key];
      return n;
    });
    setStatuses((s) => ({ ...s, [key]: undefined }));
  }
  async function saveNotes(key: string, run: (d: Draft) => Promise<unknown>) {
    const d = drafts[key];
    if (!d) return;
    setStatuses((s) => ({ ...s, [key]: { kind: 'saving', msg: '' } }));
    try {
      await run(d);
      setDrafts((all) => {
        const n = { ...all };
        delete n[key];
        return n;
      });
      setStatuses((s) => ({ ...s, [key]: { kind: 'saved', msg: 'Saved' } }));
    } catch (e: unknown) {
      const code = (e as { code?: string } | null)?.code;
      setStatuses((s) => ({ ...s, [key]: code === 'STALE' ? { kind: 'stale', msg: e instanceof Error ? e.message : String(e) } : { kind: 'error', msg: COULD_NOT_SAVE } }));
    }
  }

  function openForm(item: YearItemRow | null, e?: unknown) {
    setEditing(item);
    form.show(e);
  }

  function whereBudgeted(item: YearItemRow) {
    if (!hasEstimate(item)) return { label: 'Date only', variant: 'outline' as const, pid: '' };
    const pid = budgetInOf(item);
    if ((item.linkedPeriodIds ?? []).includes(pid)) return { label: `In ${monthTitle(pid)} budget`, variant: 'success' as const, pid };
    return { label: `Budget in ${monthTitle(pid)}`, variant: 'warning' as const, pid };
  }

  function renderItem(item: YearItemRow, showOpen?: boolean) {
    const where = whereBudgeted(item);
    const period = where.pid ? periodById[where.pid] : undefined;
    const canAdd = showOpen && where.variant === 'warning' && period && (period.status ?? 'DRAFT') === 'DRAFT';
    const state = statusOf(item);
    return (
      <View key={item.id} className="gap-1 border-t border-border px-4 py-2.5 lg:px-3 lg:py-2 dark:border-zinc-800" testID={`year-item-${item.id}`}>
        <Pressable onPress={(e) => openForm(item, e)} accessibilityRole="button" accessibilityLabel={`Edit ${item.title}`} className="min-h-11 lg:min-h-9 justify-center">
          <View className="flex-row items-center gap-3">
            <Text className="min-w-0 flex-1 text-sm font-medium text-foreground dark:text-zinc-50" numberOfLines={1}>{item.title}</Text>
            <Text className="shrink-0 text-sm font-semibold text-foreground dark:text-zinc-50" style={{ fontVariant: ['tabular-nums'] }}>
              {hasEstimate(item) ? fmtMoney(fromMinor(item.estimateMinor!)) : '—'}
            </Text>
          </View>
          <Text className="text-xs text-muted-foreground dark:text-zinc-400">{`Due ${dueLabel(item.dueDate)}${state !== 'ACTIVE' ? ` · ${state.toLowerCase()}` : ''}`}</Text>
        </Pressable>
        <View className="flex-row flex-wrap items-center gap-2">
          <AppBadge label={where.label} variant={where.variant} />
          {item.annualCostId ? <AppBadge label="Linked" variant="secondary" /> : null}
          {canAdd ? (
            <AppButton label={`Open ${monthTitle(where.pid)}`} variant="ghost" size="touch" onPress={() => router.push(`/budgets/${where.pid}`)} />
          ) : null}
        </View>
      </View>
    );
  }

  const annualKey = `annual:${year}`;
  const annual = outline?.year === year ? outline : null;

  const yearOptions = [thisYear - 1, thisYear, thisYear + 1, thisYear + 2].map((y) => ({ label: String(y), value: String(y) }));

  return (
    <View className="gap-4" testID="year-plan-view">
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <View className="z-20 w-32">
          <DropdownField value={String(year)} options={yearOptions} onChange={(v) => { setYear(Number(v)); setMonthsOpen(false); setMonthSelected(null); setRemindersOpen(false); }} menuStrategy="inline" triggerClassName="h-11 lg:h-9" />
        </View>
        <AppButton label="Add dated item" size="touch" onPress={(e) => openForm(null, e)} />
      </View>

      <View className="gap-2">
        <Text className="px-1 text-sm font-semibold text-foreground dark:text-zinc-50">{`Upcoming · next ${UPCOMING_DAYS} days`}</Text>
        <View className="overflow-hidden rounded-xl border border-border bg-card dark:border-zinc-800 dark:bg-zinc-900">
          {soon.length ? soon.map((item) => renderItem(item, true)) : (
            <Text className="px-4 py-4 text-xs text-muted-foreground dark:text-zinc-400">Nothing due in the next {UPCOMING_DAYS} days.</Text>
          )}
        </View>
      </View>

      <View className="gap-2" testID="year-months">
        <Pressable accessibilityRole="button" aria-expanded={monthsOpen} testID="year-months-toggle" onPress={() => setMonthsOpen(!monthsOpen)} className="min-h-11 flex-row items-center gap-3 rounded-xl border border-border bg-card px-4 dark:border-zinc-800 dark:bg-zinc-900">
          <MaterialCommunityIcons name="calendar-month-outline" size={19} color="#717182" />
          <Text className="flex-1 text-sm font-semibold text-foreground dark:text-zinc-50">{`${year} expense calendar`}</Text>
          <MaterialCommunityIcons name={monthsOpen ? 'chevron-up' : 'chevron-down'} size={20} color="#717182" />
        </Pressable>
        {monthsOpen ? (
          <View className="gap-3 rounded-xl border border-border bg-card p-3 dark:border-zinc-800 dark:bg-zinc-900">
            {[0, 3, 6, 9].map(start => (
              <View className="flex-row gap-2" key={start}>
                {Object.entries(byMonth).slice(start, start + 3).map(([pid, rows], i) => {
                  const chosen = monthSelected === pid;
                  return (
                    <Pressable
                      key={pid}
                      testID={`year-month-${pid}`}
                      accessibilityRole="button"
                      accessibilityLabel={`${monthTitle(pid)}, ${rows.length} planned ${rows.length === 1 ? 'expense' : 'expenses'}`}
                      accessibilityState={{ selected: chosen }}
                      onPress={() => setMonthSelected(chosen ? null : pid)}
                      className={`min-h-11 min-w-0 flex-1 items-center justify-center rounded-md border px-1 py-1.5 ${chosen ? 'border-foreground bg-muted dark:border-zinc-400 dark:bg-zinc-800' : 'border-border dark:border-zinc-700'}`}
                    >
                      <Text className="text-sm font-medium text-foreground dark:text-zinc-50">{MONTHS_SHORT[start + i]}</Text>
                      {rows.length ? <Text className="text-xs text-muted-foreground dark:text-zinc-400">{rows.length}</Text> : null}
                    </Pressable>
                  );
                })}
              </View>
            ))}
            {monthSelected ? (
              <View className="overflow-hidden rounded-lg border border-border dark:border-zinc-800" testID="year-calendar-month-detail">
                <Text className="px-3 py-2 text-sm font-semibold text-foreground dark:text-zinc-50" accessibilityRole="header">{monthTitle(monthSelected)}</Text>
                {selectedExpenses.length ? selectedExpenses.map(item => renderItem(item, true)) : (
                  <Text className="px-3 pb-3 text-xs text-muted-foreground dark:text-zinc-400">No planned Year Plan expenses for this month.</Text>
                )}
              </View>
            ) : <Text className="text-xs text-muted-foreground dark:text-zinc-400">Choose a month to see its planned expenses.</Text>}
          </View>
        ) : null}
      </View>
      {reminders.length ? (
        <View className="overflow-hidden rounded-xl border border-border bg-card dark:border-zinc-800 dark:bg-zinc-900" testID="year-reminders">
          <Pressable accessibilityRole="button" aria-expanded={remindersOpen} onPress={() => setRemindersOpen(!remindersOpen)} className="min-h-11 flex-row items-center justify-between px-4">
            <Text className="text-sm font-semibold text-foreground dark:text-zinc-50">{`Date-only reminders (${reminders.length})`}</Text>
            <MaterialCommunityIcons name={remindersOpen ? 'chevron-up' : 'chevron-down'} size={20} color="#717182" />
          </Pressable>
          {remindersOpen ? reminders.map(item => renderItem(item)) : null}
        </View>
      ) : null}
      <AppCard className="gap-2">
        <Text className="text-sm font-semibold text-foreground dark:text-zinc-50">{`Outline ${year}`}</Text>
        <NotesField
          idKey={annualKey}
          a11yLabel={`Outline ${year}`}
          placeholder="Goals and big moments for this year"
          saveLabel="Save outline"
          value={drafts[annualKey]?.text ?? annual?.notes ?? ''}
          loaded={annual !== null}
          dirty={drafts[annualKey] !== undefined}
          status={statuses[annualKey]}
          onChange={(v) => editDraft(annualKey, v, annual?.revision ?? 0)}
          onSave={() => void saveNotes(annualKey, (d) => saveOutline(uid, year, d.text, d.base))}
          onReload={() => dropDraft(annualKey)}
        />
        <View className="mt-1 gap-1 border-t border-border pt-2 dark:border-zinc-800" testID="year-totals">
          <View className="flex-row items-center justify-between">
            <Text className="text-xs text-muted-foreground">Planned for the year</Text>
            <Text className="text-sm font-semibold text-foreground dark:text-zinc-50">{fmtMoney(fromMinor(totals.totalMinor))}</Text>
          </View>
          <Text className="text-xs text-muted-foreground">
            {`${fmtMoney(fromMinor(totals.inBudgetsMinor))} already in monthly budgets · ${fmtMoney(fromMinor(totals.estimatesMinor))} estimates not yet budgeted`}
          </Text>
        </View>
      </AppCard>

      <YearItemForm
        uid={uid}
        periods={periods}
        open={form.open}
        onClose={() => form.hide()}
        item={editing ? items.find((i) => i.id === editing.id) ?? editing : null}
        planYear={year}
        accounts={accounts}
        expenses={expenses}
      />
    </View>
  );
}
