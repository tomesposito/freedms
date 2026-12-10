import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { VehicleInput, VehicleView } from '@freedms/shared';
import { MemoryRepositories } from '../src/memory.js';
import { MemoryDocumentStore } from '../src/document-store.js';
import { createHandler, type ApiRequest } from '../src/handler.js';
import { LocalTokens } from '../src/auth.js';

const now = new Date('2026-12-09T12:00:00Z');
const input: VehicleInput = {mileage: null, stockNumber: 'photo-1', vin: '1HGCM82633A004352', year: 2003, make: 'Test make', model: 'Test model', trim: '', status: 'available', listPrice: 129999, cost: 100000, reconCosts: [], dateStocked: '2026-12-01', location: '', notes: ''};
const jpegBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(97, 1)]);
const b64 = (bytes: Buffer) => bytes.toString('base64');

async function setup() {
  const repositories = new MemoryRepositories();
  const documents = new MemoryDocumentStore();
  const tokens = new LocalTokens('test-secret-must-be-at-least-32-characters', () => now.getTime());
  for (const tenantId of ['A', 'B']) await repositories.forTenant(tenantId).provision({id: tenantId, name: tenantId, createdAt: now.toISOString()}, {id: 'user', name: 'Test user'}, {tenantId, userId: 'user', role: 'admin', active: true}, {id: `provision-${tenantId}`, tenantId, actorId: 'user', aggregateId: tenantId, aggregateVersion: 1, type: 'tenant.created', occurredAt: now.toISOString(), deliveryStatus: 'pending'});
  const claims = (tenant: string) => tokens.verify(tokens.issue('user', tenant));
  const handler = createHandler(repositories, {decode: async vin => ({vin, year: 2003, make: 'Test make', model: 'Test model', trim: '', warnings: []})}, () => now, documents);
  const call = async (tenant: string, method = 'GET', path = '/vehicles', body?: unknown, query?: ApiRequest['query']) => {
    const result = await handler({method, path, body: body === undefined ? undefined : JSON.stringify(body), query, claims: claims(tenant)});
    return {status: result.statusCode, ...JSON.parse(result.body)};
  };
  return {call, repositories};
}

async function uploadPhoto(call: Awaited<ReturnType<typeof setup>>['call'], vehicle: VehicleView, uploadId: string) {
  const path = `/vehicles/${vehicle.id}/photos`;
  const staged = await call('A', 'POST', path, {uploadId, version: vehicle.version, part: 0, bytes: b64(jpegBytes)});
  assert.equal(staged.status, 202);
  const probe = await call('A', 'POST', path, {uploadId, probe: true});
  assert.equal(probe.status, 200);
  assert.deepEqual(probe.data.staged, [0]);
  return call('A', 'POST', path, {uploadId, version: vehicle.version, parts: 1, name: 'lot.jpg', type: 'image/jpeg', display: b64(jpegBytes), thumb: b64(jpegBytes)});
}

test('offline photo finalize lands once: a replayed finalize returns the vehicle, adds no second photo, and does not 409 (#273)', async () => {
  const {call, repositories} = await setup();
  const vehicle = (await call('A', 'POST', '/vehicles', input)).data as VehicleView;
  const uploadId = randomUUID();
  const landed = await uploadPhoto(call, vehicle, uploadId);
  assert.equal(landed.status, 201);
  assert.equal(landed.data.photoCount, 1);
  assert.equal(landed.data.photoCaptures, undefined, 'completion record is internal and never projected');
  // Replay with the now-stale original version — the duplicate-finalize hole.
  const replay = await call('A', 'POST', `/vehicles/${vehicle.id}/photos`, {uploadId, version: vehicle.version, parts: 1, name: 'lot.jpg', type: 'image/jpeg', display: b64(jpegBytes), thumb: b64(jpegBytes)});
  assert.equal(replay.status, 201);
  assert.equal(replay.data.photoCount, 1);
  const stored = await repositories.forTenant('A').get(vehicle.id);
  assert.equal(stored?.photos?.length, 1);
  assert.equal(stored?.photoCaptures?.length, 1);
});

test('a photo lands on a sold vehicle, and tenant B cannot replay or probe tenant A uploads (#273)', async () => {
  const {call} = await setup();
  const vehicle = (await call('A', 'POST', '/vehicles', input)).data as VehicleView;
  const sold = await call('A', 'PUT', `/vehicles/${vehicle.id}`, {...input, status: 'sold', version: 1});
  assert.equal(sold.status, 200);
  const landed = await uploadPhoto(call, sold.data as VehicleView, randomUUID());
  assert.equal(landed.status, 201);
  assert.equal(landed.data.photoCount, 1);
  const cross = await call('B', 'POST', `/vehicles/${vehicle.id}/photos`, {uploadId: randomUUID(), probe: true});
  assert.equal(cross.status, 404);
});

test('finalize at the 20-photo cap is refused, but a replay of a landed upload still returns the vehicle (#273)', async () => {
  const {call} = await setup();
  let vehicle = (await call('A', 'POST', '/vehicles', input)).data as VehicleView;
  let lastUpload = '';
  for (let i = 0; i < 20; i++) {
    lastUpload = randomUUID();
    const landed = await uploadPhoto(call, vehicle, lastUpload);
    assert.equal(landed.status, 201, `photo ${i + 1}`);
    vehicle = landed.data as VehicleView;
  }
  assert.equal(vehicle.photoCount, 20);
  const path = `/vehicles/${vehicle.id}/photos`;
  const refused = await call('A', 'POST', path, {uploadId: randomUUID(), version: vehicle.version, parts: 1, name: 'x.jpg', type: 'image/jpeg', display: b64(jpegBytes), thumb: b64(jpegBytes)});
  assert.equal(refused.status, 400);
  const replay = await call('A', 'POST', path, {uploadId: lastUpload, version: 1, parts: 1, name: 'lot.jpg', type: 'image/jpeg', display: b64(jpegBytes), thumb: b64(jpegBytes)});
  assert.equal(replay.status, 201);
  assert.equal(replay.data.photoCount, 20);
  // A lost finalize response replays from the top: restaging a part of an
  // already-landed upload is a no-op success, not a cap refusal, so the
  // replay can always reach the finalize completion check.
  const restage = await call('A', 'POST', path, {uploadId: lastUpload, version: 1, part: 0, bytes: b64(jpegBytes)});
  assert.equal(restage.status, 202);
  assert.equal((await call('A', 'GET', `/vehicles/${vehicle.id}`)).data.photoCount, 20);
});
