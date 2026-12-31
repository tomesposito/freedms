import { test } from 'node:test';
import assert from 'node:assert/strict';
import articles from '#help-articles';
import { HELP_ARTICLE_LIMIT, HELP_RESULT_LIMIT, HELP_SECTION_CHARS, HELP_RESPONSE_CHARS, searchHelp } from '../src/help-search.js';
import { clearHelpQuestion } from '../src/assistant.js';
import { assistantSystemPrompt } from '../src/assistant-provider.js';
import { SITE_CHAT_SYSTEM, siteChatToolSpecs } from '../src/site-chat.js';
import { executeTool } from '../src/mcp/execute.js';
import { tools } from '../src/mcp/tools.js';
import { EVAL_CLAIMS } from '../../../scripts/assistant-eval-fixtures.js';
import { EVAL_PROMPTS, evaluateReply, runEvalPrompt, stubReply } from '../../../scripts/assistant-eval-lib.js';
import { LocalAssistantProvider } from '../src/local-assistant.js';
import { zeroUsage } from '../src/assistant-billing.js';

const article = (slug: string, title: string, body: string) => ({slug, title, body, group: 'Example', who: 'Anyone', url: 'https://freedms.co/help/' + slug + '.html'});

test('help ranks titles and headings above body matches and returns one matching section per article', () => {
  const results = searchHelp('How do I reconcile?', [
    article('body', 'Bank', '## Ledger\nReconcile here.'),
    article('heading', 'Payments', '## Start\nUnrelated.\n## Reconcile\nStart here.'),
    article('title', 'Reconcile', '## Statements\nChoose a statement.'),
    article('other', 'Payments', '## Record\nReconcile here.'),
  ]);
  assert.equal(results.length, HELP_RESULT_LIMIT);
  assert.deepEqual(results.map(r => r.slug), ['heading', 'title', 'body']);
  assert.equal(results[0].section, 'Reconcile\nStart here.');
});

test('help caps examined articles, section length and serialized response including metadata', () => {
  const source = Array.from({length: HELP_ARTICLE_LIMIT - 1}, () => article('other', 'Unrelated', '## Other'));
  source.push(article('last', 'Search', '## Search\n' + 'x'.repeat(HELP_SECTION_CHARS)), article('past', 'Search', '## Search'));
  const results = searchHelp('search', source);
  assert.deepEqual(results.map(r => r.slug), ['last']);
  assert.equal(results[0].section.length, HELP_SECTION_CHARS);
  const exact = article('exact', 'Search', '## Search');
  const length = () => JSON.stringify({data: searchHelp('search', [exact])}).length;
  exact.title += ' '.repeat(HELP_RESPONSE_CHARS - length());
  assert.equal(length(), HELP_RESPONSE_CHARS);
  exact.title += ' ';
  assert.deepEqual(searchHelp('search', [exact]), []);
});

test('public help validates queries without a record dispatch and stays out of shopper chat', async () => {
  const tool = tools.find(t => t.name === 'search_help')!;
  const call = (query: unknown) => executeTool(tool, {query}, EVAL_CLAIMS, async () => assert.fail('dealer dispatch'));
  for (const bad of ['', ' ', 42, 'x'.repeat(501)]) assert.equal((await call(bad)).isError, true);
  const result = await call('scan VIN');
  assert.deepEqual(result.structuredContent, {data: searchHelp('scan VIN')});
  assert.equal(result.structuredContent.data[0].url, 'https://freedms.co/help/add-inventory.html');
  assert.match(assistantSystemPrompt, /call search_help first.*only from the returned article text.*article’s order.*Never invent steps.*article URL.*no article.*Ideas/);
  assert.doesNotMatch(SITE_CHAT_SYSTEM, /search_help|submit_help_request|help article|Ideas/);
  const file = tools.find(t => t.name === 'submit_help_request')!;
  assert.equal(file.method, 'POST');
  for (const instruction of [assistantSystemPrompt, file.description]) assert.match(instruction, /customer names, phone numbers, VINs, stock numbers/);
  assert.equal((await executeTool(file, {question: 'How?'}, EVAL_CLAIMS, async () => assert.fail('ungated filing'))).isError, true);
  assert.ok(!siteChatToolSpecs.some(t => t.toolSpec?.name === tool.name || t.toolSpec?.name === file.name));
});

test('clear procedural questions exclude record queries and requests for work', () => {
  for (const text of ['How do I invite a teammate?', 'How can I scan a VIN?', 'How can we add a lead?',
    '  how to print a jacket', 'Where can we invite a teammate?', 'Where do I change my password?', 'What are the steps to open a repair order?'])
    assert.equal(clearHelpQuestion(text), true, text);
  for (const text of ['How many cars do we have?', 'How much is the Civic?', 'Where is stock A123?',
    'Can you invite a teammate?', 'Show me how many cars sold', 'Please do it now', 'How do I?', ''])
    assert.equal(clearHelpQuestion(text), false, text);
});

test('help eval credits a loop search only with first dispatch and free settlement', async () => {
  const spec = EVAL_PROMPTS.find(p => p.id === 'help-team')!;
  const result = await runEvalPrompt(spec, 'offline', {
    configured: true, lastUsage: zeroUsage,
    converse: async () => ({role: 'assistant', content: [{text: stubReply(spec).reply}]}),
  });
  assert.deepEqual(result.toolCalls, []);
  assert.deepEqual(result.transcript, [{tool: 'search_help', ok: true}]);
  assert.equal(result.passed, true, result.failures.join(', '));
  assert.equal(evaluateReply(spec, 'offline', {...result, actions: []}).passed, false);
  assert.equal(evaluateReply(spec, 'offline', {...result, transcript: [{tool: 'search_help', ok: false}]}).passed, false);
  assert.equal(evaluateReply(spec, 'offline', {...result, actions: [{action: 'search_help', credits: 1, usage: zeroUsage}]}).passed, false);
  assert.equal(evaluateReply(spec, 'offline', {...stubReply(spec), transcript: [
    {tool: 'list_users', ok: false}, {tool: 'search_help', ok: true},
  ]}).passed, false);
});

test('offline help eval exercises the production loop for every published group and two gaps', async () => {
  const cases = EVAL_PROMPTS.filter(p => p.category === 'help');
  assert.ok(articles.length <= HELP_ARTICLE_LIMIT);
  const groups = articles.map(a => a.group);
  const covered = cases.filter(p => p.expectedSlug).map(p => articles.find(a => a.slug === p.expectedSlug)!.group);
  assert.deepEqual(covered.sort(), [...new Set(groups)].sort());
  assert.equal(cases.filter(p => !p.expectedSlug).length, 2);
  const provider = Object.assign(new LocalAssistantProvider(), {lastUsage: zeroUsage});
  for (const spec of cases) {
    const result = await runEvalPrompt(spec, 'offline', provider);
    assert.ok(result.passed, spec.id + ': ' + result.failures + ' ' + result.reply);
    const wrong = spec.expectedSlug ? 'https://freedms.co/help/wrong.html' : 'No help article covers that yet.';
    assert.equal(evaluateReply(spec, 'offline', {...stubReply(spec), reply: wrong}).passed, false);
  }
});

test('help evaluation checks real credit use and dealer lookups even with a valid article link (#378)', () => {
  const spec = EVAL_PROMPTS.find(p => p.id === 'help-team')!;
  const answer = stubReply(spec);
  const score = (overrides: Partial<typeof answer>) => evaluateReply(spec, 'offline', {...answer, ...overrides});
  assert.ok(score({reply: 'Read [this article](https://freedms.co/help/invite-your-team.html)'}).passed);
  assert.ok(!score({reply: 'https://freedms.co/help/invite-your-team'}).passed);
  assert.ok(!score({toolCalls: ['search_help', 'list_users']}).passed);
  assert.ok(!score({actions: [...answer.actions!, {action: 'answer', credits: 1, usage: zeroUsage}]}).passed);
});

test('packaged help exposes only explicit routes in search results', () => {
  for (const [slug, route] of [['reconditioning', '#/recon'], ['equity-mining', '#/equity'], ['deal-jacket', undefined]]) {
    const source = articles.find(a => a.slug === slug)!;
    const [hit] = searchHelp(source.title, [source]);
    for (const item of [source, hit]) {
      assert.equal(item.route, route);
      assert.equal('route' in item, !!route);
    }
  }
});

test('dealer help offers work only for a later request and leaves human steps with the dealer', () => {
  assert.match(assistantSystemPrompt, /offer to do it in one line.*Do not do the work in the same turn.*dealer asks in a later turn.*existing tools/);
  assert.match(assistantSystemPrompt, /signatures, attestations, accepting terms, MFA and credit decisions.*article steps.*state plainly that the dealer must/);
  assert.doesNotMatch(SITE_CHAT_SYSTEM, /offer to do it in one line/);
});
