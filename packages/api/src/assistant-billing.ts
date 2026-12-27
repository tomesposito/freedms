import { randomUUID } from 'node:crypto';
import { assistantTiers, type AssistantPlan, type AssistantCycle, type AssistantLedgerEntry, type AssistantTokenUsage, type PhotoBackgroundUsage, type AssistantWaitlistEntry, type Principal } from '@freedms/shared';
import type { TenantRepository } from './repository.js';
import type { AssistantEntitlement } from './assistant.js';
import { tools } from './mcp/tools.js';
import { object, onlyKeys, invalid } from './validation.js';
import { ApiError, conflict } from './errors.js';

import { assistantCarry, DEFAULT_ASSISTANT_OVERAGE_CAP } from './assistant-settlement.js';
export { DEFAULT_ASSISTANT_OVERAGE_CAP } from './assistant-settlement.js';
export const DEFAULT_ASSISTANT_CREDIT_CAP = 25;
export const PHOTO_PRICE = {actionClass: 'photo', credits: 3} as const;
// Well beyond the 45s turn budget including the 5s settlement reserve.
export const SITE_CHAT_RESERVATION_EXPIRY_MS = 10 * 60_000;
export const ANSWER_PRICE = {actionClass: 'answer', credits: 1} as const;
export const zeroUsage: AssistantTokenUsage = {inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0};
export function priceForTool(name: string) {
  const tool = tools.find(tool => tool.name === name);
  return tool ? {actionClass: tool.method === 'GET' ? 'read' as const : 'write' as const, credits: tool.method === 'GET' ? 1 : 2} : undefined;
}
/** Calendar dates in UTC; every anniversary uses the ORIGINAL anchor day. */
export function assistantCycleDates(anchor: string, date: Date) {
  const origin = new Date(anchor);
  if (!Number.isFinite(origin.getTime()) || !Number.isFinite(date.getTime())) throw new Error('Invalid cycle date');
  const anniversary = (offset: number) => {
    const month = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset, 1));
    const last = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 0)).getUTCDate();
    return new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth(), Math.min(origin.getUTCDate(), last)));
  };
  const offset = date < anniversary(0) ? -1 : 0;
  return {cycleStart: anniversary(offset).toISOString().slice(0, 10), cycleEnd: anniversary(offset + 1).toISOString().slice(0, 10)};
}
export function proratedAssistantCredits(credits: number, added: number, cycleStart: string, cycleEnd: string, today: Date) {
  const days = (Date.parse(cycleEnd) - Date.parse(cycleStart)) / 86400000;
  const remaining = Math.max(0, Math.min(days, (Date.parse(cycleEnd) - Date.parse(today.toISOString().slice(0, 10))) / 86400000));
  return added * Math.floor(credits * remaining / days);
}
type Actor = Pick<Principal, 'tenantId' | 'userId' | 'role'>;
export interface AssistantMeter {
  /** The exact ledger cycle key this meter's charges land in (#286):
   * the pool snapshot the meter debits against, refreshed by beforeWrite. */
  cycleStart?: () => string;
  stop(price: {credits: number}): string | undefined;
  beforeWrite(price: {credits: number}): Promise<string | undefined>;
  reserve?(action: string, price: {actionClass: 'answer'; credits: number}): Promise<string | undefined>;
  releaseReservation?(): Promise<void>;
  noteDelivered?(signal?: AbortSignal): Promise<void>;
  noteRefundOwed?(): Promise<void>;
  charge(action: string, price: Pick<AssistantLedgerEntry, 'actionClass' | 'credits'>, usage?: AssistantTokenUsage, photoBackgroundUsage?: PhotoBackgroundUsage, entryId?: string): Promise<string | undefined>;
  recordUsage?(usage: AssistantTokenUsage, photoBackgroundUsage?: PhotoBackgroundUsage): Promise<void>;
  finish(): Promise<number>;
}
export class AssistantBilling implements AssistantEntitlement {
  private previousCycleStart?: string;
  constructor(private repository: TenantRepository, private now: () => Date, private seedLocalPlan = false) {}
  private async plan(actor: Actor) {
    let plan = await this.repository.assistantPlan();
    if (!plan && this.seedLocalPlan) {
      plan = {id: 'assistant-plan', tenantId: actor.tenantId, tier: 'assistant', status: 'active', cycleAnchor: this.now().toISOString(),
        disabled: false, overageEnabled: false, overageCapCredits: DEFAULT_ASSISTANT_OVERAGE_CAP, perRequestCreditCap: DEFAULT_ASSISTANT_CREDIT_CAP, version: 1};
      await this.repository.saveAssistantPlan(plan, 0, {id: randomUUID(), tenantId: actor.tenantId, actorId: actor.userId,
        aggregateId: plan.id, aggregateVersion: 1, type: 'assistant-plan.updated', occurredAt: this.now().toISOString(), deliveryStatus: 'pending'});
    }
    return plan ? {...plan, ...(plan.stripeSubscriptionId ? {overageEnabled: false} : {}), overageCapCredits: plan.overageCapCredits ?? DEFAULT_ASSISTANT_OVERAGE_CAP} : undefined;
  }
  private async ensureCycle(plan: AssistantPlan): Promise<AssistantCycle> {
    if (plan.stripeSubscriptionId) {
      const paid = plan.paidPeriodStart ? await this.repository.assistantCycle(plan.paidPeriodStart) : undefined;
      if (!paid) throw new ApiError(503, 'BILLING_PENDING', 'Waiting for payment confirmation.');
      return paid;
    }
    const date = this.now(), dates = assistantCycleDates(plan.cycleAnchor, date);
    const count = (await this.repository.workspaceUsers()).filter(row => row.membership.active).length;
    const credits = assistantTiers[plan.tier].creditsPerUser;
    let cycle = await this.repository.assistantCycle(dates.cycleStart);
    for (let attempt = 0; !cycle; attempt++) {
      // A local plan may skip months. Recompute carry if any spending landed
      // after we read the previous version, or another rollover won.
      const previous = await this.repository.latestAssistantCycle();
      if (previous && previous.cycleStart >= dates.cycleStart) {
        cycle = await this.repository.assistantCycle(dates.cycleStart);
        if (!cycle) throw conflict();
        break;
      }
      const carry = previous && (previous.adjustmentCredits || previous.topUpCredits)
        ? assistantCarry(await this.repository.assistantBalances(previous)) : {topUpCredits: 0};
      const next = {id: dates.cycleStart, tenantId: plan.tenantId, ...dates, billedUserCount: count, allotmentCredits: count * credits, ...carry, version: 1};
      try {
        await this.repository.saveAssistantCycle(next, 0, previous);
        this.previousCycleStart = previous?.cycleStart;
        return next;
      } catch (error) {
        if (!(error instanceof ApiError) || error.code !== 'CONFLICT' || attempt >= 4) throw error;
        cycle = await this.repository.assistantCycle(dates.cycleStart);
      }
    }
    if (count > cycle.billedUserCount) {
      const expected = cycle.version;
      cycle = {...cycle, billedUserCount: count, version: expected + 1,
        allotmentCredits: cycle.allotmentCredits + proratedAssistantCredits(credits, count - cycle.billedUserCount, cycle.cycleStart, cycle.cycleEnd, date)};
      await this.repository.saveAssistantCycle(cycle, expected);
    }
    return cycle;
  }
  private async snapshot(actor: Actor) {
    const plan = await this.plan(actor);
    if (!plan) throw new ApiError(402, 'ASSISTANT_PLAN_REQUIRED', 'An AI assistant plan is required.');
    // A renewal refund can change grants between ensureCycle and the spending read.
    const {cycle, usedCredits, balanceCredits} = await this.repository.assistantBalances(await this.ensureCycle(plan));
    return {plan, cycle, pool: {tier: plan.tier, status: this.effectiveStatus(plan), disabled: plan.disabled, overageEnabled: plan.overageEnabled,
      overageCapCredits: plan.overageCapCredits, perRequestCreditCap: plan.perRequestCreditCap, cycleStart: cycle.cycleStart, cycleEnd: cycle.cycleEnd,
      allotmentCredits: cycle.allotmentCredits, topUpCredits: cycle.topUpCredits, adjustmentCredits: cycle.adjustmentCredits ?? 0, usedCredits, balanceCredits,
      overageCreditsUsed: Math.max(0, -balanceCredits)}};
  }
  async pool(actor: Actor) { return (await this.snapshot(actor)).pool; }
  private effectiveStatus(plan: AssistantPlan) {
    if (plan.accessUntil && this.now().getTime() >= Date.parse(plan.accessUntil)) return 'cancelled' as const;
    if (plan.status === 'cancelled' && plan.accessUntil && this.now().getTime() < Date.parse(plan.accessUntil)) return 'active' as const;
    if (plan.stripeSubscriptionId && (!plan.paidPeriodEnd || this.now().getTime() >= Date.parse(plan.paidPeriodEnd))) return 'past_due' as const;
    return plan.status;
  }
  async status(actor: Actor) {
    const plan = await this.plan(actor);
    if (!plan) return {status: 'no-plan' as const, plan};
    if (plan.billingHold) return {status: 'billing-review' as const, plan};
    if (plan.stripeSubscriptionId && !(plan.licensedUserIds ?? []).includes(actor.userId)) return {status: 'unassigned' as const, plan};
    if (plan.disabled) return {status: 'disabled' as const, plan};
    if (this.effectiveStatus(plan) === 'past_due') return {status: 'past-due' as const, plan};
    if (this.effectiveStatus(plan) !== 'active') return {status: 'no-plan' as const, plan};
    const pool = await this.pool(actor);
    return {status: pool.balanceCredits <= 0 && (!plan.overageEnabled || pool.overageCreditsUsed >= plan.overageCapCredits) ? 'exhausted' as const : 'ok' as const, plan, pool};
  }
  async check(actor: Actor) { return (await this.status(actor)).status === 'ok'; }
  async requireEntitlement(actor: Actor) {
    const result = await this.status(actor);
    if (result.status === 'unassigned') throw new ApiError(403, 'ASSISTANT_UNASSIGNED', 'Ask your administrator to assign you AI access.');
    if (result.status === 'billing-review') throw new ApiError(402, 'ASSISTANT_BILLING_REVIEW', 'AI access is paused while a refund or dispute is reviewed. Contact support.');
    if (result.status === 'past-due') throw new ApiError(402, 'ASSISTANT_PAST_DUE', 'Payment is past due. Update billing in Account → AI assistant.');
    if (result.status === 'no-plan') throw new ApiError(402, 'ASSISTANT_PLAN_REQUIRED', 'An AI assistant plan is required.');
    if (result.status === 'disabled') throw new ApiError(403, 'ASSISTANT_DISABLED', 'The AI assistant is disabled for this workspace.');
    if (result.status === 'exhausted') throw new ApiError(402, 'ASSISTANT_CREDITS_EXHAUSTED', 'The AI assistant credit pool is exhausted.');
    return result.pool!;
  }
  async meter(actor: Actor): Promise<AssistantMeter> {
    await this.requireEntitlement(actor);
    const {pool} = await this.snapshot(actor);
    return this.buildMeter(actor, pool, () => this.requireEntitlement(actor));
  }
  /** #207: the pool a website shopper chat may draw on, or undefined when the
   * chat must stay hidden. Shopper chats are the dealer's cost on the tenant
   * pool — there is no signed-in shopper seat to license — so this checks the
   * plan itself (active, not disabled, no billing hold) and the pool balance,
   * never per-user assignment. */
  private async siteChatPool(actor: Actor) {
    const plan = await this.plan(actor);
    if (!plan || plan.disabled || plan.billingHold || this.effectiveStatus(plan) !== 'active') return undefined;
    const {pool} = await this.snapshot(actor);
    return pool.balanceCredits + (pool.overageEnabled ? pool.overageCapCredits : 0) >= ANSWER_PRICE.credits ? pool : undefined;
  }
  /** #284: commit one ledger entry with the lost-ack dedupe the ledger
   * already carries: retry conflicts and unconfirmed reservations, with the same id, against the
   * entry's own cycle; an entry found durable by id counts as committed. */
  private async commitEntry(actor: Actor, entry: AssistantLedgerEntry, legacyRefund = false): Promise<boolean> {
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        const plan = await this.plan(actor);
        const cycle = await this.repository.assistantCycle(entry.cycleStart);
        if (!plan || !cycle) throw new Error('Billing state unavailable');
        try {
          await this.repository.commitAssistantLedger([entry], cycle, plan.version, legacyRefund);
        } catch (error) {
          // #325: the answer and its recovery pointer share one transaction.
          // Retry the same id on ambiguity. If confirmation never arrives,
          // withhold inference: even a late commit carries its own recovery record.
          if (entry.action === 'website-chat-answer' && entry.actionClass === 'answer') {
            const pending = await this.repository.pendingAssistantReservations().catch(() => []);
            if (pending.some(row => row.id === entry.id && row.cycleStart === entry.cycleStart)) return true;
            continue;
          }
          // A lost acknowledgement may mean the entry is already durable.
          if (!await this.repository.assistantLedgerEntry(entry.cycleStart, entry.id)) {
            if (!(error instanceof ApiError) || error.code !== 'CONFLICT' || attempt === 4) throw error;
            // Rollover can win after release/recovery chose a receiving cycle.
            // The same pending pointer still gates the cross-cycle refund.
            if (!plan.stripeSubscriptionId && entry.actionClass === 'refund' && entry.funding) {
              const latest = await this.repository.latestAssistantCycle();
              if (latest && latest.cycleStart > entry.cycleStart)
                entry = {...entry, cycleStart: latest.cycleStart,
                  funding: {topUp: entry.funding.topUp, adjustment: entry.credits - entry.funding.topUp}};
            }
            continue;
          }
        }
        return true;
      }
    } catch { return false; }
    return false;
  }
  private async currentCycleFor(actor: Actor) {
    const plan = await this.plan(actor);
    if (!plan || (plan.stripeSubscriptionId && plan.paidPeriodEnd && this.now().getTime() >= Date.parse(plan.paidPeriodEnd))) return undefined;
    return {plan, cycleStart: (await this.ensureCycle(plan)).cycleStart};
  }
  private async reservationHistory(start: string, id: string) {
    const rows = await Promise.all([id, id + '-refund'].map(key =>
      this.repository.assistantLedgerEntry(start, key)));
    return new Map(rows.flatMap(row => row ? [[row.id, row] as const] : []));
  }
  /** Only a successful original-ledger read can establish both nonpayment and funding. */
  private async settleRefund(actor: Actor, reservationId: string, originalCycleStart: string, current: string,
    original: Map<string, AssistantLedgerEntry>, legacyFunding?: AssistantLedgerEntry['funding']): Promise<boolean> {
    const id = reservationId + '-refund';
    if (original.has(id)) return true;
    const reservation = original.get(reservationId);
    const source = reservation?.funding ?? legacyFunding;
    if (!source || reservation?.actionClass !== 'answer') return false;
    const {topUp, adjustment} = source;
    // Closed allotments become persistent adjustments. Purchased credits stay purchased.
    const restoredAdjustment = current === originalCycleStart ? adjustment : reservation.credits - topUp;
    const funding = {topUp: 0 - topUp, adjustment: 0 - restoredAdjustment};
    return this.commitEntry(actor, {...reservation, id, reservationId, originalCycleStart, cycleStart: current,
      action: 'website-chat-answer-refund', actionClass: 'refund', credits: -reservation.credits,
      funding, ...zeroUsage, createdAt: this.now().toISOString()}, !reservation.funding);
  }
  // #324: only a resolved atomic append or a positive read-back confirms the
  // marker. A duplicate can mean an earlier attempt lost its acknowledgement.
  private async appendReservationMarker(entry: AssistantLedgerEntry, outcome: 'refund-pending' | 'delivered', failedConfirmation = false): Promise<boolean> {
    const id = entry.id + '-' + outcome;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.repository.appendAssistantLedger({id, tenantId: entry.tenantId, actorId: entry.actorId,
          action: 'website-chat-answer-' + outcome, actionClass: 'usage', credits: 0, ...zeroUsage,
          cycleStart: entry.cycleStart, createdAt: this.now().toISOString()}, failedConfirmation);
        return true;
      } catch {
        if (outcome === 'refund-pending') {
          const pending = await this.repository.pendingAssistantRefunds().catch(() => []);
          if (pending.some(row => row.id === id)) return true;
        }
        if (await this.repository.assistantLedgerEntry(entry.cycleStart, id).catch(() => undefined)) return true;
      }
    }
    return false;
  }
  private async reconcilePendingRefunds(actor: Actor, current: string, plan: AssistantPlan): Promise<void> {
    const previous = this.previousCycleStart;
    this.previousCycleStart = undefined;
    const refunds = await this.repository.pendingAssistantRefunds().catch(() => []);
    // A pointer settles one reservation. Its cycle may also contain unindexed refunds.
    const refunded = new Set<string>();
    const owed = new Set(refunds.map(marker => marker.id.slice(0, -'-refund-pending'.length)));
    for (const marker of refunds) {
      const id = marker.id.slice(0, -'-refund-pending'.length);
      const original = await this.reservationHistory(marker.cycleStart, id).catch(() => undefined);
      if (original && await this.settleRefund(actor, id, marker.cycleStart, current, original, marker.legacyFunding))
        refunded.add(id);
    }
    const cutoff = this.now().getTime() - SITE_CHAT_RESERVATION_EXPIRY_MS;
    for (const entry of await this.repository.pendingAssistantReservations()) {
      const {id, cycleStart} = entry;
      if (Date.parse(entry.createdAt) >= cutoff || owed.has(id)) continue;
      const original = await this.reservationHistory(cycleStart, id).catch(() => undefined);
      if (!original) continue;
      if (original.has(id + '-refund')) {
        await this.repository.clearAssistantReservation(id);
      } else if (original.has(id) && await this.appendReservationMarker(entry, 'refund-pending')) {
        await this.settleRefund(actor, id, cycleStart, current, original);
      }
    }

    // Only inspect the current, preceding calendar and last active cycles.
    const starts = new Set([current]);
    if (!plan.stripeSubscriptionId) starts.add(assistantCycleDates(plan.cycleAnchor, new Date(Date.parse(current) - 1)).cycleStart);
    if (previous) starts.add(previous);
    for (const start of starts) await this.reconcileLegacyRefunds(actor, start, current, refunded);
  }
  private async reconcileLegacyRefunds(actor: Actor, start: string, current: string, refunded: Set<string>) {
    const rows = await this.repository.assistantLedger(start).catch(() => undefined);
    if (!rows) return;
    // Read the receiving cycle first so a paid renewal never needs another import attempt.
    if (start === current) {
      for (const row of rows) if (row.actionClass === 'refund' && row.reservationId) refunded.add(row.reservationId);
    }
    const original = new Map(rows.map(row => [row.id, row]));
    const pending = new Map<string, AssistantLedgerEntry>();
    for (const marker of rows) {
      if (marker.action !== 'website-chat-answer-refund-pending' || !marker.id.endsWith('-refund-pending')) continue;
      const id = marker.id.slice(0, -'-refund-pending'.length);
      const reservation = original.get(id);
      if (reservation?.action !== 'website-chat-answer' || reservation.actionClass !== 'answer' || reservation.funding ||
          refunded.has(id) || original.has(id + '-refund') || original.has(id + '-delivered')) continue;
      pending.set(id, marker);
    }
    if (!pending.size) return;
    const cycle = await this.repository.assistantCycle(start).catch(() => undefined);
    if (!cycle) return;
    // Replay only pre-category spending. Each debit owns its increase in overflow.
    let legacy = 0;
    for (const row of rows.filter(row => !row.funding).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))) {
      legacy += row.credits;
      const marker = pending.get(row.id);
      if (!marker) continue;
      const topUp = Math.min(row.credits, Math.max(0, legacy - cycle.allotmentCredits));
      const legacyFunding = {topUp, adjustment: 0};
      if (await this.repository.importPendingAssistantRefund({...marker, legacyFunding}).catch(() => false))
        await this.settleRefund(actor, row.id, start, current, original, legacyFunding);
    }
  }
  /** #286: did a ledger entry with this exact id land? Callers that charge
   * with a deterministic entry id (website-copy draft settlement) use this
   * to reconcile an ambiguous charge outcome against the ledger instead of
   * assuming it. Checks the current cycle and the cycle containing `at`
   * (a stranded entry may sit in the cycle that was current when it was
   * attempted). Returns undefined when the outcome cannot be established
   * (no plan, or a ledger read failed) — never a guess. */
  async entryLanded(actor: Actor, entryId: string, at: Date, cycleStart?: string): Promise<boolean | undefined> {
    const plan = await this.plan(actor).catch(() => undefined);
    if (!plan) return undefined;
    const starts = new Set<string>();
    // The exact cycle key recorded on the claim at charge time comes
    // first: Stripe cycles key their ledgers by full ISO timestamps, so
    // a reconstructed date-only key would miss the real ledger.
    if (cycleStart) starts.add(cycleStart);
    const current = await this.ensureCycle(plan).catch(() => undefined);
    if (current) starts.add(current.cycleStart);
    if (plan.paidPeriodStart) starts.add(plan.paidPeriodStart);
    starts.add(assistantCycleDates(plan.cycleAnchor, at).cycleStart);
    for (const cycleStart of starts) {
      try {
        if (await this.repository.assistantLedgerEntry(cycleStart, entryId)) return true;
      } catch { return undefined; }
    }
    return false;
  }
  async siteChatMeter(actor: Actor): Promise<AssistantMeter | undefined> {
    // Reconcile before the eligibility check: a pool emptied by an
    // unrefunded debit is exactly the one whose refund must land first.
    const current = await this.currentCycleFor(actor).catch(() => undefined);
    if (current) await this.reconcilePendingRefunds(actor, current.cycleStart, current.plan).catch(() => { /* Never block the chat on reconciliation. */ });
    const pool = await this.siteChatPool(actor);
    if (!pool) return undefined;
    return this.buildMeter(actor, pool, async () => {
      const refreshed = await this.siteChatPool(actor);
      if (!refreshed) throw new ApiError(402, 'ASSISTANT_CREDITS_EXHAUSTED', 'The AI assistant credit pool is exhausted.');
      return refreshed;
    });
  }
  private buildMeter(actor: Actor, initialPool: Awaited<ReturnType<AssistantBilling['snapshot']>>['pool'], refreshPool: () => Promise<Awaited<ReturnType<AssistantBilling['snapshot']>>['pool']>): AssistantMeter {
    let pool = initialPool;
    let total = 0;
    const stop = (price: {credits: number}) => total + price.credits > pool.perRequestCreditCap
      ? 'The assistant hit the credit cap for this message. Please send another message to continue.'
      : pool.balanceCredits + (pool.overageEnabled ? pool.overageCapCredits : 0) < price.credits
        ? pool.overageEnabled ? 'The assistant reached the monthly overage cap. Raise the cap or wait for the next cycle to continue.' : 'The assistant credit pool is exhausted. Add credits or wait for the next cycle to continue.' : undefined;
    let reservation: AssistantLedgerEntry | undefined;
    let reserving = false;
    let releasing: Promise<void> | undefined;
    let markerWritten = false;
    let failedConfirmation = false;
    const entryFor = (action: string, price: Pick<AssistantLedgerEntry, 'actionClass' | 'credits'>,
      usage = zeroUsage, photoBackgroundUsage?: PhotoBackgroundUsage, entryId?: string): AssistantLedgerEntry => ({
      id: entryId ?? randomUUID(), tenantId: actor.tenantId, actorId: actor.userId, action, ...price, ...usage,
      ...(photoBackgroundUsage ? {photoBackgroundUsage} : {}), cycleStart: pool.cycleStart, createdAt: this.now().toISOString(),
    });
    const commit = async (entry: AssistantLedgerEntry): Promise<boolean> => {
      if (!await this.commitEntry(actor, entry)) return false;
      total += entry.credits; pool.balanceCredits -= entry.credits;
      return true;
    };
    const ensureMarker = async () => {
      if (reservation && !markerWritten) markerWritten = await this.appendReservationMarker(reservation, 'refund-pending', failedConfirmation);
    };
    const withheld = 'The assistant could not settle the answer charge. The answer has been withheld.';
    const meter: AssistantMeter = {
      cycleStart: () => pool.cycleStart,
      // Reads use the last balance, reduced after each settlement. Writes refresh the fence.
      stop,
      beforeWrite: async price => {
        try { pool = await refreshPool(); }
        catch (error) {
          if (error instanceof ApiError && [402, 403].includes(error.status)) return error.message;
          return 'The assistant could not verify access. No further actions ran.';
        }
        return stop(price);
      },
      charge: async (action, price, usage, photoBackgroundUsage, entryId) => {
        if (await commit(entryFor(action, price, usage, photoBackgroundUsage, entryId))) return;
        return action === 'answer'
          ? withheld
          : `The action ${action} DID execute successfully, but its credit settlement could not be confirmed. No further actions ran. Review the completed action before retrying.`;
      },
      reserve: async (action, price) => {
        if (reserving || reservation) return withheld;
        reserving = true;
        try {
          const blocked = await meter.beforeWrite(price);
          if (blocked) return blocked;
          const entry = entryFor(action, price);
          if (!await commit(entry)) return withheld;
          reservation = entry;
          markerWritten = false;
          failedConfirmation = false;
        } finally { reserving = false; }
      },
      noteDelivered: async signal => {
        const entry = reservation;
        if (!entry) return;
        // #352: the delivery append is provisional. Keep expiry recovery live
        // until the caller has evidence of the write and still has time to reply.
        if (!await this.appendReservationMarker(entry, 'delivered')) throw new Error('Unconfirmed chat delivery');
        signal?.throwIfAborted();
        const onTimeout = () => { failedConfirmation = true; };
        signal?.addEventListener('abort', onTimeout, {once: true});
        try {
          await this.repository.confirmAssistantDelivery(entry.id);
          signal?.throwIfAborted();
          reservation = undefined;
        } catch (error) {
          failedConfirmation = true;
          throw error;
        } finally { signal?.removeEventListener('abort', onTimeout); }
      },
      noteRefundOwed: async () => { await ensureMarker(); },
      releaseReservation: async () => {
        const entry = reservation;
        if (!entry) return;
        // Concurrent releases share one attempt, so the in-memory total
        // is adjusted once even though the ledger dedupes by id anyway.
        if (releasing) return releasing;
        releasing = (async () => {
          let settled = false;
          try {
            await ensureMarker();
            const current = (await this.currentCycleFor(actor))?.cycleStart;
            if (current) {
              const original = await this.reservationHistory(entry.cycleStart, entry.id);
              settled = await this.settleRefund(actor, entry.id, entry.cycleStart, current, original);
              if (settled) {
                total -= entry.credits;
                pool.balanceCredits += entry.credits;
                reservation = undefined;
              }
            }
          } catch { /* Keep the reservation and durable marker for another attempt. */ }
          // Confirm the marker for immediate recovery without waiting for expiry.
          if (!settled) await ensureMarker();
        })().finally(() => { releasing = undefined; });
        return releasing;
      },
      recordUsage: async (usage, photoBackgroundUsage) => {
        if (photoBackgroundUsage || Object.values(usage).some(tokens => tokens !== 0))
          await meter.charge('provider-usage', {actionClass: 'usage', credits: 0}, usage, photoBackgroundUsage);
      },
      finish: async () => total,
    };
    return meter;
  }

  async admin(actor: Actor, waitingListOnly = false) {
    const plan = waitingListOnly ? undefined : await this.plan(actor);
    const users = waitingListOnly ? [] : (await this.repository.workspaceUsers()).filter(row => row.membership.active).map(row => ({userId: row.user.id, name: row.user.name, assigned: (plan?.licensedUserIds ?? []).includes(row.user.id)}));
    if (!plan) {
      const entry = await this.repository.assistantWaitlist();
      const waitlist = entry ? {tier: entry.tier, tierName: assistantTiers[entry.tier].name,
        pricePerUserCents: assistantTiers[entry.tier].pricePerUserCents, creditsPerUser: assistantTiers[entry.tier].creditsPerUser,
        requestedAt: entry.requestedAt, requestedByName: entry.requestedByName} : null;
      return {plan: null, users, waitlist};
    }
    const {cycle, pool, usage} = await this.usageSnapshot(actor);
    const tier = assistantTiers[plan.tier];
    return {users, waitlist: null, billingHold: plan.billingHold, plan: {tier: plan.tier, tierName: tier.name, pricePerUserCents: tier.pricePerUserCents,
      creditsPerUser: tier.creditsPerUser, billedUserCount: plan.paidSeats ?? cycle.billedUserCount,
      monthlyTotalCents: tier.pricePerUserCents * (plan.paidSeats ?? cycle.billedUserCount), renewalDate: cycle.cycleEnd, status: this.effectiveStatus(plan), accessUntil: plan.accessUntil},
      pool, usage: usage.byUser,
      controls: {disabled: plan.disabled, overageEnabled: plan.overageEnabled,
        overageCapCredits: plan.overageCapCredits, perRequestCreditCap: plan.perRequestCreditCap}};
  }
  /** Joining the waiting list grants nothing: it records which plan the workspace wants for when paid plans open. */
  async joinWaitlist(actor: Actor, input: unknown, waitingListOnly = false) {
    const body = object(input);
    onlyKeys(body, ['tier']);
    if (typeof body.tier !== 'string' || !Object.hasOwn(assistantTiers, body.tier)) throw invalid('Choose a valid plan.');
    if (!waitingListOnly && await this.plan(actor)) throw new ApiError(409, 'ASSISTANT_WAITLIST_UNAVAILABLE', 'This workspace already has an AI assistant plan.');
    const me = (await this.repository.workspaceUsers()).find(row => row.membership.userId === actor.userId);
    const existing = await this.repository.assistantWaitlist();
    const record: AssistantWaitlistEntry = {id: 'assistant-waitlist', tenantId: actor.tenantId, tier: body.tier as keyof typeof assistantTiers,
      requestedById: actor.userId, requestedByName: me?.user.name ?? actor.userId, requestedByEmail: me?.user.email ?? '',
      requestedAt: this.now().toISOString(), version: (existing?.version ?? 0) + 1};
    await this.repository.saveAssistantWaitlist(record, existing?.version ?? 0, {id: randomUUID(), tenantId: actor.tenantId,
      actorId: actor.userId, aggregateId: record.id, aggregateVersion: record.version, type: 'assistant-waitlist.updated',
      occurredAt: this.now().toISOString(), deliveryStatus: 'pending'});
    return this.admin(actor, waitingListOnly);
  }
  async leaveWaitlist(actor: Actor, waitingListOnly = false) {
    const existing = await this.repository.assistantWaitlist();
    if (existing) await this.repository.deleteAssistantWaitlist(existing.version, {id: randomUUID(), tenantId: actor.tenantId,
      actorId: actor.userId, aggregateId: existing.id, aggregateVersion: existing.version + 1, type: 'assistant-waitlist.removed',
      occurredAt: this.now().toISOString(), deliveryStatus: 'pending'});
    return this.admin(actor, waitingListOnly);
  }
  async updateSettings(actor: Actor, input: unknown) {
    const body = object(input);
    onlyKeys(body, ['disabled', 'overageEnabled', 'overageCapCredits', 'perRequestCreditCap']);
    for (const key of ['disabled', 'overageEnabled']) {
      if (key in body && typeof body[key] !== 'boolean') throw invalid(`${key} must be a boolean.`);
    }
    for (const [key, min, max] of [['overageCapCredits', 0, 100000], ['perRequestCreditCap', 1, 1000]] as const) {
      if (key in body && (typeof body[key] !== 'number' || !Number.isInteger(body[key]) || body[key] < min || body[key] > max))
        throw invalid(`${key} must be an integer from ${min} to ${max}.`);
    }
    const plan = await this.plan(actor);
    if (!plan) throw new ApiError(402, 'ASSISTANT_PLAN_REQUIRED', 'An AI assistant plan is required.');
    if (plan.stripeSubscriptionId && body.overageEnabled === true) throw invalid('Overage billing is unavailable. Purchase prepaid credits instead.');
    const updated = {...plan, ...body, version: plan.version + 1} as AssistantPlan;
    await this.repository.saveAssistantPlan(updated, plan.version, {id: randomUUID(), tenantId: actor.tenantId,
      actorId: actor.userId, aggregateId: plan.id, aggregateVersion: updated.version, type: 'assistant-plan.updated',
      occurredAt: this.now().toISOString(), deliveryStatus: 'pending'});
    return this.admin(actor);
  }
  async usage(actor: Actor) {
    return (await this.usageSnapshot(actor)).usage;
  }
  private async usageSnapshot(actor: Actor) {
    // A settlement during the ledger read would mix two versions in the admin report.
    for (let attempt = 0; attempt < 5; attempt++) {
      const {cycle, pool} = await this.snapshot(actor);
      const rows = await this.repository.assistantLedger(cycle.cycleStart);
      if ((await this.repository.assistantCycle(cycle.cycleStart))?.version !== cycle.version) continue;
      return {cycle, pool, usage: await this.summarizeUsage(actor, cycle, rows)};
    }
    throw conflict();
  }
  private async summarizeUsage(actor: Actor, cycle: AssistantCycle, rows: AssistantLedgerEntry[]) {
    const names = new Map((await this.repository.workspaceUsers()).map(row => [row.membership.userId, row.user.name]));
    const byUser = new Map<string, {userId: string; name: string; lastUsedAt: string | null; actions: number; credits: number; skills: Record<string, {actions: number; credits: number}>} & AssistantTokenUsage>();
    for (const row of rows) {
      if (actor.role !== 'admin' && row.actorId !== actor.userId) continue;
      const sum = byUser.get(row.actorId) ?? {userId: row.actorId, name: names.get(row.actorId) ?? row.actorId, lastUsedAt: null, actions: 0, credits: 0, skills: {}, ...zeroUsage};
      if (!sum.lastUsedAt || row.createdAt > sum.lastUsedAt) sum.lastUsedAt = row.createdAt;
      const countsAsAction = row.actionClass !== 'usage' && row.actionClass !== 'refund';
      if (countsAsAction) sum.actions++;
      sum.credits += row.credits;
      if (row.actionClass !== 'usage' && row.action.startsWith('skill:')) {
        const skill = row.action.split(':')[1];
        const usage = sum.skills[skill] ?? {actions: 0, credits: 0};
        if (countsAsAction) usage.actions++;
        usage.credits += row.credits; sum.skills[skill] = usage;
      }
      for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const) sum[key] += row[key];
      byUser.set(row.actorId, sum);
    }
    return {cycleStart: cycle.cycleStart, cycleEnd: cycle.cycleEnd, byUser: [...byUser.values()].sort((a, b) => a.userId.localeCompare(b.userId))};
  }
}
