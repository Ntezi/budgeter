import { doc, onSnapshot } from 'firebase/firestore';
import { db } from '../firebase';
import { monthTitle } from '../rules/months';
import { scopedPeriodDocId, withWorkspaceWrite } from './scope';
import type { PeriodCreateOptions, PeriodCreateResult } from './periodCreateCore';
import { createPeriodWithAnnualCosts } from './yearPlanCore';
import { APP_CURRENCY } from './planLines';

export type { PeriodCreateResult };

/** Creates a blank DRAFT period once (transaction); an existing period is returned untouched. */
export async function createPeriodIfAbsent(
  userId: string,
  periodId: string,
  options?: Omit<PeriodCreateOptions, 'workspaceId'>
): Promise<PeriodCreateResult & { added: number }> {
  const { workspaceId } = withWorkspaceWrite({} as Record<string, never>);
  // BUDG-45/46: the month's year-plan items with an estimate land in the same transaction that creates it.
  const { created, status, added, overCap } = await createPeriodWithAnnualCosts(
    { firestore: db, userId, appCurrency: APP_CURRENCY, workspaceId, periodDocIdFor: scopedPeriodDocId },
    periodId,
    options?.title || monthTitle(periodId),
    { ...options, ...(workspaceId ? { workspaceId } : {}) }
  );
  if (overCap > 0) console.warn(`createPeriodIfAbsent: ${overCap} year-plan item(s) over the activation cap stay offered through Add`);
  return { created, status, added };
}

export type PeriodState = { exists: boolean; status: 'DRAFT' | 'DECIDED' | null };

/** Watches whether a period exists without ever creating it (viewing never creates, BUDG-1). */
export function watchPeriodState(userId: string, periodId: string, cb: (state: PeriodState) => void) {
  const ref = doc(db, 'users', userId, 'periods', scopedPeriodDocId(periodId));
  return onSnapshot(ref, (snap) => {
    if (!snap.exists()) {
      cb({ exists: false, status: null });
      return;
    }
    cb({ exists: true, status: snap.data()?.status === 'DECIDED' ? 'DECIDED' : 'DRAFT' });
  });
}
