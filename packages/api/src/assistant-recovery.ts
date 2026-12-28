import type { AssistantLedgerEntry } from '@freedms/shared';
import type { PendingAssistantRefund } from './repository.js';

export const SITE_CHAT_RESERVATION_EXPIRY_MS = 10 * 60_000;
export const ASSISTANT_RECOVERY_LIMIT = 8;

export function dueKey(row: AssistantLedgerEntry) {
  // Expiry is strict. A failed response, in contrast, is owed immediately.
  const due = Date.parse(row.createdAt) + (row.actionClass === 'answer' ? SITE_CHAT_RESERVATION_EXPIRY_MS + 1 : 0);
  return new Date(due).toISOString() + '#' + row.id;
}

function legacyOrder(a: AssistantLedgerEntry, b: AssistantLedgerEntry) {
  return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

// Indexed min-heap. Removing a confirmed or refunded turn touches only its
// ancestors or descendants, even if many newer turns are still in flight.
export class RecoveryQueue {
  private heap: {key: string; row: PendingAssistantRefund}[] = [];
  private positions = new Map<string, number>();

  private place(index: number, item: typeof this.heap[number]) {
    this.heap[index] = item;
    this.positions.set(item.row.id, index);
  }
  private insert(index: number, item: typeof this.heap[number]) {
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (this.heap[parent].key <= item.key) break;
      this.place(index, this.heap[parent]);
      index = parent;
    }
    this.place(index, item);
  }
  add(row: PendingAssistantRefund) {
    this.remove(row.id);
    this.insert(this.heap.length, {key: dueKey(row), row});
  }
  remove(id: string) {
    const position = this.positions.get(id);
    if (position === undefined) return;
    let index = position;
    this.positions.delete(id);
    const last = this.heap.pop()!;
    if (index === this.heap.length) return;
    while (2 * index + 1 < this.heap.length) {
      let child = 2 * index + 1;
      if (this.heap[child + 1]?.key < this.heap[child].key) child++;
      if (this.heap[child].key >= last.key) break;
      this.place(index, this.heap[child]);
      index = child;
    }
    this.insert(index, last);
  }
  due(now: Date) {
    const result: PendingAssistantRefund[] = [];
    const frontier = this.heap.length ? [0] : [];
    for (let i = 0; frontier.length && i < ASSISTANT_RECOVERY_LIMIT; i++) {
      frontier.sort((a, b) => this.heap[a].key < this.heap[b].key ? 1 : -1);
      const index = frontier.pop()!;
      const {key, row} = this.heap[index];
      if (row.actionClass !== 'answer' || key < now.toISOString() + '~') result.push(row);
      for (const child of [2 * index + 1, 2 * index + 2]) if (child < this.heap.length) frontier.push(child);
    }
    return structuredClone(result);
  }
}

// Pre-category rows are immutable but keyed by id, not time. Discover a
// bounded group of answers and sum each chronological prefix in page-sized
// steps. Only pages with unpaid markers need a second pass. The cursor is
// advanced after import so a crash can safely repeat the conditional import.
export interface LegacyProgress {
  version: number;
  cursor?: string;
  offset?: number;
  replay?: string;
  pending?: {answer: AssistantLedgerEntry; marker: AssistantLedgerEntry; spent: number}[];
  done?: boolean;
}
export async function legacyStep(state: LegacyProgress, allotment: number,
  page: (cursor?: string) => Promise<{rows: AssistantLedgerEntry[]; next?: string}>,
  read: (id: string) => Promise<AssistantLedgerEntry | undefined>,
  publish: (marker: PendingAssistantRefund) => Promise<boolean>): Promise<LegacyProgress> {
  const version = state.version + 1;
  const {rows, next} = await page(state.pending ? state.replay : state.cursor);
  const pending = state.pending ?? [];
  let cursor = state.pending ? state.cursor : next;
  let offset = state.pending ? state.offset : undefined;
  if (!state.pending) {
    // One physical ledger row can contain a batch of up to 201 debits.
    const answers = rows.filter(row => !row.funding && row.actionClass === 'answer' && row.action === 'website-chat-answer');
    const first = state.offset ?? 0;
    if (answers.length > first + ASSISTANT_RECOVERY_LIMIT) {
      cursor = state.cursor;
      offset = first + ASSISTANT_RECOVERY_LIMIT;
    }
    for (const answer of answers.slice(first, first + ASSISTANT_RECOVERY_LIMIT)) {
      const marker = await read(answer.id + '-refund-pending');
      if (marker?.action !== 'website-chat-answer-refund-pending' ||
          await read(answer.id + '-delivered') || await read(answer.id + '-refund')) continue;
      pending.push({answer, marker, spent: 0});
    }
  }
  const resume = {version, ...(cursor && {cursor}), ...(offset && {offset})};
  if (!state.pending && pending.length && state.cursor) return {...resume, pending};
  for (const candidate of pending) {
    for (const row of rows) if (!row.funding && legacyOrder(row, candidate.answer) <= 0) candidate.spent += row.credits;
  }
  if (pending.length && next) return {...resume, pending, replay: next};
  for (const {answer, marker, spent} of pending) {
    const topUp = Math.min(answer.credits, Math.max(0, spent - allotment));
    await publish({...marker, legacyFunding: {topUp, adjustment: 0}});
  }
  return cursor || offset ? resume : {version, done: true};
}
