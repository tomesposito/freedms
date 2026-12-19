import type { AssistantCycle, AssistantLedgerEntry, AssistantPlan } from '@freedms/shared';
import { ApiError } from './errors.js';

export const DEFAULT_ASSISTANT_OVERAGE_CAP = 500;

export function assistantBalances(cycle: AssistantCycle, ledger: AssistantLedgerEntry[]) {
  let usedCredits = 0, legacy = 0, allotment = cycle.allotmentCredits;
  let topUp = cycle.topUpCredits, adjustment = cycle.adjustmentCredits ?? 0;
  for (const row of ledger) {
    if (row.cycleStart !== cycle.cycleStart) continue;
    usedCredits += row.credits;
    // A late refund is already in the receiving cycle's persistent grants.
    if (row.originalCycleStart && row.originalCycleStart !== cycle.cycleStart) continue;
    if (!row.funding) { legacy += row.credits; continue; }
    topUp -= row.funding.topUp;
    adjustment -= row.funding.adjustment;
    allotment -= row.credits - row.funding.topUp - row.funding.adjustment;
  }
  // Pre-category ledger entries used allotment first, then purchased credits.
  const overflow = Math.max(0, legacy - cycle.allotmentCredits);
  allotment -= legacy - overflow;
  topUp -= overflow;
  return {usedCredits, allotment, topUp, adjustment, balanceCredits: allotment + topUp + adjustment};
}

export function assistantCarry(cycle: AssistantCycle, ledger: AssistantLedgerEntry[]) {
  const {topUp, adjustment} = assistantBalances(cycle, ledger);
  return {topUpCredits: Math.max(0, topUp), adjustmentCredits: Math.max(0, adjustment)};
}

/** Allocate under the same version fence as the debit, including on conflict retries. */
export function settleAssistantEntries(entries: AssistantLedgerEntry[], cycle: AssistantCycle, plan: AssistantPlan, ledger: AssistantLedgerEntry[]) {
  const balances = assistantBalances(cycle, ledger);
  const debit = entries.reduce((sum, row) => sum + row.credits, 0);
  const overage = plan.overageEnabled && !plan.stripeSubscriptionId ? plan.overageCapCredits ?? DEFAULT_ASSISTANT_OVERAGE_CAP : 0;
  if (debit > balances.balanceCredits + overage)
    throw new ApiError(402, 'ASSISTANT_CREDITS_EXHAUSTED', 'The assistant credit pool is exhausted.');
  const updated = {...cycle, version: cycle.version + 1};
  const rows = entries.map(row => {
    if (row.actionClass === 'refund') {
      if (row.originalCycleStart && row.originalCycleStart !== cycle.cycleStart) {
        if (!row.funding || row.funding.topUp + row.funding.adjustment !== row.credits) throw new Error('Missing refund category');
        updated.topUpCredits -= row.funding.topUp;
        updated.adjustmentCredits = (updated.adjustmentCredits ?? 0) - row.funding.adjustment;
      }
      return row;
    }
    if (!row.credits) return row;
    const remainder = Math.max(0, row.credits - Math.max(0, balances.allotment));
    const topUp = Math.min(remainder, Math.max(0, balances.topUp));
    const adjustment = Math.min(remainder - topUp, balances.adjustment);
    balances.allotment -= row.credits - remainder;
    balances.topUp -= topUp;
    balances.adjustment -= adjustment;
    return {...row, funding: {topUp, adjustment}};
  });
  return {updated, rows};
}
