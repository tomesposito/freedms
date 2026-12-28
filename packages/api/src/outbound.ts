// Local operator records only. Prospects have no tenant, financial records or outbox events.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SESClient } from '@aws-sdk/client-ses';

const reasons = ['opt-out', 'hard-bounce', 'complaint', 'manual'] as const;
type Suppression = {email: string; reason: typeof reasons[number]; at: string};
type Row = {row: number; dealerName: string; email: string};
type Contact = Row & {
  state: string;
  licenseDate: string;
  sourceUrl: string;
  at: string;
  tokenHash: string;
  pilotRequestedAt: string | null;
};
type Skip = Row & {reason: string};
interface BatchLog {
  batchId: string;
  mode: 'DRY RUN';
  startedAt: string;
  finishedAt: string;
  renderedCount: number;
  suppressedCount: number;
  rejectedCount: number;
  contacts: Contact[];
  suppressed: Skip[];
  rejected: Skip[];
}
interface History {
  summary: {mode: 'DRY RUN'; cumulativeSends: number; attributedPilotRequests: number; complaints: number};
  suppressions: Suppression[];
  batches: BatchLog[];
}

const clean = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const mailbox = /^[a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i;
const singleLine = (text: string) => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(text);
const now = () => new Date().toISOString();

function validBatchId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parts = /^m-(\d{4})(\d{2})(\d{2})-freedms-outbound-\d{3}$/.exec(value);
  if (!parts) return false;
  const date = parts.slice(1).join('-');
  const parsed = new Date(date);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(date);
}

function config(env: NodeJS.ProcessEnv) {
  if ((env.OUTBOUND_SEND_ENABLED ?? 'false') !== 'false') throw new Error('live sending is not enabled in this build');
  const from = clean(env.OUTBOUND_MAIL_FROM);
  if (!mailbox.test(from) || !from.toLowerCase().endsWith('@invites.freedms.co')) {
    throw new Error('OUTBOUND_MAIL_FROM must be a mailbox on invites.freedms.co');
  }
  const postal = clean(env.OUTBOUND_POSTAL_ADDRESS);
  if (!postal || !singleLine(postal)) throw new Error('OUTBOUND_POSTAL_ADDRESS must contain a physical address on one line');
  const cap = env.OUTBOUND_BATCH_CAP ?? '50';
  if (!/^([1-9]|[1-4]\d|50)$/.test(cap)) throw new Error('OUTBOUND_BATCH_CAP must be an integer from 1 to 50');
  // The access form is on the public site, not the authenticated app origin.
  const base = clean(env.OUTBOUND_APP_BASE_URL) || 'https://freedms.co';
  if (!URL.canParse(base) || !base.startsWith('https://') || new URL(base).origin !== base.replace(/\/$/, '')) {
    throw new Error('OUTBOUND_APP_BASE_URL must be an HTTPS origin');
  }
  return {from, postal, cap: Number(cap), base};
}

// Template B. Only the private review contains the raw invite.
function invitation(settings: ReturnType<typeof config>, batchId: string, row: Row, contact: string, token: string) {
  const url = new URL('/?invite=' + token + '#signup', settings.base);
  return `To: ${row.email}
From: ${settings.from}
Subject: An invitation to try the freeDMS pilot
X-FreeDMS-Batch-ID: ${batchId}

Hi ${contact || row.dealerName + ' team'},

Would you like to try freeDMS at ${row.dealerName}? You can track inventory, see which cars need work and follow up with buyers in one place. The pilot lets you try it with sample cars and deals.

Request pilot access here:
${url}

freeDMS
${settings.postal}
To unsubscribe, reply with "unsubscribe" to ${settings.from}.
`;
}

function load(path: string): History {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return {summary: {mode: 'DRY RUN', cumulativeSends: 0, attributedPilotRequests: 0, complaints: 0}, suppressions: [], batches: []};
  }
}

function stage(path: string, text: string) {
  const temp = path + '.' + randomUUID();
  writeFileSync(temp, text, {mode: 0o600, flag: 'wx'});
  return temp;
}

// Serialize suppression changes and batch decisions across CLI processes.
function update<T>(env: NodeJS.ProcessEnv, change: (history: History, dir: string) => T): T {
  const dir = clean(env.OUTBOUND_STORE_DIR);
  if (!dir) throw new Error('OUTBOUND_STORE_DIR is required');
  mkdirSync(dir, {recursive: true, mode: 0o700});
  const lock = join(dir, '.lock');
  const path = join(dir, 'history.json');
  mkdirSync(lock);
  try {
    const history = load(path);
    const result = change(history, dir);
    renameSync(stage(path, JSON.stringify(history, null, 2) + '\n'), path);
    return result;
  } finally {
    rmdirSync(lock);
  }
}

function render(history: History, settings: ReturnType<typeof config>, batchId: string, rows: unknown[]) {
  const log: BatchLog = {batchId, mode: 'DRY RUN', startedAt: now(), finishedAt: '',
    renderedCount: 0, suppressedCount: 0, rejectedCount: 0, contacts: [], suppressed: [], rejected: []};
  const prior = history.batches.flatMap(batch => batch.contacts);
  const dealers = new Set<string>();
  const messages: string[] = [];
  for (const [index, input] of rows.entries()) {
    const fields = (input ?? {}) as Record<string, unknown>;
    const email = clean(fields.email).toLowerCase();
    const dealerName = clean(fields.dealerName);
    const dealer = dealerName.toLowerCase().replace(/\s+/g, ' ');
    const contact = clean(fields.contactName);
    const source = clean(fields.sourceUrl);
    const row = {row: index + 1, email, dealerName};
    const errors: string[] = [];
    if (!mailbox.test(email)) errors.push('missing or invalid email');
    if (!/^https?:\/\//i.test(source) || !URL.canParse(source)) errors.push('missing or invalid source URL');
    if (!dealerName || !singleLine(dealerName + contact)) errors.push('missing dealer or invalid name');
    if (errors.length) {
      log.rejected.push({...row, reason: errors.join(', ')});
      continue;
    }
    const blocked = history.suppressions.find(item => item.email === email);
    if (blocked) {
      log.suppressed.push({...row, reason: blocked.reason});
      continue;
    }
    if (dealers.has(dealer) || log.contacts.some(item => item.email === email)) {
      log.rejected.push({...row, reason: 'duplicate dealer or email'});
      continue;
    }
    if (prior.filter(item => item.email === email).length >= 2) {
      log.rejected.push({...row, reason: 'two-contact limit reached'});
      continue;
    }
    const token = randomBytes(32).toString('hex');
    messages.push(invitation(settings, batchId, row, contact, token));
    dealers.add(dealer);
    log.contacts.push({...row, state: clean(fields.state), licenseDate: clean(fields.licenseDate), sourceUrl: source,
      at: now(), tokenHash: createHash('sha256').update(token).digest('hex'), pilotRequestedAt: null});
  }
  log.renderedCount = messages.length;
  log.suppressedCount = log.suppressed.length;
  log.rejectedCount = log.rejected.length;
  log.finishedAt = now();
  history.batches.push(log);
  history.summary.cumulativeSends += messages.length;
  return {log, messages};
}

// Keep the SES injection boundary testable without constructing a client or exposing a send path.
export function outboundFromEnv(env: NodeJS.ProcessEnv = process.env, _client?: Pick<SESClient, 'send'>) {
  function suppress(address: string, reason: string) {
    const email = clean(address).toLowerCase();
    if (!mailbox.test(email)) throw new Error('Invalid suppression email');
    const kind = reasons.find(value => value === reason);
    if (!kind) throw new Error('Expected suppression reason ' + reasons.join(', '));
    return update(env, history => {
      const existing = history.suppressions.find(item => item.email === email && item.reason === kind);
      if (existing) return existing;
      const entry = {email, reason: kind, at: now()};
      history.suppressions.push(entry);
      if (kind === 'complaint') history.summary.complaints++;
      return entry;
    });
  }
  return {
    suppress,
    unsubscribe: (email: string) => suppress(email, 'opt-out'),
    review(input: unknown) {
      const settings = config(env);
      const {batchId, rows} = (input ?? {}) as Record<string, unknown>;
      if (!validBatchId(batchId)) {
        throw new Error('Expected batch ID m-<yyyymmdd>-freedms-outbound-<nnn>');
      }
      if (!Array.isArray(rows)) throw new Error('Expected a JSON rows array');
      if (rows.length > settings.cap) throw new Error(`Batch of ${rows.length} exceeds cap of ${settings.cap}`);
      let temp: string | undefined;
      try {
        const result = update(env, (history, dir) => {
          if (history.batches.some(batch => batch.batchId === batchId)) throw new Error('Batch ID already reviewed');
          const {log, messages} = render(history, settings, batchId, rows);
          const reviewPath = join(dir, batchId + '.txt');
          temp = stage(reviewPath, messages.join('\n'));
          return {log, reviewPath};
        });
        // Publish only after the contact limit and token hashes are durable.
        renameSync(temp!, result.reviewPath);
        return result;
      } catch (error) {
        if (temp) unlinkSync(temp);
        throw error;
      }
    }
  };
}
