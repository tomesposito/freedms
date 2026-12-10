import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captureCapacity, CaptureQueue, nextCaptureAttempt, type CaptureItem, type CaptureRecord, type CaptureStore } from '../src/capture-queue.js';
import { photoDraft, sendQueuedPhoto, validatePhotoFile } from '../src/capture-photo.js';
import { captureItemHtml } from '../src/capture-ui.js';

const owner = {tenantId: 'demo', userId: 'sales'};
function memoryStore(): CaptureStore {
  const records = new Map<string, CaptureRecord>();
  const list = () => structuredClone([...records.values()]);
  return {
    list: async () => list(),
    async edit(change) {
      const {result, put, remove} = change(list());
      for (const item of put ?? []) records.set(item.captureId, structuredClone(item));
      for (const id of remove ?? []) records.delete(id);
      return result;
    },
  };
}
const jpeg = (size = 100) => new File([new Uint8Array(size).fill(7)], 'lot.jpg', {type: 'image/jpeg'});
const vehicle = {kind: 'vehicle' as const, id: 'V1', label: '2020 F-150'};

test('photo validation enforces type and the 10 MiB cap at capture time', () => {
  assert.doesNotThrow(() => validatePhotoFile({type: 'image/jpeg', size: 10 * 1024 * 1024}));
  assert.throws(() => validatePhotoFile({type: 'image/jpeg', size: 10 * 1024 * 1024 + 1}), /up to 10 MiB/);
  assert.throws(() => validatePhotoFile({type: 'image/gif', size: 10}), /JPEG, PNG or WebP/);
  assert.throws(() => photoDraft(new File(['x'], 'x.gif', {type: 'image/gif'}), null), /JPEG, PNG or WebP/);
});

test('queued photo bytes count toward the queue cap at capture', async () => {
  const queue = new CaptureQueue(memoryStore(), owner, async item => ({captureId: item.captureId}), () => {}, () => {}, () => true);
  await queue.add(photoDraft(jpeg(5000), vehicle));
  const [item] = await queue.list();
  assert.equal(item.bytes, 5000);
  assert.throws(() => captureCapacity([item], [{...item, bytes: 200_000_000}]), /queue is full/);
});

test('unassigned photos never sync until the dealer assigns a vehicle; shot order is preserved', async () => {
  const sent: string[] = [];
  const queue = new CaptureQueue(memoryStore(), owner, async item => {
    sent.push(item.captureId);
    return {captureId: item.captureId};
  }, () => {}, () => {}, () => true);
  await queue.add(photoDraft(jpeg(), null));
  await queue.add(photoDraft(jpeg(), vehicle));
  await queue.add(photoDraft(jpeg(), vehicle));
  const [unassigned, first, second] = await queue.list();
  await queue.sync('manual');
  assert.deepEqual(sent, [first.captureId, second.captureId]);
  assert.deepEqual((await queue.list()).map(item => item.captureId), [unassigned.captureId]);
  await queue.assign(unassigned.captureId, vehicle);
  await queue.sync('manual');
  assert.deepEqual(sent, [first.captureId, second.captureId, unassigned.captureId]);
  assert.deepEqual(await queue.list(), []);
});

test('a photo that lands after its vehicle sold leaves a note receipt; a deleted vehicle goes to Needs attention with the photo still on the phone', async () => {
  const store = memoryStore();
  let mode = 'sold';
  const queue = new CaptureQueue(store, owner, async item => {
    if (mode === 'sold') return {captureId: item.captureId, note: 'Photo added after the vehicle sold.'};
    throw Object.assign(new Error('Not found'), {status: 404});
  }, () => {}, () => {}, () => true);
  await queue.add(photoDraft(jpeg(), vehicle));
  await queue.sync('manual');
  const snapshot = await queue.snapshot();
  assert.deepEqual(snapshot.items, []);
  assert.equal(snapshot.receipts[0]?.note, 'Photo added after the vehicle sold.');
  mode = 'gone';
  await queue.add(photoDraft(jpeg(), vehicle));
  await queue.sync('manual');
  const [item] = await queue.list();
  assert.equal(item.state, 'attention');
  assert.ok(item.kind === 'photo' && item.blob.size === 100);
  assert.match(captureItemHtml(item), /data-photo-preview/);
  assert.match(captureItemHtml(item), /Assign to vehicle/);
});

test('queued photos are sealed per tenant and user', async () => {
  const store = memoryStore();
  const mine = new CaptureQueue(store, owner, async item => ({captureId: item.captureId}), () => {}, () => {}, () => true);
  await mine.add(photoDraft(jpeg(), vehicle));
  for (const identity of [{...owner, userId: 'other'}, {...owner, tenantId: 'other'}]) {
    const outsider = new CaptureQueue(store, identity, async () => { throw new Error('must not send'); }, () => {}, () => {}, () => true);
    assert.deepEqual(await outsider.list(), []);
    await outsider.sync('manual');
  }
  assert.equal((await mine.list()).length, 1);
});

const fakePrepare = async (file: File) => ({name: file.name, type: file.type, display: 'ZA==', thumb: 'ZA=='});

test('photo replay restages only missing parts and retries a moved version', async () => {
  const queue = new CaptureQueue(memoryStore(), owner, async item => ({captureId: item.captureId}), () => {}, () => {}, () => true);
  await queue.add(photoDraft(jpeg(100), vehicle));
  const [item] = await queue.list();
  const stagedPosts: unknown[] = [];
  let version = 1, finalizeCalls = 0;
  const transport = {
    async get<T>(path: string) {
      assert.match(path, /\/vehicles\/V1$/);
      return {id: 'V1', version, status: 'available'} as T;
    },
    async post<T>(path: string, body: Record<string, unknown>) {
      if (body.probe) return {staged: [0]} as T;
      if (body.part !== undefined) { stagedPosts.push(body); return null as T; }
      finalizeCalls++;
      if (finalizeCalls === 1) { version = 2; throw Object.assign(new Error('Conflict'), {status: 409}); }
      return {id: 'V1', version: 3, status: 'sold'} as T;
    },
  };
  const ack = await sendQueuedPhoto(item as CaptureItem, transport, fakePrepare);
  assert.deepEqual(stagedPosts, []); // part 0 was already staged — nothing restaged
  assert.equal(finalizeCalls, 2); // 409 retried against the fresh version
  assert.equal(ack.note, 'Photo added after the vehicle sold.');
});

test('an unassigned photo never drives the sync wake timer', async () => {
  const queue = new CaptureQueue(memoryStore(), owner, async item => ({captureId: item.captureId}), () => {}, () => {}, () => true);
  await queue.add(photoDraft(jpeg(), null));
  assert.equal(await nextCaptureAttempt(await queue.list()), Infinity);
});

test('a version that moves during staging retries the whole replay once', async () => {
  const queue = new CaptureQueue(memoryStore(), owner, async item => ({captureId: item.captureId}), () => {}, () => {}, () => true);
  await queue.add(photoDraft(jpeg(100), vehicle));
  const [item] = await queue.list();
  let version = 1, stageCalls = 0;
  const transport = {
    async get<T>() { return {id: 'V1', version, status: 'available'} as T; },
    async post<T>(_path: string, body: Record<string, unknown>) {
      if (body.probe) return {staged: []} as T;
      if (body.part !== undefined) {
        stageCalls++;
        if (stageCalls === 1) { version = 2; throw Object.assign(new Error('Conflict'), {status: 409}); }
        return null as T;
      }
      return {id: 'V1', version: 3, status: 'available'} as T;
    },
  };
  const ack = await sendQueuedPhoto(item as CaptureItem, transport, fakePrepare);
  assert.equal(stageCalls, 2);
  assert.equal(ack.captureId, item.captureId);
});

test('photo replay stages every part when none are staged', async () => {
  const queue = new CaptureQueue(memoryStore(), owner, async item => ({captureId: item.captureId}), () => {}, () => {}, () => true);
  await queue.add(photoDraft(jpeg(100), vehicle));
  const [item] = await queue.list();
  const parts: number[] = [];
  const transport = {
    async get<T>() { return {id: 'V1', version: 1, status: 'available'} as T; },
    async post<T>(_path: string, body: Record<string, unknown>) {
      if (body.probe) return {staged: []} as T;
      if (body.part !== undefined) { parts.push(body.part as number); return null as T; }
      return {id: 'V1', version: 2, status: 'available'} as T;
    },
  };
  const ack = await sendQueuedPhoto(item as CaptureItem, transport, fakePrepare);
  assert.deepEqual(parts, [0]);
  assert.equal(ack.note, undefined);
});

test('an orphaned photo in Needs attention offers Save to phone; a waiting photo does not', async () => {
  const queue = new CaptureQueue(memoryStore(), owner, async item => ({captureId: item.captureId}), () => {}, () => {}, () => true);
  await queue.add(photoDraft(jpeg(), vehicle));
  const [item] = await queue.list();
  assert.doesNotMatch(captureItemHtml(item), /Save to phone/);
  const orphaned = {...item, state: 'attention' as const, target: null, lastError: 'The record this item was for is no longer available.'};
  const html = captureItemHtml(orphaned);
  assert.match(html, /data-save-photo="/);
  assert.match(html, /Save to phone/);
  assert.match(html, /Discard/);
});
