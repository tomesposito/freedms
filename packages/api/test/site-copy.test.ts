import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DescriptionProgress, VehicleInput } from '@freedms/shared';
import { MemoryRepositories } from '../src/memory.js';
import { createHandler } from '../src/handler.js';
import type { AssistantProvider } from '../src/assistant-provider.js';
import { groundingFlags, cityOf, stateOf, draftClaim, vehicleCopyFacts, vehicleFactsHash } from '../src/site-copy.js';
import type { CopyDraft } from '@freedms/shared';

const batchPath = '/settings/website-copy/draft-batch';
const start = new Date('2026-12-05T12:00:00Z');
const input: VehicleInput = {stockNumber: 'A1', vin: '1HGCM82633A004352', year: 2020, make: 'Ford', model: 'F-150', trim: 'XLT', mileage: 62410, status: 'available', listPrice: 3199500, cost: 1111000, reconCosts: [], dateStocked: '2026-11-01', location: 'Lot', notes: 'Private notes never in facts'};

function provider(text: string | Error): AssistantProvider {
  return {configured: true, converse: async () => {
    if (text instanceof Error) throw text;
    return {role: 'assistant', content: [{text}]};
  }};
}

async function setup(p: AssistantProvider | undefined, seed = true, clock = () => start) {
  const repositories = new MemoryRepositories();
  for (const id of ['A', 'B']) await repositories.forTenant(id).provision({id, name: `Dealer ${id}`, address: `412 W Main St, Rockford, IL`, phone: '555-123-4567', createdAt: start.toISOString()}, {id: 'admin', name: 'Owner'}, {tenantId: id, userId: 'admin', role: 'admin', active: true}, {id: `provision-${id}`, tenantId: id, actorId: 'admin', aggregateId: id, aggregateVersion: 1, type: 'tenant.created', occurredAt: start.toISOString(), deliveryStatus: 'pending'});
  const handler = createHandler(repositories, {decode: async () => {throw new Error('Offline only');}}, clock, undefined, undefined, undefined, undefined, {assistantProvider: p, assistantSeedLocalPlan: seed});
  const admin = (path: string, method = 'GET', body?: unknown, tenant = 'A', query?: Record<string, string>) => handler({path, method, query, claims: {sub: 'admin', 'custom:tenant_id': tenant, iss: '', aud: '', exp: 0, token_use: 'id'}, body: body === undefined ? undefined : JSON.stringify(body)});
  const add = async (changes: Partial<VehicleInput> = {}, tenant = 'A') => {const r = await admin('/vehicles', 'POST', {...input, ...changes}, tenant); assert.equal(r.statusCode, 201, r.body); return JSON.parse(r.body).data;};
  const get = (suffix = '/', tenant = 'A') => handler({path: `/public/${tenant}/site${suffix}`, method: 'GET'});
  const copy = (tenant = 'A') => admin('/settings/website-copy', 'GET', undefined, tenant).then(r => JSON.parse(r.body).data);
  const pool = (tenant = 'A') => admin('/assistant/pool', 'GET', undefined, tenant).then(r => JSON.parse(r.body).data);
  const step = async (batchId: string, vehicleIds?: string[]): Promise<DescriptionProgress> => {
    const r = await admin(batchPath, 'POST', {batchId, vehicleIds});
    assert.ok([200, 201].includes(r.statusCode), r.body);
    return JSON.parse(r.body).data;
  };
  return {repositories, handler, admin, add, get, copy, pool, step};
}

test('draft, approve and publish: hero slot renders, one credit charged, fallback is byte-identical before approval', async () => {
  const {add, get, admin, copy, pool} = await setup(provider('Used cars in Rockford.\nWe have 2 vehicles on the lot today, Ford and Honda, at Dealer A.'));
  await add(); await add({stockNumber: 'A2', vin: '1HGCM82633A004353', make: 'Honda', model: 'Accord'});
  const before = (await get('/')).body;
  // The no-slot fallback is the exact built-in literal, on home and About.
  assert.ok(before.includes('<h1>Used cars, priced plainly.</h1><p>Every car on this page is on our lot today, at the price shown.'));
  assert.ok((await get('/about')).body.includes('Welcome to Dealer A. Browse our current inventory and contact us to learn more or plan a visit.'));
  const drafted = await admin('/settings/website-copy/draft', 'POST', {slot: 'home-hero'});
  assert.equal(drafted.statusCode, 201, drafted.body);
  const draft = JSON.parse(drafted.body).data;
  assert.equal(draft.creditsCharged, 1); assert.equal(draft.status, 'waiting');
  assert.deepEqual(draft.flags, []); assert.match(draft.basis, /2 vehicles/);
  assert.ok(!JSON.stringify(draft.factsUsed).includes('Private notes'));
  assert.equal((await pool()).usedCredits, 1);
  // Nothing is live until approval.
  assert.equal((await get('/')).body, before);
  const approved = await admin(`/settings/website-copy/drafts/${draft.id}/approve`, 'POST', {version: draft.version, slotVersion: 0});
  assert.equal(approved.statusCode, 200, approved.body);
  const home = (await get('/')).body;
  assert.match(home, /Used cars in Rockford\./); assert.match(home, /We have 2 vehicles/);
  assert.equal((await copy()).tiles.draftsWaiting, 0);
});

test('never-list claims are flagged in plain words but never block approval', async () => {
  const {add, get, admin} = await setup(provider('The best dealer in Rockford, family-owned for 20 years.\nWe have 1 vehicles and certified inspected cars with financing for everyone.'));
  await add();
  const draft = JSON.parse((await admin('/settings/website-copy/draft', 'POST', {slot: 'home-hero'})).body).data;
  assert.ok(draft.flags.length >= 3, JSON.stringify(draft.flags));
  assert.ok(draft.flags.some((f: string) => f.includes('20')), JSON.stringify(draft.flags));
  assert.ok(draft.flags.some((f: string) => /superlative|awards/i.test(f)));
  const approved = await admin(`/settings/website-copy/drafts/${draft.id}/approve`, 'POST', {version: draft.version, slotVersion: 0});
  assert.equal(approved.statusCode, 200);
  assert.match((await get('/')).body, /best dealer/);
});

test('reject sticks to the facts hash; edit re-runs flags and marks the text dealer-edited', async () => {
  const {add, admin} = await setup(provider('Used cars in Rockford.\nWe have 1 vehicles on the lot today.'));
  await add();
  const draft = JSON.parse((await admin('/settings/website-copy/draft', 'POST', {slot: 'home-hero'})).body).data;
  const edited = JSON.parse((await admin(`/settings/website-copy/drafts/${draft.id}/edit`, 'POST', {version: draft.version, text: 'Our lot in Rockford.\nThe best prices in town, 99 vehicles waiting.'})).body).data;
  assert.equal(edited.editedByDealer, true);
  assert.ok(edited.flags.some((f: string) => f.includes('99')), JSON.stringify(edited.flags));
  const rejected = await admin(`/settings/website-copy/drafts/${draft.id}/reject`, 'POST', {version: edited.version});
  assert.equal(rejected.statusCode, 200);
  const again = await admin('/settings/website-copy/draft', 'POST', {slot: 'home-hero'});
  assert.equal(again.statusCode, 409, again.body);
});

test('failed generations never charge and save no draft', async () => {
  const {add, admin, copy, pool} = await setup(provider(new Error('provider down')));
  await add();
  const r = await admin('/settings/website-copy/draft', 'POST', {slot: 'home-hero'});
  assert.ok(r.statusCode >= 500, r.body);
  assert.equal((await pool()).usedCredits, 0);
  assert.equal((await copy()).tiles.draftsWaiting, 0);
});

test('#372: a lone fragment draft is a failed generation in both draft paths — no draft, no charge', async () => {
  // A non-Bedrock provider can return a fragment the Bedrock adapter would
  // have rejected inside converse (#371). Both draft paths apply the same
  // final-response validation as the in-app assistant before settling.
  const {repositories, add, admin, copy, pool} = await setup(provider('I'));
  const v = await add();
  const slot = await admin('/settings/website-copy/draft', 'POST', {slot: 'home-hero'});
  assert.equal(slot.statusCode, 502, slot.body);
  assert.equal(JSON.parse(slot.body).error.code, 'ASSISTANT_PROVIDER_FAILED');
  const vehicle = await admin('/settings/website-copy/draft', 'POST', {vehicleId: v.id});
  assert.equal(vehicle.statusCode, 502, vehicle.body);
  assert.equal(JSON.parse(vehicle.body).error.code, 'ASSISTANT_PROVIDER_FAILED');
  assert.equal((await pool()).usedCredits, 0);
  const state = await copy();
  assert.equal(state.tiles.draftsWaiting, 0);
  assert.equal(state.draftsWaiting.length, 0);
  assert.deepEqual(await repositories.forTenant('A').crmList('copy-draft'), [], 'no draft record is persisted at all');

  // Leaked tool-call markup is rejected the same way.
  const markup = await setup(provider('</tool_call>'));
  await markup.add();
  const marked = await markup.admin('/settings/website-copy/draft', 'POST', {slot: 'home-hero'});
  assert.equal(marked.statusCode, 502, marked.body);
  assert.equal((await markup.pool()).usedCredits, 0);
  assert.deepEqual(await markup.repositories.forTenant('A').crmList('copy-draft'), []);
});

test('#372: a valid multi-block draft keeps its exact text and still charges', async () => {
  // The validation is a gate, not a re-extraction: text blocks concatenate
  // exactly as they did before #372, with no separator inserted.
  const multi: AssistantProvider = {configured: true, converse: async () => ({role: 'assistant', content: [{text: 'Used cars in Rockford.'}, {text: '\nWe have 1 vehicles on the lot today.'}]})};
  const {add, admin, pool} = await setup(multi);
  await add();
  const drafted = await admin('/settings/website-copy/draft', 'POST', {slot: 'home-hero'});
  assert.equal(drafted.statusCode, 201, drafted.body);
  const draft = JSON.parse(drafted.body).data;
  assert.equal(draft.text, 'Used cars in Rockford.\nWe have 1 vehicles on the lot today.');
  assert.equal(draft.creditsCharged, 1);
  assert.equal((await pool()).usedCredits, 1);
});

test('tenant isolation: drafts, slots and approvals never cross tenants', async () => {
  const {add, admin, get} = await setup(provider('Used cars in Rockford.\nWe have 1 vehicles on the lot today.'));
  await add({}, 'A'); await add({}, 'B');
  const draftA = JSON.parse((await admin('/settings/website-copy/draft', 'POST', {slot: 'home-hero'}, 'A')).body).data;
  const copyB = JSON.parse((await admin('/settings/website-copy', 'GET', undefined, 'B')).body).data;
  assert.equal(copyB.draftsWaiting.length, 0);
  assert.equal((await admin(`/settings/website-copy/drafts/${draftA.id}/approve`, 'POST', {version: draftA.version, slotVersion: 0}, 'B')).statusCode, 404);
  await admin(`/settings/website-copy/drafts/${draftA.id}/approve`, 'POST', {version: draftA.version, slotVersion: 0}, 'A');
  assert.match((await get('/', 'A')).body, /Used cars in Rockford/);
  assert.ok(!(await get('/', 'B')).body.includes('Used cars in Rockford.'));
});

test('approving an About draft writes the slot, never the settings about field', async () => {
  const {add, admin, get, repositories} = await setup(provider('Dealer A sells used cars in Rockford.\nWe have 1 vehicles on the lot today.'));
  await add();
  const settings = JSON.parse((await admin('/settings/website')).body).data; delete settings.siteUrl;
  await admin('/settings/website', 'PUT', {...settings, about: 'My own words about my store.'});
  const draft = JSON.parse((await admin('/settings/website-copy/draft', 'POST', {slot: 'about'})).body).data;
  assert.equal(draft.factsUsed.aboutNote, 'My own words about my store.');
  await admin(`/settings/website-copy/drafts/${draft.id}/approve`, 'POST', {version: draft.version, slotVersion: 0});
  assert.match((await get('/about')).body, /Dealer A sells used cars/);
  assert.equal((await repositories.forTenant('A').crmGet('website-settings', 'website'))?.about, 'My own words about my store.');
});

test('assistant off: drafting is unavailable, the surface still reports state and queues', async () => {
  const {add, admin, copy} = await setup(undefined);
  await add();
  assert.equal((await admin('/settings/website-copy/draft', 'POST', {slot: 'home-hero'})).statusCode, 503);
  const data = await copy();
  assert.equal(data.assistantState, 'off');
  assert.equal(data.tiles.needsDescription, 1);
});

test('staleness: approved copy whose facts moved is named, live text untouched', async () => {
  const {add, admin, copy, get} = await setup(provider('Used cars in Rockford.\nWe have 1 vehicles on the lot today.'));
  const v = await add();
  const draft = JSON.parse((await admin('/settings/website-copy/draft', 'POST', {slot: 'home-hero'})).body).data;
  await admin(`/settings/website-copy/drafts/${draft.id}/approve`, 'POST', {version: draft.version, slotVersion: 0});
  assert.equal((await copy()).stale.length, 0);
  await add({stockNumber: 'A2', vin: '1HGCM82633A004353'});
  const data = await copy();
  assert.equal(data.stale.length, 1);
  assert.match(data.stale[0].stale.join(' '), /vehicle count changed from 1 to 2/);
  assert.match((await get('/')).body, /We have 1 vehicles/);
  assert.ok(v.id);
});

const descText = 'This 2020 Ford F-150 XLT has 62,410 miles and is priced at $31,995. Stock A1, ready to see on our lot.';

test('vehicle descriptions (#240): queue, draft, approve writes through the vehicle path and into the feeds', async () => {
  const {add, admin, copy, pool, get} = await setup(provider(descText));
  const v = await add();
  await add({stockNumber: 'A2', vin: '1HGCM82633A004353', listingDescription: 'Dealer wrote this one.'});
  const data = await copy();
  assert.equal(data.tiles.needsDescription, 1);
  assert.deepEqual(data.needsDescriptionList.map((x: {id: string}) => x.id), [v.id]);
  const drafted = await admin('/settings/website-copy/draft', 'POST', {vehicleId: v.id});
  assert.equal(drafted.statusCode, 201, drafted.body);
  const draft = JSON.parse(drafted.body).data;
  assert.equal(draft.slot, 'vehicle'); assert.equal(draft.vehicleId, v.id);
  assert.equal(draft.creditsCharged, 1); assert.deepEqual(draft.flags, []);
  assert.ok(!JSON.stringify(draft.factsUsed).includes('Private notes'));
  assert.ok(!JSON.stringify(draft.factsUsed).includes('1111000'));
  assert.equal((await pool()).usedCredits, 1);
  // A second draft for the same facts while one waits is refused, and the
  // vehicle leaves the actionable queue while its draft waits.
  assert.equal((await admin('/settings/website-copy/draft', 'POST', {vehicleId: v.id})).statusCode, 409);
  assert.equal((await copy()).needsDescriptionList.length, 0);
  // Nothing live yet.
  assert.ok(!(await admin(`/vehicles/${v.id}`)).body.includes('62,410 miles and is priced'));
  const approved = await admin(`/settings/website-copy/drafts/${draft.id}/approve`, 'POST', {version: draft.version});
  assert.equal(approved.statusCode, 200, approved.body);
  const vehicle = JSON.parse((await admin(`/vehicles/${v.id}`)).body).data;
  assert.equal(vehicle.listingDescription, descText);
  assert.equal(vehicle.version, v.version + 1);
  // The public vehicle page and the Facebook feed carry the same text.
  assert.ok((await get(`/vehicles/${v.id}`)).body.includes('62,410 miles'));
  const {facebookRow} = await import('../src/facebook-feed.js');
  assert.equal(facebookRow(vehicle, 'A', 'Dealer A', []).description, descText);
  assert.equal((await copy()).tiles.needsDescription, 0);
});

test('vehicle descriptions (#240): approval conflicts when the vehicle changed after drafting', async () => {
  const {add, admin} = await setup(provider(descText));
  const v = await add();
  const draft = JSON.parse((await admin('/settings/website-copy/draft', 'POST', {vehicleId: v.id})).body).data;
  const moved = await admin(`/vehicles/${v.id}`, 'PUT', {...input, location: 'Back lot', version: v.version});
  assert.equal(moved.statusCode, 200, moved.body);
  const approved = await admin(`/settings/website-copy/drafts/${draft.id}/approve`, 'POST', {version: draft.version});
  assert.equal(approved.statusCode, 409, approved.body);
  assert.ok(!(await admin(`/vehicles/${v.id}`)).body.includes('listingDescription'));
});

test('vehicle descriptions (#240): batch charges only successes; reject sticks until a fact changes', async () => {
  const picky: AssistantProvider = {configured: true, converse: async messages => {
    const prompt = messages[0]?.content?.map(b => b.text ?? '').join('') ?? '';
    if (prompt.includes('"stockNumber":"B2"')) throw new Error('provider down for this one');
    return {role: 'assistant', content: [{text: 'A used vehicle ready to see in person at our store.'}]};
  }};
  const {add, admin, copy, pool, step} = await setup(picky);
  const v1 = await add();
  const v2 = await add({stockNumber: 'B2', vin: '1HGCM82633A004353'});
  const v3 = await add({stockNumber: 'B3', vin: '1HGCM82633A004354'});
  assert.equal((await copy()).needsDescriptionList.length, 3);
  await step('mixed', [v1.id, v2.id, v3.id]);
  await step('mixed'); await step('mixed');
  const result = await step('mixed');
  assert.equal(result.outcomes.filter(o => o.result.status === 'drafted').length, 2);
  assert.equal(result.creditsCharged, 2);
  assert.deepEqual(result.outcomes.filter(o => o.result.status === 'failed').map(o => o.stockNumber), ['B2']);
  assert.equal((await pool()).usedCredits, 2);
  // Reject sticks to the facts hash; a price change makes it draftable again.
  const draft = result.outcomes.find(o => o.vehicleId === v1.id)!.result;
  assert.ok(draft.status === 'drafted');
  await admin(`/settings/website-copy/drafts/${draft.id}/reject`, 'POST', {version: draft.version});
  assert.equal((await admin('/settings/website-copy/draft', 'POST', {vehicleId: v1.id})).statusCode, 409);
  const repriced = await admin(`/vehicles/${v1.id}`, 'PUT', {...input, listPrice: 2999500, version: v1.version});
  assert.equal(repriced.statusCode, 200, repriced.body);
  assert.equal((await admin('/settings/website-copy/draft', 'POST', {vehicleId: v1.id})).statusCode, 201);
});

test('#328: charged rejections leave the batch queue until facts change, within the dealer only', async () => {
  const {add, admin, copy, step} = await setup(provider(descText));
  const v = await add();
  const [summary] = (await copy()).needsDescriptionList;
  const draft = JSON.parse((await admin('/settings/website-copy/draft', 'POST', {vehicleId: v.id})).body).data;
  assert.equal((await admin(`/settings/website-copy/drafts/${draft.id}/reject`, 'POST', {version: draft.version})).statusCode, 200);
  const eligible = await add({stockNumber: 'A2', vin: '1HGCM82633A004353'});
  const page = await copy();
  assert.deepEqual(page.rejectedDescriptionList, [summary]);
  assert.deepEqual(page.needsDescriptionList.map((x: {id: string}) => x.id), [eligible.id]);
  assert.equal(page.tiles.needsDescription, 1);
  const other = await add({}, 'B');
  const otherPage = await copy('B');
  assert.deepEqual(otherPage.rejectedDescriptionList, []);
  assert.deepEqual(otherPage.needsDescriptionList.map((x: {id: string}) => x.id), [other.id]);

  // A stale client can still submit both IDs. Only the eligible vehicle is charged.
  await step('mixed', [v.id, eligible.id]);
  const result = await step('mixed');
  assert.deepEqual(result.outcomes.map(o => [o.vehicleId, o.result.status]), [[v.id, 'failed'], [eligible.id, 'drafted']]);
  assert.equal(result.creditsCharged, 1);
  const moved = await admin(`/vehicles/${v.id}`, 'PUT', {...input, listPrice: 2999500, version: v.version});
  assert.equal(moved.statusCode, 200, moved.body);
  const changed = await copy();
  assert.deepEqual(changed.rejectedDescriptionList, []);
  assert.deepEqual(changed.needsDescriptionList, [{...summary, listPriceCents: 2999500}]);
  await step('repriced', [v.id]);
  assert.equal((await step('repriced')).creditsCharged, 1);

  // Returning to the rejected facts while the new draft waits must not offer another draft.
  const restored = await admin(`/vehicles/${v.id}`, 'PUT', {...input, version: JSON.parse(moved.body).data.version});
  assert.equal(restored.statusCode, 200, restored.body);
  const pending = await copy();
  assert.deepEqual(pending.rejectedDescriptionList, []);
  assert.deepEqual(pending.needsDescriptionList, []);
});

test('#328: settling blocks drafting until an unpaid settlement is voided', async () => {
  let now = start;
  const {add, admin, copy, step, repositories} = await setup(provider(descText), true, () => now);
  const v = await add();
  const facts = vehicleCopyFacts(v);
  const hash = vehicleFactsHash(facts);
  const date = now.toISOString();
  const draft: CopyDraft = {id: `vd-${v.id}-${hash}`, tenantId: 'A', kind: 'copy-draft', slot: 'vehicle', vehicleId: v.id,
    vehicleFacts: facts, factsUsed: facts, factsHash: hash, text: descText, flags: [], basis: '', status: 'settling',
    editedByDealer: false, creditsCharged: 0, version: 1, createdAt: date, updatedAt: date};
  await repositories.forTenant('A').crmWrite([{record: draft, expectedVersion: 0,
    event: {id: 'seed', tenantId: 'A', actorId: 'admin', aggregateId: draft.id, aggregateVersion: 1, type: 'copy-draft.created', occurredAt: date, deliveryStatus: 'pending'}}]);
  const pending = await copy();
  assert.deepEqual(pending.needsDescriptionList, []);
  assert.deepEqual(pending.rejectedDescriptionList, []);
  assert.equal((await admin('/settings/website-copy/draft', 'POST', {vehicleId: v.id})).statusCode, 409);
  now = new Date(start.getTime() + 10 * 60 * 1000);
  const voided = await copy();
  assert.deepEqual(voided.rejectedDescriptionList, []);
  assert.equal(voided.needsDescriptionList[0].id, v.id);
  await step('retry', [v.id]);
  assert.equal((await step('retry')).creditsCharged, 1);
});

test('vehicle descriptions (#240): staleness names the price change; unrelated edits do not stale', async () => {
  const {add, admin, copy} = await setup(provider(descText));
  const v = await add();
  const draft = JSON.parse((await admin('/settings/website-copy/draft', 'POST', {vehicleId: v.id})).body).data;
  const approved = JSON.parse((await admin(`/settings/website-copy/drafts/${draft.id}/approve`, 'POST', {version: draft.version})).body).data;
  assert.equal((await copy()).staleDescriptions.length, 0);
  const version = approved.vehicle.version as number;
  const moved = await admin(`/vehicles/${v.id}`, 'PUT', {...input, listingDescription: descText, location: 'Back lot', version});
  assert.equal(moved.statusCode, 200, moved.body);
  assert.equal((await copy()).staleDescriptions.length, 0);
  const repriced = await admin(`/vehicles/${v.id}`, 'PUT', {...input, listingDescription: descText, listPrice: 2899500, version: version + 1});
  assert.equal(repriced.statusCode, 200, repriced.body);
  const data = await copy();
  assert.equal(data.staleDescriptions.length, 1);
  assert.match(data.staleDescriptions[0].stale.join(' '), /price changed from \$31,995 to \$28,995/);
  assert.equal(data.tiles.stale, 1);
  // The live text stays up untouched.
  assert.ok((await admin(`/vehicles/${v.id}`)).body.includes('62,410 miles'));
});

test('vehicle descriptions (#240): grounding flags invented numbers; queue never crosses tenants', async () => {
  const {add, admin, copy} = await setup(provider('Only $9,999 with 12,000 miles — the best deal, certified and inspected.'));
  const v = await add({}, 'A'); await add({}, 'B');
  const draft = JSON.parse((await admin('/settings/website-copy/draft', 'POST', {vehicleId: v.id}, 'A')).body).data;
  assert.ok(draft.flags.some((f: string) => f.includes('$9,999')), JSON.stringify(draft.flags));
  assert.ok(draft.flags.some((f: string) => f.includes('12,000')), JSON.stringify(draft.flags));
  assert.ok(draft.flags.some((f: string) => /superlative|awards/i.test(f)), JSON.stringify(draft.flags));
  const copyB = await copy('B');
  assert.equal(copyB.needsDescriptionList.length, 1);
  assert.ok(copyB.needsDescriptionList.every((x: {id: string}) => x.id !== v.id));
  assert.equal(copyB.draftsWaiting.length, 0);
  assert.equal((await admin('/settings/website-copy/draft', 'POST', {vehicleId: v.id}, 'B')).statusCode, 404);
});

test('local page (#241): draft, approve and publish — route renders approved copy, nav and llms.txt name it, meta descriptions on every page', async () => {
  const {add, get, admin, handler} = await setup(provider('Used cars in Rockford, Illinois.\nWe have 2 vehicles on the lot today, Ford and Honda, at Dealer A in Rockford.'));
  const v1 = await add(); await add({stockNumber: 'A2', vin: '1HGCM82633A004353', make: 'Honda', model: 'Accord'});
  // Built-in local page before any draft: live stock, city in the title.
  const builtin = await get('/local');
  assert.equal(builtin.statusCode, 200, builtin.body);
  assert.match(builtin.body, /<title>Used cars in Rockford, Illinois — Dealer A<\/title>/);
  assert.match(builtin.body, /<h1>Used cars in Rockford, Illinois<\/h1>/);
  assert.match(builtin.body, /2 vehicles are on the lot today, from \$31,995 to \$31,995/);
  assert.match(builtin.body, /Used cars in Rockford<\/a>/);
  assert.match(builtin.body, /<meta name="description" content="[^"]*used car store at 412 W Main St, Rockford, IL[^"]*">/);
  // Meta descriptions on the other pages, from built-in text.
  assert.match((await get('/')).body, /<meta name="description" content="Used cars, priced plainly\./);
  assert.match((await get('/inventory')).body, /<meta name="description" content="Browse 2 used cars for sale at Dealer A in Rockford/);
  assert.match((await get('/about')).body, /<meta name="description" content="Welcome to Dealer A\./);
  assert.match((await get('/contact')).body, /<meta name="description" content="Contact Dealer A in Rockford\./);
  assert.match((await get(`/vehicles/${v1.id}`)).body, /<meta name="description" content="2020 Ford F-150 XLT for sale at Dealer A for \$31,995\./);
  // The agent index names the local page.
  const llms = await handler({path: '/public/A/llms.txt', method: 'GET'});
  assert.match(llms.body, /- \/public\/A\/site\/local/);
  // Draft through slice 1's flow: one credit, hero fact set (no about note).
  const drafted = await admin('/settings/website-copy/draft', 'POST', {slot: 'local-page'});
  assert.equal(drafted.statusCode, 201, drafted.body);
  const draft = JSON.parse(drafted.body).data;
  assert.equal(draft.slot, 'local-page'); assert.equal(draft.creditsCharged, 1);
  assert.equal(draft.factsUsed.city, 'Rockford'); assert.equal(draft.factsUsed.state, 'Illinois');
  assert.equal(draft.factsUsed.aboutNote, ''); assert.deepEqual(draft.flags, []);
  // Nothing changes until approval.
  assert.ok(!(await get('/local')).body.includes('We have 2 vehicles on the lot today, Ford and Honda'));
  const approved = await admin(`/settings/website-copy/drafts/${draft.id}/approve`, 'POST', {version: draft.version, slotVersion: 0});
  assert.equal(approved.statusCode, 200, approved.body);
  const local = (await get('/local')).body;
  assert.match(local, /We have 2 vehicles on the lot today, Ford and Honda/);
  assert.match(local, /<meta name="description" content="Used cars in Rockford, Illinois\. We have 2 vehicles/);
  // POST to the local page is not a thing.
  assert.equal((await handler({path: '/public/A/site/local', method: 'POST', body: ''})).statusCode, 405);
});

test('local page (#241): no city in the address — no page, no nav entry, no llms entry, drafting refused without charge', async () => {
  const repositories = new MemoryRepositories();
  await repositories.forTenant('C').provision({id: 'C', name: 'No Address Motors', createdAt: start.toISOString()}, {id: 'admin', name: 'Owner'}, {tenantId: 'C', userId: 'admin', role: 'admin', active: true}, {id: 'provision-C', tenantId: 'C', actorId: 'admin', aggregateId: 'C', aggregateVersion: 1, type: 'tenant.created', occurredAt: start.toISOString(), deliveryStatus: 'pending'});
  const handler = createHandler(repositories, {decode: async () => {throw new Error('Offline only');}}, () => start, undefined, undefined, undefined, undefined, {assistantProvider: provider('x'), assistantSeedLocalPlan: true});
  const adminC = (path: string, method = 'GET', body?: unknown) => handler({path, method, claims: {sub: 'admin', 'custom:tenant_id': 'C', iss: '', aud: '', exp: 0, token_use: 'id'}, body: body === undefined ? undefined : JSON.stringify(body)});
  await adminC('/vehicles', 'POST', {...input});
  assert.equal((await handler({path: '/public/C/site/local', method: 'GET'})).statusCode, 404);
  const home = await handler({path: '/public/C/site/', method: 'GET'});
  assert.ok(!home.body.includes('site/local'), home.body);
  const llms = await handler({path: '/public/C/llms.txt', method: 'GET'});
  assert.ok(!llms.body.includes('site/local'), llms.body);
  const drafted = await adminC('/settings/website-copy/draft', 'POST', {slot: 'local-page'});
  assert.equal(drafted.statusCode, 400, drafted.body);
  assert.match(drafted.body, /store address/);
  const poolC = JSON.parse((await adminC('/assistant/pool')).body).data;
  assert.equal(poolC.usedCredits, 0);
  const copyC = JSON.parse((await adminC('/settings/website-copy')).body).data;
  assert.ok(copyC.gaps.some((g: {gap: string; cost: string}) => g.gap === 'Address not set' && /local page/.test(g.cost)), JSON.stringify(copyC.gaps));
});

test('local page (#294): a state/ZIP-only address has no city — no llms entry for the 404 page', async () => {
  const repositories = new MemoryRepositories();
  await repositories.forTenant('D').provision({id: 'D', name: 'State Only Motors', address: '412 W Main St, IL 61101', createdAt: start.toISOString()}, {id: 'admin', name: 'Owner'}, {tenantId: 'D', userId: 'admin', role: 'admin', active: true}, {id: 'provision-D', tenantId: 'D', actorId: 'admin', aggregateId: 'D', aggregateVersion: 1, type: 'tenant.created', occurredAt: start.toISOString(), deliveryStatus: 'pending'});
  const handler = createHandler(repositories, {decode: async () => {throw new Error('Offline only');}}, () => start, undefined, undefined, undefined, undefined, {assistantProvider: provider('x'), assistantSeedLocalPlan: true});
  // The page itself 404s: the second segment is a state/ZIP tail, not a city.
  assert.equal((await handler({path: '/public/D/site/local', method: 'GET'})).statusCode, 404);
  // So the agent index must not advertise it (the old segment-count check did).
  const llms = await handler({path: '/public/D/llms.txt', method: 'GET'});
  assert.equal(llms.statusCode, 200, llms.body);
  assert.ok(!llms.body.includes('site/local'), llms.body);
  assert.match(llms.body, /- \/public\/D\/inventory\.json/);
});

test('local page (#241): tenant isolation — one store\'s approved local copy never renders on another store\'s page', async () => {
  const {add, admin, get} = await setup(provider('Used cars in Rockford.\nWe have 1 vehicles on the lot today at Dealer A.'));
  await add({}, 'A'); await add({}, 'B');
  const draft = JSON.parse((await admin('/settings/website-copy/draft', 'POST', {slot: 'local-page'}, 'A')).body).data;
  await admin(`/settings/website-copy/drafts/${draft.id}/approve`, 'POST', {version: draft.version, slotVersion: 0}, 'A');
  assert.match((await get('/local', 'A')).body, /We have 1 vehicles on the lot today at Dealer A/);
  assert.ok(!(await get('/local', 'B')).body.includes('at Dealer A.'));
});

test('address parsing (#241): a state/ZIP tail with no city is not a city', () => {
  assert.equal(cityOf('412 W Main St, Rockford, IL 61101'), 'Rockford');
  assert.equal(stateOf('412 W Main St, Rockford, IL 61101'), 'Illinois');
  assert.equal(cityOf('412 W Main St, IL 61101'), '');
  assert.equal(cityOf('412 W Main St, 61101'), '');
  assert.equal(cityOf('412 W Main St'), '');
  assert.equal(cityOf(''), '');
});

test('grounding check: numbers from the fact set pass, invented ones flag', () => {
  const facts = {storeName: 'Dealer A', city: 'Rockford', state: 'Illinois', address: '412 W Main St, Rockford, IL', phone: '555-123-4567', hours: 'Mon 9-6', dealerType: 'independent', vehicleCount: 14, makes: ['Ford'], yearMin: 2018, yearMax: 2023, priceMinCents: 1390000, priceMaxCents: 3175000, aboutNote: '', departments: []};
  assert.deepEqual(groundingFlags('14 vehicles from 2018 to 2023, from $13,900 to $31,750 in Rockford.', facts), []);
  const flags = groundingFlags('Over 500 vehicles in Chicago from $9,999.', facts);
  assert.ok(flags.some(f => f.includes('500'))); assert.ok(flags.some(f => f.includes('Chicago')));
  // A stocked year must not clear a dollar claim, and #1 is a never-list claim.
  assert.ok(groundingFlags('Cars from $2,020 today.', facts).some(f => f.includes('$2,020')));
  assert.ok(groundingFlags('The #1 dealer in Rockford.', facts).some(f => /superlative|awards/i.test(f)));
  // A multi-word city that matches the store address is not flagged.
  const diego = {...facts, city: 'San Diego', address: '1 Main St, San Diego, CA'};
  assert.deepEqual(groundingFlags('Used cars in San Diego, 14 vehicles.', diego), []);
});

// --- #285: concurrent drafts for the same facts charge once ---------------

/** A provider that holds both generations open until both requests are in
 * flight, so the two draft requests genuinely race at the write. Each call
 * returns its own text, so the surviving draft can be tied to the winner. */
function barrierProvider(texts: string[]): AssistantProvider & {calls: () => number} {
  let calls = 0; let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const fallback = setTimeout(() => release(), 5000); fallback.unref?.();
  return {configured: true, calls: () => calls, converse: async () => {
    calls++;
    if (calls === 2) release();
    await gate;
    return {role: 'assistant', content: [{text: texts[Math.min(calls - 1, texts.length - 1)]}]};
  }};
}

test('concurrent store drafts (#285): two requests for the same facts — one draft, one charge', async () => {
  const texts = ['Used cars in Rockford.\nWe have 1 vehicles on the lot today.', 'Used cars in Rockford.\nWe have 1 vehicles on the lot today at our store.'];
  const racing = barrierProvider(texts);
  const {add, admin, copy, pool} = await setup(racing);
  await add();
  await pool(); // Warm the billing cycle, as any real drafting session has.
  const [r1, r2] = await Promise.all([
    admin('/settings/website-copy/draft', 'POST', {slot: 'home-hero'}),
    admin('/settings/website-copy/draft', 'POST', {slot: 'home-hero'}),
  ]);
  assert.equal(racing.calls(), 2);
  assert.deepEqual([r1.statusCode, r2.statusCode].sort(), [201, 409], `${r1.body} / ${r2.body}`);
  const loser = r1.statusCode === 409 ? r1 : r2;
  assert.match(loser.body, /COPY_DRAFT_EXISTS/);
  const winner = JSON.parse((r1.statusCode === 201 ? r1 : r2).body).data;
  assert.equal((await pool()).usedCredits, 1);
  const waiting = (await copy()).draftsWaiting;
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].id, winner.id);
  assert.equal(waiting[0].text, winner.text);
});

test('concurrent vehicle drafts (#285): two requests for the same facts — one draft, one charge, waiting draft never overwritten', async () => {
  const altText = 'This 2020 Ford F-150 XLT has 62,410 miles and is priced at $31,995. Stock A1, ready to see on our lot today.';
  const racing = barrierProvider([descText, altText]);
  const {add, admin, copy, pool} = await setup(racing);
  const v = await add();
  await pool(); // Warm the billing cycle, as any real drafting session has.
  const [r1, r2] = await Promise.all([
    admin('/settings/website-copy/draft', 'POST', {vehicleId: v.id}),
    admin('/settings/website-copy/draft', 'POST', {vehicleId: v.id}),
  ]);
  assert.equal(racing.calls(), 2);
  assert.deepEqual([r1.statusCode, r2.statusCode].sort(), [201, 409], `${r1.body} / ${r2.body}`);
  assert.equal((await pool()).usedCredits, 1);
  const waiting = (await copy()).draftsWaiting;
  assert.equal(waiting.length, 1);
  const winner = JSON.parse((r1.statusCode === 201 ? r1 : r2).body).data;
  assert.equal(waiting[0].id, winner.id);
  assert.equal(waiting[0].text, winner.text);
});

test('drafting the same facts again after approval (#285): a new generation draft, charged once more', async () => {
  const {add, admin, pool} = await setup(provider('Used cars in Rockford.\nWe have 1 vehicles on the lot today.'));
  await add();
  const first = JSON.parse((await admin('/settings/website-copy/draft', 'POST', {slot: 'home-hero'})).body).data;
  assert.match(first.id, /^sd-home-hero-/);
  await admin(`/settings/website-copy/drafts/${first.id}/approve`, 'POST', {version: first.version, slotVersion: 0});
  const second = await admin('/settings/website-copy/draft', 'POST', {slot: 'home-hero'});
  assert.equal(second.statusCode, 201, second.body);
  const secondDraft = JSON.parse(second.body).data;
  assert.equal(secondDraft.id, `${first.id}-g1`);
  assert.equal(secondDraft.status, 'waiting');
  assert.equal((await pool()).usedCredits, 2);
});

test('vehicle draft after approval (#285): generation id instead of a random one', async () => {
  const {add, admin, pool} = await setup(provider(descText));
  const v = await add();
  const first = JSON.parse((await admin('/settings/website-copy/draft', 'POST', {vehicleId: v.id})).body).data;
  assert.match(first.id, /^vd-/);
  await admin(`/settings/website-copy/drafts/${first.id}/approve`, 'POST', {version: first.version});
  const second = await admin('/settings/website-copy/draft', 'POST', {vehicleId: v.id});
  assert.equal(second.statusCode, 201, second.body);
  assert.equal(JSON.parse(second.body).data.id, `${first.id}-g1`);
  assert.equal((await pool()).usedCredits, 2);
});

test('draft claim (#285): voided predecessors are the only overwrite; approvals advance the generation', () => {
  const stub = (patch: Partial<CopyDraft>): CopyDraft => ({id: 'x', tenantId: 'A', kind: 'copy-draft', slot: 'home-hero', text: 't',
    factsUsed: {} as CopyDraft['factsUsed'], factsHash: 'h', flags: [], basis: 'b', status: 'waiting', editedByDealer: false,
    creditsCharged: 0, version: 1, createdAt: start.toISOString(), updatedAt: start.toISOString(), ...patch});
  const same = (d: CopyDraft) => d.factsHash === 'h';
  assert.deepEqual(draftClaim([], same, 'sd-home-hero-h'), {id: 'sd-home-hero-h', startVersion: 1});
  assert.equal(draftClaim([stub({status: 'approved'})], same, 'sd-home-hero-h').id, 'sd-home-hero-h-g1');
  assert.equal(draftClaim([stub({status: 'approved'}), stub({id: 'y', status: 'approved'})], same, 'sd-home-hero-h').id, 'sd-home-hero-h-g2');
  const voided = stub({id: 'voided-1', status: 'rejected', creditsCharged: 0, version: 2});
  const claim = draftClaim([voided], same, 'sd-home-hero-h');
  assert.equal(claim.id, 'voided-1'); assert.equal(claim.startVersion, 3); assert.equal(claim.overwrite, voided);
  // A charged rejection is not a void: it does not become the claim target.
  const chargedReject = stub({id: 'rej-1', status: 'rejected', creditsCharged: 1, version: 2});
  assert.equal(draftClaim([chargedReject], same, 'sd-home-hero-h').overwrite, undefined);
  // Drafts for other fact sets never count.
  assert.equal(draftClaim([stub({status: 'approved', factsHash: 'other'})], same, 'sd-home-hero-h').id, 'sd-home-hero-h');
});

test('approval during a twin generation (#285 correction): the still-generating request refuses instead of charging again', async () => {
  // The second converse call is held open while the first request drafts,
  // settles, and is approved. Releasing it must not let it claim the next
  // generation for facts the approved draft already covers.
  let calls = 0; let release!: () => void; let secondStarted!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { secondStarted = resolve; });
  const gated: AssistantProvider = {configured: true, converse: async () => {
    calls++;
    if (calls === 2) { secondStarted(); await gate; }
    return {role: 'assistant', content: [{text: 'Used cars in Rockford.\nWe have 1 vehicles on the lot today.'}]};
  }};
  const {add, admin, copy, pool} = await setup(gated);
  await add();
  await pool();
  const p1 = admin('/settings/website-copy/draft', 'POST', {slot: 'home-hero'});
  const p2 = admin('/settings/website-copy/draft', 'POST', {slot: 'home-hero'});
  await started;
  let waiting: {id: string; version: number; creditsCharged: number}[] = [];
  for (let i = 0; i < 100; i++) {
    waiting = (await copy()).draftsWaiting.filter((d: {creditsCharged: number}) => d.creditsCharged === 1);
    if (waiting.length) break;
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(waiting.length, 1);
  const approved = await admin(`/settings/website-copy/drafts/${waiting[0].id}/approve`, 'POST', {version: waiting[0].version, slotVersion: 0});
  assert.equal(approved.statusCode, 200, approved.body);
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual([r1.statusCode, r2.statusCode].sort(), [201, 409], `${r1.body} / ${r2.body}`);
  assert.equal((await pool()).usedCredits, 1);
  assert.equal((await copy()).draftsWaiting.length, 0);
});

test('a draft still settling its charge cannot be decided, whatever its age (#285 correction, #286)', async () => {
  const {add, admin, repositories} = await setup(provider('Used cars in Rockford.\nWe have 1 vehicles on the lot today.'));
  await add();
  const facts = {storeName: 'Dealer A', city: 'Rockford', state: 'Illinois', address: '412 W Main St, Rockford, IL', phone: '555-123-4567', hours: 'Mon 9-6', dealerType: 'independent', vehicleCount: 1, makes: ['Ford'], yearMin: 2020, yearMax: 2020, priceMinCents: 3199500, priceMaxCents: 3199500, aboutNote: '', departments: []};
  // Even a settling draft older than the settlement window refuses: the
  // state, not the clock, decides reviewability (#286). Reconciliation
  // on the read surface is what moves a stranded one to waiting.
  const staleAt = new Date(start.getTime() - 10 * 60 * 1000).toISOString();
  const settling: CopyDraft = {id: 'sd-settling', tenantId: 'A', kind: 'copy-draft', slot: 'home-hero', text: 'Used cars in Rockford.',
    factsUsed: facts, factsHash: 'settling-hash', flags: [], basis: 'Built from: 1 vehicle on the lot', status: 'settling',
    editedByDealer: false, creditsCharged: 0, version: 1, createdAt: staleAt, updatedAt: staleAt};
  await repositories.forTenant('A').crmWrite([{record: settling, expectedVersion: 0,
    event: {id: 'seed-settling', tenantId: 'A', actorId: 'admin', aggregateId: settling.id, aggregateVersion: 1, type: 'copy-draft.created', occurredAt: staleAt, deliveryStatus: 'pending'}}]);
  for (const [action, body] of [['approve', {version: 1, slotVersion: 0}], ['reject', {version: 1}], ['edit', {version: 1, text: 'Edited while settling.'}]] as const) {
    const r = await admin(`/settings/website-copy/drafts/${settling.id}/${action}`, 'POST', body);
    assert.equal(r.statusCode, 409, `${action}: ${r.body}`);
    assert.match(r.body, /COPY_DRAFT_SETTLING/, `${action}: ${r.body}`);
  }
  const stored = await repositories.forTenant('A').crmGet('copy-draft', settling.id);
  assert.equal(stored?.status, 'settling'); assert.equal(stored?.version, 1);
});

test('batch queue (#285 correction): a vehicle drafted and approved elsewhere mid-batch is not charged again by the batch', async () => {
  const genericText = 'A 2020 Ford F-150 XLT with 62,410 miles, priced at $31,995 and ready to see on our lot.';
  let release!: () => void; let aStarted!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { aStarted = resolve; });
  const slow: AssistantProvider = {configured: true, converse: async messages => {
    const prompt = messages[0]?.content?.map(b => b.text ?? '').join('') ?? '';
    if (prompt.includes('"stockNumber":"A1"')) { aStarted(); await gate; }
    return {role: 'assistant', content: [{text: genericText}]};
  }};
  const {add, admin, pool, step} = await setup(slow);
  const vA = await add();
  const vB = await add({stockNumber: 'B2', vin: '1HGCM82633A004353'});
  await pool();
  await step('queue', [vA.id, vB.id]);
  const batchPromise = step('queue');
  await started;
  assert.equal((await step('queue')).processing, true);
  // B is drafted and approved on its own while the batch is still on A.
  const solo = await admin('/settings/website-copy/draft', 'POST', {vehicleId: vB.id});
  assert.equal(solo.statusCode, 201, solo.body);
  const soloDraft = JSON.parse(solo.body).data;
  const soloApprove = await admin(`/settings/website-copy/drafts/${soloDraft.id}/approve`, 'POST', {version: soloDraft.version});
  assert.equal(soloApprove.statusCode, 200, soloApprove.body);
  release();
  await batchPromise;
  const result = await step('queue');
  assert.deepEqual(result.outcomes.map(o => [o.vehicleId, o.result.status]), [[vA.id, 'drafted'], [vB.id, 'failed']]);
  assert.equal(result.creditsCharged, 1);
  assert.equal((await pool()).usedCredits, 2);
});

test('a transient charged-marker failure heals inside the request (#285 correction)', async () => {
  const repositories = new MemoryRepositories();
  const realForTenant = repositories.forTenant.bind(repositories);
  let failures = 0;
  repositories.forTenant = ((id: string) => {
    const repo = realForTenant(id) as unknown as {crmWrite: (writes: unknown, vehicles?: unknown) => Promise<void>};
    const realWrite = repo.crmWrite.bind(repo);
    repo.crmWrite = async (writes: unknown, vehicles?: unknown) => {
      const list = writes as {record: {kind: string; creditsCharged?: number}}[];
      if (failures < 1 && list.some(w => w.record.kind === 'copy-draft' && w.record.creditsCharged === 1)) { failures++; throw new Error('transient repository failure'); }
      return realWrite(writes, vehicles);
    };
    return repo;
  }) as typeof repositories.forTenant;
  await repositories.forTenant('A').provision({id: 'A', name: 'Dealer A', address: '412 W Main St, Rockford, IL', phone: '555-123-4567', createdAt: start.toISOString()}, {id: 'admin', name: 'Owner'}, {tenantId: 'A', userId: 'admin', role: 'admin', active: true}, {id: 'provision-A', tenantId: 'A', actorId: 'admin', aggregateId: 'A', aggregateVersion: 1, type: 'tenant.created', occurredAt: start.toISOString(), deliveryStatus: 'pending'});
  const handler = createHandler(repositories, {decode: async () => {throw new Error('Offline only');}}, () => start, undefined, undefined, undefined, undefined, {assistantProvider: provider('Used cars in Rockford.\nWe have 1 vehicles on the lot today.'), assistantSeedLocalPlan: true});
  const admin = (path: string, method = 'GET', body?: unknown) => handler({path, method, claims: {sub: 'admin', 'custom:tenant_id': 'A', iss: '', aud: '', exp: 0, token_use: 'id'}, body: body === undefined ? undefined : JSON.stringify(body)});
  const added = await admin('/vehicles', 'POST', {...input});
  assert.equal(added.statusCode, 201, added.body);
  const drafted = await admin('/settings/website-copy/draft', 'POST', {slot: 'home-hero'});
  assert.equal(drafted.statusCode, 201, drafted.body);
  assert.equal(JSON.parse(drafted.body).data.creditsCharged, 1);
  assert.equal(failures, 1);
  const poolAfter = JSON.parse((await admin('/assistant/pool')).body).data;
  assert.equal(poolAfter.usedCredits, 1);
});

test('an uncharged draft older than the settlement window is decidable again (#285 correction)', async () => {
  const {add, admin, repositories} = await setup(provider('Used cars in Rockford.\nWe have 1 vehicles on the lot today.'));
  await add();
  const staleAt = new Date(start.getTime() - 10 * 60 * 1000).toISOString();
  const facts = {storeName: 'Dealer A', city: 'Rockford', state: 'Illinois', address: '412 W Main St, Rockford, IL', phone: '555-123-4567', hours: 'Mon 9-6', dealerType: 'independent', vehicleCount: 1, makes: ['Ford'], yearMin: 2020, yearMax: 2020, priceMinCents: 3199500, priceMaxCents: 3199500, aboutNote: '', departments: []};
  const stranded: CopyDraft = {id: 'sd-stranded', tenantId: 'A', kind: 'copy-draft', slot: 'home-hero', text: 'Used cars in Rockford.',
    factsUsed: facts, factsHash: 'stranded-hash', flags: [], basis: 'Built from: 1 vehicle on the lot', status: 'waiting',
    editedByDealer: false, creditsCharged: 0, version: 1, createdAt: staleAt, updatedAt: staleAt};
  await repositories.forTenant('A').crmWrite([{record: stranded, expectedVersion: 0,
    event: {id: 'seed-stranded', tenantId: 'A', actorId: 'admin', aggregateId: stranded.id, aggregateVersion: 1, type: 'copy-draft.created', occurredAt: staleAt, deliveryStatus: 'pending'}}]);
  const rejected = await admin(`/settings/website-copy/drafts/${stranded.id}/reject`, 'POST', {version: 1});
  assert.equal(rejected.statusCode, 200, rejected.body);
  assert.equal(JSON.parse(rejected.body).data.status, 'rejected');
});

test('a stranded settling draft whose debit landed is reconciled to waiting on read, then decidable (#286)', async () => {
  const {add, admin, copy, repositories} = await setup(provider('Used cars in Rockford.\nWe have 1 vehicles on the lot today.'));
  await add();
  const staleAt = new Date(start.getTime() - 10 * 60 * 1000).toISOString();
  const facts = {storeName: 'Dealer A', city: 'Rockford', state: 'Illinois', address: '412 W Main St, Rockford, IL', phone: '555-123-4567', hours: 'Mon 9-6', dealerType: 'independent', vehicleCount: 1, makes: ['Ford'], yearMin: 2020, yearMax: 2020, priceMinCents: 3199500, priceMaxCents: 3199500, aboutNote: '', departments: []};
  const stranded: CopyDraft = {id: 'sd-stranded-settling', tenantId: 'A', kind: 'copy-draft', slot: 'home-hero', text: 'Used cars in Rockford.',
    factsUsed: facts, factsHash: 'stranded-settling-hash', flags: [], basis: 'Built from: 1 vehicle on the lot', status: 'settling',
    editedByDealer: false, creditsCharged: 0, version: 1, createdAt: staleAt, updatedAt: staleAt};
  // The debit is in the ledger under the draft's deterministic entry id;
  // only its marker on the draft was lost.
  await repositories.forTenant('A').appendAssistantLedger({id: 'site-copy-sd-stranded-settling-v1', tenantId: 'A', actorId: 'admin',
    action: 'website copy draft (home-hero)', actionClass: 'answer', credits: 1, inputTokens: 0, outputTokens: 0,
    cacheReadTokens: 0, cacheWriteTokens: 0, cycleStart: '2026-12-05', createdAt: staleAt});
  await repositories.forTenant('A').crmWrite([{record: stranded, expectedVersion: 0,
    event: {id: 'seed-stranded-settling', tenantId: 'A', actorId: 'admin', aggregateId: stranded.id, aggregateVersion: 1, type: 'copy-draft.created', occurredAt: staleAt, deliveryStatus: 'pending'}}]);
  // The read completes the lost marker before reporting the draft.
  const page = await copy();
  const shown = page.draftsWaiting.find((d: {id: string}) => d.id === stranded.id);
  assert.equal(shown?.status, 'waiting'); assert.equal(shown?.creditsCharged, 1); assert.equal(shown?.version, 2);
  const stored = await repositories.forTenant('A').crmGet('copy-draft', stranded.id);
  assert.equal(stored?.status, 'waiting'); assert.equal(stored?.creditsCharged, 1); assert.equal(stored?.version, 2);
  const rejected = await admin(`/settings/website-copy/drafts/${stranded.id}/reject`, 'POST', {version: 2});
  assert.equal(rejected.statusCode, 200, rejected.body);
  assert.equal(JSON.parse(rejected.body).data.status, 'rejected');
});

test('a stranded settling draft with no debit in the ledger is voided on read, never marked charged (#286)', async () => {
  const {add, copy, repositories} = await setup(provider('Used cars in Rockford.\nWe have 1 vehicles on the lot today.'));
  await add();
  const staleAt = new Date(start.getTime() - 10 * 60 * 1000).toISOString();
  const facts = {storeName: 'Dealer A', city: 'Rockford', state: 'Illinois', address: '412 W Main St, Rockford, IL', phone: '555-123-4567', hours: 'Mon 9-6', dealerType: 'independent', vehicleCount: 1, makes: ['Ford'], yearMin: 2020, yearMax: 2020, priceMinCents: 3199500, priceMaxCents: 3199500, aboutNote: '', departments: []};
  const stranded: CopyDraft = {id: 'sd-stranded-unpaid', tenantId: 'A', kind: 'copy-draft', slot: 'home-hero', text: 'Used cars in Rockford.',
    factsUsed: facts, factsHash: 'stranded-unpaid-hash', flags: [], basis: 'Built from: 1 vehicle on the lot', status: 'settling',
    editedByDealer: false, creditsCharged: 0, version: 1, createdAt: staleAt, updatedAt: staleAt};
  await repositories.forTenant('A').crmWrite([{record: stranded, expectedVersion: 0,
    event: {id: 'seed-stranded-unpaid', tenantId: 'A', actorId: 'admin', aggregateId: stranded.id, aggregateVersion: 1, type: 'copy-draft.created', occurredAt: staleAt, deliveryStatus: 'pending'}}]);
  const page = await copy();
  assert.equal(page.draftsWaiting.some((d: {id: string}) => d.id === stranded.id), false);
  const stored = await repositories.forTenant('A').crmGet('copy-draft', stranded.id);
  assert.equal(stored?.status, 'rejected'); assert.equal(stored?.creditsCharged, 0);
});

test('a marker that never lands leaves the draft settling: unlisted, undecidable, blocking a re-draft (#286)', async () => {
  const repositories = new MemoryRepositories();
  const realForTenant = repositories.forTenant.bind(repositories);
  repositories.forTenant = ((id: string) => {
    const repo = realForTenant(id) as unknown as {crmWrite: (writes: unknown, vehicles?: unknown) => Promise<void>};
    const realWrite = repo.crmWrite.bind(repo);
    repo.crmWrite = async (writes: unknown, vehicles?: unknown) => {
      const list = writes as {record: {kind: string; creditsCharged?: number}}[];
      if (list.some(w => w.record.kind === 'copy-draft' && w.record.creditsCharged === 1)) throw new Error('repository failure');
      return realWrite(writes, vehicles);
    };
    return repo;
  }) as typeof repositories.forTenant;
  await repositories.forTenant('A').provision({id: 'A', name: 'Dealer A', address: '412 W Main St, Rockford, IL', phone: '555-123-4567', createdAt: start.toISOString()}, {id: 'admin', name: 'Owner'}, {tenantId: 'A', userId: 'admin', role: 'admin', active: true}, {id: 'provision-A', tenantId: 'A', actorId: 'admin', aggregateId: 'A', aggregateVersion: 1, type: 'tenant.created', occurredAt: start.toISOString(), deliveryStatus: 'pending'});
  const handler = createHandler(repositories, {decode: async () => {throw new Error('Offline only');}}, () => start, undefined, undefined, undefined, undefined, {assistantProvider: provider('Used cars in Rockford.\nWe have 1 vehicles on the lot today.'), assistantSeedLocalPlan: true});
  const admin = (path: string, method = 'GET', body?: unknown) => handler({path, method, claims: {sub: 'admin', 'custom:tenant_id': 'A', iss: '', aud: '', exp: 0, token_use: 'id'}, body: body === undefined ? undefined : JSON.stringify(body)});
  const added = await admin('/vehicles', 'POST', {...input});
  assert.equal(added.statusCode, 201, added.body);
  const drafted = await admin('/settings/website-copy/draft', 'POST', {slot: 'home-hero'});
  // The debit is real and the failure surface says so — never "no credit
  // was charged" for a confirmed debit.
  assert.equal(drafted.statusCode, 502, drafted.body);
  assert.match(drafted.body, /ASSISTANT_SETTLEMENT_FAILED/);
  assert.match(drafted.body, /one credit was charged/);
  const poolAfter = JSON.parse((await admin('/assistant/pool')).body).data;
  assert.equal(poolAfter.usedCredits, 1);
  const stored = (await repositories.forTenant('A').crmList('copy-draft'))[0];
  assert.equal(stored.status, 'settling'); assert.equal(stored.creditsCharged, 0);
  // Not reported as waiting, not decidable, and it blocks a re-draft of
  // the same facts instead of letting a second charge through.
  const page = JSON.parse((await admin('/settings/website-copy')).body).data;
  assert.equal(page.draftsWaiting.length, 0); assert.equal(page.tiles.draftsWaiting, 0);
  const decide = await admin(`/settings/website-copy/drafts/${stored.id}/approve`, 'POST', {version: stored.version, slotVersion: 0});
  assert.equal(decide.statusCode, 409, decide.body); assert.match(decide.body, /COPY_DRAFT_SETTLING/);
  const redraft = await admin('/settings/website-copy/draft', 'POST', {slot: 'home-hero'});
  assert.equal(redraft.statusCode, 409, redraft.body); assert.match(redraft.body, /COPY_DRAFT_EXISTS/);
});

test('#289: 100 durable results, one inference per advance, isolated reads and idempotent replays', async () => {
  let calls = 0;
  const {admin, step, add, pool, repositories, copy} = await setup({configured: true, converse: async () => {
    calls++;
    return {role: 'assistant', content: [{text: descText}]};
  }});
  const ids: string[] = [];
  for (let i = 0; i < 100; i++) ids.push((await add({vin: '1HGCM82633A00' + (4000 + i), stockNumber: 'B' + i})).id);
  const repo = repositories.forTenant('A');
  const cycle = (await repo.assistantCycle((await pool()).cycleStart))!;
  await repo.saveAssistantCycle({...cycle, topUpCredits: 25, version: cycle.version + 1}, cycle.version);
  const batchId = 'hundred';
  let batch = await step(batchId, ids);
  assert.equal(calls, 0);
  assert.equal((await admin(batchPath, 'GET', undefined, 'B', {batchId})).statusCode, 404);
  assert.equal((await admin(batchPath, 'POST', {batchId}, 'B')).statusCode, 404);
  assert.equal((await copy('B')).batch, undefined);
  assert.equal((await admin(batchPath, 'POST', {batchId, vehicleIds: ids.slice(1)})).statusCode, 409);
  for (let i = 1; i <= 100; i++) {
    batch = await step(batchId);
    assert.equal(calls, i);
    assert.equal(batch.outcomes.length, i);
    assert.equal(batch.complete, i === 100);
    if (i === 50) assert.deepEqual((await copy()).batch, batch);
  }
  assert.deepEqual(batch.outcomes.map(o => o.vehicleId), ids);
  assert.ok(batch.outcomes.every(o => o.result.status === 'drafted' && o.creditsCharged === 1));
  assert.deepEqual(await step(batchId, ids), batch);
  assert.deepEqual(await step(batchId), batch);
  assert.deepEqual(JSON.parse((await admin(batchPath, 'GET', undefined, 'A', {batchId})).body).data, batch);
  assert.equal(calls, 100);
  assert.equal(batch.creditsCharged, 100);
  assert.equal((await pool()).usedCredits, 100);
  const events = repositories.eventsForTest('A').filter(e => e.aggregateId === batchId);
  assert.equal(events.length, 201);
  assert.equal(events[0].type, 'description-batch.created');
  assert.ok(events.slice(1).every((e, i) => e.type === 'description-batch.updated' && e.aggregateVersion === i + 2));
});

test('#289: charged marker failure counts, exhaustion closes all remaining items', async () => {
  const {step, add, pool, repositories} = await setup(provider(descText));
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push((await add({vin: '1HGCM82633A00435' + i, stockNumber: 'C' + i})).id);
  const repo = repositories.forTenant('A');
  const cycle = (await repo.assistantCycle((await pool()).cycleStart))!;
  await repo.saveAssistantCycle({...cycle, allotmentCredits: 1, version: cycle.version + 1}, cycle.version);
  const original = repositories.forTenant.bind(repositories);
  repositories.forTenant = id => {
    const r = original(id);
    const write = r.crmWrite.bind(r);
    r.crmWrite = async (rows, vehicles) => {
      if (rows.some(({record}) => record.kind === 'copy-draft' && record.creditsCharged)) throw new Error('marker unavailable');
      return write(rows, vehicles);
    };
    return r;
  };
  await step('limited', ids);
  await step('limited');
  const batch = await step('limited');
  assert.equal(batch.complete, true);
  assert.deepEqual(batch.outcomes.map(o => o.creditsCharged), [1, 0, 0, 0]);
  assert.ok(batch.outcomes.every(o => o.result.status === 'failed' && o.result.message));
  assert.equal(batch.creditsCharged, (await pool()).usedCredits);
});

test('#289: interrupted result write recovers the paid draft without repeating inference', async () => {
  let now = start, calls = 0;
  const {step, admin, add, repositories, pool} = await setup({configured: true, converse: async () => {
    calls++;
    return {role: 'assistant', content: [{text: descText}]};
  }}, true, () => now);
  await step('lost', [(await add()).id]);
  const original = repositories.forTenant.bind(repositories);
  repositories.forTenant = id => {
    const r = original(id);
    const write = r.crmWrite.bind(r);
    r.crmWrite = async (rows, vehicles) => {
      if (rows.some(({record}) => record.kind === 'description-batch' && record.outcomes.length)) throw new Error('interrupted');
      return write(rows, vehicles);
    };
    return r;
  };
  assert.equal((await admin(batchPath, 'POST', {batchId: 'lost'})).statusCode, 500);
  repositories.forTenant = original;
  assert.equal((await step('lost')).processing, true);
  now = new Date(start.getTime() + 600_000);
  const recovered = await step('lost');
  assert.equal(recovered.outcomes[0].result.status, 'drafted');
  assert.equal(recovered.creditsCharged, 1);
  assert.equal((await pool()).usedCredits, 1);
  assert.equal(calls, 1);
});
