import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captureBanner, captureCapacity, CaptureQueue, type CaptureDraft, type CaptureItem, type CaptureStore } from '../src/capture-queue.js';
import { captureItemHtml, signOutWarning, warnAndSignOut } from '../src/capture-ui.js';
import { trayHtml } from '../src/assistant.js';

const owner = {tenantId: 'demo', userId: 'sales'};
const note = (id: string, summary = id): CaptureDraft => ({kind: 'note', label: id,
  target: {kind: 'vehicle', id, label: id}, payload: {summary}});
function memoryStore(): CaptureStore {
  const records = new Map<string, CaptureItem>();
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

test('queue orders appends and chained lead notes while other targets continue after a failure', async () => {
  const calls: string[] = [];
  const store = memoryStore();
  const queue = new CaptureQueue(store, owner, async item => {
    calls.push(item.kind === 'lead' ? item.label : item.payload.summary);
    if (item.kind === 'note' && item.payload.summary === 'first') throw new Error('Connection dropped');
    return {captureId: item.captureId};
  }, () => {}, () => {}, () => true);
  await queue.add(note('A', 'first'));
  await queue.add(note('A', 'second'));
  await queue.add(note('B'));
  await queue.add({kind: 'lead', label: 'New lead', target: null, payload: {}}, 'First lead note');
  await queue.sync('open');
  assert.deepEqual(calls, ['first', 'B', 'New lead', 'First lead note']);
  assert.deepEqual((await queue.list()).map(item => item.payload.summary), ['first', 'second']);
});

test('same-target work can proceed while a separate request is still in flight', async () => {
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  let ready!: () => void;
  const delivered = new Promise<void>(resolve => { ready = resolve; });
  const queue = new CaptureQueue(memoryStore(), owner, async item => {
    if (item.label === 'A') await slow;
    if (item.payload.summary === 'second') ready();
    return {captureId: item.captureId};
  }, () => {}, () => {}, () => true);
  await queue.add(note('A'));
  await queue.add(note('B', 'first'));
  await queue.add(note('B', 'second'));
  const sync = queue.sync('open');
  await delivered;
  release();
  await sync;
  assert.deepEqual(await queue.list(), []);
});

test('queue retains work without its own acknowledgement and backs off 1, 5 and 15 minutes', async () => {
  let now = 0, calls = 0;
  const queue = new CaptureQueue(memoryStore(), owner, async item => ({
    captureId: ++calls < 5 ? 'wrong-capture' : item.captureId,
  }), () => {}, () => {}, () => true, () => now);
  await queue.add(note('A'));
  for (const minutes of [1, 5, 15]) {
    await queue.sync('automatic');
    const item = (await queue.list())[0];
    assert.equal(item.nextAttempt, now + minutes * 60000);
    await queue.sync('automatic');
    assert.equal(calls, item.attempts);
    now = item.nextAttempt;
  }
  await queue.sync('automatic');
  assert.equal(calls, 4);
  now += 86400000;
  await queue.sync('automatic');
  assert.equal(calls, 4);
  await queue.sync('open');
  assert.deepEqual(await queue.list(), []);
});

test('queue is sealed per tenant and user across reload, pauses on expiry, and keeps missing note text', async () => {
  const store = memoryStore();
  let active = true;
  let attempts = 0;
  const makeQueue = (identity = owner, status = 401) => new CaptureQueue(store, identity, async () => {
    attempts++;
    throw Object.assign(new Error('Unavailable'), {status});
  }, () => {}, () => {}, () => active);
  const original = makeQueue();
  await original.add(note('A', 'Keep <this> text'));
  for (const identity of [{...owner, userId: 'other'}, {...owner, tenantId: 'other'}]) {
    const outsider = makeQueue(identity);
    assert.deepEqual(await outsider.list(), []);
    await outsider.sync('manual');
  }
  active = false;
  await original.sync('open');
  assert.equal(attempts, 0);
  active = true;
  await original.sync('open');
  assert.equal(original.signInNeeded, true);
  assert.equal((await original.list())[0].attempts, 0);
  const resumed = makeQueue(owner, 404);
  await resumed.sync('open');
  const [item] = await resumed.list();
  assert.equal(item.state, 'attention');
  assert.match(captureItemHtml(item), /<textarea readonly>Keep &lt;this&gt; text<\/textarea>/);
  assert.match(captureItemHtml(item), /no longer available/);
  assert.match(captureItemHtml(item), /Discard/);
  await resumed.discard(item.captureId);
  assert.deepEqual(await resumed.list(), []);
});

test('queue counts all owners at both phone storage caps and preserves accepted items', async () => {
  const store = memoryStore();
  const first = new CaptureQueue(store, owner, async item => ({captureId: item.captureId}), () => {}, () => {}, () => true);
  const second = new CaptureQueue(store, {...owner, userId: 'other'}, async item => ({captureId: item.captureId}), () => {}, () => {}, () => true);
  for (let i = 0; i < 99; i++) await first.add(note('A'));
  await assert.rejects(second.add({kind: 'lead', target: null, label: 'Lead', payload: {}}, 'Note'), /queue is full/);
  await second.add(note('B'));
  await assert.rejects(first.add(note('A')), /queue is full/);
  assert.equal((await first.list()).length, 99);
  assert.equal((await second.list()).length, 1);
  const item = (await first.list())[0];
  assert.doesNotThrow(() => captureCapacity([{...item, bytes: 199_999_999}], [{...item, bytes: 1}]));
  assert.throws(() => captureCapacity([{...item, bytes: 200_000_000}], [{...item, bytes: 1}]), /queue is full/);
});

test('banner states, capture-off copy, sign-out warning, and offline assistant language', async () => {
  const store = memoryStore();
  const queue = new CaptureQueue(store, owner, async item => ({captureId: item.captureId}), () => {}, () => {}, () => true);
  await queue.add(note('A'));
  const [item] = await store.list();
  assert.equal(captureBanner(false, true, [item], false, false, false), "You're offline. New work is saved on this phone and will sync. 1 waiting");
  assert.equal(captureBanner(true, true, [item], true, false, false), 'Back online. Syncing 1 items…');
  assert.equal(captureBanner(true, true, [], false, true, false), 'All synced.');
  assert.equal(captureBanner(true, true, [], false, false, false), '');
  assert.equal(captureBanner(true, true, [{...item, state: 'attention'}, {...item, state: 'attention'}], false, false, false), '2 items need your review');
  assert.match(captureBanner(false, false, [item], false, false, false), /Offline capture is off/);
  assert.match(captureBanner(true, true, [item], false, false, true), /Sign in/);
  assert.equal(signOutWarning(2), "2 items on this phone haven't synced — they'll stay here and sync when you sign in again");
  assert.match(trayHtml('offline'), /the assistant is online-only/);
  assert.match(trayHtml('offline'), /type="submit" disabled/);
  let signedOut = 0;
  await Promise.all([warnAndSignOut(() => { signedOut++; }), warnAndSignOut(() => { signedOut++; })]);
  assert.equal(signedOut, 1);
});

test('IndexedDB wrapper opens the capture database, awaits commit, and rolls back a rejected edit', async () => {
  const {indexedCaptureStore} = await import('../src/capture-store.js');
  const records = new Map<string, CaptureItem>();
  let opens = 0, committed = 0;
  const database = {
    createObjectStore(name: string, options: object) {
      assert.equal(name, 'items');
      assert.deepEqual(options, {keyPath: 'captureId'});
    },
    transaction(name: string, mode: string) {
      assert.equal(name, 'items');
      const pending = new Map(records);
      let aborted = false;
      const transaction = {
        oncomplete: () => {}, onabort: () => {},
        abort() { aborted = true; queueMicrotask(() => transaction.onabort()); },
        objectStore() {
          return {
            getAll() {
              const request = {result: structuredClone([...pending.values()]), onsuccess: () => {}};
              queueMicrotask(() => {
                request.onsuccess();
                if (aborted) return;
                if (mode === 'readwrite') {
                  records.clear();
                  for (const [id, item] of pending) records.set(id, structuredClone(item));
                  committed++;
                }
                transaction.oncomplete();
              });
              return request;
            },
            put: (item: CaptureItem) => pending.set(item.captureId, item),
            delete: (id: string) => pending.delete(id),
          };
        },
      };
      return transaction;
    },
  };
  const factory = {
    open(name: string, version: number) {
      assert.equal(name, 'freedms-capture');
      assert.equal(version, 1);
      const request = {result: database, onupgradeneeded: () => {}, onsuccess: () => {}};
      queueMicrotask(() => { if (!opens++) request.onupgradeneeded(); request.onsuccess(); });
      return request;
    },
  } as unknown as IDBFactory;
  const store = indexedCaptureStore(factory);
  const q = new CaptureQueue(store, owner, async item => ({captureId: item.captureId}), () => {}, () => {}, () => true);
  await q.add(note('A'));
  assert.equal(committed, 1);
  const reopened = indexedCaptureStore(factory);
  const [item] = await reopened.list();
  assert.equal(item.payload.summary, 'A');
  await assert.rejects(reopened.edit(() => { throw new Error('Queue full'); }), /Queue full/);
  assert.equal(committed, 1);
  assert.deepEqual(await reopened.list(), [item]);
  await q.sync('manual');
  assert.deepEqual(await reopened.list(), []);
});
