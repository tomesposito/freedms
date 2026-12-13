import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { OutboxEvent, Vehicle, VehicleInput, VehiclePhoto, VehicleView } from '@freedms/shared';
import { MemoryRepositories } from '../src/memory.js';
import { MemoryDocumentStore, type DocumentStore } from '../src/document-store.js';
import { captureKey } from '../src/capture.js';
import { createHandler, type ApiRequest } from '../src/handler.js';
import type { RepositoryFactory } from '../src/repository.js';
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

// --- #293: concurrent finalize must not orphan the losing attempt's files ---

// A recording document store plus a repository wrapper that forces the
// finalize race: while the losing attempt's update is in flight, a winner
// committing the same capture lands first, so the loser's update conflicts
// after its files are already uploaded — the handler's catch path.
async function setupRace(options: {failLoserCleanup?: boolean} = {}) {
  const repositories = new MemoryRepositories();
  const innerDocuments = new MemoryDocumentStore();
  const present = new Map<string, Set<string>>();
  const state: {mode?: 'race' | 'lost-response'; captureKey?: string; winnerId?: string; winnerCommitted?: boolean} = {};
  const documents: DocumentStore = {
    forTenant(tenantId: string) {
      const inner = innerDocuments.forTenant(tenantId);
      let keys = present.get(tenantId);
      if (!keys) { keys = new Set(); present.set(tenantId, keys); }
      const tracked = keys;
      return {
        put: async (id: string, content: Uint8Array) => { await inner.put(id, content); tracked.add(id); },
        get: (id: string) => inner.get(id),
        remove: async (id: string) => {
          if (options.failLoserCleanup && state.winnerId && !id.startsWith(state.winnerId)
            && !id.startsWith('vehicle-photo-part-') && /_[0-9a-f-]{36}/.test(id)) throw new Error('storage remove failed');
          await inner.remove(id); tracked.delete(id);
        }
      };
    }
  };
  const factory: RepositoryFactory = {
    forTenant(tenantId: string) {
      const repo = repositories.forTenant(tenantId);
      if (tenantId !== 'A') return repo;
      return {...repo, update: async (v: Vehicle, version: number, event: OutboxEvent) => {
        if (state.mode === 'race' && !state.winnerCommitted && state.captureKey && v.photoCaptures?.includes(state.captureKey)) {
          state.winnerCommitted = true;
          const winnerPhoto: VehiclePhoto = {source: 'upload', id: `${v.id}_${randomUUID()}`, name: 'lot.jpg', type: 'image/jpeg', size: jpegBytes.length, createdAt: now.toISOString()};
          state.winnerId = winnerPhoto.id;
          const store = documents.forTenant('A');
          await store.put(winnerPhoto.id, jpegBytes);
          await store.put(`${winnerPhoto.id}-display`, jpegBytes);
          await store.put(`${winnerPhoto.id}-thumb`, jpegBytes);
          await repo.update({...v, photos: [winnerPhoto]}, version, {...event, id: randomUUID()});
        }
        const result = await repo.update(v, version, event);
        if (state.mode === 'lost-response') throw new Error('commit response lost');
        return result;
      }};
    }
  };
  const tokens = new LocalTokens('test-secret-must-be-at-least-32-characters', () => now.getTime());
  for (const tenantId of ['A', 'B']) await repositories.forTenant(tenantId).provision({id: tenantId, name: tenantId, createdAt: now.toISOString()}, {id: 'user', name: 'Test user'}, {tenantId, userId: 'user', role: 'admin', active: true}, {id: `provision-${tenantId}`, tenantId, actorId: 'user', aggregateId: tenantId, aggregateVersion: 1, type: 'tenant.created', occurredAt: now.toISOString(), deliveryStatus: 'pending'});
  // Tenant B holds a file of its own, so the isolation assertion can prove
  // the race cleanup never reaches across tenants (not just that B is empty).
  await documents.forTenant('B').put('tenant-b-photo', jpegBytes);
  const claims = (tenant: string) => tokens.verify(tokens.issue('user', tenant));
  const handler = createHandler(factory, {decode: async vin => ({vin, year: 2003, make: 'Test make', model: 'Test model', trim: '', warnings: []})}, () => now, documents);
  const call = async (tenant: string, method = 'GET', path = '/vehicles', body?: unknown, query?: ApiRequest['query']) => {
    const result = await handler({method, path, body: body === undefined ? undefined : JSON.stringify(body), query, claims: claims(tenant)});
    return {status: result.statusCode, ...JSON.parse(result.body)};
  };
  const callStatus = async (tenant: string, path: string) => (await handler({method: 'GET', path, claims: claims(tenant)})).statusCode;
  return {call, callStatus, repositories, present, state};
}

async function finalizeRace(race: Awaited<ReturnType<typeof setupRace>>, mode: 'race' | 'lost-response') {
  const vehicle = (await race.call('A', 'POST', '/vehicles', input)).data as VehicleView;
  const uploadId = randomUUID();
  race.state.captureKey = captureKey({tenantId: 'A', userId: 'user', role: 'admin'}, uploadId);
  const path = `/vehicles/${vehicle.id}/photos`;
  const staged = await race.call('A', 'POST', path, {uploadId, version: vehicle.version, part: 0, bytes: b64(jpegBytes)});
  assert.equal(staged.status, 202);
  race.state.mode = mode;
  const landed = await race.call('A', 'POST', path, {uploadId, version: vehicle.version, parts: 1, name: 'lot.jpg', type: 'image/jpeg', display: b64(jpegBytes), thumb: b64(jpegBytes)});
  return {vehicle, landed};
}

test('concurrent finalize race: the losing attempt deletes its own orphaned files and only those (#293)', async () => {
  const race = await setupRace();
  const {vehicle, landed} = await finalizeRace(race, 'race');
  assert.equal(landed.status, 201);
  assert.equal(landed.data.photoCount, 1);
  const winnerId = race.state.winnerId!;
  const stored = await race.repositories.forTenant('A').get(vehicle.id);
  assert.equal(stored?.photos?.length, 1);
  assert.equal(stored?.photos?.[0]?.source === 'upload' && stored.photos[0].id, winnerId);
  // Exactly the winner's three objects remain in tenant A's store; the
  // loser's original/display/thumb are gone and no staged parts linger.
  assert.deepEqual([...(race.present.get('A') ?? [])].sort(), [winnerId, `${winnerId}-display`, `${winnerId}-thumb`].sort());
  assert.deepEqual([...(race.present.get('B') ?? [])], ['tenant-b-photo'], 'tenant B store untouched');
  assert.equal(await race.callStatus('A', `/vehicles/${vehicle.id}/photo-files/${winnerId}`), 200, 'the committed photo still serves');
});

test('finalize whose own commit landed but response was lost keeps its files (#293)', async () => {
  const race = await setupRace();
  const {vehicle, landed} = await finalizeRace(race, 'lost-response');
  assert.equal(landed.status, 201);
  assert.equal(landed.data.photoCount, 1);
  const stored = await race.repositories.forTenant('A').get(vehicle.id);
  const photo = stored?.photos?.[0];
  assert.equal(photo?.source, 'upload');
  const id = photo?.source === 'upload' ? photo.id : '';
  assert.deepEqual([...(race.present.get('A') ?? [])].sort(), [id, `${id}-display`, `${id}-thumb`].sort(),
    'the committed photo files must not be deleted');
  assert.equal(await race.callStatus('A', `/vehicles/${vehicle.id}/photo-files/${id}`), 200);
});

test('a cleanup deletion failure does not turn a landed concurrent finalize into an error (#293)', async () => {
  const race = await setupRace({failLoserCleanup: true});
  const {landed} = await finalizeRace(race, 'race');
  assert.equal(landed.status, 201);
  assert.equal(landed.data.photoCount, 1);
});
