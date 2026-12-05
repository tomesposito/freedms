import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { OutboxEvent, Vehicle, VehicleView } from '@freedms/shared';
import { MemoryRepositories } from '../src/memory.js';
import { createHandler, type ApiRequest } from '../src/handler.js';
import { LocalTokens } from '../src/auth.js';

// #232: Lot Analytics splits days to sell at readyAt, and the aging recon
// sub-list ages on the recon clock. Handler + MemoryRepositories pattern,
// mutable clock like reports.test.ts.
const day = 86_400_000;
const plus = (date: string, days: number) => new Date(Date.parse(date) + days * day).toISOString().slice(0, 10);

async function setup() {
  let clock = new Date('2026-08-01T12:00:00Z');
  const repositories = new MemoryRepositories();
  const tokens = new LocalTokens('lot-analytics-recon-secret-32-chars', () => clock.getTime());
  for (const tenantId of ['A', 'B']) await repositories.forTenant(tenantId).provision(
    {id: tenantId, name: tenantId, createdAt: clock.toISOString()},
    {id: `user${tenantId}`, name: tenantId},
    {tenantId, userId: `user${tenantId}`, role: 'admin', active: true},
    {id: 'provision', tenantId, actorId: `user${tenantId}`, aggregateId: tenantId, aggregateVersion: 1, type: 'tenant.created', occurredAt: clock.toISOString(), deliveryStatus: 'pending'});
  const handler = createHandler(repositories, {decode: async () => { throw new Error('No network'); }}, () => clock);
  const json = async <T = any>(path: string, method = 'GET', body?: unknown, tenant = 'A'): Promise<T> => {
    const r = await handler({path, method, body: body === undefined ? undefined : JSON.stringify(body), claims: tokens.verify(tokens.issue(`user${tenant}`, tenant))} as ApiRequest);
    assert.ok(r.statusCode < 300, r.body);
    return JSON.parse(r.body).data;
  };
  const setClock = (date: string) => { clock = new Date(`${date}T12:00:00Z`); };
  const {customer} = await json('/customers', 'POST', {name: 'Buyer', phone: '', email: '', address: '', notes: '', consent: {status: 'unknown', timestamp: null, source: ''}}) as {customer: {id: string}};
  const input = (stockNumber: string, status: Vehicle['status'], dateStocked: string) => ({
    mileage: null, stockNumber, vin: '1HGCM82633A004352', year: 2020, make: 'Honda', model: 'Accord', trim: 'EX',
    status, listPrice: 1000000, cost: 700000, reconCosts: [], dateStocked, location: '', notes: ''});
  let dealSeq = 0;
  const sell = async (vehicleId: string) => {
    let d: any = await json('/deals', 'POST', {vehicleId, customerId: customer.id, type: 'finance'});
    const pid = 'p' + (++dealSeq);
    d = await json(`/deals/${d.id}`, 'PUT', {version: d.version, status: 'approved', docFee: 0,
      pencils: [...d.pencils, {...d.pencils[0], id: pid, price: 900000, name: 'Working'}], workingPencilId: pid,
      trade: {year: '2010', make: 'Trade', model: 'Car', vin: '', allowance: 0, actualCashValue: 0, payoff: 0}});
    await json(`/deals/${d.id}`, 'PUT', {version: d.version, status: 'sold'});
  };
  /** A car stocked on `stocked`, finished through recon `readyIn` days
   * later (readyAt stamped by the step moves), sold `soldIn` days after
   * stocking. readyIn null = sold without ever finishing recon. */
  const sellSplit = async (stockNumber: string, stocked: string, readyIn: number | null, soldIn: number) => {
    setClock(stocked);
    let v = await json<VehicleView>('/vehicles', 'POST', input(stockNumber, readyIn === null ? 'available' : 'in recon', stocked));
    if (readyIn !== null) {
      setClock(plus(stocked, readyIn));
      for (const step of [...v.reconSteps!]) {
        const moved = await json<VehicleView>(`/vehicles/${v.id}/recon/steps/${step.id}`, 'POST', {version: v.version, to: 'done'});
        v = moved;
      }
      assert.equal(v.readyAt, plus(stocked, readyIn), 'finishing the pipeline stamps readyAt');
      v = await json<VehicleView>(`/vehicles/${v.id}`, 'PUT', {...input(stockNumber, 'available', stocked), version: v.version});
      assert.equal(v.readyAt, plus(stocked, readyIn), 'marking available keeps the ready date');
    }
    setClock(plus(stocked, soldIn));
    await sell(v.id);
  };
  const analytics = (tenant = 'A') => json('/reports/analytics', 'GET', undefined, tenant);
  return {json, setClock, sell, sellSplit, analytics, repositories};
}

test('days to sell splits at readyAt and the parts reconcile with the total', async () => {
  const s = await setup();
  // Five split sales, every one 30 days to sell; the ready split varies so
  // the medians are real medians, and 10 + 20 still sums to 30.
  const parts: [number, number][] = [[6, 24], [10, 20], [10, 20], [14, 16], [20, 10]];
  for (const [i, [readyIn]] of parts.entries()) await s.sellSplit('SP' + i, '2026-08-01', readyIn, 30);
  // Two unsplit sales: one never had a ready date, one whose ready date
  // falls after the sale (out of range — counted the old way, not split).
  await s.sellSplit('PLAIN', '2026-08-01', null, 40);
  await s.sellSplit('LATE', '2026-08-01', 50, 30);
  s.setClock('2026-10-20');
  const a = await s.analytics();
  const sales = a.sales.value;
  assert.equal(sales.count, 7);
  assert.equal(sales.splitSales, 5);
  assert.equal(sales.unsplitSales, 2);
  assert.equal(sales.splitSales + sales.unsplitSales, sales.count);
  assert.equal(sales.medianDaysToReady, 10);
  assert.equal(sales.medianDaysReadyToSell, 20);
  // Reconciliation: the split sample all sold in 30 days, and the parts
  // sum back to it; the overall median is untouched by the split.
  assert.equal(sales.medianDaysToReady + sales.medianDaysReadyToSell, 30);
  assert.equal(sales.medianDays, 30);
});

test('split figures are the true medians of the parts when totals vary', async () => {
  const s = await setup();
  // Parts vary independently: (readyIn, soldIn) per car. Per car the parts
  // sum to the total exactly; the medians of the parts are the medians of
  // those parts — medians do not add, and this test pins that the figures
  // shown are the real part medians, not a forced split of the total.
  const cases: [number, number][] = [[1, 2], [1, 31], [1, 31], [30, 31], [30, 31]];
  for (const [i, [readyIn, soldIn]] of cases.entries()) await s.sellSplit('VARY' + i, '2026-08-01', readyIn, soldIn);
  s.setClock('2026-10-20');
  const sales = (await s.analytics()).sales.value;
  assert.equal(sales.splitSales, 5);
  assert.equal(sales.unsplitSales, 0);
  assert.equal(sales.medianDays, 31);
  assert.equal(sales.medianDaysToReady, 1);
  assert.equal(sales.medianDaysReadyToSell, 1);
});

test('a malformed ready date never splits a sale', async () => {
  const s = await setup();
  const seed = async (v: Vehicle) => {
    const event: OutboxEvent = {id: `evt-${v.id}`, tenantId: v.tenantId, actorId: 'userA', aggregateId: v.id, aggregateVersion: v.version, type: 'vehicle.created', occurredAt: '2026-10-20T12:00:00Z', deliveryStatus: 'pending'};
    await s.repositories.forTenant(v.tenantId).create(v, event);
  };
  const base = {tenantId: 'A', version: 1, createdAt: '2026-08-01T12:00:00Z', updatedAt: '2026-08-01T12:00:00Z',
    mileage: null, vin: '1HGCM82633A004352', year: 2020, make: 'Honda', model: 'Accord', trim: 'EX',
    status: 'available' as const, listPrice: 1000000, cost: 700000, location: '', notes: '', reconCosts: []};
  // '2026-08-99' does not parse; '2026-02-30' parses by rolling into
  // March. Neither may enter the split sample or its 5-sale gate.
  await seed({...base, id: 'veh-bad-1', stockNumber: 'BAD1', dateStocked: '2026-08-01', readyAt: '2026-08-99'});
  await seed({...base, id: 'veh-bad-2', stockNumber: 'BAD2', dateStocked: '2026-02-01', readyAt: '2026-02-30'});
  s.setClock('2026-09-01');
  await s.sell('veh-bad-1');
  await s.sell('veh-bad-2');
  s.setClock('2026-10-20');
  const sales = (await s.analytics()).sales.value;
  assert.equal(sales.count, 2);
  assert.equal(sales.splitSales, 0);
  assert.equal(sales.unsplitSales, 2);
  assert.equal(sales.medianDaysToReady, null);
  assert.equal(sales.medianDaysReadyToSell, null);
});

test('split medians wait for 5 split sales; counts are always reported', async () => {
  const s = await setup();
  for (let i = 0; i < 4; i++) await s.sellSplit('THIN' + i, '2026-08-01', 10, 30);
  s.setClock('2026-10-20');
  const sales = (await s.analytics()).sales.value;
  assert.equal(sales.splitSales, 4);
  assert.equal(sales.unsplitSales, 0);
  assert.equal(sales.medianDaysToReady, null);
  assert.equal(sales.medianDaysReadyToSell, null);
  const empty = (await s.analytics('B')).sales.value;
  assert.deepEqual(
    {count: empty.count, splitSales: empty.splitSales, unsplitSales: empty.unsplitSales, medianDaysToReady: empty.medianDaysToReady, medianDaysReadyToSell: empty.medianDaysReadyToSell},
    {count: 0, splitSales: 0, unsplitSales: 0, medianDaysToReady: null, medianDaysReadyToSell: null});
});

test('aging recon rows age on the recon clock; cars without pipeline history keep the old basis', async () => {
  const s = await setup();
  const seed = async (v: Vehicle) => {
    const event: OutboxEvent = {id: `evt-${v.id}`, tenantId: v.tenantId, actorId: 'userA', aggregateId: v.id, aggregateVersion: v.version, type: 'vehicle.created', occurredAt: '2026-10-20T12:00:00Z', deliveryStatus: 'pending'};
    await s.repositories.forTenant(v.tenantId).create(v, event);
  };
  const base = {tenantId: 'A', version: 1, createdAt: '2026-09-05T12:00:00Z', updatedAt: '2026-09-05T12:00:00Z',
    mileage: null, vin: '1HGCM82633A004352', year: 2020, make: 'Honda', model: 'Accord', trim: 'EX',
    status: 'in recon' as const, listPrice: 1000000, cost: 700000, location: '', notes: '', dateStocked: '2026-09-05'};
  // Stocked 45 days ago, in recon for 30, on Mechanical for 15.
  await seed({...base, id: 'veh-piped', stockNumber: 'PIPED', reconCosts: [{description: 'Brakes', amount: 10000}],
    reconStartedAt: '2026-09-20', readyAt: null,
    reconSteps: [
      {id: 'st-1', name: 'Inspection', state: 'done', ownerId: null, startedAt: '2026-09-20', completedAt: '2026-09-25', blockedNote: null, sort: 0},
      {id: 'st-2', name: 'Mechanical', state: 'in-progress', ownerId: null, startedAt: '2026-10-05', completedAt: null, blockedNote: null, sort: 1}]});
  // Same stock date, no pipeline history at all (pre-slice-1 record).
  await seed({...base, id: 'veh-legacy', stockNumber: 'LEGACY', reconCosts: []});
  // Stocked 45 days ago but only 5 days into recon: the old dateStocked
  // gate admitted this car; the recon-clock gate does not — it is not
  // stuck in recon yet, and it is under the 61-day general queue line.
  await seed({...base, id: 'veh-fresh', stockNumber: 'FRESHRECON', reconCosts: [],
    reconStartedAt: '2026-10-15', readyAt: null,
    reconSteps: [{id: 'st-9', name: 'Inspection', state: 'in-progress', ownerId: null, startedAt: '2026-10-15', completedAt: null, blockedNote: null, sort: 0}]});
  s.setClock('2026-10-20');
  const rows = (await s.analytics()).aging.value.rows;
  const piped = rows.find((r: any) => r.stockNumber === 'PIPED');
  assert.ok(piped, 'pipelined recon car is in the aging queue');
  assert.equal(piped.kind, 'recon');
  assert.equal(piped.days, 45, 'days stays days on lot');
  assert.equal(piped.reconStartedAt, '2026-09-20');
  assert.equal(piped.daysInRecon, 30);
  assert.equal(piped.daysInStep, 15);
  assert.equal(piped.currentStep, 'Mechanical');
  assert.equal(piped.reconBasis, 'In recon since 2026-09-20; recon work recorded.');
  const legacy = rows.find((r: any) => r.stockNumber === 'LEGACY');
  assert.ok(legacy, 'legacy recon car is in the aging queue');
  assert.equal(legacy.reconStartedAt, null);
  assert.equal(legacy.daysInRecon, null);
  assert.equal(legacy.daysInStep, null);
  assert.equal(legacy.currentStep, null);
  assert.equal(legacy.reconBasis, 'No recon work recorded.');
  assert.equal(rows.find((r: any) => r.stockNumber === 'FRESHRECON'), undefined, 'a car 5 days into recon is not in the recon queue, however old its stock date is');
  assert.deepEqual((await s.analytics('B')).aging.value.rows, [], 'tenant isolation holds for the new fields');
});
