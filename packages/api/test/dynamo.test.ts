import { readFileSync } from 'node:fs';
import { intake } from '../src/crm.js';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import type { Invite, OutboxEvent, Vehicle } from '@freedms/shared';
import { FOREGROUND_BACKFILL_BUDGET as budget, DynamoRepositories, PUBLIC_SEARCH_BUCKETS, PUBLIC_SEARCH_ITEM_BYTES, PUBLIC_SEARCH_READ_BUDGET, VEHICLE_LOOKUP_METADATA_READS } from '../src/dynamo.js';
import { compareStock } from '../src/repository.js';
const vehicle: Vehicle = {id: 'v', tenantId: 'A', version: 1, mileage: null, stockNumber: 'test', vin: '1HGCM82633A004352', year: 2003, make: 'Test', model: 'Test', trim: '', status: 'available', listPrice: 0, cost: 0, reconCosts: [], dateStocked: '2026-10-19', location: '', notes: '', createdAt: '2026-10-19T00:00:00Z', updatedAt: '2026-10-19T00:00:00Z'};
const event: OutboxEvent = {id: 'e', tenantId: 'A', actorId: 'user', aggregateId: 'v', aggregateVersion: 1, type: 'vehicle.created', occurredAt: vehicle.createdAt, deliveryStatus: 'pending'};
test('Dynamo uses tenant partition keys for every read and follows all list pages', async () => {
  let pages = 0;
  const client = {send: async (command: GetCommand | QueryCommand) => {
    if (command instanceof GetCommand) { assert.equal(command.input.Key?.PK, 'TENANT#A'); assert.equal(command.input.ConsistentRead, true); return {}; }
    assert.equal(command.input.ExpressionAttributeValues?.[':pk'], 'TENANT#A');
    assert.equal(command.input.ExpressionAttributeValues?.[':prefix'], 'VEHICLE#'); pages++;
    return {Items: [{data: {...vehicle, id: String(pages)}}], ...(pages === 1 ? {LastEvaluatedKey: {PK: 'TENANT#A', SK: 'VEHICLE#1'}} : {})};
  }} as unknown as DynamoDBDocumentClient;
  const repo = new DynamoRepositories('table', client).forTenant('A');
  await repo.get('v'); await repo.membership('user'); await repo.tenant();
  assert.equal((await repo.list({})).length, 2); assert.equal(pages, 2);
});
test('Dynamo mutations send the business row and event together, with optimistic conditions', async () => {
  const commands: TransactWriteCommand[] = [];
  const client = {send: async (command: TransactWriteCommand | GetCommand) => {
    if (command instanceof GetCommand) return command.input.Key?.SK === 'VEHICLE#v'
      ? {Item: {data: {...vehicle, version: commands.length}}} : {};
    commands.push(command); return {}; }} as unknown as DynamoDBDocumentClient;
  const repo = new DynamoRepositories('table', client).forTenant('A');
  await repo.create(vehicle, event);
  await repo.update({...vehicle, version: 2}, 1, {...event, id: 'e2', aggregateVersion: 2, type: 'vehicle.updated'});
  await repo.delete('v', 2, {...event, id: 'e3', aggregateVersion: 3, type: 'vehicle.deleted'});
  for (const command of commands) {
    assert.ok(command instanceof TransactWriteCommand); const items = command.input.TransactItems!; assert.equal(items.length, 6);
    assert.equal(items.filter(i => (i.Put?.Item ?? i.Delete?.Key)?.SK.startsWith('VEHICLE-LOOKUP#')).length, 2);
    assert.ok(items.some(i => i.Put?.Item?.SK.startsWith('PUBLIC-SEARCH#')));
    assert.equal(items[1].Put?.Item?.PK, 'TENANT#A'); assert.match(items[1].Put?.Item?.SK, /^EVENT#/);
    assert.equal((items[0].Put?.Item ?? items[0].Delete?.Key)?.PK, 'TENANT#A');
  }
  assert.equal(commands[0].input.TransactItems![0].Put?.ConditionExpression, 'attribute_not_exists(PK)');
  assert.equal(commands[1].input.TransactItems![0].Put?.ExpressionAttributeValues?.[':v'], 1);
  assert.equal(commands[2].input.TransactItems![0].Delete?.ExpressionAttributeValues?.[':v'], 2);
  await assert.rejects(repo.create({...vehicle, tenantId: 'B'}, event), /scope/);
  await assert.rejects(repo.create(vehicle, {...event, tenantId: 'B'}), /scope/);
  assert.equal(commands.length, 3);
});
test('transaction conditional failures become conflicts, infrastructure failures stay failures', async () => {
  const cancellation = Object.assign(new Error('cancelled'), {name: 'TransactionCanceledException', CancellationReasons: [{Code: 'ConditionalCheckFailed'}]});
  const client = {send: async (command: unknown) => { if (command instanceof GetCommand) return {}; throw cancellation; }} as unknown as DynamoDBDocumentClient;
  await assert.rejects(new DynamoRepositories('table', client).forTenant('A').create(vehicle, event), {code: 'CONFLICT'});
});

test('Dynamo CRM reads remain partition-bound and customer/lead/event writes form one conditional transaction', async () => {
  const commands: (GetCommand | QueryCommand | TransactWriteCommand)[] = [];
  let pages = 0;
  const client = {send: async (command: GetCommand | QueryCommand | TransactWriteCommand) => {
    commands.push(command);
    if (command instanceof QueryCommand) { pages++; assert.equal(command.input.ExpressionAttributeValues?.[':pk'], 'TENANT#A'); return pages === 1 ? {Items: [], LastEvaluatedKey: {PK: 'TENANT#A', SK: 'CUSTOMER#c'}} : {Items: []}; }
    return {};
  }} as unknown as DynamoDBDocumentClient;
  const repo = new DynamoRepositories('table', client).forTenant('A');
  await repo.crmGet('customer', 'c'); await repo.crmGet('lead', 'l'); await repo.crmGet('intake', 'token'); await repo.crmList('customer');
  assert.equal(pages, 2);
  for (const c of commands) if (c instanceof GetCommand) assert.equal(c.input.Key?.PK, 'TENANT#A');
  const customer = {kind: 'customer' as const, id: 'c', tenantId: 'A', version: 1, createdAt: vehicle.createdAt, updatedAt: vehicle.updatedAt, name: 'Test', phone: '', email: '', address: '', notes: '', consent: {status: 'unknown' as const, timestamp: null, source: ''}};
  const lead = {kind: 'lead' as const, id: 'l', tenantId: 'A', version: 1, createdAt: vehicle.createdAt, updatedAt: vehicle.updatedAt, customerId: 'c', vehicleId: null, vehicleDescription: '', source: 'website' as const, sourceDetail: '', stage: 'new' as const, assigneeId: null, followUps: [], activities: []};
  const writes = [{record: customer, expectedVersion: 0, event: {...event, id: 'ec', aggregateId: 'c', type: 'customer.created' as const}}, {record: lead, expectedVersion: 0, event: {...event, id: 'el', aggregateId: 'l', type: 'lead.created' as const}}];
  await repo.crmWrite(writes);
  const transaction = commands.at(-1) as TransactWriteCommand;
  assert.equal(transaction.input.TransactItems?.length, 7);
  assert.deepEqual(transaction.input.TransactItems?.map(i => i.Put?.Item?.SK), ['EQUITY-BY-CUSTOMER#c#LEAD#l', 'EQUITY-PROJECTION#c', 'LEADLIST#EPOCH', 'CUSTOMER#c', 'EVENT#ec', 'LEAD#l', 'EVENT#el']);
  assert.ok(transaction.input.TransactItems?.every(i => i.Put?.Item?.PK === 'TENANT#A' && i.Put?.ConditionExpression === 'attribute_not_exists(PK)'));
  await repo.crmWrite([{...writes[1], record: {...lead, version: 2}, expectedVersion: 1, event: {...writes[1].event, aggregateVersion: 2, type: 'lead.updated'}}]);
  const update = commands.at(-1) as TransactWriteCommand;
  assert.equal(update.input.TransactItems?.find(i => i.Put?.Item?.SK === 'LEAD#l')?.Put?.ExpressionAttributeValues?.[':v'], 1);
  const count = commands.length;
  await assert.rejects(repo.crmWrite([{...writes[0], record: {...customer, tenantId: 'B'}}]), /scope/);
  await assert.rejects(repo.crmWrite([{...writes[1], event: {...writes[1].event, tenantId: 'B'}}]), /scope/);
  assert.equal(commands.length, count);
});

test('Dynamo desking/settings use scoped keys and mixed sold writes are one conditional transaction', async () => {
  const commands: (GetCommand | QueryCommand | TransactWriteCommand)[] = [];
  const client = {send: async (command: GetCommand | QueryCommand | TransactWriteCommand) => { commands.push(command);
    if (command instanceof GetCommand && command.input.Key?.SK === 'VEHICLE#v') return {Item: {data: vehicle}};
    return {}; }} as unknown as DynamoDBDocumentClient;
  const repo = new DynamoRepositories('table', client).forTenant('A');
  await repo.crmGet('deal', 'd'); await repo.crmGet('settings', 'workspace'); await repo.crmList('deal');
  assert.deepEqual(commands.slice(0, 2).map(c => (c as GetCommand).input.Key), [{PK: 'TENANT#A', SK: 'DEAL#d'}, {PK: 'TENANT#A', SK: 'SETTINGS#workspace'}]);
  assert.equal((commands[2] as QueryCommand).input.ExpressionAttributeValues?.[':pk'], 'TENANT#A');
  const settings = {id: 'workspace', kind: 'settings' as const, tenantId: 'A', version: 1, createdAt: vehicle.createdAt, updatedAt: vehicle.updatedAt, taxRateBps: 625, taxTradeDifference: true, docFee: 25000};
  const settingsWrite = {record: settings, expectedVersion: 0, event: {...event, id: 'settings-event', aggregateId: 'workspace', type: 'settings.created' as const}};
  await repo.crmWrite([settingsWrite]);
  assert.equal((commands.at(-1) as TransactWriteCommand).input.TransactItems?.length, 2);
  const d = {id: 'd', kind: 'deal' as const, tenantId: 'A', version: 3, createdAt: vehicle.createdAt, updatedAt: vehicle.updatedAt, taxRateBps: 0, taxTradeDifference: false, docFee: 0, vehicleId: 'v', customerId: 'c', leadId: 'l', type: 'cash' as const, trade: null, pencils: [{type: 'cash' as const, id: 'p', name: 'Cash', fiSelections: [], lease: null, price: 100, down: 0, term: 36, aprBps: 0}], workingPencilId: 'p', status: 'sold' as const, history: []};
  const l = {id: 'l', kind: 'lead' as const, tenantId: 'A', version: 2, createdAt: vehicle.createdAt, updatedAt: vehicle.updatedAt, customerId: 'c', vehicleId: 'v', vehicleDescription: '', source: 'walk-in' as const, sourceDetail: '', stage: 'sold' as const, assigneeId: null, followUps: [], activities: []};
  const writes = [{record: d, expectedVersion: 2, event: {...event, id: 'ed', aggregateId: 'd', aggregateVersion: 3, type: 'deal.updated' as const}}, {record: l, expectedVersion: 1, event: {...event, id: 'el', aggregateId: 'l', aggregateVersion: 2, type: 'lead.updated' as const}}];
  const vehicles = [{record: {...vehicle, version: 2, status: 'sold' as const}, expectedVersion: 1, event: {...event, id: 'ev', aggregateVersion: 2, type: 'vehicle.updated' as const}}];
  await repo.crmWrite(writes, vehicles);
  const items = (commands.at(-1) as TransactWriteCommand).input.TransactItems!;
  assert.equal(items.length, 14); assert.ok(items.every(i => (i.Put?.Item ?? i.Delete?.Key ?? i.ConditionCheck?.Key)?.PK === 'TENANT#A'));
  assert.ok(items.some(i => i.Delete?.Key?.SK.startsWith('AVAILABLE#')));
  assert.deepEqual(items.filter(i => i.Put && !i.Put.Item?.SK.startsWith('EVENT#')).map(i => i.Put?.ExpressionAttributeValues?.[':v']), [undefined, undefined, undefined, undefined, undefined, undefined, 1, 2, 1]);
  const count = commands.length;
  await assert.rejects(repo.crmWrite([{...settingsWrite, record: {...settings, tenantId: 'B'}}]), /scope/);
  await assert.rejects(repo.crmWrite(writes, [{...vehicles[0], record: {...vehicles[0].record, tenantId: 'B'}}]), /scope/);
  await assert.rejects(repo.crmWrite(writes, [{...vehicles[0], event: {...vehicles[0].event, id: 'ed'}}]), /Invalid/);
  assert.equal(commands.length, count);
});

test('Dynamo MFA saves record and event atomically with scoped keys and conditional versions', async () => {
  const commands: (GetCommand | TransactWriteCommand)[] = [];
  const client = {send: async (command: typeof commands[number]) => { commands.push(command); return {}; }} as unknown as DynamoDBDocumentClient;
  const repo = new DynamoRepositories('table', client).forTenant('A');
  const record: import('@freedms/shared').MfaRecord = {id: 'user', userId: 'user', tenantId: 'A', version: 1, createdAt: vehicle.createdAt, updatedAt: vehicle.createdAt, enabled: false, secret: null, pendingSecret: 'TEST', recoveryHashes: [], failedAttempts: 0, lockedUntil: null, lastTotpStep: null};
  const change: OutboxEvent = {...event, id: 'mfa-event', aggregateId: 'user', type: 'mfa.setup'};
  await repo.saveMfa(record, 0, change);
  await repo.saveMfa({...record, version: 2}, 1, {...change, id: 'next', aggregateVersion: 2});
  await repo.mfa('user');
  const items = (commands[0] as TransactWriteCommand).input.TransactItems!;
  assert.equal(items.length, 2); assert.deepEqual(items.map(i => i.Put?.Item?.SK), ['MFA#user', 'EVENT#mfa-event']);
  assert.ok(items.every(i => i.Put?.Item?.PK === 'TENANT#A' && i.Put.ConditionExpression === 'attribute_not_exists(PK)'));
  const update = (commands[1] as TransactWriteCommand).input.TransactItems![0].Put!;
  assert.equal(update.ConditionExpression, '#d.#v = :v'); assert.deepEqual(update.ExpressionAttributeValues, {':v': 1});
  assert.deepEqual((commands[2] as GetCommand).input.Key, {PK: 'TENANT#A', SK: 'MFA#user'});
  assert.equal((commands[2] as GetCommand).input.ConsistentRead, true);
  await assert.rejects(repo.saveMfa({...record, tenantId: 'B'}, 0, change), /scope/);
  await assert.rejects(repo.saveMfa(record, 0, {...change, tenantId: 'B'}), /scope/);
  await assert.rejects(repo.saveMfa(record, 0, {...change, type: 'vehicle.created'}), /outbox/);
  await assert.rejects(repo.saveMfa(record, 0, {...change, aggregateId: 'other'}), /outbox/);
  await assert.rejects(repo.saveMfa(record, 1, change), /version/);
  assert.equal(commands.length, 3);
});

test('Dynamo F&I generic CRM path uses scoped hyphenated keys and conditional versions', async () => {
  const commands: (GetCommand | QueryCommand | TransactWriteCommand)[] = [];
  const client = {send: async (command: typeof commands[number]) => { commands.push(command); return {}; }} as unknown as DynamoDBDocumentClient;
  const repo = new DynamoRepositories('table', client).forTenant('A');
  await repo.crmGet('fi-product', 'p'); await repo.crmList('fi-product');
  assert.deepEqual((commands[0] as GetCommand).input.Key, {PK: 'TENANT#A', SK: 'FI-PRODUCT#p'});
  assert.equal((commands[1] as QueryCommand).input.ExpressionAttributeValues?.[':prefix'], 'FI-PRODUCT#');
  assert.equal((commands[1] as QueryCommand).input.ExpressionAttributeValues?.[':pk'], 'TENANT#A');
  const record: import('@freedms/shared').FiProduct = {id: 'p', kind: 'fi-product', tenantId: 'A', version: 1, createdAt: vehicle.createdAt, updatedAt: vehicle.updatedAt, name: 'GAP', category: 'gap', cost: 100, retailPrice: 200, termNotes: '', active: true};
  const change: OutboxEvent = {...event, aggregateId: 'p', type: 'fi-product.created'};
  await repo.crmWrite([{record, expectedVersion: 0, event: change}]);
  let items = (commands.at(-1) as TransactWriteCommand).input.TransactItems!;
  assert.equal(items[0].Put?.Item?.SK, 'FI-PRODUCT#p'); assert.equal(items[0].Put?.Item?.PK, 'TENANT#A');
  assert.equal(items[0].Put?.ConditionExpression, 'attribute_not_exists(PK)'); assert.equal(items[1].Put?.Item?.PK, 'TENANT#A');
  await repo.crmWrite([{record: {...record, version: 2}, expectedVersion: 1, event: {...change, id: 'e2', aggregateVersion: 2, type: 'fi-product.updated'}}]);
  items = (commands.at(-1) as TransactWriteCommand).input.TransactItems!;
  assert.equal(items[0].Put?.ExpressionAttributeValues?.[':v'], 1);
});

test('Treasury records and lock use tenant partitions and atomic versioned outbox transactions offline', async () => {
  const commands: (GetCommand | QueryCommand | TransactWriteCommand)[] = [];
  const client = {send: async (command: GetCommand | QueryCommand | TransactWriteCommand) => { commands.push(command); return {}; }} as unknown as DynamoDBDocumentClient;
  const repo = new DynamoRepositories('table', client).forTenant('A');
  for (const kind of ['accounting-lock', 'bank-reconciliation'] as const) {
    await repo.crmGet(kind, 'id'); await repo.crmList(kind);
  }
  for (const c of commands) {
    if (c instanceof GetCommand) assert.equal(c.input.Key?.PK, 'TENANT#A');
    if (c instanceof QueryCommand) assert.equal(c.input.ExpressionAttributeValues?.[':pk'], 'TENANT#A');
  }
  const lock = {id: 'ledger', tenantId: 'A', version: 1, createdAt: vehicle.createdAt, updatedAt: vehicle.updatedAt, kind: 'accounting-lock' as const};
  const period = {...lock, id: 'period', kind: 'bank-reconciliation' as const, accountId: 'account-1000', from: '2026-09-01', to: '2026-09-30', opening: 0, closing: 0, status: 'open' as const, lines: []};
  const {treasuryWrite} = await import('../src/treasury.js');
  const principal = {tenantId: 'A', userId: 'user', role: 'admin' as const};
  await repo.crmWrite([treasuryWrite(lock, principal), treasuryWrite(period, principal)]);
  const transaction = commands.at(-1) as TransactWriteCommand;
  assert.equal(transaction.input.TransactItems?.length, 4);
  assert.ok(transaction.input.TransactItems?.every(i => i.Put?.Item?.PK === 'TENANT#A' && i.Put?.ConditionExpression === 'attribute_not_exists(PK)'));
  for (const record of [lock, period]) {
    await assert.rejects(new DynamoRepositories('table', client).forTenant('B').crmWrite([treasuryWrite(record, principal)]), /scope/);
    await assert.rejects(repo.crmWrite([treasuryWrite({...record, tenantId: 'B'}, principal)]), /scope/);
  }
});

test('Audit outbox pagination and privacy reads stay in the authenticated tenant partition', async () => {
  let pages = 0;
  const client = {send: async (command: GetCommand | QueryCommand) => {
    if (command instanceof GetCommand) {
      assert.deepEqual(command.input.Key, {PK: 'TENANT#A', SK: 'PRIVACY-REQUEST#foreign-id'}); return {};
    }
    assert.equal(command.input.KeyConditionExpression, 'PK = :pk AND begins_with(SK, :prefix)');
    assert.deepEqual(command.input.ExpressionAttributeValues, {':pk': 'TENANT#A', ':prefix': 'EVENT#'});
    pages++;
    if (pages === 1) return {Items: [{data: event}], LastEvaluatedKey: {PK: 'TENANT#A', SK: 'EVENT#e'}};
    assert.deepEqual(command.input.ExclusiveStartKey, {PK: 'TENANT#A', SK: 'EVENT#e'});
    return {Items: [{data: {...event, id: 'second'}}]};
  }} as unknown as DynamoDBDocumentClient;
  const repo = new DynamoRepositories('table', client).forTenant('A');
  assert.equal(await repo.crmGet('privacy-request', 'foreign-id'), undefined);
  assert.deepEqual((await repo.events()).map(e => e.id), ['e', 'second']); assert.equal(pages, 2);
});

test('Dynamo vehicle pages filter and sort across all query pages before slicing', async () => {
  let calls = 0;
  const client = {send: async (command: QueryCommand | GetCommand) => {
    if (command instanceof GetCommand) {
      const key = command.input.Key!.SK;
      if (key === 'STATUS-INDEX#ready') return {Item: {data: true}};
      const id = key.slice('VEHICLE#'.length);
      return {Item: {data: {...vehicle, id, ...(id === 'newer' ? {createdAt: '2026-10-20T00:00:00Z'} : {})}}};
    }
    assert.equal(command.input.ExpressionAttributeValues?.[':pk'], 'TENANT#A');
    assert.equal(command.input.ExpressionAttributeValues?.[':prefix'], 'AVAILABLE#');
    calls++;
    if (calls === 1) return {Items: [{data: [{id: 'newer'}]}], LastEvaluatedKey: {PK: 'TENANT#A', SK: 'AVAILABLE#1'}};
    assert.deepEqual(command.input.ExclusiveStartKey, {PK: 'TENANT#A', SK: 'AVAILABLE#1'});
    return {Items: [{data: [{id: 'a'}, {id: 'z'}]}]};
  }} as unknown as DynamoDBDocumentClient;
  const page = await new DynamoRepositories('table', client).forTenant('A').listPage({limit: 1, offset: 1, status: 'available', search: 'TEST'});
  assert.equal(calls, 2); assert.equal(page.total, 3); assert.deepEqual(page.vehicles.map(v => v.id), ['a']);
});

test('Dynamo lead pages join and filter across all lead and customer query pages before slicing', async () => {
  const calls: Record<string, number> = {};
  const lead = {kind: 'lead', tenantId: 'A', customerId: 'c', stage: 'new', assigneeId: null, source: 'phone', vehicleDescription: 'Sedan', createdAt: '2026-10-19T00:00:00Z'};
  const client = {send: async (command: QueryCommand | GetCommand) => {
    if (command instanceof GetCommand) { assert.equal(command.input.Key?.SK, 'LEADLIST#EPOCH'); assert.equal(command.input.ConsistentRead, true); return {}; }
    assert.equal(command.input.ExpressionAttributeValues?.[':pk'], 'TENANT#A');
    const prefix = String(command.input.ExpressionAttributeValues?.[':prefix']);
    assert.ok(['LEAD#', 'CUSTOMER#'].includes(prefix));
    calls[prefix] = (calls[prefix] ?? 0) + 1;
    const second = !!command.input.ExclusiveStartKey;
    if (second) assert.deepEqual(command.input.ExclusiveStartKey, {PK: 'TENANT#A', SK: `${prefix}cursor`});
    const data = prefix === 'LEAD#' ? (second ? [{...lead, id: 'a'}, {...lead, id: 'newer', customerId: 'd', createdAt: '2026-10-20T00:00:00Z'}] : [{...lead, id: 'z'}, {...lead, id: 'excluded', stage: 'lost'}, {...lead, id: 'orphan', customerId: 'missing'}]) : [{kind: 'customer', id: second ? 'c' : 'd', name: 'Jamie', email: '', phone: ''}];
    return {Items: data.map(data => ({data})), ...(second ? {} : {LastEvaluatedKey: {PK: 'TENANT#A', SK: `${prefix}cursor`}})};
  }} as unknown as DynamoDBDocumentClient;
  const page = await new DynamoRepositories('table', client).forTenant('A').leadListPage({limit: 1, offset: 1, stage: 'new', assignee: null, search: 'JAMIE'});
  assert.deepEqual(calls, {'LEAD#': 2, 'CUSTOMER#': 2});
  assert.equal(page.total, 3); assert.deepEqual(page.leads.map(l => l.id), ['a']); assert.deepEqual(page.customers.map(c => c.id), ['c']);
});

test('Dynamo lead summary counts each scoped page before requesting the next, including empty pages', async () => {
  let calls = 0, consumed = 0;
  const client = {send: async (command: QueryCommand) => {
    assert.ok(command instanceof QueryCommand);
    const input = command.input;
    assert.equal(input.TableName, 'table');
    assert.equal(input.KeyConditionExpression, 'PK = :pk AND begins_with(SK, :prefix)');
    assert.equal(input.ExpressionAttributeValues?.[':prefix'], 'LEAD#');
    assert.equal(input.ConsistentRead, true);
    if (input.ExpressionAttributeValues?.[':pk'] === 'TENANT#B') return {};
    assert.equal(input.ExpressionAttributeValues?.[':pk'], 'TENANT#A');
    const page = calls++;
    assert.equal(consumed, page === 0 ? 0 : 1);
    assert.deepEqual(input.ExclusiveStartKey, page === 0 ? undefined : {PK: 'TENANT#A', SK: `LEAD#${page}`});
    return {Items: page === 1 ? [] : [{data: {kind: 'lead',
      get stage() { assert.equal(calls, page + 1, 'row must be counted before next query'); consumed++; return page === 0 ? 'new' : 'contacted'; },
      source: 'phone'}}], ...(page < 2 ? {LastEvaluatedKey: {PK: 'TENANT#A', SK: `LEAD#${page + 1}`}} : {})};
  }} as unknown as DynamoDBDocumentClient;
  const repositories = new DynamoRepositories('table', client);
  const summary = await repositories.forTenant('A').leadSummary();
  assert.equal(calls, 3); assert.equal(consumed, 2); assert.equal(summary.total, 2);
  assert.deepEqual(summary.byStage.map(row => row.count), [1, 1, 0, 0, 0, 0, 0]);
  assert.equal(summary.bySource.find(row => row.source === 'phone')!.count, 2);
  assert.ok(summary.bySource.filter(row => row.source !== 'phone').every(row => row.count === 0));
  const empty = await repositories.forTenant('B').leadSummary();
  assert.equal(empty.total, 0); assert.ok([...empty.byStage, ...empty.bySource].every(row => row.count === 0));
});

test('Dynamo service board filters each scoped page before fetching the next and follows all cursors', async () => {
  const {boardRows, boardDay, boardIds} = await import('./fixtures/service-board.js');
  const calls: Record<string, number> = {};
  let consumed = true;
  const client = {send: async (command: QueryCommand) => {
    assert.ok(consumed, 'previous page must be filtered before the next query');
    const input = command.input, prefix = String(input.ExpressionAttributeValues?.[':prefix']);
    assert.equal(input.TableName, 'table'); assert.equal(input.ConsistentRead, true);
    assert.equal(input.KeyConditionExpression, 'PK = :pk AND begins_with(SK, :prefix)');
    assert.ok(['SERVICE-APPOINTMENT#', 'REPAIR-ORDER#', 'SIGNATURE#', 'TECHNICIAN#'].includes(prefix));
    if (input.ExpressionAttributeValues?.[':pk'] === 'TENANT#B') return {};
    assert.equal(input.ExpressionAttributeValues?.[':pk'], 'TENANT#A');
    if (prefix === 'SIGNATURE#') assert.equal(calls['REPAIR-ORDER#'], 3);
    const page = calls[prefix] ?? 0; calls[prefix] = page + 1;
    assert.deepEqual(input.ExclusiveStartKey, page ? {PK: 'TENANT#A', SK: `${prefix}${page}`} : undefined);
    const rows = boardRows.filter(r => `${r.kind.toUpperCase()}#` === prefix);
    const selected = page === 0 ? rows.slice(0, 1) : page === 1 ? [] : rows.slice(1);
    consumed = selected.length === 0;
    return {Items: selected.map(row => ({data: {...row, get kind() { consumed = true; assert.equal(calls[prefix], page + 1); return row.kind; }}})),
      ...(page < 2 ? {LastEvaluatedKey: {PK: 'TENANT#A', SK: `${prefix}${page + 1}`}} : {})};
  }} as unknown as DynamoDBDocumentClient;
  const repositories = new DynamoRepositories('table', client);
  const board = await repositories.forTenant('A').serviceBoard(boardDay);
  assert.deepEqual(Object.fromEntries(Object.entries(board).map(([kind, rows]) => [kind, rows.map((r: {id: string}) => r.id)])), boardIds);
  assert.deepEqual(Object.values(calls), [3, 3, 3, 3]);
  assert.deepEqual(await repositories.forTenant('B').serviceBoard(boardDay), {appointments: [], repairOrders: [], signatures: [], technicians: []});
});

test('Dynamo service epoch uses a consistent Get and one conditional Put in the service transaction', async () => {
  const {boardOrder} = await import('./fixtures/service-board.js');
  const commands: (GetCommand | TransactWriteCommand)[] = [];
  let stored: number | undefined;
  const client = {send:async(command:GetCommand | TransactWriteCommand)=>{
    commands.push(command);
    if (command instanceof GetCommand) {
      assert.equal(command.input.Key?.PK, 'TENANT#A');
      assert.ok(['SERVICEBOARD#EPOCH', 'LEADLIST#EPOCH'].includes(command.input.Key?.SK));
      assert.equal(command.input.ConsistentRead,true);
      return stored === undefined ? {} : {Item:{data:{version:stored}}};
    }
    return {};
  }} as unknown as DynamoDBDocumentClient;
  const repo = new DynamoRepositories('table',client).forTenant('A');
  assert.equal(await repo.serviceBoardEpoch(),0);
  for (const version of [undefined,7]) {
    stored = version;
    await repo.crmWrite([boardOrder,{...boardOrder,id:'second'}].map(record=>({record,expectedVersion:0,event:{...event,id:`event-${record.id}`,aggregateId:record.id,type:'repair-order.created'}})));
    const items = (commands.at(-1) as TransactWriteCommand).input.TransactItems!;
    assert.equal(items.length,7);
    const epochs = items.filter(i=>i.Put?.Item?.SK==='SERVICEBOARD#EPOCH');
    assert.equal(epochs.length,1);
    assert.deepEqual(epochs[0].Put?.Item,{PK:'TENANT#A',SK:'SERVICEBOARD#EPOCH',data:{version:(version ?? 0)+1}});
    assert.equal(epochs[0].Put?.ConditionExpression,version===undefined?'attribute_not_exists(PK)':'#d.#v = :v');
    assert.deepEqual(epochs[0].Put?.ExpressionAttributeValues,version===undefined?undefined:{':v':version});
  }
  commands.length=0;
  const lead: import('@freedms/shared').Lead = {kind:'lead',id:'lead',tenantId:'A',version:1,createdAt:vehicle.createdAt,updatedAt:vehicle.updatedAt,customerId:'c',vehicleId:null,vehicleDescription:'',source:'walk-in',sourceDetail:'',stage:'new',assigneeId:null,followUps:[],activities:[]};
  await repo.crmWrite([{record:lead,expectedVersion:0,event:{...event,aggregateId:lead.id,type:'lead.created'}}]);
  assert.equal(commands.length,2);
  assert.deepEqual((commands[1] as TransactWriteCommand).input.TransactItems?.map(i=>i.Put?.Item?.SK),['EQUITY-BY-CUSTOMER#c#LEAD#lead','LEADLIST#EPOCH','LEAD#lead','EVENT#e']);
});

test('Dynamo sales read filters each deal page before advancing, including empty pages', async () => {
  let calls = 0, consumed = true;
  const client = {send: async (command: QueryCommand) => {
    assert.ok(command instanceof QueryCommand, 'excluded deals must not cause point gets');
    assert.ok(consumed, 'filter the previous page before advancing');
    const input = command.input;
    assert.equal(input.TableName, 'table'); assert.equal(input.ConsistentRead, true);
    assert.equal(input.ExpressionAttributeValues?.[':prefix'], 'DEAL#');
    assert.equal(input.KeyConditionExpression, 'PK = :pk AND begins_with(SK, :prefix)');
    if (input.ExpressionAttributeValues?.[':pk'] === 'TENANT#B') return {};
    assert.equal(input.ExpressionAttributeValues?.[':pk'], 'TENANT#A');
    const page = calls++;
    assert.deepEqual(input.ExclusiveStartKey, page ? {PK: 'TENANT#A', SK: `DEAL#${page}`} : undefined);
    consumed = page === 1;
    return {Items: page === 1 ? [] : [{data: {kind: 'deal',
      get status() { assert.equal(calls, page + 1); consumed = true; return 'sold'; },
      history: [], updatedAt: '2026-09-01T00:00:00Z'}}],
      ...(page < 2 ? {LastEvaluatedKey: {PK: 'TENANT#A', SK: `DEAL#${page + 1}`}} : {})};
  }} as unknown as DynamoDBDocumentClient;
  const repositories = new DynamoRepositories('table', client), range = {from: '2026-10-01', to: null};
  for (const tenant of ['A', 'B']) assert.deepEqual(await repositories.forTenant(tenant).salesReportRows(range), {deals: [], vehicles: [], customers: []});
  assert.equal(calls, 3);
});

test('Dynamo lead cache validates epochs across instances and invalidates transactionally for lead/customer writes only', async () => {
  const commands: (GetCommand | QueryCommand | TransactWriteCommand)[] = [];
  const records = new Map<string, unknown>();
  const client = {send: async (command: GetCommand | QueryCommand | TransactWriteCommand) => {
    commands.push(command);
    if (command instanceof GetCommand) {
      assert.equal(command.input.ConsistentRead, true);
      const data = records.get(`${command.input.Key?.PK}/${command.input.Key?.SK}`);
      return data ? {Item: {data}} : {};
    }
    if (command instanceof QueryCommand) {
      const prefix = `${command.input.ExpressionAttributeValues?.[':pk']}/${command.input.ExpressionAttributeValues?.[':prefix']}`;
      return {Items: [...records].filter(([key]) => key.startsWith(prefix)).map(([, data]) => ({data}))};
    }
    for (const item of command.input.TransactItems ?? []) if (item.Put) {
      const {PK, SK, data} = item.Put.Item!;
      records.set(`${PK}/${SK}`, structuredClone(data));
    }
    return {};
  }} as unknown as DynamoDBDocumentClient;
  const repositories = new DynamoRepositories('table', client), repo = repositories.forTenant('A');
  const other = new DynamoRepositories('table', client).forTenant('A');
  const query = {limit: 1, offset: 0};
  const counts = () => ['LEAD#', 'CUSTOMER#'].map(prefix => commands.filter(c => c instanceof QueryCommand && c.input.ExpressionAttributeValues?.[':prefix'] === prefix).length);
  assert.deepEqual(await repo.leadListPage(query), {leads: [], customers: [], total: 0});
  assert.deepEqual(await other.leadListPage(query), {leads: [], customers: [], total: 0});
  const customer: import('@freedms/shared').Customer = {kind: 'customer', id: 'c', tenantId: 'A', version: 1, createdAt: vehicle.createdAt, updatedAt: vehicle.updatedAt, name: 'Jamie', phone: '', email: '', address: '', notes: '', consent: {status: 'unknown', timestamp: null, source: ''}};
  const lead: import('@freedms/shared').Lead = {kind: 'lead', id: 'l', tenantId: 'A', version: 1, createdAt: vehicle.createdAt, updatedAt: vehicle.updatedAt, customerId: 'c', vehicleId: null, vehicleDescription: '', source: 'website', sourceDetail: '', stage: 'new', assigneeId: null, followUps: [], activities: []};
  const write = (record: import('@freedms/shared').CrmEntity): import('../src/repository.js').CrmWrite => ({record, expectedVersion: record.version - 1, event: {...event, id: `${record.id}-${record.version}`, aggregateId: record.id, aggregateVersion: record.version, type: `${record.kind}.${record.version === 1 ? 'created' : 'updated'}` as typeof event.type}});
  for (const [index, rows] of [[customer, lead], [{...lead, version: 2, vehicleDescription: 'Changed'}], [{...customer, version: 2, name: 'Renamed'}]].entries()) {
    await repo.crmWrite(rows.map(write));
    const items = (commands.at(-1) as TransactWriteCommand).input.TransactItems!;
    const epochs = items.filter(i => i.Put?.Item?.SK === 'LEADLIST#EPOCH');
    assert.equal(epochs.length, 1);
    assert.deepEqual(epochs[0].Put?.Item, {PK: 'TENANT#A', SK: 'LEADLIST#EPOCH', data: {version: index + 1}});
    assert.equal(epochs[0].Put?.ConditionExpression, index ? '#d.#v = :v' : 'attribute_not_exists(PK)');
    assert.deepEqual(epochs[0].Put?.ExpressionAttributeValues, index ? {':v': index} : undefined);
    assert.deepEqual(epochs[0].Put?.ExpressionAttributeNames, index ? {'#d': 'data', '#v': 'version'} : undefined);
    const before = counts();
    const page = await repo.leadListPage(query);
    assert.deepEqual(counts(), before.map(n => n + 1));
    assert.equal(page.leads[0].vehicleDescription, index >= 1 ? 'Changed' : '');
    assert.equal(page.customers[0].name, index === 2 ? 'Renamed' : 'Jamie');
    const expected = structuredClone(page);
    page.customers[0].name = 'polluted'; page.leads[0].vehicleDescription = 'polluted';
    const gets = commands.filter(c => c instanceof GetCommand).length;
    assert.deepEqual(await repositories.forTenant('A').leadListPage(query), expected);
    assert.equal(commands.filter(c => c instanceof GetCommand).length, gets + 1);
    assert.deepEqual(counts(), before.map(n => n + 1));
    // A separate warm instance must observe the new epoch too.
    assert.deepEqual(await other.leadListPage(query), expected);
    assert.deepEqual(counts(), before.map(n => n + 2));
  }
  await repo.crmWrite([write({kind: 'settings', id: 'workspace', tenantId: 'A', version: 1, createdAt: vehicle.createdAt, updatedAt: vehicle.updatedAt, taxRateBps: 0, taxTradeDifference: false, docFee: 0})]);
  assert.ok(!(commands.at(-1) as TransactWriteCommand).input.TransactItems!.some(i => i.Put?.Item?.SK === 'LEADLIST#EPOCH'));
  const before = counts();
  await repo.leadListPage(query); assert.deepEqual(counts(), before);
  assert.deepEqual(await repositories.forTenant('B').leadListPage(query), {leads: [], customers: [], total: 0});
  for (let offset = 1; offset <= 4; offset++) assert.equal((await repo.leadListPage({...query, offset})).leads.length, 0);
  const evicted = counts(); await repo.leadListPage(query);
  assert.deepEqual(counts(), evicted.map(n => n + 1));
});
test('Dynamo invite scrub is a same-version conditional put that requires a stored plaintext token (#179)', async () => {
  const invite: Invite = {id: 'inv', kind: 'invite', tenantId: 'A', version: 3, createdAt: '2026-10-19T00:00:00Z', updatedAt: '2026-10-19T00:00:00Z', name: 'Staff', email: 'staff@example.test', role: 'staff', tokenHash: 'a'.repeat(64), expiresAt: '2026-10-26T00:00:00Z', status: 'pending'};
  const commands: PutCommand[] = [];
  const client = {send: async (command: PutCommand) => { commands.push(command); return {}; }} as unknown as DynamoDBDocumentClient;
  const repo = new DynamoRepositories('table', client).forTenant('A');
  assert.equal(await repo.scrubInvite(invite), true);
  assert.equal(commands.length, 1);
  const input = commands[0].input;
  assert.equal(input.Item?.PK, 'TENANT#A'); assert.equal(input.Item?.SK, 'INVITE#inv');
  assert.deepEqual(input.Item?.data, invite); assert.equal('token' in (input.Item?.data as object), false);
  assert.match(input.ConditionExpression!, /#d\.#v = :v AND attribute_exists\(#d\.#token\)/);
  assert.equal(input.ExpressionAttributeValues?.[':v'], 3);
  assert.equal(await repo.scrubInvite({...invite, token: 'secret'} as Invite), false);
  assert.equal(commands.length, 1);
  const failed = Object.assign(new Error('nope'), {name: 'ConditionalCheckFailedException'});
  const refusing = {send: async () => { throw failed; }} as unknown as DynamoDBDocumentClient;
  assert.equal(await new DynamoRepositories('table', refusing).forTenant('A').scrubInvite(invite), false);
  const conflicted = Object.assign(new Error('busy'), {name: 'TransactionConflictException'});
  const busy = {send: async () => { throw conflicted; }} as unknown as DynamoDBDocumentClient;
  assert.equal(await new DynamoRepositories('table', busy).forTenant('A').scrubInvite(invite), false);
});

function statusDynamo(pageSize = 2) {
  type Item = NonNullable<PutCommand['input']['Item']>;
  const table = new Map<string, Item>();
  const store = (item: Item) => table.set(item.PK + '/' + item.SK, item);
  const queries: QueryCommand[] = [];
  const stats = {gets: 0, vehicleGets: 0, lookupMetadata: 0, lookupRows: 0, sourceRows: 0, projectionRows: 0, projectionBytes: 0, loseSplit: false, loseCursor: false};
  const migration = {items: 0, bytes: 0}, fallback = {items: 0, bytes: 0};
  const transactions: TransactWriteCommand[] = [];
  const client = {send: async (command: GetCommand | QueryCommand | TransactWriteCommand | PutCommand) => {
    if (command instanceof GetCommand) {
      const key = command.input.Key!;
      assert.equal(command.input.ConsistentRead, true);
      stats.gets++;
      if (key.SK.includes('VEHICLE-LOOKUP-INDEX#') || key.SK === 'MIGRATION#EPOCH') stats.lookupMetadata++;
      if (key.SK.startsWith('VEHICLE#')) stats.vehicleGets++;
      return {Item: table.get(key.PK + '/' + key.SK)};
    }
    if (command instanceof PutCommand) {
      const item = command.input.Item!;
      if (item.cursor) {
        const previous = table.get(item.PK + '/' + item.SK);
        assert.equal(command.input.ConditionExpression, previous ? '#cursor = :expected' : 'attribute_not_exists(PK)');
        assert.equal(command.input.ExpressionAttributeValues?.[':expected'], previous?.cursor);
        if (stats.loseCursor) {
          stats.loseCursor = false;
          store(item); // A competitor saved the same position, then stopped before publishing readiness.
          throw Object.assign(new Error('lost cursor'), {name: 'ConditionalCheckFailedException'});
        }
      }
      store(item);
      return {};
    }
    if (command instanceof QueryCommand) {
      queries.push(command);
      const values = command.input.ExpressionAttributeValues!;
      const rows = [...table.values()].filter(row => row.PK === values[':pk'] && row.SK.startsWith(values[':prefix'])
        && row.SK > (command.input.ExclusiveStartKey?.SK ?? '')).sort((a, b) => a.SK < b.SK ? -1 : 1);
      const items = rows.slice(0, Math.min(pageSize, command.input.Limit ?? Infinity));
      if (values[':prefix'] === 'VEHICLE#') {
        stats.sourceRows += items.length;
        const cost = command.input.Limit ? migration : fallback;
        cost.items += items.length;
        for (const item of items) cost.bytes += Buffer.byteLength(JSON.stringify(item));
      }
      if (values[':prefix'].startsWith('VEHICLE-LOOKUP#')) stats.lookupRows += items.length;
      if (values[':prefix'] === 'PUBLIC-SEARCH#') {
        assert.equal(command.input.ReturnConsumedCapacity, 'TOTAL');
        stats.projectionRows += items.length;
        for (const item of items) stats.projectionBytes += searchBytes(item);
      }
      const last = items.at(-1);
      return {Items: items, ConsumedCapacity: {CapacityUnits: 2}, LastEvaluatedKey: items.length < rows.length && last ? {PK: last.PK, SK: last.SK} : undefined};
    }
    const actions = command.input.TransactItems!;
    const child = actions.findIndex(i => i.Put?.Item?.SK.startsWith('PUBLIC-SEARCH#') && i.Put.Item.SK.includes('/'));
    if (stats.loseSplit && child > 1) {
      stats.loseSplit = false;
      throw Object.assign(new Error('split race'), {name: 'TransactionCanceledException',
        CancellationReasons: actions.map((_, i) => ({Code: i === child ? 'ConditionalCheckFailed' : 'None'}))});
    }
    transactions.push(command);
    const keys = new Set<string>();
    for (const action of command.input.TransactItems!) {
      const row = (action.Put?.Item ?? action.Delete?.Key ?? action.Update?.Key ?? action.ConditionCheck?.Key)!;
      const key = row.PK + '/' + row.SK;
      assert.ok(!keys.has(key)); keys.add(key);
      if (action.Put) store(row);
      if (action.Delete) table.delete(key);
      if (action.Update) {
        const item = table.get(key)!;
        const field = action.Update.UpdateExpression!.split(' ')[1];
        assert.deepEqual(item[field], action.Update.ExpressionAttributeValues?.[':refs']);
        item[field] = action.Update.ExpressionAttributeValues?.[':remaining'];
      }
    }
    assert.ok(keys.size <= 100);
    return command.input.ReturnConsumedCapacity ? {ConsumedCapacity: [{CapacityUnits: 4}]} : {};
  }} as unknown as DynamoDBDocumentClient;
  return {client, stats, table, store, queries, transactions, migration, fallback};
}

test('ADF reads only exact matches on a fresh tenant and skips inventory entirely on replay', async () => {
  const {client, stats, store, queries} = statusDynamo(1);
  const repositories = new DynamoRepositories('table', client);
  const repo = repositories.forTenant('A');
  await repo.provision({id: 'A', name: 'Dealer', createdAt: vehicle.createdAt}, {id: 'owner', name: 'Owner'},
    {tenantId: 'A', userId: 'owner', role: 'admin', active: true}, {...event, aggregateId: 'A', type: 'tenant.created'});
  const sold = {...vehicle, status: 'sold' as const, stockNumber: 'H123'};
  for (let i = 0; i < 120; i++) {
    const id = 'other' + i;
    await repo.create({...sold, id, vin: String(i).padStart(17, '0'), stockNumber: 'H123#' + i}, {...event, id, aggregateId: id});
  }
  await repositories.forTenant('B').create({...sold, tenantId: 'B', id: 'foreign'},
    {...event, tenantId: 'B', aggregateId: 'foreign'});
  assert.equal(await repo.uniqueVehicleId('vin', sold.vin), null);
  await repo.create(sold, event);
  const intakeToken = 'A.' + 'a'.repeat(64);
  store({PK: 'TENANT#A', SK: 'INTAKE#token', data: {tenantId: 'A', updatedAt: vehicle.createdAt,
    hash: createHash('sha256').update(intakeToken).digest('hex')}});
  const xml = readFileSync(new URL('./fixtures/website.adf.xml', import.meta.url), 'utf8');
  const submit = async (body: string, matches: number, replay = false) => {
    stats.sourceRows = stats.vehicleGets = stats.lookupRows = stats.lookupMetadata = queries.length = 0;
    const response = await intake({method: 'POST', path: '/intake/adf', intakeToken, body}, repositories, new Date(vehicle.createdAt));
    assert.equal(response.statusCode, 201);
    assert.equal(stats.sourceRows, 0);
    assert.equal(stats.lookupMetadata, replay ? 0 : VEHICLE_LOOKUP_METADATA_READS);
    assert.equal(stats.lookupRows, matches);
    assert.equal(stats.vehicleGets, matches === 1 ? 1 : 0);
    if (replay) assert.equal(queries.length, 0);
    return JSON.parse(response.body).data.lead;
  };
  const first = await submit(xml, 1);
  assert.equal(first.vehicleId, sold.id);
  assert.equal((await submit(xml, 0, true)).id, first.id);
  assert.equal((await submit(xml.replace('web-123', 'missing').replace(sold.vin, '2HGCM82633A004352'), 0)).vehicleId, null);
  const stock = xml.replace('<vin>' + sold.vin + '</vin>', '').replace('web-123', 'stock');
  assert.equal((await submit(stock, 1)).vehicleId, sold.id);
  await repo.create({...sold, id: 'second'}, {...event, aggregateId: 'second', id: 'second'});
  assert.equal((await submit(xml.replace('web-123', 'ambiguous'), 2)).vehicleId, null);
  assert.equal((await submit(stock.replace('>stock<', '>ambiguous-stock<'), 2)).vehicleId, null);
  const edited = {...sold, version: 2, stockNumber: 'edited', vin: '2HGCM82633A004352'};
  await repo.update(edited, 1, {...event, id: 'edit', type: 'vehicle.updated', aggregateVersion: 2});
  for (const field of ['vin', 'stockNumber'] as const) {
    assert.equal(await repo.uniqueVehicleId(field, sold[field]), 'second');
    assert.equal(await repo.uniqueVehicleId(field, edited[field]), sold.id);
  }
  await repo.delete(sold.id, 2, {...event, id: 'delete', type: 'vehicle.deleted', aggregateVersion: 3});
  for (const field of ['vin', 'stockNumber'] as const) assert.equal(await repo.uniqueVehicleId(field, edited[field]), null);
});

test('a sold import remains searchable across a subsequent import and a CRM edit', async () => {
  const {client, stats} = statusDynamo();
  const repo = new DynamoRepositories('table', client).forTenant('A');
  assert.equal(await repo.uniqueVehicleId('vin', vehicle.vin), null);
  const sold = {...vehicle, status: 'sold' as const};
  const second = {...sold, id: 'second', stockNumber: 'second'};
  for (const [expectedVersion, record] of [sold, second].entries()) {
    const id = 'import' + expectedVersion;
    await repo.commitMigration({report: {tenantId: 'A', actorId: 'owner', id, entity: 'inventory', columns: [], rows: [],
      expected: {count: 1}, actual: {count: 1}, createdAt: vehicle.createdAt}, expectedVersion, guards: [],
      event: {...event, id, aggregateId: id, type: 'migration.imported'},
      writes: [{record, event: {...event, id: 'create-' + id, aggregateId: record.id}}]});
    assert.equal(await repo.uniqueVehicleId('vin', sold.vin), expectedVersion ? null : sold.id);
  }
  const edited = {...second, version: 2, vin: '2HGCM82633A004352', stockNumber: 'changed'};
  await repo.crmWrite([{record: {kind: 'settings', id: 'workspace', tenantId: 'A', version: 1, createdAt: vehicle.createdAt,
    updatedAt: vehicle.updatedAt, taxRateBps: 0, taxTradeDifference: false, docFee: 0},
    expectedVersion: 0, event: {...event, id: 'settings', type: 'settings.created', aggregateId: 'workspace'}}],
    [{record: edited, expectedVersion: 1, event: {...event, id: 'edit', aggregateId: second.id, aggregateVersion: 2, type: 'vehicle.updated'}}]);
  assert.equal(await repo.uniqueVehicleId('vin', sold.vin), sold.id);
  assert.equal(await repo.uniqueVehicleId('stockNumber', second.stockNumber), null);
  for (const field of ['vin', 'stockNumber'] as const) assert.equal(await repo.uniqueVehicleId(field, edited[field]), second.id);
  assert.equal(stats.sourceRows, 0);
});

test('vehicle lookup resumes a page at a time and detects ambiguity beyond the cursor', async () => {
  const {client, store, table, stats} = statusDynamo(1);
  const fresh = () => new DynamoRepositories('table', client).forTenant('A');
  const PK = 'TENANT#A';
  const marker = 'VEHICLE-LOOKUP-INDEX#ready';
  for (const id of ['a', 'b', 'c']) store({PK, SK: 'VEHICLE#' + id, data: {...vehicle, id, stockNumber: id, status: 'sold'}});
  assert.equal(await fresh().uniqueVehicleId('vin', vehicle.vin), null);
  assert.match(table.get(PK + '/!BACKFILL#' + marker)?.cursor, /VEHICLE#a/);
  assert.equal(await fresh().uniqueVehicleId('stockNumber', 'c'), 'c');
  assert.match(table.get(PK + '/!BACKFILL#' + marker)?.cursor, /VEHICLE#b/);
  assert.ok(!table.has(PK + '/' + marker));
  stats.loseCursor = true;
  assert.equal(await fresh().uniqueVehicleId('stockNumber', 'a'), 'a');
  assert.ok(!table.has(PK + '/' + marker));
  stats.sourceRows = 0;
  assert.equal(await fresh().uniqueVehicleId('stockNumber', 'c'), 'c');
  assert.equal(table.get(PK + '/' + marker)?.data, true);
  assert.equal(await fresh().uniqueVehicleId('vin', vehicle.vin), null);
  assert.equal(stats.sourceRows, 0);
});

test('bounded status and search steps match a full operator drain across restarts and account for fallback separately', async () => {
  const PK = 'TENANT#A';
  const source = Array.from({length: 100}, (_, i) => {
    const id = String(i).padStart(3, '0');
    return {PK, SK: 'VEHICLE#' + id, data: {...vehicle, id, stockNumber: String(999 - i), notes: 'café ' + id}};
  });
  const cost = (items: typeof source) => ({items: items.length,
    bytes: items.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item)), 0)});
  const bulk = statusDynamo(100), sliced = statusDynamo(100);
  for (const item of source) {
    bulk.store(item);
    sliced.store(item);
  }
  const operator = new DynamoRepositories('table', bulk.client);
  await operator.backfillAvailable('A');
  assert.equal(bulk.transactions.length, 200);
  assert.equal(bulk.migration.items, 200);
  for (const marker of ['STATUS-INDEX#ready', 'PUBLIC-SEARCH-INDEX#ready']) {
    const search = marker.startsWith('PUBLIC');
    const read = (factory: DynamoRepositories) => search
      ? factory.forTenant('A').searchAvailable('test', 10)
      : factory.forTenant('A').listStatuses(['available']);
    const expected = await read(operator);
    assert.equal(expected.length, search ? 10 : 100);
    for (let start = 0; start < source.length; start += budget) {
      const end = Math.min(start + budget, source.length);
      const ready = end === source.length;
      const before = sliced.transactions.length;
      for (const counter of [sliced.migration, sliced.fallback]) counter.items = counter.bytes = 0;
      // Discard all runtime state between committed steps.
      assert.deepEqual(await read(new DynamoRepositories('table', sliced.client)), expected);
      assert.equal(sliced.transactions.length - before, end - start);
      assert.deepEqual(sliced.migration, cost(source.slice(start, end)));
      assert.deepEqual(sliced.fallback, cost(ready ? [] : source.slice(search ? end : 0)));
      assert.equal(sliced.table.has(PK + '/' + marker), ready);
      const cursor = sliced.table.get(PK + '/!BACKFILL#' + marker)?.cursor;
      assert.deepEqual(ready ? cursor : JSON.parse(cursor), ready ? 'done' : {phase: 0, key: {PK, SK: source[end - 1].SK}});
    }
    const before = sliced.transactions.length;
    assert.deepEqual(await read(new DynamoRepositories('table', sliced.client)), expected);
    assert.equal(sliced.transactions.length, before);
    assert.deepEqual(sliced.fallback, {items: 0, bytes: 0});
  }
  assert.deepEqual(sliced.table, bulk.table);
});

test('status reads resume a page at a time and match the completed index, including limited searches', async () => {
  const {client, table, store, queries, transactions} = statusDynamo(100);
  const fresh = () => new DynamoRepositories('table', client);
  const repo = () => fresh().forTenant('A');
  const PK = 'TENANT#A';
  const source = Array.from({length: 501}, (_, i) => ({...vehicle, id: String(i).padStart(3, '0'),
    stockNumber: String(999 - i), createdAt: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
    status: (['available', 'reserved', 'in recon', 'available', 'sold'] as const)[i % 5]}));
  for (const data of source) store({PK, SK: 'VEHICLE#' + data.id, data});
  const statuses = () => repo().listStatuses(['reserved', 'sold', 'in recon', 'available', 'reserved']);
  const listed = await statuses();
  assert.equal(transactions.length, source.slice(0, budget).filter(v => v.status !== 'sold').length);
  assert.equal(listed.length, 501);
  const featured = await repo().featuredAvailable();
  const token = source.filter(v => v.status === 'available').reverse().slice(0, 4);
  assert.ok(!table.has(PK + '/STATUS-INDEX#ready'));
  await fresh().backfillAvailable('A');
  assert.equal(table.get(PK + '/STATUS-INDEX#ready')?.data, true);
  const pages = queries.filter(q => q.input.ExpressionAttributeValues?.[':prefix'] === 'VEHICLE#' && q.input.Limit);
  const cursors = [undefined, ...[99,199,299,399,499].map(i => 'VEHICLE#' + source[i].id)];
  const statusStarts = [undefined, 'VEHICLE#' + source[budget - 1].id];
  for (let i = 2 * budget; i < source.length; i += 100) statusStarts.push('VEHICLE#' + source[i - 1].id);
  assert.deepEqual(pages.map(q => q.input.ExclusiveStartKey?.SK), [...statusStarts, ...cursors]);
  assert.deepEqual(pages.map(q => q.input.Limit), [budget, budget, ...pages.slice(2).map(() => 100)]);
  assert.deepEqual(await statuses(), listed);
  assert.deepEqual(await repo().featuredAvailable(), featured);
  assert.deepEqual(await repo().searchAvailable('test', 4), token);
  assert.deepEqual(await repo().searchAvailable(' ', 4), token);
});

test('search ranks across import groups while status lists preserve group order', async () => {
  const {client, store} = statusDynamo(1);
  const repo = new DynamoRepositories('table', client).forTenant('A');
  const imported = ['a', 'z'].map(id => ({...vehicle, id, stockNumber: id}));
  await repo.commitMigration({report: {tenantId: 'A', actorId: 'owner', id: 'batch', entity: 'inventory', columns: [], rows: [],
    expected: {count: 2}, actual: {count: 2}, createdAt: vehicle.createdAt}, expectedVersion: 0, guards: [],
    event: {...event, id: 'imported', aggregateId: 'batch', type: 'migration.imported'},
    writes: imported.map(record => ({record, event: {...event, id: 'create-' + record.id, aggregateId: record.id}}))});
  for (const id of ['b', 'c', 'd']) store({PK: 'TENANT#A', SK: 'VEHICLE#' + id, data: {...vehicle, id, stockNumber: id}});
  const search = () => repo.searchAvailable('test', 2);
  const featured = await repo.featuredAvailable();
  const listed = await repo.listStatuses(['available']);
  assert.deepEqual(featured.map(v => v.id), ['a', 'b', 'c']);
  assert.deepEqual(listed.map(v => v.id), ['a', 'z', 'b', 'c', 'd']);
  assert.deepEqual((await search()).map(v => v.id), ['a', 'b']);
  await new DynamoRepositories('table', client).backfillAvailable('A');
  assert.deepEqual((await search()).map(v => v.id), ['a', 'b']);
  assert.deepEqual(await repo.featuredAvailable(), featured);
  assert.deepEqual(await repo.listStatuses(['available']), listed);
});

const searchBytes = (item: unknown) => Buffer.byteLength(JSON.stringify(item));
const searchRows = ({table}: ReturnType<typeof statusDynamo>) =>
  [...table.values()].filter(item => item.SK.startsWith('PUBLIC-SEARCH#'));
function collidingLot() {
  const lot: Vehicle[] = [];
  for (let n = 0; lot.length < 96; n++) {
    const id = 'car' + String(n).padStart(6, '0');
    if (createHash('sha256').update(id).digest()[0] % PUBLIC_SEARCH_BUCKETS) continue;
    const i = lot.length;
    lot.push({...vehicle, id, stockNumber: String(999 - Math.floor(i / 2)),
      make: '車'.repeat(120), model: '車'.repeat(120), trim: (i % 7 ? 'Other' : 'Match') + '車'.repeat(115)});
  }
  return lot;
}

test('split search counts full items, bytes and capacity, and edits only the selected leaf', async () => {
  const lot = collidingLot();
  const PK = 'TENANT#A', SK = 'PUBLIC-SEARCH#0';
  const legacy = statusDynamo(1), split = statusDynamo(1);
  const old = new DynamoRepositories('table', legacy.client).forTenant('A');
  const factory = new DynamoRepositories('table', split.client);
  const repo = factory.forTenant('A');
  for (const db of [legacy, split]) db.store({PK, SK: 'PUBLIC-SEARCH-INDEX#ready', data: true});
  for (const data of lot) {
    legacy.store({PK, SK: 'VEHICLE#' + data.id, data});
    await repo.create(data, {...event, id: data.id, aggregateId: data.id});
  }
  const refs = lot.map(({id, stockNumber, vin, year, make, model, trim}) =>
    ({id, stockNumber, vin, year, make, model, trim})).sort(compareStock);
  legacy.store({PK, SK, data: {version: 96, refs}});
  assert.ok(searchBytes(legacy.table.get(PK + '/' + SK)) > PUBLIC_SEARCH_ITEM_BYTES);
  const rows = searchRows(split);
  assert.ok(rows.length > 1);
  assert.deepEqual(rows.flatMap(row => row.data.refs).sort(compareStock), refs);
  const writes = split.transactions.flatMap(tx => tx.input.TransactItems!.flatMap(({Put}) =>
    Put?.Item?.SK.startsWith('PUBLIC-SEARCH#') ? [Put.Item] : []));
  assert.ok(writes.length > lot.length);
  assert.ok(writes.every(row => searchBytes(row) <= PUBLIC_SEARCH_ITEM_BYTES));
  assert.deepEqual(factory.searchCosts.write, {items: writes.length,
    bytes: writes.reduce((n, row) => n + searchBytes(row), 0), transactionCapacity: lot.length * 4});
  assert.deepEqual(await repo.searchAvailable('', 100), await old.searchAvailable('', 100));
  const bytes = rows.reduce((n, row) => n + searchBytes(row), 0);
  assert.ok(bytes > PUBLIC_SEARCH_ITEM_BYTES && bytes <= rows.length * PUBLIC_SEARCH_ITEM_BYTES);
  assert.equal(split.stats.projectionBytes, bytes);
  assert.equal(split.stats.projectionRows, rows.length);
  assert.deepEqual(factory.searchCosts.query, {items: rows.length, bytes, capacity: rows.length * 2});
  assert.equal(split.stats.vehicleGets, lot.length);
  assert.deepEqual(await repo.searchAvailable('match', 5), await old.searchAvailable('match', 5));

  const edited = {...lot[0], version: 2, stockNumber: '000'};
  const update = {...event, id: 'edit', aggregateId: edited.id, type: 'vehicle.updated' as const, aggregateVersion: 2};
  const before = {...factory.searchCosts.write};
  await repo.update(edited, 1, update);
  const changes = split.transactions.at(-1)!.input.TransactItems!.filter(i => i.Put?.Item?.SK.startsWith('PUBLIC-SEARCH#'));
  assert.equal(changes.length, 1);
  const put = changes[0].Put!;
  assert.ok(put.Item!.SK.startsWith(SK + '/'));
  assert.equal(put.ExpressionAttributeValues?.[':v'], put.Item!.data.version - 1);
  assert.equal(factory.searchCosts.write.bytes - before.bytes, searchBytes(put.Item));
  assert.ok(searchBytes(put.Item) <= PUBLIC_SEARCH_ITEM_BYTES);
  // First touch converts an existing oversized row atomically, too.
  await old.update(edited, 1, update);
  assert.ok(searchRows(legacy).every(row => searchBytes(row) <= PUBLIC_SEARCH_ITEM_BYTES));
  assert.deepEqual(await repo.searchAvailable('', 100), [edited, ...lot.slice(1).sort(compareStock)]);
  assert.deepEqual(await repo.searchAvailable('', 100), await old.searchAvailable('', 100));
  await repo.delete(edited.id, 2, {...event, id: 'delete', aggregateId: edited.id, type: 'vehicle.deleted', aggregateVersion: 3});
  assert.deepEqual(await repo.searchAvailable('', 100), lot.slice(1).sort(compareStock));
});

test('an import merges with split and unsplit search rows before and after epoch transfer', async () => {
  const db = statusDynamo(2);
  const repo = new DynamoRepositories('table', db.client).forTenant('A');
  const lot = collidingLot();
  const imported = lot.splice(-16);
  lot.push(vehicle);
  db.store({PK: 'TENANT#A', SK: 'PUBLIC-SEARCH-INDEX#ready', data: true});
  for (const data of lot) await repo.create(data, {...event, id: data.id, aggregateId: data.id});
  await repo.commitMigration({report: {tenantId: 'A', actorId: 'owner', id: 'batch', entity: 'inventory', columns: [], rows: [],
    expected: {count: imported.length}, actual: {count: imported.length}, createdAt: vehicle.createdAt},
    expectedVersion: 0, guards: [], event: {...event, id: 'imported', aggregateId: 'batch', type: 'migration.imported'},
    writes: imported.map(record => ({record, event: {...event, id: 'create-' + record.id, aggregateId: record.id}}))});
  assert.deepEqual(await repo.searchAvailable('', 100), [...lot, ...imported].sort(compareStock));
  const featured = await repo.featuredAvailable();
  imported[0] = {...imported[0], version: 2, stockNumber: '000'};
  await repo.update(imported[0], 1, {...event, id: 'edit', aggregateId: imported[0].id, aggregateVersion: 2, type: 'vehicle.updated'});
  assert.equal(db.table.get('TENANT#A/MIGRATION#EPOCH')?.data.search, undefined);
  assert.deepEqual(await repo.searchAvailable('', 100), [...lot, ...imported].sort(compareStock));
  assert.deepEqual(await repo.featuredAvailable(), featured);
  assert.ok(searchRows(db).every(row => searchBytes(row) <= PUBLIC_SEARCH_ITEM_BYTES));
});

test('a child condition race retries the same cursor and split search survives cold backfill restarts', async () => {
  const lot = collidingLot();
  const bulk = statusDynamo(100), sliced = statusDynamo(100);
  const PK = 'TENANT#A', marker = PK + '/PUBLIC-SEARCH-INDEX#ready';
  for (const db of [bulk, sliced]) {
    for (const data of lot) db.store({PK, SK: 'VEHICLE#' + data.id, data});
  }
  const operator = new DynamoRepositories('table', bulk.client);
  await operator.backfillAvailable('A');
  const expected = await operator.forTenant('A').searchAvailable('', 100);
  assert.deepEqual(expected, [...lot].sort(compareStock));
  sliced.stats.loseSplit = true;
  for (let step = 0; step <= Math.ceil(lot.length / budget); step++) {
    const fresh = new DynamoRepositories('table', sliced.client);
    assert.deepEqual(await fresh.forTenant('A').searchAvailable('', 100), expected);
  }
  assert.equal(sliced.stats.loseSplit, false);
  assert.ok(sliced.table.has(marker));
  const starts = sliced.queries.filter(q => q.input.Limit === budget).map(q => q.input.ExclusiveStartKey?.SK);
  assert.equal(starts.length, Math.ceil(lot.length / budget) + 1);
  assert.ok(starts.some((sk, i) => i && sk === starts[i - 1]));
  for (const db of [bulk, sliced]) {
    const rows = searchRows(db);
    assert.ok(rows.length > 1 && rows.every(row => searchBytes(row) <= PUBLIC_SEARCH_ITEM_BYTES));
    assert.deepEqual(rows.flatMap(row => row.data.refs.map((ref: Vehicle) => ref.id)).sort(), lot.map(v => v.id));
  }
});

test('public search resumes across cold starts and hydrates only stock-ranked matches in its tenant', async () => {
  const {MemoryRepositories} = await import('../src/memory.js');
  const memory = new MemoryRepositories().forTenant('A');
  const {client, store, table, stats, queries} = statusDynamo(17);
  const repo = (tenant = 'A') => new DynamoRepositories('table', client).forTenant(tenant);
  const PK = 'TENANT#A';
  const lot = Array.from({length: 300}, (_, i) => ({...vehicle, id: String(i).padStart(3, '0'),
    stockNumber: String(999 - Math.floor(i / 2)), model: i % 7 === 0 ? 'Accord' : 'Other',
    createdAt: new Date(Date.UTC(2026, 0, 200 - i)).toISOString(),
    status: (['available', 'reserved', 'available', 'sold', 'available'] as const)[i % 5]}));
  for (const data of lot) {
    store({PK, SK: 'VEHICLE#' + data.id, data});
    await memory.create(data, {...event, id: 'create-' + data.id, aggregateId: data.id});
  }
  const parity = async (q: string) => assert.deepEqual(await repo().searchAvailable(q, 10), await memory.searchAvailable(q, 10));
  await parity('ccor');
  assert.ok(!table.has(PK + '/PUBLIC-SEARCH-INDEX#ready'));
  assert.equal(stats.sourceRows, lot.length); // backfill page plus just the remaining tail
  assert.ok(table.has(PK + '/!BACKFILL#PUBLIC-SEARCH-INDEX#ready'));
  const edit = async (v: Vehicle) => {
    for (const target of [memory, repo()]) await target.update(v, v.version - 1, {...event,
      id: 'edit-' + v.id + '-' + v.version, type: 'vehicle.updated', aggregateId: v.id, aggregateVersion: v.version});
  };
  await edit({...lot[0], version: 2, stockNumber: '001'});
  for (let i = budget; i < lot.length; i += budget) await parity('  ');
  assert.equal(table.get(PK + '/PUBLIC-SEARCH-INDEX#ready')?.data, true);
  const steps = queries.filter(q => q.input.Limit && q.input.ExpressionAttributeValues?.[':prefix'] === 'VEHICLE#');
  assert.deepEqual(steps.map(q => q.input.ExclusiveStartKey?.SK),
    [undefined, ...Array.from({length: Math.ceil(lot.length / budget) - 1}, (_, i) => 'VEHICLE#' + lot[(i + 1) * budget - 1].id)]);
  for (const tenantId of ['A', 'B']) {
    const data = {...vehicle, tenantId, stockNumber: tenantId === 'A' ? 'zzz' : '000', model: 'Accord'};
    await repo(tenantId).create(data, {...event, tenantId});
    if (tenantId === 'A') await memory.create(data, event);
  }
  for (const q of [' ', 'CCoR 4352', 'no-match', 'zzz']) {
    stats.gets = stats.sourceRows = stats.vehicleGets = stats.projectionRows = 0;
    await parity(q);
    assert.ok(stats.sourceRows + stats.gets + stats.projectionRows <= PUBLIC_SEARCH_READ_BUDGET);
    assert.equal(stats.vehicleGets, (await memory.searchAvailable(q, 10)).length);
    assert.ok(stats.projectionRows > 0 && stats.projectionRows <= 64);
  }
  stats.gets = stats.sourceRows = stats.projectionRows = 0;
  assert.deepEqual(await repo().searchAvailable('', 1000), await memory.searchAvailable('', 1000));
  assert.ok(stats.sourceRows + stats.gets + stats.projectionRows <= PUBLIC_SEARCH_READ_BUDGET);
  assert.equal((await repo('B').searchAvailable('000', 10))[0].tenantId, 'B');
  const first = {...vehicle, model: 'Accord', version: 2, stockNumber: '000'};
  await edit(first);
  await parity('accord');
  await edit({...first, status: 'reserved', version: 3});
  await parity('');
  await edit({...first, version: 4});
  for (const target of [memory, repo()]) await target.delete('v', 4,
    {...event, id: 'delete', type: 'vehicle.deleted', aggregateVersion: 5});
  await parity('');
});

test('losing the final cursor race leaves readiness to the winner and preserves a mid-migration edit', async () => {
  const {client, table, store, queries, stats} = statusDynamo(1);
  const repo = () => new DynamoRepositories('table', client).forTenant('A');
  for (const id of ['v', 'z']) store({PK: 'TENANT#A', SK: 'VEHICLE#' + id, data: {...vehicle, id}});
  assert.equal((await repo().featuredAvailable()).length, 2);
  await repo().update({...vehicle, version: 2, status: 'reserved'}, 1, {...event, type: 'vehicle.updated', aggregateVersion: 2});
  stats.loseCursor = true;
  assert.deepEqual((await repo().featuredAvailable()).map(v => v.id), ['z']);
  assert.ok(!table.has('TENANT#A/STATUS-INDEX#ready'));
  queries.length = 0;
  assert.deepEqual((await repo().listStatuses(['available', 'reserved'])).map(v => v.id), ['z', 'v']);
  assert.ok(table.has('TENANT#A/STATUS-INDEX#ready'));
  assert.ok(queries.every(q => q.input.ExpressionAttributeValues?.[':prefix'] !== 'VEHICLE#'));
  assert.deepEqual([...table.values()].filter(row => row.SK.startsWith('AVAILABLE#')).flatMap(row => row.data.map((v: Vehicle) => v.id)), ['z']);
});

test('live status indexes bound hosted reads as sold history grows and stays in sync with vehicle writes', async () => {
  const {MemoryRepositories} = await import('../src/memory.js');
  const {createHandler} = await import('../src/handler.js');
  const {searchPublicInventory} = await import('../src/site-chat.js');
  const {client, stats, table, store, queries, transactions} = statusDynamo();
  const dynamo = new DynamoRepositories('table', client);
  const memory = new MemoryRepositories();
  const repo = dynamo.forTenant('A');
  const legacy = {...vehicle, id: 'legacy'};
  store({PK: 'TENANT#A', SK: 'VEHICLE#legacy', data: legacy});
  assert.deepEqual(await repo.featuredAvailable(), [legacy]);
  await dynamo.backfillAvailable('A');
  assert.deepEqual(queries.map(q => q.input.ExpressionAttributeValues?.[':prefix']), ['VEHICLE#', 'AVAILABLE#', 'VEHICLE#']);
  assert.deepEqual(await repo.featuredAvailable(), [legacy]);
  assert.equal(await repo.uniqueVehicleId('vin', legacy.vin), legacy.id);
  await repo.delete('legacy', 1, {...event, aggregateId: 'legacy', aggregateVersion: 2, type: 'vehicle.deleted'});
  const tenant = {id: 'A', name: 'Dealer A', createdAt: vehicle.createdAt};
  store({PK: 'TENANT#A', SK: 'PROFILE', data: tenant});
  await memory.forTenant('A').provision(tenant, {id: 'owner', name: 'Owner'}, {tenantId: 'A', userId: 'owner', role: 'admin', active: true},
    {...event, aggregateId: 'A', type: 'tenant.created'});
  const make = (id: string, day: number) => ({...vehicle, id, stockNumber: id, createdAt: new Date(Date.UTC(2026, 9, day)).toISOString()});
  for (const v of [make('z', 20), make('b', 21), make('a', 21), make('a0', 21), make('c', 19)]) {
    for (const factory of [memory, dynamo]) await factory.forTenant('A').create(v, {...event, id: 'create-' + v.id, aggregateId: v.id});
  }
  await dynamo.forTenant('B').create({...make('foreign', 22), tenantId: 'B'}, {...event, aggregateId: 'foreign', tenantId: 'B'});
  const args = [{decode: async () => { throw new Error('offline'); }}, () => new Date(vehicle.createdAt)] as const;
  const hosted = createHandler(dynamo, ...args);
  const local = createHandler(memory, ...args);
  const fresh = dynamo.forTenant('fresh');
  await fresh.provision({...tenant, id: 'fresh'}, {id: 'owner', name: 'Owner'}, {tenantId: 'fresh', userId: 'owner', role: 'admin', active: true},
    {...event, tenantId: 'fresh', aggregateId: 'fresh', type: 'tenant.created'});
  queries.length = 0;
  assert.deepEqual(await fresh.list({status: 'available'}), []);
  assert.deepEqual(queries.map(q => q.input.ExpressionAttributeValues?.[':prefix']), ['AVAILABLE#']);

  // Simulate an existing #247 tenant. Its old marker does not cover the new statuses.
  table.delete('TENANT#A/STATUS-INDEX#ready');
  table.delete('TENANT#A/!BACKFILL#STATUS-INDEX#ready');
  store({PK: 'TENANT#A', SK: 'AVAILABLE-INDEX#ready', data: true});
  for (const status of ['reserved', 'in recon'] as const) {
    const v = {...make(status === 'reserved' ? 'hold' : 'shop', 22), status};
    store({PK: 'TENANT#A', SK: 'VEHICLE#' + v.id, data: v});
    await memory.forTenant('A').create(v, {...event, id: 'create-' + v.id, aggregateId: v.id});
    await dynamo.forTenant('B').create({...v, tenantId: 'B'}, {...event, tenantId: 'B', id: 'create-' + v.id, aggregateId: v.id});
  }
  queries.length = 0;
  await Promise.all(['json', 'html'].map(async format => {
    const request = {method: 'GET', path: `/public/A/inventory.${format}`};
    const actual = await hosted(request);
    assert.equal(actual.statusCode, 200);
    assert.equal(actual.body, (await local(request)).body);
  }));
  assert.ok(!table.has('TENANT#A/STATUS-INDEX#ready'));
  await dynamo.backfillAvailable('A');
  assert.deepEqual(queries.filter(q => q.input.ExpressionAttributeValues?.[':prefix'] === 'VEHICLE#' && q.input.Limit)
    .map(q => q.input.Limit), [budget, 100, 100, 100]);
  assert.ok(table.has('TENANT#A/STATUS-INDEX#ready'));
  for (const soldCount of [0, 200]) {
    for (let i = 0; i < soldCount; i++) await repo.create({...make('sold' + i, 22), status: 'sold'},
      {...event, id: 'sale' + i, aggregateId: 'sold' + i});
    queries.length = 0;
    assert.deepEqual((await repo.listStatuses(['reserved', 'in recon', 'reserved'])).map(v => v.id), ['hold', 'shop']);
    assert.deepEqual(queries.map(q => q.input.ExpressionAttributeValues?.[':prefix']), ['STATUS#reserved#', 'STATUS#in recon#']);
    assert.ok(queries.every(q => q.input.ExpressionAttributeValues?.[':pk'] === 'TENANT#A'));
    for (const [path, pages] of [['/public/A/site/', 2], ['/public/A/site/inventory', 3], ['/public/A/inventory.json', 3]] as const) {
      queries.length = 0;
      const request = {method: 'GET', path};
      const actual = await hosted(request);
      assert.equal(actual.statusCode, 200);
      assert.equal(actual.body, (await local(request)).body);
      assert.equal(queries.length, pages);
      assert.ok(queries.every(q => q.input.ExpressionAttributeValues?.[':prefix'] === 'AVAILABLE#' &&
        q.input.ExpressionAttributeValues[':pk'] === 'TENANT#A'));
      if (pages === 2) assert.deepEqual(queries.map(q => q.input.Limit), [3, 1]);
    }
    queries.length = 0;
    assert.deepEqual(await searchPublicInventory(repo, ''), await searchPublicInventory(memory.forTenant('A'), ''));
    assert.ok(queries.every(q => q.input.ExpressionAttributeValues?.[':prefix'] === 'PUBLIC-SEARCH#'));
  }

  const imported = Array.from({length: 47}, (_, i) => make('imp' + String(i).padStart(2, '0'), 23));
  await repo.commitMigration({report: {tenantId: 'A', actorId: 'owner', id: 'import', entity: 'inventory', columns: [], rows: [],
    expected: {count: 47}, actual: {count: 47}, createdAt: vehicle.createdAt}, expectedVersion: 0, guards: [],
    event: {...event, id: 'imported', aggregateId: 'import', type: 'migration.imported'},
    writes: imported.map(record => ({record, event: {...event, id: 'create-' + record.id, aggregateId: record.id}}))});
  stats.vehicleGets = 0;
  queries.length = 0;
  assert.deepEqual((await searchPublicInventory(repo, 'tEST  imp')).map(v => v.id), imported.slice(0, 10).map(v => v.id));
  assert.equal(stats.vehicleGets, 10);
  assert.ok(queries.every(q => q.input.ExpressionAttributeValues?.[':prefix'] === 'PUBLIC-SEARCH#'));
  assert.deepEqual((await searchPublicInventory(repo, '  ')).map(v => v.id), ['a', 'a0', 'b', 'c', ...imported.slice(0, 6).map(v => v.id)]);
  assert.deepEqual(await repo.featuredAvailable(), imported.slice(0, 3));
  const edit = (v: Vehicle, version: number) => ({...event, type: 'vehicle.updated' as const,
    aggregateId: v.id, aggregateVersion: version, id: 'edit-' + v.id + '-' + version});
  assert.equal(await repo.uniqueVehicleId('stockNumber', 'imp01'), 'imp01');
  const changed = {...imported[1], version: 2, stockNumber: 'edited'};
  await repo.update(changed, 1, edit(changed, 2));
  await repo.crmWrite([{record: {kind: 'settings', id: 'workspace', tenantId: 'A', version: 1, createdAt: vehicle.createdAt,
    updatedAt: vehicle.updatedAt, taxRateBps: 0, taxTradeDifference: false, docFee: 0},
    expectedVersion: 0, event: {...event, id: 'settings', type: 'settings.created', aggregateId: 'workspace'}}],
    [{record: {...imported[0], status: 'sold', version: 2}, expectedVersion: 1, event: edit(imported[0], 2)}]);
  assert.equal(await repo.uniqueVehicleId('stockNumber', 'imp01'), null);
  assert.equal(await repo.uniqueVehicleId('stockNumber', 'edited'), changed.id);
  assert.equal(await repo.uniqueVehicleId('stockNumber', 'imp00'), imported[0].id);
  assert.deepEqual(await repo.featuredAvailable(), [changed, imported[2], imported[3]]);
  assert.deepEqual(await repo.searchAvailable('edited', 10), [changed]);
  assert.deepEqual(await repo.searchAvailable('imp00', 10), []);
  await repo.update({...imported[0], version: 3}, 2, edit(imported[0], 3));
  await repo.delete(imported[2].id, 1, {...event, id: 'delete', type: 'vehicle.deleted', aggregateId: imported[2].id, aggregateVersion: 2});
  assert.deepEqual((await repo.featuredAvailable()).map(v => v.id), ['imp00', 'imp01', 'imp03']);
  assert.equal((await repo.listPage({status: 'available', limit: 1, offset: 3})).total, 51);
  assert.ok(transactions.at(-1)?.input.TransactItems?.some(i => i.Put?.Item?.SK === 'EVENT#delete'));

  const mixed = imported.map((v, i) => ({...v, id: 'mixed' + v.id, status: (['reserved', 'in recon', 'available'] as const)[i % 3]}));
  const report = {tenantId: 'A', actorId: 'owner', id: 'mixed', entity: 'inventory' as const, columns: [], rows: [],
    expected: {count: 47}, actual: {count: 47}, createdAt: vehicle.createdAt};
  queries.length = 0;
  for (const [target, expectedVersion] of [[repo, 1], [memory.forTenant('A'), 0]] as const) {
    await target.commitMigration({report, expectedVersion, guards: [],
      event: {...event, id: 'mixed-import', aggregateId: report.id, type: 'migration.imported'},
      writes: mixed.map(record => ({record, event: {...event, id: 'create-' + record.id, aggregateId: record.id}}))});
    assert.deepEqual(await target.migrationReport(report.id), report);
    const ids = async (status: Vehicle['status']) => (await target.list({status})).map(v => v.id).sort();
    const reserved = await ids('reserved');
    assert.equal(reserved.length, 17);
    const first = mixed[0];
    for (const [i, status] of (['in recon', 'sold', 'reserved'] as const).entries()) {
      await target.update({...first, version: i + 2, status}, i + 1, edit(first, i + 2));
      assert.equal((await ids('in recon')).includes(first.id), status === 'in recon');
      assert.deepEqual(await ids('reserved'), status === 'reserved' ? reserved : reserved.filter(id => id !== first.id));
    }
    await target.delete(mixed[1].id, 1, {...event, id: 'delete-mixed', type: 'vehicle.deleted', aggregateId: mixed[1].id, aggregateVersion: 2});
    assert.equal((await ids('in recon')).length, 16);
    const rows = await target.listStatuses(['reserved', 'in recon']);
    assert.equal(rows.length, 33);
    assert.ok(rows.every(v => v.tenantId === 'A'));
  }
  assert.ok(queries.every(q => q.input.ExpressionAttributeValues?.[':prefix'].startsWith('STATUS#')));
});

const publicIp = '203.0.113.20';
for (const [kind, consume, prefix] of [
  ['public read', 'consumePublicReadAttempt', `PUBLICREADRATE#${createHash('sha256').update(publicIp).digest('hex')}`],
  ['chat', 'consumeSiteChatAttempt', 'SITECHATRATE'],
  ['lead', 'consumeSiteLeadAttempt', 'SITELEADRATE'],
  ['ADF intake', 'consumeAdfIntakeAttempt', 'ADFRATE'],
] as const) test(`Dynamo site ${kind} rate counter retries contention and isolates tenants and windows`, async () => {
  const stored = new Map<string, {bucket: number; count: number}>();
  let collide = true;
  const client = {send: async (command: GetCommand | TransactWriteCommand) => {
    if (command instanceof GetCommand) {
      assert.equal(command.input.ConsistentRead, true);
      const data = stored.get(`${command.input.Key?.PK}/${command.input.Key?.SK}`);
      return data ? {Item: {data}} : {};
    }
    assert.equal(command.input.TransactItems?.length, 1);
    const put = command.input.TransactItems![0].Put!;
    const {PK, SK, expiresAt, data} = put.Item!;
    assert.equal(SK, `${prefix}#${data.bucket}`);
    assert.equal(expiresAt, (data.bucket + 1) * 60 + 3600);
    const key = `${PK}/${SK}`;
    const old = stored.get(key);
    assert.equal(put.ConditionExpression, old ? '#d.#b = :b AND #d.#c = :c' : 'attribute_not_exists(PK)');
    assert.deepEqual(put.ExpressionAttributeValues, old ? {':b': old.bucket, ':c': old.count} : undefined);
    if (collide) {
      collide = false;
      stored.set(key, {bucket: data.bucket, count: 1});
      throw Object.assign(Error(), {name: 'TransactionCanceledException', CancellationReasons: [{Code: 'ConditionalCheckFailed'}]});
    }
    stored.set(key, data);
    return {};
  }} as unknown as DynamoDBDocumentClient;
  const repositories = new DynamoRepositories('table', client);
  const attempt = (tenant: string, bucket: number) => {
    const repo = repositories.forTenant(tenant);
    return consume === 'consumePublicReadAttempt' ? repo[consume](publicIp, bucket, 2) : repo[consume](bucket, 2);
  };
  assert.equal(await attempt('A', 1), true);
  assert.equal(await attempt('A', 1), false);
  assert.equal(await attempt('A', 2), true);
  assert.equal(await attempt('B', 1), true);
  assert.deepEqual([...stored], [
    [`TENANT#A/${prefix}#1`, {bucket: 1, count: 2}],
    [`TENANT#A/${prefix}#2`, {bucket: 2, count: 1}],
    [`TENANT#B/${prefix}#1`, {bucket: 1, count: 1}],
  ]);
});
