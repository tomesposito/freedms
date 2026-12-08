import { parseAssistantContext, assistantContextMessage } from './assistant-skills.js';
import { AssistantBilling, ANSWER_PRICE, priceForTool, zeroUsage, type AssistantMeter } from './assistant-billing.js';
import type { AuthClaims, Principal } from '@freedms/shared';
import type { AssistantMessage, AssistantProvider, AssistantToolSpec } from './assistant-provider.js';
import { assistantUnavailable, assistantFailure, assistantFinalText } from './assistant-provider.js';
import { ApiError } from './errors.js';
import { parseBody, response, type ApiRequest, type ApiResponse } from './handler.js';
import { invalid, object, onlyKeys } from './validation.js';
import { tools } from './mcp/tools.js';
import { executeTool } from './mcp/execute.js';
export interface AssistantEntitlement { check(principal: Principal): Promise<boolean> }
export class DenyAssistantEntitlement implements AssistantEntitlement {
  async check(_principal: Principal) { return false; }
}
export const assistantToolSpecs: AssistantToolSpec[] = tools.map(({name, description, inputSchema}) => ({toolSpec: {
  name, description, inputSchema: {json: inputSchema as NonNullable<NonNullable<NonNullable<AssistantToolSpec['toolSpec']>['inputSchema']>['json']>},
}}));
// InventoryFunction in infra/template.yaml has a 60s timeout: 45s total turn
// budget = 40s model/tool work + 5s settlement reserve, leaving 15s for
// pre-turn entitlement/context work and response handling.
export const ASSISTANT_TURN_BUDGET_MS = 45_000;
export const ASSISTANT_SETTLEMENT_RESERVE_MS = 5_000;
export const expired = Symbol('assistant deadline');
export async function withinAssistantBudget<T>(operation: () => Promise<T>, milliseconds: number, onExpiry?: () => void): Promise<T | typeof expired> {
  if (milliseconds <= 0) { onExpiry?.(); return expired; }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([Promise.resolve().then(operation), new Promise<typeof expired>(resolve => {
      timer = setTimeout(() => { onExpiry?.(); resolve(expired); }, milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}
export interface AssistantTurnOptions { now?: () => number }
export const timeLimit = 'The assistant ran out of time for this message. Work already done stands. Please send another message to continue.';
const stepLimit = 'The assistant hit the step limit for this message. Please send another message to continue.';
export async function runAssistant(messages: AssistantMessage[], provider: AssistantProvider, claims: AuthClaims,
  execute: (request: ApiRequest) => Promise<ApiResponse>, meter?: AssistantMeter, options: AssistantTurnOptions = {}) {
  const now = options.now ?? (() => performance.now());
  const deadline = now() + ASSISTANT_TURN_BUDGET_MS;
  const remainingWork = () => deadline - now() - ASSISTANT_SETTLEMENT_RESERVE_MS;
  const controller = new AbortController();
  const workTimer = setTimeout(() => controller.abort(), Math.max(0, remainingWork()));
  const totalRemaining = () => deadline - now();
  let settledCredits = 0;
  let usage = zeroUsage;
  const recordUsage = async () => {
    const pending = usage; usage = zeroUsage;
    if (!meter?.recordUsage || !Object.values(pending).some(tokens => tokens !== 0)) return;
    // Cost telemetry is best effort, using only the remaining settlement budget.
    try { await withinAssistantBudget(() => meter.recordUsage!(pending), totalRemaining()); } catch { /* Preserve delivery. */ }
  };
  const charge = async (action: string, price: Parameters<AssistantMeter['charge']>[1], usage: typeof zeroUsage) => {
    if (!meter) return;
    const result = await withinAssistantBudget(() => meter.charge(action, price, usage), totalRemaining());
    if (result === expired) return action === 'answer'
      ? 'The assistant could not settle the answer charge. The answer has been withheld.'
      : `The action ${action} DID execute successfully, but its credit settlement could not be confirmed. No further actions ran. Review the completed action before retrying.`;
    if (!result) settledCredits += price.credits;
    return result;
  };
  const beforeWrite = async (price: {credits: number}) => {
    if (!meter) return;
    const result = await withinAssistantBudget(() => meter.beforeWrite(price), totalRemaining());
    return result === expired ? 'The assistant could not verify access. No further actions ran.' : result;
  };
  const history = structuredClone(messages), transcript: {tool: string; ok: boolean}[] = [];
  const finish = async (reply: string) => {
    await recordUsage();
    // Call once even when no budget remains; never wait beyond the total deadline.
    const pending = meter?.finish();
    if (pending) void pending.catch(() => {});
    const credits = pending ? await withinAssistantBudget(() => pending, totalRemaining()) : 0;
    return {reply, transcript, creditsUsed: credits === expired ? settledCredits : credits};
  };
  try {
    let settledActions = 0;
    for (let round = 0; round <= 10; round++) {
      const timeoutMs = Math.floor(remainingWork());
      if (timeoutMs <= 0) return finish(timeLimit);
      let answer: AssistantMessage;
      try {
        // Capture usage through onUsage, not only lastUsage after success:
        // a provider that rejects its own response (#257) or fails after
        // producing usage still reports the round's tokens through the
        // callback, and the finally block records them. lastUsage after a
        // throw may hold an earlier round's tokens and must not be re-read.
        answer = await provider.converse(history, assistantToolSpecs, {timeoutMs, onUsage: tokens => { usage = {...tokens}; }});
      } catch (error) {
        if (remainingWork() <= 0) return finish(timeLimit);
        throw error;
      }
      usage = provider.lastUsage ? {...provider.lastUsage} : usage;
      if (remainingWork() <= 0) return finish(timeLimit);
      const calls = answer.content?.flatMap(block => block.toolUse ? [block.toolUse] : []) ?? [];
      if (!calls.length) {
        // #257: an empty or tool-markup final answer is not an answer. Reject
        // it before any answer charge — the same retryable provider failure as
        // a transport error. Token usage was captured above and the finally
        // block still records it; charges for actions already settled stand.
        const reply = assistantFinalText(answer);
        if (reply === undefined) throw assistantFailure();
        // D-16 (2026-11-13): per-action pricing only. The final answer is charged
        // as a no-tool answer (1 credit) only when no action charge settled this
        // turn; after charged actions it is free. Never expose an answer that
        // cannot be paid for: return the stop note instead.
        if (!settledActions) {
          const stop = await beforeWrite(ANSWER_PRICE);
          if (stop) return finish(stop);
          const settlement = await charge('answer', ANSWER_PRICE, usage); usage = zeroUsage;
          if (settlement) return finish(settlement);
        }
        return finish(reply);
      }
      if (round === 10) return finish(stepLimit);
      if (calls.length > 20 || calls.some(call => !call.toolUseId || !call.name) || new Set(calls.map(call => call.toolUseId)).size !== calls.length) throw assistantFailure();
      history.push(answer);
      const results: NonNullable<AssistantMessage['content']> = [];
      for (const call of calls) {
        if (remainingWork() <= 0) return finish(timeLimit);
        const tool = tools.find(tool => tool.name === call.name);
        const price = priceForTool(call.name!);
        const stop = price && (price.actionClass === 'write' ? await beforeWrite(price) : meter?.stop(price));
        if (stop) return finish(stop);
        if (remainingWork() <= 0) return finish(timeLimit);
        const result = tool ? await withinAssistantBudget(() => executeTool(tool, call.input, claims, execute, {signal: controller.signal}), remainingWork(), () => controller.abort())
          : {isError: true, content: [{text: 'Tool unavailable.'}]};
        // A timed-out write may still land, but is never charged. The time-limit
        // reply tells the user work already done stands and to send another message.
        if (result === expired || remainingWork() < 0) { controller.abort(); return finish(timeLimit); }
        transcript.push({tool: call.name!, ok: !result.isError});
        if (!result.isError && price) {
          const settlement = await charge(call.name!, price, usage); usage = zeroUsage;
          if (settlement) return finish(settlement);
          settledActions++;
        }
        const raw = result.content.map(block => block.text).join('\n');
        const text = raw.length > 16000 ? raw.slice(0, 16000) + '\n[Tool result truncated]' : raw;
        results.push({toolResult: {toolUseId: call.toolUseId!, status: result.isError ? 'error' : 'success', content: [{text}]}});
      }
      await recordUsage();
      history.push({role: 'user', content: results});
    }
    return finish(stepLimit);
  } finally { clearTimeout(workTimer); await recordUsage(); }
}
export async function assistantChat(request: ApiRequest, principal: Principal, provider: AssistantProvider,
  entitlement: AssistantEntitlement, execute: (request: ApiRequest) => Promise<ApiResponse>) {
  // Fail closed before any provider or tool call, including when no model is configured.
  if (entitlement instanceof AssistantBilling) await entitlement.requireEntitlement(principal);
  else if (!await entitlement.check(principal)) throw new ApiError(402, 'ASSISTANT_PLAN_REQUIRED', 'An AI assistant plan is required.');
  if (!provider.configured) throw assistantUnavailable();
  const input = parseBody(request.body); onlyKeys(input, ['messages', 'context']);
  if (!Array.isArray(input.messages) || !input.messages.length || input.messages.length > 50) throw invalid('Provide 1–50 conversation turns.');
  const messages: AssistantMessage[] = input.messages.map((raw, index) => {
    const turn = object(raw); onlyKeys(turn, ['role', 'text']);
    if (turn.role !== (index % 2 === 0 ? 'user' : 'assistant') || typeof turn.text !== 'string' || !turn.text.trim() || turn.text.length > 16000) throw invalid('Provide alternating user/assistant turns with nonempty text of at most 16000 characters.');
    return {role: turn.role as 'user' | 'assistant', content: [{text: turn.text}]};
  });
  if (messages.at(-1)?.role !== 'user') throw invalid('The last turn must be from the user.');
  if (input.context !== undefined) {
    const context = parseAssistantContext(input.context);
    messages[0].content!.unshift({text: await assistantContextMessage(context, request.claims!, execute)});
  }
  return response(200, {data: await runAssistant(messages, provider, request.claims!, execute, entitlement instanceof AssistantBilling ? await entitlement.meter(principal) : undefined)});
}
