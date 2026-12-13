import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { OutboxEvent, ReconBoard, ReconStep, Vehicle } from '@freedms/shared';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoRepositories } from '../src/dynamo.js';
import { MemoryRepositories } from '../src/memory.js';
import { createHandler, type ApiRequest } from '../src/handler.js';
import { LocalTokens } from '../src/auth.js';

// Synthetic test fixtures only; never imported by runtime code.
const now = new Date('2026-12-01T12:00:00Z');
const today = '2026-12-01';
let seq = 0;
const step = (name: string, sort: number, state: ReconStep['state'], extra: Partial<ReconStep> = {}): ReconStep =>
  ({id: `step-${name}-${seq}`, name, sort, state, ownerId: null, startedAt: null, completedAt: null, blockedNote: null, ...extra});
const pipeline = (states: Partial<Record<string, Partial<ReconStep> & {state: ReconStep['state']}>>) =>
  ['Inspection', 'Mechanical', 'Body & paint', 'Tires', 'Detail', 'Photos'].map((name, sort) => step(name, sort, states[name]?.state ?? 'not-started', states[name] ?? {}));

function vehicle(partial: Partial<Vehicle> & {stockNumber: string}): Vehicle {
  seq++;
  return {id: `veh-${partial.stockNumber}`, tenantId: 'A', version: 3, createdAt: now.toISOString(), updatedAt: now.toISOString(),
    mileage: null, vin: '1HGCM82633A004352', year: 2020, make: 'Test', model: 'Car', trim: '', status: 'in recon',
    listPrice: 2_000_000, cost: 1_000_000, reconCosts: [], dateStocked: '2026-11-01', location: '', notes: '', ...partial};
}
const event = (v: Vehicle): OutboxEvent => ({id: `evt-${v.id}`, tenantId: v.tenantId, actorId: 'user', aggregateId: v.id, aggregateVersion: v.version, type: 'vehicle.created', occurredAt: now.toISOString(), deliveryStatus: 'pending'});

async function setup() {
  const repositories = new MemoryRepositories();
  const tokens = new LocalTokens('test-secret-must-be-at-least-32-characters', () => now.getTime());
  for (const tenantId of ['A', 'B']) await repositories.forTenant(tenantId).provision({id: tenantId, name: tenantId, createdAt: now.toISOString()}, {id: 'user', name: 'Test User'}, {tenantId, userId: 'user', role: 'admin', active: true}, {id: `provision-${tenantId}`, tenantId, actorId: 'user', aggregateId: tenantId, aggregateVersion: 1, type: 'tenant.created', occurredAt: now.toISOString(), deliveryStatus: 'pending'});
  const handler = createHandler(repositories, {decode: async vin => ({vin, year: 2003, make: 'Test make', model: 'Test model', trim: '', warnings: []})}, () => now);
  const claims = (tenant: string) => tokens.verify(tokens.issue('user', tenant));
  const board = async (tenant: string) => {
    const result = await handler({method: 'GET', path: '/recon/board', claims: claims(tenant)} as ApiRequest);
    assert.equal(result.statusCode, 200);
    return JSON.parse(result.body).data as ReconBoard;
  };
  const seed = async (v: Vehicle) => { await repositories.forTenant(v.tenantId).create(v, event(v)); };
  return {board, seed};
}

/** The design's worked-example shape, on the test clock (Dec 1, 2026). */
async function seedWorkedExample(seed: (v: Vehicle) => Promise<void>) {
  await seed(vehicle({stockNumber: '1042', make: 'Ford', model: 'F-150', year: 2020, dateStocked: '2026-11-17', reconStartedAt: '2026-11-17',
    cost: 3_000_000, reconCosts: [{description: 'Detail work', amount: 118_000}],
    reconSteps: pipeline({Inspection: {state: 'done', startedAt: '2026-11-17', completedAt: '2026-11-18'}, Mechanical: {state: 'done', startedAt: '2026-11-18', completedAt: '2026-11-20'}, 'Body & paint': {state: 'skipped', completedAt: '2026-11-20'}, Tires: {state: 'done', startedAt: '2026-11-20', completedAt: '2026-11-22'}, Detail: {state: 'in-progress', startedAt: '2026-11-22'}})}));
  await seed(vehicle({stockNumber: '1051', make: 'Subaru', model: 'Outback', year: 2019, dateStocked: '2026-11-25', reconStartedAt: '2026-11-25',
    cost: 2_000_000, reconSteps: pipeline({})}));
  await seed(vehicle({stockNumber: '1048', make: 'Mazda', model: 'CX-5', year: 2023, dateStocked: '2026-11-22', reconStartedAt: '2026-11-22',
    cost: 2_500_000, reconCosts: [{description: 'Tires', amount: 31_000}],
    reconSteps: pipeline({Inspection: {state: 'done', startedAt: '2026-11-22', completedAt: '2026-11-24'}, Mechanical: {state: 'done', startedAt: '2026-11-24', completedAt: '2026-11-27'}, 'Body & paint': {state: 'skipped', completedAt: '2026-11-27'}, Tires: {state: 'blocked', startedAt: '2026-11-27', blockedNote: 'front tires', ownerId: 'user'}})}));
  await seed(vehicle({stockNumber: '1039', make: 'Toyota', model: 'Camry', year: 2022, dateStocked: '2026-11-26', reconStartedAt: '2026-11-26',
    cost: 1_800_000, reconCosts: [{description: 'Brakes', amount: 84_500}],
    reconSteps: pipeline({Inspection: {state: 'done', startedAt: '2026-11-26', completedAt: '2026-11-28'}, Mechanical: {state: 'in-progress', startedAt: '2026-11-28', ownerId: 'user'}})}));
  await seed(vehicle({stockNumber: '1037', make: 'Honda', model: 'CR-V', year: 2021, dateStocked: '2026-11-25', reconStartedAt: '2026-11-25', readyAt: today,
    cost: 2_200_000, reconCosts: [{description: 'Detail', amount: 61_200}],
    reconSteps: pipeline({Inspection: {state: 'done', startedAt: '2026-11-25', completedAt: '2026-11-26'}, Mechanical: {state: 'done', startedAt: '2026-11-26', completedAt: '2026-11-28'}, 'Body & paint': {state: 'skipped', completedAt: '2026-11-28'}, Tires: {state: 'done', startedAt: '2026-11-28', completedAt: '2026-11-30'}, Detail: {state: 'done', startedAt: '2026-11-30', completedAt: '2026-12-01'}, Photos: {state: 'done', startedAt: '2026-12-01', completedAt: '2026-12-01'}})}));
  await seed(vehicle({stockNumber: '1099', make: 'Jeep', model: 'Wrangler', year: 2018, dateStocked: '2026-11-20', reconStartedAt: '2026-11-20', readyAt: '2026-11-28',
    cost: 1_500_000, reconCosts: [{description: 'Tires', amount: 20_000}],
    reconSteps: pipeline({Inspection: {state: 'done', startedAt: '2026-11-20', completedAt: '2026-11-28'}, Mechanical: {state: 'skipped', completedAt: '2026-11-28'}, 'Body & paint': {state: 'skipped', completedAt: '2026-11-28'}, Tires: {state: 'skipped', completedAt: '2026-11-28'}, Detail: {state: 'skipped', completedAt: '2026-11-28'}, Photos: {state: 'skipped', completedAt: '2026-11-28'}})}));
  // Five cars that finished earlier in the window, now available: durations 5, 7, 7, 9, 12.
  const finished: [string, string, string][] = [['2001', '2026-11-02', '2026-11-07'], ['2002', '2026-11-05', '2026-11-12'], ['2003', '2026-11-10', '2026-11-17'], ['2004', '2026-11-01', '2026-11-10'], ['2005', '2026-11-03', '2026-11-15']];
  for (const [stockNumber, started, ready] of finished) await seed(vehicle({stockNumber, status: 'available', dateStocked: started, reconStartedAt: started, readyAt: ready, reconSteps: pipeline({Inspection: {state: 'done', startedAt: started, completedAt: ready}})}));
  // A car that has never entered recon never appears.
  await seed(vehicle({stockNumber: '3001', status: 'available', reconSteps: undefined, reconStartedAt: undefined}));
}

test('board tiles reconcile with the vehicle records they summarize', async () => {
  const {board, seed} = await setup();
  await seedWorkedExample(seed);
  const data = await board('A');
  assert.equal(data.tiles.status, 'fulfilled');
  if (data.tiles.status !== 'fulfilled') return;
  assert.equal(data.tiles.value.carsInRecon, 6);
  assert.equal(data.tiles.value.costTiedUp, 3_118_000 + 2_000_000 + 2_531_000 + 1_884_500 + 2_261_200 + 1_520_000);
  // Finished in window: the five available cars (5,7,7,9,12), the CR-V (6), the Wrangler (8) -> median 7.
  assert.equal(data.tiles.value.finishedInWindow, 7);
  assert.equal(data.tiles.value.medianDaysToReady, 7);
  assert.deepEqual(data.tiles.value.waitingLongest, {stockNumber: '1042', vehicle: '2020 Ford F-150', step: 'Detail', daysInStep: 9});
});

test('board groups cars by current step in pipeline order, oldest wait first', async () => {
  const {board, seed} = await setup();
  await seedWorkedExample(seed);
  const data = await board('A');
  if (data.groups.status !== 'fulfilled') assert.fail('groups rejected');
  const groups = data.groups.value.groups;
  assert.deepEqual(groups.map(g => g.step), ['Inspection', 'Mechanical', 'Tires', 'Detail', 'Ready']);
  // total counts the grouped cars (the five with a step or finished today);
  // the Wrangler finished earlier and is a proposal, not a group member.
  assert.equal(data.groups.value.total, 5);
  assert.equal(data.groups.value.shown, 5);
  // The Ready group holds only cars that finished today; the Wrangler
  // finished earlier and surfaces as a proposal, not a standing group.
  assert.deepEqual(groups.map(g => g.cars.map(c => c.stockNumber)), [['1051'], ['1039'], ['1048'], ['1042'], ['1037']]);
  const tires = groups[2].cars[0];
  assert.equal(tires.daysInStep, 4);
  assert.equal(tires.daysSinceStocked, 9);
  assert.equal(tires.blockedNote, 'front tires');
  assert.equal(tires.ownerName, 'Test User');
  assert.equal(tires.reconCost, 31_000);
  const detail = groups[3].cars[0];
  assert.equal(detail.daysInStep, 9);
  assert.equal(detail.ownerName, null);
});

test('stalled list names step and owner; no-plan and ready proposals carry their bases and never write', async () => {
  const {board, seed} = await setup();
  await seedWorkedExample(seed);
  const data = await board('A');
  if (data.stalled.status !== 'fulfilled' || data.ready.status !== 'fulfilled') assert.fail('proposal sections rejected');
  assert.equal(data.stalled.value.total, 2);
  assert.deepEqual(data.stalled.value.rows.map(r => [r.stockNumber, r.kind, r.days]), [['1042', 'stalled', 9], ['1051', 'no-plan', 6]]);
  assert.equal(data.stalled.value.rows[0].basis, 'Stock 1042 has waited 9 days on Detail. Owner: none assigned.');
  assert.equal(data.stalled.value.rows[0].step, 'Detail');
  assert.equal(data.stalled.value.rows[1].basis, 'Stock 1051 has been in recon 6 days with no step started.');
  assert.deepEqual(data.ready.value.rows.map(r => r.stockNumber), ['1037', '1099']);
  assert.equal(data.ready.value.total, 2);
  assert.match(data.ready.value.rows[0].basis, /finished its last step today/);
  assert.match(data.ready.value.rows[1].basis, /finished its last step on 2026-11-28/);
  // Proposals are reads: a second read returns the identical payload.
  assert.deepEqual(await board('A'), data);
});

test('a legacy in-recon car with no pipeline still counts and groups under Not started', async () => {
  const {board, seed} = await setup();
  await seed(vehicle({stockNumber: '5001', dateStocked: '2026-11-20', reconStartedAt: '2026-11-24', reconSteps: undefined, cost: 900_000}));
  const data = await board('A');
  if (data.tiles.status !== 'fulfilled' || data.groups.status !== 'fulfilled' || data.stalled.status !== 'fulfilled') assert.fail('section rejected');
  assert.equal(data.tiles.value.carsInRecon, 1);
  assert.equal(data.tiles.value.costTiedUp, 900_000);
  assert.deepEqual(data.groups.value.groups.map(g => [g.step, g.cars[0].stockNumber, g.cars[0].currentStepId]), [['Not started', '5001', null]]);
  assert.equal(data.stalled.value.rows[0].kind, 'no-plan');
  assert.equal(data.stalled.value.rows[0].days, 7);
});

test('median tile is thin below five finished cars and names the count', async () => {
  const {board, seed} = await setup();
  await seed(vehicle({stockNumber: '4001', status: 'available', dateStocked: '2026-11-01', reconStartedAt: '2026-11-01', readyAt: '2026-11-06', reconSteps: pipeline({Inspection: {state: 'done', startedAt: '2026-11-01', completedAt: '2026-11-06'}})}));
  await seed(vehicle({stockNumber: '4002', dateStocked: '2026-11-29', reconStartedAt: '2026-11-29', reconSteps: pipeline({})}));
  const data = await board('A');
  if (data.tiles.status !== 'fulfilled') assert.fail('tiles rejected');
  assert.equal(data.tiles.value.medianDaysToReady, null);
  assert.equal(data.tiles.value.finishedInWindow, 1);
  assert.equal(data.tiles.value.carsInRecon, 1);
});

test('sold cars stay in the completion count and median, and never join the queue (#248)', async () => {
  const {board, seed} = await setup();
  // Five finished cars, durations 4, 6, 8, 10, 12 — three of them sold.
  // Before #248 the three sold cars dropped out of the sample the moment
  // they sold, leaving 2 finished cars and no median at all.
  const finished: [string, Vehicle['status'], string, string][] = [
    ['6001', 'sold', '2026-11-01', '2026-11-05'], ['6002', 'sold', '2026-11-02', '2026-11-08'],
    ['6003', 'sold', '2026-11-03', '2026-11-11'], ['6004', 'available', '2026-11-04', '2026-11-14'],
    ['6005', 'available', '2026-11-05', '2026-11-17']];
  for (const [stockNumber, status, started, ready] of finished)
    await seed(vehicle({stockNumber, status, dateStocked: started, reconStartedAt: started, readyAt: ready,
      reconSteps: pipeline({Inspection: {state: 'done', startedAt: started, completedAt: ready}})}));
  // A sold car that finished before the 90-day window stays out.
  await seed(vehicle({stockNumber: '6006', status: 'sold', dateStocked: '2026-08-01', reconStartedAt: '2026-08-01', readyAt: '2026-08-11',
    reconSteps: pipeline({Inspection: {state: 'done', startedAt: '2026-08-01', completedAt: '2026-08-11'}})}));
  // A sold car with a ready date but no recon start is not a recon completion.
  await seed(vehicle({stockNumber: '6007', status: 'sold', dateStocked: '2026-11-01', reconStartedAt: undefined, readyAt: '2026-11-10', reconSteps: undefined}));
  await seed(vehicle({stockNumber: '6008', dateStocked: '2026-11-29', reconStartedAt: '2026-11-29', reconSteps: pipeline({})}));
  const data = await board('A');
  if (data.tiles.status !== 'fulfilled' || data.groups.status !== 'fulfilled' || data.ready.status !== 'fulfilled') assert.fail('section rejected');
  assert.equal(data.tiles.value.finishedInWindow, 5);
  assert.equal(data.tiles.value.medianDaysToReady, 8);
  // The queue is unchanged: only the car still in recon is on the board,
  // and no sold or long-finished car surfaces as a group or a proposal.
  assert.equal(data.tiles.value.carsInRecon, 1);
  assert.equal(data.groups.value.total, 1);
  assert.deepEqual(data.groups.value.groups.map(g => g.cars.map(c => c.stockNumber)), [['6008']]);
  assert.equal(data.ready.value.total, 0);
});

test('a failed completions read rejects only the tiles, not the queue sections', async () => {
  const { reconBoard } = await import('../src/recon-board.js');
  type Repo = import('../src/repository.js').TenantRepository;
  const car = vehicle({stockNumber: '8001', dateStocked: '2026-11-29', reconStartedAt: '2026-11-29', reconSteps: pipeline({})});
  const repo = {
    inventoryReportRows: async () => [structuredClone(car)],
    reconCompletionRows: async () => { throw new Error('private database detail'); },
    users: async () => [],
  } as unknown as Repo;
  const data = await reconBoard(repo, now);
  assert.equal(data.tiles.status, 'rejected');
  if (data.groups.status !== 'fulfilled' || data.stalled.status !== 'fulfilled' || data.ready.status !== 'fulfilled') assert.fail('queue section rejected');
  assert.equal(data.groups.value.total, 1);
  assert.doesNotMatch(JSON.stringify(data), /private database/);
});

test('reconCompletionRows: memory and Dynamo agree, sold included, tenant-isolated, detached', async () => {
  const since = '2026-09-02';
  const rows: Vehicle[] = [
    vehicle({stockNumber: '7001', status: 'sold', reconStartedAt: '2026-11-01', readyAt: '2026-11-05'}),
    vehicle({stockNumber: '7002', status: 'available', reconStartedAt: '2026-11-02', readyAt: '2026-11-08'}),
    vehicle({stockNumber: '7003', status: 'in recon', reconStartedAt: '2026-11-29', readyAt: null}),
    vehicle({stockNumber: '7004', status: 'sold', reconStartedAt: '2026-08-01', readyAt: '2026-08-11'}),
    vehicle({stockNumber: '7005', status: 'sold', reconStartedAt: '2026-09-01', readyAt: since}),
  ];
  const foreign = vehicle({tenantId: 'B', stockNumber: 'B-1', status: 'sold', reconStartedAt: '2026-11-01', readyAt: '2026-11-05'});
  const memory = new MemoryRepositories();
  for (const v of [...rows, foreign]) await memory.forTenant(v.tenantId).create(v, event(v));
  let corrupt = false;
  // Generic table fake (extended for #292's index access patterns without
  // weakening the assertions below): rows keyed by SK per partition, two
  // rows per page, fresh deserialized objects like the real client.
  const table = new Map<string, Map<string, unknown>>();
  for (const v of [...rows, foreign]) {
    const pk = `TENANT#${v.tenantId}`;
    if (!table.has(pk)) table.set(pk, new Map());
    table.get(pk)!.set(`VEHICLE#${v.id}`, v);
  }
  const present = (pk: string, sk: string, data: unknown) =>
    structuredClone(sk.startsWith('VEHICLE#') && corrupt && data && typeof data === 'object' ? {...data, tenantId: 'B'} : data);
  const client = {send: async (command: GetCommand | PutCommand | QueryCommand | TransactWriteCommand) => {
    if (command instanceof TransactWriteCommand) {
      for (const {Put, Delete, ConditionCheck} of command.input.TransactItems!) {
        const key = (Put?.Item ?? Delete?.Key ?? ConditionCheck?.Key)!;
        const partition = table.get(key.PK); assert.ok(partition);
        if (ConditionCheck) {
          const current = partition.get(key.SK) as Vehicle | undefined;
          if (!current || current.version !== ConditionCheck.ExpressionAttributeValues![':v']) {
            throw Object.assign(new Error('cancelled'), {name: 'TransactionCanceledException',
              CancellationReasons: command.input.TransactItems!.map(item => ({Code: item === command.input.TransactItems![0] ? 'ConditionalCheckFailed' : 'None'}))});
          }
        } else if (Delete) partition.delete(key.SK);
        else partition.set(key.SK, Put!.Item!.data);
      }
      return {};
    }
    if (command instanceof PutCommand) {
      const {PK, SK, data} = command.input.Item!;
      if (!table.has(PK)) table.set(PK, new Map());
      table.get(PK)!.set(SK, data);
      return {};
    }
    if (command instanceof GetCommand) {
      const {PK, SK} = command.input.Key!;
      const data = table.get(PK)?.get(SK);
      return data === undefined ? {} : {Item: {data: present(PK, SK, data)}};
    }
    assert.ok(command instanceof QueryCommand);
    const input = command.input;
    const pk = input.ExpressionAttributeValues?.[':pk'] as string;
    assert.equal(input.ConsistentRead, true);
    let keys = [...(table.get(pk)?.keys() ?? [])].sort();
    if (input.KeyConditionExpression === 'PK = :pk AND begins_with(SK, :prefix)') {
      const prefix = input.ExpressionAttributeValues?.[':prefix'] as string;
      keys = keys.filter(sk => sk.startsWith(prefix));
    } else {
      assert.equal(input.KeyConditionExpression, 'PK = :pk AND SK BETWEEN :from AND :to');
      const from = input.ExpressionAttributeValues?.[':from'] as string, to = input.ExpressionAttributeValues?.[':to'] as string;
      keys = keys.filter(sk => sk >= from && sk <= to);
    }
    const start = input.ExclusiveStartKey ? keys.indexOf(input.ExclusiveStartKey.SK as string) + 1 : 0;
    const page = keys.slice(start, start + 2);
    return {Items: page.map(sk => ({SK: sk, data: present(pk, sk, table.get(pk)!.get(sk))})),
      ...(start + 2 < keys.length ? {LastEvaluatedKey: {PK: pk, SK: page[page.length - 1]}} : {})};
  }} as unknown as DynamoDBDocumentClient;
  const dynamo = new DynamoRepositories('table', client);
  const expected = ['7001', '7002', '7005'];
  for (const repo of [memory.forTenant('A'), dynamo.forTenant('A')]) {
    assert.deepEqual((await repo.reconCompletionRows(since)).map(v => v.stockNumber).sort(), expected);
    assert.deepEqual((await repo.reconCompletionRows('2026-11-06')).map(v => v.stockNumber), ['7002']);
  }
  for (const factory of [memory, dynamo]) {
    assert.deepEqual((await factory.forTenant('B').reconCompletionRows(since)).map(v => v.stockNumber), ['B-1']);
    assert.deepEqual(await factory.forTenant('empty').reconCompletionRows(since), []);
  }
  const detached = await memory.forTenant('A').reconCompletionRows(since);
  detached[0].stockNumber = 'MUTATED';
  assert.deepEqual((await memory.forTenant('A').reconCompletionRows(since)).map(v => v.stockNumber).sort(), expected);
  corrupt = true;
  await assert.rejects(dynamo.forTenant('A').reconCompletionRows(since), /scope/);
});

test('empty board: no cars in recon, every section settles empty', async () => {
  const {board} = await setup();
  const data = await board('A');
  if (data.tiles.status !== 'fulfilled' || data.groups.status !== 'fulfilled' || data.stalled.status !== 'fulfilled') assert.fail('section rejected');
  assert.equal(data.tiles.value.carsInRecon, 0);
  assert.equal(data.tiles.value.waitingLongest, null);
  assert.deepEqual(data.groups.value.groups, []);
  assert.equal(data.stalled.value.total, 0);
});

test('board is tenant-scoped: another tenant sees only its own cars', async () => {
  const {board, seed} = await setup();
  await seedWorkedExample(seed);
  await seed(vehicle({tenantId: 'B', stockNumber: 'B-1', dateStocked: '2026-11-01', reconStartedAt: '2026-11-01', reconSteps: pipeline({Inspection: {state: 'in-progress', startedAt: '2026-11-01'}})}));
  const a = await board('A'), b = await board('B');
  if (a.tiles.status !== 'fulfilled' || b.tiles.status !== 'fulfilled') assert.fail('tiles rejected');
  assert.equal(a.tiles.value.carsInRecon, 6);
  assert.equal(b.tiles.value.carsInRecon, 1);
  assert.equal(b.tiles.value.waitingLongest?.stockNumber, 'B-1');
});
