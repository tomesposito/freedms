import {readFileSync} from 'node:fs';
import {GetCommand, QueryCommand, PutCommand, TransactWriteCommand, type DynamoDBDocumentClient} from '@aws-sdk/lib-dynamodb';
import {FOREGROUND_BACKFILL_BUDGET as budget, DynamoRepositories} from '../src/dynamo.js';
import type {MigrationCommit} from '../src/repository.js';
import {crm} from '../src/crm.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addOwnershipMonths, equityServiceSignals, ownershipSignals, defaultSettings, defaultLeaseTerms, type Vehicle, type CrmEntity, type Deal, type EquityMiningEntry, type Lead, type CustomerTimelineEntry, type RepairOrder, type ServiceAppointment } from '@freedms/shared';
import { MemoryRepositories } from '../src/memory.js';
import { LocalTokens } from '../src/auth.js';
import { createHandler, type ApiRequest } from '../src/handler.js';
const now = new Date('2026-10-19T12:00:00Z');
async function setup() {
  const repositories = new MemoryRepositories(), tokens = new LocalTokens('equity-test-secret-at-least-32-characters', () => now.getTime());
  for (const tenantId of ['A', 'B']) await repositories.forTenant(tenantId).provision({id: tenantId, name: tenantId, createdAt: now.toISOString()}, {id: `user${tenantId}`, name: tenantId}, {tenantId, userId: `user${tenantId}`, role: 'staff', active: true}, {id: 'provision', tenantId, actorId: `user${tenantId}`, aggregateId: tenantId, aggregateVersion: 1, type: 'tenant.created', occurredAt: now.toISOString(), deliveryStatus: 'pending'});
  const handler = createHandler(repositories, {decode: async () => { throw new Error('No network'); }}, () => now);
  const call = async (tenant = 'A', method = 'GET', path = '/equity-mining', body?: unknown, query?: ApiRequest['query']) => {
    const r = await handler({method, path, body: body === undefined ? undefined : JSON.stringify(body), query, claims: tokens.verify(tokens.issue(`user${tenant}`, tenant))});
    return {status: r.statusCode, ...JSON.parse(r.body)};
  };
  const save = async (record: CrmEntity, expectedVersion = 0) => repositories.forTenant(record.tenantId).crmWrite([{record, expectedVersion, event: {id: `${record.id}-${record.version}`, tenantId: record.tenantId, actorId: 'userA', aggregateId: record.id, aggregateVersion: record.version, type: `${record.kind}.${expectedVersion ? 'updated' : 'created'}` as 'lead.created', occurredAt: now.toISOString(), deliveryStatus: 'pending'}}]);
  const makeLead = async (name = 'Jamie', customerId?: string) => (await call('A', 'POST', '/leads', {source: 'walk-in', ...(customerId ? {customerId} : {customer: {name, phone: '', email: '', address: '', notes: '', consent: {status: 'unknown', timestamp: null, source: ''}}})})).data.lead as Lead;
  const lead = await makeLead();
  const vehicle = (await call('A', 'POST', '/vehicles', {mileage: null, stockNumber: 'S1', vin: '1HGCM82633A004352', year: 2016, make: 'Honda', model: 'Civic', trim: '', status: 'available', listPrice: 1200000, cost: 500000, reconCosts: [], dateStocked: '2020-01-01', location: '', notes: ''})).data;
  const deal = async (id: string, overrides: Partial<Deal> = {}) => {
    const record: Deal = {id, tenantId: 'A', version: 1, createdAt: now.toISOString(), updatedAt: '2023-01-31T12:00:00.000Z', kind: 'deal', vehicleId: vehicle.id, customerId: lead.customerId, leadId: lead.id, type: 'finance', trade: null, pencils: [{type: 'finance' as const, id: 'p', name: 'Working', price: 1200000, down: 0, term: 60, aprBps: 0, lease: null, fiSelections: []}], workingPencilId: 'p', status: 'sold', history: [{status: 'sold', actorId: 'userA', timestamp: '2023-01-31T12:00:00.000Z'}], ...defaultSettings, ...overrides};
    await save(record); return record;
  };
  return {call, repositories, save, lead, makeLead, deal, vehicle};
}
test('mining is explainable, deterministic, searchable, read-only and tenant scoped', async () => {
  const {call, repositories, deal, makeLead} = await setup();
  await deal('z'); await deal('a');
  const other = await makeLead('Aaron'); await deal('other', {customerId: other.customerId, leadId: other.id});
  for (const status of ['working', 'approved', 'dead'] as const) await deal(status, {status});
  await deal('recent-cash', {type: 'cash', history: [], updatedAt: '2026-10-01T12:00:00.000Z'});
  const before = repositories.eventsForTest('A').length;
  const rows: EquityMiningEntry[] = (await call()).data;
  assert.deepEqual(rows.map(r => r.dealId), ['other', 'a', 'z']);
  for (const r of rows) {
    assert.equal(r.monthsOwned, 44); assert.equal(r.vehicleAgeYears, 10); assert.equal(r.estimatedPayoffCents, 320000);
    assert.equal(r.remainingPayments, 16); assert.equal(r.saleNetEquityCents, r.tradeAllowance - r.tradePayoff); assert.equal(r.mileageBand, null);
    assert.deepEqual(r.reasons, [`Owned ${r.monthsOwned} whole months since ${r.saleDate}: ownership trade window starts at 35 months.`, `Vehicle is ${r.vehicleAgeYears} years old and owned ${r.monthsOwned} months (thresholds: 8 years and 24 months).`, 'No service visit in our records since the sale on 2023-01-31 — this is based on missing visits in our records only; they may be servicing elsewhere.']);
    assert.equal(r.goneQuiet, true); assert.equal(r.servicedRecently, false); assert.deepEqual(r.service, {lastVisitAt: null, visitsSinceSale: 0, recentVisitAt: null, recentVisitSameVehicle: null});
  }
  assert.equal(repositories.eventsForTest('A').length, before);
  assert.equal((await call('A', 'GET', '/equity-mining', undefined, {search: 'jAM'})).data.length, 2);
  assert.equal((await call('A', 'GET', '/equity-mining', undefined, {tenantId: 'B'})).status, 400);
  assert.deepEqual((await call('B')).data, []);
});
test('finance interest amortizes in cents; ended terms clear rounding, lease retains purchase option', async () => {
  const {call, deal} = await setup();
  const base = await deal('base');
  await deal('interest', {pencils: [{...base.pencils[0], aprBps: 600}], history: [], updatedAt: '2026-09-19T12:00:00.000Z'});
  const interest = ownershipSignals({...base, history: [], updatedAt: '2026-09-19T12:00:00.000Z', pencils: [{...base.pencils[0], aprBps: 600}]}, undefined, now);
  assert.equal(interest.estimatedPayoffCents, 1182801); assert.equal(interest.monthsOwned, 1);
  // One month does not meet any flag rule, even though a loan exists.
  assert.equal((await call()).data.some((r: EquityMiningEntry) => r.dealId === 'interest'), false);
  await deal('ended', {pencils: [{...base.pencils[0], term: 36, aprBps: 600}]});
  await deal('lease', {type: 'lease', pencils: [{...base.pencils[0], type: 'lease', term: 36, lease: {...defaultLeaseTerms(1200000), residualAmount: 600000, residualPercentBps: 5000}}]});
  const rows: EquityMiningEntry[] = (await call()).data;
  assert.equal(rows.find(r => r.dealId === 'ended')!.estimatedPayoffCents, 0);
  const lease = rows.find(r => r.dealId === 'lease')!; assert.equal(lease.estimatedPayoffCents, 600000); assert.match(lease.payoffBasis, /purchase option/); assert.match(lease.reasons[1], /Lease term of 36/);
});
test('term ending soon fires at 1-6 payments left for finance and lease, never at 0 or 7', async () => {
  const {call, deal} = await setup();
  // Sold 2023-01-31, now 2026-10-19: 44 whole months owned.
  await deal('soon-finance', {pencils: [{type: 'finance' as const, id: 'p', name: 'Working', price: 1200000, down: 0, term: 48, aprBps: 0, lease: null, fiSelections: []}]});
  await deal('soon-lease', {type: 'lease', pencils: [{type: 'lease' as const, id: 'p', name: 'Working', price: 1200000, down: 0, term: 50, aprBps: 0, lease: {...defaultLeaseTerms(1200000), residualAmount: 600000, residualPercentBps: 5000}, fiSelections: []}]});
  await deal('not-yet', {pencils: [{type: 'finance' as const, id: 'p', name: 'Working', price: 1200000, down: 0, term: 51, aprBps: 0, lease: null, fiSelections: []}]});
  const rows: EquityMiningEntry[] = (await call()).data;
  const finance = rows.find(r => r.dealId === 'soon-finance')!;
  assert.equal(finance.remainingPayments, 4); assert.equal(finance.termEndingSoon, true);
  assert.ok(finance.reasons.some(r => r === '4 scheduled payments left on a 48-month finance term from 2023-01-31T12:00:00.000Z: term ending soon (6 or fewer payments left).'));
  assert.ok(!finance.reasons.some(r => /has ended/.test(r)));
  const lease = rows.find(r => r.dealId === 'soon-lease')!;
  assert.equal(lease.remainingPayments, 6); assert.equal(lease.termEndingSoon, true);
  assert.ok(lease.reasons.some(r => /6 scheduled payments left on a 50-month lease term/.test(r)));
  // 7 payments left fires nothing on its own: a young sale (6 months owned, term 13) has no other rule.
  const youngRecord = await deal('young', {history: [], updatedAt: '2026-04-19T12:00:00.000Z', pencils: [{type: 'finance' as const, id: 'p', name: 'Working', price: 1200000, down: 0, term: 13, aprBps: 0, lease: null, fiSelections: []}]});
  const young = ownershipSignals(youngRecord, undefined, now);
  assert.equal(young.remainingPayments, 7); assert.equal(young.termEndingSoon, false); assert.deepEqual(young.reasons, []);
  assert.equal((await call()).data.some((r: EquityMiningEntry) => r.dealId === 'young'), false);
  assert.equal(rows.find(r => r.dealId === 'not-yet')!.termEndingSoon, false);
});
test('counts and summary come from the same entries; consent echoes the customer record', async () => {
  const {call, deal, makeLead} = await setup();
  await deal('flagged'); // 44 months, term 60: trade window + vehicle age, no proximity
  const revokedLead = await makeLead('Revoked Rita');
  const customer = (await call('A', 'GET', `/customers/${revokedLead.customerId}`)).data;
  const put = await call('A', 'PUT', `/customers/${revokedLead.customerId}`, {version: customer.version, name: 'Revoked Rita', phone: '', email: '', address: '', notes: '', consent: {status: 'revoked', timestamp: '2026-10-01T00:00:00.000Z', source: 'test'}});
  assert.equal(put.status, 200);
  await deal('revoked-deal', {customerId: revokedLead.customerId, leadId: revokedLead.id});
  await deal('recent-cash', {type: 'cash', history: [], updatedAt: '2026-10-01T12:00:00.000Z'});
  const res = await call();
  const rows: EquityMiningEntry[] = res.data;
  assert.equal(rows.length, 2);
  assert.deepEqual(res.counts, {opportunities: 2, termEndingSoon: 0, termEnded: 0, tradeWindow: 2, servicedRecently: 0, goneQuiet: 2});
  assert.deepEqual(res.summary, {soldDeals: 3, oldestSaleMonths: 44});
  assert.equal(rows.find(r => r.dealId === 'revoked-deal')!.consent.status, 'revoked');
  assert.equal(rows.find(r => r.dealId === 'flagged')!.consent.status, 'unknown');
  assert.deepEqual((await call('B')).counts, {opportunities: 0, termEndingSoon: 0, termEnded: 0, tradeWindow: 0, servicedRecently: 0, goneQuiet: 0});
  assert.deepEqual((await call('B')).summary, {soldDeals: 0, oldestSaleMonths: null});
});
test('generation clamps UTC dates, writes events, skips missing leads and never recreates done/dismissed tasks', async () => {
  const {call, deal, lead, repositories} = await setup(); await deal('sale'); await deal('orphan', {customerId: 'no-leads', leadId: null});
  assert.equal(addOwnershipMonths('2024-01-31T09:00:00.000Z', 1), '2024-02-29T09:00:00.000Z');
  assert.equal(addOwnershipMonths('2023-01-31T09:00:00.000Z', 1), '2023-02-28T09:00:00.000Z');
  assert.deepEqual((await call('B', 'POST', '/ownership-cycle/generate', {})).data, {created: 0, skippedDeals: 0, leadsUpdated: 0});
  assert.equal((await repositories.forTenant('A').crmGet('lead', lead.id))!.version, 1);
  assert.deepEqual((await call('A', 'POST', '/ownership-cycle/generate', {})).data, {created: 2, skippedDeals: 1, leadsUpdated: 1});
  let l = (await call('A', 'GET', `/leads/${lead.id}`)).data as Lead;
  assert.deepEqual(l.followUps.map(t => [t.type, t.dueAt, t.cycleKey]), [['visit', '2023-12-31T12:00:00.000Z', 'ownership:sale:service-11'], ['call', '2025-12-31T12:00:00.000Z', 'ownership:sale:trade-35']]);
  await call('A', 'PUT', `/leads/${l.id}/follow-ups/${l.followUps[0].id}`, {version: 2, done: true});
  await call('A', 'PUT', `/leads/${l.id}/follow-ups/${l.followUps[1].id}`, {version: 3, dismissed: true});
  assert.deepEqual((await call('A', 'POST', '/ownership-cycle/generate', {})).data, {created: 0, skippedDeals: 1, leadsUpdated: 0});
  l = (await call('A', 'GET', `/leads/${lead.id}`)).data; assert.equal(l.followUps.length, 2);
  assert.equal(repositories.eventsForTest('A').at(-1)!.type, 'lead.updated');
  assert.ok(repositories.eventsForTest('A').every(e => !('summary' in e) && !('name' in e)));
  assert.equal((await call('A', 'POST', '/ownership-cycle/generate', {extra: true})).status, 400);
});
test('generation chooses most recent customer lead and respects task/activity/byte limits', async () => {
  for (const limit of ['tasks', 'activities', 'bytes']) {
    const {call, deal, makeLead, lead, save, repositories} = await setup();
    const second = await makeLead('unused', lead.customerId); second.createdAt = '2026-10-20T00:00:00Z';
    second.version++; await save(second, 1);
    await deal('fallback', {leadId: 'missing'});
    const full = (await repositories.forTenant('A').crmGet('lead', second.id))!;
    if (limit === 'tasks') full.followUps = Array.from({length: 200}, (_, i) => ({id: `t${i}`, type: 'call', done: false, dueAt: now.toISOString()}));
    if (limit === 'activities') full.activities = Array.from({length: 400}, (_, i) => ({id: `a${i}`, kind: 'stage', actorId: 'userA', timestamp: now.toISOString(), summary: 'History'}));
    if (limit === 'bytes') full.vehicleDescription = 'x'.repeat(250000);
    full.version++; await save(full, 2);
    assert.deepEqual((await call('A', 'POST', '/ownership-cycle/generate', {})).data, {created: 0, skippedDeals: 1, leadsUpdated: 0});
    assert.equal((await repositories.forTenant('A').crmGet('lead', lead.id))!.followUps.length, 0);
  }
});
test('snooze/dismiss log history, control overdue, validate actions and isolate tenants', async () => {
  const {call, lead} = await setup();
  const path = `/leads/${lead.id}/follow-ups`;
  const created = await call('A', 'POST', path, {version: 1, type: 'visit', dueAt: '2020-01-01T00:00:00Z'});
  const taskPath = `${path}/${created.data.followUps[0].id}`;
  for (const b of [{}, {done: true, dismissed: true}, {dueAt: now.toISOString(), done: false}, {dismissed: 'yes'}, {dueAt: 'bad'}]) assert.equal((await call('A', 'PUT', taskPath, {version: 2, ...b})).status, 400);
  const snoozed = await call('A', 'PUT', taskPath, {version: 2, dueAt: '2020-01-31T00:00:00Z'});
  assert.match(snoozed.data.activities.at(-1).summary, /Snoozed visit: .* → /);
  assert.equal(snoozed.data.followUps[0].dueAt, '2020-01-31T00:00:00.000Z');
  assert.equal((await call('A', 'PUT', taskPath, {version: 3, dismissed: true})).data.overdue, false);
  assert.equal((await call('A', 'GET', '/leads')).data[0].overdue, false);
  assert.equal((await call('A', 'PUT', taskPath, {version: 4, dismissed: false})).data.overdue, true);
  assert.equal((await call('B', 'PUT', taskPath, {version: 5, dismissed: true})).status, 404);
  assert.equal((await call('A', 'PUT', taskPath, {version: 4, done: true})).status, 409);
});
test('customer timeline combines multiple leads and deals, preserves communications and isolates customers/tenants', async () => {
  const {call, lead, makeLead, deal} = await setup();
  const second = await makeLead('unused', lead.customerId), other = await makeLead('Other');
  await call('A', 'POST', `/leads/${second.id}/communications`, {version: 1, type: 'visit', direction: 'inbound', summary: 'Service visit', timestamp: '2026-09-01T00:00:00Z'});
  await deal('sale'); await deal('second-sale', {leadId: second.id}); await deal('other-sale', {customerId: other.customerId, leadId: other.id});
  const customer = (await call('A', 'GET', `/customers/${lead.customerId}`)).data;
  const timeline = customer.timeline as CustomerTimelineEntry[];
  assert.equal(customer.communications.length, 1); assert.equal(timeline.length, 5);
  assert.ok(timeline.some(a => a.kind === 'communication' && a.leadId === second.id)); assert.ok(timeline.some(a => a.kind === 'stage' && a.leadId === lead.id));
  assert.equal(timeline.filter(a => a.kind === 'deal').length, 2);
  assert.ok(timeline.every(a => a.leadId !== other.id && a.dealId !== 'other-sale'));
  assert.deepEqual(timeline.map(a => a.timestamp), timeline.map(a => a.timestamp).sort().reverse());
  assert.equal((await call('B', 'GET', `/customers/${lead.customerId}`)).status, 404);
});

test('fallback generation coalesces deals on a lead and concurrent re-runs cannot duplicate tasks', async () => {
  const {call, deal, makeLead, lead, save, repositories} = await setup();
  const recent = await makeLead('unused', lead.customerId); recent.createdAt = '2026-10-20T00:00:00Z'; recent.version++; await save(recent, 1);
  await deal('one', {leadId: null}); await deal('two', {leadId: 'foreign-lead'});
  const results = await Promise.all([1, 2].map(() => call('A', 'POST', '/ownership-cycle/generate', {})));
  assert.ok(results.some(r => r.status === 200)); assert.ok(results.every(r => [200, 409].includes(r.status)));
  assert.equal((await call('A', 'POST', '/ownership-cycle/generate', {})).data.created, 0);
  assert.equal((await repositories.forTenant('A').crmGet('lead', recent.id))!.followUps.length, 4);
  assert.equal((await repositories.forTenant('A').crmGet('lead', lead.id))!.followUps.length, 0);
  assert.deepEqual((await call('B', 'GET', '/leads')).data, []);
});
const roRecord = (overrides: Partial<RepairOrder>): RepairOrder => ({id: 'ro-1', tenantId: 'A', version: 1, createdAt: '2026-10-10T12:00:00.000Z', updatedAt: '2026-10-10T12:00:00.000Z', kind: 'repair-order', appointmentId: null, customerId: 'unset', customerName: 'Jamie', vehicleId: null, vehicleDescription: '2016 Honda Civic', payType: 'customer-pay', status: 'completed', advisorId: null, concern: 'Noise', lineItems: [], ...overrides});
const apptRecord = (overrides: Partial<ServiceAppointment>): ServiceAppointment => ({id: 'appt-1', tenantId: 'A', version: 1, createdAt: '2026-10-01T12:00:00.000Z', updatedAt: '2026-10-01T12:00:00.000Z', kind: 'service-appointment', customerId: 'unset', customerName: 'Jamie', vehicleId: null, vehicleDescription: '2016 Honda Civic', advisorId: null, scheduledStart: '2026-10-05T12:00:00.000Z', scheduledEnd: '2026-10-05T13:00:00.000Z', concern: 'Check', status: 'done', ...overrides});
test('service-to-sales fires on a recent RO for this car, reconciles to the RO, and suppresses gone-quiet', async () => {
  const {call, save, lead, deal, vehicle} = await setup();
  await deal('sale');
  await save(roRecord({id: 'ro-recent', customerId: lead.customerId, vehicleId: vehicle.id}));
  const res = await call();
  const row = (res.data as EquityMiningEntry[]).find(r => r.dealId === 'sale')!;
  assert.equal(row.servicedRecently, true); assert.equal(row.goneQuiet, false);
  assert.deepEqual(row.service, {lastVisitAt: '2026-10-10T12:00:00.000Z', visitsSinceSale: 1, recentVisitAt: '2026-10-10T12:00:00.000Z', recentVisitSameVehicle: true});
  assert.ok(row.reasons.some(r => r === 'Serviced here in the last 90 days: the visit on 2026-10-10 was for this car, and the car bought here is 10 years old and owned 44 months (thresholds: 6 years old or 36 months owned).'));
  assert.ok(!row.reasons.some(r => /missing visits/.test(r)));
  assert.equal(res.counts.servicedRecently, 1); assert.equal(res.counts.goneQuiet, 0);
});
test('service-to-sales names a customer-only visit honestly; appointments count, no-shows and 91-day-old visits do not', async () => {
  const {call, save, lead, deal} = await setup();
  await deal('sale');
  await save(roRecord({id: 'ro-old', customerId: lead.customerId, createdAt: '2026-07-20T12:00:00.000Z', updatedAt: '2026-07-20T12:00:00.000Z'}));
  await save(apptRecord({id: 'appt-noshow', customerId: lead.customerId, status: 'no-show', scheduledStart: '2026-10-12T12:00:00.000Z'}));
  let row = ((await call()).data as EquityMiningEntry[]).find(r => r.dealId === 'sale')!;
  assert.equal(row.servicedRecently, false); assert.equal(row.service.recentVisitAt, null); assert.equal(row.service.visitsSinceSale, 1);
  await save(apptRecord({id: 'appt-done', customerId: lead.customerId, vehicleId: null}));
  row = ((await call()).data as EquityMiningEntry[]).find(r => r.dealId === 'sale')!;
  assert.equal(row.servicedRecently, true); assert.equal(row.service.recentVisitSameVehicle, false);
  assert.ok(row.reasons.some(r => /on this customer's record \(not recorded as this car\)/.test(r)));
  assert.deepEqual((await call('B')).data, []);
});
test('gone-quiet needs 18 months and no visit since the sale; a pre-sale visit does not count', async () => {
  const {call, save, lead, deal} = await setup();
  await deal('sale');
  await save(roRecord({id: 'ro-before-sale', customerId: lead.customerId, createdAt: '2022-06-01T12:00:00.000Z', updatedAt: '2022-06-01T12:00:00.000Z'}));
  let row = ((await call()).data as EquityMiningEntry[]).find(r => r.dealId === 'sale')!;
  assert.equal(row.goneQuiet, true); assert.equal(row.service.visitsSinceSale, 0);
  assert.ok(row.reasons.some(r => r.includes('based on missing visits in our records only')));
  await save(roRecord({id: 'ro-after-sale', customerId: lead.customerId, createdAt: '2024-05-01T12:00:00.000Z', updatedAt: '2024-05-01T12:00:00.000Z'}));
  row = ((await call()).data as EquityMiningEntry[]).find(r => r.dealId === 'sale')!;
  assert.equal(row.goneQuiet, false); assert.equal(row.service.visitsSinceSale, 1); assert.equal(row.service.lastVisitAt, '2024-05-01T12:00:00.000Z');
  // Helper boundaries: 17 months never fires; 90 days exactly is recent; the age/months gate is an OR.
  const base = {saleDate: '2023-01-31T12:00:00.000Z', vehicleId: 'v', visits: [], soldDealCount: 1, anyTradeRecorded: false, now};
  assert.equal(equityServiceSignals({...base, monthsOwned: 17, vehicleAgeYears: 10}).goneQuiet, false);
  assert.equal(equityServiceSignals({...base, monthsOwned: 18, vehicleAgeYears: 10}).goneQuiet, true);
  const recent = [{at: '2026-07-21T12:00:00.000Z', vehicleId: 'v'}];
  assert.equal(equityServiceSignals({...base, monthsOwned: 20, vehicleAgeYears: 5, visits: recent}).servicedRecently, false);
  assert.equal(equityServiceSignals({...base, monthsOwned: 36, vehicleAgeYears: 5, visits: recent}).servicedRecently, true);
  assert.equal(equityServiceSignals({...base, monthsOwned: 20, vehicleAgeYears: 6, visits: recent}).servicedRecently, true);
});
test('repeat-buyer badge comes from a second sold deal or a recorded trade, and never creates a row alone', async () => {
  const {call, deal, makeLead} = await setup();
  await deal('one'); await deal('two');
  let rows = (await call()).data as EquityMiningEntry[];
  assert.equal(rows.length, 2); assert.ok(rows.every(r => r.repeatBuyer));
  const trader = await makeLead('Trader');
  await deal('with-trade', {customerId: trader.customerId, leadId: trader.id, trade: {year: '2018', make: 'Ford', model: 'Focus', vin: '1FAHP3F20CL000001', allowance: 500000, payoff: 300000, actualCashValue: 480000}});
  rows = (await call()).data as EquityMiningEntry[];
  assert.equal(rows.find(r => r.dealId === 'with-trade')!.repeatBuyer, true);
  const fresh = await makeLead('Fresh');
  for (const id of ['fresh-1', 'fresh-2']) await deal(id, {customerId: fresh.customerId, leadId: fresh.id, type: 'cash', history: [], updatedAt: '2026-10-01T12:00:00.000Z'});
  const searched = await call('A', 'GET', '/equity-mining', undefined, {search: 'Fresh'});
  assert.deepEqual(searched.data, []); assert.equal(searched.summary.soldDeals, 5);
});
test('declined work lists declined and pending recommendations at 90+ days with status, price and consent, capped at 50', async () => {
  const {call, save, lead, makeLead} = await setup();
  const rec = (id: string, status: 'declined' | 'pending' | 'approved', price: number, decidedAt?: string) => ({id, inspectionItemId: `insp-${id}`, description: `Work ${id}`, estimatedPriceCents: price, status, lines: [], lineIds: [], ...(decidedAt ? {decidedAt} : {})});
  await save(roRecord({id: 'ro-declined', customerId: lead.customerId, recommendations: [rec('brakes', 'declined', 45000, '2026-06-01T12:00:00.000Z'), rec('tires', 'approved', 30000, '2026-06-01T12:00:00.000Z'), rec('fresh', 'declined', 10000, '2026-10-01T12:00:00.000Z')]}));
  await save(roRecord({id: 'ro-pending', customerId: lead.customerId, createdAt: '2026-06-15T12:00:00.000Z', updatedAt: '2026-06-15T12:00:00.000Z', recommendations: [rec('battery', 'pending', 22000)]}));
  const revokedLead = await makeLead('Revoked Rita');
  const customer = (await call('A', 'GET', `/customers/${revokedLead.customerId}`)).data;
  await call('A', 'PUT', `/customers/${revokedLead.customerId}`, {version: customer.version, name: 'Revoked Rita', phone: '', email: '', address: '', notes: '', consent: {status: 'revoked', timestamp: '2026-10-01T00:00:00.000Z', source: 'test'}});
  await save(roRecord({id: 'ro-revoked', customerId: revokedLead.customerId, customerName: 'Revoked Rita', recommendations: [rec('shocks', 'declined', 61000, '2026-05-01T12:00:00.000Z')]}));
  const res = await call();
  assert.equal(res.declinedTotal, 3); assert.equal(res.declinedWork.length, 3);
  const brakes = res.declinedWork.find((r: {recommendationId: string}) => r.recommendationId === 'brakes')!;
  assert.equal(brakes.status, 'declined'); assert.equal(brakes.estimatedPriceCents, 45000); assert.equal(brakes.daysSince, 140); assert.equal(brakes.repairOrderId, 'ro-declined'); assert.equal(brakes.customer.id, lead.customerId); assert.equal(brakes.leadId, lead.id);
  const battery = res.declinedWork.find((r: {recommendationId: string}) => r.recommendationId === 'battery')!;
  assert.equal(battery.status, 'pending'); assert.equal(battery.daysSince, 126);
  assert.equal(res.declinedWork.find((r: {recommendationId: string}) => r.recommendationId === 'shocks')!.consent.status, 'revoked');
  assert.deepEqual(res.declinedWork.map((r: {daysSince: number}) => r.daysSince), [171, 140, 126]);
  assert.deepEqual((await call('A', 'GET', '/equity-mining', undefined, {search: 'Rita'})).declinedWork.map((r: {recommendationId: string}) => r.recommendationId), ['shocks']);
  const other = await call('B'); assert.deepEqual(other.declinedWork, []); assert.equal(other.declinedTotal, 0);
  for (let i = 0; i < 55; i++) await save(roRecord({id: `ro-cap-${i}`, customerId: lead.customerId, recommendations: [rec(`cap-${i}`, 'declined', 1000, '2026-01-01T12:00:00.000Z')]}));
  const capped = await call();
  assert.equal(capped.declinedWork.length, 50); assert.equal(capped.declinedTotal, 58);
});
test('indexed joins return the exact payload for repeat customers with several deals, leads and declined recommendations (#246)', async () => {
  const {call, save, lead, makeLead, deal} = await setup();
  // A second lead for the same customer: the deal-linked lead must win for its
  // own deal, and the most-recent-lead fallback must match ownershipLead order.
  const lead2 = await makeLead('Jamie', lead.customerId);
  const mostRecent = [lead, lead2].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))[0];
  await deal('d1');
  await deal('d2', {leadId: 'no-such-lead'});
  const solo = await makeLead('Solo');
  await deal('solo-deal', {customerId: solo.customerId, leadId: solo.id});
  const rec = (id: string) => ({id, inspectionItemId: `insp-${id}`, description: `Work ${id}`, estimatedPriceCents: 1000, status: 'declined' as const, lines: [], lineIds: [], decidedAt: '2026-05-01T12:00:00.000Z'});
  await save(roRecord({id: 'ro-a', customerId: lead.customerId, recommendations: [rec('a1'), rec('a2')]}));
  await save(roRecord({id: 'ro-b', customerId: lead.customerId, recommendations: [rec('b1'), rec('b2')]}));
  const res = await call();
  const rows = res.data as EquityMiningEntry[];
  assert.deepEqual(rows.map(r => r.dealId), ['d1', 'd2', 'solo-deal']);
  assert.equal(rows[0].leadId, lead.id);
  assert.equal(rows[1].leadId, mostRecent.id);
  assert.ok(rows.slice(0, 2).every(r => r.repeatBuyer));
  assert.equal(rows[2].repeatBuyer, false);
  assert.deepEqual(res.counts, {opportunities: 3, termEndingSoon: 0, termEnded: 0, tradeWindow: 3, servicedRecently: 2, goneQuiet: 1});
  assert.deepEqual(res.summary, {soldDeals: 3, oldestSaleMonths: 44});
  assert.equal(res.declinedTotal, 4);
  assert.deepEqual(res.declinedWork.map((r: {recommendationId: string}) => r.recommendationId), ['a1', 'a2', 'b1', 'b2']);
  assert.ok(res.declinedWork.every((r: {leadId: string; daysSince: number}) => r.leadId === lead.id && r.daysSince === 171));
  const searched = await call('A', 'GET', '/equity-mining', undefined, {search: 'Solo'});
  assert.deepEqual((searched.data as EquityMiningEntry[]).map(r => r.dealId), ['solo-deal']);
  assert.equal(searched.declinedTotal, 0); assert.equal(searched.summary.soldDeals, 3);
});

function equityDynamo(partitions: Map<string, Map<string, unknown>>, pageSize = 1) {
  const reads = {transactions: 0, primary: 0, items: 0, bytes: 0, saleRows: 0, pk: 'TENANT#A', failWrite: '', migrating: false, steps: [] as [string, string | undefined][], gets: [] as string[], queries: [] as string[]};
  const count = (item: unknown) => {
    reads.items++;
    reads.bytes += Buffer.byteLength(JSON.stringify(item));
    return item;
  };
  const dynamo = new DynamoRepositories('table', {send: async (command: GetCommand | QueryCommand | PutCommand | TransactWriteCommand) => {
    const rows = partitions.get(reads.pk)!;
    if (command instanceof TransactWriteCommand) {
      reads.transactions++;
      const items = command.input.TransactItems!;
      assert.ok(items.length <= 100);
      assert.equal(new Set(items.map(i => (i.Put?.Item ?? i.Delete?.Key ?? i.ConditionCheck?.Key)?.SK)).size, items.length);
      if (items.some(item => item.Put?.Item?.SK === reads.failWrite)) throw new Error('index write failed');
      for (const {Put, Delete, ConditionCheck} of items) {
        const key = (Put?.Item ?? Delete?.Key ?? ConditionCheck?.Key)!;
        assert.equal(key.PK, reads.pk);
        if (Put && key.SK.startsWith('EQUITY-PROJECTION#')) {
          assert.equal(Put.ExpressionAttributeValues?.[':v'], (rows.get(key.SK) as {version: number} | undefined)?.version);
        }
        if (ConditionCheck && key.SK.startsWith('VEHICLE#')) continue;
        if (ConditionCheck?.ConditionExpression === 'attribute_not_exists(PK)') { assert.ok(!rows.has(key.SK)); continue; }
        if (ConditionCheck) {
          assert.equal((rows.get(key.SK) as CrmEntity).version, ConditionCheck.ExpressionAttributeValues![':v']);
        } else if (Delete) rows.delete(key.SK);
        else rows.set(key.SK, key.data);
      }
      return {};
    }
    if (command instanceof PutCommand) {
      const {PK, SK, data} = command.input.Item!;
      assert.equal(PK, reads.pk);
      if (SK.startsWith('!BACKFILL#')) {
        assert.equal(command.input.ExpressionAttributeValues?.[':expected'], rows.get(SK));
        rows.set(SK, command.input.Item!.cursor);
        return {};
      }
      assert.match(SK, /^EQUITY-(INDEX|PROJECTION)#ready$/);
      assert.equal(data, true);
      rows.set(SK, data);
      return {};
    }
    assert.equal(command.input.ConsistentRead, true);
    if (command instanceof GetCommand) {
      const {PK, SK} = command.input.Key!;
      assert.equal(PK, reads.pk);
      if (SK.startsWith('!BACKFILL#')) { reads.migrating = true; return {Item: {cursor: rows.get(SK)}}; }
      assert.match(SK, /^(EQUITY-INDEX|EQUITY-PROJECTION|EQUITY-PROJECTION-SALE|CUSTOMER|VEHICLE|DEAL|LEAD|REPAIR-ORDER|SERVICE-APPOINTMENT|LEADLIST|SERVICEBOARD)#/);
      reads.gets.push(SK);
      return rows.has(SK) ? {Item: count({PK, SK, data: rows.get(SK)})} : {};
    }
    assert.ok(command instanceof QueryCommand);
    const input = command.input;
    const {':pk': PK, ':lo': lo, ':hi': hi, ':prefix': prefix = 'EQUITY-PROJECTION#'} = input.ExpressionAttributeValues!;
    assert.equal(input.KeyConditionExpression, lo ? 'PK = :pk AND SK BETWEEN :lo AND :hi' : 'PK = :pk AND begins_with(SK, :prefix)');
    assert.equal(PK, reads.pk);
    assert.equal(input.Limit, reads.migrating ? budget : 100);
    const limit = Math.min(pageSize, input.Limit!);
    if (prefix === 'CUSTOMER#') reads.migrating = false;
    assert.equal(input.FilterExpression, undefined);
    reads.queries.push(prefix);
    if (!prefix.startsWith('EQUITY-') && prefix !== 'CUSTOMER#') {
      if (rows.has('EQUITY-INDEX#ready')) {
        if (reads.migrating) assert.equal(prefix, 'DEAL#');
        else assert.match(prefix, /^(LEAD|REPAIR-ORDER|SERVICE-APPOINTMENT)#$/);
      }
      assert.match(prefix, /^(DEAL|LEAD|REPAIR-ORDER|SERVICE-APPOINTMENT)#$/);
      if (reads.migrating) {
        assert.ok(input.ProjectionExpression);
        reads.migrating = false;
        reads.steps.push([prefix, input.ExclusiveStartKey?.SK]);
      }
    }
    const keys = [...rows.keys()].filter(key => lo ? key >= lo && key <= hi : key.startsWith(prefix)).sort();
    const offset = input.ExclusiveStartKey ? keys.indexOf(input.ExclusiveStartKey.SK) + 1 : 0;
    if (input.ExclusiveStartKey) {
      assert.equal(input.ExclusiveStartKey.PK, reads.pk);
      assert.ok(offset > 0);
    }
    const fields = input.ProjectionExpression?.split(', ').map(path => input.ExpressionAttributeNames![path.split('.')[1]]);
    if (prefix === 'CUSTOMER#' && !fields?.includes('version')) assert.deepEqual(fields, ['id', 'tenantId', 'name', 'consent']);
    const Items = keys.slice(offset, offset + limit).map(SK => {
      const row = rows.get(SK) as Record<string, unknown>;
      return fields ? {data: Object.fromEntries(fields.map(field => [field, row[field]]))} : {PK, SK, data: row};
    });
    Items.forEach(count);
    if (prefix.startsWith('EQUITY-PROJECTION-SALE#')) reads.saleRows += Items.length;
    if (['CUSTOMER#', 'DEAL#', 'EQUITY-SOLD#', 'EQUITY-PROJECTION#'].includes(prefix)) reads.primary += Items.length;
    return {Items, LastEvaluatedKey: offset + limit < keys.length ? {PK, SK: keys[offset + limit - 1]} : undefined};
  }} as unknown as DynamoDBDocumentClient);
  return {reads, dynamo};
}

test('equity payload matches the stage-1 golden byte for byte', async () => {
  const {repositories, save, deal, vehicle, lead} = await setup();
  const date = '2021-06-01T12:00:00.000Z';
  const customer = (await repositories.forTenant('A').crmGet('customer', lead.customerId))!;
  for (const [tenantId, name] of [['A', 'Jamie'], ['B', 'Private']]) {
    const repo = repositories.forTenant(tenantId);
    await save({...customer, id: 'customer', tenantId, name, consent: {status: 'revoked', timestamp: date, source: 'test'}});
    await save({...lead, id: 'linked', tenantId, customerId: 'customer', createdAt: date});
    await save({...lead, id: 'latest', tenantId, customerId: 'customer'});
    const v = {...vehicle, id: 'vehicle', tenantId, stockNumber: 'S2', vin: '1HGCM82633A004353'};
    await repo.create(v, {id: 'new-vehicle', tenantId, actorId: 'userA', aggregateId: v.id, aggregateVersion: 1, type: 'vehicle.created', occurredAt: date, deliveryStatus: 'pending'});
  }
  const sold = await deal('old', {customerId: 'customer', vehicleId: 'vehicle', leadId: 'linked', history: [], updatedAt: date});
  await save({...sold, tenantId: 'B'});
  await deal('newer', {customerId: 'customer', vehicleId: 'vehicle', leadId: 'missing', history: [], updatedAt: '2024-01-01T12:00:00.000Z'});
  const reversed = await deal('working', {customerId: 'customer'});
  await save({...reversed, version: 2, status: 'working'}, 1);
  await deal('orphan', {customerId: 'missing', vehicleId: 'missing'});
  await save({id: 'visit', tenantId: 'A', version: 1, createdAt: date, updatedAt: date, kind: 'repair-order', customerId: 'customer', vehicleId: 'vehicle', vehicleDescription: '2016 Civic',
    recommendations: Array.from({length: 54}, (_, i) => ({id: `rec-${i}`, description: 'Service', status: i % 2 ? 'pending' : 'declined', estimatedPriceCents: 12345}))
  } as RepairOrder);
  for (const [id, status, scheduledStart] of [['recent', 'scheduled', '2026-09-01T12:00:00.000Z'], ['future', 'scheduled', '2026-11-01T12:00:00.000Z'], ['missed', 'no-show', '2026-10-01T12:00:00.000Z']]) {
    await save({id, tenantId: 'A', version: 1, createdAt: date, updatedAt: date, kind: 'service-appointment', customerId: 'customer', vehicleId: 'vehicle', status, scheduledStart} as ServiceAppointment);
  }
  // Use the same seeded records as offline Dynamo rows, with a cursor after
  // every evaluated item, including the projected backfill pages.
  const partitions = new Map<string, Map<string, unknown>>();
  for (const tenantId of ['A', 'B']) {
    const repo = repositories.forTenant(tenantId);
    const rows = new Map();
    for (const kind of ['deal', 'customer', 'lead', 'repair-order', 'service-appointment'] as const) {
      for (const row of await repo.crmList(kind)) rows.set(`${kind.toUpperCase()}#${row.id}`, row);
    }
    for (const row of await repo.list({})) rows.set(`VEHICLE#${row.id}`, row);
    partitions.set(`TENANT#${tenantId}`, rows);
  }
  const {reads, dynamo} = equityDynamo(partitions);
  for (const [label, tenantId, search] of [['all', 'A', undefined], ['match', 'A', 'jAM'], ['miss', 'A', 'private'], ['other', 'B', undefined]] as const) {
    const fixture = new URL(`./fixtures/equity-stage1-${label === 'match' ? 'all' : label}.json`, import.meta.url);
    const body = readFileSync(fixture, 'utf8');
    reads.pk = `TENANT#${tenantId}`;
    for (const factory of [repositories, dynamo]) {
      const result = await crm({method: 'GET', path: '/equity-mining', query: search ? {search} : undefined},
        {tenantId, userId: `user${tenantId}`, role: 'staff'}, factory.forTenant(tenantId), now);
      assert.equal(result.statusCode, 200);
      assert.equal(result.body, body, `${factory.constructor.name}: ${label}`);
    }
  }
  for (const [pk, rows] of partitions) {
    reads.pk = pk;
    const repo = dynamo.forTenant(pk.slice('TENANT#'.length));
    const fallback = await repo.equityMining({now, search: ''});
    for (let i = 0; i < 100 && !rows.has('EQUITY-PROJECTION#ready'); i++) {
      assert.deepEqual(await repo.equityMining({now, search: ''}), fallback);
    }
    assert.equal(rows.get('EQUITY-PROJECTION#ready'), true);
    for (const search of ['', 'jam', 'private']) {
      assert.deepEqual(await repo.equityMining({now, search}), await repositories.forTenant(pk.slice(7)).equityMining({now, search}));
    }
  }
  assert.ok(reads.queries.includes('EQUITY-SOLD#'));
  assert.ok(reads.queries.includes('EQUITY-BY-CUSTOMER#customer#LEAD#'));
  assert.ok(reads.gets.includes('DEAL#old'));
  assert.ok(!reads.gets.includes('DEAL#working') && !reads.gets.includes('DEAL#orphan'));
  for (const rows of partitions.values()) assert.equal(rows.get('EQUITY-INDEX#ready'), true);
});

test('ready equity index reads details only for the match across 201 sold customers', async () => {
  const {repositories, vehicle, lead, deal} = await setup();
  const customer = (await repositories.forTenant('A').crmGet('customer', lead.customerId))!;
  const sold = await deal('template');
  const rows = new Map<string, unknown>();
  for (let i = 0; i <= 200; i++) {
    const customerId = `c${i}`, vehicleId = `v${i}`, leadId = `l${i}`;
    const base = {tenantId: 'A', version: 1, customerId, vehicleId, createdAt: '2025-01-01T00:00:00Z'};
    rows.set('CUSTOMER#' + customerId, {...customer, id: customerId, name: i ? 'Other' : 'Jamie'});
    rows.set('VEHICLE#' + vehicleId, {...vehicle, id: vehicleId});
    rows.set('LEAD#' + leadId, {...lead, id: leadId, customerId});
    rows.set(`DEAL#d${i}`, {...sold, id: `d${i}`, customerId, vehicleId, leadId});
    rows.set(`REPAIR-ORDER#r${i}`, {...base, id: `r${i}`, vehicleDescription: 'Civic',
      recommendations: [{id: 'rec', status: 'declined', description: 'Service', estimatedPriceCents: 15000}]});
    rows.set(`SERVICE-APPOINTMENT#a${i}`, {...base, id: `a${i}`, status: 'scheduled', scheduledStart: '2026-09-01T12:00:00Z'});
  }
  const {reads, dynamo} = equityDynamo(new Map([['TENANT#A', rows]]), 100);
  const repo = dynamo.forTenant('A');
  const warm = await repo.equityMining({search: 'jam', now});
  const count = () => [...rows.keys()].filter(k => k.startsWith('EQUITY-SOLD#') || k.startsWith('EQUITY-BY-CUSTOMER#')).length;
  const pages = Math.ceil(201 / budget);
  assert.equal(count(), budget);
  assert.ok(!rows.has('EQUITY-INDEX#ready'));
  const steps = [...reads.steps];
  for (let i = 1; i < 4 * pages; i++) {
    const fresh = equityDynamo(new Map([['TENANT#A', rows]]), 100);
    assert.deepEqual(await fresh.dynamo.forTenant('A').equityMining({search: 'jam', now}), warm);
    assert.equal(rows.has('EQUITY-INDEX#ready'), i === 4 * pages - 1);
    assert.equal(count(), Math.floor(i / pages) * 201 + Math.min(201, (i % pages + 1) * budget));
    steps.push(...fresh.reads.steps);
  }
  for (const prefix of ['DEAL#', 'LEAD#', 'REPAIR-ORDER#', 'SERVICE-APPOINTMENT#']) {
    const keys = [...rows.keys()].filter(k => k.startsWith(prefix)).sort();
    assert.deepEqual(steps.splice(0, pages), Array.from({length: pages}, (_, i) => [prefix, keys[i * budget - 1]]));
  }
  assert.equal(steps.length, 0);
  reads.queries.length = reads.gets.length = 0;
  for (let i = 0; i < 2 * pages; i++) assert.deepEqual(await repo.equityMining({search: 'jam', now}), warm);
  assert.equal(rows.get('EQUITY-PROJECTION#ready'), true);
  reads.queries.length = reads.gets.length = reads.primary = 0;
  const result = await repo.equityMining({search: 'jam', now});
  assert.equal(reads.primary, 201);
  assert.deepEqual(result, warm);
  assert.deepEqual(result.summary, {soldDeals: 201, oldestSaleMonths: 44});
  assert.equal(result.declinedTotal, 1);
  assert.equal(result.declinedWork[0].leadId, 'l0');
  assert.deepEqual(result.data.map(row => row.dealId), ['d0']);
  assert.equal(result.counts.servicedRecently, 1);
  assert.deepEqual(reads.queries, ['EQUITY-PROJECTION#', 'EQUITY-PROJECTION#', 'EQUITY-PROJECTION#', 'EQUITY-PROJECTION#',
    'EQUITY-BY-CUSTOMER#c0#REPAIR-ORDER#', 'EQUITY-BY-CUSTOMER#c0#SERVICE-APPOINTMENT#', 'EQUITY-BY-CUSTOMER#c0#LEAD#',
    'EQUITY-PROJECTION-SALE#c0#']);
  assert.deepEqual(reads.gets, ['EQUITY-INDEX#ready', 'EQUITY-PROJECTION#ready', 'REPAIR-ORDER#r0', 'SERVICE-APPOINTMENT#a0', 'LEAD#l0', 'DEAL#d0', 'VEHICLE#v0']);
});

test('equity indexes follow sold transitions, customer moves and migration creates in both repositories', async () => {
  const {repositories, vehicle, lead, deal} = await setup();
  const customer = (await repositories.forTenant('A').crmGet('customer', lead.customerId))!;
  const sold = await deal('sale', {customerId: 'one', leadId: 'linked'});
  const rows = new Map<string, unknown>([['EQUITY-INDEX#ready', true], ['VEHICLE#' + vehicle.id, vehicle]]);
  const {dynamo} = equityDynamo(new Map([['TENANT#A', rows]]));
  for (const factory of [new MemoryRepositories(), dynamo]) {
    const repo = factory.forTenant('A');
    const event = {id: 'vehicle', actorId: 'userA', tenantId: 'A', aggregateId: vehicle.id, aggregateVersion: 1,
      occurredAt: now.toISOString(), deliveryStatus: 'pending' as const, type: 'vehicle.created' as const};
    if (factory instanceof MemoryRepositories) await repo.create(vehicle, event);
    const save = async (record: CrmEntity) => repo.crmWrite([{record, expectedVersion: record.version - 1,
      event: {...event, id: record.id + record.version, aggregateId: record.id, aggregateVersion: record.version,
        type: `${record.kind}.${record.version === 1 ? 'created' : 'updated'}` as 'lead.created'}}]);
    await save({...customer, id: 'one', name: 'First'});
    await save({...customer, id: 'two', name: 'Second'});
    const linked = {...lead, id: 'linked', customerId: 'one'};
    const totals = {count: 2};
    await repo.commitMigration({expectedVersion: 0, guards: [{vehicleId: vehicle.id, expectedVersion: vehicle.version}],
      report: {id: 'import', tenantId: 'A', actorId: 'userA', createdAt: now.toISOString(), entity: 'deals', rows: [], columns: [], expected: totals, actual: totals},
      event: {...event, id: 'import', aggregateId: 'import', type: 'migration.imported'},
      writes: [{record: linked, event: {...event, id: linked.id, aggregateId: linked.id, type: 'lead.created'}},
        {record: sold, event: {...event, id: sold.id, aggregateId: sold.id, type: 'deal.created'}}]});
    const mine = (search = '') => repo.equityMining({now, search});
    assert.equal((await mine()).data[0].leadId, 'linked');
    await save({...sold, status: 'working', version: 2});
    assert.equal((await mine()).summary.soldDeals, 0);
    await save({...sold, version: 3});
    assert.equal((await mine()).summary.soldDeals, 1);
    const base = {tenantId: 'A', version: 1, customerId: 'one', vehicleId: vehicle.id, createdAt: '2025-01-01T00:00:00Z'};
    const ro = {...base, kind: 'repair-order', id: 'ro', recommendations: [{id: 'rec', status: 'pending'}]} as RepairOrder;
    const appt = {...base, kind: 'service-appointment', id: 'appt', status: 'scheduled', scheduledStart: base.createdAt} as ServiceAppointment;
    await save(ro);
    await save(appt);
    assert.equal((await mine()).data[0].service.visitsSinceSale, 2);
    for (const record of [linked, ro, appt]) {
      await save({...record, customerId: 'two', version: 2});
      if (factory === dynamo) {
        const suffix = `#${record.kind.toUpperCase()}#${record.id}`;
        assert.ok(!rows.has('EQUITY-BY-CUSTOMER#one' + suffix));
        assert.deepEqual(rows.get('EQUITY-BY-CUSTOMER#two' + suffix), {id: record.id});
      }
    }
    const first = await mine('first');
    assert.equal(first.data[0].leadId, null);
    assert.equal(first.data[0].service.visitsSinceSale, 0);
    assert.equal(first.declinedTotal, 0);
    assert.equal((await mine('second')).declinedWork[0].leadId, 'linked');
  }
});

test('a sale reversed between equity pages stays out of both fallback and indexed results', async () => {
  const {deal, lead, repositories} = await setup();
  const sale = await deal('first');
  const customer = await repositories.forTenant('A').crmGet('customer', lead.customerId);
  const rows = new Map<string, unknown>([['DEAL#first', sale], ['DEAL#second', {...sale, id: 'second'}],
    ['CUSTOMER#' + lead.customerId, customer]]);
  const fresh = () => equityDynamo(new Map([['TENANT#A', rows]])).dynamo.forTenant('A');
  const mine = () => fresh().equityMining({now, search: ''});
  assert.equal((await mine()).summary.soldDeals, 2);
  assert.ok(rows.has('EQUITY-SOLD#first'));
  await fresh().crmWrite([{record: {...sale, version: 2, status: 'working'}, expectedVersion: 1,
    event: {id: 'reverse', tenantId: 'A', actorId: 'userA', aggregateId: sale.id, aggregateVersion: 2,
      type: 'deal.updated', occurredAt: now.toISOString(), deliveryStatus: 'pending'}}]);
  const fallback = await mine();
  assert.equal(fallback.summary.soldDeals, 1);
  for (let i = 0; i < 3; i++) assert.deepEqual(await mine(), fallback);
  assert.equal(rows.get('EQUITY-INDEX#ready'), true);
  assert.ok(!rows.has('EQUITY-SOLD#first'));
  assert.ok(rows.has('EQUITY-SOLD#second'));
});

test('a failed equity page leaves the marker unset and retries only that phase', async () => {
  const {deal, lead} = await setup();
  const rows = new Map<string, unknown>([['DEAL#sale', await deal('sale')], ['LEAD#' + lead.id, lead]]);
  const {reads, dynamo} = equityDynamo(new Map([['TENANT#A', rows]]));
  const repo = dynamo.forTenant('A');
  await repo.equityMining({now, search: ''});
  reads.queries.length = 0;
  reads.failWrite = `EQUITY-BY-CUSTOMER#${lead.customerId}#LEAD#${lead.id}`;
  await assert.rejects(repo.equityMining({now, search: ''}), /index write failed/);
  assert.ok(rows.has('EQUITY-SOLD#sale'));
  assert.ok(!rows.has('EQUITY-INDEX#ready'));
  assert.ok(!reads.queries.includes('CUSTOMER#'));
  reads.failWrite = '';
  for (let i = 0; i < 3; i++) await repo.equityMining({now, search: ''});
  assert.equal(rows.get('EQUITY-INDEX#ready'), true);
  assert.deepEqual(reads.steps.map(([prefix]) => prefix), ['DEAL#', 'LEAD#', 'LEAD#', 'REPAIR-ORDER#', 'SERVICE-APPOINTMENT#']);
});

test('lead imports fit 32 records and their pointers in a single 100-item transaction', async () => {
  const {lead} = await setup();
  const rows = new Map<string, unknown>();
  const {dynamo} = equityDynamo(new Map([['TENANT#A', rows]]));
  const event = {id: 'import', actorId: 'userA', tenantId: 'A', aggregateId: 'import', aggregateVersion: 1,
    occurredAt: now.toISOString(), deliveryStatus: 'pending' as const, type: 'migration.imported' as const};
  function batch(count: number): MigrationCommit {
    return {event, expectedVersion: 0, guards: [],
      report: {id: 'import', tenantId: 'A', actorId: 'userA', createdAt: now.toISOString(), entity: 'leads',
        rows: [], columns: [], expected: {count}, actual: {count}},
      writes: Array.from({length: count}, (_, i) => ({record: {...lead, id: 'l' + i},
        event: {...event, id: 'event' + i, aggregateId: 'l' + i, type: 'lead.created'}}))};
  }
  for (const factory of [new MemoryRepositories(), dynamo]) {
    const repo = factory.forTenant('A');
    await assert.rejects(repo.commitMigration(batch(33)), /Invalid migration batch/);
    await repo.commitMigration(batch(32));
  }
  assert.equal(rows.size, 100);
  assert.equal([...rows.keys()].filter(key => key.startsWith('EQUITY-BY-CUSTOMER#')).length, 32);
});

const projectionMarker = 'EQUITY-PROJECTION#ready';
async function projectedFixture() {
  const {deal, lead, repositories} = await setup();
  const customer = {...(await repositories.forTenant('A').crmGet('customer', lead.customerId))!, id: 'one'};
  const sale = await deal('sale', {customerId: customer.id});
  const rows = new Map<string, unknown>([['EQUITY-INDEX#ready', true], [projectionMarker, true]]);
  const {reads, dynamo} = equityDynamo(new Map([['TENANT#A', rows]]), 2);
  const repo = dynamo.forTenant('A');
  const event = {tenantId: 'A', actorId: 'userA', occurredAt: now.toISOString(), deliveryStatus: 'pending' as const};
  const write = (record: CrmEntity) => ({record, expectedVersion: record.version - 1,
    event: {...event, id: record.id + record.version, aggregateId: record.id, aggregateVersion: record.version,
      type: `${record.kind}.${record.version === 1 ? 'created' : 'updated'}` as 'deal.created'}});
  const save = (...records: CrmEntity[]) => repo.crmWrite(records.map(write));
  const remove = (record: typeof customer | Deal) => repo.crmDelete(record.kind, record.id, record.version,
    {...event, id: 'delete-' + record.id, aggregateId: record.id, aggregateVersion: record.version + 1, type: `${record.kind}.deleted`});
  const mine = (search = '') => repo.equityMining({now, search});
  const projection = (id = 'one') => rows.get('EQUITY-PROJECTION#' + id) as {
    customer: typeof customer; soldCount: number; latestSaleDate: string | null; oldestSaleDate: string | null
  };
  return {repo, rows, reads, customer, sale, save, write, remove, projection, mine, event};
}

test('a deal becoming sold joins the projection in key order with both sale extrema', async () => {
  const {customer, sale, save, projection, mine, rows} = await projectedFixture();
  await save(customer, {...sale, status: 'working'}, {...sale, id: 'z', history: [], updatedAt: now.toISOString()});
  assert.equal(projection().soldCount, 1);
  await save({...sale, version: 2});
  assert.ok(!('sold' in projection()));
  assert.deepEqual([...rows.keys()].filter(key => key.startsWith('EQUITY-PROJECTION-SALE#one#')).sort()
    .map(key => (rows.get(key) as {dealId: string}).dealId), ['sale', 'z']);
  assert.equal(projection().oldestSaleDate, sale.updatedAt);
  assert.equal(projection().latestSaleDate, now.toISOString());
  assert.equal((await mine()).summary.soldDeals, 2);
});

test('reversing the last sale clears both dates and retains the customer', async () => {
  const {customer, sale, save, projection, mine, rows} = await projectedFixture();
  await save(customer, sale);
  await save({...sale, status: 'working', version: 2});
  assert.equal(projection().soldCount, 0);
  assert.ok(!rows.has('EQUITY-PROJECTION-SALE#one#sale'));
  assert.equal(projection().oldestSaleDate, null);
  assert.equal(projection().latestSaleDate, null);
  assert.equal((await mine()).summary.soldDeals, 0);
});

test('reassigning a sold deal touches only its two projections', async () => {
  const {customer, sale, save, projection, reads, mine, rows} = await projectedFixture();
  await save(customer, sale, {...customer, id: 'two'});
  reads.gets.length = 0;
  await save({...sale, version: 2, customerId: 'two'});
  assert.deepEqual(reads.queries, []);
  assert.deepEqual(reads.gets, ['DEAL#sale', 'EQUITY-PROJECTION#one', 'EQUITY-PROJECTION-SALE#one#sale', 'EQUITY-PROJECTION#two']);
  assert.ok(!rows.has('EQUITY-PROJECTION-SALE#one#sale') && rows.has('EQUITY-PROJECTION-SALE#two#sale'));
  assert.equal(projection().soldCount, 0);
  assert.equal(projection('two').soldCount, 1);
  assert.equal((await mine()).data[0].customerId, 'two');
});

test('deleting a deal removes both sale references and writes the event', async () => {
  const {customer, sale, save, remove, rows, projection, mine} = await projectedFixture();
  await save(customer, sale);
  await remove(sale);
  assert.ok(!rows.has('EQUITY-PROJECTION-SALE#one#sale'));
  assert.ok(rows.has('EVENT#delete-sale') && !rows.has('EQUITY-SOLD#sale'));
  assert.equal(projection().soldCount, 0);
  assert.equal((await mine()).summary.soldDeals, 0);
});

test('customer rename updates search and preserves sales', async () => {
  const {customer, sale, save, mine} = await projectedFixture();
  await save(customer, sale);
  await save({...customer, name: 'Renamed', version: 2});
  assert.equal((await mine('renamed')).data[0].customer.name, 'Renamed');
  assert.deepEqual((await mine('jamie')).data, []);
});

test('customer consent change reaches the projected opportunity', async () => {
  const {customer, sale, save, mine} = await projectedFixture();
  await save(customer, sale);
  await save({...customer, version: 2, consent: {...customer.consent, status: 'revoked'}});
  assert.equal((await mine()).data[0].consent.status, 'revoked');
});

test('customer delete removes the projection and excludes orphan sales', async () => {
  const {customer, sale, save, remove, rows, mine} = await projectedFixture();
  await save(customer, sale);
  await remove(customer);
  assert.ok(rows.has('EVENT#delete-one') && !rows.has('EQUITY-PROJECTION#one'));
  assert.equal((await mine()).summary.soldDeals, 0);
});

test('migration coalesces a customer and multiple sold deals into one projection', async () => {
  const {repo, customer, sale, write, mine, projection, event} = await projectedFixture();
  const totals = {count: 3};
  await repo.commitMigration({expectedVersion: 0, guards: [{vehicleId: sale.vehicleId, expectedVersion: 1}],
    report: {id: 'import', tenantId: 'A', actorId: 'userA', createdAt: now.toISOString(), entity: 'deals',
      rows: [], columns: [], expected: totals, actual: totals},
    event: {...event, id: 'import', aggregateId: 'import', aggregateVersion: 1, type: 'migration.imported'},
    writes: [customer, sale, {...sale, id: 'another'}].map(record => ({record, event: write(record).event}))});
  assert.equal(projection().soldCount, 2);
  assert.equal((await mine()).summary.soldDeals, 2);
});

test('ready primary reads stay at one row per customer across 240 sales and a marker-name collision', async () => {
  const {customer, sale, save, mine, reads, rows} = await projectedFixture();
  for (const id of ['a', 'readxZ', 'ready', 'ready0', 'z', 'other']) {
    await save({...customer, id});
    for (let i = 0; i < 40; i += 10) {
      await save(...Array.from({length: 10}, (_, j) => ({...sale, customerId: id, id: id + '-' + (i + j)})));
    }
  }
  assert.equal(rows.get(projectionMarker), true);
  reads.gets.length = reads.items = reads.bytes = 0;
  assert.equal((await mine('miss')).summary.soldDeals, 240);
  assert.equal(reads.saleRows, 0);
  assert.equal(reads.items, 8);
  assert.ok(reads.bytes < 4096);
  assert.deepEqual(reads.gets, ['EQUITY-INDEX#ready', projectionMarker]);
  assert.equal(reads.primary, 6);
  assert.ok(reads.queries.every(prefix => prefix === 'EQUITY-PROJECTION#'));
});

test('a foreign snapshot fails tenant checks on projected reads and updates', async () => {
  const {customer, sale, save, mine, projection} = await projectedFixture();
  await save(customer);
  projection().customer.tenantId = 'B';
  await assert.rejects(mine(), /scope/);
  await assert.rejects(save(sale), /scope/);
});

test('projection backfill resumes the failed deal page across cold starts and keeps the exact fallback', async () => {
  const {rows, customer, sale, save, mine, projection} = await projectedFixture();
  await save(customer, sale, {...sale, id: 'a'}, {...sale, id: 'z'}, {...sale, id: 'reversed'});
  await save({...sale, id: 'reversed', version: 2, status: 'working'});
  const expected = await mine();
  rows.delete(projectionMarker);
  rows.delete('EQUITY-PROJECTION#one');
  for (const key of rows.keys()) if (key.startsWith('EQUITY-PROJECTION-SALE#one#')) rows.delete(key);
  const fresh = () => equityDynamo(new Map([['TENANT#A', rows]]), 2);
  const run = (client = fresh()) => client.dynamo.forTenant('A').equityMining({now, search: ''});
  assert.deepEqual(await run(), expected);
  assert.equal(projection().soldCount, 0);
  assert.deepEqual(await run(), expected);
  assert.equal(projection().soldCount, 1);
  const cursorKey = '!BACKFILL#' + projectionMarker;
  const cursor = rows.get(cursorKey);
  assert.match(String(cursor), /DEAL#reversed/);
  const failing = fresh();
  failing.reads.failWrite = 'EQUITY-PROJECTION#one';
  await assert.rejects(run(failing), /index write failed/);
  assert.equal(rows.get(cursorKey), cursor);
  assert.ok(!rows.has(projectionMarker));
  const retry = fresh();
  assert.deepEqual(await run(retry), expected);
  assert.deepEqual(retry.reads.steps, [['DEAL#', 'DEAL#reversed']]);
  assert.equal(projection().soldCount, 3);
  assert.equal(rows.get(projectionMarker), true);
  assert.deepEqual(await run(), expected);
});

test('zero-sale customers retain declined work and both repositories agree after deletes', async () => {
  const {customer, sale, save, mine, rows, write, repo, event} = await projectedFixture();
  const memory = new MemoryRepositories().forTenant('A');
  const other = {...customer, id: 'other', name: 'Service only'};
  const order = {id: 'order', tenantId: 'A', version: 1, createdAt: sale.updatedAt, updatedAt: sale.updatedAt,
    kind: 'repair-order', customerId: other.id, vehicleId: null, vehicleDescription: 'Civic',
    recommendations: [{id: 'rec', description: 'Service', status: 'declined', estimatedPriceCents: 12345}]} as RepairOrder;
  await save(customer, sale, other, order);
  await memory.crmWrite([customer, sale, other, order].map(write));
  const result = await mine('service');
  assert.equal(result.declinedTotal, 1);
  assert.equal(result.summary.soldDeals, 1);
  assert.deepEqual(result, await memory.equityMining({now, search: 'service'}));
  rows.delete(projectionMarker);
  assert.deepEqual(await mine('service'), result);
  assert.ok(!rows.has(projectionMarker));
  assert.deepEqual(await mine('service'), result);
  assert.ok(rows.has(projectionMarker));
  for (const {kind, id} of [sale, other]) {
    const deletion = {...event, id: 'delete-' + id, aggregateId: id, aggregateVersion: 2, type: `${kind}.deleted` as const};
    for (const repository of [repo, memory]) {
      await assert.rejects(repository.crmDelete(kind, id, 1, {...deletion, tenantId: 'B'}), /scope/);
      await repository.crmDelete(kind, id, 1, deletion);
    }
    assert.deepEqual(await mine(), await memory.equityMining({now, search: ''}));
  }
});

test('customer imports fit 32 projections with the inline report and reject 33 before writing', async () => {
  const {customer, repo, rows, write, event} = await projectedFixture();
  const batch = (count: number): MigrationCommit => ({
    expectedVersion: 0, guards: [],
    report: {id: 'import', tenantId: 'A', actorId: 'userA', createdAt: now.toISOString(), entity: 'customers',
      rows: [], columns: [], expected: {count}, actual: {count}},
    event: {...event, id: 'import', aggregateId: 'import', aggregateVersion: 1, type: 'migration.imported'},
    writes: Array.from({length: count}, (_, i) => {
      const record = {...customer, id: 'c' + i};
      return {record, event: write(record).event};
    })
  });
  await assert.rejects(repo.commitMigration(batch(33)), /Invalid migration batch/);
  assert.equal(rows.size, 2);
  await repo.commitMigration(batch(32));
  assert.equal(rows.size, 102);
  assert.ok(rows.has('EQUITY-PROJECTION#c31'));
});

function embedSales(rows: Map<string, unknown>, id: string) {
  const prefix = 'EQUITY-PROJECTION-SALE#' + id + '#';
  const sold = [...rows.keys()].filter(key => key.startsWith(prefix)).sort().map(key => {
    const sale = rows.get(key);
    rows.delete(key);
    return sale;
  });
  const key = 'EQUITY-PROJECTION#' + id;
  rows.set(key, {...rows.get(key) as object, sold});
}

test('empty and broad searches page activity once per kind and narrow searches read only matching sales', async () => {
  const {customer, sale, save, write, rows} = await projectedFixture();
  const memory = new MemoryRepositories().forTenant('A');
  const ids = Array.from({length: 40}, (_, i) => 'buyer-' + i);
  for (const [i, id] of ids.entries()) {
    const base = {tenantId: 'A', version: 1, customerId: id, createdAt: sale.updatedAt, updatedAt: sale.updatedAt};
    const lead = {...base, id: 'lead-' + i, kind: 'lead'} as Lead;
    const order = {...base, id: 'ro-' + i, kind: 'repair-order', vehicleId: null, vehicleDescription: 'Civic',
      recommendations: [{id: 'rec', description: 'Service', status: 'declined', estimatedPriceCents: 12345}]} as RepairOrder;
    const visit = {...base, id: 'visit-' + i, kind: 'service-appointment', vehicleId: sale.vehicleId,
      status: 'scheduled', scheduledStart: '2026-09-01T12:00:00Z'} as ServiceAppointment;
    const records = [{...customer, id, name: (i < 30 ? 'West ' : 'East ') + id}, lead, order, visit,
      ...Array.from({length: 12}, (_, j) => ({...sale, customerId: id, id: id + '-' + j, leadId: lead.id,
        history: [], updatedAt: i === 39 ? '2020-01-01T00:00:00.000Z' : sale.updatedAt}))];
    for (const batch of [records.slice(0, 8), records.slice(8)]) {
      await save(...batch);
      await memory.crmWrite(batch.map(write));
    }
  }
  const legacy = new Map(rows);
  for (const id of ids) embedSales(legacy, id);
  const run = async (data: Map<string, unknown>, search: string) => {
    const {dynamo, reads} = equityDynamo(new Map([['TENANT#A', data]]), 10);
    const result = await dynamo.forTenant('A').equityMining({now, search});
    assert.deepEqual(result, await memory.equityMining({now, search}));
    assert.equal(result.summary.soldDeals, 480);
    return reads;
  };
  for (const [search, matches] of [['', 40], ['west', 30], ['west buyer-29', 1], ['miss', 0]] as const) {
    const reads = await run(rows, search);
    const embedded = await run(legacy, search);
    assert.equal(embedded.saleRows, 0);
    assert.equal(reads.saleRows, 12 * matches);
    const saleQueries = reads.queries.filter(key => key.startsWith('EQUITY-PROJECTION-SALE#'));
    assert.equal(saleQueries.length, matches * 2);
    if (matches === 1) assert.deepEqual(saleQueries, Array(2).fill('EQUITY-PROJECTION-SALE#buyer-29#'));
    assert.equal(reads.gets.filter(key => key.startsWith('DEAL#')).length, 12 * matches);
    assert.equal(reads.queries.filter(key => key.startsWith('EQUITY-BY-CUSTOMER#')).length, matches === 1 ? 3 : 0);
    for (const prefix of ['LEAD#', 'REPAIR-ORDER#', 'SERVICE-APPOINTMENT#']) {
      assert.equal(reads.queries.filter(q => q === prefix).length, matches > 1 ? 4 : 0);
      assert.equal(reads.gets.filter(q => q.startsWith(prefix)).length, matches === 1 ? 1 : 0);
    }
    assert.equal(reads.items, 42 + 24 * matches + (matches > 1 ? 120 : matches * 6));
    assert.ok(reads.bytes < embedded.bytes * 0.90, `${search}: ${reads.bytes} vs ${embedded.bytes}`);
  }
});

test('a legacy sales conversion shares the foreground budget and resumes inside a customer', async () => {
  const {customer, sale, save, rows, projection, mine} = await projectedFixture();
  await save(customer, ...Array.from({length: budget - 1}, (_, i) => ({...customer, id: 'a' + i})));
  for (let i = 0; i < 110; i += 10) {
    await save(...Array.from({length: 10}, (_, j) => ({...sale, id: 's' + (i + j)})));
  }
  const expected = await mine();
  embedSales(rows, 'one');
  rows.delete(projectionMarker);
  const step = async () => {
    const {reads, dynamo} = equityDynamo(new Map([['TENANT#A', rows]]), 100);
    assert.deepEqual(await dynamo.forTenant('A').equityMining({now, search: ''}), expected);
    return reads.transactions;
  };
  assert.equal(await step(), budget);
  assert.ok('sold' in projection());
  const staged = () => [...rows.keys()].filter(k => k.startsWith('EQUITY-PROJECTION-SALE#one#')).length;
  assert.equal(staged(), 99);
  assert.equal(await step(), 2); // Remaining sales and summary, without replaying the first 99.
  assert.equal(staged(), 110);
  assert.ok(!('sold' in projection()));
  for (let i = 0; i < 110; i += budget) assert.equal(await step(), Math.min(budget, 110 - i));
  assert.equal(rows.get(projectionMarker), true);
  assert.equal(await step(), 0);
});

test('240 sales keep a small summary and a failed legacy conversion retries without losing sales', async () => {
  const {customer, sale, save, write, rows, projection, mine, reads} = await projectedFixture();
  const memory = new MemoryRepositories().forTenant('A');
  await save(customer);
  await memory.crmWrite([write(customer)]);
  for (let i = 0; i < 240; i += 10) {
    const batch = Array.from({length: 10}, (_, j) => ({...sale, id: 's' + String(i + j).padStart(3, '0')}));
    await save(...batch);
    await memory.crmWrite(batch.map(write));
  }
  const expected = await memory.equityMining({now, search: 'jamie'});
  assert.equal(expected.data.length, 240);
  assert.equal(projection().soldCount, 240);
  assert.ok(Buffer.byteLength(JSON.stringify({PK: reads.pk, SK: 'EQUITY-PROJECTION#one', data: projection()})) < 512);
  assert.deepEqual(await mine('jamie'), expected);
  assert.equal(reads.saleRows, 240);
  embedSales(rows, 'one');
  assert.deepEqual(await mine('jamie'), expected);
  reads.failWrite = 'EQUITY-PROJECTION-SALE#one#s120';
  await assert.rejects(save({...customer, version: 2}), /index write failed/);
  assert.ok('sold' in projection());
  assert.deepEqual(await mine('jamie'), expected);
  assert.equal(reads.saleRows, 240);
  reads.failWrite = '';
  await save({...customer, version: 2});
  assert.ok(!('sold' in projection()));
  assert.deepEqual(await mine('jamie'), expected);
  assert.equal(reads.saleRows, 480);
});

test('a legacy deal edit publishes sibling sales and recomputes extrema across pages', async () => {
  const {customer, sale, save, rows, projection, mine, reads} = await projectedFixture();
  const dated = (year: number) => ({...sale, id: 'd' + year, updatedAt: year + '-01-01T00:00:00.000Z', history: []});
  await save(customer, ...[2019, 2020, 2021, 2022, 2023].map(dated));
  embedSales(rows, 'one');
  reads.failWrite = 'EQUITY-PROJECTION#one';
  await assert.rejects(save({...dated(2019), version: 2, status: 'working'}), /index write failed/);
  assert.ok(!rows.has('EQUITY-PROJECTION-SALE#one#d2020'));
  assert.equal((await mine()).summary.soldDeals, 5);
  reads.failWrite = '';
  await save({...dated(2019), version: 2, status: 'working'});
  assert.equal(projection().oldestSaleDate, dated(2020).updatedAt);
  await save({...dated(2023), version: 2, status: 'working'}, {...dated(2020), version: 2, status: 'working'});
  assert.equal(projection().oldestSaleDate, dated(2021).updatedAt);
  assert.equal(projection().latestSaleDate, dated(2022).updatedAt);
  assert.deepEqual((await mine()).data.map(entry => entry.dealId), ['d2021', 'd2022']);
});

test('declined work keeps the first deal by key when sale dates tie across pages', async () => {
  const {customer, sale, save, rows, mine} = await projectedFixture();
  const base = {tenantId: 'A', version: 1, customerId: customer.id, createdAt: sale.updatedAt, updatedAt: sale.updatedAt};
  const order = {...base, id: 'ro', kind: 'repair-order', vehicleId: null, vehicleDescription: 'Civic',
    recommendations: [{id: 'rec', description: 'Service', status: 'pending', estimatedPriceCents: 12345}]} as RepairOrder;
  await save(customer, order, ...['z', 'b', 'a'].flatMap(id => [
    {...base, kind: 'lead', id: 'lead-' + id} as Lead,
    {...sale, id, leadId: 'lead-' + id}
  ]));
  const result = await mine();
  assert.equal(result.declinedWork[0].leadId, 'lead-a');
  embedSales(rows, customer.id);
  assert.deepEqual(await mine(), result);
});
