import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { VehicleInput } from '@freedms/shared';
import { MemoryRepositories } from '../src/memory.js';
import { createHandler } from '../src/handler.js';
import { slugProblem, suggestSlug } from '../src/site-slug.js';
import { siteChatHtml } from '../src/site-chat.js';
const start = new Date('2026-12-05T12:00:00Z');
const input: VehicleInput = {stockNumber: 'A1', vin: '1HGCM82633A004352', year: 2020, make: 'Ford', model: 'F-150', trim: 'XLT', mileage: 62410, status: 'available', listPrice: 3199500, cost: 1111000, reconCosts: [], dateStocked: '2026-11-01', location: 'Private location', notes: 'Private notes'};
async function setup() {
  const repositories = new MemoryRepositories(); const now = start;
  for (const id of ['A', 'B']) await repositories.forTenant(id).provision({id, name: `Dealer ${id}`, address: `${id} Street`, phone: '555-123-4567', createdAt: start.toISOString()}, {id: 'admin', name: 'Owner'}, {tenantId: id, userId: 'admin', role: 'admin', active: true}, {id: `provision-${id}`, tenantId: id, actorId: 'admin', aggregateId: id, aggregateVersion: 1, type: 'tenant.created', occurredAt: start.toISOString(), deliveryStatus: 'pending'});
  const handler = createHandler(repositories, {decode: async () => { throw new Error('Offline only'); }}, () => now);
  const admin = (path: string, method = 'GET', body?: unknown, tenant = 'A') => handler({path, method, claims: {sub: 'admin', 'custom:tenant_id': tenant, iss: '', aud: '', exp: 0, token_use: 'id'}, body: JSON.stringify(body)});
  const add = async (changes: Partial<VehicleInput> = {}, tenant = 'A') => { const r = await admin('/vehicles', 'POST', {...input, ...changes}, tenant); assert.equal(r.statusCode, 201, r.body); return JSON.parse(r.body).data; };
  const settings = async (tenant = 'A') => JSON.parse((await admin('/settings/website', 'GET', undefined, tenant)).body).data;
  const claim = async (slug: string, tenant = 'A') => { const d = {...await settings(tenant), slug}; for (const k of ['siteUrl', 'suggestedSlug', 'previousSlug', 'previousSlugExpiresAt', 'id', 'tenantId', 'kind', 'createdAt', 'updatedAt']) delete d[k]; return admin('/settings/website', 'PUT', d, tenant); };
  const get = (path: string) => handler({path, method: 'GET', sourceIp: 'slug-test'});
  const post = (path: string, values: Record<string, string>) => handler({path, method: 'POST', body: new URLSearchParams(values).toString(), sourceIp: 'slug-form'});
  return {repositories, handler, admin, add, settings, claim, get, post};
}
test('slug rules and suggestions', () => {
  assert.equal(slugProblem('demo-motors'), null);
  assert.ok(slugProblem('ab')); assert.ok(slugProblem('-demo')); assert.ok(slugProblem('demo-'));
  assert.ok(slugProblem('demo--motors')); assert.ok(slugProblem('1demo')); assert.ok(slugProblem('x'.repeat(41)));
  assert.ok(slugProblem('admin')); assert.ok(slugProblem('12345'));
  assert.ok(slugProblem('8ebfb23c-f4f8-40be-aa96-ccf901e75374'));
  // A UUID that passes the format rules (letter first, single hyphens)
  // is still reserved — it can never be told apart from a tenant id.
  assert.ok(slugProblem('abcdefab-cdef-abcd-efab-cdefabcdefab'));
  assert.equal(suggestSlug('Demo Motors'), 'demo-motors');
  assert.equal(suggestSlug("Tom's Cars & Trucks!"), 'toms-cars-trucks');
  assert.equal(suggestSlug('A Very Long Dealership Name With Many Words In It Indeed Yes'), 'a-very-long-dealership-name-with-many');
  // Never mid-word: one long word yields no suggestion, and a separator
  // exactly at the limit keeps the whole first 40 characters.
  assert.equal(suggestSlug('x'.repeat(50)), '');
  assert.equal(suggestSlug(`${'a'.repeat(40)} Extra`), 'a'.repeat(40));
});
test('a suggestion is never auto-claimed; a saved slug resolves, links and canonicalizes', async () => {
  const {add, settings, claim, get} = await setup();
  const v = await add();
  const d = await settings();
  assert.equal(d.slug, ''); assert.equal(d.suggestedSlug, 'dealer-a');
  assert.equal((await get('/public/dealer-a/site/')).statusCode, 404);
  const saved = await claim('demo-motors'); assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(JSON.parse(saved.body).data.slug, 'demo-motors');
  const home = await get('/public/demo-motors/site/');
  assert.equal(home.statusCode, 200, home.body);
  assert.match(home.body, /\/public\/demo-motors\/site\/inventory/);
  assert.match(home.body, /<link rel="canonical" href="\/public\/demo-motors\/site\/">/);
  assert.ok(home.body.includes('F-150'));
  // Case-insensitive arrival resolves to the lowercase name.
  assert.match((await get('/public/Demo-Motors/site/')).body, /\/public\/demo-motors\/site/);
  // D-S4: the UUID form keeps serving, canonicalizes to the slug, and
  // its shopper-facing links present the slug too.
  const uuid = await get('/public/A/site/');
  assert.equal(uuid.statusCode, 200);
  assert.match(uuid.body, /<link rel="canonical" href="\/public\/demo-motors\/site\/">/);
  assert.match(uuid.body, /\/public\/demo-motors\/site\/inventory/);
  const vehicle = await get(`/public/demo-motors/site/vehicles/${v.id}`);
  assert.equal(vehicle.statusCode, 200);
  assert.match(vehicle.body, /rel="canonical" href="\/public\/demo-motors\/site\/vehicles\//);
  // llms.txt lists the slug site URL; inventory links stay UUID.
  const llms = await get('/public/A/llms.txt');
  assert.match(llms.body, /- \/public\/demo-motors\/site\//);
  assert.match(llms.body, /- \/public\/A\/inventory\.json/);
  assert.equal((await get('/public/demo-motors/llms.txt')).statusCode, 200);
  // Unknown slug is the same 404 an unknown tenant UUID gets.
  const unknown = await get('/public/no-such-name/site/');
  assert.equal(unknown.statusCode, 404);
  assert.deepEqual(JSON.parse(unknown.body), JSON.parse((await get('/public/123e4567-e89b-42d3-a456-426614174000/site/')).body));
});
test('slug isolation: another tenant\'s slug never serves this tenant\'s vehicle', async () => {
  const {add, claim, get} = await setup();
  const mine = await add({}, 'A'); const theirs = await add({stockNumber: 'B1'}, 'B');
  await claim('a-motors', 'A'); await claim('b-motors', 'B');
  assert.equal((await get(`/public/b-motors/site/vehicles/${mine.id}`)).statusCode, 404);
  assert.equal((await get(`/public/a-motors/site/vehicles/${theirs.id}`)).statusCode, 404);
  assert.equal((await get(`/public/b-motors/site/vehicles/${theirs.id}`)).statusCode, 200);
  const inventory = await get('/public/b-motors/site/inventory');
  assert.equal(inventory.statusCode, 200);
  assert.ok(inventory.body.includes('B1'));
  assert.ok(!inventory.body.includes('A1'));
  // The inventory document under each slug carries only its own tenant.
  const docB = await get('/public/b-motors/inventory.json');
  assert.equal(docB.statusCode, 200);
  assert.ok(JSON.stringify(JSON.parse(docB.body).itemListElement).includes('"sku":"B1"'));
  assert.ok(!JSON.stringify(JSON.parse(docB.body).itemListElement).includes('"sku":"A1"'));
  const docA = await get('/public/a-motors/inventory.json');
  assert.equal(docA.statusCode, 200);
  assert.ok(JSON.stringify(JSON.parse(docA.body).itemListElement).includes('"sku":"A1"'));
});
test('claim race and validation: one winner, a plain 409 for the other, reserved and UUID-shaped rejected', async () => {
  const {claim, get} = await setup();
  assert.equal((await claim('demo-motors', 'A')).statusCode, 200);
  const loser = await claim('demo-motors', 'B');
  assert.equal(loser.statusCode, 409, loser.body);
  assert.match(loser.body, /That site name is taken/);
  for (const bad of ['admin', 'freedms', 'site', '8ebfb23c-f4f8-40be-aa96-ccf901e75374', 'abcdefab-cdef-abcd-efab-cdefabcdefab', '12345', 'a--b', 'ab']) {
    const r = await claim(bad, 'B'); assert.equal(r.statusCode, 400, `${bad}: ${r.body}`);
  }
  assert.equal((await get('/public/demo-motors/site/')).statusCode, 200);
});
test('a slug that is another tenant\'s id is taken, not a claim that serves the other store', async () => {
  const {repositories, claim, get} = await setup();
  await repositories.forTenant('prime-motors').provision({id: 'prime-motors', name: 'Prime', createdAt: start.toISOString()}, {id: 'admin2', name: 'Owner'}, {tenantId: 'prime-motors', userId: 'admin2', role: 'admin', active: true}, {id: 'provision-prime', tenantId: 'prime-motors', actorId: 'admin2', aggregateId: 'prime-motors', aggregateVersion: 1, type: 'tenant.created', occurredAt: start.toISOString(), deliveryStatus: 'pending'});
  const r = await claim('prime-motors', 'A');
  assert.equal(r.statusCode, 409, r.body);
  assert.match(r.body, /That site name is taken/);
  assert.equal((await get('/public/prime-motors/site/')).statusCode, 200);
});
test('rename: the old slug 301s GETs for 90 days, POSTs serve, a second rename drops the oldest alias', async () => {
  const {claim, get, post, repositories, handler} = await setup();
  await claim('demo-motors', 'A');
  await claim('demo-cars', 'A');
  const moved = await get('/public/demo-motors/site/');
  assert.equal(moved.statusCode, 301); assert.equal(moved.headers['location'], '/public/demo-cars/site/');
  const doc = await get('/public/demo-motors/inventory.json');
  assert.equal(doc.statusCode, 301); assert.equal(doc.headers['location'], '/public/demo-cars/inventory.json');
  // The redirect keeps the shopper's search filters.
  const filtered = await handler({path: '/public/demo-motors/site/inventory', method: 'GET', query: {make: 'Ford', sort: 'price'}, sourceIp: 'slug-test'});
  assert.equal(filtered.statusCode, 301); assert.equal(filtered.headers['location'], '/public/demo-cars/site/inventory?make=Ford&sort=price');
  // The POST-only chat endpoint is not a page: an alias GET there 405s.
  assert.equal((await get('/public/demo-motors/site/chat')).statusCode, 405);
  // A lead form POSTed to the old address serves under tenant A, no redirect.
  const lead = await post('/public/demo-motors/site/contact', {name: 'Shopper', contact: 'shopper@example.com', message: 'Hi'});
  assert.equal(lead.statusCode, 200, lead.body);
  assert.equal((await repositories.forTenant('A').crmList('lead')).length, 1);
  assert.equal((await repositories.forTenant('B').crmList('lead')).length, 0);
  // Second rename inside the window drops the oldest alias.
  await claim('demo-auto', 'A');
  assert.equal((await get('/public/demo-motors/site/')).statusCode, 404);
  const stillAlias = await get('/public/demo-cars/site/');
  assert.equal(stillAlias.statusCode, 301); assert.equal(stillAlias.headers['location'], '/public/demo-auto/site/');
});
test('a form rendered before two renames still delivers its lead to the rendering store after the name is reclaimed (#283)', async () => {
  const {add, claim, get, post, repositories} = await setup();
  const v = await add({}, 'A');
  await claim('demo-motors', 'A');
  const page = await get(`/public/demo-motors/site/vehicles/${v.id}`);
  assert.equal(page.statusCode, 200, page.body);
  const action = /<form class="lead" action="([^"]+)"/.exec(page.body)?.[1];
  assert.ok(action, page.body);
  // The submission URL binds to the immutable tenant id, not the slug,
  // while navigation on the same page still presents the slug.
  assert.equal(action, `/public/A/site/vehicles/${v.id}`);
  assert.match(page.body, /\/public\/demo-motors\/site\/inventory/);
  // A renames twice: demo-motors drops at once, and B claims it.
  await claim('demo-cars', 'A'); await claim('demo-auto', 'A');
  assert.equal((await claim('demo-motors', 'B')).statusCode, 200);
  // The shopper submits the page she still has open: the lead lands at
  // the store that rendered it, and the store that reclaimed the name
  // gets nothing.
  const lead = await post(action, {name: 'Shopper', contact: 'shopper@example.com', message: 'Still interested'});
  assert.equal(lead.statusCode, 200, lead.body);
  assert.equal((await repositories.forTenant('A').crmList('lead')).length, 1);
  assert.equal((await repositories.forTenant('B').crmList('lead')).length, 0);
  // A fresh render of B's site under the reclaimed name binds to B.
  const bPage = await get('/public/demo-motors/site/contact');
  assert.equal(bPage.statusCode, 200, bPage.body);
  assert.match(bPage.body, /<form class="lead" action="\/public\/B\/site\/contact"/);
});
test('the chat widget posts to the tenant id and navigates by the slug (#283)', () => {
  const html = siteChatHtml({tenantId: 'A', publicName: 'demo-motors', storeName: 'Dealer A', primary: '#ff6a00'});
  assert.match(html, /var base="\/public\/demo-motors\/site", postBase="\/public\/A\/site"/);
  assert.match(html, /fetch\(postBase\+'\/chat'/);
  assert.match(html, /fetch\(postBase\+'\/chat\/lead'/);
  // The "See this car" chip is a GET navigation and keeps the slug.
  assert.match(html, /location\.href=base\+'\/vehicles\/'/);
});
test('an expired alias 404s and the name can be claimed by another store', async () => {
  const {claim, get, repositories, settings} = await setup();
  await claim('demo-motors', 'A'); await claim('demo-cars', 'A');
  // Age the alias past its 90 days by rewriting the settings record the
  // way a later save would carry it, with the expiry now in the past.
  const repo = repositories.forTenant('A');
  const record = (await repo.crmGet('website-settings', 'website'))!;
  const aged = {...record, version: record.version + 1, previousSlugExpiresAt: '2026-01-01T00:00:00.000Z', updatedAt: start.toISOString()};
  await repo.crmWrite([{record: aged, expectedVersion: record.version, event: {id: 'age-alias', tenantId: 'A', actorId: 'admin', aggregateId: 'website', aggregateVersion: aged.version, type: 'website-settings.updated', occurredAt: start.toISOString(), deliveryStatus: 'pending'}}]);
  assert.equal((await get('/public/demo-motors/site/')).statusCode, 404);
  const reclaimed = await claim('demo-motors', 'B');
  assert.equal(reclaimed.statusCode, 200, reclaimed.body);
  assert.equal((await get('/public/demo-motors/site/')).statusCode, 200);
  assert.ok((await settings('B')).slug === 'demo-motors');
  // When B renames again, B's live alias for the name wins over A's stale
  // expired record for the same name — the redirect goes to B's address.
  await claim('b-cars', 'B');
  const moved = await get('/public/demo-motors/site/');
  assert.equal(moved.statusCode, 301);
  assert.equal(moved.headers['location'], '/public/b-cars/site/');
});
