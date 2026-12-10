export interface CaptureOwner { tenantId: string; userId: string }
export type CaptureTarget = {kind: 'vehicle' | 'lead' | 'lead-capture'; id: string; label: string};
export type CaptureDraft =
  | {kind: 'lead'; payload: Record<string, unknown>; target: CaptureTarget | null; label: string}
  | {kind: 'note'; payload: {summary: string}; target: CaptureTarget; label: string}
  | {kind: 'photo'; payload: {name: string; type: string}; blob: Blob; target: CaptureTarget | null; label: string};
export type CaptureItem = CaptureDraft & CaptureOwner & {
  captureId: string; capturedAt: string; order: number; bytes: number;
  state: 'waiting' | 'syncing' | 'attention'; attempts: number; nextAttempt: number;
  lastError?: string; lease?: string;
};
export type CaptureReceipt = CaptureOwner & {
  kind: 'receipt'; captureId: string; leadId?: string; duplicates: number; note?: string;
};
export type CaptureRecord = CaptureItem | CaptureReceipt;

export interface CaptureStore {
  list(): Promise<CaptureRecord[]>;
  edit<T>(change: (items: CaptureRecord[]) => {result: T; put?: CaptureRecord[]; remove?: string[]}): Promise<T>;
}
export interface CaptureAck { captureId: string; lead?: {id: string}; duplicateCustomerIds?: string[]; note?: string }
export const captureOff = 'Offline capture is off for this workspace.';
export const connectionNeeded = 'Needs a connection — the assistant is online-only.';
const minute = 60000;
const retryDelays = [minute, 5 * minute, 15 * minute];

export function belongs(item: CaptureOwner, owner: CaptureOwner): boolean {
  return item.tenantId === owner.tenantId && item.userId === owner.userId;
}

export function captureCapacity(items: CaptureItem[], additional: CaptureItem[]): void {
  if (items.length + additional.length > 100 ||
    [...items, ...additional].reduce((total, item) => total + item.bytes, 0) > 200_000_000) {
    throw new Error('This phone’s capture queue is full. Sync some work before adding more.');
  }
}

async function targetKey(item: CaptureItem): Promise<string> {
  // An unassigned photo has no target to order against and must never sync
  // until the dealer assigns a vehicle — its key is its own captureId and
  // the sync loop skips it (see CaptureQueue.sync).
  if (item.kind === 'photo' && !item.target) return `photo:${item.captureId}`;
  if (item.target?.kind === 'vehicle') return `vehicle:${item.target.id}`;
  if (item.target?.kind === 'lead') return `lead:${item.target.id}`;
  // Match the server's captureKey, including for previously stored notes
  // whose parent lead was acknowledged before this version of the app.
  const captureId = item.target?.id ?? item.captureId;
  const source = new TextEncoder().encode(JSON.stringify([item.tenantId, item.userId, captureId]));
  const hash = await crypto.subtle.digest('SHA-256', source);
  const id = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  return `lead:${id}`;
}

async function eligibleHeads(items: CaptureItem[]): Promise<Map<string, CaptureItem>> {
  const keys = await Promise.all(items.map(targetKey));
  const heads = new Map<string, CaptureItem>();
  const parents = new Set(items.filter(item => item.kind === 'lead').map(item => item.captureId));
  items.forEach((item, index) => {
    const key = keys[index];
    if (heads.has(key)) return;
    heads.set(key, item);
  });
  for (const [key, item] of heads) {
    if (item.target?.kind === 'lead-capture' && parents.has(item.target.id)) heads.delete(key);
  }
  return heads;
}

export async function nextCaptureAttempt(items: CaptureItem[]): Promise<number> {
  const heads = await eligibleHeads(items);
  // Unassigned photos are not schedulable — they wait for a dealer, not a
  // deadline — so they never drive the wake timer (a zero deadline would
  // spin the sync scheduler while the app sits online).
  return Math.min(...Array.from(heads.values(), item => item.state === 'attention' || (item.kind === 'photo' && !item.target) ? Infinity : item.nextAttempt));
}

export class CaptureQueue {
  private running = false;
  private paused = false;
  constructor(private store: CaptureStore, readonly owner: CaptureOwner,
    private send: (item: CaptureItem) => Promise<CaptureAck>,
    private changed: () => void,
    private acknowledged: (item: CaptureItem, ack: CaptureAck) => void,
    private active: () => boolean,
    private now = Date.now) {}

  get syncing() { return this.running; }
  get signInNeeded() { return this.paused; }
  get isActive() { return this.active(); }

  pause(): void { this.paused = true; }
  resume(): void { this.paused = false; }

  async snapshot(): Promise<{items: CaptureItem[]; receipts: CaptureReceipt[]}> {
    const records = await this.store.list();
    return {
      items: this.own(records),
      receipts: records.filter((record): record is CaptureReceipt => record.kind === 'receipt' && belongs(record, this.owner)),
    };
  }

  async list(): Promise<CaptureItem[]> {
    return this.own(await this.store.list());
  }

  private own(items: CaptureRecord[]): CaptureItem[] {
    return items.filter((item): item is CaptureItem => item.kind !== 'receipt' && belongs(item, this.owner)).sort((a, b) => a.order - b.order);
  }

  async add(draft: CaptureDraft, initialNote?: string, captureId: string = crypto.randomUUID()): Promise<void> {
    const capturedAt = new Date(this.now()).toISOString();
    const drafts: (CaptureDraft & {captureId: string})[] = [{...draft, captureId}];
    if (draft.kind === 'lead' && initialNote) drafts.push({
      kind: 'note', label: draft.label, payload: {summary: initialNote}, captureId: crypto.randomUUID(),
      target: {kind: 'lead-capture', id: captureId, label: draft.label},
    });
    await this.store.edit(items => {
      if (!this.active()) throw new Error('Sign in again before saving work on this phone.');
      if (items.some(item => item.captureId === captureId)) throw new Error('This work is already on this phone.');
      const pending = items.filter((item): item is CaptureItem => item.kind !== 'receipt');
      const lastOrder = pending.reduce((last, item) => Math.max(last, item.order), 0);
      const put = drafts.map((entry, index): CaptureItem => {
        const item: CaptureItem = {...entry, ...this.owner, capturedAt, order: lastOrder + index + 1,
          state: 'waiting', attempts: 0, nextAttempt: 0, bytes: 0};
        // A photo's bytes are its Blob (counted toward the 200 MB queue cap
        // at capture); everything else is its serialized record.
        item.bytes = entry.kind === 'photo' ? entry.blob.size
          : new TextEncoder().encode(JSON.stringify(item)).byteLength;
        return item;
      });
      captureCapacity(pending, put);
      return {result: undefined, put};
    });
    this.changed();
  }

  /** Assign an unassigned photo to a vehicle (a dealer decision made in the
   * queue list once inventory is reachable). A photo in Needs attention for
   * a deleted vehicle can be reassigned the same way. */
  async assign(captureId: string, target: CaptureTarget): Promise<void> {
    await this.store.edit(items => {
      const item = this.own(items).find(candidate => candidate.captureId === captureId);
      if (!this.active() || !item || item.kind !== 'photo' || item.state === 'syncing') return {result: undefined};
      return {result: undefined, put: [{...item, target, label: target.label,
        state: 'waiting' as const, attempts: 0, nextAttempt: 0, lastError: undefined}]};
    });
    this.changed();
  }

  async discard(captureId: string): Promise<void> {
    await this.store.edit(items => {
      const item = items.find(candidate => candidate.captureId === captureId && belongs(candidate, this.owner));
      if (!this.active() || !item || (item.kind !== 'receipt' && item.state === 'syncing')) return {result: undefined};
      if (item.kind === 'receipt') return {result: undefined, remove: [captureId]};
      // Keep dependent notes available for copying, even after the lead is discarded.
      const put = this.own(items).filter(candidate => candidate.target?.kind === 'lead-capture' &&
        candidate.target.id === captureId).map(candidate => ({
          ...candidate, state: 'attention' as const, lastError: 'The lead this note was for was discarded.',
        }));
      return {result: undefined, put, remove: [captureId]};
    });
    this.changed();
  }

  async sync(trigger: 'open' | 'manual' | 'automatic'): Promise<void> {
    if (this.running || this.paused || !this.active()) return;
    this.running = true;
    try {
      const initial = await this.list();
      if (!initial.length) return;
      const remaining = new Set(initial.map(item => item.captureId));
      this.changed();
      const inflight = new Map<string, Promise<void>>();
      const failures: unknown[] = [];
      while (remaining.size || inflight.size) {
        const heads = await eligibleHeads(await this.list());
        const ready = [...heads].filter(([key, item]) => {
          // Unassigned photos wait for a dealer decision; the engine never
          // guesses a vehicle from a photo.
          if (item.kind === 'photo' && !item.target) return false;
          if (failures.length || this.paused || !this.active() || inflight.has(key) || !remaining.has(item.captureId) || item.state === 'attention') return false;
          if (item.state === 'syncing') return item.nextAttempt <= this.now();
          return trigger === 'manual' || item.nextAttempt <= this.now() ||
            (trigger === 'open' && item.attempts > retryDelays.length);
        });
        for (const [key, item] of ready) {
          remaining.delete(item.captureId);
          inflight.set(key, this.deliver(item).catch(error => { failures.push(error); }).finally(() => { inflight.delete(key); }));
        }
        if (!inflight.size) break;
        await Promise.race(inflight.values());
      }
      if (failures.length) throw failures[0];
    } finally {
      this.running = false;
      this.changed();
    }
  }

  private async deliver(item: CaptureItem): Promise<void> {
    const lease = crypto.randomUUID();
    const claimed = await this.store.edit(items => {
      const latest = this.own(items).find(candidate => candidate.captureId === item.captureId);
      if (!this.active() || !latest || latest.state !== item.state || latest.lease !== item.lease || latest.nextAttempt !== item.nextAttempt) return {result: false};
      return {result: true, put: [{...latest, state: 'syncing', lease, nextAttempt: this.now() + 2 * minute}]};
    });
    if (!claimed) return;
    let ack: CaptureAck;
    try {
      if (!this.active()) throw Object.assign(new Error('Sign in to sync work on this phone.'), {status: 401});
      ack = await this.send(item);
      if (ack?.captureId !== item.captureId) throw new Error('The server has not confirmed this item yet.');
    } catch (error) {
      const status = (error as {status?: number})?.status;
      const signIn = status === 401 || (error as {code?: string})?.code === 'CAPTURE_OWNER';
      if (signIn) this.paused = true;
      const attention = !!status && status >= 400 && status < 500 && ![401, 408, 409, 425, 429].includes(status) && !signIn;
      const attempts = item.attempts + (signIn ? 0 : 1);
      const reason = status === 404 ? 'The record this item was for is no longer available.' :
        attention && error instanceof Error ? error.message : signIn ? 'Sign in to sync work on this phone.' : 'Could not confirm delivery. The work is still on this phone.';
      const delay = retryDelays[attempts - 1];
      const nextAttempt = signIn ? 0 : delay === undefined ? Infinity : this.now() + delay;
      await this.store.edit(items => {
        if (!items.some(candidate => candidate.kind !== 'receipt' && candidate.captureId === item.captureId && candidate.lease === lease)) return {result: undefined};
        const put: CaptureItem[] = [{...item, state: attention ? 'attention' : 'waiting', attempts, lastError: reason, nextAttempt}];
        if (attention && item.kind === 'lead') {
          put.push(...this.own(items).filter(candidate => candidate.target?.kind === 'lead-capture' && candidate.target.id === item.captureId)
            .map(candidate => ({...candidate, state: 'attention' as const, lastError: 'The lead this note was for needs review.'})));
        }
        return {result: undefined, put};
      });
      this.changed();
      return;
    }
    const removed = await this.store.edit(items => {
      if (!this.own(items).some(candidate => candidate.captureId === item.captureId && candidate.lease === lease)) return {result: false};
      if (item.kind === 'lead' && ack.lead) return {result: true, put: [{
        kind: 'receipt', ...this.owner, captureId: item.captureId, leadId: ack.lead.id,
        duplicates: ack.duplicateCustomerIds?.length ?? 0,
      }]};
      // A noted ack (e.g. a photo that landed after its vehicle sold) leaves
      // a receipt in the item's place — same captureId key, so the put
      // replaces the item; the queue list shows the note until dismissed.
      if (ack.note) return {result: true, put: [{
        kind: 'receipt', ...this.owner, captureId: item.captureId, duplicates: 0, note: ack.note,
      }]};
      return {result: true, remove: [item.captureId]};
    });
    if (removed) this.acknowledged(item, ack);
    this.changed();
  }
}

const day = 24 * 60 * minute;
// D-O3: items warn as they age and are never deleted for age — removal is
// sync or the dealer's own discard, at any age.
export const captureAgeWarningDays = 7;

export function captureAgeDays(item: CaptureItem, now = Date.now()): number {
  return Math.floor((now - new Date(item.capturedAt).getTime()) / day);
}

export function isAgedCapture(item: CaptureItem, now = Date.now()): boolean {
  return captureAgeDays(item, now) >= captureAgeWarningDays;
}

export function agedCaptureLine(item: CaptureItem, now = Date.now()): string {
  if (!isAgedCapture(item, now)) return '';
  return `Waiting ${captureAgeDays(item, now)} days — open the app on a connection to sync.`;
}

// Fallback copy for the queue list when the browser has not granted
// persistent storage: the queue still works, it is just evictable, and the
// dealer should hear that plainly. Unknown state shows nothing — never
// claim either way on a browser that cannot say.
export function storagePersistenceNotice(persistent: boolean | undefined): string {
  return persistent === false
    ? 'This browser may clear work saved on this phone if storage runs low — sync when you can.'
    : '';
}

export function captureBanner(online: boolean, enabled: boolean, items: CaptureItem[], syncing: boolean,
  synced: boolean, paused: boolean, now = Date.now()): string {
  const attention = items.filter(item => item.state === 'attention').length;
  if (paused && items.length) return 'Sign in to sync work on this phone.';
  const review = attention === 1 ? '1 item needs your review' : `${attention} items need your review`;
  const waiting = items.length - attention;
  const aged = items.filter(item => isAgedCapture(item, now)).length;
  const agedNote = aged ? ` ${aged === 1 ? '1 item has' : `${aged} items have`} waited over ${captureAgeWarningDays} days.` : '';
  if (!online) return `You're offline. ${enabled ? 'New work is saved on this phone and will sync.' : captureOff}${waiting ? ` ${waiting} waiting` : ''}${attention ? ` · ${review}` : ''}${agedNote ? `.${agedNote}` : ''}`;
  if (syncing && waiting) return `Back online. Syncing ${waiting} items…${agedNote}`;
  if (attention) return agedNote ? `${review}.${agedNote}` : review;
  if (items.length) return agedNote ? `${items.length} waiting.${agedNote}` : `${items.length} waiting`;
  return synced ? 'All synced.' : '';
}
