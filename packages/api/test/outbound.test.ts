import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SESClient } from '@aws-sdk/client-ses';
import { outboundFromEnv } from '../src/outbound.js';

const dealer = {dealerName: 'Example Motors', contactName: 'Pat', email: 'pat@example.com',
  state: 'OH', licenseDate: '2026-12-01', sourceUrl: 'https://example.com/contact'};
const second = {...dealer, dealerName: 'Sample Cars', email: 'sam@example.org', contactName: undefined};
const batchId = 'm-20261228-freedms-outbound-001';
const batch = {batchId, rows: [dealer, second]};

function setup(t: TestContext, overrides: NodeJS.ProcessEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'outbound-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const env = {OUTBOUND_STORE_DIR: dir, OUTBOUND_POSTAL_ADDRESS: '123 Test St, Example, OH 00000',
    OUTBOUND_MAIL_FROM: 'pilot@invites.freedms.co', ...overrides};
  const send = t.mock.fn(async () => { throw new Error('unexpected SES call'); });
  const open = () => outboundFromEnv(env, {send});
  t.after(() => assert.equal(send.mock.callCount(), 0));
  return {dir, env, open, history: () => readFileSync(join(dir, 'history.json'), 'utf8')};
}

for (const flag of [undefined, 'false']) {
  test(`dry run with send flag ${flag} never calls SES and keeps unique tokens out of history`, t => {
    // Also catch accidental use of a new SDK client instead of the injected one.
    const sdk = t.mock.method(SESClient.prototype, 'send', () => { throw new Error('unexpected SES call'); });
    const {env, open, history} = setup(t, {OUTBOUND_SEND_ENABLED: flag});
    const {reviewPath, log} = open().review(batch);
    const messages = readFileSync(reviewPath, 'utf8').trim().split(/\n\n(?=To: )/);
    assert.equal(messages.length, 2);
    const saved = JSON.parse(history());
    assert.deepEqual(saved.batches, [log]);
    assert.equal(log.mode, 'DRY RUN');
    assert.equal(log.renderedCount, 2);
    assert.ok(log.startedAt <= log.finishedAt);
    assert.deepEqual(saved.summary, {mode: 'DRY RUN', cumulativeSends: 2, attributedPilotRequests: 0, complaints: 0});
    const tokens = messages.map((message, index) => {
      const row = batch.rows[index];
      assert.ok(message.startsWith(`To: ${row.email}\nFrom: ${env.OUTBOUND_MAIL_FROM}\nSubject: An invitation to try the freeDMS pilot\nX-FreeDMS-Batch-ID: ${batchId}\n\n`));
      assert.ok(message.includes('Hi ' + (row.contactName || row.dealerName + ' team') + ','));
      assert.ok(message.includes('track inventory'));
      assert.ok(message.includes(env.OUTBOUND_POSTAL_ADDRESS));
      assert.match(message, /To unsubscribe, reply with "unsubscribe"/);
      assert.doesNotMatch(message, /<img|MIT|open source/i);
      const token = message.match(/https:\/\/freedms\.co\/\?invite=([a-f0-9]{64})#signup/)?.[1];
      assert.ok(token);
      assert.ok(!history().includes(token));
      assert.equal(log.contacts[index].sourceUrl, row.sourceUrl);
      assert.equal(log.contacts[index].state, row.state);
      assert.equal(log.contacts[index].licenseDate, row.licenseDate);
      assert.equal(log.contacts[index].tokenHash, createHash('sha256').update(token).digest('hex'));
      return token;
    });
    assert.notEqual(tokens[0], tokens[1]);
    assert.throws(() => open().review(batch), /already reviewed/);
    assert.deepEqual(JSON.parse(history()), saved);
    assert.equal(sdk.mock.callCount(), 0);
  });
}

test('opt-outs and other suppressions persist across invocations with their reasons', t => {
  const {open, history} = setup(t);
  open().review({batchId, rows: [dealer]});
  open().unsubscribe(dealer.email.toUpperCase());
  open().suppress(second.email, 'complaint');
  open().suppress(second.email, 'complaint');
  open().suppress('bounce@example.com', 'hard-bounce');
  open().suppress('manual@example.com', 'manual');
  const {log, reviewPath} = open().review({batchId: batchId.slice(0, -1) + '2', rows: [
    ...batch.rows, {...dealer, email: 'bounce@example.com'}, {...dealer, email: 'manual@example.com'},
    {...dealer, email: 'eligible@example.com'}
  ]});
  assert.equal(log.suppressedCount, 4);
  assert.deepEqual(log.suppressed.map(row => row.reason), ['opt-out', 'complaint', 'hard-bounce', 'manual']);
  assert.equal(log.renderedCount, 1);
  assert.match(readFileSync(reviewPath, 'utf8'), /^To: eligible@example.com/);
  assert.ok(!readFileSync(reviewPath, 'utf8').includes(dealer.email));
  assert.equal(JSON.parse(history()).summary.complaints, 1);
  assert.deepEqual(JSON.parse(history()).batches[1], log);
});

test('only one invite per dealer or email per batch and one follow-up ever', t => {
  const {open, history} = setup(t);
  const first = open().review({batchId, rows: [dealer, {...second, dealerName: ' EXAMPLE  Motors '},
    {...second, email: dealer.email.toUpperCase()}]});
  assert.equal(first.log.renderedCount, 1);
  assert.equal(first.log.rejectedCount, 2);
  const next = (n: number) => open().review({batchId: batchId.slice(0, -1) + n, rows: [{...dealer, email: dealer.email.toUpperCase()}]});
  assert.equal(next(2).log.renderedCount, 1);
  const third = next(3);
  assert.equal(third.log.renderedCount, 0);
  assert.match(third.log.rejected[0].reason, /two-contact/);
  assert.equal(readFileSync(third.reviewPath, 'utf8'), '');
  assert.equal(JSON.parse(history()).summary.cumulativeSends, 2);
});

test('reject invalid rows by number and dealer without guessing missing data', t => {
  const {open} = setup(t);
  const {log, reviewPath} = open().review({batchId, rows: [{...dealer, email: ' '}, {...dealer, sourceUrl: undefined},
    {...dealer, sourceUrl: 'not a URL'}, {...dealer, email: 'a@example.com\nBcc: x@example.com'}, second]});
  assert.equal(log.rejectedCount, 4);
  assert.deepEqual(log.rejected.map(row => row.row), [1, 2, 3, 4]);
  assert.equal(log.rejected[0].dealerName, dealer.dealerName);
  assert.match(log.rejected[0].reason, /email/);
  assert.match(log.rejected[1].reason, /source URL/);
  assert.equal(log.renderedCount, 1);
  assert.ok(!readFileSync(reviewPath, 'utf8').includes(dealer.dealerName));
});

test('refuse whole batch before writing any files', t => {
  const cases: [NodeJS.ProcessEnv, unknown, RegExp][] = [
    [{}, {...batch, batchId: '../bad'}, /batch ID/],
    [{}, {...batch, batchId: 'm-20260230-freedms-outbound-001'}, /batch ID/],
    [{}, {batchId, rows: Array(51).fill(dealer)}, /exceeds cap of 50/],
    [{OUTBOUND_BATCH_CAP: '51'}, batch, /1 to 50/],
    [{OUTBOUND_BATCH_CAP: '1'}, batch, /exceeds cap of 1/],
    [{OUTBOUND_POSTAL_ADDRESS: ' '}, batch, /POSTAL_ADDRESS/],
    [{OUTBOUND_POSTAL_ADDRESS: undefined}, batch, /POSTAL_ADDRESS/],
    [{OUTBOUND_MAIL_FROM: 'info@freedms.co'}, batch, /invites.freedms.co/],
    [{OUTBOUND_MAIL_FROM: 'info@other.freedms.co'}, batch, /invites.freedms.co/],
    [{OUTBOUND_MAIL_FROM: undefined, MAIL_FROM: 'info@invites.freedms.co'}, batch, /OUTBOUND_MAIL_FROM/],
    [{OUTBOUND_SEND_ENABLED: 'true'}, batch, /live sending is not enabled in this build/]
  ];
  for (const [env, input, error] of cases) {
    const {dir, open} = setup(t, env);
    assert.throws(() => open().review(input), error);
    assert.deepEqual(readdirSync(dir), []);
  }
});
