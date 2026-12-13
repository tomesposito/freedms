import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBDocumentClient, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import type { ImportPreview, ImportResult, InventoryImport, OutboxEvent } from '@freedms/shared';
import { MemoryRepositories } from '../src/memory.js';
import { DynamoRepositories } from '../src/dynamo.js';
import { createHandler } from '../src/handler.js';
import { LocalTokens } from '../src/auth.js';
import { bodyLimit } from '../src/quick-entry.js';
import { IMPORT_BODY_LIMIT, MAX_VIN_DECODES_PER_IMPORT, VIN_ENRICHMENT_BUDGET_MS } from '../src/import.js';
const now = new Date('2026-10-22T12:00:00Z');
const headers = ['year', 'make', 'model', 'vin', 'stock #', 'cost', 'price', 'mileage', 'notes', 'trim', 'status', 'date stocked', 'location'];
const base = ['2003', 'Honda', 'Accord', '1HGCM82633A004352', 'S1', '$12,999.00', '15000', '88,000', 'Dealer note', '', '', '', ''];
const row = (changes: Record<number, string> = {}) => base.map((v, i) => changes[i] ?? v);
const csv = (rows = [base], h = headers) => '\uFEFF' + [h, ...rows].map(r => r.map(s => `"${s.replace(/"/g, '""')}"`).join(',')).join('\r\n') + '\r\n';
async function setup(failDecode = false) {
  const repositories = new MemoryRepositories();
  const tokens = new LocalTokens('test-secret-must-be-at-least-32-characters', () => now.getTime());
  for (const tenantId of ['A', 'B']) await repositories.forTenant(tenantId).provision({id: tenantId, name: tenantId, createdAt: now.toISOString()}, {id: 'user', name: 'Test'}, {tenantId, userId: 'user', role: 'staff', active: true}, {id: 'provision', tenantId, actorId: 'user', aggregateId: tenantId, aggregateVersion: 1, type: 'tenant.created', occurredAt: now.toISOString(), deliveryStatus: 'pending'});
  let calls = 0;
  const handler = createHandler(repositories, {decode: async vin => { calls++; if (failDecode) throw new Error('offline failure'); return {vin, year: 2004, make: 'Decoded', model: 'Model', trim: 'Trim', warnings: []}; }}, () => now);
  const call = async (body: unknown = {csv: csv()}, path = '/vehicles/import/preview', tenant = 'A', method = 'POST') => {
    const response = await handler({method, path, claims: tokens.verify(tokens.issue('user', tenant)), body: body === undefined ? undefined : JSON.stringify(body)});
    return {status: response.statusCode, ...JSON.parse(response.body)};
  };
  return {repositories, handler, call, calls: () => calls};
}
test('CSV import indexes live statuses and keeps chat stock order through edits and deletes', async () => {
  const {call, repositories} = await setup();
  const rows = ['reserved', 'in recon', 'available', 'available', 'sold'].map((status, i) =>
    row({3: `1HGCM82633A00435${i}`, 4: `S${i}`, 10: status}));
  const result = await call({csv: csv(rows)}, '/vehicles/import');
  assert.equal(result.data.importedCount, 5);
  const repo = repositories.forTenant('A');
  assert.deepEqual((await repo.listStatuses(['reserved', 'in recon'])).map(v => v.stockNumber), ['S0', 'S1']);
  assert.equal((await repo.listStatuses(['sold'])).length, 1);
  assert.deepEqual(await repositories.forTenant('B').listStatuses(['reserved', 'in recon']), []);
  const [first, second] = await repo.searchAvailable('HONDA', 2);
  assert.equal(first.stockNumber, 'S2');
  const event = {tenantId: 'A', actorId: 'user', aggregateId: second.id, occurredAt: now.toISOString(), deliveryStatus: 'pending' as const};
  await repo.update({...second, stockNumber: 'A1', version: 2}, 1, {...event, id: 'edit', aggregateVersion: 2, type: 'vehicle.updated'});
  assert.equal((await repo.searchAvailable('', 1))[0].id, second.id);
  await repo.delete(second.id, 2, {...event, id: 'delete', aggregateVersion: 3, type: 'vehicle.deleted'});
  assert.deepEqual(await repo.searchAvailable('accord', 10), [first]);
});

test('import preview classifies all errors and duplicates without writing; confirm records exactly the valid rows', async () => {
  const {call, repositories} = await setup();
  const initial = await call({csv: csv()}, '/vehicles/import');
  const imported = await repositories.forTenant('A').get(initial.data.importedVehicleIds[0]);
  assert.equal(imported!.notes, 'Dealer note'); assert.equal(imported!.mileage, 88000);
  const repo = repositories.forTenant('A'); const before = await repo.events();
  const mixed = csv([
    row({3: '1HGCM82633A004353', 4: 'S2', 8: 'Quoted "note", with\nnewline'}),
    row({0: 'bad', 3: 'bad', 5: '-1'}),
    row({4: 'unique'}),
    row({3: '1HGCM82633A004354', 4: ' s1 '}),
    row({3: '1HGCM82633A004353', 4: 'S3'}),
    row({3: '1HGCM82633A004355', 4: 's2'}),
  ]);
  const preview = await call({csv: mixed}); assert.equal(preview.status, 200);
  const p: ImportPreview = preview.data;
  assert.deepEqual([p.totalRows, p.validCount, p.errorCount, p.duplicateCount], [6, 1, 1, 4]);
  assert.deepEqual(p.rows.map(r => r.status), ['valid', 'error', 'duplicate', 'duplicate', 'duplicate', 'duplicate']);
  assert.deepEqual(p.rows[1].errors.map(e => e.field).sort(), ['cost', 'vin', 'year']);
  assert.equal(p.rows[2].duplicate?.field, 'vin'); assert.equal(p.rows[3].duplicate?.field, 'stockNumber');
  assert.match(p.rows[2].duplicate!.reason, /already exists in this workspace/);
  for (const r of p.rows.slice(4)) assert.match(r.duplicate!.reason, /row 1 of this file/);
  assert.deepEqual(await repo.events(), before); assert.equal((await repo.imports()).length, 1); assert.equal((await repo.list({})).length, 1);
  const confirmed = await call({csv: mixed}, '/vehicles/import'); assert.equal(confirmed.status, 201);
  const result: ImportResult = confirmed.data;
  assert.deepEqual([result.importedCount, result.errorCount, result.duplicateCount], [1, 1, 4]);
  assert.deepEqual(result.skipped.map(r => r.rowNumber), [2, 3, 4, 5, 6]);
  assert.ok(result.skipped.every(r => r.errors?.length || r.duplicate?.reason));
  const v = (await repo.get(result.importedVehicleIds[0]))!;
  assert.equal(v.cost, 1299900); assert.equal(v.listPrice, 1500000); assert.equal(v.status, 'available'); assert.equal(v.dateStocked, '2026-10-22');
  assert.equal(v.notes, 'Quoted "note", with\nnewline'); assert.equal(v.mileage, 88000); assert.deepEqual(v.reconCosts, []); assert.equal(v.version, 1);
  assert.deepEqual((await repo.events()).slice(before.length).map(e => e.type), ['vehicle.created', 'vehicle.imported']);
  assert.deepEqual((await repo.imports()).find(r => r.id === result.importId), {id: result.importId, tenantId: 'A', actorId: 'user', createdAt: now.toISOString(), totalRows: 6, importedCount: 1, duplicateCount: 4, errorCount: 1});
  for (const event of await repo.events()) assert.deepEqual(Object.keys(event).sort(), ['id', 'tenantId', 'actorId', 'aggregateId', 'aggregateVersion', 'type', 'occurredAt', 'deliveryStatus'].sort());
});
test('file errors reject preview and confirm before any writes', async () => {
  const {call, repositories} = await setup();
  const bad = ['', 'year,make', headers.join(','), csv().slice(0, -3), csv([[...base, '1']], [...headers, 'asking price']), csv(Array.from({length: 1001}, () => base)), csv() + 'extra,fields', csv().replace('"Honda"', '"Honda"junk')];
  for (const path of ['/vehicles/import', '/vehicles/import/preview']) {
    for (const source of bad) { const r = await call({csv: source}, path); assert.equal(r.status, 400, source.slice(0, 70)); assert.equal(r.error.code, 'VALIDATION'); }
    for (const body of [{}, {csv: csv(), enrich: 'yes'}, {csv: csv(), tenantId: 'B'}, {csv: 'x'.repeat(IMPORT_BODY_LIMIT)}]) assert.equal((await call(body, path)).status, 400);
  }
  const repo = repositories.forTenant('A'); assert.equal((await repo.list({})).length, 0); assert.equal((await repo.events()).length, 1); assert.deepEqual(await repo.imports(), []);
});
test('reimport creates a zero-count audit record and tenant history remains isolated', async () => {
  const {call, repositories} = await setup();
  await call({csv: csv()}, '/vehicles/import', 'B');
  assert.equal((await call()).data.validCount, 1);
  const first = await call({csv: csv()}, '/vehicles/import'); assert.equal(first.data.importedCount, 1);
  const second = await call({csv: csv()}, '/vehicles/import'); assert.equal(second.data.importedCount, 0); assert.equal(second.data.duplicateCount, 1);
  assert.equal(second.data.skipped[0].duplicate.field, 'vin'); assert.match(second.data.skipped[0].duplicate.reason, /already exists/);
  const a = await call({}, '/vehicles/imports', 'A', 'GET'), b = await call({}, '/vehicles/imports', 'B', 'GET');
  assert.equal(a.data.length, 2); assert.equal(b.data.length, 1); assert.ok(a.data.every((r: InventoryImport) => r.tenantId === 'A')); assert.equal(b.data[0].tenantId, 'B');
  const record = a.data[0], event = (await repositories.forTenant('A').events()).find(e => e.type === 'vehicle.imported')!;
  await assert.rejects(repositories.forTenant('B').appendImport(record, event), /scope/);
  await assert.rejects(repositories.forTenant('A').appendImport({...record, id: 'new'}, {...event, tenantId: 'B'}), /scope/);
  await assert.rejects(repositories.forTenant('A').appendImport(record, {...event, id: 'new-event', aggregateId: record.id}), /changed|conflict/i);
});
test('VIN enrichment fills only blanks in both endpoints and failures leave normal errors', async () => {
  const {call, calls} = await setup();
  const source = csv([row({0: '', 1: '', 2: '', 9: ''})]);
  assert.equal((await call({csv: source})).data.errorCount, 1); assert.equal(calls(), 0);
  const p = (await call({csv: source, enrich: true})).data; assert.equal(p.validCount, 1); assert.equal(p.rows[0].vehicle.make, 'Decoded'); assert.equal(p.rows[0].vehicle.trim, 'Trim');
  const provided = (await call({csv: csv(), enrich: true})).data.rows[0].vehicle; assert.equal(provided.year, 2003); assert.equal(provided.make, 'Honda'); assert.equal(provided.model, 'Accord');
  assert.equal((await call({csv: source, enrich: true}, '/vehicles/import')).data.importedCount, 1); assert.equal(calls(), 3);
  const failing = await setup(true); const result = await failing.call({csv: source, enrich: true}); assert.equal(result.data.errorCount, 1); assert.deepEqual(result.data.rows[0].errors.map((e: {field: string}) => e.field).sort(), ['make', 'model', 'year']);
});
test('VIN enrichment memoizes identical validated VINs and preserves supplied fields', async () => {
  const {call, calls} = await setup();
  const source = csv(Array.from({length: 20}, (_, i) => row({0: '', 1: '', 2: '', 3: i % 2 ? base[3].toLowerCase() : base[3], 4: `S${i}`, 9: ''})));
  const p: ImportPreview = (await call({csv: source, enrich: true})).data;
  assert.equal(calls(), 1);
  assert.equal(p.errorCount, 0);
  for (const r of p.rows) {
    assert.deepEqual([r.vehicle?.year, r.vehicle?.make, r.vehicle?.model, r.vehicle?.trim], [2004, 'Decoded', 'Model', 'Trim']);
    assert.equal(Object.hasOwn(r, 'warnings'), false);
  }
  assert.deepEqual(p.rows.map(r => r.status), ['valid', ...Array(19).fill('duplicate')]);
});
test('VIN enrichment caps distinct attempts and carries skipped-row warnings through confirm', async () => {
  const {call, calls} = await setup();
  const rows = Array.from({length: MAX_VIN_DECODES_PER_IMPORT + 2}, (_, i) => row({
    0: i === MAX_VIN_DECODES_PER_IMPORT ? '2003' : '',
    1: i === MAX_VIN_DECODES_PER_IMPORT ? 'Honda' : '',
    2: i === MAX_VIN_DECODES_PER_IMPORT ? 'Accord' : '',
    3: `1HGCM82633A${String(i).padStart(6, '0')}`, 4: `S${i}`, 9: '',
  }));
  // A cached VIN still enriches after the budget is exhausted.
  rows.push([...rows[0]]);
  const source = csv(rows);
  const p: ImportPreview = (await call({csv: source, enrich: true})).data;
  assert.equal(calls(), MAX_VIN_DECODES_PER_IMPORT);
  for (const r of p.rows.slice(0, MAX_VIN_DECODES_PER_IMPORT)) {
    assert.equal(r.status, 'valid');
    assert.equal(Object.hasOwn(r, 'warnings'), false);
  }
  const [optional, required, cached] = p.rows.slice(MAX_VIN_DECODES_PER_IMPORT);
  assert.equal(optional.status, 'valid');
  assert.equal(optional.vehicle?.trim, '');
  assert.deepEqual([optional.vehicle?.year, optional.vehicle?.make, optional.vehicle?.model], [2003, 'Honda', 'Accord']);
  assert.equal(required.status, 'error');
  assert.deepEqual(required.errors.map(e => e.field).sort(), ['make', 'model', 'year']);
  for (const r of [optional, required]) assert.match(r.warnings?.[0] ?? '', /VIN decode skipped.*per-import decode limit.*manually.*split/);
  assert.equal(cached.vehicle?.make, 'Decoded');
  assert.equal(cached.status, 'duplicate');
  assert.equal(Object.hasOwn(cached, 'warnings'), false);
  const result: ImportResult = (await call({csv: source, enrich: true}, '/vehicles/import')).data;
  assert.equal(calls(), MAX_VIN_DECODES_PER_IMPORT * 2);
  assert.equal(result.importedCount, MAX_VIN_DECODES_PER_IMPORT + 1);
  assert.deepEqual(result.skipped.find(r => r.rowNumber === required.rowNumber)?.warnings, required.warnings);
  assert.equal(Object.hasOwn(result.skipped.find(r => r.rowNumber === cached.rowNumber)!, 'warnings'), false);
});
test('VIN enrichment decodes rows missing required fields before trim-only rows when the cap binds', async () => {
  const {call, calls} = await setup();
  const trimOnly = [0, 1].map(i => row({3: `1HGCM82633A${String(100 + i).padStart(6, '0')}`, 4: `T${i}`, 9: ''}));
  const required = Array.from({length: MAX_VIN_DECODES_PER_IMPORT}, (_, i) => row({0: '', 1: '', 2: '', 3: `1HGCM82633A${String(i).padStart(6, '0')}`, 4: `S${i}`, 9: ''}));
  const p: ImportPreview = (await call({csv: csv([...trimOnly, ...required]), enrich: true})).data;
  assert.equal(calls(), MAX_VIN_DECODES_PER_IMPORT);
  for (const r of p.rows.slice(2)) { assert.equal(r.status, 'valid'); assert.equal(r.vehicle?.make, 'Decoded'); }
  for (const r of p.rows.slice(0, 2)) {
    assert.equal(r.status, 'valid'); assert.equal(r.vehicle?.make, 'Honda'); assert.equal(r.vehicle?.trim, '');
    assert.match(r.warnings?.[0] ?? '', /per-import decode limit/);
  }
});
test('VIN enrichment orders a repeated VIN by the first row that needs it for a required field', async () => {
  const {call, calls} = await setup();
  const vinA = '1HGCM82633A000100', vinB = '1HGCM82633A000101';
  const trimOnlyA = row({3: vinA, 4: 'TA', 9: ''});
  const requiredB = row({0: '', 1: '', 2: '', 3: vinB, 4: 'SB', 9: ''});
  const fillers = Array.from({length: MAX_VIN_DECODES_PER_IMPORT - 1}, (_, i) => row({0: '', 1: '', 2: '', 3: `1HGCM82633A${String(200 + i).padStart(6, '0')}`, 4: `F${i}`, 9: ''}));
  const requiredA = row({0: '', 1: '', 2: '', 3: vinA, 4: 'SA', 9: ''});
  const p: ImportPreview = (await call({csv: csv([trimOnlyA, requiredB, ...fillers, requiredA]), enrich: true})).data;
  assert.equal(calls(), MAX_VIN_DECODES_PER_IMPORT);
  // B and every filler decode; A is last in the required group, so the cap leaves it out.
  assert.equal(p.rows[1].vehicle?.make, 'Decoded');
  for (const r of p.rows.slice(2, -1)) assert.equal(r.vehicle?.make, 'Decoded');
  const last = p.rows.at(-1)!;
  assert.equal(last.status, 'error');
  assert.match(last.warnings?.[0] ?? '', /per-import decode limit/);
  assert.equal(p.rows[0].status, 'valid'); assert.equal(p.rows[0].vehicle?.trim, '');
  assert.match(p.rows[0].warnings?.[0] ?? '', /per-import decode limit/);
});
test('VIN enrichment stops at the aggregate time budget and warns the remaining rows', async () => {
  const repositories = new MemoryRepositories();
  const tokens = new LocalTokens('test-secret-must-be-at-least-32-characters', () => now.getTime());
  await repositories.forTenant('A').provision({id: 'A', name: 'A', createdAt: now.toISOString()}, {id: 'user', name: 'Test'}, {tenantId: 'A', userId: 'user', role: 'staff', active: true}, {id: 'provision', tenantId: 'A', actorId: 'user', aggregateId: 'A', aggregateVersion: 1, type: 'tenant.created', occurredAt: now.toISOString(), deliveryStatus: 'pending'});
  let fakeNow = 0, calls = 0;
  const handler = createHandler(repositories, {decode: async vin => { calls++; fakeNow += 9_000; return {vin, year: 2004, make: 'Decoded', model: 'Model', trim: 'Trim', warnings: []}; }}, () => now);
  const rows = Array.from({length: 5}, (_, i) => row({0: '', 1: '', 2: '', 3: `1HGCM82633A${String(i).padStart(6, '0')}`, 4: `S${i}`}));
  const realNow = Date.now; Date.now = () => fakeNow;
  let p: ImportPreview;
  try {
    const response = await handler({method: 'POST', path: '/vehicles/import/preview', claims: tokens.verify(tokens.issue('user', 'A')), body: JSON.stringify({csv: csv(rows), enrich: true})});
    p = JSON.parse(response.body).data;
  } finally { Date.now = realNow; }
  // 9s per decode against a 20s budget: decodes start at 0s, 9s and 18s, then the budget is spent.
  assert.ok(VIN_ENRICHMENT_BUDGET_MS < 60_000);
  assert.equal(calls, 3);
  for (const r of p.rows.slice(0, 3)) { assert.equal(r.status, 'valid'); assert.equal(Object.hasOwn(r, 'warnings'), false); }
  for (const r of p.rows.slice(3)) {
    assert.equal(r.status, 'error');
    assert.match(r.warnings?.[0] ?? '', /enrichment time budget/);
  }
});
test('VIN enrichment memoizes failures and counts them against the per-preview budget', async () => {
  const {call, calls} = await setup(true);
  const rows = Array.from({length: MAX_VIN_DECODES_PER_IMPORT + 1}, (_, i) => row({0: '', 1: '', 2: '', 3: `1HGCM82633A${String(i).padStart(6, '0')}`, 4: `S${i}`}));
  rows.splice(1, 0, ...Array.from({length: 19}, () => [...rows[0]]));
  const source = csv(rows);
  const p: ImportPreview = (await call({csv: source, enrich: true})).data;
  assert.equal(calls(), MAX_VIN_DECODES_PER_IMPORT);
  for (const r of p.rows) {
    assert.equal(r.status, 'error');
    assert.deepEqual(r.errors.map(e => e.field).sort(), ['make', 'model', 'year']);
  }
  assert.ok(p.rows.slice(0, -1).every(r => !Object.hasOwn(r, 'warnings')));
  assert.match(p.rows.at(-1)?.warnings?.[0] ?? '', /per-import decode limit/);
  await call({csv: csv([rows[0]]), enrich: true});
  assert.equal(calls(), MAX_VIN_DECODES_PER_IMPORT + 1);
});
test('import row boundaries, aliases, dollar formats, and invalid earlier rows', async () => {
  const {call} = await setup();
  const invalid = row({0: '1885', 1: '', 2: 'x'.repeat(121), 4: 'x'.repeat(51), 5: '100000000.01', 6: '1.234', 7: '-1', 8: 'x'.repeat(10001), 9: 'x'.repeat(121), 10: 'wrong', 11: '2026-02-30', 12: 'x'.repeat(201)});
  const p = (await call({csv: csv([invalid, base])})).data;
  assert.equal(p.rows[0].errors.length, 12); assert.equal(p.rows[1].status, 'valid');
  for (const amount of ['12999', '12999.00', '$12,999.00', '12,999.5']) {
    const r = await call({csv: csv([row({5: amount, 10: 'IN RECON', 3: base[3].toLowerCase()})], headers.map(h => h === 'stock #' ? ' STOCK_NUMBER ' : h === 'price' ? 'LIST_PRICE' : h.toUpperCase()))});
    assert.equal(r.data.validCount, 1); assert.equal(r.data.rows[0].vehicle.status, 'in recon'); assert.equal(r.data.rows[0].vehicle.cost, amount.endsWith('.5') ? 1299950 : 1299900);
  }
  const long = await call({csv: csv([row({8: 'x'.repeat(10000)})])}); assert.equal(long.data.rows[0].vehicle.notes.length, 10000);
  const extra = await call({csv: csv([[...base, 'ignored']], [...headers, 'dealer extra']).replace(/\r\n/g, '\n')}); assert.equal(extra.data.validCount, 1);
});
test('import paths enforce authentication, methods, body limits and unknown routes', async () => {
  const {call, handler} = await setup();
  for (const path of ['/vehicles/import', '/vehicles/import/preview', '/vehicles/imports']) {
    assert.equal((await handler({method: 'POST', path})).statusCode, 401);
    assert.equal((await call({}, path, 'A', 'DELETE')).status, 405);
    assert.equal(bodyLimit('POST', path), IMPORT_BODY_LIMIT);
  }
  assert.equal((await call({}, '/vehicles/import/unknown')).status, 404);
  assert.equal((await call({csv: csv([row({8: 'x'.repeat(9000)}) , ...Array.from({length: 8}, (_, i) => row({3: `1HGCM82633A00436${i}`, 4: `S${i + 2}`, 8: 'x'.repeat(9000)}))])})).status, 200);
});
test('Dynamo import records use scoped append-only keys and atomic metadata events', async () => {
  const commands: (QueryCommand | TransactWriteCommand)[] = [];
  const client = {send: async (command: QueryCommand | TransactWriteCommand) => { commands.push(command); return {Items: []}; }} as unknown as DynamoDBDocumentClient;
  const repo = new DynamoRepositories('table', client).forTenant('A');
  const record: InventoryImport = {id: 'import', tenantId: 'A', actorId: 'user', createdAt: now.toISOString(), totalRows: 1, importedCount: 1, duplicateCount: 0, errorCount: 0};
  const event: OutboxEvent = {id: 'event', tenantId: 'A', actorId: 'user', aggregateId: 'import', aggregateVersion: 1, type: 'vehicle.imported', occurredAt: now.toISOString(), deliveryStatus: 'pending'};
  await repo.appendImport(record, event); await repo.imports();
  const items = (commands[0] as TransactWriteCommand).input.TransactItems!;
  assert.deepEqual(items.map(i => i.Put?.Item?.SK), ['IMPORT#import', 'EVENT#event']); assert.ok(items.every(i => i.Put?.Item?.PK === 'TENANT#A' && i.Put.ConditionExpression === 'attribute_not_exists(PK)'));
  assert.deepEqual((commands[1] as QueryCommand).input.ExpressionAttributeValues, {':pk': 'TENANT#A', ':prefix': 'IMPORT#'});
  await assert.rejects(repo.appendImport({...record, tenantId: 'B'}, event), /scope/); await assert.rejects(repo.appendImport(record, {...event, tenantId: 'B'}), /scope/); await assert.rejects(repo.appendImport({...record, id: 'bad#id'}, {...event, aggregateId: 'bad#id'})); assert.equal(commands.length, 2);
});

test('issue #45 dealer export previews new and duplicate VINs and imports only the Camry', async () => {
  const {call, repositories} = await setup();
  await call({csv: csv([row({3: '1FTEW1E50KFA12345'})])}, '/vehicles/import');
  const source = 'year,make,model,vin,mileage,cost,price\n2021,Toyota,Camry,4T1C11AK8MU123456,38100,18900,22495\n2019,Ford,F-150,1FTEW1E50KFA12345,62400,24500,28995';
  const preview = await call({csv: source}); assert.equal(preview.status, 200);
  const p: ImportPreview = preview.data;
  assert.deepEqual([p.validCount, p.errorCount, p.duplicateCount], [1, 0, 1]);
  assert.equal(p.rows[0].status, 'valid');
  const camry = p.rows[0].vehicle!;
  assert.equal(camry.stockNumber, 'IMP-MU123456'); assert.equal(camry.mileage, 38100);
  assert.equal(camry.cost, 1890000); assert.equal(camry.listPrice, 2249500);
  assert.equal(p.rows[1].duplicate?.field, 'vin');
  const confirmed = await call({csv: source}, '/vehicles/import'); assert.equal(confirmed.status, 201);
  assert.equal(confirmed.data.importedCount, 1); assert.equal(confirmed.data.importedVehicleIds.length, 1);
  const saved = (await repositories.forTenant('A').get(confirmed.data.importedVehicleIds[0]))!;
  assert.equal(saved.vin, camry.vin); assert.equal(saved.stockNumber, camry.stockNumber);
  assert.equal((await repositories.forTenant('A').list({})).length, 2);
});
test('missing required columns produce errors naming every row', async () => {
  const {call} = await setup();
  for (const field of ['vin', 'make', 'cost', 'year', 'model', 'price']) {
    const preview = await call({csv: csv([base, base], headers.map(h => h === field ? 'unknown' : h))});
    assert.equal(preview.status, 200); assert.equal(preview.data.validCount, 0);
    const p: ImportPreview = preview.data;
    assert.deepEqual(p.rows.map(r => [r.rowNumber, r.status, r.errors.map(e => e.field)]), [[1, 'error', [field === 'price' ? 'listPrice' : field]], [2, 'error', [field === 'price' ? 'listPrice' : field]]]);
  }
});
test('blank stock cells use uppercase valid VINs; invalid VINs only report VIN errors', async () => {
  const {call} = await setup();
  const p: ImportPreview = (await call({csv: csv([row({3: base[3].toLowerCase(), 4: '  '}), row({3: 'bad', 4: ''})])})).data;
  assert.equal(p.rows[0].status, 'valid'); assert.equal(p.rows[0].vehicle?.stockNumber, 'IMP-3A004352');
  assert.deepEqual(p.rows[1].errors.map(e => e.field), ['vin']);
});
test('dealer asking/retail/sale price, stock# and cost aliases work', async () => {
  const {call} = await setup();
  for (const price of ['asking price', 'retail price', 'sale price', 'retail']) {
    for (const cost of ['our cost', 'vehicle cost']) {
      const p: ImportPreview = (await call({csv: csv([base], headers.map(h => h === 'price' ? price : h === 'stock #' ? 'stock#' : h === 'cost' ? cost : h))})).data;
      assert.equal(p.validCount, 1); assert.equal(p.rows[0].vehicle?.stockNumber, 'S1');
      assert.equal(p.rows[0].vehicle?.listPrice, 1500000); assert.equal(p.rows[0].vehicle?.cost, 1299900);
    }
  }
});
test('assigned stocks avoid tenant inventory and earlier file rows without false duplicates', async () => {
  const {call, repositories} = await setup();
  await call({csv: csv([row({3: '1HGCM82633A004353', 4: 'imp-3a004352'})])}, '/vehicles/import');
  const source = csv([row({4: ''}), row({3: '2HGCM82633A004352', 4: ''}), row({4: ''})]);
  const p: ImportPreview = (await call({csv: source})).data;
  assert.deepEqual(p.rows.map(r => r.vehicle?.stockNumber), ['IMP-3A004352-2', 'IMP-3A004352-3', 'IMP-3A004352-4']);
  assert.deepEqual(p.rows.map(r => r.status), ['valid', 'valid', 'duplicate']);
  assert.equal(p.rows[2].duplicate?.field, 'vin');
  assert.equal((await call({csv: source}, '/vehicles/import')).data.importedCount, 2);
  assert.equal((await repositories.forTenant('A').list({})).length, 3);
  const otherTenant = await call({csv: csv([row({4: ''})])}, '/vehicles/import/preview', 'B');
  assert.equal(otherTenant.data.rows[0].vehicle.stockNumber, 'IMP-3A004352');
  const earlierProvided = await call({csv: csv([row({3: '1HGCM82633A004353', 4: 'IMP-3A004352'}), row({4: ''})])}, '/vehicles/import/preview', 'B');
  assert.equal(earlierProvided.data.rows[1].vehicle.stockNumber, 'IMP-3A004352-2');
  assert.equal(earlierProvided.data.validCount, 2);
});
