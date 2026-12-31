import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AssistantCycle, AssistantLedgerEntry, AssistantPlan, AuthClaims, OutboxEvent } from '@freedms/shared';
import { type AssistantMeter, ANSWER_PRICE, ASSISTANT_RECOVERY_LIMIT, SITE_CHAT_RESERVATION_EXPIRY_MS, AssistantBilling, assistantCycleDates, proratedAssistantCredits, priceForTool, PHOTO_PRICE, zeroUsage } from '../src/assistant-billing.js';
import { assistantBalances } from '../src/assistant-settlement.js';
import { ASSISTANT_BACKFILL_ROWS } from '../src/dynamo.js';
import { runSiteChat, siteChatMeterFor } from '../src/site-chat.js';
import { MemoryRepositories } from '../src/memory.js';
import { createHandler } from '../src/handler.js';
import { runAssistant } from '../src/assistant.js';
import { ApiError } from '../src/errors.js';
import { tools } from '../src/mcp/tools.js';
import { LocalAssistantProvider } from '../src/local-assistant.js';
import { BedrockAssistantProvider, type AssistantProvider, type AssistantMessage } from '../src/assistant-provider.js';
const reply: AssistantMessage = {role: 'assistant', content: [{text: 'Done'}]};
function calls(...names: string[]): AssistantMessage {
  return {role: 'assistant', content: names.map((name, i): NonNullable<AssistantMessage['content']>[number] => ({toolUse: {name, toolUseId: `call-${i}`, input: name === 'search_help' ? {query: 'scan VIN'} : name === 'create_customer' ? {name: 'Test', phone: '', email: '', address: '', notes: '', consent: {status: 'unknown', timestamp: null, source: ''}} : {}}}))};
}
class Fake implements AssistantProvider {
  configured = true;
  lastUsage = {inputTokens: 10, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 2};
  count = 0;
  constructor(public script: (AssistantMessage | Error)[] = [reply]) {}
  async converse() { this.count++; const next = this.script.shift(); if (next instanceof Error) throw next; assert.ok(next); return next; }
}
async function setup(provider: AssistantProvider = new Fake(), seed = false, hosted = false) {
  const repositories = new MemoryRepositories();
  let date = new Date('2026-01-01T12:00:00Z');
  const event = (tenantId: string, type: OutboxEvent['type'], id: string, version = 1): OutboxEvent => ({id: randomUUID(), tenantId, actorId: `user-${tenantId}`, type, aggregateId: id, aggregateVersion: version, occurredAt: date.toISOString(), deliveryStatus: 'pending'});
  for (const tenant of ['A', 'B']) await repositories.forTenant(tenant).provision({id: tenant, name: tenant, createdAt: date.toISOString()},
    {id: `user-${tenant}`, name: 'Test'}, {tenantId: tenant, userId: `user-${tenant}`, role: 'admin', active: true}, event(tenant, 'tenant.created', tenant));
  const handle = createHandler(repositories, {decode: async () => {throw Error('offline');}}, () => date, undefined, undefined, undefined, undefined,
    {assistantProvider: provider, assistantSeedLocalPlan: seed, hosted});
  const auth = (tenant = 'A', user = `user-${tenant}`): AuthClaims => ({sub: user, 'custom:tenant_id': tenant, iss: 'test', aud: 'test', exp: 9999999999, token_use: 'id'});
  const get = async (path: string, tenant = 'A', user?: string) => {
    const result = await handle({method: 'GET', path, claims: auth(tenant, user)});
    return {status: result.statusCode, ...JSON.parse(result.body)};
  };
  const chat = async (tenant = 'A', user?: string) => {
    const result = await handle({method: 'POST', path: '/assistant/chat', claims: auth(tenant, user), body: JSON.stringify({messages: [{role: 'user', text: 'Find stock TEST'}]})});
    return {status: result.statusCode, ...JSON.parse(result.body)};
  };
  const plan = async (patch: Partial<AssistantPlan> = {}, tenant = 'A') => {
    const repo = repositories.forTenant(tenant), old = await repo.assistantPlan();
    const record: AssistantPlan = {id: 'assistant-plan', tenantId: tenant, tier: 'assistant', status: 'active', cycleAnchor: '2026-01-01', disabled: false, overageEnabled: false, overageCapCredits: 500, perRequestCreditCap: 25, ...old, ...patch, version: (old?.version ?? 0) + 1};
    await repo.saveAssistantPlan(record, record.version - 1, event(tenant, 'assistant-plan.updated', record.id, record.version));
  };
  const repo = repositories.forTenant('A');
  const billing = new AssistantBilling(repo, () => date);
  const actor = {tenantId: 'A', userId: 'user-A', role: 'admin' as const};
  const balance = async (credits: number) => {
    await billing.pool(actor);
    const cycle = (await repo.assistantCycle('2026-01-01'))!;
    await repo.saveAssistantCycle({...cycle, allotmentCredits: credits, version: cycle.version + 1}, cycle.version);
  };
  const member = async (id: string, active = true) => {
    const old = await repo.membership(id), version = (old?.version ?? 0) + 1;
    await repo.saveMember({id, name: id, email: `${id}@example.test`}, {tenantId: 'A', userId: id, role: 'staff', active, version}, version - 1,
      event('A', old ? (active ? 'user.reactivated' : 'user.deactivated') : 'user.added', id, version));
  };
  const settings = async (body: unknown, tenant = 'A', user?: string) => {
    const result = await handle({method: 'PUT', path: '/assistant/admin/settings', claims: auth(tenant, user), body: JSON.stringify(body)});
    return {status: result.statusCode, ...JSON.parse(result.body)};
  };
  return {handle, auth, repositories, repo, billing, actor, plan, chat, get, balance, member, settings, date: (value: string) => {date = new Date(value);}};
}
test('assistant waiting list joins, changes, leaves, grants nothing, and stays tenant-scoped', async () => {
  const s = await setup();
  assert.equal((await s.billing.admin(s.actor)).waitlist, null);
  const joined = await s.billing.joinWaitlist(s.actor, {tier: 'assistant-pro'});
  assert.equal(joined.plan, null);
  assert.equal(joined.waitlist?.tier, 'assistant-pro');
  assert.equal(joined.waitlist?.tierName, 'Assistant Pro');
  assert.equal(joined.waitlist?.requestedByName, 'Test');
  assert.equal(await s.repo.assistantPlan(), undefined);
  const changed = await s.billing.joinWaitlist(s.actor, {tier: 'assistant-heavy'});
  assert.equal(changed.waitlist?.tier, 'assistant-heavy');
  assert.equal((await s.repo.assistantWaitlist())?.version, 2);
  await assert.rejects(() => s.billing.joinWaitlist(s.actor, {tier: 'deluxe'}), /Choose a valid plan/);
  const queue = await s.repositories.assistantWaitlistQueue();
  assert.equal(queue.length, 1); assert.equal(queue[0].tenantId, 'A'); assert.equal(queue[0].tier, 'assistant-heavy');
  const billingB = new AssistantBilling(s.repositories.forTenant('B'), () => new Date());
  assert.equal((await billingB.admin({tenantId: 'B', userId: 'user-B', role: 'admin'})).waitlist, null);
  const left = await s.billing.leaveWaitlist(s.actor);
  assert.equal(left.waitlist, null);
  assert.equal(await s.repo.assistantWaitlist(), undefined);
  assert.deepEqual(await s.repositories.assistantWaitlistQueue(), []);
  await s.plan();
  await assert.rejects(() => s.billing.joinWaitlist(s.actor, {tier: 'assistant'}), /already has an AI assistant plan/);
});
test('site chat reserves immediately, refunds once, and settles delivery for one credit', async () => {
  const {billing, actor, plan, balance, repo} = await setup();
  await plan(); await balance(1);
  const shopper = {tenantId: actor.tenantId, userId: 'website-chat', role: 'staff' as const};
  const first = await billing.siteChatMeter(shopper);
  const second = await billing.siteChatMeter(shopper);
  assert.ok(first?.reserve && first.releaseReservation && second?.reserve);
  assert.equal(await first.reserve('website-chat-answer', ANSWER_PRICE), undefined);
  assert.equal((await billing.pool(actor)).usedCredits, 1);
  assert.equal(await first.finish(), 1);
  assert.equal(typeof await second.reserve('website-chat-answer', ANSWER_PRICE), 'string');

  await first.releaseReservation();
  await first.releaseReservation();
  assert.equal((await billing.pool(actor)).usedCredits, 0);
  assert.equal(await first.finish(), 0);
  const rows = await repo.assistantLedger('2026-01-01');
  assert.equal(rows.length, 3, 'answer, the #284 pending-refund marker, and the refund');
  assert.equal(rows.filter(row => row.actionClass === 'refund').length, 1);
  const usage = (await billing.usage(actor)).byUser.find(row => row.userId === shopper.userId);
  assert.equal(usage?.actions, 1);
  assert.equal(usage?.credits, 0);

  assert.equal(await second.reserve('website-chat-answer', ANSWER_PRICE), undefined);
  assert.equal(await second.finish(), 1);
  assert.equal((await billing.pool(actor)).usedCredits, 1);
});

test('#284: a failed refund commit is kept and lands exactly once on retry, with the same refund id', async () => {
  const s = await setup(); await s.plan(); await s.balance(1);
  const shopper = {tenantId: s.actor.tenantId, userId: 'website-chat', role: 'staff' as const};
  const meter = await s.billing.siteChatMeter(shopper);
  assert.ok(meter?.reserve && meter.releaseReservation);
  const commit = s.repo.commitAssistantLedger;
  let failRefunds = true; const refundIds: string[] = [];
  s.repo.commitAssistantLedger = async (entries, cycle, version) => {
    if (entries.some(row => row.actionClass === 'refund')) { refundIds.push(entries[0].id); if (failRefunds) throw new Error('offline'); }
    return commit(entries, cycle, version);
  };
  assert.equal(await meter.reserve('website-chat-answer', ANSWER_PRICE), undefined);
  await meter.releaseReservation();
  assert.equal((await s.billing.pool(s.actor)).usedCredits, 1, 'a failed refund must not silently drop the debit');
  assert.equal((await s.repo.assistantLedger('2026-01-01')).filter(row => row.actionClass === 'refund').length, 0);
  failRefunds = false;
  await meter.releaseReservation();
  await meter.releaseReservation();
  s.repo.commitAssistantLedger = commit;
  assert.equal((await s.billing.pool(s.actor)).usedCredits, 0);
  const rows = await s.repo.assistantLedger('2026-01-01');
  const refunds = rows.filter(row => row.actionClass === 'refund');
  assert.equal(refunds.length, 1);
  const answer = rows.find(row => row.actionClass === 'answer')!;
  assert.equal(refunds[0].id, `${answer.id}-refund`);
  assert.ok(refundIds.length >= 2 && refundIds.every(id => id === refunds[0].id), 'every retry carries the same refund id');
  assert.equal(await meter.finish(), 0);
});

test('#284: a refund released after a paid renewal supersedes its cycle lands in the current cycle exactly once', async () => {
  const s = await setup();
  await s.plan({stripeSubscriptionId: 'sub_A', paidPeriodStart: '2026-01-01', paidPeriodEnd: '2026-02-01'});
  await s.repo.saveAssistantCycle({id: '2026-01-01', tenantId: 'A', cycleStart: '2026-01-01', cycleEnd: '2026-02-01', billedUserCount: 1, allotmentCredits: 1, topUpCredits: 0, version: 1}, 0);
  const shopper = {tenantId: s.actor.tenantId, userId: 'website-chat', role: 'staff' as const};
  const meter = await s.billing.siteChatMeter(shopper);
  assert.ok(meter?.reserve && meter.releaseReservation);
  assert.equal(await meter.reserve('website-chat-answer', ANSWER_PRICE), undefined);
  // Renewal: the January paid cycle is superseded before the turn settles.
  await s.plan({paidPeriodStart: '2026-02-01', paidPeriodEnd: '2026-03-01'});
  await s.repo.saveAssistantCycle({id: '2026-02-01', tenantId: 'A', cycleStart: '2026-02-01', cycleEnd: '2026-03-01', billedUserCount: 1, allotmentCredits: 1, topUpCredits: 0, version: 1}, 0);
  await meter.releaseReservation();
  await meter.releaseReservation();
  const january = await s.repo.assistantLedger('2026-01-01');
  assert.deepEqual(january.map(row => row.actionClass).sort(), ['answer', 'usage'], 'only the answer and its #284 pending marker sit in the superseded cycle — no refund is posted there');
  const february = await s.repo.assistantLedger('2026-02-01');
  const refunds = february.filter(row => row.actionClass === 'refund');
  assert.equal(refunds.length, 1);
  assert.equal(refunds[0].id, `${january[0].id}-refund`);
  assert.equal(refunds[0].credits, -1);
  assert.equal((await s.billing.pool(s.actor)).usedCredits, -1, 'the current pool is credited exactly once');
});

test('#323: a stale pending read after a same-cycle refund cannot credit a later cycle', async () => {
  const s = await setup();
  await s.plan();
  const meter = await s.billing.siteChatMeter(s.actor);
  assert.equal(await meter!.reserve!('website-chat-answer', ANSWER_PRICE), undefined);
  await meter!.noteRefundOwed!();
  const pending = await s.repo.pendingAssistantRefunds();
  assert.equal(pending.length, 1);
  await meter!.releaseReservation!();
  assert.deepEqual(await s.repo.pendingAssistantRefunds(), []);
  assert.equal((await s.billing.pool(s.actor)).balanceCredits, 75);
  s.date('2026-02-01');
  s.repo.pendingAssistantRefunds = async () => pending;
  let commits = 0;
  s.repo.commitAssistantLedger = async () => { commits++; };
  await s.billing.siteChatMeter(s.actor);
  assert.equal(commits, 0);
  assert.equal((await s.billing.pool(s.actor)).balanceCredits, 75);
});

test('#323: local adjustment survives a gap between active cycles', async () => {
  const s = await setup();
  await s.plan();
  const meter = await s.billing.siteChatMeter(s.actor);
  assert.equal(await meter!.reserve!('website-chat-answer', ANSWER_PRICE), undefined);
  await meter!.noteRefundOwed!();
  s.date('2026-02-01');
  await s.billing.siteChatMeter(s.actor);
  s.date('2026-04-01');
  const pool = await s.billing.pool(s.actor);
  assert.equal(pool.adjustmentCredits, 1);
  assert.equal(pool.balanceCredits, 76);
});

test('#284: concurrent releases share one attempt and a second reservation gets its own refund', async () => {
  const s = await setup(); await s.plan(); await s.balance(2);
  const shopper = {tenantId: s.actor.tenantId, userId: 'website-chat', role: 'staff' as const};
  const meter = await s.billing.siteChatMeter(shopper);
  assert.ok(meter?.reserve && meter.releaseReservation);
  assert.equal(await meter.reserve('website-chat-answer', ANSWER_PRICE), undefined);
  await Promise.all([meter.releaseReservation(), meter.releaseReservation()]);
  assert.equal(await meter.finish(), 0, 'concurrent releases must not double-count the refund in the meter total');
  assert.equal(await meter.reserve('website-chat-answer', ANSWER_PRICE), undefined);
  await meter.releaseReservation();
  assert.equal(await meter.finish(), 0);
  const rows = await s.repo.assistantLedger('2026-01-01');
  assert.equal(rows.filter(row => row.actionClass === 'refund').length, 2);
  assert.equal(new Set(rows.filter(row => row.actionClass === 'refund').map(row => row.id)).size, 2, 'each reservation refunds under its own id');
  assert.equal((await s.billing.pool(s.actor)).usedCredits, 0);
});

test('#284: a refund lost with its meter is reconciled by the next meter, from the durable marker', async () => {
  const s = await setup(); await s.plan(); await s.balance(1);
  const shopper = {tenantId: s.actor.tenantId, userId: 'website-chat', role: 'staff' as const};
  const commit = s.repo.commitAssistantLedger;
  s.repo.commitAssistantLedger = async (entries, cycle, version) => {
    if (entries.some(row => row.actionClass === 'refund')) throw new Error('offline');
    return commit(entries, cycle, version);
  };
  const first = await s.billing.siteChatMeter(shopper);
  assert.ok(first?.reserve && first.releaseReservation && first.noteRefundOwed);
  assert.equal(await first.reserve('website-chat-answer', ANSWER_PRICE), undefined);
  await first.noteRefundOwed();
  await first.releaseReservation();
  let rows = await s.repo.assistantLedger('2026-01-01');
  assert.equal(rows.filter(row => row.actionClass === 'refund').length, 0);
  assert.equal(rows.filter(row => row.action === 'website-chat-answer-refund-pending').length, 1, 'the owed refund survives the meter as a ledger marker');
  s.repo.commitAssistantLedger = commit;
  // The first meter is gone (its process ended). Creating the next meter
  // reconciles the marker before the eligibility check, even though the
  // unrefunded debit had emptied the pool.
  const second = await s.billing.siteChatMeter(shopper);
  assert.ok(second, 'reconciliation restored the pool, so the chat is available again');
  rows = await s.repo.assistantLedger('2026-01-01');
  assert.equal(rows.filter(row => row.actionClass === 'refund').length, 1);
  assert.equal((await s.billing.pool(s.actor)).usedCredits, 0);
});

test('#324: simultaneous marker and refund failures are not recorded as durable, and a later release lands the refund exactly once', async () => {
  const s = await setup(); await s.plan(); await s.balance(1);
  const shopper = {tenantId: s.actor.tenantId, userId: 'website-chat', role: 'staff' as const};
  const append = s.repo.appendAssistantLedger;
  const commit = s.repo.commitAssistantLedger;
  let appendAttempts = 0;
  s.repo.appendAssistantLedger = async () => { appendAttempts++; throw new Error('storage offline'); };
  s.repo.commitAssistantLedger = async (entries, cycle, version) => {
    if (entries.some(row => row.actionClass === 'refund')) throw new Error('storage offline');
    return commit(entries, cycle, version);
  };
  const meter = await s.billing.siteChatMeter(shopper);
  assert.ok(meter?.reserve && meter.releaseReservation && meter.noteRefundOwed);
  assert.equal(await meter.reserve('website-chat-answer', ANSWER_PRICE), undefined);
  await meter.noteRefundOwed();
  await meter.releaseReservation();
  // Nothing durable was written: no marker, no refund. The failed append
  // was retried rather than believed, and the debit still stands.
  let rows = await s.repo.assistantLedger('2026-01-01');
  assert.equal(rows.filter(row => row.action === 'website-chat-answer-refund-pending').length, 0);
  assert.equal(rows.filter(row => row.actionClass === 'refund').length, 0);
  assert.ok(appendAttempts > 1, 'unconfirmed marker writes are retried, not recorded as success');
  assert.equal(await meter.finish(), 1);
  // Storage recovers; the same meter's next release lands the refund once.
  s.repo.appendAssistantLedger = append;
  s.repo.commitAssistantLedger = commit;
  await meter.releaseReservation();
  rows = await s.repo.assistantLedger('2026-01-01');
  assert.equal(rows.filter(row => row.action === 'website-chat-answer-refund-pending').length, 1);
  assert.equal(rows.filter(row => row.actionClass === 'refund').length, 1);
  assert.equal(await meter.finish(), 0);
  assert.equal((await s.billing.pool(s.actor)).usedCredits, 0);
});

test('#324: a marker append that lands but reports failure is confirmed by read-back and never rewritten', async () => {
  const s = await setup(); await s.plan(); await s.balance(1);
  const shopper = {tenantId: s.actor.tenantId, userId: 'website-chat', role: 'staff' as const};
  const append = s.repo.appendAssistantLedger;
  let appends = 0;
  s.repo.appendAssistantLedger = async record => { appends++; await append(record); throw new Error('response lost'); };
  const meter = await s.billing.siteChatMeter(shopper);
  assert.ok(meter?.reserve && meter.releaseReservation && meter.noteRefundOwed);
  assert.equal(await meter.reserve('website-chat-answer', ANSWER_PRICE), undefined);
  await meter.noteRefundOwed();
  await meter.noteRefundOwed();
  assert.equal(appends, 1, 'the read-back confirms the durable marker, so later calls do not append again');
  await meter.releaseReservation();
  const rows = await s.repo.assistantLedger('2026-01-01');
  assert.equal(rows.filter(row => row.action === 'website-chat-answer-refund-pending').length, 1);
  assert.equal(rows.filter(row => row.actionClass === 'refund').length, 1);
  assert.equal((await s.billing.pool(s.actor)).usedCredits, 0);
});

test('#284: an unreadable original cycle blocks the cross-cycle fallback instead of risking a double credit', async () => {
  const s = await setup();
  await s.plan({stripeSubscriptionId: 'sub_A', paidPeriodStart: '2026-01-01', paidPeriodEnd: '2026-02-01'});
  await s.repo.saveAssistantCycle({id: '2026-01-01', tenantId: 'A', cycleStart: '2026-01-01', cycleEnd: '2026-02-01', billedUserCount: 1, allotmentCredits: 1, topUpCredits: 0, version: 1}, 0);
  const shopper = {tenantId: s.actor.tenantId, userId: 'website-chat', role: 'staff' as const};
  const meter = await s.billing.siteChatMeter(shopper);
  assert.ok(meter?.reserve && meter.releaseReservation);
  assert.equal(await meter.reserve('website-chat-answer', ANSWER_PRICE), undefined);
  await s.plan({paidPeriodStart: '2026-02-01', paidPeriodEnd: '2026-03-01'});
  await s.repo.saveAssistantCycle({id: '2026-02-01', tenantId: 'A', cycleStart: '2026-02-01', cycleEnd: '2026-03-01', billedUserCount: 1, allotmentCredits: 1, topUpCredits: 0, version: 1}, 0);
  const ledger = s.repo.assistantLedgerEntry;
  s.repo.assistantLedgerEntry = async () => { throw new Error('read offline'); };
  await meter.releaseReservation();
  s.repo.assistantLedgerEntry = ledger;
  assert.equal((await s.repo.assistantLedger('2026-02-01')).filter(row => row.actionClass === 'refund').length, 0,
    'with the original cycle unreadable, the refund stays pending rather than risking a second credit in the new cycle');
  await meter.releaseReservation();
  const february = await s.repo.assistantLedger('2026-02-01');
  assert.equal(february.filter(row => row.actionClass === 'refund').length, 1, 'once readable, the same release lands the refund in the current cycle');
  assert.equal((await s.repo.assistantLedger('2026-01-01')).filter(row => row.actionClass === 'refund').length, 0);
});

test('concurrent site chat meters admit exactly one turn for the last credit', async () => {
  const {billing, actor, plan, balance} = await setup();
  await plan(); await balance(1);
  const shopper = {tenantId: actor.tenantId, userId: 'website-chat', role: 'staff' as const};
  const meters = await Promise.all([billing.siteChatMeter(shopper), billing.siteChatMeter(shopper)]);
  const results = await Promise.all(meters.map(meter => {
    assert.ok(meter?.reserve);
    return meter.reserve('website-chat-answer', ANSWER_PRICE);
  }));
  assert.equal(results.filter(result => result === undefined).length, 1);
  assert.equal(results.filter(result => typeof result === 'string').length, 1);
  assert.equal((await billing.pool(actor)).usedCredits, 1);
});

test('assistant billing prices derive from registry methods and reserve photo pricing', () => {
  for (const tool of tools) assert.deepEqual(priceForTool(tool.name), ['search_help', 'submit_help_request'].includes(tool.name) ? {actionClass: 'help', credits: 0} : {actionClass: tool.method === 'GET' ? 'read' : 'write', credits: tool.method === 'GET' ? 1 : 2});
  assert.equal(priceForTool('unknown'), undefined); assert.deepEqual(PHOTO_PRICE, {actionClass: 'photo', credits: 3});
});
for (const [extra, expected] of [[[], 0], [['search_vehicles'], 1], [['create_customer'], 2]] as const) {
  test(`help with ${extra[0] ?? 'no record action'} settles ${expected} credits and records both rounds`, async () => {
    const s = await setup(new Fake([calls('search_help', ...extra), reply]));
    await s.plan();
    const result = await s.chat();
    assert.equal(result.data.creditsUsed, expected);
    assert.equal((await s.get('/assistant/pool')).data.usedCredits, expected);
    const rows = await s.repo.assistantLedger('2026-01-01');
    assert.deepEqual(rows.map(row => row.action), ['search_help', ...extra, 'provider-usage']);
    assert.equal(rows[0].actionClass, 'help');
    assert.equal(rows[0].credits, 0);
    assert.deepEqual(rows.map(row => row.inputTokens), [10, ...extra.map(() => 0), 10]);
    assert.equal(rows.reduce((sum, row) => sum + row.outputTokens, 0), 10);
  });
}
test('#380 both empty lot analytics inputs settle exactly one read credit', async () => {
  const inputs: Record<string, Record<string, never>>[] = [{'': {}}, {}];
  for (const input of inputs) {
    const request = calls('get_lot_analytics');
    request.content![0].toolUse!.input = input;
    const s = await setup(new Fake([request, reply]));
    await s.plan();
    const result = await s.chat();
    assert.equal(result.data.creditsUsed, 1);
    const rows = await s.repo.assistantLedger('2026-01-01');
    assert.deepEqual(rows.filter(row => row.credits).map(row => [row.action, row.actionClass, row.credits]),
      [['get_lot_analytics', 'read', 1]]);
  }
});

test('assistant billing debits read and write exactly; the answer after charged actions is free (D-16)', async () => {
  const s = await setup(new Fake([calls('search_vehicles', 'create_customer', 'search_vehicles'), reply])); await s.plan();
  const result = await s.chat(); assert.equal(result.status, 200); assert.equal(result.data.creditsUsed, 4);
  assert.ok(result.data.transcript.every((r: {ok: boolean}) => r.ok));
  const rows = await s.repo.assistantLedger('2026-01-01');
  assert.deepEqual(rows.map(r => r.credits), [1, 2, 1, 0]);
  assert.deepEqual(rows.map(r => r.inputTokens), [10, 0, 0, 10]);
  for (const [key, total] of Object.entries({inputTokens: 20, outputTokens: 10, cacheReadTokens: 6, cacheWriteTokens: 4})) assert.equal(rows.reduce((sum, row) => sum + row[key as 'inputTokens'], 0), total);
  assert.ok(rows.every(row => !('messages' in row) && !('input' in row)));
  assert.equal((await s.get('/assistant/pool')).data.balanceCredits, 71);
});
test('assistant billing failed tools are free and completed actions stay charged when later provider work fails', async () => {
  const s = await setup(new Fake([calls('unknown', 'get_vehicle', 'search_vehicles'), reply])); await s.plan();
  const result = await s.chat(); assert.equal(result.data.creditsUsed, 1);
  assert.deepEqual(result.data.transcript.map((r: {ok: boolean}) => r.ok), [false, false, true]);
  const failed = await setup(new Fake([calls('search_vehicles'), new Error('offline failure')])); await failed.plan();
  assert.equal((await failed.chat()).status, 500); assert.equal((await failed.repo.assistantLedger('2026-01-01')).length, 1);
});
test('assistant pool exhaustion stops mid-round and refuses the next turn before provider invocation', async () => {
  const fake = new Fake([calls('search_vehicles', 'search_vehicles', 'create_customer', 'search_vehicles')]);
  const s = await setup(fake); await s.plan(); await s.balance(2);
  const result = await s.chat(); assert.equal(result.data.creditsUsed, 2); assert.equal(result.data.transcript.length, 2); assert.match(result.data.reply, /pool is exhausted/);
  assert.equal((await s.repo.crmList('customer')).length, 0);
  assert.equal((await s.chat()).error.code, 'ASSISTANT_CREDITS_EXHAUSTED'); assert.equal(fake.count, 1);
});
test('assistant answer after a charged action is delivered even when the pool or cap is spent (D-16)', async () => {
  for (const cap of [false, true]) {
    const s = await setup(new Fake([calls('search_vehicles'), reply])); await s.plan(cap ? {perRequestCreditCap: 1} : {});
    if (!cap) await s.balance(1);
    const result = await s.chat(); assert.equal(result.data.creditsUsed, 1); assert.equal(result.data.reply, 'Done');
    const rows = await s.repo.assistantLedger('2026-01-01');
    assert.deepEqual(rows.map(row => row.credits), [1, 0]);
    assert.equal(rows.reduce((sum, row) => sum + row.inputTokens, 0), 20);
    assert.equal((await s.billing.pool(s.actor)).balanceCredits, cap ? 74 : 0);
  }
});
test('assistant never exposes an unpaid no-tool answer when the pool is exhausted', async () => {
  const s = await setup(new Fake([reply])); await s.plan(); await s.balance(0);
  // No action settled this turn, so the answer itself must be paid for; with an
  // empty pool the turn stops at the entitlement gate instead of answering free.
  assert.equal((await s.chat()).error.code, 'ASSISTANT_CREDITS_EXHAUSTED');
});
test('assistant rejects empty, tool-markup and fragment final answers before the answer charge, keeping usage telemetry (#257, #371)', async () => {
  for (const text of ['  \n ', '\n  }\n</parameter>\n</function>\n</tool_call>', 'I', ' I\n']) {
    const s = await setup(new Fake([{role: 'assistant', content: [{text}]}])); await s.plan();
    const result = await s.chat();
    assert.equal(result.status, 502); assert.equal(result.error.code, 'ASSISTANT_PROVIDER_FAILED');
    // No answer charge and no credit debit; the rejected turn's token usage is
    // still recorded as telemetry (the Fake reports 10 in / 5 out per call).
    const rows = await s.repo.assistantLedger('2026-01-01');
    assert.equal(rows.reduce((sum, row) => sum + row.credits, 0), 0);
    assert.ok(!rows.some(row => row.action === 'answer'));
    assert.equal(rows.reduce((sum, row) => sum + row.inputTokens, 0), 10);
    assert.equal(rows.reduce((sum, row) => sum + row.outputTokens, 0), 5);
    assert.equal((await s.billing.pool(s.actor)).balanceCredits, 75);
  }
});
test('a single numeric count remains a valid assistant answer (#371)', async () => {
  const s = await setup(new Fake([{role: 'assistant', content: [{text: '0'}]}])); await s.plan();
  assert.equal((await s.chat()).status, 200);
  assert.equal((await s.billing.pool(s.actor)).balanceCredits, 74);
});
test('assistant provider-rejected final answers keep Bedrock usage telemetry and settle no answer charge (#257)', async () => {
  // The real Bedrock provider rejects these responses inside converse, after
  // reporting usage; runAssistant must still record that usage and must not
  // fall back to a stale lastUsage from an earlier round.
  const transport = (messages: AssistantMessage[]) => ({send: async () => ({$metadata: {}, stopReason: 'end_turn',
    usage: {inputTokens: 7, outputTokens: 3, totalTokens: 10}, metrics: {latencyMs: 1}, output: {message: messages[0]}})});
  const markup: AssistantMessage = {role: 'assistant', content: [{text: '\n  }\n</parameter>\n</function>\n</tool_call>'}]};
  const fragment: AssistantMessage = {role: 'assistant', content: [{text: 'I'}]};
  for (const rejected of [markup, fragment]) {
    const s = await setup(new BedrockAssistantProvider('nvidia.nemotron-super-3-120b', transport([rejected]) as never)); await s.plan();
    const result = await s.chat();
    assert.equal(result.status, 502); assert.equal(result.error.code, 'ASSISTANT_PROVIDER_FAILED');
    const rows = await s.repo.assistantLedger('2026-01-01');
    assert.equal(rows.reduce((sum, row) => sum + row.credits, 0), 0);
    assert.ok(!rows.some(row => row.action === 'answer'));
    assert.equal(rows.reduce((sum, row) => sum + row.inputTokens, 0), 7);
    assert.equal(rows.reduce((sum, row) => sum + row.outputTokens, 0), 3);
    assert.equal((await s.billing.pool(s.actor)).balanceCredits, 75);
  }

  // After a settled read, the read charge stands, the rejected round's usage
  // is added (not double-counted from the first round), and no answer charge.
  const toolCall: AssistantMessage = {role: 'assistant', content: [{toolUse: {name: 'search_vehicles', toolUseId: 'call-1', input: {}}}]};
  const script = [
    {$metadata: {}, stopReason: 'tool_use', usage: {inputTokens: 10, outputTokens: 5, totalTokens: 15}, metrics: {latencyMs: 1}, output: {message: toolCall}},
    {$metadata: {}, stopReason: 'end_turn', usage: {inputTokens: 20, outputTokens: 4, totalTokens: 24}, metrics: {latencyMs: 1}, output: {message: markup}},
  ];
  const s2 = await setup(new BedrockAssistantProvider('nvidia.nemotron-super-3-120b', {send: async () => script.shift()!} as never)); await s2.plan();
  const result2 = await s2.chat();
  assert.equal(result2.status, 502); assert.equal(result2.error.code, 'ASSISTANT_PROVIDER_FAILED');
  const rows2 = await s2.repo.assistantLedger('2026-01-01');
  assert.equal(rows2.reduce((sum, row) => sum + row.credits, 0), 1);
  assert.ok(!rows2.some(row => row.action === 'answer'));
  assert.equal(rows2.reduce((sum, row) => sum + row.inputTokens, 0), 30);
  assert.equal(rows2.reduce((sum, row) => sum + row.outputTokens, 0), 9);
  assert.equal((await s2.billing.pool(s2.actor)).balanceCredits, 74);
});
test('assistant markup final answer after a charged read keeps the read charge and adds no answer charge (#257)', async () => {
  const markup: AssistantMessage = {role: 'assistant', content: [{text: '</parameter>\n</function>\n</tool_call>'}]};
  const s = await setup(new Fake([calls('search_vehicles'), markup])); await s.plan();
  const result = await s.chat();
  assert.equal(result.status, 502); assert.equal(result.error.code, 'ASSISTANT_PROVIDER_FAILED');
  const rows = await s.repo.assistantLedger('2026-01-01');
  assert.equal(rows.reduce((sum, row) => sum + row.credits, 0), 1);
  assert.ok(!rows.some(row => row.action === 'answer'));
  assert.equal((await s.billing.pool(s.actor)).balanceCredits, 74);
});
test('assistant default 25-credit cap and custom caps stop before remaining actions execute', async () => {
  for (const cap of [25, 3]) {
    const s = await setup(new Fake([calls(...Array(20).fill('search_vehicles')), calls(...Array(20).fill('search_vehicles'))]));
    await s.plan({perRequestCreditCap: cap}); const result = await s.chat();
    assert.equal(result.data.creditsUsed, cap); assert.equal(result.data.transcript.length, cap); assert.match(result.data.reply, /credit cap/);
  }
});
test('assistant overage allows negative balances and readouts show overage used', async () => {
  const s = await setup(new Fake([calls('search_vehicles', 'search_vehicles'), reply])); await s.plan({overageEnabled: true}); await s.balance(0);
  assert.equal((await s.chat()).data.creditsUsed, 2);
  const pool = (await s.get('/assistant/pool')).data; assert.equal(pool.balanceCredits, -2); assert.equal(pool.overageCreditsUsed, 2);
});
test('assistant UTC anniversaries clamp month ends without drifting and prorate per added user', () => {
  assert.deepEqual(assistantCycleDates('2026-01-31T23:59:00Z', new Date('2026-02-28')), {cycleStart: '2026-02-28', cycleEnd: '2026-03-31'});
  assert.deepEqual(assistantCycleDates('2024-01-31', new Date('2024-02-28')), {cycleStart: '2024-01-31', cycleEnd: '2024-02-29'});
  assert.deepEqual(assistantCycleDates('2026-01-31', new Date('2026-12-31')), {cycleStart: '2026-12-31', cycleEnd: '2027-01-31'});
  assert.equal(proratedAssistantCredits(75, 2, '2026-01-01', '2026-02-01', new Date('2026-01-16T23:00:00Z')), 76);
});
test('assistant cycle snapshots, prorated additions, removal high-water mark and rollover', async () => {
  const s = await setup(); await s.plan(); assert.equal((await s.get('/assistant/pool')).data.allotmentCredits, 75);
  await s.chat(); s.date('2026-01-16T12:00:00Z'); await s.member('staff');
  assert.equal((await s.get('/assistant/pool')).data.allotmentCredits, 113);
  await s.member('staff', false); assert.equal((await s.get('/assistant/pool')).data.allotmentCredits, 113);
  s.date('2026-02-01T00:00:00Z'); const next = (await s.get('/assistant/pool')).data;
  assert.equal(next.allotmentCredits, 75); assert.equal(next.usedCredits, 0); assert.equal(next.balanceCredits, 75);
  assert.equal((await s.repo.assistantLedger('2026-01-01')).length, 1);
});
test('assistant entitlement matrix enforces plan status, disable setting, exhausted pool and configured provider', async () => {
  const s = await setup();
  for (const path of ['/assistant/pool', '/assistant/usage']) assert.equal((await s.get(path)).error.code, 'ASSISTANT_PLAN_REQUIRED');
  assert.equal((await s.chat()).error.code, 'ASSISTANT_PLAN_REQUIRED');
  for (const status of ['past_due', 'cancelled'] as const) {await s.plan({status}); assert.equal((await s.chat()).error.code, status === 'past_due' ? 'ASSISTANT_PAST_DUE' : 'ASSISTANT_PLAN_REQUIRED');}
  await s.plan({status: 'active', disabled: true}); assert.equal((await s.chat()).status, 403); assert.equal((await s.chat()).error.code, 'ASSISTANT_DISABLED');
  await s.plan({disabled: false}); await s.balance(0); assert.equal((await s.chat()).error.code, 'ASSISTANT_CREDITS_EXHAUSTED');
  await s.plan({overageEnabled: true}); assert.equal((await s.chat()).status, 200);
  const unconfigured = await setup({configured: false, converse: async () => {throw Error('must not run');}}); await unconfigured.plan(); assert.equal((await unconfigured.chat()).status, 503);
});
test('assistant pool, ledger and usage isolate tenants and usage is limited by caller role', async () => {
  const s = await setup(new Fake([reply, reply])); await s.plan(); await s.plan({}, 'B'); await s.member('staff');
  await s.chat(); await s.chat('A', 'staff');
  assert.equal((await s.get('/assistant/usage')).data.byUser.length, 2);
  assert.deepEqual((await s.get('/assistant/usage', 'A', 'staff')).data.byUser.map((row: {userId: string}) => row.userId), ['staff']);
  assert.deepEqual((await s.get('/assistant/usage', 'B')).data.byUser, []);
  assert.equal((await s.get('/assistant/pool', 'B')).data.balanceCredits, 75);
  const b = s.repositories.forTenant('B'); assert.deepEqual(await b.assistantLedger('2026-01-01'), []);
  await assert.rejects(b.appendAssistantLedger((await s.repo.assistantLedger('2026-01-01'))[0]), /scope/);
  const plan = (await s.repo.assistantPlan())!;
  await assert.rejects(b.saveAssistantPlan(plan, 0, {id: 'x', tenantId: 'A', actorId: 'user-A', aggregateId: plan.id, aggregateVersion: 1, type: 'assistant-plan.updated', occurredAt: '2026-01-01', deliveryStatus: 'pending'}), /scope/);
  await assert.rejects(b.saveAssistantCycle((await s.repo.assistantCycle('2026-01-01'))!, 0), /scope/);
});
test('local stub seeds only with explicit local option and burns the entire seeded pool', async () => {
  const s = await setup(new LocalAssistantProvider(), true);
  let total = 0;
  for (let i = 0; i < 75; i++) { const result = await s.chat(); assert.equal(result.status, 200); total += result.data.creditsUsed; }
  assert.equal(total, 75); assert.equal((await s.chat()).error.code, 'ASSISTANT_CREDITS_EXHAUSTED');
  assert.equal((await s.get('/assistant/pool')).data.balanceCredits, 0);
  assert.equal((await s.repo.assistantPlan())?.perRequestCreditCap, 25);
  for (const hosted of [false, true]) {
    const off = await setup(new LocalAssistantProvider(), hosted, hosted);
    assert.equal((await off.chat()).status, hosted ? 403 : 402); assert.equal(await off.repo.assistantPlan(), undefined);
  }
});

test('assistant completed-action commits are atomic, immutable and concurrent meters settle stale billing snapshots', async () => {
  const s = await setup(); await s.plan(); await s.balance(10);
  const first = await s.billing.meter(s.actor), concurrent = await s.billing.meter(s.actor);
  assert.deepEqual(await Promise.all([first.charge('answer', {actionClass: 'answer', credits: 1}), concurrent.charge('answer', {actionClass: 'answer', credits: 1})]), [undefined, undefined]);
  assert.equal(await first.finish(), 1); assert.equal(await concurrent.finish(), 1);
  assert.equal(await first.finish(), 1);
  const rows = await s.repo.assistantLedger('2026-01-01');
  assert.equal(rows.length, 2); assert.equal(new Set(rows.map(r => r.id)).size, 2);
  const cycle = (await s.repo.assistantCycle('2026-01-01'))!, plan = (await s.repo.assistantPlan())!;
  await assert.rejects(s.repo.commitAssistantLedger([rows[0]], cycle, plan.version), {code: 'CONFLICT'});
  await s.repo.commitAssistantLedger([{...rows[0], id: 'fresh'}], cycle, plan.version);
  await assert.rejects(s.repo.commitAssistantLedger([{...rows[0], id: 'stale'}], cycle, plan.version), {code: 'CONFLICT'});
  rows[0].credits = 999;
  assert.equal((await s.repo.assistantLedger('2026-01-01'))[0].credits, 1);
});

test('assistant fresh write fence stops disable, revocation and concurrent exhaustion while preserving earlier receipts', async () => {
  for (const change of ['disabled', 'cancelled', 'exhausted'] as const) {
    const s = await setup(); await s.plan();
    const meter = await s.billing.meter(s.actor);
    const provider = new Fake([calls('search_vehicles', 'create_customer')]);
    let executions = 0;
    const result = await runAssistant([{role: 'user', content: [{text: 'go'}]}], provider,
      {sub: 'user-A', 'custom:tenant_id': 'A'} as AuthClaims, async () => {
        executions++;
        if (change === 'exhausted') await s.balance(1);
        else await s.plan(change === 'disabled' ? {disabled: true} : {status: 'cancelled'});
        return {statusCode: 200, headers: {}, body: JSON.stringify({data: []})};
      }, meter);
    assert.equal(executions, 1); assert.equal(result.creditsUsed, 1);
    assert.deepEqual(result.transcript, [{tool: 'search_vehicles', ok: true}]);
    assert.match(result.reply, /disabled|plan is required|exhausted/);
  }
});

test('assistant ledger retries never replay a tool and settlement failures retain successful outcomes', async () => {
  for (const mode of ['conflict', 'lost-ack', 'exhausted', 'offline'] as const) {
    const s = await setup(); await s.plan();
    let attempts = 0, executions = 0; const ids: string[] = [];
    const commit = s.repo.commitAssistantLedger;
    s.repo.commitAssistantLedger = async (entries, cycle, version) => {
      attempts++; ids.push(entries[0].id);
      if (mode === 'offline') throw new Error('offline');
      if (mode === 'exhausted' || (mode === 'conflict' && attempts === 1)) throw new ApiError(409, 'CONFLICT', 'injected');
      await commit(entries, cycle, version);
      if (mode === 'lost-ack') throw new Error('lost acknowledgement');
    };
    const meter = await s.billing.meter(s.actor);
    const result = await runAssistant([{role: 'user', content: [{text: 'go'}]}], new Fake([calls('create_customer'), reply]),
      {sub: 'user-A', 'custom:tenant_id': 'A'} as AuthClaims, async () => {
        executions++; return {statusCode: 200, headers: {}, body: JSON.stringify({data: {id: 'created'}})};
      }, meter);
    assert.equal(executions, 1); assert.deepEqual(result.transcript, [{tool: 'create_customer', ok: true}]);
    const rows = await s.repo.assistantLedger('2026-01-01');
    if (mode === 'offline' || mode === 'exhausted') {
      assert.match(result.reply, /DID execute successfully/); assert.equal(result.creditsUsed, 0);
      assert.equal(attempts, mode === 'offline' ? 1 : 5); assert.equal(rows.length, 0);
    } else { assert.equal(result.reply, 'Done'); assert.equal(result.creditsUsed, 2); assert.equal(rows.length, 2);
      assert.deepEqual(rows.map(row => row.credits), [2, 0]); }
    if (mode === 'conflict' || mode === 'exhausted') assert.equal(ids[0], ids[1]);
  }
});

test('assistant Dynamo billing keys, pagination, conditional writes and atomic turn batches work offline', async () => {
  const { DynamoRepositories } = await import('../src/dynamo.js');
  const { GetCommand, QueryCommand, TransactWriteCommand } = await import('@aws-sdk/lib-dynamodb');
  type Command = InstanceType<typeof GetCommand> | InstanceType<typeof QueryCommand> | InstanceType<typeof TransactWriteCommand>;
  const commands: Command[] = [];
  const s = await setup(); await s.plan(); await s.balance(250); await s.chat();
  const plan = (await s.repo.assistantPlan())!, cycle = (await s.repo.assistantCycle('2026-01-01'))!, row = (await s.repo.assistantLedger('2026-01-01'))[0];
  let pages = 0;
  const client = {send: async (command: Command) => {
    commands.push(command);
    if (command instanceof QueryCommand) {
      if (command.input.ExpressionAttributeValues?.[':prefix'] === 'ASSISTANTCYCLE#') return {Items: [{data: cycle}]};
      pages++;
      return {Items: [{data: pages === 1 ? row : {entries: [{...row, id: 'batch-entry'}]}}], ...(pages === 1 ? {LastEvaluatedKey: {PK: 'TENANT#A', SK: 'cursor'}} : {})};
    }
    if (command instanceof GetCommand && command.input.Key?.SK === 'ASSISTANTCYCLE#2026-01-01') return {Item: {data: cycle}};
    if (command instanceof GetCommand && command.input.Key?.SK === 'ASSISTANTPLAN') return {Item: {data: plan}};
    return {};
  }} as unknown as import('@aws-sdk/lib-dynamodb').DynamoDBDocumentClient;
  const repo = new DynamoRepositories('offline', client).forTenant('A');
  await repo.assistantPlan(); await repo.assistantCycle(cycle.cycleStart);
  assert.equal((await repo.assistantLedger(cycle.cycleStart)).length, 2);
  await repo.saveAssistantPlan(plan, 0, {id: 'plan-event', tenantId: 'A', actorId: 'user-A', aggregateId: plan.id, aggregateVersion: 1, type: 'assistant-plan.updated', occurredAt: '2026-01-01', deliveryStatus: 'pending'});
  await repo.saveAssistantCycle({...cycle, version: 1}, 0);
  await repo.saveAssistantCycle({...cycle, version: 2}, 1);
  await repo.appendAssistantLedger(row);
  await repo.commitAssistantLedger(Array.from({length: 201}, (_, i) => ({...row, id: `debit-${i}`})), cycle, plan.version);
  for (const command of commands) {
    if (command instanceof GetCommand) {assert.equal(command.input.Key?.PK, 'TENANT#A'); assert.equal(command.input.ConsistentRead, true);}
    if (command instanceof QueryCommand) {assert.equal(command.input.ExpressionAttributeValues?.[':pk'], 'TENANT#A'); assert.ok(['ASSISTANTLEDGER#2026-01-01#', 'ASSISTANTCYCLE#'].includes(command.input.ExpressionAttributeValues?.[':prefix'])); assert.equal(command.input.ConsistentRead, true);}
    if (command instanceof TransactWriteCommand) for (const item of command.input.TransactItems!) {
      assert.equal((item.Put?.Item ?? item.ConditionCheck?.Key)?.PK, 'TENANT#A');
      assert.ok(item.Put?.ConditionExpression || item.ConditionCheck?.ConditionExpression);
    }
  }
  const transaction = (commands.at(-1) as InstanceType<typeof TransactWriteCommand>).input.TransactItems!;
  assert.equal(transaction.length, 4);
  assert.equal(transaction[1].Put?.ExpressionAttributeValues?.[':v'], cycle.version);
  assert.equal(transaction[2].Put?.Item?.data.entries.length, 201);
  const count = commands.length;
  await assert.rejects(repo.appendAssistantLedger({...row, tenantId: 'B'}), /scope/);
  await assert.rejects(repo.commitAssistantLedger([{...row, tenantId: 'B'}], cycle, 1), /scope/);
  assert.equal(commands.length, count);
});

test('assistant admin readout, active seats, authorization, missing plan and validation', async () => {
  const s = await setup();
  assert.equal((await s.get('/assistant/admin')).data.plan, null);
  assert.equal((await s.get('/assistant/admin')).data.billingConfigured, false);
  assert.equal((await s.settings({disabled: true})).error.code, 'ASSISTANT_PLAN_REQUIRED');
  await s.plan({tier: 'assistant-pro'});
  let data = (await s.get('/assistant/admin')).data;
  assert.equal(data.plan.tierName, 'Assistant Pro'); assert.equal(data.plan.monthlyTotalCents, 2900);
  assert.equal(data.plan.billedUserCount, 1); assert.equal(data.plan.renewalDate, '2026-02-01');
  await s.member('staff'); await s.member('inactive'); await s.member('inactive', false);
  data = (await s.get('/assistant/admin')).data;
  assert.equal(data.plan.billedUserCount, 2); assert.equal(data.plan.monthlyTotalCents, 5800);
  for (const result of [await s.get('/assistant/admin', 'A', 'staff'), await s.settings({disabled: true}, 'A', 'staff')]) {
    assert.equal(result.status, 403); assert.equal(result.error.code, 'FORBIDDEN');
  }
  for (const body of [null, [], {perRequestCreditCap: 1.5}, {perRequestCreditCap: 0}, {perRequestCreditCap: 1001}, {overageCapCredits: -1}, {overageCapCredits: 100001}, {overageCapCredits: null}, {disabled: 'true'}, {overageEnabled: 1}, {tier: 'assistant-heavy'}]) assert.equal((await s.settings(body)).status, 400);
});
test('admin switch isolates tenants, blocks every member and restores use with audited updates', async () => {
  const s = await setup(new Fake([reply, reply, reply])); await s.plan(); await s.plan({}, 'B'); await s.member('staff');
  const before = await s.repositories.forTenant('B').assistantPlan();
  assert.equal((await s.settings({disabled: true})).status, 200);
  assert.equal((await s.repo.assistantPlan())!.disabled, true);
  const event = (await s.repo.events()).find(row => row.type === 'assistant-plan.updated' && row.aggregateVersion === 2)!;
  assert.equal(event.actorId, 'user-A'); assert.equal(event.tenantId, 'A');
  for (const user of ['user-A', 'staff']) assert.equal((await s.chat('A', user)).error.code, 'ASSISTANT_DISABLED');
  assert.equal((await s.chat('B')).status, 200);
  assert.deepEqual(await s.repositories.forTenant('B').assistantPlan(), before);
  assert.equal((await s.settings({disabled: false})).status, 200);
  for (const user of ['user-A', 'staff']) assert.equal((await s.chat('A', user)).status, 200);
  const rows = (await s.get('/assistant/usage')).data.byUser;
  assert.equal(rows.find((row: {userId: string}) => row.userId === 'user-A').name, 'Test');
  assert.ok(rows.every((row: {lastUsedAt: string}) => row.lastUsedAt === '2026-01-01T12:00:00.000Z'));
});
test('admin caps are enforced by the loop, exhaustion clears when monthly cap increases', async () => {
  const s = await setup(new Fake([calls('search_vehicles', 'search_vehicles')])); await s.plan();
  await s.settings({perRequestCreditCap: 1});
  const result = await s.chat(); assert.equal(result.data.creditsUsed, 1); assert.match(result.data.reply, /credit cap/);
  const o = await setup(new Fake([calls('search_vehicles', 'search_vehicles', 'search_vehicles'), reply]));
  await o.plan(); await o.balance(0); await o.settings({overageEnabled: true, overageCapCredits: 2});
  const exhausted = await o.chat(); assert.equal(exhausted.data.creditsUsed, 2); assert.match(exhausted.data.reply, /monthly overage cap/);
  assert.equal((await o.billing.status(o.actor)).status, 'exhausted');
  assert.equal((await o.chat()).error.code, 'ASSISTANT_CREDITS_EXHAUSTED');
  await o.settings({overageCapCredits: 3}); assert.equal((await o.chat()).data.creditsUsed, 1);
  await o.settings({overageCapCredits: 0}); assert.equal((await o.billing.status(o.actor)).status, 'exhausted');
});
test('legacy plan normalizes missing overage cap and repository rejects invalid present caps', async () => {
  const s = await setup(); await s.plan({overageCapCredits: undefined});
  assert.equal((await s.get('/assistant/pool')).data.overageCapCredits, 500);
  assert.equal((await s.get('/assistant/admin')).data.controls.overageCapCredits, 500);
  for (const value of [-1, 1.5, NaN]) await assert.rejects(s.plan({overageCapCredits: value}), /Invalid assistant plan/);
});

// An offline Dynamo transport applies the actual repository's version conditions
// atomically. The same settlement scenarios run against both implementations.
const transport = () => ({beforeTransaction: undefined as (() => Promise<void>) | undefined, rows: new Map<string, unknown>(), reads: 0, ledgerPages: [] as number[]});
async function settlementSetup(kind: 'memory' | 'dynamo', credits: number, overage = 0, db = transport()) {
  const s = await setup(); await s.plan({overageEnabled: overage > 0, overageCapCredits: overage}); await s.balance(credits);
  if (kind === 'memory') return {...s, other: s.repositories.forTenant('B')};
  const { DynamoRepositories } = await import('../src/dynamo.js');
  const { GetCommand, QueryCommand, TransactWriteCommand } = await import('@aws-sdk/lib-dynamodb');
  const primary = db.rows;
  primary.set('ASSISTANTPLAN', await s.repo.assistantPlan());
  primary.set('ASSISTANTCYCLE#2026-01-01', await s.repo.assistantCycle('2026-01-01'));
  const secondary = new Map<string, unknown>();
  const client = {send: async (command: InstanceType<typeof GetCommand> | InstanceType<typeof QueryCommand> | InstanceType<typeof TransactWriteCommand>) => {
    const pk = command instanceof GetCommand ? command.input.Key!.PK
      : command instanceof QueryCommand ? command.input.ExpressionAttributeValues![':pk']
      : command.input.TransactItems![0].ConditionCheck?.Key?.PK ?? command.input.TransactItems![0].Put?.Item?.PK ?? command.input.TransactItems![0].Delete?.Key?.PK;
    const rows = pk === 'TENANT#A' ? primary : secondary;
    if (command instanceof GetCommand) {
      assert.equal(command.input.ConsistentRead, true);
      db.reads++;
      const data = rows.get(command.input.Key!.SK);
      return data ? {Item: {data: structuredClone(data)}} : {};
    }
    if (command instanceof QueryCommand) {
      assert.equal(command.input.ConsistentRead, true);
      const prefix = command.input.ExpressionAttributeValues![':prefix'];
      const cursor = command.input.ExclusiveStartKey?.SK;
      const keys = [...rows.keys()].filter(key => key.startsWith(prefix) && (!cursor || key > cursor)).sort();
      if (command.input.ScanIndexForward === false) keys.reverse();
      const page = keys.slice(0, command.input.Limit ?? keys.length);
      db.reads += Math.max(1, page.length);
      if (prefix.startsWith('ASSISTANTLEDGER#')) db.ledgerPages.push(page.length);
      return {Items: page.map(SK => ({SK, data: structuredClone(rows.get(SK))})),
        ...(page.length < keys.length ? {LastEvaluatedKey: {PK: pk, SK: page.at(-1)}} : {})};
    }
    const before = db.beforeTransaction;
    db.beforeTransaction = undefined;
    if (before) await before();
    for (const item of command.input.TransactItems!) {
      if (item.Delete) {
        if (item.Delete.ConditionExpression && !rows.has(item.Delete.Key!.SK)) throw new Error('Missing pointer');
        continue;
      }
      const operation = item.ConditionCheck ?? item.Put!;
      const key = item.ConditionCheck?.Key?.SK ?? item.Put?.Item?.SK;
      if (operation.ConditionExpression === 'attribute_exists(PK)') {
        if (!rows.has(key)) throw Object.assign(new Error('Missing reservation'), {name: 'TransactionCanceledException', CancellationReasons: [{Code: 'ConditionalCheckFailed'}]});
        continue;
      }
      const old = rows.get(key) as {version: number} | undefined;
      const expected = operation.ExpressionAttributeValues?.[':v'];
      if (expected !== undefined ? old?.version !== expected : rows.has(key))
        throw Object.assign(new Error('conflict'), {name: 'TransactionCanceledException', CancellationReasons: [{Code: 'ConditionalCheckFailed'}]});
    }
    for (const item of command.input.TransactItems!) if (item.Delete) rows.delete(item.Delete.Key!.SK);
    for (const item of command.input.TransactItems!) if (item.Put) rows.set(item.Put.Item!.SK, structuredClone(item.Put.Item!.data));
    return {};
  }} as unknown as import('@aws-sdk/lib-dynamodb').DynamoDBDocumentClient;
  const repositories = new DynamoRepositories('offline', client);
  const dynamo = repositories.forTenant('A');
  const repo = {...s.repo, assistantPlan: dynamo.assistantPlan, assistantCycle: dynamo.assistantCycle,
    advanceAssistantRecovery: dynamo.advanceAssistantRecovery, dueAssistantRecovery: dynamo.dueAssistantRecovery,
    pendingAssistantReservations: dynamo.pendingAssistantReservations, clearAssistantReservation: dynamo.clearAssistantReservation,
    confirmAssistantDelivery: dynamo.confirmAssistantDelivery,
    importPendingAssistantRefund: dynamo.importPendingAssistantRefund,
    pendingAssistantRefunds: dynamo.pendingAssistantRefunds, appendAssistantLedger: dynamo.appendAssistantLedger,
    assistantBalances: dynamo.assistantBalances, assistantLedgerEntry: dynamo.assistantLedgerEntry, latestAssistantCycle: dynamo.latestAssistantCycle,
    assistantLedger: dynamo.assistantLedger, commitAssistantLedger: dynamo.commitAssistantLedger,
    saveAssistantPlan: dynamo.saveAssistantPlan, saveAssistantCycle: dynamo.saveAssistantCycle};
  const other = {...repositories.forTenant('B'), workspaceUsers: s.repositories.forTenant('B').workspaceUsers};
  return {...s, repo, other, billing: new AssistantBilling(repo, () => new Date('2026-01-01T12:00:00Z'))};
}

const legacyDebit = (id: string) => ({id, tenantId: 'A', actorId: 'user-A', cycleStart: '2026-01-01',
  createdAt: '2026-01-01T12:00:00Z', action: 'search', actionClass: 'read' as const, credits: 1, ...zeroUsage});

function legacySettlement(db: ReturnType<typeof transport>, id: string) {
  const key = 'ASSISTANTCYCLE#2026-01-01';
  const cycle = db.rows.get(key) as AssistantCycle;
  const updated = {...cycle, version: cycle.version + 1};
  db.rows.set(key, updated);
  db.rows.set('ASSISTANTLEDGER#2026-01-01#' + id, {entries: [legacyDebit(id)]});
  return updated;
}

test('Dynamo #355 repairs a bypassed ready balance once and maintains it through debit and refund', async () => {
  const db = transport();
  const {repo, billing, actor} = await settlementSetup('dynamo', 3, 0, db);
  const start = '2026-01-01', key = 'ASSISTANTBALANCE#' + start;
  const plan = (await repo.assistantPlan())!;
  await repo.commitAssistantLedger([legacyDebit('first')], (await repo.assistantCycle(start))!, plan.version);
  const before = (await repo.assistantCycle(start))!;
  db.ledgerPages.length = 0;
  assert.equal((await repo.assistantBalances(before)).balanceCredits, 2);
  assert.deepEqual(db.ledgerPages, []);

  const after = legacySettlement(db, 'rollback');
  assert.equal((await repo.assistantBalances(before)).balanceCredits, 1);
  assert.deepEqual(db.ledgerPages, [2]);
  assert.deepEqual(db.rows.get(key), {ready: true, version: 3, cycleVersion: after.version,
    spent: {usedCredits: 2, legacy: 1, allotment: 1, topUp: 0, adjustment: 0}});

  const meter = (await billing.siteChatMeter(actor))!;
  db.ledgerPages.length = 0;
  await meter.reserve!('website-chat-answer', ANSWER_PRICE);
  assert.equal((await billing.pool(actor)).balanceCredits, 0);
  await meter.releaseReservation!();
  for (let i = 0; i < 2; i++) assert.equal((await billing.pool(actor)).balanceCredits, 1);
  assert.deepEqual(db.ledgerPages, []);
});

test('Dynamo #355 a competing current debit wins the repair race without losing either debit', async () => {
  const db = transport();
  const {repo} = await settlementSetup('dynamo', 3, 0, db);
  const plan = (await repo.assistantPlan())!;
  await repo.assistantBalances((await repo.assistantCycle('2026-01-01'))!);
  const cycle = legacySettlement(db, 'rollback');
  db.ledgerPages.length = 0;
  db.beforeTransaction = () => repo.commitAssistantLedger([legacyDebit('current')], cycle, plan.version);
  assert.equal((await repo.assistantBalances(cycle)).balanceCredits, 1);
  assert.equal((await repo.assistantBalances(cycle)).usedCredits, 2);
  assert.deepEqual(db.ledgerPages, [1, 1]);
});

test('Dynamo #355 a legacy debit during repair forces a fresh ledger read before settlement', async () => {
  const db = transport();
  const {repo} = await settlementSetup('dynamo', 1, 0, db);
  const cycle = (await repo.assistantCycle('2026-01-01'))!;
  db.rows.set('ASSISTANTBALANCE#' + cycle.id, {ready: true, version: 1, spent: {usedCredits: 0}});
  db.beforeTransaction = async () => { legacySettlement(db, 'rollback'); };
  assert.equal((await repo.assistantBalances(cycle)).balanceCredits, 0);
  assert.deepEqual(db.ledgerPages, [0, 1]);
  const current = (await repo.assistantCycle(cycle.id))!;
  await assert.rejects(repo.commitAssistantLedger([legacyDebit('extra')], current, (await repo.assistantPlan())!.version),
    (error: ApiError) => error.code === 'ASSISTANT_CREDITS_EXHAUSTED');
});

test('Dynamo #355 restarts a stale checkpoint when a legacy debit sorts before its cursor', async () => {
  const db = transport();
  const {repo} = await settlementSetup('dynamo', 100, 0, db);
  const cycle = (await repo.assistantCycle('2026-01-01'))!;
  for (let i = 0; i <= ASSISTANT_BACKFILL_ROWS; i++)
    db.rows.set('ASSISTANTLEDGER#2026-01-01#old-' + i, legacyDebit('old-' + i));
  db.rows.set('ASSISTANTBALANCE#' + cycle.id, {version: 1, cycleVersion: cycle.version, ready: false,
    cursor: 'ASSISTANTLEDGER#2026-01-01#old-0', spent: {usedCredits: 1, legacy: 1, allotment: 0, topUp: 0, adjustment: 0}});
  const current = legacySettlement(db, 'earlier');
  db.ledgerPages.length = 0;
  for (let i = 0; i < 3; i++)
    assert.equal((await repo.assistantBalances(current)).usedCredits, ASSISTANT_BACKFILL_ROWS + 2);
  assert.deepEqual(db.ledgerPages, [ASSISTANT_BACKFILL_ROWS, 2]);
});

test('Dynamo #355 renewal carries only top-ups left after a legacy debit', async () => {
  const db = transport();
  const {repo, actor} = await settlementSetup('dynamo', 0, 0, db);
  const cycle = (await repo.assistantCycle('2026-01-01'))!;
  await repo.saveAssistantCycle({...cycle, version: cycle.version + 1, topUpCredits: 3}, cycle.version);
  await repo.assistantBalances((await repo.assistantCycle(cycle.id))!);
  legacySettlement(db, 'rollback');
  const renewal = new AssistantBilling(repo, () => new Date('2026-02-01T12:00:00Z'));
  db.ledgerPages.length = 0;
  assert.equal((await renewal.pool(actor)).topUpCredits, 2);
  assert.deepEqual(db.ledgerPages, [1]);
});

test('Dynamo #333/#359 resumes a partial checkpoint and pays for the exact suffix only once', async () => {
  const db = transport();
  const {repo} = await settlementSetup('dynamo', 100, 0, db);
  const cycle = (await repo.assistantCycle('2026-01-01'))!;
  const key = 'ASSISTANTBALANCE#2026-01-01';
  const count = ASSISTANT_BACKFILL_ROWS * 2 + 1;
  for (let i = 0; i < count; i++) {
    const row = legacyDebit(String(i).padStart(3, '0'));
    db.rows.set('ASSISTANTLEDGER#2026-01-01#' + row.id, i ? row : {entries: [row, legacyDebit('nested')]});
  }
  const expected = assistantBalances(cycle, await repo.assistantLedger(cycle.id));
  assert.equal(expected.usedCredits, count + 1);
  db.rows.set(key, {version: 1, cycleVersion: cycle.version, ready: false,
    cursor: 'ASSISTANTLEDGER#2026-01-01#000', spent: {usedCredits: 2, legacy: 2, allotment: 0, topUp: 0, adjustment: 0}});
  db.ledgerPages.length = 0;
  for (let step = 0; step < 5; step++) assert.deepEqual(await repo.assistantBalances(cycle), expected);
  assert.deepEqual(db.ledgerPages, [ASSISTANT_BACKFILL_ROWS, ASSISTANT_BACKFILL_ROWS]);
  assert.deepEqual(db.rows.get(key), {version: 3, cycleVersion: cycle.version, ready: true,
    spent: {usedCredits: count + 1, legacy: count + 1, allotment: 0, topUp: 0, adjustment: 0}});
});

test('Dynamo #333 an append during backfill includes the unread suffix and an earlier sort key once', async () => {
  const db = transport();
  const {repo} = await settlementSetup('dynamo', 100, 0, db);
  const cycle = (await repo.assistantCycle('2026-01-01'))!;
  for (let i = 0; i < ASSISTANT_BACKFILL_ROWS * 3; i++)
    db.rows.set('ASSISTANTLEDGER#2026-01-01#old-' + i, legacyDebit('old-' + i));
  db.beforeTransaction = async () => {
    db.beforeTransaction = async () => { throw Error('interrupted'); };
  };
  await assert.rejects(repo.assistantBalances(cycle), /interrupted/);
  db.ledgerPages.length = 0;
  await repo.appendAssistantLedger(legacyDebit('earlier'));
  assert.deepEqual(db.ledgerPages, [ASSISTANT_BACKFILL_ROWS, ASSISTANT_BACKFILL_ROWS]);
  const current = (await repo.assistantCycle(cycle.id))!;
  const expected = assistantBalances(current, await repo.assistantLedger(cycle.id));
  db.ledgerPages.length = 0;
  assert.deepEqual(await repo.assistantBalances(cycle), expected);
  assert.deepEqual(db.ledgerPages, []);
});

test('Dynamo #333/#359 large cycle advances one legacy page then opens and settles without ledger scans', async () => {
  const db = transport();
  const count = ASSISTANT_BACKFILL_ROWS * 5;
  const {repo} = await settlementSetup('dynamo', count + 1, 0, db);
  for (let i = 0; i < count; i++) await repo.appendAssistantLedger(legacyDebit(String(i)));
  const meterReadBudget = 24; // Includes index migration and legacy job metadata.
  db.reads = 0;
  db.ledgerPages.length = 0;
  const meter = await siteChatMeterFor(repo, new Date('2026-01-01T12:00:00Z'), {provider: new Fake(), seedLocalPlan: false}, 'A');
  assert.ok(meter);
  assert.deepEqual(db.ledgerPages, [ASSISTANT_RECOVERY_LIMIT]);
  assert.ok(db.reads - ASSISTANT_RECOVERY_LIMIT <= meterReadBudget);
  for (let i = ASSISTANT_RECOVERY_LIMIT; i < count; i += ASSISTANT_RECOVERY_LIMIT)
    assert.ok(await siteChatMeterFor(repo, new Date('2026-01-01T12:00:00Z'), {provider: new Fake(), seedLocalPlan: false}, 'A'));
  assert.equal(db.ledgerPages.reduce((a, b) => a + b), count);
  db.ledgerPages.length = db.reads = 0;
  assert.ok(await siteChatMeterFor(repo, new Date('2026-01-01T12:00:00Z'), {provider: new Fake(), seedLocalPlan: false}, 'A'));
  assert.deepEqual(db.ledgerPages, []);
  assert.ok(db.reads <= meterReadBudget);
  db.ledgerPages.length = 0;
  assert.equal(await meter.reserve!('website-chat-answer', ANSWER_PRICE), undefined);
  await meter.noteDelivered!();
  assert.equal(await meter.finish(), 1);
  assert.deepEqual(db.ledgerPages, []);
});

test('Dynamo #359 backfills old id-keyed pointers in pages before paying in eligibility order', async () => {
  const db = transport(), count = ASSISTANT_RECOVERY_LIMIT * 3;
  const {repo, actor} = await settlementSetup('dynamo', count + 1, 0, db);
  const plan = (await repo.assistantPlan())!;
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const id = 'old-' + String(i).padStart(3, '0');
    ids.unshift(id);
    await repo.commitAssistantLedger([{...legacyDebit(id), ...ANSWER_PRICE, action: 'website-chat-answer',
      createdAt: new Date(Date.parse('2026-01-01T12:00:00Z') - i * 1000).toISOString()}],
      (await repo.assistantCycle('2026-01-01'))!, plan.version);
  }
  for (const key of db.rows.keys()) if (key.startsWith('ASSISTANTDUE#')) db.rows.delete(key);
  const commit = repo.commitAssistantLedger;
  const settled: string[] = [];
  repo.commitAssistantLedger = async (...args) => { await commit(...args); settled.push(args[0][0].reservationId!); };
  for (let i = 0; i < 5; i++) {
    db.reads = 0;
    assert.ok(await new AssistantBilling(repo, () => new Date('2026-01-01T13:00:00Z')).siteChatMeter(actor));
    assert.ok(db.reads <= 32 + 16 * ASSISTANT_RECOVERY_LIMIT);
    assert.deepEqual(settled, ids.slice(0, Math.max(0, i - 1) * ASSISTANT_RECOVERY_LIMIT));
  }
  assert.deepEqual(await repo.pendingAssistantReservations(), []);
});

for (const kind of ['memory', 'dynamo'] as const) {
  const januaryStart = '2026-01-01';
  test(`${kind}: #359 mixed recovery drains oldest first within one shared budget`, async () => {
    const count = ASSISTANT_RECOVERY_LIMIT * 5;
    const db = transport();
    const {repo, other, actor} = await settlementSetup(kind, count + 1, 0, db);
    const plan = (await repo.assistantPlan())!;
    const now = Date.parse('2026-01-01T13:00:00Z');
    const ids: string[] = [];
    for (let i = count; i >= 0; i--) {
      const id = 'turn-' + String(count - i).padStart(3, '0');
      const due = now - (count - i) * 1000;
      const row = {...legacyDebit(id), action: 'website-chat-answer', ...ANSWER_PRICE,
        createdAt: new Date(due - (i % 2 ? 0 : SITE_CHAT_RESERVATION_EXPIRY_MS)).toISOString()};
      await repo.commitAssistantLedger([row], (await repo.assistantCycle(januaryStart))!, plan.version);
      if (i % 2) await repo.appendAssistantLedger({...row, id: id + '-refund-pending',
        action: 'website-chat-answer-refund-pending', actionClass: 'usage', credits: 0});
      if (i < count) ids.unshift(id);
    }
    assert.deepEqual(await other.dueAssistantRecovery(new Date(now)), []);
    const point = repo.assistantLedgerEntry, commit = repo.commitAssistantLedger;
    let reads = 0;
    const settled: string[] = [];
    repo.assistantLedgerEntry = async (...args) => { reads++; return point(...args); };
    repo.commitAssistantLedger = async (...args) => { settled.push(args[0][0].reservationId!); await commit(...args); };
    repo.assistantLedger = async () => assert.fail('full ledger read');
    const billing = new AssistantBilling(repo, () => new Date(now));
    for (let step = 1; step <= 5; step++) {
      db.reads = reads = 0;
      assert.ok(await billing.siteChatMeter(actor));
      assert.ok(reads <= 2 * ASSISTANT_RECOVERY_LIMIT);
      assert.ok(db.reads <= 32 + 16 * ASSISTANT_RECOVERY_LIMIT, String(db.reads));
      assert.deepEqual(settled, ids.slice(0, step * ASSISTANT_RECOVERY_LIMIT));
    }
    assert.equal((await billing.pool(actor)).usedCredits, 1);
    assert.deepEqual(await repo.pendingAssistantRefunds(), []);
    assert.deepEqual((await repo.pendingAssistantReservations()).map(row => row.id), ['turn-000']);
    await new AssistantBilling(repo, () => new Date(now + 1)).siteChatMeter(actor);
    await billing.siteChatMeter(actor);
    assert.deepEqual(settled, [...ids, 'turn-000']);
    assert.equal((await billing.pool(actor)).usedCredits, 0);
    assert.deepEqual(await repo.pendingAssistantReservations(), []);
  });
  async function localRollover() {
    const db = transport();
    const s = await settlementSetup(kind, 0, 0, db);
    const cycle = (await s.repo.assistantCycle(januaryStart))!;
    await s.repo.saveAssistantCycle({...cycle, topUpCredits: 2, adjustmentCredits: 2, version: cycle.version + 1}, cycle.version);
    const february = new AssistantBilling(s.repo, () => new Date('2026-02-01T12:00:00Z'));
    return {...s, february, db};
  }
  for (const timing of ['balance', 'usage'] as const)
    test(`${kind}: #357 renewal refunds settling during the ${timing} read restore both categories once`, async () => {
      const {repo, actor, billing, february, other} = await localRollover();
      // Each answer costs one credit. Reserve two purchased credits and one adjustment.
      const meters: AssistantMeter[] = [];
      for (let i = 0; i < 3; i++) {
        const meter = (await billing.siteChatMeter(actor))!;
        assert.equal(await meter.reserve!('website-chat-answer', ANSWER_PRICE), undefined);
        meters.push(meter);
      }
      const start = (await february.pool(actor)).cycleStart;
      const before = (await repo.assistantCycle(start))!;
      assert.deepEqual([before.topUpCredits, before.adjustmentCredits], [0, 1]);
      const balances = repo.assistantBalances, ledger = repo.assistantLedger;
      const release = async () => {
        repo.assistantBalances = balances;
        repo.assistantLedger = ledger;
        for (const meter of meters) await meter.releaseReservation!();
      };
      if (timing === 'balance') repo.assistantBalances = async cycle => { await release(); return balances(cycle); };
      else repo.assistantLedger = async cycle => { await release(); return ledger(cycle); };

      const report = await february.admin(actor);
      const pool = report.pool!;
      const rows = await ledger(start);
      assert.deepEqual(rows.map(row => [row.originalCycleStart, row.credits, row.funding?.topUp, row.funding?.adjustment]).sort(), [
        [januaryStart, -1, -1, 0], [januaryStart, -1, -1, 0], [januaryStart, -1, 0, -1],
      ]);
      const current = (await repo.assistantCycle(start))!;
      assert.deepEqual([current.topUpCredits, current.adjustmentCredits], [2, 2]);
      assert.deepEqual([pool.allotmentCredits, pool.topUpCredits, pool.adjustmentCredits, pool.usedCredits, pool.balanceCredits],
        [75, 2, 2, -3, 79]);
      assert.deepEqual(report.usage!.map(row => [row.userId, row.actions, row.credits]), [[actor.userId, 0, -3]]);
      assert.deepEqual(await balances(before), assistantBalances(current, rows));
      assert.deepEqual(await february.pool(actor), pool);
      assert.deepEqual(await other.assistantLedger(start), []);
    });

  test(`${kind}: #356 late debit consumes carried top-ups and adjustments exactly once`, async () => {
    const {repo, actor, billing, february} = await localRollover();
    const meter = await billing.meter(actor);
    const next = await february.pool(actor);
    assert.equal(next.balanceCredits, 79);
    assert.equal((await repo.assistantCycle(next.cycleStart))!.billedUserCount, 1);
    assert.equal(await meter.charge('photo', PHOTO_PRICE, zeroUsage, undefined, 'late'), undefined);
    assert.equal(await meter.charge('photo', PHOTO_PRICE, zeroUsage, undefined, 'late'), undefined);
    const pool = await february.pool(actor);
    assert.deepEqual([pool.topUpCredits, pool.adjustmentCredits, pool.balanceCredits], [0, 1, 76]);
    assert.equal((await repo.assistantLedger(januaryStart)).length, 1);
    assert.deepEqual((await repo.assistantLedgerEntry(januaryStart, 'late'))?.funding, {topUp: 2, adjustment: 1});
    await assert.rejects(repo.appendAssistantLedger(legacyDebit('stale')), {code: 'CONFLICT'});
  });
  test(`${kind}: #356 late debit cannot reuse credits already spent in the new month`, async () => {
    const {repo, actor, billing, february} = await localRollover();
    const meter = await billing.meter(actor);
    const next = await february.pool(actor);
    const cycle = (await repo.assistantCycle(next.cycleStart))!;
    await repo.commitAssistantLedger(Array.from({length: next.balanceCredits}, (_, i) =>
      ({...legacyDebit('current-' + i), cycleStart: cycle.id})), cycle, (await repo.assistantPlan())!.version);
    assert.match((await meter.charge('answer', ANSWER_PRICE))!, /withheld/);
    assert.deepEqual(await repo.assistantLedger(januaryStart), []);
    assert.equal((await february.pool(actor)).balanceCredits, 0);
  });
  if (kind === 'dynamo') test('Dynamo #356 rollover wins after debit reads the old cycle', async () => {
    const {actor, billing, february, db} = await localRollover();
    const meter = await billing.meter(actor);
    db.beforeTransaction = async () => { assert.equal((await february.pool(actor)).balanceCredits, 79); };
    assert.equal(await meter.charge('photo', PHOTO_PRICE), undefined);
    assert.equal((await february.pool(actor)).balanceCredits, 76);
  });
  for (const writer of ['commit', 'append'] as const)
    test(`${kind}: #356 rollover recomputes carry after a concurrent ledger ${writer}`, async () => {
      const {repo, actor, billing, february, db} = await localRollover();
      const meter = await billing.meter(actor);
      const spend = async () => {
        if (writer === 'append') await repo.appendAssistantLedger(legacyDebit('race'));
        else assert.equal(await meter.charge('answer', ANSWER_PRICE), undefined);
      };
      if (kind === 'dynamo') db.beforeTransaction = spend;
      else {
        const save = repo.saveAssistantCycle;
        repo.saveAssistantCycle = async (...args) => {
          repo.saveAssistantCycle = save;
          await spend();
          await save(...args);
        };
      }
      const pool = await february.pool(actor);
      assert.deepEqual([pool.topUpCredits, pool.adjustmentCredits, pool.balanceCredits], [1, 2, 78]);
    });
  for (const timing of ['after', 'during'] as const)
    test(`${kind}: #356 reservation refund ${timing} rollover restores purchased credit once`, async () => {
      const {repo, actor, billing, february} = await localRollover();
      const meter = (await billing.siteChatMeter(actor))!;
      assert.equal(await meter.reserve!('website-chat-answer', ANSWER_PRICE), undefined);
      const roll = async () => { assert.equal((await february.pool(actor)).topUpCredits, 1); };
      if (timing === 'after') await roll();
      else {
        const commit = repo.commitAssistantLedger;
        repo.commitAssistantLedger = async (...args) => {
          repo.commitAssistantLedger = commit;
          await roll();
          await commit(...args);
        };
      }
      await meter.releaseReservation!();
      assert.equal(await meter.finish(), 0);
      await february.siteChatMeter(actor);
      const pool = await february.pool(actor);
      assert.deepEqual([pool.topUpCredits, pool.adjustmentCredits, pool.balanceCredits], [2, 2, 79]);
      assert.equal((await repo.assistantLedger(pool.cycleStart)).filter(row => row.actionClass === 'refund').length, 1);
      assert.deepEqual(await repo.pendingAssistantRefunds(), []);
    });
  async function legacyChat(outcome: 'pending' | 'delivered' | 'paid' | 'topUp' = 'pending') {
    const db = transport();
    const s = await settlementSetup(kind, 1, 0, db);
    const {repo} = s;
    const answer = {...legacyDebit('turn'), action: 'website-chat-answer', actionClass: 'answer' as const};
    const marker = {...answer, id: 'turn-refund-pending', action: 'website-chat-answer-refund-pending', actionClass: 'usage' as const, credits: 0};
    const rows: AssistantLedgerEntry[] = [answer, marker];
    if (outcome === 'topUp') {
      const cycle = (await repo.assistantCycle(januaryStart))!;
      await repo.saveAssistantCycle({...cycle, topUpCredits: 2, version: cycle.version + 1}, cycle.version);
      // Insert out of order, with the same timestamp, to exercise the id tie-break.
      rows.push(legacyDebit('first'));
    }
    if (outcome === 'paid') rows.push({...answer, id: 'turn-refund', action: 'website-chat-answer-refund', actionClass: 'refund', credits: -1});
    if (outcome === 'delivered') rows.push({...marker, id: 'turn-delivered', action: 'website-chat-answer-delivered'});
    for (const row of rows) {
      if (kind === 'dynamo') db.rows.set('ASSISTANTLEDGER#' + januaryStart + '#' + row.id, row);
      else if (row.actionClass === 'usage') s.repositories['states'].get('A')!.assistantLedger.set(row.id, row);
      else await repo.appendAssistantLedger(row);
    }
    assert.deepEqual(await repo.pendingAssistantRefunds(), []);
    assert.deepEqual(await repo.pendingAssistantReservations(), []);
    return {...s, marker, db};
  }
  test(`${kind}: #359 legacy funding replay survives skipped months and fresh billing instances`, async () => {
    const {repo, actor, db} = await legacyChat('topUp');
    const count = ASSISTANT_RECOVERY_LIMIT * 3;
    const cycle = (await repo.assistantCycle(januaryStart))!;
    await repo.saveAssistantCycle({...cycle, topUpCredits: count + 2, version: cycle.version + 1}, cycle.version);
    for (let i = 0; i < count; i++) await repo.appendAssistantLedger(legacyDebit('before-' + i));
    const now = () => new Date('2026-04-01');
    for (let i = 0; i < 10; i++) {
      db.ledgerPages.length = 0;
      await new AssistantBilling(repo, now).siteChatMeter(actor);
      assert.ok(db.ledgerPages.length <= 1 && db.ledgerPages.every(size => size <= ASSISTANT_RECOVERY_LIMIT));
    }
    const pool = await new AssistantBilling(repo, now).pool(actor);
    assert.equal(pool.topUpCredits, 2);
    assert.equal(pool.adjustmentCredits, 0);
    assert.deepEqual((await repo.assistantLedger(pool.cycleStart)).map(row => row.id), ['turn-refund']);
  });
  for (const scenario of ['same cycle', 'renewal', 'topUp', 'skipped months'] as const)
    test(`${kind}: #353 restores a pre-upgrade chat refund once (${scenario})`, async () => {
      const {repo, other, actor, billing, marker} = await legacyChat(scenario === 'topUp' ? 'topUp' : 'pending');
      const same = scenario === 'same cycle', purchased = scenario === 'topUp';
      assert.equal((await billing.pool(actor)).balanceCredits, purchased ? 1 : 0);
      const start = same ? januaryStart : scenario === 'skipped months' ? '2026-04-01' : '2026-02-01';
      const later = new AssistantBilling(repo, () => new Date(start));
      // Exercise the previous calendar candidate even when another instance opened the cycle.
      if (scenario === 'renewal') await new AssistantBilling(repo, () => new Date(start)).pool(actor);
      assert.ok(await later.siteChatMeter(actor));
      const pool = await later.pool(actor);
      assert.equal(pool.balanceCredits, same ? 1 : pool.allotmentCredits + (purchased ? 2 : 1));
      assert.equal(pool.adjustmentCredits, same || purchased ? 0 : 1);
      assert.equal(pool.topUpCredits, purchased ? 2 : 0);
      assert.equal(pool.usedCredits, same ? 0 : -1);
      assert.equal((await later.usage(actor)).byUser.reduce((sum, row) => sum + row.credits, 0), pool.usedCredits);
      assert.equal(await repo.importPendingAssistantRefund(marker), false, 'a stale reader cannot reopen the refund');
      let imports = 0;
      repo.importPendingAssistantRefund = async () => { imports++; return false; };
      await later.siteChatMeter(actor);
      assert.equal(imports, 0);
      assert.deepEqual(await later.pool(actor), pool);
      const refunds = (await repo.assistantLedger(start)).filter(row => row.actionClass === 'refund');
      assert.deepEqual(refunds.map(row => [row.id, row.credits, row.funding]), [
        ['turn-refund', -1, {topUp: purchased ? -1 : 0, adjustment: same || purchased ? 0 : -1}],
      ]);
      if (!same) assert.equal(await repo.assistantLedgerEntry(januaryStart, 'turn-refund'), undefined);
      assert.deepEqual(await repo.pendingAssistantRefunds(), []);
      assert.deepEqual(await repo.pendingAssistantReservations(), []);
      assert.deepEqual(await other.pendingAssistantRefunds(), []);
      assert.deepEqual(await other.assistantLedger(start), []);
    });
  for (const outcome of ['paid', 'delivered'] as const) test(`${kind}: #353 skips ${outcome} pre-upgrade chat`, async () => {
    const {repo, actor, billing} = await legacyChat(outcome);
    const before = await repo.assistantLedger(januaryStart);
    let imports = 0;
    repo.importPendingAssistantRefund = async () => { imports++; return false; };
    await billing.siteChatMeter(actor);
    assert.equal(imports, 0);
    assert.deepEqual(await repo.assistantLedger(januaryStart), before);
    assert.deepEqual(await repo.pendingAssistantRefunds(), []);
  });
  test(`${kind}: #353 a funded pointer does not hide a legacy refund after skipped months`, async () => {
    const {repo, actor, marker} = await legacyChat('topUp');
    const cycle = (await repo.assistantCycle(januaryStart))!;
    await repo.commitAssistantLedger([{...legacyDebit('modern'), action: 'website-chat-answer', ...ANSWER_PRICE}],
      cycle, (await repo.assistantPlan())!.version);
    await repo.appendAssistantLedger({...marker, id: 'modern-refund-pending'});
    const later = new AssistantBilling(repo, () => new Date('2026-04-01'));
    await later.siteChatMeter(actor);
    const pool = await later.pool(actor);
    assert.equal(pool.topUpCredits, 2);
    assert.equal(pool.adjustmentCredits, 0);
    assert.deepEqual((await repo.assistantLedger(pool.cycleStart)).map(row => row.id).sort(), ['modern-refund', 'turn-refund']);
    assert.deepEqual(await repo.pendingAssistantRefunds(), []);
    assert.deepEqual(await repo.pendingAssistantReservations(), []);
  });
  test(`${kind}: #353 a failed settlement after skipped months retries outside the discovery window`, async () => {
    const {repo, actor} = await legacyChat('topUp');
    const commit = repo.commitAssistantLedger;
    repo.commitAssistantLedger = async () => { throw Error('offline'); };
    const now = () => new Date('2026-04-01');
    await new AssistantBilling(repo, now).siteChatMeter(actor);
    assert.equal((await repo.pendingAssistantRefunds()).length, 1);
    repo.commitAssistantLedger = commit;
    const later = new AssistantBilling(repo, now);
    await later.siteChatMeter(actor);
    assert.equal((await later.pool(actor)).topUpCredits, 2);
    assert.deepEqual(await repo.pendingAssistantRefunds(), []);
  });
  test(`${kind}: #353 concurrent recovery resumes an interrupted import and requires the original marker`, async () => {
    const {repo, other, actor, billing, marker} = await legacyChat();
    assert.equal(await repo.importPendingAssistantRefund({...marker, cycleStart: '2025-12-01'}), false);
    assert.equal(await repo.importPendingAssistantRefund(marker), true);
    assert.equal(await repo.importPendingAssistantRefund(marker), true);
    assert.deepEqual(await repo.pendingAssistantRefunds(), [marker]);
    assert.deepEqual(await other.pendingAssistantRefunds(), []);
    await Promise.all([billing.siteChatMeter(actor), billing.siteChatMeter(actor)]);
    assert.equal((await billing.pool(actor)).balanceCredits, 1);
    assert.deepEqual(await repo.pendingAssistantRefunds(), []);
  });
  test(`${kind}: #333 spending matches audit through legacy overflow, grant changes, charge and refund`, async () => {
    const {repo, other, billing, actor} = await settlementSetup(kind, 1);
    const check = async () => {
      const cycle = (await repo.assistantCycle(januaryStart))!;
      assert.deepEqual(await repo.assistantBalances(cycle), assistantBalances(cycle, await repo.assistantLedger(januaryStart)));
      return cycle;
    };
    await repo.appendAssistantLedger(legacyDebit('first'));
    await repo.appendAssistantLedger(legacyDebit('second'));
    const cycle = await check();
    await assert.rejects(other.assistantBalances(cycle), /scope/);
    assert.equal(await other.assistantLedgerEntry(januaryStart, 'first'), undefined);
    await repo.saveAssistantCycle({...cycle, topUpCredits: 2, adjustmentCredits: 2, version: cycle.version + 1}, cycle.version);
    await check();
    const meter = (await billing.siteChatMeter(actor))!;
    await meter.reserve!('website-chat-answer', ANSWER_PRICE);
    await check();
    await meter.releaseReservation!();
    const updated = await check();
    await repo.saveAssistantCycle({...updated, allotmentCredits: 2, version: updated.version + 1}, updated.version);
    await check();
    await meter.charge('photo', PHOTO_PRICE);
    await check();
    assert.deepEqual((await repo.assistantLedger(januaryStart)).find(row => row.action === 'photo')?.funding, {topUp: 2, adjustment: 1});
  });
  const afterExpiry = new Date(Date.parse('2026-01-01T12:00:00Z') + SITE_CHAT_RESERVATION_EXPIRY_MS + 1);
  for (const fault of ['confirmed', 'unconfirmed', 'offline', 'confirmation ack lost'] as const) test(`${kind}: #352 website chat delivery (${fault})`, async () => {
    const {repo, other, billing, actor} = await settlementSetup(kind, 1);
    const before = await billing.pool(actor);
    const meter = (await billing.siteChatMeter(actor))!;
    const append = repo.appendAssistantLedger, read = repo.assistantLedgerEntry;
    let persisted = false, failedReads = 0;
    const confirm = repo.confirmAssistantDelivery;
    if (fault === 'confirmation ack lost') repo.confirmAssistantDelivery = async id => {
      await confirm(id);
      throw Error('lost confirmation acknowledgement');
    };
    repo.appendAssistantLedger = async (row, failedConfirmation) => {
      if (persisted && fault === 'offline') throw Error('offline');
      await append(row, failedConfirmation);
      if (row.action === 'website-chat-answer-delivered') {
        persisted = true;
        if (fault === 'unconfirmed' || fault === 'offline') throw Error('lost acknowledgement');
      }
    };
    repo.assistantLedgerEntry = async (start, id) => {
      if (persisted && fault !== 'confirmed') { failedReads++; throw Error('read unavailable'); }
      return read(start, id);
    };
    const response = runSiteChat({
      repo, provider: new Fake(), meter, tenantId: 'A', info: {storeName: 'Dealer A', phone: '', address: '', hours: '', about: ''},
      photoBase: '', history: [], message: 'Hello',
    });
    if (fault === 'confirmed') await response;
    else {
      await assert.rejects(response, (error: unknown) => error instanceof ApiError && error.status === 502);
      assert.ok(failedReads > 0);
    }
    assert.ok(persisted);
    assert.equal((await billing.pool(actor)).usedCredits, before.usedCredits + 1);
    assert.deepEqual(await other.pendingAssistantReservations(), []);
    assert.deepEqual(await other.pendingAssistantRefunds(), []);
    repo.appendAssistantLedger = append;
    repo.assistantLedgerEntry = read;
    repo.confirmAssistantDelivery = confirm;
    if (fault === 'confirmed') {
      assert.deepEqual(await repo.pendingAssistantReservations(), []);
      assert.deepEqual(await repo.pendingAssistantRefunds(), []);
    } else if (fault !== 'offline') assert.ok(await billing.siteChatMeter(actor));
    const later = new AssistantBilling(repo, () => afterExpiry);
    await Promise.all([later.siteChatMeter(actor), later.siteChatMeter(actor)]);
    await later.siteChatMeter(actor);
    const rows = await repo.assistantLedger(januaryStart);
    assert.equal(rows.filter(row => row.actionClass === 'answer').length, 1);
    assert.equal(rows.filter(row => row.action === 'website-chat-answer-delivered').length, 1);
    assert.equal(rows.filter(row => row.actionClass === 'refund').length, fault === 'confirmed' ? 0 : 1);
    assert.equal((await later.pool(actor)).usedCredits, before.usedCredits + (fault === 'confirmed' ? 1 : 0));
    assert.deepEqual(await repo.pendingAssistantReservations(), []);
    assert.deepEqual(await repo.pendingAssistantRefunds(), []);
  });

  test(`${kind}: #352 a refund claimed during delivery prevents confirmation`, async () => {
    const {repo, billing, actor} = await settlementSetup(kind, 1);
    const meter = (await billing.siteChatMeter(actor))!;
    await meter.reserve!('website-chat-answer', ANSWER_PRICE);
    const confirm = repo.confirmAssistantDelivery;
    repo.confirmAssistantDelivery = async id => {
      await meter.noteRefundOwed!();
      await confirm(id);
    };
    await assert.rejects(meter.noteDelivered!());
    assert.ok(await billing.siteChatMeter(actor));
    assert.equal((await billing.pool(actor)).usedCredits, 0);
    assert.deepEqual(await repo.pendingAssistantReservations(), []);
    assert.deepEqual(await repo.pendingAssistantRefunds(), []);
  });

  test(`${kind}: #325 a killed turn recovers the last credit exactly once, only after expiry and only for its tenant`, async () => {
    const {billing, actor, repo, other} = await settlementSetup(kind, 1);
    assert.equal(await (await billing.siteChatMeter(actor))!.reserve!('website-chat-answer', ANSWER_PRICE), undefined);
    const [pending] = await repo.pendingAssistantReservations();
    assert.deepEqual(await other.pendingAssistantReservations(), []);
    await other.clearAssistantReservation(pending.id);
    assert.ok(await new AssistantBilling(other, () => afterExpiry, true).siteChatMeter({...actor, tenantId: 'B'}));
    const boundary = new AssistantBilling(repo, () => new Date(afterExpiry.getTime() - 1));
    assert.equal(await boundary.siteChatMeter(actor), undefined);
    assert.deepEqual(await repo.pendingAssistantReservations(), [pending]);
    assert.deepEqual(await repo.assistantLedger(januaryStart), [pending]);
    const later = new AssistantBilling(repo, () => afterExpiry);
    await Promise.all([later.siteChatMeter(actor), later.siteChatMeter(actor)]);
    assert.ok(await later.siteChatMeter(actor));
    assert.equal((await later.pool(actor)).balanceCredits, 1);
    assert.deepEqual((await repo.assistantLedger(januaryStart)).filter(row => row.actionClass === 'refund').map(row => row.id), [pending.id + '-refund']);
    assert.deepEqual(await repo.pendingAssistantReservations(), []);
    assert.deepEqual(await repo.pendingAssistantRefunds(), []);
  });

  for (const delivered of [true, false]) test(`${kind}: #325 ${delivered ? 'delivery' : 'release'} resolves the reservation before expiry`, async () => {
    const {billing, actor, repo} = await settlementSetup(kind, 1);
    const meter = (await billing.siteChatMeter(actor))!;
    assert.equal(await meter.reserve!('website-chat-answer', ANSWER_PRICE), undefined);
    const pending = await repo.pendingAssistantReservations();
    assert.equal(pending.length, 1);
    if (delivered) {
      const append = repo.appendAssistantLedger;
      let attempts = 0;
      repo.appendAssistantLedger = async row => {
        if (++attempts === 1) throw Error('offline');
        await append(row);
        throw Error('lost acknowledgement');
      };
      await meter.noteDelivered!();
      assert.equal(attempts, 2);
      repo.appendAssistantLedger = append;
      assert.ok((await repo.assistantLedger(januaryStart)).some(row => row.id === pending[0].id + '-delivered'));
    } else {
      await meter.releaseReservation!();
      await meter.releaseReservation!();
    }
    assert.deepEqual(await repo.pendingAssistantReservations(), []);
    const later = new AssistantBilling(repo, () => afterExpiry);
    await later.siteChatMeter(actor);
    // A stale scan still has to honor the terminal ledger entry.
    repo.pendingAssistantReservations = async () => pending;
    await later.siteChatMeter(actor);
    assert.equal((await later.pool(actor)).balanceCredits, delivered ? 0 : 1);
    assert.equal((await repo.assistantLedger(januaryStart)).filter(row => row.actionClass === 'refund').length, delivered ? 0 : 1);
  });

  test(`${kind}: #325 failed reservation transaction withholds inference, lost acknowledgement confirms the atomic pointer`, async () => {
    const {billing, actor, repo} = await settlementSetup(kind, 1);
    const meter = (await billing.siteChatMeter(actor))!;
    const commit = repo.commitAssistantLedger;
    let attempts = 0;
    repo.commitAssistantLedger = async () => { attempts++; throw Error('pending write failed'); };
    assert.match((await meter.reserve!('website-chat-answer', ANSWER_PRICE))!, /withheld/);
    assert.ok(attempts > 1);
    assert.deepEqual(await repo.assistantLedger(januaryStart), []);
    assert.deepEqual(await repo.pendingAssistantReservations(), []);
    assert.equal((await billing.pool(actor)).balanceCredits, 1);
    repo.commitAssistantLedger = async (...args) => { await commit(...args); throw Error('lost acknowledgement'); };
    assert.equal(await meter.reserve!('website-chat-answer', ANSWER_PRICE), undefined);
    assert.equal((await repo.pendingAssistantReservations()).length, 1);
    assert.deepEqual(await repo.pendingAssistantReservations(), await repo.assistantLedger(januaryStart));
  });

  test(`${kind}: #325 a committed debit with failed acknowledgement and read-back is withheld and recoverable`, async () => {
    const {billing, actor, repo} = await settlementSetup(kind, 1);
    const meter = (await billing.siteChatMeter(actor))!;
    const commit = repo.commitAssistantLedger, pending = repo.pendingAssistantReservations;
    repo.commitAssistantLedger = async (...args) => { await commit(...args); throw Error('lost acknowledgement'); };
    repo.pendingAssistantReservations = async () => { throw Error('read offline'); };
    assert.match((await meter.reserve!('website-chat-answer', ANSWER_PRICE))!, /withheld/);
    repo.commitAssistantLedger = commit;
    repo.pendingAssistantReservations = pending;
    assert.equal((await pending()).length, 1);
    assert.deepEqual(await pending(), await repo.assistantLedger(januaryStart));
    const later = new AssistantBilling(repo, () => afterExpiry);
    assert.ok(await later.siteChatMeter(actor));
    assert.equal((await later.pool(actor)).balanceCredits, 1);
    assert.deepEqual(await pending(), []);
  });

  for (const source of ['allotment', 'topUp', 'killed'] as const) test(`${kind}: #323/#325 stranded ${source} refund survives renewal and concurrent reconciliation`, async () => {
    const s = await settlementSetup(kind, source !== 'topUp' ? 1 : 0);
    const {repo, actor} = s;
    const january = '2026-01-01', february = '2026-02-01';
    async function renew(start: string, end: string) {
      const old = (await repo.assistantPlan())!;
      const plan = {...old, stripeSubscriptionId: 'sub_A', paidPeriodStart: start, paidPeriodEnd: end, version: old.version + 1};
      await repo.saveAssistantPlan(plan, old.version, {id: randomUUID(), tenantId: 'A', actorId: 'stripe', type: 'assistant-plan.updated',
        aggregateId: plan.id, aggregateVersion: plan.version, occurredAt: start + 'T00:00:00Z', deliveryStatus: 'pending'});
    }
    await renew(january, february);
    const cycle = (await repo.assistantCycle(january))!;
    if (source === 'topUp') await repo.saveAssistantCycle({...cycle, topUpCredits: 1, version: cycle.version + 1}, cycle.version);
    const commit = repo.commitAssistantLedger;
    {
      const meter = await s.billing.siteChatMeter(actor);
      assert.equal(await meter!.reserve!('website-chat-answer', ANSWER_PRICE), undefined);
      if (source !== 'killed') {
        await meter!.noteRefundOwed!();
        repo.commitAssistantLedger = async () => { throw Error('offline'); };
        await meter!.releaseReservation!();
      }
    }
    repo.commitAssistantLedger = commit;
    assert.equal((await repo.pendingAssistantRefunds()).length, source === 'killed' ? 0 : 1);
    assert.equal((await repo.pendingAssistantReservations()).length, 1);
    assert.deepEqual(await s.other.pendingAssistantRefunds(), []);
    await repo.saveAssistantCycle({...cycle, id: february, cycleStart: february, cycleEnd: '2026-03-01', allotmentCredits: 0, version: 1}, 0);
    await renew(february, '2026-03-01');
    const billing = new AssistantBilling(repo, () => new Date('2026-02-02'));
    const read = repo.assistantLedger;
    const point = repo.assistantLedgerEntry;
    repo.assistantLedgerEntry = async (start, id) => { if (start === january) throw Error('unreadable'); return point(start, id); };
    assert.equal(await billing.siteChatMeter(actor), undefined);
    assert.deepEqual(await read(february), []);
    assert.equal((await repo.pendingAssistantRefunds()).length, source === 'killed' ? 0 : 1);
    assert.equal((await repo.pendingAssistantReservations()).length, 1);
    repo.assistantLedgerEntry = point;
    repo.commitAssistantLedger = async (...args) => { await commit(...args); throw Error('lost acknowledgement'); };
    await Promise.all([billing.siteChatMeter(actor), billing.siteChatMeter(actor)]);
    repo.commitAssistantLedger = commit;
    const next = await billing.siteChatMeter(actor);
    assert.ok(next);
    assert.deepEqual(await repo.pendingAssistantRefunds(), []);
    assert.deepEqual(await repo.pendingAssistantReservations(), []);
    const original = await read(january);
    assert.equal(original.filter(row => row.actionClass === 'refund').length, 0);
    const reservation = original.find(row => row.actionClass === 'answer')!;
    const refunds = await read(february);
    assert.equal(refunds.length, 1);
    assert.equal(refunds[0].id, reservation.id + '-refund');
    assert.equal(refunds[0].reservationId, reservation.id);
    assert.equal(refunds[0].originalCycleStart, january);
    assert.equal(refunds[0].credits, -1);
    const receiving = (await repo.assistantCycle(february))!;
    assert.deepEqual(await repo.assistantBalances(receiving), assistantBalances(receiving, refunds));
    const pool = await billing.pool(actor);
    assert.equal(pool.allotmentCredits, 0);
    assert.equal(pool.topUpCredits, source === 'topUp' ? 1 : 0);
    assert.equal(pool.adjustmentCredits, source !== 'topUp' ? 1 : 0);
    assert.equal(pool.balanceCredits, 1);
    assert.equal(await next.reserve!('website-chat-answer', ANSWER_PRICE), undefined);
    assert.equal((await billing.pool(actor)).balanceCredits, 0);
    await next.releaseReservation!();
    assert.equal((await billing.pool(actor)).balanceCredits, 1);
  });

  for (const overage of [0, 1]) test(`${kind}: concurrent settlement refuses the debit beyond the prepaid/overage ceiling (${overage})`, async () => {
    const s = await settlementSetup(kind, overage ? 0 : 1, overage);
    const meters = await Promise.all([s.billing.meter(s.actor), s.billing.meter(s.actor)]);
    assert.ok(meters.every(meter => meter.stop({credits: 1}) === undefined));
    // Force both attempts to reach the same cycle version before either commit.
    const commit = s.repo.commitAssistantLedger;
    let arrived = 0, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    s.repo.commitAssistantLedger = async (...args) => {
      if (++arrived <= 2) { if (arrived === 2) release(); await gate; }
      return commit(...args);
    };
    const results = await Promise.all(meters.map(meter => meter.charge('answer', {actionClass: 'answer', credits: 1})));
    assert.equal(results.filter(result => result === undefined).length, 1);
    assert.match(results.find(result => result !== undefined)!, /answer has been withheld/);
    assert.equal((await s.repo.assistantLedger('2026-01-01')).length, 1);
    assert.equal((await s.billing.pool(s.actor)).balanceCredits, overage ? -overage : 0);
    assert.equal((await Promise.all(meters.map(meter => meter.finish()))).reduce((a, b) => a + b), 1);
  });

  test(`${kind}: stale preflight cannot settle a larger action and lost acknowledgements remain paid once`, async () => {
    const s = await settlementSetup(kind, 2);
    const stale = await s.billing.meter(s.actor), winner = await s.billing.meter(s.actor);
    assert.equal(stale.stop({credits: 2}), undefined);
    const commit = s.repo.commitAssistantLedger;
    s.repo.commitAssistantLedger = async (...args) => { await commit(...args); throw new Error('lost acknowledgement'); };
    assert.equal(await winner.charge('answer', {actionClass: 'answer', credits: 1}), undefined);
    s.repo.commitAssistantLedger = commit;
    assert.match((await stale.charge('create_customer', {actionClass: 'write', credits: 2}))!, /DID execute successfully.*No further actions ran/);
    assert.equal(await winner.finish(), 1); assert.equal(await stale.finish(), 0);
    assert.equal((await s.repo.assistantLedger('2026-01-01')).length, 1);
    assert.equal((await s.billing.pool(s.actor)).balanceCredits, 1);
  });

  test(`${kind}: ample concurrent debits and a lost acknowledgement at zero settle exactly once`, async () => {
    const s = await settlementSetup(kind, 2);
    const meters = await Promise.all([s.billing.meter(s.actor), s.billing.meter(s.actor)]);
    const commit = s.repo.commitAssistantLedger;
    s.repo.commitAssistantLedger = async (...args) => { await commit(...args); throw new Error('lost acknowledgement'); };
    assert.deepEqual(await Promise.all(meters.map(meter => meter.charge('answer', {actionClass: 'answer', credits: 1}))), [undefined, undefined]);
    assert.equal((await s.repo.assistantLedger('2026-01-01')).length, 2);
    assert.equal((await s.billing.pool(s.actor)).balanceCredits, 0);
    assert.deepEqual(await Promise.all(meters.map(meter => meter.finish())), [1, 1]);
  });

  test(`${kind}: batch settlement checks the sum and preserves the 201-debit path`, async () => {
    const s = await settlementSetup(kind, 201);
    const plan = (await s.repo.assistantPlan())!, cycle = (await s.repo.assistantCycle('2026-01-01'))!;
    const entries = Array.from({length: 201}, (_, i) => ({id: `debit-${i}`, tenantId: 'A', actorId: 'user-A', action: 'search_vehicles', actionClass: 'read' as const,
      credits: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cycleStart: cycle.cycleStart, createdAt: '2026-01-01T12:00:00Z'}));
    await assert.rejects(s.repo.commitAssistantLedger(entries.map((entry, i) => i === 0 ? {...entry, actionClass: 'write' as const, credits: 2} : entry), cycle, plan.version), {code: 'ASSISTANT_CREDITS_EXHAUSTED'});
    assert.equal((await s.repo.assistantLedger(cycle.cycleStart)).length, 0);
    await s.repo.commitAssistantLedger(entries, cycle, plan.version);
    assert.equal((await s.repo.assistantLedger(cycle.cycleStart)).length, 201);
    assert.equal((await s.billing.pool(s.actor)).balanceCredits, 0);
  });
}

for (const kind of ['memory', 'dynamo'] as const) test(`${kind}: paid renewal rejects superseded ledger commits without writes and accepts the current cycle`, async () => {
  const s = await settlementSetup(kind, 75);
  const oldCycle = (await s.repo.assistantCycle('2026-01-01'))!, oldPlan = (await s.repo.assistantPlan())!;
  const plan = {...oldPlan, stripeSubscriptionId: 'sub_A', paidPeriodStart: '2026-02-01', paidPeriodEnd: '2026-03-01', version: oldPlan.version + 1};
  await s.repo.saveAssistantPlan(plan, oldPlan.version, {id: randomUUID(), tenantId: 'A', actorId: 'stripe', type: 'assistant-plan.updated', aggregateId: plan.id, aggregateVersion: plan.version, occurredAt: '2026-02-01T00:00:00Z', deliveryStatus: 'pending'});
  const cycle = {...oldCycle, id: plan.paidPeriodStart, cycleStart: plan.paidPeriodStart, cycleEnd: plan.paidPeriodEnd, topUpCredits: 2, version: 1};
  await s.repo.saveAssistantCycle(cycle, 0);
  const entry = {id: 'late-debit', tenantId: 'A', actorId: 'user-A', action: 'answer', actionClass: 'answer' as const, credits: 1,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cycleStart: oldCycle.cycleStart, createdAt: '2026-02-01T00:00:00Z'};
  await assert.rejects(s.repo.commitAssistantLedger([entry], oldCycle, plan.version), {status: 409, code: 'CONFLICT'});
  assert.deepEqual(await s.repo.assistantLedger(oldCycle.cycleStart), []);
  assert.deepEqual(await s.repo.assistantCycle(oldCycle.id), oldCycle);
  assert.deepEqual(await s.repo.assistantCycle(cycle.id), cycle);
  assert.deepEqual(await s.repo.assistantLedger(cycle.cycleStart), []);
  await s.repo.commitAssistantLedger([{...entry, cycleStart: cycle.cycleStart}], cycle, plan.version);
  assert.equal((await s.repo.assistantLedger(cycle.cycleStart)).length, 1);
});

for (const kind of ['memory', 'dynamo'] as const) {
  for (const [name, script, credits, actions, usageRows] of [
    ['lookup then free answer', [calls('search_vehicles'), reply], 1, 1, 1],
    ['failed rounds then answer', [calls('unknown'), calls('get_vehicle'), reply], 1, 1, 2],
    ['mixed calls and multiple rounds', [calls('unknown', 'get_vehicle', 'search_vehicles', 'search_vehicles'), calls('unknown'), calls('get_vehicle', 'search_vehicles'), reply], 3, 3, 2],
    ['answer only', [reply], 1, 1, 0],
  ] as const) test(`${kind}: reconciles every provider round: ${name}`, async () => {
    const s = await settlementSetup(kind, credits);
    const fake = new Fake([...script]);
    const result = await runAssistant([{role: 'user', content: [{text: 'Help'}]}], fake,
      {sub: 'user-A', 'custom:tenant_id': 'A'} as AuthClaims,
      async () => ({statusCode: 200, headers: {}, body: JSON.stringify({data: []})}), await s.billing.meter(s.actor));
    assert.equal(result.reply, 'Done'); assert.equal(result.creditsUsed, credits);
    const rows = await s.repo.assistantLedger('2026-01-01');
    assert.equal(rows.filter(row => row.actionClass === 'usage').length, usageRows);
    for (const key of Object.keys(fake.lastUsage) as (keyof typeof fake.lastUsage)[])
      assert.equal(rows.reduce((sum, row) => sum + row[key], 0), fake.lastUsage[key] * fake.count);
    const usage = (await s.billing.usage(s.actor)).byUser[0];
    assert.equal(usage.actions, actions); assert.equal(usage.credits, credits); assert.deepEqual(usage.skills, {});
    for (const key of Object.keys(fake.lastUsage) as (keyof typeof fake.lastUsage)[])
      assert.equal(usage[key], fake.lastUsage[key] * fake.count);
    assert.equal((await s.billing.pool(s.actor)).balanceCredits, 0);
    assert.deepEqual(await s.repositories.forTenant('B').assistantLedger('2026-01-01'), []);
  });

  test(`${kind}: usage-only validation, atomic retry and zero-token noise`, async () => {
    const s = await settlementSetup(kind, 1), meter = await s.billing.meter(s.actor);
    await meter.recordUsage!(zeroUsage);
    assert.deepEqual(await s.repo.assistantLedger('2026-01-01'), []);
    await meter.charge('answer', {actionClass: 'answer', credits: 1});
    const commit = s.repo.commitAssistantLedger;
    s.repo.commitAssistantLedger = async (...args) => { await commit(...args); throw new Error('lost ack'); };
    await meter.recordUsage!(new Fake().lastUsage);
    assert.equal(await meter.finish(), 1);
    const rows = await s.repo.assistantLedger('2026-01-01');
    assert.equal(rows.length, 2);
    const usage = rows.find(row => row.actionClass === 'usage');
    assert.ok(usage);
    assert.equal(usage.credits, 0);
    s.repo.commitAssistantLedger = commit;
    const cycle = (await s.repo.assistantCycle('2026-01-01'))!, plan = (await s.repo.assistantPlan())!;
    for (const patch of [{actionClass: 'usage' as const, credits: 1}, {actionClass: 'read' as const, credits: 0}])
      await assert.rejects(s.repo.commitAssistantLedger([{...usage, id: randomUUID(), ...patch}], cycle, plan.version), /Invalid assistant ledger/);
    assert.equal((await s.billing.pool(s.actor)).balanceCredits, 0);
  });
}

test('usage recording failures and deadlines preserve the free answer', async () => {
  for (const mode of ['throw', 'timeout'] as const) {
    const s = await setup(); await s.plan(); await s.balance(1);
    const meter = await s.billing.meter(s.actor);
    let clock = 0, recordings = 0, answerClockReads = 0;
    meter.recordUsage = async () => {
      recordings++;
      if (mode === 'throw') throw new Error('offline');
      return new Promise<void>(() => {});
    };
    const fake = new Fake([calls('search_vehicles'), reply]);
    const converse = fake.converse.bind(fake);
    fake.converse = async () => { const message = await converse(); if (fake.count === 2 && mode === 'timeout') clock = 44_990; return message; };
    // Leave work time for the answer, then only 10ms for usage settlement.
    const result = await runAssistant([{role: 'user', content: [{text: 'Help'}]}], fake,
      {sub: 'user-A', 'custom:tenant_id': 'A'} as AuthClaims,
      async () => ({statusCode: 200, headers: {}, body: '{}'}), meter,
      {now: () => mode === 'timeout' && fake.count === 2 ? (++answerClockReads === 1 ? 39_990 : 44_990) : clock});
    assert.equal(result.reply, 'Done'); assert.equal(result.creditsUsed, 1); assert.equal(recordings, 1);
  }
});

test('step and time limits retain usage from every returned round', async () => {
  for (const mode of ['steps', 'time'] as const) {
    const s = await setup(); await s.plan();
    const fake = new Fake(Array.from({length: 11}, () => calls('search_vehicles')));
    let clock = 0;
    const converse = fake.converse.bind(fake);
    fake.converse = async () => { const message = await converse(); if (mode === 'time' && fake.count === 2) clock = 40_000; return message; };
    const result = await runAssistant([{role: 'user', content: [{text: 'Help'}]}], fake,
      {sub: 'user-A', 'custom:tenant_id': 'A'} as AuthClaims,
      async () => ({statusCode: 200, headers: {}, body: '{}'}), await s.billing.meter(s.actor), {now: () => clock});
    assert.match(result.reply, mode === 'steps' ? /step limit/ : /ran out of time/);
    assert.equal(result.creditsUsed, mode === 'steps' ? 10 : 1);
    const rows = await s.repo.assistantLedger('2026-01-01');
    for (const key of Object.keys(fake.lastUsage) as (keyof typeof fake.lastUsage)[])
      assert.equal(rows.reduce((sum, row) => sum + row[key], 0), fake.lastUsage[key] * fake.count);
  }
});

test('help links follow article order across searches, deduplicate and stop at three articles', async () => {
  const search = (query: string): AssistantMessage => ({role: 'assistant', content: [{toolUse: {name: 'search_help', toolUseId: query, input: {query}}}]});
  const recon = search('How do I record a reconditioning cost?');
  const s = await setup(new Fake([recon, reply, recon, search('record a reconditioning cost'), search('equity mining'), search('scan VIN'), reply]));
  await s.plan();
  const pair = [
    {kind: 'read', title: 'How to track reconditioning steps and costs before a car goes on sale', url: 'https://freedms.co/help/reconditioning.html'},
    {kind: 'open', route: '#/recon'},
    {kind: 'read', title: 'How to check AI credits, review charges and join the waiting list', url: 'https://freedms.co/help/ai-credits.html'},
  ];
  assert.deepEqual((await s.chat()).data.links, pair);
  assert.deepEqual((await s.chat()).data.links, [...pair,
    {kind: 'read', title: 'How to find past customers who may be ready to trade', url: 'https://freedms.co/help/equity-mining.html'},
    {kind: 'open', route: '#/equity'},
  ]);
});

test('a free help turn leaves no links or charges on the next turn beyond the requested write', async () => {
  const s = await setup(new Fake([calls('search_help'), reply, calls('create_customer'), reply]));
  await s.plan();
  const help = (await s.chat()).data;
  assert.equal(help.creditsUsed, 0);
  assert.equal(help.links.length, 1);
  const work = (await s.chat()).data;
  assert.equal('links' in work, false);
  assert.deepEqual(work.transcript, [{tool: 'create_customer', ok: true}]);
  assert.equal(work.creditsUsed, 2);
  assert.equal((await s.get('/assistant/pool')).data.usedCredits, 2);
});

const gap = 'How do I enable fingerprint authentication?';
const helpCall = (name: string, input: Record<string, string>): AssistantMessage =>
  ({role: 'assistant', content: [{toolUse: {name, input, toolUseId: name}}]});
const searchGap = helpCall('search_help', {query: gap});
const fileGap = (question = gap) => helpCall('submit_help_request', {question});
async function helpChat(s: Awaited<ReturnType<typeof setup>>, turns: string[], surface?: string) {
  const messages = turns.map((text, index) => ({role: index % 2 ? 'assistant' : 'user', text}));
  const result = await s.handle({method: 'POST', path: '/assistant/chat', claims: s.auth(),
    body: JSON.stringify({messages, context: surface ? {surface} : undefined})});
  assert.equal(result.statusCode, 200, result.body);
  return JSON.parse(result.body).data;
}

test('procedural questions search first, offer only public help and never pay for a direct answer (#378)', async () => {
  const question = 'How do I invite a teammate?';
  const provider: AssistantProvider = {
    configured: true,
    lastUsage: {inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0},
    async converse(history, specs) {
      assert.deepEqual(specs.map(spec => spec.toolSpec?.name), ['search_help']);
      assert.equal(history.at(-2)?.content?.[0]?.toolUse?.name, 'search_help');
      assert.deepEqual(history.at(-2)?.content?.[0]?.toolUse?.input, {query: question});
      assert.match(history.at(-1)?.content?.[0]?.toolResult?.content?.[0]?.text ?? '', /invite-your-team/);
      return {role: 'assistant', content: [{text: 'For the hosted pilot, ask your pilot operator to create the account.'}]};
    },
  };
  const s = await setup(provider);
  await s.plan();
  const result = await helpChat(s, [question]);
  assert.deepEqual(result.transcript, [{tool: 'search_help', ok: true}]);
  assert.equal(result.creditsUsed, 0);
  assert.match(result.reply, /https:\/\/freedms\.co\/help\/invite-your-team\.html$/);
  assert.equal(result.links[0].url, 'https://freedms.co/help/invite-your-team.html');
  const rows = await s.repo.assistantLedger('2026-01-01');
  assert.equal(rows.reduce((sum, row) => sum + row.inputTokens, 0), 10);
  assert.equal(rows.reduce((sum, row) => sum + row.outputTokens, 0), 5);
  assert.equal((await s.billing.pool(s.actor)).balanceCredits, 75);
});

test('a help-only turn rejects a mixed tool batch before any dealership work or charge (#378)', async () => {
  const s = await setup(new Fake([calls('list_users', 'create_customer'), calls('create_customer'), reply]));
  await s.plan();
  const question = 'How can I invite a teammate?';
  const result = await helpChat(s, [question]);
  assert.deepEqual(result.transcript, [{tool: 'search_help', ok: true}, {tool: 'list_users', ok: false}, {tool: 'create_customer', ok: false}]);
  assert.equal(result.creditsUsed, 0);
  assert.equal((await s.billing.pool(s.actor)).balanceCredits, 75);
  assert.ok(!(await s.repo.events()).some(e => e.type === 'customer.created'));
  const work = await helpChat(s, [question, result.reply, 'Create a customer named Test.']);
  assert.deepEqual(work.transcript, [{tool: 'create_customer', ok: true}]);
  assert.equal(work.creditsUsed, 2);
});

test('help preserves pilot directions, replaces unsupported claims with real steps and ends with a source (#378)', async () => {
  for (const [question, draft, expected] of [
    ['How do I invite a teammate?', 'Create a local invitation.', /hosted pilot, ask your pilot operator/],
    ['How do I open a repair order?', 'I updated the price to $19,000.', /Open walk-in repair order/],
    ['How do I change my password?', 'https://freedms.co/help/account-security.html\nComplete the steps yourself.', /Complete the steps yourself/],
  ] as const) {
    const s = await setup(new Fake([{role: 'assistant', content: [{text: draft}]}]));
    await s.plan();
    const result = await helpChat(s, [question]);
    assert.equal(result.creditsUsed, 0);
    assert.match(result.reply, expected);
    assert.doesNotMatch(result.reply, /19,000/);
    assert.ok(result.reply.endsWith(result.links[0].url));
  }
});

const inviteQuestion = 'What are the steps to invite a teammate?';
const directGuess: AssistantMessage = {role: 'assistant', content: [{text: 'Discard this guess.'}]};
for (const [scenario, script, searches, refused] of [
  ['direct answer', [directGuess], 1, []],
  ['wrong tool first', [calls('list_users')], 1, ['list_users']],
  ['record tools after search', [helpCall('search_help', {query: inviteQuestion}), calls('list_users', 'create_customer')], 2, ['list_users', 'create_customer']],
] as const) {
  test(`how-to stays free with ${scenario}`, async () => {
    const fake = new Fake([...script]);
    const histories: AssistantMessage[][] = [];
    const s = await setup({configured: true, lastUsage: fake.lastUsage, converse: async messages => {
      histories.push(structuredClone(messages));
      return fake.converse();
    }});
    await s.plan();
    const before = await s.billing.pool(s.actor);
    const result = await helpChat(s, [inviteQuestion], 'vehicles');
    const rows = await s.repo.assistantLedger('2026-01-01');
    assert.equal((await s.billing.pool(s.actor)).balanceCredits, before.balanceCredits);
    assert.equal(result.creditsUsed, 0);
    // The server searches before the first provider call. A second public
    // search is allowed, but a record request ends the turn at the article.
    assert.deepEqual(result.transcript, [
      ...Array.from({length: searches}, () => ({tool: 'search_help', ok: true})),
      ...refused.map(tool => ({tool, ok: false})),
    ]);
    assert.equal(histories.length, script.length);
    assert.doesNotMatch(result.reply, /Discard this guess/);
    assert.match(result.reply, /hosted pilot, ask your pilot operator/);
    assert.ok(result.reply.endsWith('https://freedms.co/help/invite-your-team.html'));
    assert.equal(result.links[0].url, 'https://freedms.co/help/invite-your-team.html');
    assert.deepEqual(result.links[1], {kind: 'open', route: '#/users'});
    const blocks = histories[0].flatMap(message => message.content ?? []);
    assert.deepEqual(blocks.find(b => b.toolUse)?.toolUse?.input, {query: inviteQuestion});
    const results = blocks.flatMap(b => b.toolResult ? [b.toolResult] : []);
    assert.match(results[0].content![0].text!, /invite-your-team/);
    assert.deepEqual(results.map(r => r.status), ['success']);
    assert.deepEqual(rows.map(r => r.action), [...Array(searches).fill('search_help'), 'provider-usage']);
    assert.ok(rows.every(r => r.credits === 0));
    assert.equal(rows[0].inputTokens, 0);
    assert.equal(rows[0].outputTokens, 0);
    assert.ok(rows.slice(1).every(r => r.inputTokens === 10 && r.outputTokens === 5));
  });
}

for (const extra of [false, true]) {
  test(`help filing with ${extra ? 'one' : 'no'} record write settles only record credits and retains usage`, async () => {
    const s = await setup(new Fake([searchGap, fileGap(), ...(extra ? [calls('create_customer')] : []), reply]));
    await s.plan();
    const result = await helpChat(s, [gap, 'Shall I file?', 'Yes'], 'vehicles');
    assert.equal(result.creditsUsed, extra ? 2 : 0);
    const rows = await s.repo.assistantLedger('2026-01-01');
    assert.deepEqual(rows.map(r => r.action), ['search_help', 'submit_help_request', ...(extra ? ['create_customer'] : []), 'provider-usage']);
    assert.equal(rows[1].credits, 0);
    assert.ok(rows.every(r => r.inputTokens === 10 && r.outputTokens === 5));
    const [idea] = (await s.get('/ideas')).data;
    assert.equal(idea.kind, 'needs help article');
    assert.equal(idea.title, gap);
    assert.equal(idea.description, gap + '\n\nArticles tried: none\nScreen: vehicles');
    assert.equal(idea.surface, 'vehicles');
    assert.deepEqual((await s.get('/ideas/dealership', 'B')).data, []);
    assert.deepEqual(await s.repositories.ideasQueue(), [idea]);
    const events = (await s.repo.events()).filter(e => e.type === 'idea.submitted');
    assert.equal(events.length, 1);
    assert.equal(events[0].aggregateId, idea.id);
    assert.equal(events[0].actorType, 'agent');
  });
}

test('help filing requires a successful search this invocation and only the latest dealer can reject a match', async () => {
  const question = 'How do I scan a VIN?';
  for (const [search, latest, allowed] of [
    [false, "That didn't answer my question", false], [true, 'Please file', false],
    [true, "It didn't answer me", true], [true, 'That doesn’t answer it', true],
    [true, 'Not helpful', true], [true, "I still don't understand", true], [true, "That article didn't help", true],
  ] as const) {
    const s = await setup(new Fake([calls('search_help'), reply, ...(search ? [calls('search_help')] : []), fileGap(question), reply]));
    await s.plan();
    await helpChat(s, [question]);
    const result = await helpChat(s, ['Not helpful', 'Try again', question, "That didn't answer it", latest]);
    assert.equal(result.transcript.at(-1).ok, allowed);
    assert.equal(result.creditsUsed, 0);
    const ideas = await s.repo.ideas();
    assert.equal(ideas.length, Number(allowed));
    if (allowed) {
      assert.equal(ideas[0].surface, '');
      assert.equal(ideas[0].description, question + '\n\nArticles tried: add-inventory');
    }
  }
});

test('record details and invented questions cannot enter Ideas or charge credits', async () => {
  for (const detail of ['(555) 123-4567', '1HGCM82633A004352', 'stock #A123', 'STOCK-98', 'stock number B-22', 'DEMO-101', 'invented']) {
    const question = gap + ' ' + detail;
    const s = await setup(new Fake([searchGap, fileGap(question), reply]));
    await s.plan();
    const result = await helpChat(s, [detail === 'invented' ? gap : question]);
    assert.equal(result.transcript.at(-1).ok, false);
    assert.equal(result.creditsUsed, 0);
    assert.deepEqual(await s.repo.ideas(), []);
    assert.ok(!(await s.repo.events()).some(e => e.type === 'idea.submitted'));
  }
});

test('demo assistant offers first, then searches again and confirms the filing and where to watch', async () => {
  const s = await setup(new LocalAssistantProvider());
  await s.plan();
  const offer = await helpChat(s, [gap]);
  assert.match(offer.reply, /file.*Ideas/);
  assert.deepEqual(await s.repo.ideas(), []);
  const result = await helpChat(s, [gap, offer.reply, 'Yes, please.']);
  assert.ok(result.reply.includes(gap), result.reply);
  assert.match(result.reply, /filed.*Ideas under Workspace/);
  assert.equal(result.creditsUsed, 0);
  assert.equal((await s.repo.ideas()).length, 1);
});

test('demo assistant asks for a clean restatement before filing a question with a stock number', async () => {
  const s = await setup(new LocalAssistantProvider());
  await s.plan();
  const question = gap + ' Stock #A123';
  const offer = await helpChat(s, [question]);
  const result = await helpChat(s, [question, offer.reply, 'Yes']);
  assert.match(result.reply, /restate the question without record details/i);
  assert.equal(result.creditsUsed, 0);
  assert.deepEqual(await s.repo.ideas(), []);
});
