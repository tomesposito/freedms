import { equityServiceSignals, ownershipMonthsForSaleDate, ownershipSignals, saleDate, type Customer, type Deal, type DeclinedWorkEntry, type EquityMiningEntry, type EquityServiceVisit, type Lead, type RepairOrder, type ServiceAppointment, type Vehicle } from '@freedms/shared';

export type EquityLead = Pick<Lead, 'id' | 'tenantId' | 'customerId' | 'createdAt'>;
export type EquityRepairOrder = Pick<RepairOrder, 'id' | 'tenantId' | 'customerId' | 'createdAt' | 'vehicleId' | 'vehicleDescription' | 'recommendations'>;
export type EquityAppointment = Pick<ServiceAppointment, 'tenantId' | 'customerId' | 'vehicleId' | 'status' | 'scheduledStart'>;
export type EquityCustomer = Pick<Customer, 'id' | 'tenantId' | 'name' | 'consent'>;
export interface EquityQuery { search: string; now: Date }
export type EquityPointerKind = 'lead' | 'repair-order' | 'service-appointment';
export type EquityDeal = Pick<Deal, 'id' | 'tenantId' | 'version' | 'customerId' | 'vehicleId' | 'leadId' | 'status' | 'history' | 'updatedAt'>;
export function soldCandidate(deal: EquityDeal) {
  return {customerId: deal.customerId, vehicleId: deal.vehicleId, leadId: deal.leadId, saleDate: saleDate(deal)};
}
export type SoldCandidate = ReturnType<typeof soldCandidate>;
type Rows<T> = AsyncIterable<T> | Iterable<T>;
type EquitySource = ({
  summaries: Rows<{
    customer: EquityCustomer;
    soldCount: number;
    oldestSaleDate: string | null;
    sold?: {dealId: string}[];
  }>;
  saleIds(customerId: string): Rows<string>;
} | {
  customers: Rows<EquityCustomer>;
  soldCandidates: Rows<[string, SoldCandidate]>;
}) & {
  leads(ids: Set<string>): Rows<EquityLead>;
  repairOrders(ids: Iterable<string>): Rows<EquityRepairOrder>;
  appointments(ids: Set<string>): Rows<EquityAppointment>;
  deal(id: string): Promise<Deal | undefined>;
  vehicle(id: string): Promise<Vehicle | undefined>;
};
const dealBatchSize = 32;

// Keep only one batch of full deals in memory, in pointer order.
async function* dealBatches(ids: Rows<string>, get: EquitySource['deal']) {
  const batch: string[] = [];
  for await (const id of ids) {
    batch.push(id);
    if (batch.length === dealBatchSize) yield await Promise.all(batch.splice(0).map(get));
  }
  if (batch.length) yield await Promise.all(batch.map(get));
}

function compareDeclined(a: DeclinedWorkEntry, b: DeclinedWorkEntry) {
  return b.daysSince - a.daysSince || a.customer.name.localeCompare(b.customer.name) ||
    a.repairOrderId.localeCompare(b.repairOrderId) || a.recommendationId.localeCompare(b.recommendationId);
}

export async function equityMining({search, now}: EquityQuery, source: EquitySource) {
  const customerIds = new Set<string>(), customers = new Map<string, EquityCustomer>();
  const entries: EquityMiningEntry[] = [];
  let soldDeals = 0, oldestSaleMonths: number | null = null;
  const matchingSoldCustomers = new Set<string>();
  const fallbackDealIds = new Set<string>(), splitCustomers = new Set<string>();
  const addCustomer = (customer: EquityCustomer) => {
    customerIds.add(customer.id);
    if (customer.name.toLowerCase().includes(search)) customers.set(customer.id, customer);
  };
  const addTotals = (count: number, oldest: string | null) => {
    soldDeals += count;
    if (oldest === null) return;
    const months = ownershipMonthsForSaleDate(oldest, now);
    oldestSaleMonths = oldestSaleMonths === null ? months : Math.max(oldestSaleMonths, months);
  };
  if ('summaries' in source) {
    for await (const row of source.summaries) {
      addCustomer(row.customer);
      addTotals(row.soldCount, row.oldestSaleDate);
      if (!row.soldCount || !customers.has(row.customer.id)) continue;
      matchingSoldCustomers.add(row.customer.id);
      if (row.sold) {
        for (const sale of row.sold) fallbackDealIds.add(sale.dealId);
      } else splitCustomers.add(row.customer.id);
    }
  } else {
    for await (const customer of source.customers) addCustomer(customer);
    for await (const [id, candidate] of source.soldCandidates) {
      if (!customerIds.has(candidate.customerId)) continue;
      addTotals(1, candidate.saleDate);
      if (!customers.has(candidate.customerId)) continue;
      matchingSoldCustomers.add(candidate.customerId);
      fallbackDealIds.add(id);
    }
  }
  async function* matchingDealIds() {
    yield* fallbackDealIds;
    if ('summaries' in source) {
      for (const id of splitCustomers) yield* source.saleIds(id);
    }
  }
  const visitsByCustomer = new Map<string, EquityServiceVisit[]>();
  const addVisit = (customerId: string, at: string, vehicleId: string | null) => {
    const visits = visitsByCustomer.get(customerId) ?? [];
    visits.push({at, vehicleId});
    visitsByCustomer.set(customerId, visits);
  };
  const declinedWork: DeclinedWorkEntry[] = [];
  let declinedTotal = 0;
  for await (const ro of source.repairOrders(customers.keys())) {
    if (matchingSoldCustomers.has(ro.customerId) && Date.parse(ro.createdAt) <= now.getTime()) {
      addVisit(ro.customerId, ro.createdAt, ro.vehicleId);
    }
    for (const rec of ro.recommendations ?? []) {
      if (rec.status !== 'declined' && rec.status !== 'pending') continue;
      const daysSince = Math.floor((now.getTime() - Date.parse(rec.decidedAt ?? ro.createdAt)) / 86400000);
      if (daysSince < 90) continue;
      const customer = customers.get(ro.customerId);
      if (!customer) continue;
      declinedTotal++;
      declinedWork.push({repairOrderId: ro.id, recommendationId: rec.id, customer: {id: customer.id, name: customer.name},
        customerId: customer.id, leadId: null, vehicleDescription: ro.vehicleDescription, description: rec.description,
        status: rec.status, estimatedPriceCents: rec.estimatedPriceCents, repairOrderDate: ro.createdAt, daysSince,
        consent: {status: customer.consent.status}});
      if (declinedWork.length === 100) {
        declinedWork.sort(compareDeclined);
        declinedWork.length = 50;
      }
    }
  }
  declinedWork.sort(compareDeclined);
  if (declinedWork.length > 50) declinedWork.length = 50;

  for await (const appt of source.appointments(matchingSoldCustomers)) {
    if (matchingSoldCustomers.has(appt.customerId) &&
        appt.status !== 'no-show' && Date.parse(appt.scheduledStart) <= now.getTime()) {
      addVisit(appt.customerId, appt.scheduledStart, appt.vehicleId);
    }
  }
  const leadCustomers = new Set([...matchingSoldCustomers, ...declinedWork.map(row => row.customerId)]);
  const latestLead = new Map<string, EquityLead>();
  const leadOwners = new Map<string, string>();
  for await (const lead of source.leads(leadCustomers)) {
    if (!leadCustomers.has(lead.customerId)) continue;
    const previous = latestLead.get(lead.customerId);
    if (!previous || (lead.createdAt.localeCompare(previous.createdAt) || lead.id.localeCompare(previous.id)) > 0) {
      latestLead.set(lead.customerId, lead);
    }
    leadOwners.set(lead.id, lead.customerId);
  }
  const ownershipLeadId = (deal: Deal) => deal.leadId && leadOwners.get(deal.leadId) === deal.customerId
    ? deal.leadId : latestLead.get(deal.customerId)?.id ?? null;
  const soldCounts = new Map<string, number>();
  const declinedCustomers = new Set(declinedWork.map(row => row.customerId));
  const newestSold = new Map<string, Deal>();
  const vehicles = new Map<string, Vehicle | undefined>();
  const counts = {opportunities: 0, termEndingSoon: 0, termEnded: 0, tradeWindow: 0, servicedRecently: 0, goneQuiet: 0};
  for await (const batch of dealBatches(matchingDealIds(), source.deal)) {
    const sold = batch.filter((deal): deal is Deal => !!deal && deal.status === 'sold' && customers.has(deal.customerId));
    if (vehicles.size >= dealBatchSize) vehicles.clear();
    const missing = new Set(sold.map(deal => deal.vehicleId).filter(id => !vehicles.has(id)));
    await Promise.all([...missing].map(async id => vehicles.set(id, await source.vehicle(id))));
    for (const deal of sold) {
      const customer = customers.get(deal.customerId)!;
      const vehicle = vehicles.get(deal.vehicleId), signals = ownershipSignals(deal, vehicle, now);
      const soldDealCount = (soldCounts.get(customer.id) ?? 0) + 1;
      soldCounts.set(customer.id, soldDealCount);
      // Strict comparison retains the first deal in repository order on ties.
      if (declinedCustomers.has(customer.id)) {
        const newest = newestSold.get(customer.id);
        if (!newest || signals.saleDate.localeCompare(saleDate(newest)) > 0) newestSold.set(customer.id, deal);
      }
      const svc = equityServiceSignals({saleDate: signals.saleDate, monthsOwned: signals.monthsOwned, vehicleAgeYears: signals.vehicleAgeYears,
        vehicleId: deal.vehicleId, visits: visitsByCustomer.get(customer.id) ?? [], soldDealCount,
        anyTradeRecorded: !!deal.trade, now});
      const reasons = [...signals.reasons, ...svc.reasons];
      if (!reasons.length) continue;
      counts.opportunities++;
      if (signals.termEndingSoon) counts.termEndingSoon++;
      if (signals.termMonths !== null && signals.remainingPayments === 0) counts.termEnded++;
      if (signals.monthsOwned >= 35) counts.tradeWindow++;
      if (svc.servicedRecently) counts.servicedRecently++;
      if (svc.goneQuiet) counts.goneQuiet++;
      entries.push({...signals, reasons, servicedRecently: svc.servicedRecently, goneQuiet: svc.goneQuiet, repeatBuyer: svc.repeatBuyer, service: svc.service,
        customer: {id: customer.id, name: customer.name}, customerId: customer.id, dealId: deal.id,
        leadId: ownershipLeadId(deal), vehicle: vehicle ? {id: vehicle.id, year: vehicle.year, make: vehicle.make, model: vehicle.model, stockNumber: vehicle.stockNumber} : null,
        dealType: deal.type, tradeRecorded: !!deal.trade, tradeAllowance: deal.trade?.allowance ?? 0, tradePayoff: deal.trade?.payoff ?? 0,
        saleNetEquityCents: (deal.trade?.allowance ?? 0) - (deal.trade?.payoff ?? 0), mileageBand: null, consent: {status: customer.consent.status}});
    }
  }
  // A later batch can establish repeat ownership for the first opportunity.
  for (const entry of entries) if (soldCounts.get(entry.customerId)! > 1) entry.repeatBuyer = true;
  entries.sort((a, b) => b.monthsOwned - a.monthsOwned || a.customer.name.localeCompare(b.customer.name) || a.dealId.localeCompare(b.dealId));
  for (const row of declinedWork) {
    const deal = newestSold.get(row.customerId);
    row.leadId = (deal && ownershipLeadId(deal)) ?? latestLead.get(row.customerId)?.id ?? null;
  }
  return {data: entries, counts, summary: {soldDeals, oldestSaleMonths}, declinedWork, declinedTotal};
}
