import type { DeclinedWorkEntry, EquityMiningEntry } from '@freedms/shared';
import { currency } from './format';

// Fixed-template outreach drafts (#236, D-E3/D-E5): built only from the
// row's own facts — first name, the car, and the contract or service fact
// that fired. No value is ever named for the customer's car, and a payoff
// appears only as the labeled estimate with its basis. These templates are
// the fallback when the assistant is unavailable; the product never sends
// them — the dealer sends through his own channels and logs it.
const firstName = (name: string) => name.trim().split(/\s+/)[0] || name;
const date = (iso: string) => new Date(iso).toLocaleDateString('en-US', {month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC'});

export function equityOutreachDraft(r: EquityMiningEntry): string {
  const car = r.vehicle ? `${r.vehicle.year} ${r.vehicle.make} ${r.vehicle.model}` : 'car';
  let hook: string;
  if (r.termEndingSoon && r.remainingPayments !== null && r.termMonths !== null) hook = `Your ${r.termMonths}-month ${r.dealType} term is nearly done — our records show ${r.remainingPayments} scheduled payment${r.remainingPayments === 1 ? '' : 's'} left on it.`;
  else if (r.servicedRecently && r.service.recentVisitAt) hook = `Thanks for coming in for service on ${date(r.service.recentVisitAt)} — we appreciate it.`;
  else if (r.goneQuiet) hook = `It has been a while since we have seen you here — you bought it on ${date(r.saleDate)}, ${r.monthsOwned} months ago.`;
  else hook = `You have had it ${r.monthsOwned} months now, since ${date(r.saleDate)}.`;
  // The estimate always travels with its basis (D-E5), and a lease figure is
  // named for what it is — remaining payments plus the purchase option, not
  // a balance the customer owes.
  const payoff = r.dealType !== 'cash' && r.estimatedPayoffCents !== null
    ? r.dealType === 'lease'
      ? ` Our records estimate about ${currency(r.estimatedPayoffCents)} in remaining lease payments plus the purchase option. ${r.payoffBasis}`
      : ` Our records estimate about ${currency(r.estimatedPayoffCents)} left on the contract. ${r.payoffBasis}`
    : '';
  return `Hi ${firstName(r.customer.name)}, this is your dealership — you bought your ${car} here. ${hook}${payoff} If you are thinking about what comes next, we would be glad to talk it over. Reply here or call the store.`;
}

export function declinedWorkOutreachDraft(r: DeclinedWorkEntry): string {
  return `Hi ${firstName(r.customer.name)}, this is your dealership. When your ${r.vehicleDescription} was in on ${date(r.repairOrderDate)}, we recommended: ${r.description} (estimated ${currency(r.estimatedPriceCents)}). It is still on file if you would like to get it done. Reply here or call the store.`;
}
