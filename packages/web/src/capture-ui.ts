import type { Session } from '@freedms/shared';
import { captureBanner, captureOff, nextCaptureAttempt, CaptureQueue, type CaptureAck, type CaptureDraft, type CaptureItem, type CaptureReceipt, type CaptureStore, type CaptureTarget } from './capture-queue';
import { indexedCaptureStore } from './capture-store';
import { escapeHtml as e } from './format';

export const leadSavedOnPhone = "Saved on this phone. It will appear in Leads when you're back online";
let session: Session | undefined;
let queue: CaptureQueue | undefined;
let items: CaptureItem[] = [];
let receipts: CaptureReceipt[] = [];
let syncedUntil = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let storageError = '';
let updates = 0;
let persistenceRequested = false;
let changes: BroadcastChannel | undefined;
let signOutPending = false;
let openedOffline = false;
let syncAfterCapture = false;

type Send = (item: CaptureItem) => Promise<CaptureAck>;

export function setCaptureSession(next: Session | undefined, send?: Send, active?: () => boolean, paused = false, store?: CaptureStore): void {
  session = next;
  queue = undefined;
  items = [];
  receipts = [];
  storageError = '';
  syncedUntil = 0;
  openedOffline = !!next && !navigator.onLine;
  syncAfterCapture = false;
  clearTimeout(retryTimer);
  if (!next || !send || !active) { paint(); return; }
  if (!changes && typeof BroadcastChannel !== 'undefined') {
    changes = new BroadcastChannel('freedms-capture');
    changes.onmessage = () => { void update(); };
  }
  if (!store && typeof indexedDB === 'undefined') { storageError = 'This browser cannot save work on this phone.'; paint(); return; }
  const current: CaptureQueue = new CaptureQueue(store ?? indexedCaptureStore(indexedDB), next.principal, send, () => {
    changes?.postMessage('changed');
    void update();
  }, item => {
    if (queue !== current) return;
    syncedUntil = Date.now() + 3500;
    const note = document.querySelector<HTMLFormElement>('#capture-note');
    if (item.kind === 'note' && note?.dataset.target === `${item.target.kind}:${item.target.id}`) {
      note.querySelector('[data-capture-status]')!.textContent = 'Note synced.';
    }
  }, () => queue === current && active());
  if (paused) current.pause();
  queue = current;
  void update();
  if (!paused) void syncCapture('open');
}

export function pauseCapture(): void {
  queue?.pause();
  paint();
  void update();
}

export function resumeCapture(): void {
  if (!queue?.signInNeeded || !queue.isActive) return;
  queue.resume();
  paint();
  void syncCapture('automatic');
}

export async function hasCaptureWork(): Promise<boolean> {
  const current = queue;
  const records = await current?.list().catch(() => items);
  return current === queue && !!records?.length;
}

export function offlineCaptureEnabled(): boolean { return session?.offlineCaptureEnabled !== false; }

async function update(): Promise<void> {
  const current = queue, before = ++updates;
  if (!current) return;
  let deadline = Infinity;
  try {
    const next = await current.snapshot();
    deadline = await nextCaptureAttempt(next.items);
    if (current !== queue || before !== updates) return;
    ({items, receipts} = next);
    storageError = '';
  } catch {
    if (current !== queue || before !== updates) return;
    storageError = 'Work on this phone could not be opened. Try opening the queue again.';
  }
  paint();
  clearTimeout(retryTimer);
  if (!navigator.onLine || !current.isActive || current.syncing || current.signInNeeded || document.hidden) return;
  const now = Date.now();
  const wake = Math.min(deadline, syncedUntil > now ? syncedUntil : Infinity);
  if (Number.isFinite(wake)) retryTimer = setTimeout(() => { paint(); void syncCapture('automatic'); }, Math.max(0, wake - now));
}

export async function syncCapture(trigger: 'open' | 'manual' | 'automatic'): Promise<void> {
  const current = queue;
  if (!navigator.onLine || !current || current.syncing) { paint(); return; }
  const reason = openedOffline ? 'open' : trigger;
  openedOffline = false;
  try {
    await current.sync(reason);
  } catch {
    if (queue === current) storageError = 'Could not sync work on this phone. Try Sync now.';
  }
  await update();
  if (queue === current && syncAfterCapture) {
    syncAfterCapture = false;
    void syncCapture('automatic');
  }
}

export async function captureWork(draft: CaptureDraft, firstNote?: string, captureId?: string): Promise<void> {
  if (!offlineCaptureEnabled()) throw new Error(captureOff);
  if (!queue) throw new Error('Work cannot be saved on this phone right now.');
  if (!persistenceRequested) {
    persistenceRequested = true;
    void navigator.storage?.persist?.().catch(() => {});
  }
  try { await queue.add(draft, firstNote, captureId); }
  catch (error) {
    if (error instanceof DOMException) throw new Error('This phone could not save the work. Free some space and try again.');
    throw error;
  }
  if (navigator.onLine) {
    if (queue?.syncing) syncAfterCapture = true;
    else void syncCapture('automatic');
  }
}

export function signOutWarning(count: number): string {
  return `${count} items on this phone haven't synced — they'll stay here and sync when you sign in again`;
}

export async function warnAndSignOut(signOut: () => void): Promise<void> {
  if (signOutPending) return;
  signOutPending = true;
  const current = queue;
  try {
    const pending = await current?.list().catch(() => items);
    if (current !== queue) return;
    if (pending?.length) window.alert(signOutWarning(pending.length));
    signOut();
  } finally { signOutPending = false; }
}

export function offlineQueueHtml(): string {
  return '<h1>Work on this phone</h1><p id="capture-identity" class="muted"></p><div class="form-actions"><a class="button" href="#/leads/new">Add lead</a><button id="capture-sync" type="button">Sync now</button><button id="capture-signin" type="button" hidden>Sign in</button></div><section id="capture-items" aria-label="Capture queue"></section>';
}

export function bindCaptureQueue(signIn: () => void): void {
  document.querySelector('#capture-sync')?.addEventListener('click', () => { void syncCapture('manual'); });
  document.querySelector('#capture-signin')?.addEventListener('click', signIn);
  document.querySelector('#capture-items')?.addEventListener('click', event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-discard], button[data-dismiss-receipt]');
    if (!button || (button.dataset.discard && !window.confirm('Discard this work from this phone?'))) return;
    void queue?.discard((button.dataset.discard ?? button.dataset.dismissReceipt)!).catch(() => { storageError = 'This work could not be discarded. Try again.'; paint(); });
  });
  paint();
  void update();
}

export async function localLeadTarget(id: string): Promise<CaptureTarget | undefined> {
  const current = queue;
  const lead = (await current?.list())?.find(item => item.kind === 'lead' && item.captureId === id && item.state !== 'attention');
  if (current === queue && lead) return {kind: 'lead-capture', id, label: lead.label};
}

export function noteCaptureHtml(_target: CaptureTarget): string {
  return `<section class="card"><h2>Add note</h2><form id="capture-note" data-offline-action><label>Note<textarea name="summary" maxlength="2000" required></textarea></label><button>Append note</button><p data-capture-status role="status"></p><p id="capture-note-pending" role="status"></p></form></section>`;
}

export function bindNoteCapture(target: CaptureTarget, sendOnline: (target: CaptureTarget, summary: string) => Promise<void>): void {
  const form = document.querySelector<HTMLFormElement>('#capture-note');
  if (!form) return;
  form.dataset.target = `${target.kind}:${target.id}`;
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const summary = String(new FormData(form).get('summary')).trim();
    const button = form.querySelector('button')!;
    const status = form.querySelector<HTMLElement>('[data-capture-status]')!;
    if (!summary) { status.textContent = 'Enter a note.'; return; }
    const queued = offlineCaptureEnabled();
    status.textContent = '';
    button.dataset.busy = '';
    button.disabled = true;
    try {
      if (queued) await captureWork({kind: 'note', label: target.label, target, payload: {summary}});
      else await sendOnline(target, summary);
      form.reset();
      if (!queued) status.textContent = 'Note added.';
    } catch (error) { status.textContent = error instanceof Error ? error.message : 'Could not save the note.'; }
    finally { delete button.dataset.busy; paint(); }
  });
  paint();
}

export function captureItemHtml(item: CaptureItem): string {
  const attention = item.state === 'attention';
  const reason = attention ? 'Needs attention' : item.state === 'syncing' ? 'Syncing' : 'On this phone — waiting';
  const vehicle = item.kind === 'lead' ? item.target?.label ?? String(item.payload.vehicleDescription ?? '') : '';
  return `<li class="card"><strong>${item.kind === 'lead' ? 'Lead start' : 'Note'} · ${e(item.label)}</strong>${vehicle ? `<p>${e(vehicle)}</p>` : ''}<p class="muted">${e(new Date(item.capturedAt).toLocaleString())} · ${reason}</p>${item.lastError ? `<p>${e(item.lastError)}</p>` : ''}${item.kind === 'note' ? `<label>Note text<textarea readonly>${e(item.payload.summary)}</textarea></label>` : ''}${item.kind === 'lead' && !attention ? `<a class="button" href="#/capture/lead/${e(item.captureId)}">Add note</a> ` : ''}${item.state !== 'syncing' ? `<button type="button" data-discard="${e(item.captureId)}">Discard</button>` : ''}</li>`;
}

export function paint(): void {
  const online = navigator.onLine;
  const enabled = offlineCaptureEnabled();
  const banner = document.querySelector<HTMLAnchorElement>('#capture-banner');
  if (banner) {
    banner.textContent = storageError || captureBanner(online, enabled, items, !!queue?.syncing, syncedUntil > Date.now(), !!queue?.signInNeeded)
      || (receipts.some(receipt => receipt.duplicates > 0) ? 'Possible duplicate customer. Review synced leads.' : receipts.length ? 'View synced leads.' : '');
    banner.hidden = !session || !banner.textContent;
    banner.classList.toggle('capture-synced', banner.textContent === 'All synced.');
    banner.classList.toggle('capture-attention', items.some(item => item.state === 'attention'));
  }
  const identity = document.querySelector('#capture-identity');
  if (identity && session) identity.textContent = `${session.tenant?.name ?? session.principal.tenantId} · ${session.user?.name ?? session.principal.userId}`;
  const body = document.querySelector<HTMLElement>('#capture-items');
  if (body) {
    const html = `${!enabled ? `<p>${captureOff}</p>` : ''}${storageError ? `<p role="alert">${e(storageError)}</p>` : ''}
      ${items.length ? `<ul class="capture-items">${items.map(captureItemHtml).join('')}</ul>` : '<p>No work is waiting on this phone.</p>'}
      ${receipts.length ? `<h2>Synced leads</h2><ul>${receipts.map(receipt => `<li><a href="#/leads/${e(receipt.leadId)}">View synced lead</a>${receipt.duplicates ? ' · Possible duplicate customer. Review before contacting them.' : ''} <button type="button" data-dismiss-receipt="${e(receipt.captureId)}">Dismiss</button></li>`).join('')}</ul>` : ''}`;
    if (body.dataset.rendered !== html) { body.innerHTML = html; body.dataset.rendered = html; }
  }
  const sync = document.querySelector<HTMLButtonElement>('#capture-sync');
  if (sync) { sync.disabled = !online || !queue || !!queue.syncing || !!queue.signInNeeded; sync.title = online ? '' : 'Needs a connection — sync is online-only.'; }
  const signIn = document.querySelector<HTMLButtonElement>('#capture-signin');
  if (signIn) signIn.hidden = !queue?.signInNeeded;
  const note = document.querySelector<HTMLFormElement>('#capture-note');
  if (note) {
    const count = items.filter(item => item.kind === 'note' && `${item.target.kind}:${item.target.id}` === note.dataset.target).length;
    note.querySelector('#capture-note-pending')!.textContent = count ? `${count} ${count === 1 ? 'note' : 'notes'} on this phone` : '';
    const button = note.querySelector('button')!;
    button.disabled = button.hasAttribute('data-busy') || ((!online || note.dataset.target?.startsWith('lead-capture:') === true) && !enabled);
    button.title = !online && !enabled ? captureOff : '';
  }
  const lead = document.querySelector<HTMLFormElement>('#lead-form');
  if (lead) {
    const button = lead.querySelector('button')!;
    button.disabled = button.hasAttribute('data-busy') || (!online && !enabled);
    button.title = !online && !enabled ? captureOff : '';
    const customer = lead.querySelector<HTMLSelectElement>('[name=customerId]');
    if (!online && customer?.value) {
      customer.value = '';
      customer.dispatchEvent(new Event('change'));
    }
    lead.querySelectorAll<HTMLSelectElement>('[name=customerId], [name=vehicleId], [name=assigneeId]').forEach(select => {
      select.disabled = !online;
      select.title = online ? '' : 'Needs a connection — choosing workspace records is online-only.';
    });
  }
}
