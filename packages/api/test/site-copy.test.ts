import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { VehicleInput } from '@freedms/shared';
import { MemoryRepositories } from '../src/memory.js';
import { createHandler } from '../src/handler.js';
import type { AssistantProvider } from '../src/assistant-provider.js';
import { groundingFlags } from '../src/site-copy.js';

const start = new Date('2026-12-05T12:00:00Z');
const input: VehicleInput = {stockNumber: 'A1', vin: '1HGCM82633A004352', year: 2020, make: 'Ford', model: 'F-150', trim: 'XLT', mileage: 62410, status: 'available', listPrice: 3199500, cost: 1111000, reconCosts: [], dateStocked: '2026-11-01', location: 'Lot', notes: 'Private notes never in facts'};

function provider(text: string | Error): AssistantProvider {
  return {configured: true, converse: async () => {
    if (text instanceof Error) throw text;
    return {role: 'assistant', content: [{text}]};
  }};
}

async function setup(p: AssistantProvider | undefined, seed = true) {
  const repositories = new MemoryRepositories();
  for (const id of ['A', 'B']) await repositories.forTenant(id).provision({id, name: `Dealer ${id}`, address: `412 W Main St, Rockford, IL`, phone: '555-123-4567', createdAt: start.toISOString()}, {id: 'admin', name: 'Owner'}, {tenantId: id, userId: 'admin', role: 'admin', active: true}, {id: `provision-${id}`, tenantId: id, actorId: 'admin', aggregateId: id, aggregateVersion: 1, type: 'tenant.created', occurredAt: start.toISOString(), deliveryStatus: 'pending'});
  const handler = createHandler(repositories, {decode: async () => {throw new Error('Offline only');}}, () => start, undefined, undefined, undefined, undefined, {assistantProvider: p, assistantSeedLocalPlan: seed});
  const admin = (path: string, method = 'GET', body?: unknown, tenant = 'A') => handler({path, method, claims: {sub: 'admin', 'custom:tenant_id': tenant, iss: '', aud: '', exp: 0, token_use: 'id'}, body: body === undefined ? undefined : JSON.stringify(body)});
  const add = async (changes: Partial<VehicleInput> = {}, tenant = 'A') => {const r = await admin('/vehicles', 'POST', {...input, ...changes}, tenant); assert.equal(r.statusCode, 201, r.body); return JSON.parse(r.body).data;};
  const get = (suffix = '/', tenant = 'A') => handler({path: `/public/${tenant}/site${suffix}`, method: 'GET'});
  const copy = (tenant = 'A') => admin('/settings/website-copy', 'GET', undefined, tenant).then(r => JSON.parse(r.body).data);
  const pool = (tenant = 'A') => admin('/assistant/pool', 'GET', undefined, tenant).then(r => JSON.parse(r.body).data);
  return {repositories, handler, admin, add, get, copy, pool};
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
  const {add, admin, copy, pool} = await setup(picky);
  const v1 = await add();
  const v2 = await add({stockNumber: 'B2', vin: '1HGCM82633A004353'});
  const v3 = await add({stockNumber: 'B3', vin: '1HGCM82633A004354'});
  assert.equal((await copy()).needsDescriptionList.length, 3);
  const batch = await admin('/settings/website-copy/draft-batch', 'POST', {vehicleIds: [v1.id, v2.id, v3.id]});
  assert.equal(batch.statusCode, 201, batch.body);
  const result = JSON.parse(batch.body).data;
  assert.equal(result.drafted.length, 2); assert.equal(result.creditsCharged, 2);
  assert.deepEqual(result.failed.map((f: {stockNumber: string}) => f.stockNumber), ['B2']);
  assert.equal((await pool()).usedCredits, 2);
  // Reject sticks to the facts hash; a price change makes it draftable again.
  const draft = result.drafted.find((d: {vehicleId: string}) => d.vehicleId === v1.id);
  await admin(`/settings/website-copy/drafts/${draft.id}/reject`, 'POST', {version: draft.version});
  assert.equal((await admin('/settings/website-copy/draft', 'POST', {vehicleId: v1.id})).statusCode, 409);
  const repriced = await admin(`/vehicles/${v1.id}`, 'PUT', {...input, listPrice: 2999500, version: v1.version});
  assert.equal(repriced.statusCode, 200, repriced.body);
  assert.equal((await admin('/settings/website-copy/draft', 'POST', {vehicleId: v1.id})).statusCode, 201);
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

test('grounding check: numbers from the fact set pass, invented ones flag', () => {
  const facts = {storeName: 'Dealer A', city: 'Rockford', address: '412 W Main St, Rockford, IL', phone: '555-123-4567', hours: 'Mon 9-6', dealerType: 'independent', vehicleCount: 14, makes: ['Ford'], yearMin: 2018, yearMax: 2023, priceMinCents: 1390000, priceMaxCents: 3175000, aboutNote: '', departments: []};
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
