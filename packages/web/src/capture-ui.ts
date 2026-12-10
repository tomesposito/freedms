import type { Session } from '@freedms/shared';
import { agedCaptureLine, captureBanner, captureOff, nextCaptureAttempt, storagePersistenceNotice, CaptureQueue, type CaptureAck, type CaptureDraft, type CaptureItem, type CaptureReceipt, type CaptureStore, type CaptureTarget } from './capture-queue';
import { indexedCaptureStore } from './capture-store';
import { photoDraft } from './capture-photo';
import { CAPTURE_BACKGROUND_SYNC_TAG, registerCaptureBackgroundSync, type BackgroundSyncRegistrationLike } from './pwa';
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
let storagePersistent: boolean | undefined;
let syncMessageBound = false;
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
  if (!syncMessageBound && typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    syncMessageBound = true;
    navigator.serviceWorker.addEventListener('message', event => {
      if ((event.data as {type?: string} | undefined)?.type === CAPTURE_BACKGROUND_SYNC_TAG) void syncCapture('automatic');
    });
  }
  void navigator.storage?.persisted?.().then(persistent => { storagePersistent = persistent; paint(); }).catch(() => {});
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
    if (items.length) void registerCaptureSync();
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

/** Background Sync is a bonus wake-up where the platform offers it
 * (Chromium); registering is idempotent and every failure is silent —
 * the queue's own sync-on-open/foreground path is unaffected. */
async function registerCaptureSync(): Promise<void> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  try {
    const registration = await navigator.serviceWorker.ready;
    await registerCaptureBackgroundSync(registration as unknown as BackgroundSyncRegistrationLike);
  } catch { /* bonus path only */ }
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
    // The result matters (slice 3): refused persistence is not an error —
    // the queue still works — but the queue list says so plainly.
    void navigator.storage?.persist?.().then(granted => { storagePersistent = granted; paint(); }).catch(() => {});
  }
  try { await queue.add(draft, firstNote, captureId); }
  catch (error) {
    if (error instanceof DOMException) throw new Error('This phone could not save the work. Free some space and try again.');
    throw error;
  }
  void registerCaptureSync();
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
  return `<h1>Work on this phone</h1><p id="capture-identity" class="muted"></p><div class="form-actions"><a class="button" href="#/leads/new">Add lead</a><button id="capture-sync" type="button">Sync now</button><button id="capture-signin" type="button" hidden>Sign in</button></div>
  <section class="card" aria-label="Capture a photo" data-offline-action><h2>Capture a photo</h2>
  <p class="muted">Photos are saved on this phone and upload when you're back online. Leave the vehicle blank to assign it later.</p>
  <label>Vehicle ID (optional)<input id="capture-photo-vehicle" type="text" autocomplete="off"></label>
  <label>Vehicle name (optional)<input id="capture-photo-label" type="text" autocomplete="off"></label>
  <input id="capture-photo-file" type="file" accept="image/jpeg,image/png,image/webp" multiple hidden>
  <button id="capture-photo-add" type="button" class="primary">Take or pick photos</button>
  <p id="capture-photo-status" role="status"></p>
  <p><a href="#/new">Stock this vehicle first</a> — add the vehicle, then assign its photos here.</p></section>
  <section id="capture-items" aria-label="Capture queue"></section>`;
}

export async function capturePhoto(file: File, target: CaptureTarget | null): Promise<void> {
  await captureWork(photoDraft(file, target));
}

/** Capture a picker's whole batch under the identity that opened it: if
 * the session's queue changes mid-batch, the rest of the batch stops
 * instead of being stamped under the new tenant or user. Returns one
 * message per failed file. */
export async function capturePhotos(files: File[], target: CaptureTarget | null): Promise<string[]> {
  const openedWith = queue;
  const errors: string[] = [];
  for (const file of files) {
    if (queue !== openedWith) { errors.push('The signed-in account changed, so the remaining photos were not saved.'); break; }
    try { await capturePhoto(file, target); }
    catch (error) { errors.push(error instanceof Error ? error.message : 'Could not save this photo on this phone.'); }
  }
  return errors;
}

export interface AssignVehicle { id: string; label: string }
let assignVehicles: AssignVehicle[] = [];
let vehicleLister: (() => Promise<AssignVehicle[]>) | undefined;
export function setCaptureVehicleLister(lister: () => Promise<AssignVehicle[]>): void { vehicleLister = lister; }

export function bindCaptureQueue(signIn: () => void): void {
  document.querySelector('#capture-sync')?.addEventListener('click', () => { void syncCapture('manual'); });
  document.querySelector('#capture-signin')?.addEventListener('click', signIn);
  if (vehicleLister && navigator.onLine) void vehicleLister().then(vehicles => { assignVehicles = vehicles; paint(); }).catch(() => {});
  const fileInput = document.querySelector<HTMLInputElement>('#capture-photo-file');
  document.querySelector('#capture-photo-add')?.addEventListener('click', () => fileInput?.click());
  fileInput?.addEventListener('change', () => {
    const status = document.querySelector<HTMLElement>('#capture-photo-status');
    const vehicleId = document.querySelector<HTMLInputElement>('#capture-photo-vehicle')?.value.trim() ?? '';
    const vehicleLabel = document.querySelector<HTMLInputElement>('#capture-photo-label')?.value.trim() ?? '';
    const target: CaptureTarget | null = vehicleId ? {kind: 'vehicle', id: vehicleId, label: vehicleLabel || vehicleId} : null;
    void (async () => {
      const errors = await capturePhotos(Array.from(fileInput.files ?? []), target);
      if (status) status.textContent = errors[0] ?? 'On this phone — will upload';
      fileInput.value = '';
      paint();
    })();
  });
  document.querySelector('#capture-items')?.addEventListener('click', event => {
    const save = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-save-photo]');
    if (save) {
      // The orphaned photo's honest exit: hand the exact stored Blob back
      // to the dealer under its original name before they discard it.
      const item = items.find(candidate => candidate.captureId === save.dataset.savePhoto);
      if (item?.kind === 'photo') {
        const url = URL.createObjectURL(item.blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = item.payload.name;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      return;
    }
    const retry = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-retry]');
    if (retry) {
      const item = items.find(candidate => candidate.captureId === retry.dataset.retry);
      if (item?.target) void queue?.assign(item.captureId, item.target)
        .then(() => { paint(); void syncCapture('manual'); })
        .catch(() => { storageError = 'This photo could not be queued again. Try again.'; paint(); });
      return;
    }
    const assign = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-assign]');
    if (assign) {
      const row = assign.closest('li');
      const input = row?.querySelector<HTMLInputElement | HTMLSelectElement>('[data-assign-vehicle]');
      const label = row?.querySelector<HTMLInputElement>('input[data-assign-label]');
      const vehicleId = input?.value.trim() ?? '';
      if (!vehicleId) { if (input) input.focus(); return; }
      const picked = input instanceof HTMLSelectElement ? input.selectedOptions[0]?.textContent?.trim() : undefined;
      void queue?.assign(assign.dataset.assign!, {kind: 'vehicle', id: vehicleId, label: picked || label?.value.trim() || vehicleId})
        .then(() => { paint(); void syncCapture('manual'); })
        .catch(() => { storageError = 'This photo could not be assigned. Try again.'; paint(); });
      return;
    }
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
  if (item.kind === 'photo') {
    const needsVehicle = !item.target || attention;
    return `<li class="card"><strong>Photo · ${e(item.payload.name)}</strong>
      <p><img data-photo-preview="${e(item.captureId)}" alt="Queued photo ${e(item.payload.name)}" style="max-width:160px"></p>
      ${item.target ? `<p>${e(item.target.label)}</p>` : '<p>Not assigned to a vehicle yet.</p>'}
      <p class="muted">${e(new Date(item.capturedAt).toLocaleString())} · ${item.state === 'waiting' && item.target ? 'On this phone — will upload' : reason}</p>
      ${agedCaptureLine(item) ? `<p>${e(agedCaptureLine(item))}</p>` : ''}
      ${item.lastError ? `<p>${e(item.lastError)}</p>` : ''}
      ${attention ? `<button type="button" data-save-photo="${e(item.captureId)}">Save to phone</button> ` : ''}
      ${attention && item.target ? `<button type="button" data-retry="${e(item.captureId)}">Try again</button> ` : ''}
      ${needsVehicle && item.state !== 'syncing' ? `${assignVehicles.length
        ? `<label>Vehicle<select data-assign-vehicle><option value="">Choose a vehicle…</option>${assignVehicles.map(vehicle => `<option value="${e(vehicle.id)}">${e(vehicle.label)}</option>`).join('')}</select></label>`
        : `<label>Vehicle ID<input data-assign-vehicle type="text" autocomplete="off"></label><label>Vehicle name<input data-assign-label type="text" autocomplete="off"></label>`}<button type="button" data-assign="${e(item.captureId)}">Assign to vehicle</button> <a class="button" href="#/new">Stock this vehicle first</a> ` : ''}
      ${item.state !== 'syncing' ? `<button type="button" data-discard="${e(item.captureId)}">Discard</button>` : ''}</li>`;
  }
  return `<li class="card"><strong>${item.kind === 'lead' ? 'Lead start' : 'Note'} · ${e(item.label)}</strong>${vehicle ? `<p>${e(vehicle)}</p>` : ''}<p class="muted">${e(new Date(item.capturedAt).toLocaleString())} · ${reason}</p>${agedCaptureLine(item) ? `<p>${e(agedCaptureLine(item))}</p>` : ''}${item.lastError ? `<p>${e(item.lastError)}</p>` : ''}${item.kind === 'note' ? `<label>Note text<textarea readonly>${e(item.payload.summary)}</textarea></label>` : ''}${item.kind === 'lead' && !attention ? `<a class="button" href="#/capture/lead/${e(item.captureId)}">Add note</a> ` : ''}${item.state !== 'syncing' ? `<button type="button" data-discard="${e(item.captureId)}">Discard</button>` : ''}</li>`;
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
    const html = `${!enabled ? `<p>${captureOff}</p>` : ''}${storageError ? `<p role="alert">${e(storageError)}</p>` : ''}${storagePersistenceNotice(storagePersistent) ? `<p>${e(storagePersistenceNotice(storagePersistent))}</p>` : ''}
      ${items.length ? `<ul class="capture-items">${items.map(captureItemHtml).join('')}</ul>` : '<p>No work is waiting on this phone.</p>'}
      ${receipts.length ? `<h2>Synced</h2><ul>${receipts.map(receipt => receipt.leadId
        ? `<li><a href="#/leads/${e(receipt.leadId)}">View synced lead</a>${receipt.duplicates ? ' · Possible duplicate customer. Review before contacting them.' : ''} <button type="button" data-dismiss-receipt="${e(receipt.captureId)}">Dismiss</button></li>`
        : `<li>${e(receipt.note ?? 'Synced.')} <button type="button" data-dismiss-receipt="${e(receipt.captureId)}">Dismiss</button></li>`).join('')}</ul>` : ''}`;
    if (body.dataset.rendered !== html) {
      body.innerHTML = html; body.dataset.rendered = html;
      // Queued photos stay viewable on the phone (including Needs attention
      // items whose vehicle is gone): fill each preview from its Blob.
      for (const item of items) {
        if (item.kind !== 'photo') continue;
        const img = body.querySelector<HTMLImageElement>(`img[data-photo-preview="${CSS.escape(item.captureId)}"]`);
        if (img) img.src = URL.createObjectURL(item.blob);
      }
    }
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
