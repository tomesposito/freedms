import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MemoryRepositories } from '../src/memory.js';
import { createHandler, type SharedRateLimitBuckets } from '../src/handler.js';

// #216: on the hosted path lambda.ts constructs a handler per invocation.
// The rate-limit buckets must be the module-scope maps it injects, or the
// dealer-site / public-inventory limits reset on every request.
const start = new Date('2026-11-29T12:00:00Z');

async function setup() {
  const repositories = new MemoryRepositories();
  for (const id of ['A', 'B']) await repositories.forTenant(id).provision(
    {id, name: `Dealer ${id}`, createdAt: start.toISOString()},
    {id: 'admin', name: 'Owner'},
    {tenantId: id, userId: 'admin', role: 'admin', active: true},
    {id: `provision-${id}`, tenantId: id, actorId: 'admin', aggregateId: id, aggregateVersion: 1, type: 'tenant.created', occurredAt: start.toISOString(), deliveryStatus: 'pending'});
  // One shared bucket set, exactly as lambda.ts holds it at module scope.
  const rateLimitBuckets: SharedRateLimitBuckets = {dealerSite: new Map(), publicInventory: new Map()};
  // Each call simulates one hosted Lambda invocation: a fresh handler
  // constructed around the same shared buckets.
  const invocation = () => createHandler(repositories, {decode: async () => { throw new Error('Offline only'); }}, () => start, undefined, undefined, undefined, undefined, {hosted: true, rateLimitBuckets});
  return {repositories, invocation};
}

test('hosted lead intake: two sequential invocations share the 10/min counter and 429 after it', async () => {
  const {invocation} = await setup();
  const values = {name: 'Shopper', contact: 'shopper@example.com', message: 'Hello'};
  const submit = (handle: ReturnType<typeof invocation>, tenant = 'A', ip = '203.0.113.9') =>
    handle({path: `/public/${tenant}/site/contact`, method: 'POST', body: new URLSearchParams(values).toString(), sourceIp: ip});
  // First invocation: 10 submissions pass.
  const first = invocation();
  for (let i = 0; i < 10; i++) assert.equal((await submit(first)).statusCode, 200, `submission ${i + 1}`);
  // Second invocation (fresh handler, same buckets): the 11th is throttled.
  const second = invocation();
  const blocked = await submit(second);
  assert.equal(blocked.statusCode, 429, blocked.body);
  assert.equal(JSON.parse(blocked.body).error.code, 'RATE_LIMITED');
  // Tenant isolation: tenant B's allowance is untouched by A's hits.
  assert.equal((await submit(second, 'B')).statusCode, 200);
  // A different visitor IP on tenant A has its own allowance.
  assert.equal((await submit(second, 'A', '203.0.113.10')).statusCode, 200);
});

test('hosted public inventory: two sequential invocations share the 120/min counter', async () => {
  const {invocation} = await setup();
  const get = (handle: ReturnType<typeof invocation>, tenant = 'A') =>
    handle({path: `/public/${tenant}/inventory.json`, method: 'GET', sourceIp: '203.0.113.20'});
  const first = invocation();
  for (let i = 0; i < 120; i++) assert.equal((await get(first)).statusCode, 200, `read ${i + 1}`);
  const second = invocation();
  assert.equal((await get(second)).statusCode, 429);
  assert.equal((await get(second, 'B')).statusCode, 200);
});

test('without shared buckets a fresh handler resets the counter (the pre-#216 bug)', async () => {
  const repositories = new MemoryRepositories();
  await repositories.forTenant('A').provision(
    {id: 'A', name: 'Dealer A', createdAt: start.toISOString()},
    {id: 'admin', name: 'Owner'},
    {tenantId: 'A', userId: 'admin', role: 'admin', active: true},
    {id: 'provision-A', tenantId: 'A', actorId: 'admin', aggregateId: 'A', aggregateVersion: 1, type: 'tenant.created', occurredAt: start.toISOString(), deliveryStatus: 'pending'});
  const values = {name: 'Shopper', contact: 'shopper@example.com', message: 'Hello'};
  const fresh = () => createHandler(repositories, {decode: async () => { throw new Error('Offline only'); }}, () => start);
  for (let round = 0; round < 2; round++) {
    const handle = fresh();
    for (let i = 0; i < 10; i++) assert.equal((await handle({path: '/public/A/site/contact', method: 'POST', body: new URLSearchParams(values).toString(), sourceIp: '203.0.113.9'})).statusCode, 200);
  }
});

test('lambda.ts wires module-scope shared buckets and keeps per-request billing load', () => {
  const lambda = readFileSync('packages/api/src/lambda.ts', 'utf8');
  assert.match(lambda, /const hostedRateLimitBuckets = \{dealerSite: new Map/);
  assert.match(lambda, /rateLimitBuckets: hostedRateLimitBuckets/);
  // Billing is still resolved per invocation through the 60s loader cache,
  // not frozen at module load: both the handler construction and the
  // loadBilling() call must sit INSIDE the exported handler, after it.
  const handlerStart = lambda.indexOf('export const handler');
  assert.ok(handlerStart > 0);
  assert.ok(lambda.indexOf('const handle = createHandler') > handlerStart, 'createHandler must stay inside the exported handler');
  assert.ok(lambda.indexOf('stripe: await loadBilling()') > handlerStart, 'loadBilling must be called inside the exported handler, not at module load');
  assert.ok(lambda.indexOf('const hostedRateLimitBuckets') < handlerStart, 'shared buckets must be module scope, before the handler');
});

test('dealer-site lead POSTs share a tenant ceiling across processes, IPs and forms for one minute', async () => {
  const {repositories} = await setup();
  const freshProcess = (now = start) => createHandler(repositories, {decode: async () => { throw new Error('Offline only'); }}, () => now,
    undefined, undefined, undefined, undefined, {hosted: true, rateLimitBuckets: {dealerSite: new Map(), publicInventory: new Map()}});
  const body = new URLSearchParams({name: 'Shopper', contact: 'shopper@example.com', message: 'Hello'}).toString();
  const contact = {path: '/public/A/site/contact', method: 'POST', body, sourceIp: '203.0.113.9'};
  assert.equal((await freshProcess()({...contact, method: 'GET', body: undefined})).statusCode, 200);
  for (let process = 0; process < 10; process++) {
    const handle = freshProcess();
    for (let i = 0; i < 10; i++) assert.equal((await handle(contact)).statusCode, 200);
  }
  const repo = repositories.forTenant('A');
  assert.equal((await repo.crmList('lead')).length, 100);
  for (const page of ['contact', 'vehicles/V1', 'chat/lead']) {
    const blocked = await freshProcess()({...contact, path: `/public/A/site/${page}`, sourceIp: '203.0.113.10'});
    assert.equal(blocked.statusCode, 429, page);
    assert.equal(JSON.parse(blocked.body).error.code, 'RATE_LIMITED');
  }
  assert.equal((await repo.crmList('lead')).length, 100);
  assert.equal(await repo.consumeSiteChatAttempt(Math.floor(start.getTime() / 60000), 1), true);
  assert.equal((await freshProcess()({...contact, path: '/public/B/site/contact'})).statusCode, 200);
  assert.equal((await repositories.forTenant('B').crmList('lead')).length, 1);
  assert.equal((await freshProcess(new Date(start.getTime() + 60000))(contact)).statusCode, 200);
  assert.equal((await repo.crmList('lead')).length, 101);
});

test('public reads share 120 per tenant and IP across processes and formats for one minute', async () => {
  const {repositories} = await setup();
  let listings = 0, attempts = 0;
  const forTenant = repositories.forTenant.bind(repositories);
  repositories.forTenant = id => {
    const repo = forTenant(id);
    return {...repo,
      list: query => { listings++; return repo.list(query); },
      listStatuses: statuses => { listings++; return repo.listStatuses(statuses); },
      consumePublicReadAttempt: (...args) => { attempts++; return repo.consumePublicReadAttempt(...args); },
    };
  };
  const freshProcess = (now = start) => createHandler(repositories, {decode: async () => { throw new Error('Offline only'); }}, () => now,
    undefined, undefined, undefined, undefined, {hosted: true, rateLimitBuckets: {dealerSite: new Map(), publicInventory: new Map()}});
  const read = {path: '/public/A/inventory.json', method: 'GET', sourceIp: '203.0.113.20'};
  const first = freshProcess(), second = freshProcess();
  assert.equal((await first({...read, method: 'POST'})).statusCode, 405);
  assert.equal((await first({...read, path: '/public/unknown/inventory.json'})).statusCode, 404);
  assert.equal((await first({...read, path: '/public/A/unknown'})).statusCode, 404);
  assert.equal(attempts, 0);
  for (const handle of [first, second]) {
    for (let i = 0; i < 60; i++) assert.equal((await handle(read)).statusCode, 200);
  }
  for (const format of ['inventory.json', 'inventory.html', 'llms.txt', 'facebook.csv', 'google.csv', 'carsforsale.csv', 'photos/test']) {
    const blocked = await freshProcess()({...read, path: `/public/A/${format}`});
    assert.equal(blocked.statusCode, 429, format);
    assert.equal(JSON.parse(blocked.body).error.code, 'RATE_LIMITED');
  }
  assert.equal(listings, 120);
  assert.equal((await first({...read, path: '/public/B/inventory.json'})).statusCode, 200);
  assert.equal((await first({...read, sourceIp: '203.0.113.21'})).statusCode, 200);
  assert.equal((await freshProcess(new Date(start.getTime() + 60000))(read)).statusCode, 200);
});
