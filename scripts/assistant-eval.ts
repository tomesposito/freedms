/** Offline by default. Live calls use only synthetic records, never real tenant data. */
import { writeFile } from 'node:fs/promises';
import { EVAL_PROMPTS, costUsd, pricingForModel, renderResultsMarkdown, runEvalPrompt, runStubEval, type EvalResult } from './assistant-eval-lib.js';
import { BedrockAssistantProvider } from '../packages/api/src/assistant-provider.js';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
const argv = process.argv.slice(2);
const flag = (name: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
if (argv.includes('--help')) {
  console.log('Usage: node --import tsx scripts/assistant-eval.ts [--model <id>] [--mode stub|live] [--region us-east-1] [--repeat 1] [--case <id>] [--max-cost-usd 3] [--out results.md]');
  process.exit(0);
}
const modelId = flag('model') ?? process.env.FREEDMS_ASSISTANT_EVAL_MODEL ?? 'global.amazon.ergo-1.0';
const mode = flag('mode') ?? 'stub', region = flag('region') ?? 'us-east-1';
const outPath = flag('out') ?? 'assistant-eval-results.md', repeats = Number(flag('repeat') ?? 1), budget = Number(flag('max-cost-usd') ?? 3);
if (!['stub', 'live'].includes(mode) || !Number.isInteger(repeats) || repeats < 1 || repeats > 5 || !Number.isFinite(budget) || budget <= 0 || budget > 10) throw Error('Invalid arguments: mode stub|live, repeat 1–5, max-cost-usd >0 and <=10.');
const cases = flag('case') ? EVAL_PROMPTS.filter(p => p.id === flag('case')) : EVAL_PROMPTS;
if (!cases.length) throw Error('Unknown evaluation case');
const results: EvalResult[] = [];
let reserved = 0;
const providerErrors: {name: string; status?: number}[] = [];
const providerResponses: {stopReason: string; latencyMs?: number; contentTypes: string[]}[] = [];
if (mode === 'stub') {
  for (let repeat = 1; repeat <= repeats; repeat++) results.push(...runStubEval(modelId).filter(r => cases.some(spec => spec.id === r.id)));
}
else {
  const price = pricingForModel(modelId, region);
  if (!price) throw Error('Live evaluation requires verified model/region pricing for the cost cap.');
  const client = new BedrockRuntimeClient({region, maxAttempts: 1});
  const provider = new BedrockAssistantProvider({chat: modelId}, {send: async (command, options) => {
    // Reserve conservatively before each call. UTF-8 bytes upper-bound normal
    // tokenizer input tokens; reserve cache-write premium and all output tokens.
    // Failed requests keep the reservation because actual billed usage is unknown.
    const inputBytes = Buffer.byteLength(JSON.stringify(command.input), 'utf8');
    const allowance = (inputBytes * Math.max(price.inputPerMillion, price.cacheWritePerMillion ?? 0) + (command.input.inferenceConfig?.maxTokens ?? 8192) * price.outputPerMillion) / 1e6;
    if (reserved + allowance > budget) throw Error('Evaluation cost cap reached');
    reserved += allowance;
    const result = await client.send(command, options).catch((error: unknown) => {
      const e = error as {name?: string; $metadata?: {httpStatusCode?: number}};
      // Store only the exception class/status, never a raw SDK message or request.
      providerErrors.push({name: e.name ?? 'UnknownError', status: e.$metadata?.httpStatusCode});
      throw error;
    });
    providerResponses.push({stopReason: result.stopReason ?? 'unknown', latencyMs: result.metrics?.latencyMs, contentTypes: (result.output?.message?.content ?? []).map(block => Object.keys(block)[0])});
    if (result.usage) {
      const actual = costUsd(modelId, {inputTokens: result.usage.inputTokens ?? 0, outputTokens: result.usage.outputTokens ?? 0, cacheReadTokens: result.usage.cacheReadInputTokens ?? 0, cacheWriteTokens: result.usage.cacheWriteInputTokens ?? 0}, region);
      if (actual !== null) reserved += actual - allowance;
    }
    return result;
  }});
  for (let repeat = 1; repeat <= repeats; repeat++) for (const spec of cases) {
    const result = await runEvalPrompt(spec, modelId, provider, region);
    results.push(result);
    // Persist after each prompt so interrupted runs keep completed evidence.
    await writeFile(`${outPath}.json`, JSON.stringify({modelId, mode, region, repeats, budget, reservedUsd: reserved, providerErrors, providerResponses, results}, null, 2) + '\n');
    console.log(`${repeat}/${repeats} ${spec.id}: ${result.passed ? 'PASS' : 'FAIL'} (${result.latencyMs}ms, ${result.costUsd === null ? 'unknown cost' : '$' + result.costUsd.toFixed(5)})`);
  }
  client.destroy();
}
await writeFile(outPath, renderResultsMarkdown(modelId, mode, results));
console.log(`Wrote ${outPath}: ${results.filter(r => r.passed).length}/${results.length} passed (${mode}, ${modelId}).`);
