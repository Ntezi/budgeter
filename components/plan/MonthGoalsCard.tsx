// BUDG-46 AC-4: the goals of this month (this year + month only), read-only in Month Plan; edited in Year plan.
import React, { useEffect, useState } from 'react';
import { Text } from 'react-native';
import { AppCard } from '@/components/ui/AppCard';
import { watchMonthOutline } from '@/lib/repo/yearPlan';

export function MonthGoalsCard({ uid, pid }: { uid: string; pid: string }) {
  const [state, setState] = useState<{ pid: string; notes: string } | null>(null);
  useEffect(() => {
    setState(null);
    return watchMonthOutline(uid, pid, (d) => setState({ pid, notes: d.notes }));
  }, [uid, pid]);
  const notes = state?.pid === pid ? state.notes : '';
  if (!notes.trim()) return null;
  return (
    <AppCard className="gap-1" testID="month-goals-card">
      <Text className="text-sm font-semibold text-foreground dark:text-zinc-50">What do you want to achieve this month?</Text>
      <Text selectable className="text-sm text-foreground dark:text-zinc-50" testID="month-goals-text">{notes}</Text>
      <Text className="text-xs text-muted-foreground dark:text-zinc-400">Edit it in Year plan.</Text>
    </AppCard>
  );
}
