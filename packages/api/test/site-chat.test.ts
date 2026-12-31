import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { VehicleInput } from '@freedms/shared';
import { MemoryRepositories } from '../src/memory.js';
import { createHandler } from '../src/handler.js';
import { gatewayHandler } from '../src/gateway.js';
import { AssistantBilling, zeroUsage } from '../src/assistant-billing.js';
import { publicVehicleRecord, runSiteChat, siteChatClaimsGrounded, siteChatMeterFor, SITE_CHAT_TURN_BUDGET_MS, type PublicVehicleRecord } from '../src/site-chat.js';
import { ASSISTANT_SETTLEMENT_RESERVE_MS } from '../src/assistant.js';
import { ApiError } from '../src/errors.js';
import type { AssistantMessage, AssistantProvider } from '../src/assistant-provider.js';

const start = new Date('2026-11-16T12:00:00Z');
const input: VehicleInput = {stockNumber: 'A1', vin: '1HGCM82633A004352', year: 2020, make: 'Ford', model: 'F-150', trim: 'XLT', mileage: 62410, status: 'available', listPrice: 3199500, cost: 1111000, reconCosts: [], dateStocked: '2026-11-01', location: 'Private location', notes: 'Private notes'};

/** Scripted provider: grounds its answer in whatever the tool returned and
 * records every tool result it was given, so tests can prove what the
 * shopper surface was allowed to see. */
class FakeProvider implements AssistantProvider {
  configured = true;
  lastUsage = {inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0};
  seenToolResults: string[] = [];
  constructor(private mode: 'grounded' | 'direct' | 'fail' | 'contradict' | 'financing' | 'wrongstore' | 'fragment' = 'grounded') {}
  async converse(messages: AssistantMessage[]): Promise<AssistantMessage> {
    if (this.mode === 'fail') throw new Error('provider down');
    if (this.mode === 'fragment') return {role: 'assistant', content: [{text: 'I'}]};
    if (this.mode === 'financing') return {role: 'assistant', content: [{text: 'You can finance it at 5.9% APR, $399 a month for 60 months.'}]};
    const last = messages.at(-1)?.content ?? [];
    const result = last.find(block => block.toolResult)?.toolResult;
    if (result) {
      const raw = result.content?.[0]?.text ?? '{}';
      this.seenToolResults.push(raw);
      const data = JSON.parse(raw);
      if (Array.isArray(data.vehicles)) {
        if (!data.vehicles.length) return {role: 'assistant', content: [{text: 'I could not find that in our live inventory. I can take your name and a number, and the store will help you.'}]};
        const v = data.vehicles[0];
        if (this.mode === 'contradict') return {role: 'assistant', content: [{text: `The ${v.name} is available at $32,995 with 10,000 miles (stock ${v.stockNumber}).`}]};
        return {role: 'assistant', content: [{text: `The ${v.name} is available at ${v.price} with ${v.mileage.toLocaleString('en-US')} miles (stock ${v.stockNumber}).`}]};
      }
      if (this.mode === 'wrongstore') return {role: 'assistant', content: [{text: `${data.storeName} is open Sunday 9am to 9pm. Call 555-999-8888.`}]};
      return {role: 'assistant', content: [{text: `${data.storeName} is open ${data.hours}. Call ${data.phone}.`}]};
    }
    if (this.mode === 'direct') return {role: 'assistant', content: [{text: 'Direct answer, no lookup.'}]};
    const text = last.map(block => block.text ?? '').join(' ');
    if (/hour|open/i.test(text)) return {role: 'assistant', content: [{toolUse: {toolUseId: 't1', name: 'store_info', input: {}}}]};
    const query = text.match(/F-150|B-SECRET|ZZZ/)?.[0] ?? '';
    return {role: 'assistant', content: [{toolUse: {toolUseId: 't1', name: 'search_inventory', input: {query}}}]};
  }
}

async function setup(provider: AssistantProvider = new FakeProvider()) {
  const repositories = new MemoryRepositories(); const now = start;
  for (const id of ['A', 'B']) await repositories.forTenant(id).provision({id, name: `Dealer ${id}`, address: `${id} Street`, phone: '555-123-4567', createdAt: start.toISOString()}, {id: 'admin', name: 'Owner'}, {tenantId: id, userId: 'admin', role: 'admin', active: true}, {id: 'provision', tenantId: id, actorId: 'admin', aggregateId: id, aggregateVersion: 1, type: 'tenant.created', occurredAt: start.toISOString(), deliveryStatus: 'pending'});
  const newHandler = () => createHandler(repositories, {decode: async () => {throw new Error('Offline only');}}, () => now, undefined, undefined, undefined, undefined, {assistantProvider: provider, assistantSeedLocalPlan: true});
  const handler = newHandler();
  const admin = (path: string, method = 'GET', body?: unknown, tenant = 'A') => handler({path, method, claims: {sub: 'admin', 'custom:tenant_id': tenant, iss: '', aud: '', exp: 0, token_use: 'id'}, body: JSON.stringify(body)});
  const add = async (changes: Partial<VehicleInput> = {}, tenant = 'A') => {const r = await admin('/vehicles', 'POST', {...input, ...changes}, tenant); assert.equal(r.statusCode, 201, r.body); return JSON.parse(r.body).data;};
  const enableChat = async (tenant = 'A') => {
    const d = JSON.parse((await admin('/settings/website', 'GET', undefined, tenant)).body).data; delete d.siteUrl;
    const r = await admin('/settings/website', 'PUT', {...d, chatEnabled: true, hours: 'Mon–Sat 9–6'}, tenant);
    assert.equal(r.statusCode, 200, r.body);
  };
  const get = (suffix = '/', tenant = 'A') => handler({path: `/public/${tenant}/site${suffix}`, method: 'GET'});
  const chat = (body: unknown, tenant = 'A', ip = 'shopper') => handler({path: `/public/${tenant}/site/chat`, method: 'POST', body: JSON.stringify(body), sourceIp: ip});
  const pool = async (tenant = 'A') => new AssistantBilling(repositories.forTenant(tenant), () => now, true).pool({tenantId: tenant, userId: 'admin', role: 'admin'});
  return {repositories, handler, newHandler, admin, add, enableChat, get, chat, pool, provider};
}

test('#380 store_info replays an empty argument object to Converse', async () => {
  let replayed: unknown;
  const {enableChat, chat} = await setup({configured: true, async converse(messages) {
    if (messages.length === 1) return {role: 'assistant', content: [{toolUse: {toolUseId: 'store', name: 'store_info', input: {'': {}}}}]};
    replayed = messages.at(-2)?.content?.[0].toolUse?.input;
    return {role: 'assistant', content: [{text: 'Call 555-123-4567.'}]};
  }});
  await enableChat();
  assert.equal((await chat({message: 'What is your phone number?'})).statusCode, 200);
  assert.deepEqual(replayed, {});
});

test('toggle off by default: no chat markup, no chat endpoint, settings validate the toggle', async () => {
  const {add, get, chat, admin} = await setup();
  await add();
  const home = await get('/');
  assert.equal(home.statusCode, 200);
  assert.ok(!home.body.includes('id="chat-launcher"'), 'chat must not render while off');
  assert.ok(!home.headers['content-security-policy'].includes('script-src'), 'CSP stays strict while off');
  assert.equal((await chat({message: 'Is the F-150 available?'})).statusCode, 404);
  const d = JSON.parse((await admin('/settings/website')).body).data; delete d.siteUrl;
  assert.equal(d.chatEnabled, false);
  assert.equal((await admin('/settings/website', 'PUT', {...d, chatEnabled: 'yes'})).statusCode, 400);
});

test('grounded turn: answer traces to the retrieved record, one credit, source line names the stock', async () => {
  const {repositories, add, get, chat, enableChat, pool, provider} = await setup();
  const v = await add(); await enableChat();
  const home = await get('/');
  assert.ok(home.body.includes('id="chat-launcher"')); assert.ok(home.body.includes('Ask about a car'));
  assert.ok(home.headers['content-security-policy'].includes("script-src 'unsafe-inline'"));
  const vehiclePage = await get(`/vehicles/${v.id}`);
  assert.ok(vehiclePage.body.includes('ask me about this 2020 Ford F-150 XLT'));
  const r = await chat({message: 'Is the F-150 still available?', vehicleId: v.id});
  assert.equal(r.statusCode, 200, r.body);
  const data = JSON.parse(r.body).data;
  assert.ok(data.reply.includes('$31,995') && data.reply.includes('62,410 miles'), data.reply);
  assert.equal(data.source, 'From the live listing for stock A1.');
  assert.equal(data.vehicleId, v.id, 'the discussed vehicle rides along for the callback lead');
  assert.equal((await pool()).usedCredits, 1);
  const rows = await repositories.forTenant('A').assistantLedger((await pool()).cycleStart);
  const answers = rows.filter(row => row.action === 'website-chat-answer');
  assert.equal(answers.length, 1);
  assert.equal(answers[0].credits, 1);
  assert.ok(rows.some(row => row.id === answers[0].id + '-delivered' && row.action === 'website-chat-answer-delivered'));
  assert.deepEqual(await repositories.forTenant('A').pendingAssistantReservations(), []);
  const usageRows = rows.filter(row => row.action === 'provider-usage');
  assert.equal(usageRows.length, 1);
  for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const) {
    assert.equal(answers[0][key], 0);
    assert.equal(usageRows[0][key], provider.lastUsage![key] * 2);
    assert.equal(rows.reduce((total, row) => total + row[key], 0), provider.lastUsage![key] * 2);
  }
  // The tool surface saw only the public allowlist — never cost, recon, location, or notes.
  const seen = (provider as FakeProvider).seenToolResults.join('\n');
  assert.ok(seen.includes('"stockNumber":"A1"'));
  for (const secret of ['1111000', 'Private notes', 'Private location', '"cost"', '"reconCosts"', '"notes"']) assert.ok(!seen.includes(secret), secret);
});

test('cross-tenant isolation: another dealer\'s inventory never reaches a shopper answer or tool result', async () => {
  const {add, chat, enableChat, provider} = await setup();
  await add(); await add({stockNumber: 'B1', model: 'B-SECRET', listPrice: 9999900}, 'B');
  await enableChat('A'); await enableChat('B');
  const r = await chat({message: 'Do you have a B-SECRET?'}, 'A');
  assert.equal(r.statusCode, 200, r.body);
  const data = JSON.parse(r.body).data;
  assert.ok(data.reply.includes('don\'t have that in the store\'s live records'), data.reply);
  assert.equal(data.source, undefined);
  const seen = (provider as FakeProvider).seenToolResults.join('\n');
  assert.ok(!seen.includes('B-SECRET') && !seen.includes('9999900'), seen);
  const rb = await chat({message: 'Do you have a B-SECRET?'}, 'B');
  assert.ok(JSON.parse(rb.body).data.reply.includes('B-SECRET') || JSON.parse(rb.body).data.reply.includes('$99,999'), rb.body);
});

test('searches use bounded tenant queries and refresh on the next turn', async () => {
  const seen: PublicVehicleRecord[][] = [];
  const provider: AssistantProvider = {configured: true, converse: async messages => {
    const results = messages.at(-1)?.content?.flatMap(block => block.toolResult ? [block.toolResult] : []) ?? [];
    for (const result of results) seen.push(JSON.parse(result.content![0].text!).vehicles);
    const search = (toolUseId: string, query: string) => ({toolUse: {toolUseId, name: 'search_inventory', input: {query}}});
    if (!results.length) return {role: 'assistant', content: [search('all', ''), search('missing', 'Foreign')]};
    if (results[0].toolUseId === 'all') return {role: 'assistant', content: [search('match', ' FoRd A02 ')]};
    return {role: 'assistant', content: [{text: 'I can take a number for the store to call you.'}]};
  }};
  const {repositories, admin, add, enableChat, chat} = await setup(provider);
  const available = [];
  for (let i = 12; i >= 1; i--) available.unshift(await add({stockNumber: `A${String(i).padStart(2, '0')}`}));
  for (const status of ['sold', 'reserved', 'in recon'] as const) await add({stockNumber: status, status});
  await add({stockNumber: 'Foreign'}, 'B');
  await enableChat();
  const forTenant = repositories.forTenant.bind(repositories);
  const reads: string[] = [];
  repositories.forTenant = tenantId => {
    const repo = forTenant(tenantId);
    return {...repo, list: async () => assert.fail('unexpected full inventory load'), searchAvailable: async (query, limit) => {
      assert.equal(limit, 10);
      reads.push(tenantId + '/' + query);
      return repo.searchAvailable(query, limit);
    }};
  };
  assert.equal((await chat({message: 'What cars do you have?'})).statusCode, 200);
  const turn = ['A/', 'A/Foreign', 'A/ FoRd A02 '];
  assert.deepEqual(reads, turn);
  assert.deepEqual(seen.splice(0), [available.slice(0, 10).map(v => publicVehicleRecord(v)), [], [publicVehicleRecord(available[1])]]);

  const withdrawn = available.shift()!;
  const repriced = available[0];
  assert.equal((await admin(`/vehicles/${withdrawn.id}`, 'PUT', {...input, stockNumber: withdrawn.stockNumber, status: 'sold', version: withdrawn.version})).statusCode, 200);
  assert.equal((await admin(`/vehicles/${repriced.id}`, 'PUT', {...input, stockNumber: repriced.stockNumber, listPrice: 1234567, version: repriced.version})).statusCode, 200);
  available[0] = {...repriced, listPrice: 1234567};
  assert.equal((await chat({message: 'What cars do you have now?'})).statusCode, 200);
  assert.deepEqual(reads, [...turn, ...turn]);
  assert.deepEqual(seen, [available.slice(0, 10).map(v => publicVehicleRecord(v)), [], [publicVehicleRecord(available[0])]]);
});

test('store info answers come from website settings; failed turns are free', async () => {
  const failing = await setup(new FakeProvider('fail'));
  await failing.add(); await failing.enableChat();
  assert.equal((await failing.chat({message: 'Is the F-150 available?'})).statusCode, 502);
  const failedPool = await failing.pool();
  assert.equal(failedPool.usedCredits, 0);
  const rows = await failing.repositories.forTenant('A').assistantLedger(failedPool.cycleStart);
  assert.deepEqual(rows.map(row => [row.action, row.actionClass, row.credits]).sort(), [
    ['website-chat-answer', 'answer', 1],
    ['website-chat-answer-refund', 'refund', -1],
    ['website-chat-answer-refund-pending', 'usage', 0],
  ].sort());

  const {add, chat, enableChat, pool} = await setup();
  await add(); await enableChat();
  const r = await chat({message: 'What hours are you open?'});
  assert.equal(r.statusCode, 200, r.body);
  const data = JSON.parse(r.body).data;
  assert.ok(data.reply.includes('Mon–Sat 9–6'), data.reply);
  assert.equal(data.source, 'From the store\'s website settings.');
  assert.equal((await pool()).usedCredits, 1);
});

test('#372: a lone fragment reply is a failed turn — never delivered, never charged', async () => {
  // A non-Bedrock provider can return a fragment the Bedrock adapter would
  // have rejected inside converse (#371). The chat path applies the same
  // final-response validation itself: the turn fails like a provider
  // failure, the reserved credit is refunded, and usage is still recorded.
  const {repositories, add, chat, enableChat, pool} = await setup(new FakeProvider('fragment'));
  await add(); await enableChat();
  const r = await chat({message: 'Is the F-150 available?'});
  assert.equal(r.statusCode, 502, r.body);
  assert.equal(JSON.parse(r.body).error.code, 'ASSISTANT_PROVIDER_FAILED');
  const after = await pool();
  assert.equal(after.usedCredits, 0);
  const rows = await repositories.forTenant('A').assistantLedger(after.cycleStart);
  assert.ok(rows.some(row => row.action === 'website-chat-answer-refund'), JSON.stringify(rows.map(row => row.action)));
  assert.ok(rows.some(row => row.action === 'provider-usage'), 'the failed turn usage is still recorded');
  assert.deepEqual(await repositories.forTenant('A').pendingAssistantReservations(), []);
});

test('chat lead lands in the right tenant with the vehicle and transcript attached', async () => {
  const {repositories, handler, add, enableChat} = await setup();
  const v = await add(); const other = await add({stockNumber: 'B1'}, 'B');
  await enableChat('A');
  const lead = (body: unknown, tenant = 'A') => handler({path: `/public/${tenant}/site/chat/lead`, method: 'POST', body: JSON.stringify(body)});
  const r = await lead({name: 'Shopper', contact: 'shopper@example.com', vehicleId: v.id, transcript: 'Shopper: Is the F-150 available?\nStore: Yes, at $31,995.'});
  assert.equal(r.statusCode, 200, r.body);
  assert.ok(JSON.parse(r.body).data.message.includes('sent to the store'));
  const repo = repositories.forTenant('A'), leads = await repo.crmList('lead');
  assert.equal(leads.length, 1); assert.equal(leads[0].vehicleId, v.id); assert.equal(leads[0].source, 'website'); assert.equal(leads[0].sourceDetail, 'Website chat');
  const notes = (await repo.crmGet('customer', leads[0].customerId))?.notes ?? '';
  assert.ok(notes.includes('Chat transcript:') && notes.includes('Is the F-150 available?'), notes);
  assert.equal((await repositories.forTenant('B').crmList('lead')).length, 0);
  assert.equal((await lead({name: 'Shopper', contact: 'shopper@example.com', vehicleId: other.id})).statusCode, 400);
  assert.equal((await lead({name: '', contact: 'shopper@example.com'})).statusCode, 400);
});

test('an ungrounded answer is never shipped: the server substitutes the honest fallback', async () => {
  const {add, chat, enableChat, pool} = await setup(new FakeProvider('direct'));
  await add(); await enableChat();
  const r = await chat({message: 'Tell me about the F-150.'});
  assert.equal(r.statusCode, 200, r.body);
  const data = JSON.parse(r.body).data;
  assert.ok(data.reply.includes('don\'t have that in the store\'s live records'), data.reply);
  assert.ok(!data.reply.includes('Direct answer'), data.reply);
  assert.equal(data.source, undefined);
  assert.equal((await pool()).usedCredits, 1, 'the fallback is an answered turn, charged once');
});

test('#243: a reply that contradicts the retrieved record is replaced, with no source label', async () => {
  const {add, chat, enableChat} = await setup(new FakeProvider('contradict'));
  await add(); await enableChat();
  const r = await chat({message: 'Is the F-150 still available?'});
  assert.equal(r.statusCode, 200, r.body);
  const data = JSON.parse(r.body).data;
  assert.ok(data.reply.includes('don\'t have that in the store\'s live records'), data.reply);
  assert.ok(!data.reply.includes('$32,995') && !data.reply.includes('10,000 miles'), data.reply);
  assert.equal(data.source, undefined);
});

test('#243: vehicle-page evidence does not ground a financing answer', async () => {
  const {add, chat, enableChat} = await setup(new FakeProvider('financing'));
  const v = await add(); await enableChat();
  const r = await chat({message: 'Can I finance this car?', vehicleId: v.id});
  assert.equal(r.statusCode, 200, r.body);
  const data = JSON.parse(r.body).data;
  assert.ok(data.reply.includes('don\'t have that in the store\'s live records'), data.reply);
  assert.ok(!data.reply.includes('5.9%') && !data.reply.includes('$399'), data.reply);
  assert.equal(data.source, undefined);
});

test('#243: store facts the settings do not contain are replaced, with no source label', async () => {
  const {add, chat, enableChat} = await setup(new FakeProvider('wrongstore'));
  await add(); await enableChat();
  const r = await chat({message: 'What hours are you open?'});
  assert.equal(r.statusCode, 200, r.body);
  const data = JSON.parse(r.body).data;
  assert.ok(data.reply.includes('don\'t have that in the store\'s live records'), data.reply);
  assert.ok(!data.reply.includes('Sunday') && !data.reply.includes('555-999-8888'), data.reply);
  assert.equal(data.source, undefined);
});

const rec = (stockNumber: string, priceCents: number, mileage: number, description = ''): PublicVehicleRecord =>
  ({id: stockNumber, stockNumber, name: 'Car', year: 2020, make: 'Ford', model: 'F-150', trim: '', price: `$${(priceCents / 100).toLocaleString('en-US')}`, priceCents, mileage, vin: '1HGCM82633A004352', photoCount: 0, description});

test('#326 validator: each price and mileage belongs to the vehicle in its clause', () => {
  const a = rec('A1', 2_000_000, 42000);
  const b = {...rec('B2', 3_000_000, 10000), vin: '1HGCM82633A004353'};
  const info = {storeName: 'Dealer A', phone: '', address: '', hours: '', about: ''};
  const grounded = (reply: string) => siteChatClaimsGrounded(reply, [a, b], info, false);
  assert.equal(grounded('Stock A1 is $30,000 and stock B2 is $20,000'), false);
  assert.equal(grounded('Stock A1 is $20,000 and stock B2 is $30,000'), true);
  assert.equal(grounded('Stock A1 is $20,000, stock B2 is $30,000.'), true);
  assert.equal(grounded('Stock A1 and stock B2 are $30,000.'), false);
  assert.equal(grounded('Stock A1 and stock B2 are available for $20,000 and $30,000.'), false);
  assert.equal(grounded('Stock A1 has 10k miles and stock B2 has 42,000 miles.'), false);
  assert.equal(grounded('Stock A1 has 42k miles and stock B2 has 10,000 miles.'), true);
  assert.equal(grounded(`VIN ${a.vin} is $20,000 with 10k miles; VIN ${b.vin} is $30,000 with 42k miles.`), false);
  assert.equal(grounded(`$20,000 for VIN ${a.vin}, $30,000 for VIN ${b.vin}.`), true);
  assert.equal(grounded('Stock A1 and stock B2 are available.'), true);
});

test('#364 validator: coordinated facts keep their vehicle, and a pronoun follow-on cannot borrow another vehicle\'s facts', () => {
  const a = rec('A1', 2_000_000, 42000);
  const b = {...rec('B2', 3_000_000, 10000), vin: '1HGCM82633A004353'};
  const info = {storeName: 'Dealer A', phone: '', address: '', hours: '', about: ''};
  const grounded = (reply: string) => siteChatClaimsGrounded(reply, [a, b], info, false);
  // The issue's correct comparison: "and has 42,000 miles" belongs to A1,
  // not to a nameless clause that can only fail.
  assert.equal(grounded('Stock A1 costs $20,000 and has 42,000 miles, and stock B2 costs $30,000.'), true);
  // The same shape with a wrong figure inside the coordinated facts fails.
  assert.equal(grounded('Stock A1 costs $20,000 and has 10,000 miles, and stock B2 costs $30,000.'), false);
  assert.equal(grounded('Stock A1 costs $30,000 and has 42,000 miles, and stock B2 costs $20,000.'), false);
  // A pronoun follow-on sentence is checked against the vehicle the
  // previous sentence singled out, not the whole pool.
  assert.equal(grounded('Stock A1 has 42,000 miles. It has 10,000 miles.'), false);
  assert.equal(grounded('Stock A1 has 42,000 miles. It costs $20,000.'), true);
  assert.equal(grounded('Stock B2 has 10,000 miles. It costs $20,000.'), false);
  // A follow-on with no pronoun keeps the pool check, and a pronoun after
  // a sentence that singled out no one vehicle fails conservatively.
  assert.equal(grounded('Stock A1 has 42,000 miles. Another one costs $30,000.'), true);
  assert.equal(grounded('Stock A1 and stock B2 are available. It has 42,000 miles.'), false);
  // Cold-review cases: fact-before-subject pairs joined by "and" keep
  // their own vehicles, a leading fact belongs to the subject that
  // follows it, a pronoun segment is not reassigned to a later subject,
  // commas do not break a joint subject, and a relative "that" is not a
  // reference back.
  assert.equal(grounded(`$20,000 for VIN ${a.vin} and $30,000 for VIN ${b.vin}.`), true);
  assert.equal(grounded(`$20,000 for VIN ${a.vin} and $20,000 for VIN ${b.vin}.`), false);
  assert.equal(grounded('At $30,000, stock A1 is a great deal.'), false);
  assert.equal(grounded('At $20,000, stock A1 is a great deal.'), true);
  assert.equal(grounded('Stock A1 costs $20,000. It has 10,000 miles and stock B2 costs $30,000.'), false);
  assert.equal(grounded('Stock A1 costs $20,000. It has 42,000 miles and stock B2 costs $30,000.'), true);
  assert.equal(grounded('Stock A1, as well as stock B2, costs $30,000.'), false);
  assert.equal(grounded('Available options: stock A1, stock B2. It has 10,000 miles.'), false);
  assert.equal(grounded('Stock A1 costs $20,000. Another car that costs $30,000 is available.'), true);
  // Second-review cases: a fact written before a subject-only claim
  // belongs to that subject, and an unnamed car a sentence singles out
  // by its facts becomes the subject a later pronoun refers to.
  assert.equal(grounded('Stock A1 costs $20,000, and at $20,000, stock B2 is a great deal.'), false);
  assert.equal(grounded('Stock A1 costs $20,000, and at $30,000, stock B2 is a great deal.'), true);
  assert.equal(grounded('Stock A1 costs $20,000. Another car costs $30,000. It has 42,000 miles.'), false);
  assert.equal(grounded('Stock A1 costs $20,000. Another car costs $30,000. It has 10,000 miles.'), true);
  // Third-review cases: a verb continuation keeps the active vehicle
  // even when a subject-only claim follows, a fronted phrase belongs to
  // the subject after it whether or not that subject carries its own
  // facts, an ambiguous pronoun is not rescued by a later subject, and
  // an unnamed car's coordinated facts must jointly match one car.
  assert.equal(grounded('Stock A1 costs $20,000 and has 10,000 miles, and stock B2 is available.'), false);
  assert.equal(grounded('Stock A1 costs $20,000 and has 42,000 miles, and stock B2 is available.'), true);
  assert.equal(grounded('At $30,000 and with 42,000 miles, stock A1 is a great deal.'), false);
  assert.equal(grounded('At $20,000 and with 42,000 miles, stock A1 is a great deal.'), true);
  assert.equal(grounded('Stock A1 costs $20,000, and at $20,000, stock B2 has 10,000 miles.'), false);
  assert.equal(grounded('Stock A1 and stock B2 are available. It has 10,000 miles, and stock B2 is in stock.'), false);
  assert.equal(grounded('Stock A1 costs $20,000. Another car costs $30,000 and has 42,000 miles.'), false);
  assert.equal(grounded('Stock A1 costs $20,000. Another car costs $30,000 and has 10,000 miles.'), true);
  // Fourth-review cases: a "with" phrase after a complete clause stays
  // with the active car, an in-sentence pronoun binds to that
  // sentence's own car, a contrast starts a fresh subject instead of
  // joining the pending one, a subject named in an "unlike" phrase is
  // only a mention, and a plural follow-on after an ambiguous pair
  // fails conservatively.
  assert.equal(grounded('Stock A1 costs $20,000, with 10,000 miles, and stock B2 costs $30,000.'), false);
  assert.equal(grounded('Stock A1 costs $20,000, with 42,000 miles, and stock B2 costs $30,000.'), true);
  assert.equal(grounded('Stock A1 costs $20,000. Another car costs $30,000 and it has 10,000 miles.'), true);
  assert.equal(grounded('Stock A1 costs $20,000. Another car costs $30,000 and it has 42,000 miles.'), false);
  assert.equal(grounded('Stock A1 is available, but stock B2 costs $30,000.'), true);
  assert.equal(grounded('Stock A1 costs $20,000. Unlike stock B2, it has 10,000 miles.'), false);
  assert.equal(grounded('Stock A1 costs $20,000. Unlike stock B2, it has 42,000 miles.'), true);
  assert.equal(grounded('Stock A1 and stock B2 are available. They have 10,000 miles each.'), false);
  // Fifth-review cases: a contrast continuation keeps the pending
  // subject, a fronted phrase in front of a pronoun hands its facts to
  // the pronoun's car, a "like" subject is only a comparison, and a
  // fronted stack holds all of its facts for the subject that follows.
  assert.equal(grounded('Stock A1 is available but has 42,000 miles.'), true);
  assert.equal(grounded('Stock A1 is available but has 10,000 miles.'), false);
  assert.equal(grounded('Stock A1 costs $20,000. At 10,000 miles, it is barely used.'), false);
  assert.equal(grounded('Stock A1 costs $20,000. At 42,000 miles, it is barely used.'), true);
  assert.equal(grounded('Stock A1 costs $20,000 and has 10,000 miles like stock B2.'), false);
  assert.equal(grounded('Stock A1 costs $20,000 and has 42,000 miles like stock B2.'), true);
  assert.equal(grounded('Stock A1 costs $20,000, and at $30,000 and with 42,000 miles, stock B2 is a great deal.'), false);
  assert.equal(grounded('Stock A1 costs $20,000, and at $30,000 and with 10,000 miles, stock B2 is a great deal.'), true);
  // Sixth-review cases: a pronoun inside a fronted stack hands its
  // facts back to the car they continue, "this car" is a reference back
  // rather than a new car, an "unlike" mention does not block the
  // unnamed car's implied subject, a plural follow-on must hold for
  // every car it covers, "just as" is a comparison mention, and two
  // unnamed cars in one sentence are grounded car by car.
  assert.equal(grounded('Stock A1 costs $20,000, and at 10,000 miles it is barely used, while stock B2 costs $30,000.'), false);
  assert.equal(grounded('Stock A1 costs $20,000, and at 42,000 miles it is barely used, while stock B2 costs $30,000.'), true);
  assert.equal(grounded('Stock A1 costs $20,000. At 10,000 miles, this car costs $30,000.'), false);
  assert.equal(grounded('Stock A1 costs $20,000. Another car costs $30,000, unlike stock A1. It has 42,000 miles.'), false);
  assert.equal(grounded('Stock A1 costs $20,000. Another car costs $30,000, unlike stock A1. It has 10,000 miles.'), true);
  assert.equal(grounded('Stock A1 costs $20,000 and stock B2 costs $30,000. They both have 10,000 miles.'), false);
  assert.equal(grounded('Stock A1 costs $20,000. It has 10,000 miles just as stock B2 does.'), false);
  assert.equal(grounded('Stock A1 costs $20,000. It has 42,000 miles just as stock B2 does.'), true);
  assert.equal(grounded('One car costs $20,000 and another costs $30,000.'), true);
  assert.equal(grounded('One car costs $20,000 and another costs $20,000.'), false);
  // Seventh-review cases: a subject-only claim after a fronted stack
  // does not crash the check, "listed as" names a car rather than
  // comparing it, "compared with" is a comparison mention, an
  // "another car" clause after a pronoun sentence is grounded on its
  // own car, and "they both" must hold for every car named so far —
  // in the same sentence or an earlier one.
  assert.equal(grounded('Stock A1 costs $20,000. At $30,000, stock B2, with 10,000 miles, is a great deal.'), true);
  assert.equal(grounded('Stock A1 costs $20,000. At $20,000, stock B2, with 10,000 miles, is a great deal.'), false);
  assert.equal(grounded('The car listed as stock A1 costs $30,000.'), false);
  assert.equal(grounded('The car listed as stock A1 costs $20,000.'), true);
  assert.equal(grounded('Stock A1 costs $20,000 and has 10,000 miles compared with stock B2.'), false);
  assert.equal(grounded('Stock A1 costs $20,000 and has 42,000 miles compared with stock B2.'), true);
  assert.equal(grounded('Stock A1 costs $20,000. It has 42,000 miles and another car costs $30,000.'), true);
  assert.equal(grounded('Stock A1 costs $20,000 and stock B2 costs $30,000, and they both have 10,000 miles.'), false);
  assert.equal(grounded('Stock A1 costs $20,000, and at 10,000 miles it is barely used, while stock B2 is available.'), false);
  assert.equal(grounded('Stock A1 costs $20,000 and stock B2 is available. They both have 10,000 miles.'), false);
  // Eighth-review cases: a segment-leading subject after "like" is
  // still a subject, an open "another car" group keeps its facts, a
  // plural segment binds to every subject in play (named, pending, or
  // carried in by a pronoun), bare "both" is plural, and a pronoun
  // after an ambiguous pair fails instead of borrowing the next
  // subject.
  assert.equal(grounded('If you like stock A1, it costs $30,000.'), false);
  assert.equal(grounded('If you like stock A1, it costs $20,000.'), true);
  assert.equal(grounded('Stock A1 costs $20,000 and another car costs $30,000 and has 42,000 miles.'), false);
  assert.equal(grounded('Stock A1 costs $20,000 and another car costs $30,000 and has 10,000 miles.'), true);
  assert.equal(grounded('Stock A1 costs $20,000 and stock B2 is available, and they both have 10,000 miles.'), false);
  assert.equal(grounded('Stock A1 costs $20,000 and stock B2 costs $30,000, and both have 10,000 miles.'), false);
  assert.equal(grounded('Stock A1 costs $20,000. It has 42,000 miles and stock B2 costs $30,000. They both have 10,000 miles.'), false);
  assert.equal(grounded('Stock A1 and stock B2 are available. At 10,000 miles it is barely used, while stock B2 costs $30,000.'), false);
  // Ninth-review cases: an unnamed car resolved from its facts joins
  // the follow-on subject set, a plural segment while an unnamed car
  // is open is checked against every subject in play, a bare "Both"
  // follow-on binds to the pair, and "the same mileage as" is a
  // comparison phrase.
  assert.equal(grounded('Stock A1 costs $20,000 and another car costs $30,000. They both have 42,000 miles.'), false);
  assert.equal(grounded('Stock A1 costs $20,000 and another car costs $30,000 and they both have 10,000 miles.'), false);
  assert.equal(grounded('Stock A1 and stock B2 are available. Both have 10,000 miles.'), false);
  assert.equal(grounded('Stock A1 costs $20,000. It has 10,000 miles — the same mileage as stock B2.'), false);
  assert.equal(grounded('Stock A1 costs $20,000. It has 42,000 miles — the same mileage as stock B2.'), true);
  // Tenth-review cases: a pronoun anywhere inside a held stack
  // reclaims it, a contrast-displaced subject stays in the sentence's
  // subject set, "exactly as" is a comparison, and a plural follow-on
  // over identical cars validates each fact against both.
  assert.equal(grounded('Stock A1 costs $20,000, and at 10,000 miles it costs $30,000, while stock B2 costs $30,000.'), false);
  assert.equal(grounded('Stock A1 is available, but stock B2 costs $30,000. They both have 10,000 miles.'), false);
  assert.equal(grounded('Stock A1 costs $20,000 and has 10,000 miles — exactly as stock B2 does.'), false);
  assert.equal(grounded('Stock A1 costs $20,000 and has 42,000 miles — exactly as stock B2 does.'), true);
  const twin = {...rec('B2', 2_000_000, 42000), vin: '1HGCM82633A004353'};
  assert.equal(siteChatClaimsGrounded('Stock A1 and stock B2 are available. They both cost $20,000 and have 42,000 miles.', [a, twin], info, false), true);
  assert.equal(siteChatClaimsGrounded('Stock A1 and stock B2 are available. They both cost $20,000 and have 10,000 miles.', [a, twin], info, false), false);
  // Eleventh-review cases: plural scope persists across a plural
  // segment's coordinated facts, a singular pronoun after two
  // committed subjects is ambiguous, "each" is a plural follow-on, a
  // plain "as" after facts is a comparison, and "one of them" is
  // existential.
  const a10 = rec('A1', 2_000_000, 10000);
  assert.equal(siteChatClaimsGrounded('Stock A1 costs $20,000 and stock B2 costs $30,000, and both have 10,000 miles and cost $30,000.', [a10, b], info, false), false);
  assert.equal(siteChatClaimsGrounded('Stock A1 costs $20,000 and stock B2 costs $30,000, and both have 10,000 miles and cost $20,000.', [a10, twin], info, false), false);
  assert.equal(grounded('Stock A1 costs $20,000 and stock B2 costs $30,000, and it has 10,000 miles.'), false);
  assert.equal(grounded('Stock A1 and stock B2 are available. Each has 10,000 miles.'), false);
  assert.equal(grounded('Stock A1 costs $20,000. It has 10,000 miles as stock B2 does.'), false);
  assert.equal(grounded('Stock A1 costs $20,000. It has 42,000 miles as stock B2 does.'), true);
  assert.equal(grounded('Stock A1 costs $20,000, and stock B2 costs $30,000. One of them costs $20,000.'), true);
  assert.equal(grounded('Stock A1 costs $20,000, and stock B2 costs $30,000. One of them costs $42,000.'), false);
  // Twelfth-review cases: "as does" is a comparison, a pronoun subject
  // joins a plural segment's set, a contrast subject after a fronted
  // stack leaves the stack with the car it described, "for $…" fronts
  // a price for the next subject, an existential scope narrows across
  // segments, and range endpoints are pool claims, not one car's.
  assert.equal(grounded('Stock A1 costs $20,000. It has 10,000 miles as does stock B2.'), false);
  assert.equal(grounded('Stock A1 costs $20,000. It has 42,000 miles as does stock B2.'), true);
  assert.equal(grounded('Stock A1 costs $20,000. It and stock B2 both have 10,000 miles.'), false);
  assert.equal(grounded('Stock A1 costs $20,000, and at 10,000 miles looks almost new, while stock B2 costs $30,000.'), false);
  assert.equal(grounded('Stock A1 costs $20,000, and at 42,000 miles looks almost new, while stock B2 costs $30,000.'), true);
  assert.equal(grounded('Stock A1 costs $20,000, and for $20,000, stock B2 is a great deal.'), false);
  assert.equal(grounded('Stock A1 costs $20,000, and for $30,000, stock B2 is a great deal.'), true);
  assert.equal(siteChatClaimsGrounded('Stock A1 and stock B2 are available. One of them has 10,000 miles and costs $20,000.', [a10, b], info, false), true);
  assert.equal(grounded('Prices range from $20,000 to $30,000.'), true);
  assert.equal(grounded('Prices range from $20,000 to $40,000.'), false);
  // Thirteenth-review cases: a trailing VIN claim must be the active
  // car's own, a conjunction-led "with" phrase fronts for the next
  // subject, "another one" opens its own group, a conjoined pronoun
  // subject shares its facts with both cars, and a plural follow-on
  // binds to every car the reply has singled out so far.
  assert.equal(grounded(`Stock A1 costs $20,000 and has VIN ${b.vin}.`), false);
  assert.equal(grounded(`Stock A1 costs $20,000 and has VIN ${a.vin}.`), true);
  assert.equal(grounded('Stock A1 costs $20,000, and with 42,000 miles, stock B2 costs $30,000.'), false);
  assert.equal(grounded('Stock A1 costs $20,000, and with 10,000 miles, stock B2 costs $30,000.'), true);
  assert.equal(grounded('Stock A1 costs $20,000. It has 42,000 miles and another one costs $30,000.'), true);
  assert.equal(grounded('Stock A1 costs $20,000. It and stock B2 have 10,000 miles.'), false);
  assert.equal(grounded('Stock A1 costs $20,000. Stock B2 is $30,000. Both have 10,000 miles.'), false);
  assert.equal(siteChatClaimsGrounded('Stock A1 is $20,000 and another car costs $30,000 and they both have 10,000 miles and cost $30,000.', [a10, b], info, false), false);
  // Fourteenth-review cases: a joint subject's later facts stay
  // joint, possessive identity claims must name their own car, a
  // plural follow-on binds to the widest set mentioned, a fronted
  // stack closed by a bare pronoun over two subjects is ambiguous, an
  // adverbial "both" does not import a referent, and pool listings
  // resolve per fact.
  const b20 = {...rec('B2', 2_000_000, 10000), vin: '1HGCM82633A004353'};
  assert.equal(siteChatClaimsGrounded('Stock A1 and stock B2 cost $20,000 and have 10,000 miles.', [a, b20], info, false), false);
  assert.equal(siteChatClaimsGrounded('Stock A1 and stock B2 cost $20,000 and have 42,000 miles.', [twin, b20], info, false), false);
  assert.equal(grounded('Stock A1 costs $20,000 and its stock number is B2.'), false);
  assert.equal(grounded('Stock A1 costs $20,000 and its stock number is A1.'), true);
  assert.equal(grounded(`Stock A1 costs $20,000. Its VIN is ${b.vin}.`), false);
  assert.equal(grounded(`Stock A1 costs $20,000. Its VIN is ${a.vin}.`), true);
  assert.equal(grounded('Stock A1 costs $20,000. Stock B2 costs $30,000 and both have 10,000 miles.'), false);
  assert.equal(grounded('Stock A1 has 42,000 miles, and stock B2 has 10,000 miles, and at $30,000 it is a bargain.'), false);
  assert.equal(grounded('Stock A1 costs $20,000. Stock B2 both costs $30,000 and has 10,000 miles.'), true);
  assert.equal(grounded('We have cars priced at $20,000 and $30,000.'), true);
  assert.equal(grounded('We have cars priced at $20,000 and $40,000.'), false);
  // Fifteenth-review cases: identity predicates without a possessive,
  // a comparison mention cannot capture the facts before it, a
  // conjoined pronoun can refer to this sentence's other subject, and
  // each "one at $…" is a car of its own.
  assert.equal(grounded('Stock A1 costs $20,000 and has stock number B2.'), false);
  assert.equal(grounded('Stock A1 costs $20,000 and has stock number A1.'), true);
  assert.equal(grounded(`Stock A1 costs $20,000. It has VIN ${b.vin}.`), false);
  assert.equal(grounded(`Stock A1 costs $20,000. It has VIN ${a.vin}.`), true);
  assert.equal(grounded('Stock A1 costs $20,000. It has 10,000 miles just like our stock B2.'), false);
  assert.equal(siteChatClaimsGrounded('Stock A1 costs $20,000. It has 10,000 miles just like our stock B2.', [a10, b], info, false), true);
  assert.equal(grounded('Stock A1 costs $20,000 and stock B2 costs $30,000. It and stock B2 have 10,000 miles.'), false);
  assert.equal(grounded('We have one at $20,000 and one at $30,000.'), true);
  assert.equal(grounded('We have one at $20,000 and one at $40,000.'), false);
  // Sixteenth-review cases: "listed as" is an identity claim, not a
  // comparison; a sentence-leading "like" clause names its own topic
  // even across sentences; an identity predicate binds in a mixed
  // segment and is ambiguous over a set; a verb continuation keeps a
  // fronted stack with its subject; "the same as" is a comparison
  // lead; and an existential can draw on the reply's mentioned set.
  assert.equal(grounded('The $30,000 car is listed as stock A1.'), false);
  assert.equal(grounded('The $20,000 car is listed as stock A1.'), true);
  assert.equal(grounded('Stock A1 costs $20,000. If you like stock B2, it has 42,000 miles.'), false);
  assert.equal(grounded(`Stock A1 costs $20,000. Its VIN is ${b.vin} (10,000 miles).`), false);
  assert.equal(grounded('Stock A1 and stock B2 are available. Its VIN is 1HGCM82633A004353.'), false);
  assert.equal(grounded('Stock A1 costs $20,000 and at 10,000 miles is barely used, and stock B2 costs $30,000.'), false);
  assert.equal(grounded('Stock A1 costs $20,000 and has 10,000 miles — the same as our stock B2.'), false);
  assert.equal(siteChatClaimsGrounded('Stock A1 costs $20,000 and has 42,000 miles — the same as our stock B2.', [a, twin], info, false), true);
  assert.equal(grounded('Stock A1 costs $20,000. Stock B2 has 10,000 miles. One of them costs $30,000.'), true);
  assert.equal(grounded('Stock A1 costs $20,000. Stock B2 has 10,000 miles. One of them costs $40,000.'), false);
  // Seventeenth-review cases: "compared with our" is a comparison
  // lead, "listed as stock" is an identity predicate, a pending
  // subject joins the plural set, an ambiguous possessive fails in a
  // mixed segment too, and each "a $… car" is a car of its own.
  assert.equal(grounded('Stock A1 costs $20,000. It has 10,000 miles compared with our stock B2.'), false);
  assert.equal(grounded('Stock A1 costs $20,000 and is listed as stock B2.'), false);
  assert.equal(grounded('Stock A1 costs $20,000. Stock B2 is available, and they both have 10,000 miles.'), false);
  assert.equal(grounded(`Stock A1 and stock B2 are available. Its VIN is ${b.vin} (10,000 miles).`), false);
  assert.equal(grounded('We have a $20,000 car and a $30,000 car.'), true);
  assert.equal(grounded('We have a $20,000 car and a $40,000 car.'), false);
});

test('#243 validator: claims bind to the named vehicle, substrings do not ground, closed days invert', () => {
  const a = rec('A1', 2_000_000, 42000), b = rec('B2', 3_000_000, 10000, '15% window tint');
  const info = {storeName: 'Dealer A', phone: '555-123-4567', address: '', hours: 'Mon–Sat 9–6', about: ''};
  assert.equal(siteChatClaimsGrounded('Stock A1 costs $30,000.', [a, b], info, false), false, 'one car cannot ground another car\'s price');
  assert.equal(siteChatClaimsGrounded('Stock A1 costs $20,000 with 42,000 miles.', [a, b], info, false), true);
  assert.equal(siteChatClaimsGrounded('It has 42k miles.', [a], info, false), true);
  assert.equal(siteChatClaimsGrounded('It costs $32.', [rec('A1', 3_299_500, 1)], info, false), false, '$32 must not ride on $32,995');
  assert.equal(siteChatClaimsGrounded('Finance it at 5% APR.', [b], info, false), false, '5% must not ride on the 15% in a description');
  assert.equal(siteChatClaimsGrounded('We are closed on Sunday.', [a], info, true), true);
  assert.equal(siteChatClaimsGrounded('We are closed on Monday.', [a], info, true), false);
  assert.equal(siteChatClaimsGrounded('Call 5551234567 for details.', [a], info, true), true, 'a bare 10-digit phone is still a phone claim');
  assert.equal(siteChatClaimsGrounded('Call 5551234567 for details.', [a], info, false), false, 'vehicle evidence does not ground a phone number');
  assert.equal(siteChatClaimsGrounded('Would a callback at 3pm work for you?', [a], info, false), true, 'a callback time is the shopper\'s choice, not a store claim');
});

test('#287 validator: structured fields win over free text, and day/time validate together', () => {
  const info = {storeName: 'Dealer A', phone: '555-123-4567', address: '', hours: 'Mon–Sat 9–6, Sunday closed', about: ''};
  // A stale figure in the listing description cannot certify itself: the
  // structured price and mileage decide alone.
  const stale = rec('A1', 2_000_000, 42000, 'Was $18,000 last month, only 30,000 miles then');
  assert.equal(siteChatClaimsGrounded('It costs $18,000.', [stale], info, false), false, 'the description\'s $18,000 must not override the live $20,000');
  assert.equal(siteChatClaimsGrounded('It has 30,000 miles.', [stale], info, false), false, 'the description\'s mileage must not override the live mileage');
  assert.equal(siteChatClaimsGrounded('It costs $20,000 with 42,000 miles.', [stale], info, false), true, 'the correct structured figures still ground');
  // A day the hours text names as closed is a closed day, not an open one.
  assert.equal(siteChatClaimsGrounded('We are open on Sunday.', [stale], info, true), false);
  assert.equal(siteChatClaimsGrounded('We are closed on Sunday.', [stale], info, true), true);
  assert.equal(siteChatClaimsGrounded('We are open on Saturday.', [stale], info, true), true);
  // A time claimed for a day must be that day's own time.
  const split = {...info, hours: 'Mon–Fri 9–6, Sat 10–4'};
  assert.equal(siteChatClaimsGrounded('We are open Saturday until 6pm.', [stale], split, true), false, 'Saturday closes at 4, not 6');
  assert.equal(siteChatClaimsGrounded('We are open Saturday until 4pm.', [stale], split, true), true);
  assert.equal(siteChatClaimsGrounded('We are open Monday until 6pm.', [stale], split, true), true);
  // Hours that cannot be parsed into a schedule ground no day claim.
  const vague = {...info, hours: 'Call us for our hours'};
  assert.equal(siteChatClaimsGrounded('We are open on Monday.', [stale], vague, true), false);
  assert.equal(siteChatClaimsGrounded('We are open until 6pm.', [stale], vague, true), false);
  // A phone number grounds only from the store's phone field, not free text.
  const aboutPhone = {...info, about: 'Call our friends at 555-999-8888'};
  assert.equal(siteChatClaimsGrounded('Call 555-999-8888 for details.', [stale], aboutPhone, true), false);
  assert.equal(siteChatClaimsGrounded('Call 555-123-4567 for details.', [stale], aboutPhone, true), true);
});

const hoursGrounded = (reply: string, hours = 'Mon–Fri 9–6, Sat 9–4') =>
  siteChatClaimsGrounded(reply, [], {storeName: 'Dealer A', phone: '', address: '', hours, about: ''}, true);

test('#327: opening and closing claims require the correct endpoint and meridiem', () => {
  assert.equal(hoursGrounded('We open at 4pm on Saturday.'), false);
  assert.equal(hoursGrounded('We open at 9am on Saturday.'), true);
  assert.equal(hoursGrounded('We close at 4pm on Saturday.'), true);
  assert.equal(hoursGrounded('We close at 9am on Saturday.'), false);
  assert.equal(hoursGrounded('The store opens at 9pm Saturday.'), false);
  assert.equal(hoursGrounded('Opening at 4pm Saturday.'), false);
  assert.equal(hoursGrounded('The store closes at 4am Saturday.'), false);
  assert.equal(hoursGrounded('Closing at 9am Saturday.'), false);
  assert.equal(hoursGrounded('We are open until 9am Saturday.'), false);
  assert.equal(hoursGrounded('We are open til 4pm Saturday.'), true);
  assert.equal(hoursGrounded('We are open til 9am Saturday.'), false);
  assert.equal(hoursGrounded('We open at 4pm.'), false);
  assert.equal(hoursGrounded('We close at 6pm.'), true);
});

test('#327: ranges match one complete interval in order', () => {
  assert.equal(hoursGrounded('Saturday hours are 9am to 4pm.'), true);
  assert.equal(hoursGrounded('Saturday hours are 4pm to 9am.'), false);
  assert.equal(hoursGrounded('Saturday 9–4.'), true);
  assert.equal(hoursGrounded('Saturday 4–9.'), false);
  assert.equal(hoursGrounded('9–4'), true);
  assert.equal(hoursGrounded('4–9'), false);
  assert.equal(hoursGrounded('Saturday 9–6.'), false);
  assert.equal(hoursGrounded('Hours are 9am to 4pm.', 'Mon 9–6, Sat 10–4'), false);
  assert.equal(hoursGrounded('Saturday 1pm to 5:30pm.', 'Sat 1pm–5:30pm'), true);
  assert.equal(hoursGrounded('We close at 4pm Saturday.', 'Daily 9–4'), true);
});

test('#327: times stay with their own days, including shared subjects and trailing days', () => {
  assert.equal(hoursGrounded('We open at 9am and close at 6pm on Saturday.'), false);
  assert.equal(hoursGrounded('We open at 9am and close at 4pm on Saturday.'), true);
  assert.equal(hoursGrounded('Monday we close at 6pm and Saturday we close at 4pm.'), true);
  assert.equal(hoursGrounded('Monday we open at 9am and close at 6pm, Saturday we open at 9am and close at 4pm.'), true);
  assert.equal(hoursGrounded('Monday we close at 4pm and Saturday we close at 6pm.'), false);
  assert.equal(hoursGrounded('We close at 4pm on Monday and at 6pm on Saturday.'), false);
  assert.equal(hoursGrounded('Monday and Saturday we close at 6pm.'), false);
  assert.equal(hoursGrounded('Saturday at 4pm.'), true);
  assert.equal(hoursGrounded('Saturday at 6pm.'), false);
  assert.equal(hoursGrounded('Monday at 4pm, Saturday at 6pm.'), false);
});

test('#363: a role binds across an intervening day expression', () => {
  assert.equal(hoursGrounded('We close Saturday at 9am.'), false);
  assert.equal(hoursGrounded('Saturday we open 4pm.'), false);
  assert.equal(hoursGrounded('We close Saturday at 4pm.'), true);
  assert.equal(hoursGrounded('Saturday we open 9am.'), true);
  assert.equal(hoursGrounded('We close on Saturday at 9am.'), false);
  assert.equal(hoursGrounded('On Saturday we open at 9am.'), true);
});

test('#363: claimed weekday ranges validate against every day in the range', () => {
  const splitWeek = 'Mon–Tue 9–6, Wed 9–4, Thu–Fri 9–6';
  assert.equal(hoursGrounded('We close at 6pm Monday-Friday.', splitWeek), false);
  assert.equal(hoursGrounded('We close at 6pm Monday-Tuesday.', splitWeek), true);
  assert.equal(hoursGrounded('We close at 6pm Monday-Friday.'), true);
  assert.equal(hoursGrounded('We open at 9am Monday-Friday.'), true);
  // A wrapped range is checked against its mid-range days too.
  const wrapped = 'Fri 9–5, Sat 9–8, Sun–Mon 9–5';
  assert.equal(hoursGrounded('We close at 5pm Friday-Monday.', wrapped), false);
  assert.equal(hoursGrounded('We close at 5pm Friday-Monday.', 'Fri–Mon 9–5, Tue–Thu 9–6'), true);
});

test('#363: a role word that cannot bind to its time fails conservatively', () => {
  assert.equal(hoursGrounded('Saturday 9am is our closing time.'), false);
  assert.equal(hoursGrounded('9am is when we close on Saturday.'), false);
  assert.equal(hoursGrounded('Saturday at 9am.'), true);
});

test('#327: ambiguous hours retain plain time evidence only', () => {
  for (const hours of ['Sat 9–12, 1–5', 'Sat 9am, noon, 1pm, 5pm', 'Sat 9–12, Sat 1–5']) {
    assert.equal(hoursGrounded('We open at 9am Saturday.', hours), false);
    assert.equal(hoursGrounded('We close at 5pm Saturday.', hours), false);
    assert.equal(hoursGrounded('Saturday hours are 9–5.', hours), false);
    assert.equal(hoursGrounded('Saturday at 1pm.', hours), true);
  }
  assert.equal(hoursGrounded('We open at 9am.', 'Call for hours'), false);
});

test('gateway routes both chat endpoints publicly, and the tenant-wide chat cap holds across visitors and environments', async () => {
  const {repositories, handler, newHandler, add, chat, enableChat} = await setup(new FakeProvider('direct'));
  await add(); await enableChat();
  // Four active members pool 300 credits, so the rate cap — not the pool —
  // is what stops the 201st turn.
  for (const id of ['s1', 's2', 's3']) await repositories.forTenant('A').saveMember({id, name: id, email: `${id}@example.com`}, {tenantId: 'A', userId: id, role: 'staff', active: true, version: 1}, 0, {id: `${id}-event`, tenantId: 'A', actorId: 'admin', aggregateId: id, aggregateVersion: 1, type: 'user.added', occurredAt: start.toISOString(), deliveryStatus: 'pending'});
  const gateway = gatewayHandler(handler, 'issuer', 'audience');
  const viaGateway = await gateway({rawPath: '/public/A/site/chat', body: JSON.stringify({message: 'Hello'}), requestContext: {http: {method: 'POST', sourceIp: 'gateway'}}});
  assert.equal(viaGateway.statusCode, 200, viaGateway.body);
  const otherHandler = newHandler();
  const otherChat = (ip: string) => otherHandler({path: '/public/A/site/chat', method: 'POST', body: JSON.stringify({message: 'Hello'}), sourceIp: ip});
  for (let i = 0; i < 199; i++) {
    const ip = `visitor-${i}`;
    assert.equal((await (i % 2 ? chat({message: 'Hello'}, 'A', ip) : otherChat(ip))).statusCode, 200);
  }
  assert.equal((await chat({message: 'Hello'}, 'A', 'one-more-visitor')).statusCode, 429);
});

test('unconfigured provider hides the chat even with the toggle on; chat turns are rate limited per visitor', async () => {
  const bare = await setup(new FakeProvider());
  const repositories = bare.repositories;
  const handler = createHandler(repositories, {decode: async () => {throw new Error('Offline only');}}, () => start);
  const admin = (path: string, method = 'GET', body?: unknown) => handler({path, method, claims: {sub: 'admin', 'custom:tenant_id': 'A', iss: '', aud: '', exp: 0, token_use: 'id'}, body: JSON.stringify(body)});
  const d = JSON.parse((await admin('/settings/website')).body).data; delete d.siteUrl;
  await admin('/settings/website', 'PUT', {...d, chatEnabled: true});
  const home = await handler({path: '/public/A/site/', method: 'GET'});
  assert.ok(!home.body.includes('id="chat-launcher"'));
  assert.equal((await handler({path: '/public/A/site/chat', method: 'POST', body: JSON.stringify({message: 'Hi'})})).statusCode, 404);

  const {add, chat, enableChat} = await setup(new FakeProvider('direct'));
  await add(); await enableChat();
  for (let i = 0; i < 20; i++) assert.equal((await chat({message: 'Hello'})).statusCode, 200);
  assert.equal((await chat({message: 'Hello'})).statusCode, 429);
  assert.equal((await chat({message: 'Hello'}, 'A', 'someone-else')).statusCode, 200);
});

test('#325: unconfirmed delivery withholds the reply and releases the charge', async () => {
  const provider = new FakeProvider('direct');
  const {repositories, pool} = await setup(provider);
  const repo = repositories.forTenant('A');
  const meter = await siteChatMeterFor(repo, start, {provider, seedLocalPlan: true}, 'A');
  assert.ok(meter);
  const append = repo.appendAssistantLedger;
  repo.appendAssistantLedger = async row => {
    if (row.action === 'website-chat-answer-delivered') throw Error('delivery unavailable');
    await append(row);
  };
  await assert.rejects(runSiteChat({
    repo, provider, meter, tenantId: 'A', info: {storeName: 'Dealer A', phone: '', address: '', hours: '', about: ''},
    photoBase: '', history: [], message: 'Hello',
  }), (error: unknown) => error instanceof ApiError && error.status === 502);
  assert.equal((await pool()).usedCredits, 0);
  assert.deepEqual(await repo.pendingAssistantReservations(), []);
});

test('site chat shrinks provider timeouts as the work deadline approaches and refunds on expiry', async () => {
  let clock = 0;
  const timeouts: number[] = [];
  const workBudget = SITE_CHAT_TURN_BUDGET_MS - ASSISTANT_SETTLEMENT_RESERVE_MS;
  const provider: AssistantProvider = {
    configured: true,
    lastUsage: {...zeroUsage, inputTokens: 1},
    async converse(_messages, _tools, options) {
      const remaining = workBudget - clock;
      assert.ok(options?.timeoutMs && options.timeoutMs <= remaining);
      timeouts.push(options.timeoutMs);
      clock += timeouts.length === 1 ? 15_000 : timeouts.length === 2 ? 16_000 : 10_000;
      return {role: 'assistant', content: [{toolUse: {toolUseId: `call-${timeouts.length}`, name: 'store_info', input: {}}}]};
    },
  };
  const {repositories, pool} = await setup(provider);
  const repo = repositories.forTenant('A');
  const meter = await siteChatMeterFor(repo, start, {provider, seedLocalPlan: true}, 'A');
  assert.ok(meter);
  await assert.rejects(runSiteChat({
    repo, provider, meter, tenantId: 'A', info: {storeName: 'Dealer A', phone: '', address: '', hours: '', about: ''},
    photoBase: '', history: [], message: 'Hours?', now: () => clock,
  }), (error: unknown) => error instanceof ApiError && error.status === 502);
  assert.deepEqual(timeouts, [15_000, 15_000, 9_000]);
  const result = await pool();
  assert.equal(result.usedCredits, 0);
  const rows = await repo.assistantLedger(result.cycleStart);
  assert.equal(rows.filter(row => row.actionClass === 'refund').length, 1);
  assert.equal(rows.reduce((total, row) => total + row.inputTokens, 0), 3);
});

test('#249: usage a round reports before it fails is still recorded, exactly once', async () => {
  // Round 1 answers with a tool call and reports usage through onUsage.
  // Round 2 reports its usage through onUsage and then throws — the real
  // provider does this when it returns an empty message after a billed call.
  // The failed turn stays free for the dealer, but the operator's usage
  // ledger must carry both rounds, not just the first.
  const round1 = {inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1};
  const round2 = {inputTokens: 20, outputTokens: 7, cacheReadTokens: 3, cacheWriteTokens: 4};
  let calls = 0;
  const provider: AssistantProvider = {
    configured: true,
    lastUsage: {...zeroUsage},
    async converse(_messages, _tools, options) {
      calls++;
      if (calls === 1) {
        options?.onUsage?.(round1);
        return {role: 'assistant', content: [{toolUse: {toolUseId: 't1', name: 'search_inventory', input: {query: 'F-150'}}}]};
      }
      options?.onUsage?.(round2);
      throw new Error('provider returned an empty message');
    },
  };
  const {repositories, add, chat, enableChat, pool} = await setup(provider);
  await add(); await enableChat();
  const r = await chat({message: 'Is the F-150 available?'});
  assert.equal(r.statusCode, 502, r.body);
  assert.equal(calls, 2);
  const result = await pool();
  assert.equal(result.usedCredits, 0, 'a failed turn is free for the dealer');
  const rows = await repositories.forTenant('A').assistantLedger(result.cycleStart);
  const usageRows = rows.filter(row => row.action === 'provider-usage');
  assert.equal(usageRows.length, 1);
  for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const)
    assert.equal(usageRows[0][key], round1[key] + round2[key], key);
});
