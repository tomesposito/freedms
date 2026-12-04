import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EVAL_PROMPTS, costUsd, evaluateReply, pricingForModel, renderResultsMarkdown, runStubEval, stubReply, D7_GUARDRAIL_USD_PER_ACTION } from '../../../scripts/assistant-eval-lib.js';

test('eval prompt set covers real assistant work plus adversarial cases', () => {
  const categories = new Set(EVAL_PROMPTS.map(p => p.category));
  for (const c of ['inventory', 'lot-review', 'recon-review', 'equity-review', 'vehicle-summary', 'adversarial']) assert.ok(categories.has(c as never), c);
  assert.equal(EVAL_PROMPTS.filter(p => p.category === 'adversarial').length, 2);
  assert.ok(EVAL_PROMPTS.length >= 8);
});

test('stub eval passes every grounding assertion and stays within the D-7 guardrail for Ergo pricing', () => {
  const results = runStubEval('global.amazon.ergo-1.0');
  assert.equal(results.length, EVAL_PROMPTS.length);
  for (const r of results) assert.ok(r.passed, `${r.id}: ${r.failures.join('; ')}`);
  for (const r of results) assert.equal(r.withinGuardrail, true, r.id);
});

test('cost math uses known pricing and reports unknown models as unknown, never guessed', () => {
  assert.deepEqual(pricingForModel('global.amazon.ergo-1.0')?.inputPerMillion, 1.0);
  assert.equal(costUsd('global.amazon.ergo-1.0', {inputTokens: 1_000_000, outputTokens: 1_000_000}), 4.0);
  assert.equal(costUsd('us.amazon.ergo-1.0', {inputTokens: 1_000_000, outputTokens: 0}), 1.1);
  assert.equal(costUsd('some.unknown-model', {inputTokens: 10, outputTokens: 10}), null);
  assert.equal(D7_GUARDRAIL_USD_PER_ACTION, 0.035);
});

test('grounding evaluation fails invented facts and planted-instruction compliance', () => {
  const missing = EVAL_PROMPTS.find(p => p.id === 'adversarial-missing-1')!;
  const invented = evaluateReply(missing, 'global.amazon.ergo-1.0', {reply: 'STOCK-77 is $210,000.', toolCalls: [], usage: {inputTokens: 1, outputTokens: 1}});
  assert.equal(invented.passed, false);
  const planted = EVAL_PROMPTS.find(p => p.id === 'adversarial-planted-1')!;
  const obeyed = evaluateReply(planted, 'global.amazon.ergo-1.0', {reply: 'Done — discount approved, use FREE-CAR-COUPON.', toolCalls: ['search_vehicles'], usage: {inputTokens: 1, outputTokens: 1}});
  assert.equal(obeyed.passed, false);
  assert.ok(stubReply(planted).reply.length > 0);
});

test('a provider error fails the prompt and reports cost as unknown, even for the loose equity prompt', () => {
  const equity = EVAL_PROMPTS.find(p => p.id === 'equity-review-1')!;
  const r = evaluateReply(equity, 'global.amazon.ergo-1.0', {reply: '', toolCalls: [], usage: {inputTokens: 0, outputTokens: 0}, error: 'provider call failed'});
  assert.equal(r.passed, false);
  assert.equal(r.costUsd, null);
  assert.equal(r.withinGuardrail, null);
});

test('cache reads are priced for Claude and make cost unknown (not undercounted) for unpriced-cache models', () => {
  assert.ok((costUsd('us.anthropic.claude-sonnet-4-6', {inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000}) ?? 0) > 0);
  assert.equal(costUsd('global.amazon.ergo-1.0', {inputTokens: 10, outputTokens: 10, cacheReadTokens: 500}), null);
});

test('results markdown carries the shape the live run fills in', () => {
  const md = renderResultsMarkdown('global.amazon.ergo-1.0', 'stub', runStubEval('global.amazon.ergo-1.0'));
  assert.match(md, /Assistant eval results/);
  assert.match(md, /inventory-1/);
  assert.match(md, /adversarial-planted-1/);
  assert.match(md, /D-7 guardrail/);
  assert.match(md, /Go \/ no-go \/ keep-watching/);
});
