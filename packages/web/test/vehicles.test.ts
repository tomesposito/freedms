import { test } from 'node:test';
import assert from 'node:assert/strict';
import { staffVehiclePhotoUrl, vehiclePhotoUrl, type VehiclePhoto, type VehicleView } from '@freedms/shared';
import { fetchAllVehicles } from '../src/vehicles.js';
import { fetchWithRetry } from '../src/api-client.js';
import { fetchPublicPhoto, inventoryPhoto, isStaffPhotoUrl, photoImageSource } from '../src/vehicle-photos.js';

test('only app-constructed staff URLs are fetched with credentials (#213 review)', () => {
  assert.equal(isStaffPhotoUrl('/api/vehicles/v1/photo-files/v1_123e4567-e89b-12d3-a456-426614174000'), true);
  assert.equal(isStaffPhotoUrl('/api/vehicles/v1/photo-files/v1_123e4567-e89b-12d3-a456-426614174000-thumb'), true);
  // Dealer-supplied external photo URLs must never receive the bearer token,
  // even when their path contains '/photo-files/'.
  assert.equal(isStaffPhotoUrl('https://attacker.example/photo-files/front.jpg'), false);
  assert.equal(isStaffPhotoUrl('https://attacker.example/api/vehicles/v1/photo-files/x'), false);
  assert.equal(isStaffPhotoUrl('//attacker.example/api/vehicles/v1/photo-files/x'), false);
  assert.equal(isStaffPhotoUrl('/api/public/A/photos/v1_123e4567-e89b-12d3-a456-426614174000'), false);
  assert.equal(isStaffPhotoUrl('https://cdn.example.com/cars/front.jpg'), false);
});

test('staff photo URLs mirror the public suffix rules on the authenticated route (#213)', () => {
  const upload: VehiclePhoto = {source: 'upload', id: 'veh_123e4567-e89b-12d3-a456-426614174000', name: 'front.png', type: 'image/png', size: 10, createdAt: '2026-10-22T00:00:00.000Z'};
  const derived: VehiclePhoto = {...upload, id: 'veh_123e4567-e89b-12d3-a456-426614174001', derivedFrom: upload.id};
  assert.equal(staffVehiclePhotoUrl(upload, 'veh', '/api'), '/api/vehicles/veh/photo-files/veh_123e4567-e89b-12d3-a456-426614174000');
  assert.equal(staffVehiclePhotoUrl(upload, 'veh', '/api', 'thumb'), '/api/vehicles/veh/photo-files/veh_123e4567-e89b-12d3-a456-426614174000-thumb');
  assert.equal(staffVehiclePhotoUrl(upload, 'veh', '/api', 'hero'), '/api/vehicles/veh/photo-files/veh_123e4567-e89b-12d3-a456-426614174000');
  assert.equal(staffVehiclePhotoUrl(derived, 'veh', '/api', 'hero'), '/api/vehicles/veh/photo-files/veh_123e4567-e89b-12d3-a456-426614174001-hero');
  assert.equal(staffVehiclePhotoUrl(derived, 'veh', '/api', 'feed'), '/api/vehicles/veh/photo-files/veh_123e4567-e89b-12d3-a456-426614174001-feed');
  assert.equal(staffVehiclePhotoUrl({source: 'url', url: 'https://example.com/x.jpg'}, 'veh', '/api'), 'https://example.com/x.jpg');
  assert.equal(vehiclePhotoUrl(upload, 'A', '/api'), '/api/public/A/photos/veh_123e4567-e89b-12d3-a456-426614174000');
});

test('inventory defers native loads for uploads and preserves linked photos and local previews (#204)', () => {
  const vehicle = {id: 'v1', tenantId: 'demo', status: 'available', photos: [{source: 'upload', id: 'v1_photo'}]} as VehicleView;
  const available = inventoryPhoto(vehicle, '/api');
  assert.match(available, /data-public-photo="\/api\/public\/demo\/photos\/v1_photo-thumb"/);
  assert.doesNotMatch(available, /\ssrc=/);
  const sold = inventoryPhoto({...vehicle, status: 'sold'}, '/api');
  assert.match(sold, /data-staff-url="\/api\/vehicles\/v1\/photo-files\/v1_photo-thumb"/);
  assert.doesNotMatch(sold, /\ssrc=/);
  for (const url of ['https://example.org/api/public/A/photos/front', 'blob:preview', 'data:image/jpeg;base64,YQ==']) {
    assert.equal(photoImageSource(url), `src="${url}"`);
  }
});

test('a public photo shares the two API slots and rechecks visibility on the next load (#204)', async t => {
  const path = '/api/public/demo/photos/v1_photo-thumb';
  const started: string[] = [];
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  let seen = false;
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    started.push(input);
    if (input !== path) return new Response('data');
    assert.equal(init?.cache, 'no-store');
    assert.equal(init?.credentials, 'omit');
    assert.equal(new Headers(init?.headers).has('authorization'), false);
    if (seen) return new Response(null, {status: 404});
    seen = true;
    await wait;
    return new Response('photo');
  });
  const first = fetchWithRetry('/one');
  const photo = fetchPublicPhoto(path);
  const last = fetchWithRetry('/two');
  release();
  assert.deepEqual(started, ['/one', path]);
  const [, blob] = await Promise.all([first, photo, last]);
  assert.equal(await blob.text(), 'photo');
  assert.deepEqual(started, ['/one', path, '/two']);
  await assert.rejects(fetchPublicPhoto(path), /Photo unavailable/);
  await assert.rejects(fetchPublicPhoto(path, () => false), /no longer needed/);
  assert.deepEqual(started, ['/one', path, '/two', path]);
});

test('fetchAllVehicles collects every page, preserves filters and stops at a short page', async () => {
  const rows = Array.from({length: 1003}, (_, id) => ({id: String(id)}));
  const offsets: number[] = [];
  const api = async <T>(path: string): Promise<T> => {
    const url = new URL(path, 'http://local');
    assert.equal(url.pathname, '/vehicles'); assert.equal(url.searchParams.get('limit'), '500');
    assert.equal(url.searchParams.get('status'), 'available'); assert.equal(url.searchParams.get('search'), 'a & b');
    const offset = Number(url.searchParams.get('offset')); offsets.push(offset);
    return rows.slice(offset, offset + 500) as T;
  };
  assert.deepEqual(await fetchAllVehicles<VehicleView>(api, {status: 'available', search: 'a & b'}), rows);
  assert.deepEqual(offsets, [0, 500, 1000]);
});
test('fetchAllVehicles makes one call for a short first page, including empty inventory', async () => {
  for (const rows of [[], [{id: 'one'}]]) {
    let calls = 0;
    const api = async <T>(path: string): Promise<T> => { calls++; assert.equal(path, '/vehicles?limit=500&offset=0'); return rows as T; };
    assert.deepEqual(await fetchAllVehicles(api), rows); assert.equal(calls, 1);
  }
});
test('fetchAllVehicles checks the next page when the last populated page is full', async () => {
  let calls = 0;
  const rows = Array.from({length: 500}, (_, id) => ({id: String(id)}));
  const api = async <T>(): Promise<T> => (++calls === 1 ? rows : []) as T;
  assert.deepEqual(await fetchAllVehicles(api), rows); assert.equal(calls, 2);
});

test('vehicle detail and form expose the saved listing description (#266)', async () => {
  const {readFileSync} = await import('node:fs');
  const main = readFileSync(new URL('../src/inventory.ts', import.meta.url), 'utf8');
  // Detail: rendered in the Vehicle details list, escaped through e(), with an empty-state fallback.
  assert.match(main, /<dt>Listing description<\/dt><dd class="notes">\$\{e\(v\.listingDescription\) \|\| 'No listing description saved\.'\}<\/dd>/);
  // Form: labeled textarea carrying the API's 5,000-character limit, prefilled from the vehicle.
  assert.match(main, /<label>Listing description<textarea name="listingDescription" rows="4" maxlength="5000">\$\{e\(v\?\.listingDescription \|\| ''\)\}<\/textarea><\/label>/);
  // Submit: the field is sent only when it changed, so unrelated edits omit it
  // (the API then preserves the saved text byte-for-byte) and clearing sends ''.
  assert.match(main, /input\('listingDescription'\)\.value !== \(v\?\.listingDescription \?\? ''\)\.replace\(\/\\r\\n\/g, '\\n'\) \? \{listingDescription: input\('listingDescription'\)\.value\} : \{\}/);
});

test('lead board wires paged envelopes, range controls and filter resets', async () => {
  const {readFileSync} = await import('node:fs');
  const source = readFileSync(new URL('../src/crm.ts', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
  assert.match(main, /crmRoute\(parts, \{api, apiEnvelope,/);
  assert.match(source, /params.set\('limit', '100'\); params.set\('offset', String\(boardOffset\)\)/);
  assert.match(source, /ui.apiEnvelope<LeadView\[\]>/);
  assert.ok(source.includes('Showing ${boardOffset + 1}–${boardOffset + leads.length} of ${total} leads'));
  assert.match(source, /id="prev-leads".*boardOffset === 0.*>Prev/);
  assert.match(source, /id="next-leads".*boardOffset \+ leads.length >= total.*>Next/);
  assert.match(source, /boardOffset = Math.max\(0, boardOffset - 100\)/); assert.match(source, /boardOffset \+= 100/);
  assert.match(source, /bind\(ui, 'lead-filters'.*boardOffset = 0; ui.refresh\(\)/);
  assert.match(source, /querySelector\('#clear-leads'\).*boardOffset = 0; ui.refresh\(\)/);
  assert.match(source, /total > 0 && boardOffset >= total/);
  assert.match(source, /\$\{total \? `<p class="muted count">/);
});
