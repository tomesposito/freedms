import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DeclinedWorkEntry, EquityMiningEntry } from '@freedms/shared';
import { equityOutreachDraft, declinedWorkOutreachDraft } from '../src/equity-draft.js';

const entry = (patch: Partial<EquityMiningEntry> = {}): EquityMiningEntry => ({
  customer: {id: 'c1', name: 'Maria Lopez'}, customerId: 'c1', dealId: 'd1', leadId: 'l1',
  vehicle: {id: 'v1', year: 2018, make: 'Nissan', model: 'Rogue', stockNumber: 'S1'},
  saleDate: '2023-05-15T12:00:00.000Z', monthsOwned: 42, vehicleAgeYears: 8, dealType: 'finance',
  tradeAllowance: 0, tradePayoff: 0, saleNetEquityCents: 0, tradeRecorded: false,
  estimatedPayoffCents: 425000, payoffBasis: 'Estimated loan balance assuming on-time monthly payments; not a lender quote.', termMonths: 48,
  remainingPayments: 6, mileageBand: null, reasons: ['6 scheduled payments left on a 48-month finance term: term ending soon (6 or fewer payments left).'],
  termEndingSoon: true, consent: {status: 'granted'},
  repeatBuyer: false, servicedRecently: false, goneQuiet: false,
  service: {lastVisitAt: null, visitsSinceSale: 0, recentVisitAt: null, recentVisitSameVehicle: null},
  ...patch,
});

test('worklist template uses only row facts and labels the payoff estimate (#236)', () => {
  const draft = equityOutreachDraft(entry());
  assert.match(draft, /^Hi Maria,/);
  assert.match(draft, /2018 Nissan Rogue/);
  assert.match(draft, /6 scheduled payments left/);
  // The payoff appears only as the labeled estimate — never a car value,
  // never a figure called equity.
  assert.match(draft, /estimate about \$4,250\.00 left on the contract/);
  assert.match(draft, /not a lender quote/);
  assert.doesNotMatch(draft, /your car is worth|value of your|equity of/i);
});

test('lease rows name the estimate as payments plus purchase option, with its basis', () => {
  const draft = equityOutreachDraft(entry({dealType: 'lease', payoffBasis: 'Lease estimate: remaining scheduled payments plus purchase option; excludes buyout taxes/fees, not a lessor quote.'}));
  assert.match(draft, /remaining lease payments plus the purchase option/);
  assert.match(draft, /not a lessor quote/);
  assert.doesNotMatch(draft, /left on the contract/);
});

test('cash rows name no payoff; quiet rows use the bought date', () => {
  const cash = equityOutreachDraft(entry({dealType: 'cash', estimatedPayoffCents: null, termMonths: null, remainingPayments: null, termEndingSoon: false, goneQuiet: true}));
  assert.doesNotMatch(cash, /\$/);
  assert.match(cash, /May 15, 2023/);
  const serviced = equityOutreachDraft(entry({termEndingSoon: false, servicedRecently: true, service: {lastVisitAt: '2026-10-20T12:00:00.000Z', visitsSinceSale: 1, recentVisitAt: '2026-10-20T12:00:00.000Z', recentVisitSameVehicle: true}}));
  assert.match(serviced, /service on October 20, 2026/);
});

test('declined-work template is a service draft from the RO facts', () => {
  const row: DeclinedWorkEntry = {repairOrderId: 'ro1', recommendationId: 'rec1', customer: {id: 'c1', name: 'Maria Lopez'}, customerId: 'c1', leadId: 'l1',
    vehicleDescription: '2018 Nissan Rogue', description: 'Replace timing belt', status: 'declined', estimatedPriceCents: 89000,
    repairOrderDate: '2026-03-10T12:00:00.000Z', daysSince: 266, consent: {status: 'granted'}};
  const draft = declinedWorkOutreachDraft(row);
  assert.match(draft, /^Hi Maria,/);
  assert.match(draft, /Replace timing belt \(estimated \$890\.00\)/);
  assert.match(draft, /March 10, 2026/);
  assert.doesNotMatch(draft, /trade|equity/i);
});
