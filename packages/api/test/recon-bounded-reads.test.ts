import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import type { OutboxEvent, Vehicle } from '@freedms/shared';
import { FOREGROUND_BACKFILL_BUDGET as budget, DynamoRepositories } from '../src/dynamo.js';
import { MemoryRepositories } from '../src/memory.js';

const reconStep = Math.floor(budget / 3);
const now = '2026-12-01T12:00:00.000Z';
const vehicle = (partial: Partial<Vehicle> & {id: string}): Vehicle => ({
  tenantId: 'A', version: 1, mileage: null, stockNumber: partial.id, vin: '1HGCM82633A004352', year: 2020,
  make: 'Test', model: 'Car', trim: '', status: 'available', listPrice: 0, cost: 0, reconCosts: [],
  dateStocked: '2026-11-01', location: '', notes: '', createdAt: now, updatedAt: now, ...partial});
const event = (v: Vehicle, type: OutboxEvent['type'] = 'vehicle.created'): OutboxEvent => ({
  id: `evt-${v.id}-${v.version}`, tenantId: v.tenantId, actorId: 'user', aggregateId: v.id,
  aggregateVersion: v.version, type, occurredAt: now, deliveryStatus: 'pending'});

/** Generic table fake with read counters, modelled on equity.test.ts. */
function fakeDynamo(table: Map<string, Map<string, unknown>>, hooks: {onVersionCheck?: () => void; afterRangePage?: () => void} = {}) {
  const reads = {starts: [] as (string | undefined)[], gets: [] as string[], queries: [] as string[]};
  const client = {send: async (command: GetCommand | PutCommand | QueryCommand | TransactWriteCommand) => {
    if (command instanceof TransactWriteCommand) {
      const items = command.input.TransactItems!;
      assert.ok(items.length <= 100);
      if (hooks.onVersionCheck && items.some(item => item.ConditionCheck?.Key?.SK.startsWith('VEHICLE#')) &&
        items.some(item => item.Put?.Item?.SK.startsWith('RECON-COMPLETION#'))) hooks.onVersionCheck();
      for (const {Put, Delete, ConditionCheck, Update} of items) {
        const key = (Put?.Item ?? Delete?.Key ?? ConditionCheck?.Key ?? Update?.Key)!;
        if (!table.has(key.PK)) table.set(key.PK, new Map());
        const partition = table.get(key.PK)!;
        if (ConditionCheck) {
          const current = partition.get(key.SK) as Vehicle | undefined;
          if (!current || current.version !== ConditionCheck.ExpressionAttributeValues![':v']) {
            throw Object.assign(new Error('cancelled'), {name: 'TransactionCanceledException',
              CancellationReasons: items.map((_, i) => ({Code: i === 0 ? 'ConditionalCheckFailed' : 'None'}))});
          }
        } else if (Delete) partition.delete(key.SK);
        else if (Put) partition.set(key.SK, Put.Item!.data);
        else if (Update) throw new Error('unexpected update in recon fake');
      }
      return {};
    }
    if (command instanceof PutCommand) {
      const {PK, SK, data} = command.input.Item!;
      if (!table.has(PK)) table.set(PK, new Map());
      if (SK.startsWith('!BACKFILL#')) {
        assert.equal(command.input.ExpressionAttributeValues?.[':expected'], table.get(PK)!.get(SK));
        table.get(PK)!.set(SK, command.input.Item!.cursor);
      } else table.get(PK)!.set(SK, data);
      return {};
    }
    if (command instanceof GetCommand) {
      const {PK, SK} = command.input.Key!;
      reads.gets.push(SK);
      const data = table.get(PK)?.get(SK);
      if (SK.startsWith('!BACKFILL#')) return {Item: {cursor: data}};
      return data === undefined ? {} : {Item: {data: structuredClone(data)}};
    }
    assert.ok(command instanceof QueryCommand);
    const input = command.input;
    const pk = input.ExpressionAttributeValues?.[':pk'] as string;
    let keys = [...(table.get(pk)?.keys() ?? [])].sort();
    if (input.KeyConditionExpression === 'PK = :pk AND begins_with(SK, :prefix)') {
      const prefix = input.ExpressionAttributeValues?.[':prefix'] as string;
      reads.queries.push(prefix);
      if (input.Limit !== undefined) {
        assert.equal(input.Limit, reconStep);
        reads.starts.push(input.ExclusiveStartKey?.SK);
      }
      keys = keys.filter(sk => sk.startsWith(prefix));
    } else {
      assert.equal(input.KeyConditionExpression, 'PK = :pk AND SK BETWEEN :from AND :to');
      reads.queries.push('RECON-RANGE');
      const from = input.ExpressionAttributeValues?.[':from'] as string, to = input.ExpressionAttributeValues?.[':to'] as string;
      keys = keys.filter(sk => sk >= from && sk <= to);
    }
    const limit = input.Limit ?? 100;
    const start = input.ExclusiveStartKey ? keys.indexOf(input.ExclusiveStartKey.SK as string) + 1 : 0;
    const page = keys.slice(start, start + limit);
    const result = {Items: page.map(sk => ({SK: sk, data: structuredClone(table.get(pk)!.get(sk))})),
      ...(start + limit < keys.length ? {LastEvaluatedKey: {PK: pk, SK: page.at(-1)}} : {})};
    if (reads.queries.at(-1) === 'RECON-RANGE') hooks.afterRangePage?.();
    return result;
  }} as unknown as DynamoDBDocumentClient;
  return {reads, dynamo: new DynamoRepositories('table', client)};
}

test('recon completion reads are bounded by the window after a one-time backfill (#292)', async () => {
  const since = '2026-11-01';
  const table = new Map<string, Map<string, unknown>>([['TENANT#A', new Map()]]);
  const rows = table.get('TENANT#A')!;
  const memory = new MemoryRepositories();
  const inWindow: Vehicle[] = [];
  for (let i = 0; i < 200; i++) {
    const v = vehicle({id: `old-${i}`, status: i % 2 ? 'sold' : 'available', readyAt: '2026-08-01'});
    rows.set(`VEHICLE#${v.id}`, v);
    await memory.forTenant('A').create(v, event(v));
  }
  for (const [id, readyAt, status] of [['new-1', '2026-11-05', 'available'], ['new-2', '2026-11-20', 'sold'], ['new-3', '2026-12-01', 'in recon']] as const) {
    const v = vehicle({id, readyAt, status});
    rows.set(`VEHICLE#${v.id}`, v);
    inWindow.push(v);
    await memory.forTenant('A').create(v, event(v));
  }
  const {reads, dynamo} = fakeDynamo(table);
  const repo = dynamo.forTenant('A');
  const warm = await repo.reconCompletionRows(since);
  assert.deepEqual(warm.map(v => v.id), inWindow.map(v => v.id));
  assert.deepEqual(warm, await memory.forTenant('A').reconCompletionRows(since));
  const keys = [...rows.keys()].filter(k => k.startsWith('VEHICLE#')).sort();
  assert.deepEqual(reads.starts, [undefined]);
  assert.equal([...rows.keys()].filter(k => k.startsWith('RECON-COMPLETION#')).length, reconStep);
  for (let i = reconStep; i < keys.length; i += reconStep) {
    assert.ok(!rows.has('RECON-COMPLETION-INDEX#ready'));
    const fresh = fakeDynamo(table);
    assert.deepEqual(await fresh.dynamo.forTenant('A').reconCompletionRows(since), warm);
    assert.deepEqual(fresh.reads.starts, [keys[i - 1]]);
  }
  assert.deepEqual([...rows.keys()].filter(k => k.startsWith('RECON-COMPLETION#')).sort(),
    keys.map(k => { const v = rows.get(k) as Vehicle; return `RECON-COMPLETION#${v.readyAt}#${v.id}`; }).sort());
  assert.equal(rows.get('RECON-COMPLETION-INDEX#ready'), true);
  reads.gets.length = 0; reads.queries.length = 0;
  const again = await repo.reconCompletionRows(since);
  assert.deepEqual(again, warm);
  assert.ok(!reads.queries.includes('VEHICLE#'), 'no VEHICLE# prefix query after backfill');
  assert.deepEqual(reads.queries, ['RECON-RANGE']);
  assert.deepEqual([...reads.gets].sort(), ['RECON-COMPLETION-INDEX#ready', 'VEHICLE#new-1', 'VEHICLE#new-2', 'VEHICLE#new-3']);
});

test('recon completion index follows readyAt writes, sales, deletes and migration imports in both repositories (#292)', async () => {
  const table = new Map<string, Map<string, unknown>>();
  const {dynamo} = fakeDynamo(table);
  for (const factory of [new MemoryRepositories(), dynamo]) {
    const repo = factory.forTenant('A');
    const v = vehicle({id: 'sync-1', readyAt: '2026-11-10'});
    await repo.create(v, event(v));
    const ids = async (since: string) => (await repo.reconCompletionRows(since)).map(row => row.id);
    assert.deepEqual(await ids('2026-11-01'), ['sync-1']);
    const moved = {...v, version: 2, readyAt: '2026-11-25', updatedAt: now};
    await repo.update(moved, 1, event(moved, 'vehicle.updated'));
    assert.deepEqual(await ids('2026-11-15'), ['sync-1']);
    assert.deepEqual(await ids('2026-11-01'), ['sync-1']);
    const sold = {...moved, version: 3, status: 'sold' as const};
    await repo.update(sold, 2, event(sold, 'vehicle.updated'));
    assert.deepEqual(await ids('2026-11-01'), ['sync-1'], 'sale after ready keeps the completion');
    const cleared = {...sold, version: 4, readyAt: null};
    await repo.update(cleared, 3, event(cleared, 'vehicle.updated'));
    assert.deepEqual(await ids('2026-11-01'), []);
    const back = {...cleared, version: 5, readyAt: '2026-11-28'};
    await repo.update(back, 4, event(back, 'vehicle.updated'));
    assert.deepEqual(await ids('2026-11-01'), ['sync-1']);
    await repo.delete('sync-1', 5, event({...back, version: 6}, 'vehicle.deleted'));
    assert.deepEqual(await ids('2026-11-01'), []);
    const imported = vehicle({id: 'sync-2', readyAt: '2026-11-12', status: 'sold'});
    await repo.commitMigration({expectedVersion: 0, guards: [],
      report: {id: 'import-1', tenantId: 'A', actorId: 'user', createdAt: now, entity: 'inventory', rows: [], columns: [], expected: {count: 1}, actual: {count: 1}},
      event: {id: 'evt-import', tenantId: 'A', actorId: 'user', aggregateId: 'import-1', aggregateVersion: 1, type: 'migration.imported', occurredAt: now, deliveryStatus: 'pending'},
      writes: [{record: imported, event: event(imported)}]});
    assert.deepEqual(await ids('2026-11-01'), ['sync-2']);
    if (factory === dynamo) assert.ok(table.get('TENANT#A')!.has('RECON-COMPLETION#2026-11-12#sync-2'));
  }
});

test('backfill survives a concurrent sale that bumps the version but keeps readyAt (#292 review)', async () => {
  const rows = new Map<string, unknown>();
  const v = vehicle({id: 'race-1', readyAt: '2026-11-10'});
  rows.set('VEHICLE#race-1', v);
  const table = new Map([['TENANT#A', rows]]);
  let bumped = false;
  const {dynamo} = fakeDynamo(table, {onVersionCheck: () => {
    if (bumped) return; bumped = true;
    // A sale lands between the backfill scan and its guarded write.
    rows.set('VEHICLE#race-1', {...v, version: 2, status: 'sold'});
  }});
  const repo = dynamo.forTenant('A');
  assert.deepEqual((await repo.reconCompletionRows('2026-11-01')).map(row => row.id), ['race-1']);
  assert.equal(rows.get('RECON-COMPLETION-INDEX#ready'), true);
  assert.ok(rows.has('RECON-COMPLETION#2026-11-10#race-1'));
  assert.deepEqual((await repo.reconCompletionRows('2026-11-01')).map(row => row.id), ['race-1']);
});

test('a completion moved later mid-scan is returned once, not twice (#292 review)', async () => {
  const rows = new Map<string, unknown>();
  for (let i = 0; i < 101; i++) {
    const v = vehicle({id: `mv-${String(i).padStart(3, '0')}`, readyAt: '2026-11-10'});
    rows.set(`VEHICLE#${v.id}`, v);
    rows.set(`RECON-COMPLETION#2026-11-10#${v.id}`, {id: v.id});
  }
  rows.set('RECON-COMPLETION-INDEX#ready', true);
  const table = new Map([['TENANT#A', rows]]);
  let moved = false;
  const {dynamo} = fakeDynamo(table, {afterRangePage: () => {
    if (moved) return; moved = true;
    // mv-000 finishes again at a later date while the scan is between pages:
    // its old row was already read, its new row sits ahead of the cursor.
    rows.delete('RECON-COMPLETION#2026-11-10#mv-000');
    rows.set('RECON-COMPLETION#2026-11-20#mv-000', {id: 'mv-000'});
    rows.set('VEHICLE#mv-000', {...vehicle({id: 'mv-000'}), readyAt: '2026-11-20'});
  }});
  const result = await dynamo.forTenant('A').reconCompletionRows('2026-11-01');
  assert.equal(result.length, 101);
  assert.equal(new Set(result.map(row => row.id)).size, 101);
});
