export interface CaptureOwner { tenantId: string; userId: string }
export type CaptureTarget = {kind: 'vehicle' | 'lead' | 'lead-capture'; id: string; label: string};
export type CaptureDraft =
  | {kind: 'lead'; payload: Record<string, unknown>; target: CaptureTarget | null; label: string}
  | {kind: 'note'; payload: {summary: string}; target: CaptureTarget; label: string};
export type CaptureItem = CaptureDraft & CaptureOwner & {
  captureId: string; capturedAt: string; order: number; bytes: number;
  state: 'waiting' | 'syncing' | 'attention'; attempts: number; nextAttempt: number;
  lastError?: string; lease?: string;
};
export interface CaptureStore {
  list(): Promise<CaptureItem[]>;
  edit<T>(change: (items: CaptureItem[]) => {result: T; put?: CaptureItem[]; remove?: string[]}): Promise<T>;
}
export interface CaptureAck { captureId: string; lead?: {id: string}; duplicateCustomerIds?: string[] }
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

function targetKey(item: CaptureItem): string {
  if (item.kind === 'lead' && !item.target) return `lead-capture:${item.captureId}`;
  return `${item.target!.kind}:${item.target!.id}`;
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

  async list(): Promise<CaptureItem[]> {
    return this.own(await this.store.list());
  }

  private own(items: CaptureItem[]): CaptureItem[] {
    return items.filter(item => belongs(item, this.owner)).sort((a, b) => a.order - b.order);
  }

  async add(draft: CaptureDraft, initialNote?: string): Promise<void> {
    const capturedAt = new Date(this.now()).toISOString(), captureId = crypto.randomUUID();
    const drafts: (CaptureDraft & {captureId: string})[] = [{...draft, captureId}];
    if (draft.kind === 'lead' && initialNote) drafts.push({
      kind: 'note', label: draft.label, payload: {summary: initialNote}, captureId: crypto.randomUUID(),
      target: {kind: 'lead-capture', id: captureId, label: draft.label},
    });
    await this.store.edit(items => {
      if (!this.active()) throw new Error('Sign in again before saving work on this phone.');
      const lastOrder = items.reduce((last, item) => Math.max(last, item.order), 0);
      const put = drafts.map((entry, index): CaptureItem => {
        const item: CaptureItem = {...entry, ...this.owner, capturedAt, order: lastOrder + index + 1,
          state: 'waiting', attempts: 0, nextAttempt: 0, bytes: 0};
        item.bytes = new TextEncoder().encode(JSON.stringify(item)).byteLength;
        return item;
      });
      captureCapacity(items, put);
      return {result: undefined, put};
    });
    this.changed();
  }

  async discard(captureId: string): Promise<void> {
    await this.store.edit(items => {
      const item = this.own(items).find(candidate => candidate.captureId === captureId);
      if (!this.active() || !item || item.state === 'syncing') return {result: undefined};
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
        const heads = new Map<string, CaptureItem>();
        const items = await this.list();
        for (const item of items) if (!heads.has(targetKey(item))) heads.set(targetKey(item), item);
        const ready = [...heads.values()].filter(item => {
          if (failures.length || this.paused || !this.active() || inflight.has(targetKey(item)) || !remaining.has(item.captureId) || item.state === 'attention') return false;
          if (item.target?.kind === 'lead-capture' && items.some(parent => parent.kind === 'lead' && parent.captureId === item.target?.id)) return false;
          if (item.state === 'syncing') return item.nextAttempt <= this.now();
          return trigger === 'manual' || item.nextAttempt <= this.now() ||
            (trigger === 'open' && item.attempts > retryDelays.length);
        });
        for (const item of ready) {
          const key = targetKey(item);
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
        if (!items.some(candidate => candidate.captureId === item.captureId && candidate.lease === lease)) return {result: undefined};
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
    const removed = await this.store.edit(items => items.some(candidate => candidate.captureId === item.captureId)
      ? {result: true, remove: [item.captureId]} : {result: false});
    if (removed) this.acknowledged(item, ack);
    this.changed();
  }
}

export function captureBanner(online: boolean, enabled: boolean, items: CaptureItem[], syncing: boolean,
  synced: boolean, paused: boolean): string {
  const attention = items.filter(item => item.state === 'attention').length;
  if (paused && items.length) return 'Sign in to sync work on this phone.';
  const review = attention === 1 ? '1 item needs your review' : `${attention} items need your review`;
  const waiting = items.length - attention;
  if (!online) return `You're offline. ${enabled ? 'New work is saved on this phone and will sync.' : captureOff}${waiting ? ` ${waiting} waiting` : ''}${attention ? ` · ${review}` : ''}`;
  if (syncing && waiting) return `Back online. Syncing ${waiting} items…`;
  if (attention) return review;
  if (items.length) return `${items.length} waiting`;
  return synced ? 'All synced.' : '';
}
