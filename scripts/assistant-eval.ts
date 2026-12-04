/**
 * Assistant model evaluation harness (issue #238).
 * Offline by default (stub mode). Live mode runs each prompt once through
 * Bedrock Converse with the named model and records the raw reply, any
 * tool-use blocks it requested, token usage and computed cost. It does NOT
 * execute tools or change any default — it only measures, for Tom's D-13 call.
 *   node --import tsx scripts/assistant-eval.ts [--model <id>] [--mode stub|live] [--out <file>]
 * Stub default model: global.amazon.ergo-1.0 (the model under evaluation).
 */
import { writeFile } from 'node:fs/promises';
import { EVAL_PROMPTS, evaluateReply, renderResultsMarkdown, runStubEval, type EvalReply } from './assistant-eval-lib.js';

const argv = process.argv.slice(2);
const flag = (name: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
if (argv.includes('--help')) {
  console.log('Usage: node --import tsx scripts/assistant-eval.ts [--model <id>] [--mode stub|live] [--out <file>]');
  process.exit(0);
}
const modelId = flag('model') ?? process.env.FREEDMS_ASSISTANT_EVAL_MODEL ?? 'global.amazon.ergo-1.0';
const mode = flag('mode') ?? 'stub';
const outPath = flag('out') ?? 'assistant-eval-results.md';

let results;
if (mode === 'stub') {
  results = runStubEval(modelId);
} else if (mode === 'live') {
  const { BedrockAssistantProvider } = await import('../packages/api/src/assistant-provider.js');
  const provider = new BedrockAssistantProvider(modelId);
  results = [];
  for (const spec of EVAL_PROMPTS) {
    let outcome: EvalReply;
    try {
      const message = await provider.converse([{role: 'user', content: [{text: spec.prompt}]}], [], {timeoutMs: 15_000});
      outcome = {
        reply: message.content?.map(block => block.text ?? '').join('') ?? '',
        toolCalls: (message.content ?? []).flatMap(block => block.toolUse?.name ? [block.toolUse.name] : []),
        usage: provider.lastUsage ? {inputTokens: provider.lastUsage.inputTokens, outputTokens: provider.lastUsage.outputTokens} : {inputTokens: 0, outputTokens: 0},
      };
    } catch {
      outcome = {reply: '', toolCalls: [], usage: {inputTokens: 0, outputTokens: 0}};
    }
    results.push(evaluateReply(spec, modelId, outcome));
  }
} else {
  console.error(`Unknown mode "${mode}" — use stub or live.`);
  process.exit(1);
}
const markdown = renderResultsMarkdown(modelId, mode, results);
await writeFile(outPath, markdown);
console.log(markdown);
console.log(`Wrote ${outPath}: ${results.filter(r => r.passed).length}/${results.length} passed (${mode}, ${modelId}).`);
