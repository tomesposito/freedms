import { createHash } from 'node:crypto';
import type { Session } from '@freedms/shared';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { agedCaptureLine, captureAgeDays, captureBanner, captureCapacity, CaptureQueue, isAgedCapture, nextCaptureAttempt, storagePersistenceNotice, type CaptureDraft, type CaptureItem, type CaptureRecord, type CaptureStore } from '../src/capture-queue.js';
import { captureItemHtml, captureWork, hasCaptureWork, resumeCapture, setCaptureSession, signOutWarning, syncCapture, warnAndSignOut } from '../src/capture-ui.js';
import { fetchWithRetry } from '../src/api-client.js';
import { requestCapture } from '../src/capture-request.js';
import { EPOCH_KEY, setToken } from '../src/auth.js';
import { bindQuickEntry, paintQuickEntryConnection } from '../src/quick-entry.js';
import { trayHtml } from '../src/assistant.js';

const owner = {tenantId: 'demo', userId: 'sales'};
const note = (id: string, summary = id): CaptureDraft => ({kind: 'note', label: id,
  target: {kind: 'vehicle', id, label: id}, payload: {summary}});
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
  const [item] = await queue.list();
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
});

test('IndexedDB wrapper opens the capture database, awaits commit, and rolls back a rejected edit', async () => {
  const {indexedCaptureStore} = await import('../src/capture-store.js');
  const records = new Map<string, CaptureRecord>();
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
            put: (item: CaptureRecord) => pending.set(item.captureId, item),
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
  assert.ok(item.kind === 'note');
  assert.equal(item.payload.summary, 'A');
  await assert.rejects(reopened.edit(() => { throw new Error('Queue full'); }), /Queue full/);
  assert.equal(committed, 1);
  assert.deepEqual(await reopened.list(), [item]);
  await q.sync('manual');
  assert.deepEqual(await reopened.list(), []);
});

function captureBrowser(t: TestContext) {
  const network = {onLine: false};
  const banner = {textContent: '', hidden: true, classList: {toggle() {}}};
  const alerts: string[] = [];
  const storage = new Map<string, string>();
  const globals = {
    navigator: network,
    document: {hidden: false, querySelector: (selector: string) => selector === '#capture-banner' ? banner : null},
    window: {alert: (message: string) => alerts.push(message)},
    BroadcastChannel: undefined,
    localStorage: {getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key)},
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {configurable: true, value});
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  return {network, alerts, banner, storage};
}

function captureSession(identity = owner, offlineCaptureEnabled = true): Session {
  return {principal: {...identity, role: 'staff'}, user: null, mfaEnabled: false, offlineCaptureEnabled};
}

test('sign-out warns once, preserves captured work, and seals it from the next account', async t => {
  const {alerts} = captureBrowser(t);
  const store = memoryStore();
  const send = async () => { throw new Error('Unexpected send'); };
  setCaptureSession(captureSession(), send, () => true, false, store);
  await captureWork(note('A'));
  let signedOut = 0;
  const signOut = () => { signedOut++; setCaptureSession(undefined); };
  await Promise.all([warnAndSignOut(signOut), warnAndSignOut(signOut)]);
  assert.deepEqual(alerts, [signOutWarning(1)]);
  assert.equal(signedOut, 1);
  assert.equal((await store.list()).length, 1);
  setCaptureSession(captureSession({...owner, userId: 'other'}), send, () => true, false, store);
  assert.equal(await hasCaptureWork(), false);
  setCaptureSession(captureSession(), send, () => true, false, store);
  assert.equal(await hasCaptureWork(), true);
  setCaptureSession(undefined);
});

test('capture-off blocks new work while the existing queue drains', async t => {
  const {network} = captureBrowser(t);
  const store = memoryStore();
  const delivered: string[] = [];
  const send = async (item: CaptureItem) => {
    delivered.push(item.label);
    return {captureId: item.captureId};
  };
  const session = captureSession();
  setCaptureSession(session, send, () => true, false, store);
  await captureWork(note('Existing'));
  session.offlineCaptureEnabled = false;
  await assert.rejects(captureWork(note('New')), /Offline capture is off/);
  network.onLine = true;
  await syncCapture('automatic');
  assert.deepEqual(delivered, ['Existing']);
  assert.deepEqual(await store.list(), []);
  setCaptureSession(undefined);
});

test('an expired startup session prompts with all work in backoff and resumes after refresh', async t => {
  const {network, banner} = captureBrowser(t);
  const store = memoryStore();
  setCaptureSession(captureSession(), async () => { throw new Error('Connection dropped'); }, () => true, false, store);
  await captureWork(note('A'));
  network.onLine = true;
  await syncCapture('automatic');
  const send = async (item: CaptureItem) => ({captureId: item.captureId});
  setCaptureSession(captureSession(), send, () => true, true, store);
  await syncCapture('manual');
  assert.match(banner.textContent, /Sign in to sync/);
  assert.equal((await store.list()).length, 1);
  resumeCapture();
  // Allow the automatic run to skip the item still in backoff.
  await new Promise(resolve => setImmediate(resolve));
  assert.doesNotMatch(banner.textContent, /Sign in to sync/);
  await syncCapture('manual');
  assert.deepEqual(await store.list(), []);
  setCaptureSession(undefined);
});

const sessionToken = (userId: string, tenantId = owner.tenantId) =>
  `x.${Buffer.from(JSON.stringify({sub: userId, 'custom:tenant_id': tenantId, exp: Date.now() / 1000 + 3600})).toString('base64url')}.x`;

test('a queued POST waiting for a slot cannot send after the epoch or owner changes', async t => {
  const {network, storage} = captureBrowser(t);
  network.onLine = true;
  for (const change of [
    () => storage.set(EPOCH_KEY, '1'),
    () => setToken(sessionToken('other')),
    () => setToken(sessionToken(owner.userId, 'other-tenant')),
  ]) {
    setToken(sessionToken(owner.userId));
    const epoch = storage.get(EPOCH_KEY);
    const store = memoryStore();
    const queue = new CaptureQueue(store, owner, item =>
      requestCapture('/api', item, '/vehicles/A/notes', {}, 'POST', () => storage.get(EPOCH_KEY) === epoch),
    () => {}, () => {}, () => true);
    await queue.add(note('A'));
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const holder = async () => { await waiting; return new Response(); };
    const slots = [fetchWithRetry('/held', {}, {fetch: holder}), fetchWithRetry('/held', {}, {fetch: holder})];
    const realFetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected POST'); });
    try {
      const sync = queue.sync('manual');
      await new Promise(resolve => setImmediate(resolve));
      const [item] = await queue.list();
      assert.equal(item.state, 'syncing');
      change();
      release();
      await Promise.all([...slots, sync]);
      assert.equal(realFetch.mock.callCount(), 0);
      assert.equal((await queue.list())[0].attempts, 0);
      assert.equal(queue.signInNeeded, true);
    } finally { release(); realFetch.mock.restore(); }
  }
});

test('a transient response is not retried after the session epoch changes', async t => {
  const {network, storage} = captureBrowser(t);
  network.onLine = true;
  setToken(sessionToken(owner.userId));
  const request = t.mock.method(globalThis, 'fetch', async () => {
    storage.set(EPOCH_KEY, '1');
    return new Response(null, {status: 503, headers: {'Retry-After': '0'}});
  });
  await assert.rejects(requestCapture('/api', owner, '/notes', {}), {status: 401});
  assert.equal(request.mock.callCount(), 1);
});

test('a backed-off capture-ID note blocks later notes on the resolved lead and keeps its due deadline', async () => {
  let now = 1000;
  const store = memoryStore();
  const captureId = crypto.randomUUID();
  const leadId = createHash('sha256').update(JSON.stringify([owner.tenantId, owner.userId, captureId])).digest('hex');
  const sent: string[] = [];
  const queue = new CaptureQueue(store, owner, async item => {
    sent.push(item.label);
    if (item.kind === 'lead') return {captureId: item.captureId, lead: {id: leadId}, duplicateCustomerIds: ['match']};
    if (item.target.kind === 'lead-capture' && now === 1000) throw new Error('Offline');
    return {captureId: item.captureId};
  }, () => {}, () => {}, () => true, () => now);
  await queue.add({kind: 'lead', target: null, payload: {private: 'Customer fields'}, label: 'Lead'}, 'First', captureId);
  await queue.sync('automatic');
  await queue.add({kind: 'note', target: {kind: 'lead', id: leadId, label: 'Lead'}, payload: {summary: 'Second'}, label: 'Second'});
  await queue.sync('automatic');
  assert.deepEqual(sent, ['Lead', 'Lead']);
  const [first] = await queue.list();
  now = first.nextAttempt + 1;
  assert.equal(await nextCaptureAttempt(await queue.list()), first.nextAttempt);
  await queue.sync('automatic');
  assert.deepEqual(sent, ['Lead', 'Lead', 'Lead', 'Second']);
  const reopen = (identity = owner) => new CaptureQueue(store, identity, async () => { throw new Error('Unexpected send'); },
    () => {}, () => {}, () => true);
  assert.deepEqual(await reopen().snapshot(), {items: [], receipts: [{...owner, kind: 'receipt', captureId, leadId, duplicates: 1}]});
  const outsider = reopen({...owner, tenantId: 'other'});
  assert.deepEqual(await outsider.snapshot(), {items: [], receipts: []});
  await outsider.discard(captureId);
  assert.equal((await reopen().snapshot()).receipts.length, 1);
  await reopen().discard(captureId);
  assert.deepEqual(await store.list(), []);
});

test('Quick Entry switches to plain offline copy while open and never sends offline', async t => {
  const {network} = captureBrowser(t);
  const message = {textContent: ''};
  const textarea = {disabled: true, value: 'Customer details'};
  const button = {disabled: true};
  let submit!: (event: {preventDefault: () => void}) => void;
  const form = {
    querySelector: (selector: string) => selector === 'textarea' ? textarea : button,
    addEventListener: (_event: string, listener: typeof submit) => { submit = listener; },
  };
  const panel = {isConnected: true, innerHTML: '', querySelector: (selector: string) => {
    if (selector === 'form') return form;
    if (selector === '[role=status]') return message;
    return null;
  }};
  t.mock.method(document, 'querySelector', () => panel);
  const calls: string[] = [];
  await bindQuickEntry('lead', async <T>(path: string) => {
    calls.push(path);
    return {configured: true, vision: false} as T;
  }, () => panel.isConnected);
  assert.match(message.textContent, /Needs a connection/);
  assert.deepEqual(calls, []);
  network.onLine = true;
  paintQuickEntryConnection();
  await Promise.resolve();
  assert.match(message.textContent, /Create a draft/);
  assert.equal(button.disabled, false);
  network.onLine = false;
  paintQuickEntryConnection();
  assert.match(message.textContent, /Needs a connection/);
  assert.equal(button.disabled, true);
  assert.equal(textarea.disabled, true);
  submit({preventDefault() {}});
  assert.deepEqual(calls, ['/quick-entry/status']);
  panel.isConnected = false;
});

test('ageing warns at 7 days in the list and banner, and never removes an item for age', async () => {
  const store = memoryStore();
  const queue = new CaptureQueue(store, owner, async item => ({captureId: item.captureId}), () => {}, () => {}, () => true);
  await queue.add(note('A'));
  const [item] = await queue.list();
  const dayMs = 24 * 60 * 60 * 1000;
  const captured = new Date(item.capturedAt).getTime();
  assert.equal(captureAgeDays(item, captured + 6 * dayMs + 23 * 60 * 60 * 1000), 6);
  assert.equal(isAgedCapture(item, captured + 6 * dayMs), false);
  assert.equal(isAgedCapture(item, captured + 7 * dayMs), true);
  const aged = {...item, capturedAt: new Date(captured - 9 * dayMs).toISOString()};
  assert.equal(agedCaptureLine(aged, captured), 'Waiting 9 days — open the app on a connection to sync.');
  assert.equal(agedCaptureLine(item, captured), '');
  assert.match(captureItemHtml(aged), /Waiting 9 days — open the app on a connection to sync\./);
  assert.doesNotMatch(captureItemHtml(item), /Waiting \d+ days/);
  assert.match(captureBanner(false, true, [aged], false, false, false, captured), /1 item has waited over 7 days\./);
  assert.match(captureBanner(true, true, [{...aged, state: 'attention'}], false, false, false, captured), /1 item needs your review\. 1 item has waited over 7 days\./);
  // Age alone changes nothing about delivery: a failed sync keeps the aged
  // item queued, and a successful one still lands it.
  const failing = new CaptureQueue(store, owner, async () => { throw new Error('down'); }, () => {}, () => {}, () => true);
  await failing.sync('manual').catch(() => {});
  assert.equal((await failing.list()).length, 1);
  await queue.sync('manual');
  assert.deepEqual(await queue.list(), []);
});

test('persistence fallback copy shows only when persistence is known refused', () => {
  assert.match(storagePersistenceNotice(false), /may clear work saved on this phone/);
  assert.equal(storagePersistenceNotice(true), '');
  assert.equal(storagePersistenceNotice(undefined), '');
});
