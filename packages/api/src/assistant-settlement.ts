import type { AssistantCycle, AssistantLedgerEntry, AssistantPlan } from '@freedms/shared';
import { ApiError, conflict } from './errors.js';

export const DEFAULT_ASSISTANT_OVERAGE_CAP = 500;

// Keep spending separate from grants so Stripe top-ups and seat changes
// need no projection rewrite. Legacy spending is re-split at the current grant.
export const emptySpending = {usedCredits: 0, legacy: 0, allotment: 0, topUp: 0, adjustment: 0};
export type AssistantSpending = typeof emptySpending;

export function addSpending(previous: AssistantSpending, start: string, rows: AssistantLedgerEntry[]) {
  const spent = {...previous};
  for (const row of rows) {
    if (row.cycleStart !== start) continue;
    spent.usedCredits += row.credits;
    // A late refund is already in the receiving cycle's persistent grants.
    if (row.originalCycleStart && row.originalCycleStart !== start) continue;
    if (!row.funding) { spent.legacy += row.credits; continue; }
    spent.topUp += row.funding.topUp;
    spent.adjustment += row.funding.adjustment;
    spent.allotment += row.credits - row.funding.topUp - row.funding.adjustment;
  }
  return spent;
}

export function assistantBalances(cycle: AssistantCycle, ledger: AssistantLedgerEntry[]) {
  return remainingCredits(cycle, addSpending(emptySpending, cycle.cycleStart, ledger));
}

export function remainingCredits(cycle: AssistantCycle, spent: AssistantSpending) {
  const {usedCredits, legacy} = spent;
  let allotment = cycle.allotmentCredits - spent.allotment, topUp = cycle.topUpCredits - spent.topUp;
  const adjustment = (cycle.adjustmentCredits ?? 0) - spent.adjustment;
  // Pre-category ledger entries used allotment first, then purchased credits.
  const overflow = Math.max(0, legacy - cycle.allotmentCredits);
  allotment -= legacy - overflow;
  topUp -= overflow;
  return {cycle, usedCredits, allotment, topUp, adjustment, balanceCredits: allotment + topUp + adjustment};
}

export type AssistantBalances = ReturnType<typeof remainingCredits>;

export function assistantCarry({topUp, adjustment}: AssistantBalances) {
  return {topUpCredits: Math.max(0, topUp), adjustmentCredits: Math.max(0, adjustment)};
}

/** Allocate under the same version fence as the debit, including on conflict retries. */
export function settleAssistantEntries(entries: AssistantLedgerEntry[], cycle: AssistantCycle, plan: AssistantPlan, balances: AssistantBalances) {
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

// Keep the original ledger key for idempotency and reservation recovery.
// Only persistent funding was carried. Never consume it again if another
// turn has already spent it in the receiving cycle.
export function debitAssistantCarry(current: AssistantCycle, balances: AssistantBalances, rows: AssistantLedgerEntry[]) {
  let topUp = 0, adjustment = 0;
  for (const row of rows) {
    if (row.actionClass === 'refund') throw conflict(); // retry in the receiving cycle
    topUp += row.funding?.topUp ?? 0;
    adjustment += row.funding?.adjustment ?? 0;
  }
  if (!topUp && !adjustment) return;
  if (topUp > balances.topUp || adjustment > balances.adjustment)
    throw new ApiError(402, 'ASSISTANT_CREDITS_EXHAUSTED', 'The assistant credit pool is exhausted.');
  return {...current, version: current.version + 1, topUpCredits: current.topUpCredits - topUp,
    adjustmentCredits: (current.adjustmentCredits ?? 0) - adjustment};
}
