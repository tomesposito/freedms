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
interface EquitySource {
  customers: Rows<EquityCustomer>;
  sold: Rows<[string, SoldCandidate]>;
  leads(ids: Set<string>): Rows<EquityLead>;
  repairOrders(ids: Iterable<string>): Rows<EquityRepairOrder>;
  appointments(ids: Set<string>): Rows<EquityAppointment>;
  deal(id: string): Promise<Deal | undefined>;
  vehicle(id: string): Promise<Vehicle | undefined>;
}

async function equityReferences<T>(ids: Set<string>, get: (id: string) => Promise<T | undefined>) {
  const idsToRead = [...ids], rows = new Map<string, T>();
  for (let offset = 0; offset < idsToRead.length; offset += 32) {
    const batch = idsToRead.slice(offset, offset + 32);
    const found = await Promise.all(batch.map(get));
    found.forEach((row, i) => { if (row !== undefined) rows.set(batch[i], row); });
  }
  return rows;
}

function compareDeclined(a: DeclinedWorkEntry, b: DeclinedWorkEntry) {
  return b.daysSince - a.daysSince || a.customer.name.localeCompare(b.customer.name) ||
    a.repairOrderId.localeCompare(b.repairOrderId) || a.recommendationId.localeCompare(b.recommendationId);
}

export async function equityMining({search, now}: EquityQuery, source: EquitySource) {
  const customerIds = new Set<string>(), customers = new Map<string, EquityCustomer>();
  for await (const customer of source.customers) {
    customerIds.add(customer.id);
    if (customer.name.toLowerCase().includes(search)) customers.set(customer.id, customer);
  }
  const entries: EquityMiningEntry[] = [];
  let soldDeals = 0, oldestSaleMonths: number | null = null;
  const matchingSoldCustomers = new Set<string>(), dealIds = new Set<string>(), linkedIds = new Set<string>();
  for await (const [id, candidate] of source.sold) {
    if (!customerIds.has(candidate.customerId)) continue;
    const months = ownershipMonthsForSaleDate(candidate.saleDate, now);
    soldDeals++;
    oldestSaleMonths = oldestSaleMonths === null ? months : Math.max(oldestSaleMonths, months);
    if (!customers.has(candidate.customerId)) continue;
    matchingSoldCustomers.add(candidate.customerId);
    dealIds.add(id);
    if (candidate.leadId) linkedIds.add(candidate.leadId);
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
  const linkedLead = new Map<string, EquityLead>();
  for await (const lead of source.leads(leadCustomers)) {
    if (!leadCustomers.has(lead.customerId)) continue;
    const previous = latestLead.get(lead.customerId);
    if (!previous || (lead.createdAt.localeCompare(previous.createdAt) || lead.id.localeCompare(previous.id)) > 0) {
      latestLead.set(lead.customerId, lead);
    }
    if (linkedIds.has(lead.id)) linkedLead.set(lead.id, lead);
  }
  const indexedOwnershipLead = (deal: Deal) => {
    const linked = deal.leadId ? linkedLead.get(deal.leadId) : undefined;
    return linked?.customerId === deal.customerId ? linked : latestLead.get(deal.customerId);
  };
  const deals = await equityReferences(dealIds, source.deal);
  const sold = [...deals.values()].filter(deal => deal.status === 'sold' && customers.has(deal.customerId));
  const soldByCustomer = new Map<string, Deal[]>();
  for (const deal of sold) {
    const list = soldByCustomer.get(deal.customerId) ?? [];
    list.push(deal);
    soldByCustomer.set(deal.customerId, list);
  }
  const vehicles = await equityReferences(new Set(sold.map(deal => deal.vehicleId)), source.vehicle);
  const counts = {opportunities: 0, termEndingSoon: 0, termEnded: 0, tradeWindow: 0, servicedRecently: 0, goneQuiet: 0};
  for (const deal of sold) {
    const customer = customers.get(deal.customerId); if (!customer) continue;
    const vehicle = vehicles.get(deal.vehicleId), signals = ownershipSignals(deal, vehicle, now);
    const customerSold = soldByCustomer.get(customer.id) ?? [];
    const svc = equityServiceSignals({saleDate: signals.saleDate, monthsOwned: signals.monthsOwned, vehicleAgeYears: signals.vehicleAgeYears,
      vehicleId: deal.vehicleId, visits: visitsByCustomer.get(customer.id) ?? [], soldDealCount: customerSold.length,
      anyTradeRecorded: customerSold.some(d => !!d.trade), now});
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
      leadId: indexedOwnershipLead(deal)?.id ?? null, vehicle: vehicle ? {id: vehicle.id, year: vehicle.year, make: vehicle.make, model: vehicle.model, stockNumber: vehicle.stockNumber} : null,
      dealType: deal.type, tradeRecorded: !!deal.trade, tradeAllowance: deal.trade?.allowance ?? 0, tradePayoff: deal.trade?.payoff ?? 0,
      saleNetEquityCents: (deal.trade?.allowance ?? 0) - (deal.trade?.payoff ?? 0), mileageBand: null, consent: {status: customer.consent.status}});
  }
  entries.sort((a, b) => b.monthsOwned - a.monthsOwned || a.customer.name.localeCompare(b.customer.name) || a.dealId.localeCompare(b.dealId));
  // Resolve declined-work links only for the capped detail. Stable sorting
  // preserves the repository's sold-deal order when sale timestamps tie.
  const newestSold = new Map<string, Deal | undefined>();
  for (const row of declinedWork) {
    if (!newestSold.has(row.customerId)) {
      const deals = soldByCustomer.get(row.customerId) ?? [];
      newestSold.set(row.customerId, deals.reduce<Deal | undefined>((newest, deal) =>
        !newest || saleDate(deal).localeCompare(saleDate(newest)) > 0 ? deal : newest, undefined));
    }
    const deal = newestSold.get(row.customerId);
    row.leadId = (deal && indexedOwnershipLead(deal)?.id) ?? latestLead.get(row.customerId)?.id ?? null;
  }
  return {data: entries, counts, summary: {soldDeals, oldestSaleMonths}, declinedWork, declinedTotal};
}
