import { pencilMath, type Activity, type Deal, type Lead, type Vehicle } from './index.js';
export interface CustomerTimelineEntry {
  timestamp: string; kind: Activity['kind'] | 'deal'; summary: string;
  leadId?: string; dealId?: string; type?: Activity['type']; direction?: Activity['direction'];
}
export interface EquityMiningEntry {
  customer: {id: string; name: string}; customerId: string; dealId: string; leadId: string | null;
  vehicle: Pick<Vehicle, 'id' | 'year' | 'make' | 'model' | 'stockNumber'> | null;
  saleDate: string; monthsOwned: number; vehicleAgeYears: number | null; dealType: Deal['type'];
  tradeAllowance: number; tradePayoff: number; saleNetEquityCents: number; tradeRecorded: boolean;
  estimatedPayoffCents: number | null; payoffBasis: string; termMonths: number | null;
  remainingPayments: number | null; mileageBand: null; reasons: string[];
  termEndingSoon: boolean; consent: {status: 'unknown' | 'granted' | 'revoked'};
  repeatBuyer: boolean; servicedRecently: boolean; goneQuiet: boolean;
  service: {lastVisitAt: string | null; visitsSinceSale: number; recentVisitAt: string | null; recentVisitSameVehicle: boolean | null};
}
export interface DeclinedWorkEntry {
  repairOrderId: string; recommendationId: string;
  customer: {id: string; name: string}; customerId: string; leadId: string | null;
  vehicleDescription: string; description: string; status: 'pending' | 'declined';
  estimatedPriceCents: number; repairOrderDate: string; daysSince: number;
  consent: {status: 'unknown' | 'granted' | 'revoked'};
}
export interface EquityServiceVisit { at: string; vehicleId: string | null }
/**
 * Service signals for one sold deal, computed only from the store's own
 * repair orders and appointments. A visit is an RO's creation time or an
 * appointment's scheduled start; no-show and future appointments are not
 * visits (the caller filters them out).
 */
export function equityServiceSignals(input: {
  saleDate: string; monthsOwned: number; vehicleAgeYears: number | null; vehicleId: string;
  visits: EquityServiceVisit[]; soldDealCount: number; anyTradeRecorded: boolean; now: Date;
}) {
  const nowMs = input.now.getTime(), saleMs = Date.parse(input.saleDate);
  const past = input.visits.filter(v => Date.parse(v.at) <= nowMs).sort((a, b) => a.at.localeCompare(b.at));
  const sinceSale = past.filter(v => Date.parse(v.at) >= saleMs);
  const recentStart = nowMs - 90 * 86400000;
  const recent = past.filter(v => Date.parse(v.at) >= recentStart);
  const recentVisitAt = recent.length ? recent[recent.length - 1].at : null;
  const recentVisitSameVehicle = recent.length ? recent.some(v => v.vehicleId !== null && v.vehicleId === input.vehicleId) : null;
  const servicedRecently = recent.length > 0 && ((input.vehicleAgeYears !== null && input.vehicleAgeYears >= 6) || input.monthsOwned >= 36);
  const goneQuiet = input.monthsOwned >= 18 && sinceSale.length === 0;
  const reasons: string[] = [];
  if (servicedRecently) reasons.push(recentVisitSameVehicle
    ? `Serviced here in the last 90 days: the visit on ${recentVisitAt!.slice(0, 10)} was for this car, and the car bought here is ${input.vehicleAgeYears ?? 'of unknown age'} years old and owned ${input.monthsOwned} months (thresholds: 6 years old or 36 months owned).`
    : `Serviced here in the last 90 days: a visit on ${recentVisitAt!.slice(0, 10)} is on this customer's record (not recorded as this car), and the car bought here is ${input.vehicleAgeYears ?? 'of unknown age'} years old and owned ${input.monthsOwned} months (thresholds: 6 years old or 36 months owned).`);
  if (goneQuiet) reasons.push(`No service visit in our records since the sale on ${input.saleDate.slice(0, 10)} — this is based on missing visits in our records only; they may be servicing elsewhere.`);
  return {
    service: {lastVisitAt: past.length ? past[past.length - 1].at : null, visitsSinceSale: sinceSale.length, recentVisitAt, recentVisitSameVehicle},
    servicedRecently, goneQuiet, repeatBuyer: input.soldDealCount >= 2 || input.anyTradeRecorded, reasons,
  };
}
/** UTC month arithmetic clamps the day to the destination month's final day. */
export function addOwnershipMonths(value: string, months: number): string {
  const date = new Date(value), day = date.getUTCDate();
  date.setUTCDate(1); date.setUTCMonth(date.getUTCMonth() + months);
  const end = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, end)); return date.toISOString();
}
export function saleDate(deal: Pick<Deal, 'history' | 'updatedAt'>): string {
  return deal.history.filter(h => h.status === 'sold').map(h => h.timestamp).sort().at(-1) ?? deal.updatedAt;
}
export function ownershipLead(deal: Deal, leads: Lead[]): Lead | undefined {
  const candidates = leads.filter(l => l.customerId === deal.customerId);
  return candidates.find(l => l.id === deal.leadId) ?? candidates.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))[0];
}
export function ownershipMonthsForSaleDate(sold: string, now: Date) {
  const date = new Date(sold);
  let monthsOwned = Math.max(0, (now.getUTCFullYear() - date.getUTCFullYear()) * 12 + now.getUTCMonth() - date.getUTCMonth());
  if (monthsOwned && Date.parse(addOwnershipMonths(sold, monthsOwned)) > now.getTime()) monthsOwned--;
  return monthsOwned;
}
export function ownershipMonths(deal: Deal, now: Date) {
  return ownershipMonthsForSaleDate(saleDate(deal), now);
}
export function ownershipSignals(deal: Deal, vehicle: Vehicle | undefined, now: Date) {
  const sold = saleDate(deal), monthsOwned = ownershipMonthsForSaleDate(sold, now);
  // Age uses the current UTC year, not the sale year. No odometer is recorded.
  const vehicleAgeYears = vehicle ? Math.max(0, now.getUTCFullYear() - vehicle.year) : null;
  const p = deal.pencils.find(p => p.id === deal.workingPencilId);
  const termMonths = deal.type !== 'cash' && p ? p.term : null;
  const remainingPayments = termMonths === null ? null : Math.max(0, termMonths - monthsOwned);
  let estimatedPayoffCents: number | null = null;
  let payoffBasis = deal.type === 'cash' ? 'Cash sale; no loan balance estimated.' : 'Working pencil unavailable; balance unknown.';
  if (p && deal.type !== 'cash') {
    const math = pencilMath(p, deal.trade, deal, vehicle ?? {cost: 0, reconCosts: []}, p.type ?? deal.type);
    if (deal.type === 'finance') {
      // B0 = pencilMath.amountFinanced. Each on-time month: B = max(0, B + round(B*APR/120000) - payment).
      // Round interest half up to cents; final contractual payment clears any rounding residual.
      let balance = math.amountFinanced;
      for (let month = 0; month < Math.min(monthsOwned, p.term); month++) balance = Math.max(0, balance + Number((BigInt(balance) * BigInt(p.aprBps) + 60000n) / 120000n) - math.payment);
      estimatedPayoffCents = monthsOwned >= p.term ? 0 : balance;
      payoffBasis = 'Estimated loan balance assuming on-time monthly payments; not a lender quote.';
    } else {
      // A lease is not a loan: amountFinanced is zero. Do not misrepresent it as owned outright.
      estimatedPayoffCents = math.lease!.monthlyPayment * remainingPayments! + math.lease!.purchaseOption;
      payoffBasis = 'Lease estimate: remaining scheduled payments plus purchase option; excludes buyout taxes/fees, not a lessor quote.';
    }
  }
  const reasons: string[] = [];
  if (monthsOwned >= 35) reasons.push(`Owned ${monthsOwned} whole months since ${sold}: ownership trade window starts at 35 months.`);
  if (termMonths !== null && monthsOwned >= termMonths) reasons.push(`${deal.type === 'lease' ? 'Lease' : 'Finance'} term of ${termMonths} months has ended after ${monthsOwned} months; ${remainingPayments} scheduled payments remain.`);
  // Proximity: 1-6 scheduled payments left. Disjoint from the ended rule above (remaining = 0 there).
  const termEndingSoon = remainingPayments !== null && remainingPayments >= 1 && remainingPayments <= 6;
  if (termEndingSoon) reasons.push(`${remainingPayments} scheduled payments left on a ${termMonths}-month ${deal.type === 'lease' ? 'lease' : 'finance'} term from ${sold}: term ending soon (6 or fewer payments left).`);
  if (vehicleAgeYears !== null && vehicleAgeYears >= 8 && monthsOwned >= 24) reasons.push(`Vehicle is ${vehicleAgeYears} years old and owned ${monthsOwned} months (thresholds: 8 years and 24 months).`);
  return {saleDate: sold, monthsOwned, vehicleAgeYears, termMonths, remainingPayments, estimatedPayoffCents, payoffBasis, reasons, termEndingSoon};
}
