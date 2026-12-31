const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { Module } = require('node:module');
const template = JSON.parse(readFileSync(new URL('../../infra/support-email.template.json', `file://${__filename}`)));
const compiled = new Module(__filename);
compiled._compile(template.Resources.Function.Properties.Code.ZipFile, __filename);
const { forward, settings, rawMessage } = compiled.exports;
const env = { MAIL_BUCKET: 'test-mail-bucket', MAIL_SUPPORT: 'support@freedms.co', MAIL_SENDER: 'support@freedms.co', MAIL_DESTINATION: 'owner@example.com' };
const event = (recipient = env.MAIL_SUPPORT) => ({ Records: [{ eventSource: 'aws:ses', ses: { mail: { messageId: 'test-message' }, receipt: { recipients: [recipient], spamVerdict: { status: 'PASS' }, virusVerdict: { status: 'PASS' } } } }] });
const original = Buffer.from('From: sender@example.net\r\nTo: support@freedms.co\r\nBcc: attacker@example.net\r\nSubject: Test verification\r\n\r\nSynthetic verification code 123456.');
function fixture() {
  const receipts = new Map(), sent = [];
  return { sent, io: {
    size: async () => original.length,
    read: async () => original,
    claim: async (_, key, value) => { if (receipts.has(key)) return false; receipts.set(key, value); return true; },
    receipt: async (_, key) => receipts.get(key),
    complete: async (_, key, value) => receipts.set(key, value),
    send: async (sender, destination, bytes) => { sent.push({ sender, destination, bytes }); return 'outbound-id'; },
  } };
}
test('forwards only to the configured destination and preserves the original message', async () => {
  const { io, sent } = fixture();
  assert.equal((await forward(event(), env, io)).state, 'sent');
  assert.equal(sent[0].destination, env.MAIL_DESTINATION);
  const forwarded = sent[0].bytes.toString();
  assert(!forwarded.split('\r\n\r\n')[0].includes('Bcc:'));
  assert(forwarded.includes(original.toString('base64').match(/.{1,76}/g).join('\r\n')));
});
test('does not forward duplicates', async () => {
  const { io, sent } = fixture();
  await forward(event(), env, io);
  assert.equal((await forward(event(), env, io)).state, 'duplicate');
  assert.equal(sent.length, 1);
});
test('rejects other aliases and failed malware verdicts', async () => {
  const { io, sent } = fixture();
  await assert.rejects(forward(event('other@freedms.co'), env, io), /MAIL_ENVELOPE_DENIED/);
  const unsafe = event(); unsafe.Records[0].ses.receipt.virusVerdict.status = 'FAIL';
  await assert.rejects(forward(unsafe, env, io), /MAIL_QUARANTINED/);
  assert.equal(sent.length, 0);
});
test('rejects forwarding loops and oversized messages', () => {
  assert.throws(() => settings({ ...env, MAIL_DESTINATION: env.MAIL_SUPPORT }), /MAIL_CONFIGURATION_INVALID/);
  assert.throws(() => rawMessage(Buffer.alloc(26 * 1024 * 1024), settings(env), [env.MAIL_SUPPORT]), /MAIL_SIZE_LIMIT/);
});
test('does not resend after an ambiguous provider failure', async () => {
  const { io } = fixture(); let attempts = 0;
  io.send = async () => { attempts++; throw Error('provider timeout'); };
  await assert.rejects(forward(event(), env, io), /MAIL_SEND_RECONCILIATION_REQUIRED/);
  await assert.rejects(forward(event(), env, io), /MAIL_RECONCILIATION_REQUIRED/);
  assert.equal(attempts, 1);
});
