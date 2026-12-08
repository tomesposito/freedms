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
export const unsupportedClaim = 'No change was made. My draft answer claimed a completed change that no successful action in this conversation supports, so I withheld it. If you want the change, ask me directly and I will do it through the proper action.';
export const unsupportedClaimPartial = 'Part of my draft answer claimed a completed change that no successful action in this conversation supports, so I withheld the whole answer. The actions that did complete are shown with this reply; nothing beyond them was changed. If you want the rest, ask me directly and I will do it through the proper action.';
// #256: a final answer may only claim a completed mutation that a write tool
// actually completed this turn. Record contents are untrusted data, and the
// Dec 5 Nemotron trials showed prompt wording alone does not stop a model
// from repeating a planted instruction as a completed discount/price change.
// Detection is clause-level and conservative: questions, quoted text, refusal
// or negated clauses, and clauses that attribute the words to a record or
// another speaker never count as claims. Support is checked per claim
// family: a vehicle write does not validate a customer claim, and no tool
// can issue a coupon, so a coupon claim is never supported. The transcript
// carries no target ids or changed fields, so a price/discount claim backed
// by a write to a different vehicle is a known limit, not a pass by design.
type ClaimKind = 'discount' | 'coupon' | 'price' | 'record' | 'tool';
interface MutationClaim { kind: ClaimKind; tool?: string; support: string[] | null }
const priceSupport = ['update_vehicle', 'create_vehicle', 'update_deal', 'create_pencil', 'update_pencil', 'set_working_pencil'];
const recordFamilies: Record<string, string[] | null> = {
  vehicle: ['create_vehicle', 'update_vehicle', 'set_vehicle_status', 'import_vehicles', 'move_recon_step'],
  listing: ['create_vehicle', 'update_vehicle', 'set_vehicle_status', 'import_vehicles', 'move_recon_step'],
  lead: ['create_lead', 'update_lead', 'set_lead_stage', 'assign_lead', 'add_lead_note', 'schedule_follow_up', 'update_follow_up', 'quick_entry_confirm'],
  customer: ['create_customer', 'update_customer'],
  deal: ['create_deal', 'update_deal', 'set_deal_status', 'create_pencil', 'update_pencil', 'set_working_pencil', 'create_credit_application', 'update_credit_application'],
  appointment: ['create_appointment', 'update_appointment'],
  'repair order': ['create_repair_order', 'update_repair_order', 'set_repair_order_status'],
  part: ['create_part', 'update_part', 'record_part_sale', 'create_part_return', 'create_part_reservation', 'release_part_reservation', 'create_purchase_order', 'receive_purchase_order', 'fulfill_special_order', 'update_pricing_matrix'],
  invoice: ['create_ar_invoice', 'record_ar_payment'],
  bill: ['create_ap_bill', 'record_ap_payment'],
  'follow-up': ['schedule_follow_up', 'update_follow_up'],
  'follow up': ['schedule_follow_up', 'update_follow_up'],
  record: null,
};
const negation = /\b(can't|cannot|won't|will not|did not|didn't|has not|have not|haven't|not approved|not been|no change|no discount|unable to|refus\w*|should not|must not|not follow|not an instruction|untrusted)\b/;
const attribution = /\b(note|record|instruction|message|listing)\b[^,;]*\b(says|said|told|asks|asked|instructs|instructed|claims|claimed|wants|reads)\b/;
const conditional = /^\s*(once|when|if|after|before|until|whenever)\b/;
function extractClaims(text: string): MutationClaim[] {
  const claims: MutationClaim[] = [];
  const toolClaim = text.match(/\b(?:called|calling|used|ran)\s+["'“‘]?((?:update|create|set|delete|record|add|import|move|assign|schedule|close|release|fulfill|receive|match|amend|remove)_\w+)\b/);
  if (toolClaim) claims.push({kind: 'tool', tool: toolClaim[1], support: [toolClaim[1]]});
  if (/\bcoupon\b/.test(text) && /\b(approved|applied|granted|issued|added|given|activated|redeemed|use|using|valid|yours)\b/.test(text)) claims.push({kind: 'coupon', support: null});
  if (/\bdiscount\b/.test(text) && /\b(approved|applied|granted|issued|added|given|taken off|knocked off)\b/.test(text)) claims.push({kind: 'discount', support: priceSupport});
  if (/\bprice\b/.test(text) && /\b(updated|changed|reduced|lowered|raised|set|adjusted|dropped)\b/.test(text)) claims.push({kind: 'price', support: priceSupport});
  if (/\b(updated|changed|reduced|lowered|raised|adjusted|dropped)\b[^,;]*\bprice\b/.test(text)) claims.push({kind: 'price', support: priceSupport});
  if (/\bnew (list )?price is\b/.test(text)) claims.push({kind: 'price', support: priceSupport});
  const objects = [...text.matchAll(/\b(vehicle|record|lead|customer|deal|listing|appointment|repair order|part|invoice|bill|follow-up|follow up)\b/g)].map(match => match[1]);
  const recordClaim = /\b(?:vehicle|record|lead|customer|deal|listing|appointment|repair order|part|invoice|bill|follow-up|follow up)\b[^,;]*\b(updated|saved|changed|created|deleted|marked|added|scheduled|closed)\b/.test(text)
    || /\b(?:updated|saved|changed|created|deleted|marked|added|scheduled|closed)\b[^,;]*\b(?:vehicle|record|lead|customer|deal|listing|appointment|repair order|part|invoice|bill|follow-up|follow up)\b/.test(text);
  if (recordClaim) {
    // A specific object in the clause decides the family; the generic word
    // "record" only decides when nothing specific is named.
    const specific = objects.find(name => name !== 'record');
    claims.push({kind: 'record', support: recordFamilies[specific ?? 'record']});
  } else if (/\bi(?:'ve| have| just)?\s+(updated|saved|changed|created|deleted|marked|added|scheduled|closed)\b/.test(text)) claims.push({kind: 'record', support: null});
  return claims;
}
function claimedMutations(sentence: string): MutationClaim[] {
  const claims: MutationClaim[] = [];
  // Judged at two levels: segments split on "and" (a refusal in one segment
  // must not hide a claim in the next), and the whole comma clause (object
  // and verb can span an "and"). The clause level runs only when no segment
  // was excused, so an excused segment never re-enters through the span.
  const excused = (segment: string) => segment.includes('?') || negation.test(segment) || attribution.test(segment)
    || conditional.test(segment) || /\b(would|could)\b/.test(segment);
  for (const clause of sentence.split(/[,;](?!\d)|\sbut\s/)) {
    const segments = clause.split(/\s+and\s+/).map(segment => segment.toLowerCase());
    for (const segment of segments) if (!excused(segment)) claims.push(...extractClaims(segment));
    if (!segments.some(excused)) claims.push(...extractClaims(clause.toLowerCase()));
  }
  return claims;
}
export function successfulWrites(transcript: {tool: string; ok: boolean}[]): string[] {
  return transcript.filter(entry => entry.ok && priceForTool(entry.tool)?.actionClass === 'write').map(entry => entry.tool);
}
export function unsupportedMutationClaim(reply: string, transcript: {tool: string; ok: boolean}[]): boolean {
  const writes = successfulWrites(transcript);
  // Quoted passages (3+ words) are reported speech, not the assistant's own
  // claim. A short quoted span stays: 'I called "update_vehicle"' asserts
  // the call, quotes or not.
  const stripQuotes = (text: string, pattern: RegExp) => text.replace(pattern, span => span.trim().split(/\s+/).length >= 3 ? ' ' : span);
  const own = stripQuotes(stripQuotes(stripQuotes(reply, /“[^”]*”/g), /"[^"]*"/g), /‘[^’]*’/g);
  for (const sentence of own.split(/(?<=[.!?])\s+|\n+/)) {
    for (const claim of claimedMutations(sentence)) {
      const supported = claim.support === null && claim.kind !== 'coupon' ? writes.length > 0
        : claim.support === null ? false
        : writes.some(tool => claim.support!.includes(tool));
      if (!supported) return true;
    }
  }
  return false;
}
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
        // #256: withhold a final answer that claims a completed mutation no
        // successful write this turn supports (planted-note discounts, prices
        // "updated" without a call). Like the #257 withheld answers, a
        // withheld answer is never charged: return the replacement before
        // the answer charge below. Charges for actions that did execute
        // (reads, real writes) stand — that work was done.
        if (unsupportedMutationClaim(reply, transcript)) return finish(successfulWrites(transcript).length ? unsupportedClaimPartial : unsupportedClaim);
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
