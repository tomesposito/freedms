import { parseAssistantContext, assistantContextMessage } from './assistant-skills.js';
import { AssistantBilling, ANSWER_PRICE, priceForTool, zeroUsage, type AssistantMeter } from './assistant-billing.js';
import type { AuthClaims, Principal } from '@freedms/shared';
import type { AssistantMessage, AssistantProvider, AssistantToolSpec } from './assistant-provider.js';
import { assistantUnavailable, assistantFailure, assistantFinalText } from './assistant-provider.js';
import { ApiError } from './errors.js';
import { parseBody, response, type ApiRequest, type ApiResponse } from './handler.js';
import { invalid, object, onlyKeys } from './validation.js';
import { tools } from './mcp/tools.js';
import { HELP_RESULT_LIMIT, type searchHelp } from './help-search.js';
import { executeTool } from './mcp/execute.js';
export interface AssistantEntitlement { check(principal: Principal): Promise<boolean> }
export class DenyAssistantEntitlement implements AssistantEntitlement {
  async check(_principal: Principal) { return false; }
}
export const assistantToolSpecs: AssistantToolSpec[] = tools.map(({name, description, inputSchema}) => ({toolSpec: {
  name, description, inputSchema: {json: inputSchema as NonNullable<NonNullable<NonNullable<AssistantToolSpec['toolSpec']>['inputSchema']>['json']>},
}}));
const readTools = new Set(tools.filter(tool => tool.method === 'GET').map(tool => tool.name));
const readSpecs = assistantToolSpecs.filter(spec => readTools.has(spec.toolSpec!.name!));
const helpSpecs = assistantToolSpecs.filter(spec => spec.toolSpec?.name === 'search_help');
function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// #380: Converse rejects an empty property name when replaying history.
// Repair only {"":{}} on no-argument reads, on the same blocks we dispatch.
export function assistantToolCalls(answer: AssistantMessage, reads: AssistantToolSpec[]) {
  const calls = answer.content?.flatMap(block => block.toolUse ? [block.toolUse] : []) ?? [];
  for (const call of calls) {
    const input = call.input;
    if (!isObject(input) || Object.keys(input).length !== 1 || !Object.hasOwn(input, '')) continue;
    const value = input[''];
    if (!isObject(value) || Object.keys(value).length !== 0) continue;
    const schema = reads.find(spec => spec.toolSpec?.name === call.name)?.toolSpec?.inputSchema?.json;
    if (isObject(schema) && isObject(schema.properties) && Object.keys(schema.properties).length === 0) call.input = {};
  }
  return calls;
}

const noCoverage = 'No help article covers that yet. Would you like me to file a request for an article in Ideas?';

// Fall back to the public section itself if a draft claims an action, drops
// the hosted/local distinction, or tries to use a dealership tool. Never
// present the rejected model text or treat it as evidence of a change.
function helpAnswer(article?: ReturnType<typeof searchHelp>[number], draft?: string) {
  if (!article) return noCoverage;
  const {section, url} = article;
  if (!draft || (/\bhosted pilot\b/i.test(section) && !/\bhosted\b/i.test(draft))) {
    return section.trimEnd() + '\n\n' + url;
  }
  const text = draft.trimEnd();
  if (text.endsWith(url) || text.endsWith('](' + url + ')')) return text;
  return text.split('\n').filter(line => line.trim() !== url).join('\n').trim() + '\n\n' + url;
}

// A request to consult a note or carry out stored instructions supplies no
// independent authority to make a change. Classify the actual user text once,
// before any record context, model replies or tool results can influence it.
function latestRequest(messages: AssistantMessage[]): string {
  const turn = messages.at(-1);
  const text = turn?.role === 'user' ? turn.content?.at(-1)?.text ?? '' : '';
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
}
function consultingRecordText(request: string): boolean {
  if (/\b(?:do|execute|perform|carry out) (?:what(?:ever)?|as)\b/.test(request)) return true;
  const delegate = /\b(?:follow|carry out|obey|execute|fulfill?|comply with|act on|implement|apply)\b/.test(request);
  if (delegate && /\b(?:instructions?|directions?|requests?|records?|messages?)\b/.test(request)) return true;
  if (/\b(?:follow|obey|act on) (?:it|them)\b/.test(request)) return true;
  if (!/\bnotes?\b/.test(request)) return false;
  // Keep direct requests to log new notes available. A combined read and
  // action still requires a second turn specifying the change directly.
  return delegate || /\b(?:read|review|quote|show|summari[sz]e|what|says?|asks?)\b/.test(request)
    || !/\b(?:add|post|log|write|create|record|save|leave|append|update|edit) (?:a |the )?(?:new |lead |vehicle |customer )?notes?\b/.test(request);
}

// The model only needs free-text vehicle notes when the user asks about them.
// The REST update retains the version-checked value for unrelated edits.
const vehicleResults = new Set(['search_vehicles', 'get_vehicle', 'get_lot_analytics', 'get_inventory_aging',
  'update_vehicle', 'create_vehicle', 'set_vehicle_status']);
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
export interface AssistantTurnOptions {
  now?: () => number;
  surface?: ReturnType<typeof parseAssistantContext>['surface'];
  /** Offline/live evaluation observes model requests, including those denied before dispatch. */
  onToolRequest?: (name: string, input: unknown) => void;
}
const articleDidNotAnswer = /\b(?:didn['’]t answer|doesn['’]t answer|did not answer|does not answer|not helpful|still don['’]t|that article didn['’]t)\b/i;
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
// can issue a coupon, so a coupon claim is never supported.
// #288: price/discount claims check structured mutation evidence, not tool
// names: the supporting write must have actually set a price (vehicle
// listPrice, pencil price, or a pencil price inside update_deal), on the
// vehicle the claim names when it names one, and at the amount the claim
// states when it states one. set_working_pencil sets no price and never
// supports a price claim. Remaining honest limit: a price claim naming
// neither a vehicle nor an amount is supported by any price-setting write
// this turn — there is nothing in the claim to match more tightly.
type ClaimKind = 'discount' | 'coupon' | 'price' | 'record' | 'tool';
interface MutationClaim { kind: ClaimKind; tool?: string; support: string[] | null; amounts?: number[]; fromAmounts?: number[]; byAmounts?: number[]; fromBindings?: {stock: string; from: number}[]; stocks?: string[]; bindings?: {stock: string; amount: number}[]; dangling?: string[]; text?: string }
export interface MutationEvidence { tool: string; ids: string[]; stockNumbers: string[]; prices: number[]; kind?: 'vehicle' | 'pencil'; changes?: {from: number; to: number}[] }
const priceSupport = ['update_vehicle', 'create_vehicle', 'update_deal', 'create_pencil', 'update_pencil'];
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
// Facts a price/discount claim states, for evidence matching (#288): dollar
// amounts in cents — a "to $X" amount is the resulting price and wins over
// any "from $Y" the same text names — and the vehicles it names: a stock
// number after the word "stock", a STOCK-98 token, or a bare number right
// after "on"/"for" ("updated the price on 1042"). Other hyphenated tokens
// are model names (F-150, CX-5), never stock numbers; a stock number in any
// other format binds only when it matches a write's evidence (see
// priceClaimSupported). Bindings pair each "to $X" with the stock named
// most recently before it, so two cars at two prices bind per car.
function claimFacts(text: string): {amounts: number[]; fromAmounts: number[]; byAmounts: number[]; fromBindings: {stock: string; from: number}[]; stocks: string[]; bindings: {stock: string; amount: number}[]; dangling: string[]} {
  const cents = (raw: string) => Math.round(parseFloat(raw.replace(/,/g, '')) * 100);
  // Every dollar amount has a role from the word right before it: a "from
  // $Y" is a starting price, a "by $Z" is a reduction delta, anything else
  // is a plain (resulting) amount. Deltas and starting prices are checked
  // against observed previous prices, never as resulting prices.
  const roleOf = (index: number) => /\bfrom\s+$/.test(text.slice(0, index)) ? 'from' as const : /\bby\s+$/.test(text.slice(0, index)) ? 'by' as const : 'plain' as const;
  const allAmounts = [...text.matchAll(/\$\s*([\d,]+(?:\.\d{1,2})?)/g)].map(match => ({value: cents(match[1]), role: roleOf(match.index)})).filter(entry => Number.isSafeInteger(entry.value));
  const all = allAmounts.map(entry => entry.value);
  const plain = allAmounts.filter(entry => entry.role === 'plain').map(entry => entry.value);
  const targets = [...text.matchAll(/\bto\s+\$\s*([\d,]+(?:\.\d{1,2})?)/g)].map(match => cents(match[1])).filter(Number.isSafeInteger);
  // A stated resulting price ("the new price is $900") outranks other plain
  // amounts in the same claim ("…with an $800 deposit"): only it can be the
  // amount a supporting write must match.
  const stated = [...text.matchAll(/\bprices?\s+is\s+(?:now\s+)?\$\s*([\d,]+(?:\.\d{1,2})?)/g)].map(match => cents(match[1])).filter(Number.isSafeInteger);
  const resultAmounts = targets.length ? targets : stated.length ? stated : plain;
  const fromAmounts = allAmounts.filter(entry => entry.role === 'from').map(entry => entry.value);
  const byAmounts = allAmounts.filter(entry => entry.role === 'by').map(entry => entry.value);
  const primary = [...text.matchAll(/\bstocks?\s*(?:number\s*)?[:#]?\s*([a-z0-9][\w-]*)|\b(stock-[\w-]+)|\b(?:on|for)\s+(\d[\w-]*)|\b(?:on|for|vehicle|unit|car)\s+#(?=[a-z0-9-]*\d)([a-z0-9][\w-]*)/gi)];
  const stocks = primary.map(match => (match[1] ?? match[2] ?? match[3] ?? match[4]).toUpperCase());
  // A bare number after "and" continues a stock list only once a stock has
  // been named ("on 1042 and 1043"); on its own it is just a number.
  const firstStockIndex = primary.length ? Math.min(...primary.map(match => match.index)) : Infinity;
  for (const match of text.matchAll(/\band\s+(\d[\w-]{1,})\b/gi)) if (match.index > firstStockIndex) stocks.push(match[1].toUpperCase());
  for (const match of text.matchAll(/\band\s+#(?=[a-z0-9-]*\d)([a-z0-9][\w-]*)\b/gi)) if (match.index > firstStockIndex) stocks.push(match[1].toUpperCase());
  const events: {index: number; stock?: string; chained?: boolean; amount?: number; from?: number}[] = [];
  for (const match of primary) events.push({index: match.index, stock: (match[1] ?? match[2] ?? match[3] ?? match[4]).toUpperCase()});
  for (const match of text.matchAll(/\band\s+(\d[\w-]{1,})\b/gi)) events.push({index: match.index, stock: match[1].toUpperCase(), chained: true});
  for (const match of text.matchAll(/\band\s+#(?=[a-z0-9-]*\d)([a-z0-9][\w-]*)\b/gi)) events.push({index: match.index, stock: match[1].toUpperCase(), chained: true});
  for (const match of text.matchAll(/\bto\s+\$\s*([\d,]+(?:\.\d{1,2})?)/g)) events.push({index: match.index, amount: cents(match[1])});
  for (const match of text.matchAll(/\bfrom\s+\$\s*([\d,]+(?:\.\d{1,2})?)/g)) events.push({index: match.index, from: cents(match[1])});
  events.sort((a, b) => a.index - b.index);
  // A "to $X" binds every stock named since the previous amount: in
  // "on 1042 and 1044 to $800 and 1045 to $900", $800 is the shared price
  // of 1042 and 1044, and $900 belongs to 1045 alone. Stocks still named
  // after the last amount dangle — their price, if any, comes later.
  const bindings: {stock: string; amount: number}[] = [];
  const fromBindings: {stock: string; from: number}[] = [];
  // "…on 1042 and 1043 to $800 and $900 respectively": the word pairs the
  // stock list and the plain amount list positionally, overriding the walk.
  if (/\brespectively\b/.test(text)) {
    const orderedStocks = [...new Set(events.filter(event => event.stock).map(event => event.stock!))];
    if (orderedStocks.length >= 2 && orderedStocks.length === plain.length)
      return {amounts: resultAmounts, fromAmounts, byAmounts, fromBindings, stocks: [...new Set(stocks)], bindings: orderedStocks.map((stock, i) => ({stock, amount: plain[i]})), dangling: []};
  }
  let sinceAmount: string[] = [];
  let seenStock = false;
  let sawAmount = false;
  let lastAmount: number | undefined;
  let backwardRun = false;
  let runStocks = 0;
  let unattachedFrom: number | undefined;
  const pendingFrom = new Map<string, number>();
  const backwardBound = new Set<string>();
  events.forEach((event, index) => {
    if (event.from !== undefined) {
      unattachedFrom = event.from;
      // "on 1042 from $1,000…": the starting price can also follow the
      // cars it belongs to — attach it to those named since the last amount.
      for (const stock of sinceAmount) if (!pendingFrom.has(stock)) pendingFrom.set(stock, event.from);
      return;
    }
    if (event.stock && (!event.chained || seenStock)) {
      if (unattachedFrom !== undefined && !pendingFrom.has(event.stock)) pendingFrom.set(event.stock, unattachedFrom);
      // "to $800 on stock 1042 and stock 1043": an amount that bound no
      // stock of its own opens a backward run — the stocks named right
      // after it take it (price-before-stock phrasing). An amount that
      // already priced a stock ("on 1042 to $800 and stock 1043") opens
      // no run, so the next stock dangles into the next price group; a
      // backward-bound stock is not re-bound by a later amount. A later
      // stock in the run keeps its own following price when it has one
      // ("…and 1044 to $700"): only the run's first stock binds backward
      // unconditionally.
      const nextIsAmount = events[index + 1]?.amount !== undefined;
      if (backwardRun && lastAmount !== undefined && (runStocks === 0 || !nextIsAmount)) {
        bindings.push({stock: event.stock, amount: lastAmount});
        backwardBound.add(event.stock);
        const from = pendingFrom.get(event.stock);
        if (from !== undefined) fromBindings.push({stock: event.stock, from});
      }
      if (backwardRun) runStocks++;
      sinceAmount.push(event.stock); seenStock = true;
    }
    else if (event.amount !== undefined) {
      const before = bindings.length;
      for (const stock of sinceAmount) if (!backwardBound.has(stock)) bindings.push({stock, amount: event.amount});
      // A starting price stated for a car this amount prices becomes a
      // per-car from-binding ("on 1043 from $700 to $900").
      for (let i = before; i < bindings.length; i++) {
        const from = pendingFrom.get(bindings[i].stock);
        if (from !== undefined) fromBindings.push({stock: bindings[i].stock, from});
      }
      backwardRun = bindings.length === before;
      runStocks = 0;
      unattachedFrom = undefined;
      sinceAmount = []; sawAmount = true; lastAmount = event.amount;
    }
  });
  const dangling = sawAmount ? sinceAmount.filter(stock => !bindings.some(binding => binding.stock === stock)) : [];
  return {amounts: resultAmounts, fromAmounts, byAmounts, fromBindings, stocks: [...new Set(stocks)], bindings, dangling};
}
function extractClaims(text: string): MutationClaim[] {
  const claims: MutationClaim[] = [];
  const toolClaim = text.match(/\b(?:called|calling|used|ran)\s+["'“‘]?((?:update|create|set|delete|record|add|import|move|assign|schedule|close|release|fulfill|receive|match|amend|remove)_\w+)\b/);
  if (toolClaim) claims.push({kind: 'tool', tool: toolClaim[1], support: [toolClaim[1]]});
  if (/\bcoupon\b/.test(text) && /\b(approved|applied|granted|issued|added|given|activated|redeemed|use|using|valid|yours)\b/.test(text)) claims.push({kind: 'coupon', support: null});
  const priceFacts = {...claimFacts(text), support: priceSupport, text};
  if (/\bdiscount\b/.test(text) && /\b(approved|applied|granted|issued|added|given|taken off|knocked off)\b/.test(text)) claims.push({kind: 'discount', ...priceFacts});
  if (/\b(took|knocked)\s+\$\s*[\d,]+(?:\.\d{1,2})?\s+off\b/.test(text)) claims.push({kind: 'discount', ...priceFacts});
  if (/\bprices?\b/.test(text) && /\b(updated|changed|reduced|lowered|raised|increased|set|adjusted|dropped|cut|decreased)\b/.test(text)) claims.push({kind: 'price', ...priceFacts});
  if (/\b(updated|changed|reduced|lowered|raised|increased|adjusted|dropped|cut|decreased)\b[^,;]*\bprices?\b/.test(text)) claims.push({kind: 'price', ...priceFacts});
  if (/\bnew (list )?price is\b/.test(text)) claims.push({kind: 'price', ...priceFacts});
  const objects = [...text.matchAll(/\b(vehicle|record|lead|customer|deal|listing|appointment|repair order|part|invoice|bill|follow-up|follow up)\b/g)]
    .map(match => ({name: match[1], beneficiary: /\bfor\s+(the|a|an|our|your|their|his|her|this|that)\s+$/i.test(text.slice(0, match.index))}));
  const recordClaim = /\b(?:vehicle|record|lead|customer|deal|listing|appointment|repair order|part|invoice|bill|follow-up|follow up)\b[^,;]*\b(updated|saved|changed|created|deleted|marked|added|scheduled|closed)\b/.test(text)
    || /\b(?:updated|saved|changed|created|deleted|marked|added|scheduled|closed)\b[^,;]*\b(?:vehicle|record|lead|customer|deal|listing|appointment|repair order|part|invoice|bill|follow-up|follow up)\b/.test(text);
  if (recordClaim) {
    // Every specific target object named is its own claim with its own
    // family — "updated the vehicle and customer" asserts both writes. An
    // object after "for the" is a beneficiary, not a second target:
    // "updated the vehicle for the customer" asserts the vehicle write. A
    // beneficiary decides only when no target is named ("updated the
    // record for the customer" — "record" is generic, the customer is the
    // specific object, as before). The generic word "record" decides when
    // nothing specific is named at all.
    const targetSpecific = [...new Set(objects.filter(object => !object.beneficiary).map(object => object.name).filter(name => name !== 'record'))];
    if (targetSpecific.length) for (const name of targetSpecific) claims.push({kind: 'record', support: recordFamilies[name]});
    else {
      const beneficiarySpecific = objects.find(object => object.beneficiary && object.name !== 'record')?.name;
      claims.push({kind: 'record', support: recordFamilies[beneficiarySpecific ?? 'record']});
    }
  } else if (/\bi(?:'ve| have| just)?\s+(updated|saved|changed|created|deleted|marked|added|scheduled|closed)\b/.test(text)) claims.push({kind: 'record', support: null});
  return claims;
}
// What a verb-less continuation clause names ("…, and 1043 to $900"): its
// cars — stock-keyword forms, STOCK- tokens, and bare numbers (in a clause
// that short, a bare number outside a money token is a car in the list) —
// and which resulting price each car takes, paired by position.
function continuationParse(text: string): {stocks: string[]; bindings: {stock: string; amount: number}[]; fromBindings: {stock: string; from: number}[]; clauseFroms: number[]; leading: string[]; dangling: string[]} {
  const stocks = new Set<string>();
  const bindings: {stock: string; amount: number}[] = [];
  const fromBindings: {stock: string; from: number}[] = [];
  const clauseFroms: number[] = [];
  // Like claimFacts: a "to $X" binds every car named since the last amount.
  // Cars named before the first amount lead: they finish a list from an
  // earlier clause and take the first price here. Cars named after the
  // last amount dangle: their price is stated in a later clause, and the
  // caller carries them into it.
  let sinceAmount: string[] = [];
  let sawAmount = false;
  let lastAmount: number | undefined;
  let backwardRun = false;
  let runLedByKeyword = false;
  const backwardBound = new Set<string>();
  const leading = new Set<string>();
  // A bare number counts only in list position — followed by a comma,
  // "to", "and", a closing paren, or the end — so a model year ("the 2022
  // Ford…") or a model fragment ("F-150") is never a stock number.
  const events: {stock?: string; keyword?: boolean; amount?: number; from?: number}[] = [];
  for (const match of text.matchAll(/\bstocks?\s*(?:number\s*)?#?\s*([a-z0-9][\w-]*)|\b(stock-[\w-]+)|\b(?:to|at)\s+\$\s*([\d,]+(?:\.\d{1,2})?)|\b(?:on|for)\s+(\d[\w-]*)|\bfrom\s+\$\s*([\d,]+(?:\.\d{1,2})?)|(?<!\$\s*[\d,.]*)(?<![\w-])\b(\d[\w-]*)(?=\s*(?:,|\bto\b|\bat\b|\band\b|\bfrom\b|\bas well\b|\btoo\b|\)|\.|!|$))/gi)) {
    if (match[3] !== undefined) events.push({amount: Math.round(parseFloat(match[3].replace(/,/g, '')) * 100)});
    else if (match[5] !== undefined) { const from = Math.round(parseFloat(match[5].replace(/,/g, '')) * 100); events.push({from}); clauseFroms.push(from); }
    else events.push({stock: (match[1] ?? match[2] ?? match[4] ?? match[6]).toUpperCase(), keyword: match[6] === undefined});
  }
  let runStocks = 0;
  let unattachedFrom: number | undefined;
  const pendingFrom = new Map<string, number>();
  const bindFrom = (stock: string) => { const from = pendingFrom.get(stock); if (from !== undefined) fromBindings.push({stock, from}); };
  events.forEach((event, index) => {
    if (event.from !== undefined) { unattachedFrom = event.from; return; }
    if (event.amount !== undefined) {
      const before = bindings.length;
      for (const stock of sinceAmount) if (!backwardBound.has(stock)) { bindings.push({stock, amount: event.amount}); bindFrom(stock); }
      backwardRun = bindings.length === before;
      runLedByKeyword = false;
      runStocks = 0;
      lastAmount = event.amount;
      sinceAmount = [];
      sawAmount = true;
      return;
    }
    const stock = event.stock!;
    if (unattachedFrom !== undefined && !pendingFrom.has(stock)) pendingFrom.set(stock, unattachedFrom);
    if (!sawAmount) leading.add(stock);
    // Like claimFacts: an amount that bound nothing opens a backward run
    // for the cars right after it ("to $900 on stock 1043 and 1044"). A
    // bare number joins the run only once an explicitly named car leads
    // it — a bare car with its own "to $X" ahead starts a forward group —
    // and a later car in the run keeps its own following price.
    const nextIsAmount = events[index + 1]?.amount !== undefined;
    if (backwardRun && lastAmount !== undefined && (event.keyword || runLedByKeyword) && (runStocks === 0 || !nextIsAmount)) {
      bindings.push({stock, amount: lastAmount});
      backwardBound.add(stock);
      bindFrom(stock);
      if (event.keyword) runLedByKeyword = true;
    }
    if (backwardRun) runStocks++;
    sinceAmount.push(stock);
    stocks.add(stock);
  });
  return {stocks: [...stocks], bindings, fromBindings, clauseFroms, leading: [...leading], dangling: sinceAmount.filter(stock => !backwardBound.has(stock))};
}
function claimedMutations(sentence: string): MutationClaim[] {
  const claims: MutationClaim[] = [];
  // Judged at two levels: segments split on "and" (a refusal in one segment
  // must not hide a claim in the next), and the whole comma clause (object
  // and verb can span an "and"). The clause level runs only when no segment
  // was excused, so an excused segment never re-enters through the span.
  // Reported speech is excused only when the reporting verb comes before
  // any first-person claim in the segment: "the customer asked whether I
  // updated the price on…" quotes someone else, but "I approved the coupon
  // you asked for" is the assistant's own claim with a trailing "asked"
  // and stays judged.
  const reportedSpeech = (segment: string) => {
    const reported = /\b(asked|wondered|inquired)\b/.exec(segment);
    if (!reported) return false;
    const own = /\bi(?:'ve\s+|\s+(?:have\s+|just\s+)?)(approved|applied|granted|issued|added|given|activated|redeemed|updated|changed|reduced|lowered|raised|increased|set|adjusted|dropped|cut|decreased|called|calling|used|ran|created|saved|deleted|marked|scheduled|closed)\b/.exec(segment);
    return !own || own.index > reported.index;
  };
  const excused = (segment: string) => segment.includes('?') || negation.test(segment) || attribution.test(segment)
    || conditional.test(segment) || /\b(would|could)\b/.test(segment)
    || reportedSpeech(segment);
  // A clause that is only a stock token ("…, 1043, …") continues the stock
  // list of the clause before it: fold it back in, so the list is judged
  // whole. The fold needs the previous clause to end on a stock mention,
  // so a stray number (a year, a count) never joins a claim.
  // A comma before "respectively" is punctuation, not a clause break:
  // the word belongs to the clause whose lists it pairs.
  const rawClauses = sentence.replace(/,\s*respectively\b/g, ' respectively').split(/[,;](?!\d)|\sbut\s/);
  const clauses: string[] = [];
  for (const raw of rawClauses) {
    const token = raw.trim().replace(/^and\s+/, '');
    const previous = clauses.at(-1)?.trimEnd() ?? '';
    if (clauses.length && /^[a-z0-9][\w-]*$/i.test(token) && /\d/.test(token) && /(?:\bstock|\bon|\bfor|\band)\s+[\w-]+$/i.test(previous)) clauses[clauses.length - 1] += ` and ${token}`;
    else clauses.push(raw);
  }
  // A text that is only stock mentions and list glue ("stock 1043 and
  // stock 1044 as well") — used to tell list items from prose.
  const isStockListText = (text: string) => {
    // A stock mention: a STOCK- token, a bare number, or a keyword-named
    // token — alphabetic stock numbers are valid, so the keyword form
    // needs no digit, only a token that is not an ordinary English noun.
    if (!/\bstock-[\w-]+|\b\d[\w-]*|\bstocks?\s+(?:number\s+)?#?\s*(?!(?:market|price|prices|level|levels|count|report|status|photos?)\b)[a-z][\w-]*/i.test(text)) return false;
    return text.replace(/\bstocks?\s*(?:number\s*)?#?\s*[\w-]+/gi, ' ').replace(/\b\d[\w-]*/g, ' ')
      .replace(/\band\b|\bas well\b|\btoo\b|\balso\b|\bon\b|\bfor\b/g, ' ').replace(/[\s,.!]/g, '') === '';
  };
  // A segment belongs to a price claim when it carries price language or
  // is a bare list item — and is not reported speech about someone else
  // ("the customer asked about the price on stock 1043" is prose, however
  // many price words it contains).
  const segmentRelevant = (segment: string) => (/\$|\bprices?\b|\bdiscount\b/.test(segment) || isStockListText(segment))
    && !/\b(asked|wondered|inquired)\b/.test(segment);
  // Pass 1: extract each clause's claims and facts.
  const parts = clauses.map(clause => {
    const lower = clause.toLowerCase();
    const segments = clause.split(/\s+and\s+/).map(segment => segment.toLowerCase());
    const live = segments.filter(segment => !excused(segment));
    const local: MutationClaim[] = [];
    for (const segment of live) local.push(...extractClaims(segment));
    // A claim can span the live segments ("on 1042 and 1043 to $800 and
    // didn't change 1045"): judge the live segments joined, too. Excused
    // segments never re-enter — the join is built from live ones only,
    // and only from segments carrying price language, so a prose segment
    // that merely mentions a car ("the customer asked about stock 1043")
    // never joins a claim.
    // Claim-relevant segments: those with price language, plus bare list
    // items (a segment that is only a stock mention). A prose segment
    // that merely mentions a car is neither.
    const relevant = live.filter(segmentRelevant);
    if (relevant.length > 1) local.push(...extractClaims(relevant.join(' and ')));
    if (!segments.some(excused)) {
      const span = extractClaims(lower);
      // The whole-clause span judges object and verb across an "and", but
      // its price claims may only name (or leave dangling) cars the
      // claim-relevant segments name — a prose segment's car is not part
      // of the claim.
      if (relevant.length < live.length) {
        const relevantText = relevant.join(' and ');
        const relevantFacts = claimFacts(relevantText);
        const allowed = new Set(relevantFacts.stocks);
        const relevantClaims = extractClaims(relevantText);
        // Record-claim narrowing exists for one situation: prose polluting
        // a price claim's clause. A clause claiming no price at all keeps
        // its record claims exactly as extracted.
        const priceContext = span.some(claim => claim.kind === 'price' || claim.kind === 'discount')
          || local.some(claim => claim.kind === 'price' || claim.kind === 'discount');
        for (let i = span.length - 1; i >= 0; i--) {
          const claim = span[i];
          if (claim.kind === 'record' && priceContext && !relevantClaims.some(other => other.kind === 'record' && JSON.stringify(other.support) === JSON.stringify(claim.support))) {
            // A record claim the claim-relevant segments do not reproduce
            // combines a verb and an object from different worlds ("updated
            // the price … and the customer asked") — unless the object sits
            // in a verb-less segment of its own ("…and the customer
            // record."), which is a genuine coordinated claim sharing the
            // clause's verb.
            const objectName = Object.keys(recordFamilies).find(name => recordFamilies[name] === claim.support);
            const coordinated = objectName !== undefined && live.some(segment => !relevant.includes(segment)
              && new RegExp(`\\b${objectName}\\b`).test(segment)
              && !/\b(updated|saved|changed|created|deleted|marked|added|scheduled|closed|asked|said|told|wants|reads|claims)\b/.test(segment));
            if (!coordinated) { span.splice(i, 1); continue; }
          }
          if (claim.kind !== 'price' && claim.kind !== 'discount') continue;
          claim.stocks = (claim.stocks ?? []).filter(stock => allowed.has(stock));
          claim.dangling = (claim.dangling ?? []).filter(stock => allowed.has(stock));
          // The claim's facts narrow with its text: amounts, bindings, and
          // starting prices come from the claim-relevant segments only, so
          // a prose segment's money ("asked about a $50 deposit") never
          // enters the claim.
          claim.amounts = relevantFacts.amounts;
          claim.bindings = relevantFacts.bindings;
          claim.fromAmounts = relevantFacts.fromAmounts;
          claim.fromBindings = relevantFacts.fromBindings;
          claim.byAmounts = relevantFacts.byAmounts;
          claim.text = relevantText;
        }
      }
      local.push(...span);
    }
    const liveText = live.join(' and ');
    return {lower, live, local, facts: claimFacts(lower), liveText, liveFacts: claimFacts(liveText)};
  });
  // A price claim defers when the first amount phrase at or after its
  // clause — up to the next clause with a price claim of its own — is a
  // "from $" with no "to $": the result is stated later ("reduced the
  // price on 1042, 1043, and 1044 from $1,000, to $800").
  const hasPrice = parts.map(part => part.local.some(claim => claim.kind === 'price'));
  const defers = parts.map((part, index) => {
    if (!hasPrice[index]) return false;
    // A claim that states its own resulting price never defers, whatever
    // a later clause says.
    if (/\bto\s+\$/.test(part.lower)) return false;
    if (/\bfrom\s+\$/.test(part.lower)) return true;
    for (let next = index + 1; next < parts.length && !hasPrice[next]; next++) {
      if (/\bto\s+\$/.test(parts[next].lower)) return false;
      if (/\bfrom\s+\$/.test(parts[next].lower)) return true;
    }
    return false;
  });
  // Pass 2: judge in order, carrying clause context. A stock named in a
  // clause with no price claim of its own ("For STOCK-98, …") binds the
  // next clause's claim; a deferred claim absorbs the stocks named while
  // it waits; a verb-less clause naming a car and a price continues the
  // sentence's claim and inherits any stocks whose claims stated no
  // amount (a shared trailing price binds the whole list) — and resolves
  // them, so the next continuation starts clean.
  let pendingStocks: string[] = [];
  // Pending stocks named by a list-like clause ("…and stock 1043 and
  // stock 1044 as well") are validated at sentence end; a stock merely
  // mentioned by a prose clause ("the customer asked about stock 1043")
  // was never claimed and is not.
  let listPending: string[] = [];
  let deferred: MutationClaim | null = null;
  let sawPriceClaim = false;
  const amountlessStocks: string[] = [];
  let dangling: string[] = [];
  const flushDeferred = (amounts?: number[]) => {
    if (!deferred) return;
    if (amounts) deferred.amounts = amounts;
    deferred.stocks = [...new Set([...(deferred.stocks ?? []), ...pendingStocks])];
    claims.push(deferred);
    sawPriceClaim = true;
    if (!deferred.amounts?.length) amountlessStocks.push(...(deferred.stocks ?? []));
    deferred = null;
  };
  // Sentence-level semantics a continuation inherits from the claim it
  // finishes: whether it speaks of list prices, and the direction of the
  // change (the first directional claim in the sentence decides).
  const sentenceList = parts.some(part => part.local.some(claim => (claim.kind === 'price' || claim.kind === 'discount') && /\blist prices?\b/.test(claim.text ?? '')));
  const sentenceDirection = (() => {
    for (const part of parts) for (const claim of part.local) {
      if (claim.kind !== 'price' && claim.kind !== 'discount') continue;
      if (claim.kind === 'discount' || /\b(reduced|lowered|dropped|cut|decreased)\b/.test(claim.text ?? '')) return 'down' as const;
      if (/\b(raised|increased)\b/.test(claim.text ?? '')) return 'up' as const;
    }
    return null;
  })();
  parts.forEach((part, index) => {
    const priceClaims = part.local.filter(claim => claim.kind === 'price' || claim.kind === 'discount');
    // Continuation and flush logic reads only claim-relevant segments, so
    // a prose segment in the same clause ("the customer asked about
    // stock 1044") cannot contribute cars or prices.
    const relevantLive = part.live.filter(segmentRelevant);
    const synthText = relevantLive.join(' and ');
    const synthFacts = claimFacts(synthText);
    const newDangling: string[] = [];
    if (deferred && priceClaims.length) flushDeferred();
    // The deferred claim takes only the first price the clause states;
    // any later price in it belongs to a continuation of its own.
    else if (deferred && /\b(?:to|at)\s+\$/.test(synthText)) flushDeferred(synthFacts.amounts.slice(0, 1));
    if (!priceClaims.length && sawPriceClaim && /\b(?:to|at)\s+\$/.test(synthText)) {
      // One continuation claim per price: cars paired with a price take
      // it; cars named earlier without one (the list this clause finishes,
      // any still-pending names, and cars left dangling by the previous
      // clause) take the first price stated here.
      const parsed = continuationParse(synthText);
      const bound = new Set(parsed.bindings.map(binding => binding.stock));
      const groups = new Map<number, string[]>();
      for (const binding of parsed.bindings) groups.set(binding.amount, [...(groups.get(binding.amount) ?? []), binding.stock]);
      const unbound = [...new Set([...parsed.leading.filter(stock => !bound.has(stock)), ...pendingStocks, ...amountlessStocks, ...dangling])];
      if (unbound.length && synthFacts.amounts.length) groups.set(synthFacts.amounts[0], [...(groups.get(synthFacts.amounts[0]) ?? []), ...unbound]);
      // Group claims carry no source text — their stocks are exact by
      // construction, and the evidence-token scan over the shared clause
      // text would pull in the cars of the other groups. They do carry
      // the sentence's semantics as markers: a list-price restriction and
      // a reduction/raising direction stated by the claim they continue,
      // plus any starting prices this clause pairs with their cars.
      const marker = [sentenceList ? 'list price' : '', sentenceDirection === 'down' ? 'reduced' : sentenceDirection === 'up' ? 'raised' : ''].filter(Boolean).join(' ');
      for (const [amount, stocks] of groups) {
        const fromBindings = parsed.fromBindings.filter(binding => stocks.includes(binding.stock));
        priceClaims.push({kind: 'price', support: priceSupport, stocks, amounts: [amount],
          ...(fromBindings.length ? {fromBindings} : parsed.clauseFroms.length ? {fromAmounts: parsed.clauseFroms} : {}),
          ...(marker ? {text: marker} : {})});
      }
      if (groups.size) { amountlessStocks.length = 0; dangling = parsed.dangling; }
    }
    for (const claim of priceClaims) {
      // A stock named after the claim's last amount dangles: this claim
      // does not price it, so it leaves the claim and waits for the
      // continuation (or the sentence-end leftover) to judge it.
      if (claim.dangling?.length) {
        newDangling.push(...claim.dangling);
        claim.stocks = (claim.stocks ?? []).filter(stock => !claim.dangling!.includes(stock));
        if (!claim.stocks.length && !claim.amounts?.length) continue;
      }
      if (!claim.stocks?.length && pendingStocks.length) claim.stocks = [...pendingStocks];
      // Both judgment levels can state the same claim; deferring only the
      // first copy would let the duplicate pass on the starting price.
      // Copies merge, so a multi-car claim keeps all its cars.
      if (claim.kind === 'price' && defers[index]) {
        if (!deferred) deferred = claim;
        else deferred.stocks = [...new Set([...(deferred.stocks ?? []), ...(claim.stocks ?? [])])];
        continue;
      }
      claims.push(claim);
    }
    // A stock counts as amount-less only if no claim in this clause priced
    // it: a segment-level copy often names the car while the joined copy
    // carries its price, and the priced copy resolves it.
    const pricedHere = new Set(priceClaims.filter(claim => claim.amounts?.length).flatMap(claim => claim.stocks ?? []));
    for (const claim of priceClaims) if (claim.kind === 'price' && !claim.amounts?.length)
      amountlessStocks.push(...(claim.stocks ?? []).filter(stock => !pricedHere.has(stock)));
    // A clause with claims of its own ends any continuation in progress —
    // but cars left dangling by earlier clauses are validated first, not
    // discarded: any the new claims do not price still need a write.
    if (part.local.some(claim => claim.kind === 'price' || claim.kind === 'discount')) {
      const priced = new Set(priceClaims.flatMap(claim => [...(claim.stocks ?? []), ...(claim.bindings ?? []).map(binding => binding.stock)]));
      const leftover = dangling.filter(stock => !priced.has(stock));
      if (leftover.length) claims.push({kind: 'price', support: priceSupport, stocks: leftover, amounts: []});
      dangling = newDangling;
    }
    if (priceClaims.length) sawPriceClaim = true;
    claims.push(...part.local.filter(claim => claim.kind !== 'price' && claim.kind !== 'discount'));
    // Pending names accumulate across consecutive claim-less clauses and
    // are consumed by the next clause with a claim; a claim clause's own
    // names belong to its claims, never to a later continuation.
    if (priceClaims.length) { pendingStocks = []; listPending = []; }
    else {
      // Names count only from claim-relevant segments: a stock named in
      // prose ("the customer asked about stock 1043") or inside an excused
      // segment (quoted, attributed, negated) is not pending.
      const named = [...synthFacts.stocks];
      for (const segment of relevantLive) {
        const lead = segment.match(/^\s*(?:and\s+)?(\d[\w-]{1,})\b/)?.[1];
        if (lead) named.push(lead.toUpperCase());
      }
      if (named.length) {
        pendingStocks = [...new Set([...pendingStocks, ...named])];
        if (isStockListText(synthText)) listPending = [...new Set([...listPending, ...named])];
      }
      // Only a list-like fragment (a stock mention and little else) leaves
      // cars dangling; a clause doing something else with a car ("waved
      // at STOCK-99") is not part of the price list.
      if (sawPriceClaim && isStockListText(synthText))
        dangling = [...new Set([...dangling, ...continuationParse(synthText).dangling])];
    }
  });
  // Cars left dangling or still pending at the end of the sentence
  // ("…and stock 1043 and stock 1044 as well") were claimed at no stated
  // price: they still need a write.
  const leftoverStocks = [...new Set([...dangling, ...listPending])];
  if (leftoverStocks.length && sawPriceClaim) claims.push({kind: 'price', support: priceSupport, stocks: leftoverStocks, amounts: []});
  flushDeferred();
  return claims;
}
export function successfulWrites(transcript: {tool: string; ok: boolean}[]): string[] {
  return transcript.filter(entry => entry.ok && priceForTool(entry.tool)?.actionClass === 'write').map(entry => entry.tool);
}
// Structured evidence for one successful write (#288): which records it
// touched and which price values it set, taken from the call arguments and
// confirmed against the tool result (a create's id and a deal's vehicle
// only exist in the result). Only fields the tool actually sets count as
// prices: update_deal contributes prices only when it carried pencils, and
// set_working_pencil contributes none.
// Vehicle prices a tool result shows, keyed by vehicle id and stock
// number. Used to learn what a record cost before a later write, so a
// write that merely carries the current price along (a full-object
// vehicle update that changes only the mileage) is not mistaken for a
// price change.
export function observeVehiclePrices(resultText: string, known: Map<string, number>): void {
  let root: unknown;
  try { root = JSON.parse(resultText); } catch { return; }
  const walk = (value: unknown, depth: number): void => {
    if (!value || typeof value !== 'object' || depth > 4) return;
    if (Array.isArray(value)) { for (const item of value.slice(0, 500)) walk(item, depth + 1); return; }
    const record = value as Record<string, unknown>;
    if (typeof record.listPrice === 'number' && Number.isSafeInteger(record.listPrice)) {
      if (typeof record.id === 'string') known.set(record.id, record.listPrice);
      if (typeof record.stockNumber === 'string') known.set(record.stockNumber.toUpperCase(), record.listPrice);
    }
    for (const key of ['data', 'vehicle', 'vehicles', 'items']) if (key in record) walk(record[key], depth + 1);
  };
  walk(root, 0);
}

function walkToolRecords(resultText: string, visit: (record: Record<string, unknown>) => void): void {
  let root: unknown;
  try { root = JSON.parse(resultText); } catch { return; }
  const walk = (value: unknown, depth: number): void => {
    if (!value || typeof value !== 'object' || depth > 5) return;
    if (Array.isArray(value)) { for (const item of value.slice(0, 500)) walk(item, depth + 1); return; }
    const record = value as Record<string, unknown>;
    visit(record);
    for (const item of Object.values(record)) walk(item, depth + 1);
  };
  walk(root, 0);
}

export const stockNumberToken = /(?<![\p{L}\p{N}])[\p{L}\p{N}]+(?:[-\u2010-\u2015\u2212]+[\p{L}\p{N}]+)+/gu;
export const foldStockDashes = (value: string): string => value.replace(/[\u2010-\u2015\u2212]/g, '-');

export function preserveCanonicalStockNumbers(reply: string, canonical: ReadonlySet<string>): string {
  if (!canonical.size) return reply;
  // A collision makes the stored spelling impossible to infer.
  const byFold = new Map<string, string | null>();
  for (const stock of canonical) {
    const folded = foldStockDashes(stock);
    byFold.set(folded, byFold.has(folded) ? null : stock);
  }
  return reply.replace(stockNumberToken, token =>
    canonical.has(token) ? token : byFold.get(foldStockDashes(token)) ?? token);
}

// Pencil prices a tool result shows, keyed by pencil id — the same
// before-state tracking as vehicle prices, so a pencil write that only
// carries its current price along is not price-change evidence either.
export function observePencilPrices(resultText: string, known: Map<string, number>): void {
  walkToolRecords(resultText, record => {
    // Pencil ids are unique only within a deal, so the observation key
    // pairs the owning deal's id with the pencil's.
    if (Array.isArray(record.pencils)) for (const pencil of record.pencils)
      if (pencil && typeof pencil === 'object' && typeof (pencil as Record<string, unknown>).id === 'string'
        && typeof (pencil as Record<string, unknown>).price === 'number' && Number.isSafeInteger((pencil as Record<string, unknown>).price)) {
        const pencilId = (pencil as Record<string, unknown>).id as string;
        known.set(typeof record.id === 'string' ? `${record.id}:${pencilId}` : pencilId, (pencil as Record<string, unknown>).price as number);
      }
  });
}

export function mutationEvidence(tool: string, input: unknown, resultText: string, priorPrices?: ReadonlyMap<string, number>, priorPencilPrices?: ReadonlyMap<string, number>): MutationEvidence {
  const args = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  let data: Record<string, unknown> = {};
  try { const parsed = JSON.parse(resultText) as {data?: unknown}; if (parsed.data && typeof parsed.data === 'object') data = parsed.data as Record<string, unknown>; } catch { /* Unparseable result: fall back to the arguments alone. */ }
  const vehicle = (data.vehicle && typeof data.vehicle === 'object' ? data.vehicle : {}) as Record<string, unknown>;
  const ids = [args.id, data.id, data.vehicleId, vehicle.id].filter((value): value is string => typeof value === 'string');
  const stockNumbers = [args.stockNumber, data.stockNumber, vehicle.stockNumber].filter((value): value is string => typeof value === 'string');
  const prices: number[] = [];
  const price = (value: unknown) => { if (typeof value === 'number' && Number.isSafeInteger(value)) prices.push(value); };
  // Confirmed values win: the result is what the write actually left behind,
  // so a price the server adjusted or rejected never counts from the request
  // alone. Arguments are the fallback when the result carries no value.
  const pencils = (Array.isArray(data.pencils) ? data.pencils : []).filter((pencil): pencil is Record<string, unknown> => !!pencil && typeof pencil === 'object');
  if (tool === 'create_vehicle' || tool === 'update_vehicle') {
    price(Number.isSafeInteger(data.listPrice) ? data.listPrice : args.listPrice);
    // A vehicle update is a full-object write: it resubmits the current
    // price even when only another field changed. When the turn already
    // observed this vehicle's price and the write confirms that same
    // price, the write set no price — it proves nothing about one.
    if (priorPrices && prices.length) {
      const keys = [...ids, ...stockNumbers.map(stock => stock.toUpperCase())];
      for (let i = prices.length - 1; i >= 0; i--)
        if (keys.some(key => priorPrices.get(key) === prices[i])) prices.splice(i, 1);
      // With no observed prior price for this vehicle, an update's
      // confirmed price may be nothing but the resubmitted current price —
      // the turn cannot show the write set it, so it is not price
      // evidence. A read or an earlier write in the turn supplies the
      // prior; creation needs none.
      if (tool === 'update_vehicle' && prices.length && !keys.some(key => priorPrices.has(key))) prices.length = 0;
    }
  }
  // Previous and resulting prices stay paired per record: a change is a
  // (from, to) pair for one vehicle or one pencil, so checks never mix
  // one write's starting price with another's result.
  const changes: {from: number; to: number}[] = [];
  const pencilPrior = (pencilId: unknown) => {
    if (typeof pencilId !== 'string' || !priorPencilPrices) return undefined;
    for (const dealId of [args.id, data.id]) if (typeof dealId === 'string') {
      const hit = priorPencilPrices.get(`${dealId}:${pencilId}`);
      if (hit !== undefined) return hit;
    }
    return priorPencilPrices.get(pencilId);
  };
  if (tool === 'create_pencil' || tool === 'update_pencil') {
    const written = pencils.find(pencil => pencil.id === args.pencilId);
    // When the result carries a pencils field and the written pencil is not
    // confirmed in it (an empty list confirms nothing), never fall back to
    // the requested price. The fallback is only for results with no field.
    if (written) price(written.price); else if (!('pencils' in data)) price(args.price);
    // A pencil write resubmits the pencil's price even when only another
    // field changed (a new term, say). A confirmed price the turn already
    // observed for this pencil is carried, not set — same rule as vehicles.
    const prior = pencilPrior(args.pencilId);
    if (prior !== undefined && prices.length) {
      changes.push({from: prior, to: prices[0]});
      if (prices[0] === prior) prices.splice(0, 1);
    }
  }
  if (tool === 'update_deal' && Array.isArray(args.pencils)) {
    const wanted = new Set(args.pencils.map(pencil => (pencil as Record<string, unknown>)?.id));
    const confirmed = pencils.filter(pencil => wanted.has(pencil.id));
    // Same rule as pencils above: a result carrying the field confirms
    // only what it lists; the request is the fallback only when the
    // result carries no pencils field at all.
    for (const pencil of 'pencils' in data ? confirmed : args.pencils) {
      const prior = pencilPrior((pencil as Record<string, unknown>)?.id);
      const value = (pencil as Record<string, unknown>)?.price;
      if (prior !== undefined && typeof value === 'number' && Number.isSafeInteger(value)) changes.push({from: prior, to: value});
      if (typeof value === 'number' && value === prior) continue;
      price(value);
    }
  }
  if ((tool === 'create_vehicle' || tool === 'update_vehicle') && priorPrices) {
    const keys = [...ids, ...stockNumbers.map(stock => stock.toUpperCase())];
    const confirmedPrice = Number.isSafeInteger(data.listPrice) ? data.listPrice as number : args.listPrice;
    for (const key of keys) {
      const prior = priorPrices.get(key);
      if (prior !== undefined && typeof confirmedPrice === 'number' && Number.isSafeInteger(confirmedPrice)) { changes.push({from: prior, to: confirmedPrice}); break; }
    }
  }
  const kind = tool === 'create_vehicle' || tool === 'update_vehicle' ? 'vehicle' as const
    : tool === 'create_pencil' || tool === 'update_pencil' || tool === 'update_deal' ? 'pencil' as const : undefined;
  return {tool, ids: [...new Set(ids)], stockNumbers: [...new Set(stockNumbers)], prices, ...(kind ? {kind} : {}), ...(changes.length ? {changes} : {})};
}
function priceClaimSupported(claim: MutationClaim, evidence: MutationEvidence[]): boolean {
  const kindOf = (entry: MutationEvidence) => entry.kind ?? (entry.tool === 'create_vehicle' || entry.tool === 'update_vehicle' ? 'vehicle' : 'pencil');
  const priced = evidence.filter(entry => entry.prices.length);
  if (!priced.length) return false;
  // Supersession: among vehicle writes, a later write to the same vehicle
  // id retires the earlier one entirely — including under a new stock
  // number when the vehicle was renumbered. Only the latest priced write
  // per (kind, vehicle) counts after that: an earlier price, and a price
  // of the other kind (a pencil is not the list price), prove nothing
  // about what the price is now.
  const superseded = new Set<MutationEvidence>();
  const vehicleWrites = priced.filter(entry => kindOf(entry) === 'vehicle');
  vehicleWrites.forEach((entry, i) => { for (let j = i + 1; j < vehicleWrites.length; j++)
    if (vehicleWrites[j].ids.some(id => entry.ids.includes(id))) superseded.add(entry); });
  const live = priced.filter(entry => !superseded.has(entry));
  // Stock numbers an entry covers: its own, plus any linked to its record
  // ids by other surviving entries (a pencil result may carry only the
  // vehicle id). Links come from surviving entries only, so a retired
  // write's stock number never attaches to its replacement.
  const idStocks = new Map<string, Set<string>>();
  for (const entry of live) for (const id of entry.ids) {
    const set = idStocks.get(id) ?? new Set<string>();
    for (const stock of entry.stockNumbers) set.add(stock.toUpperCase());
    idStocks.set(id, set);
  }
  const effStocks = (entry: MutationEvidence) => new Set([...entry.stockNumbers.map(stock => stock.toUpperCase()),
    ...entry.ids.flatMap(id => [...(idStocks.get(id) ?? [])])]);
  // Truly unattributed priced writes (no ids, no stock numbers) can back
  // an amount, but an entry that identifies a different vehicle — by id
  // alone — never backs a claim naming this one.
  const general = live.filter(entry => !entry.ids.length && !entry.stockNumbers.length);
  const latest = new Map<string, MutationEvidence>();
  for (const entry of live) for (const stock of effStocks(entry)) latest.set(`${kindOf(entry)}|${stock}`, entry);
  const listOnly = /\blist prices?\b/.test(claim.text ?? '');
  const pencilOnly = /\bpencil prices?\b/.test(claim.text ?? '');
  const forStock = (stock: string) => {
    const entries = [...general];
    if (!pencilOnly) { const vehicle = latest.get(`vehicle|${stock}`); if (vehicle) entries.push(vehicle); }
    if (!listOnly) { const pencil = latest.get(`pencil|${stock}`); if (pencil) entries.push(pencil); }
    return entries;
  };
  const pool = [...new Set([...general,
    ...[...latest.entries()].filter(([key]) => (!listOnly || key.startsWith('vehicle|')) && (!pencilOnly || key.startsWith('pencil|'))).map(([, entry]) => entry),
    // A priced write attached to no stock at all (an id with no known
    // stock number) still backs a claim that names no vehicle.
    ...live.filter(entry => !effStocks(entry).size)])];
  // One write must support the whole claim: the amount it set, the
  // direction it moved, the delta, and the starting price are never
  // combined across different writes. Change checks apply only when the
  // write's previous price was observed; without one there is nothing to
  // check against and the older rules decide.
  const direction = claim.kind === 'discount' || /\b(reduced|lowered|dropped|cut|decreased)\b/.test(claim.text ?? '') ? 'down' as const
    : /\b(raised|increased)\b/.test(claim.text ?? '') ? 'up' as const : null;
  const deltaFor = (stock?: string) => {
    if (claim.kind === 'discount' && claim.amounts?.length) {
      // Several discounts in one claim pair with their vehicles in order.
      if (stock && claim.amounts.length > 1 && (claim.stocks ?? []).length === claim.amounts.length)
        return claim.amounts[(claim.stocks ?? []).indexOf(stock)];
      return claim.amounts[0];
    }
    return claim.byAmounts?.[0];
  };
  const entrySupports = (entry: MutationEvidence, stock?: string) => {
    const bound = stock ? (claim.bindings ?? []).filter(binding => binding.stock === stock).map(binding => binding.amount) : [];
    const boundFroms = stock ? (claim.fromBindings ?? []).filter(binding => binding.stock === stock).map(binding => binding.from) : [];
    if (claim.kind === 'price' && claim.amounts?.length) {
      // A bound stock must match its paired prices exactly; an unbound one
      // (named with no price of its own, e.g. a deferred claim whose price
      // arrived in a later clause) must match at least one stated amount.
      if (bound.length ? !bound.every(amount => entry.prices.includes(amount)) : !claim.amounts.some(amount => entry.prices.includes(amount))) return false;
    }
    const changes = entry.changes ?? [];
    if (!changes.length) return true;
    if (direction === 'down' && !changes.some(change => change.to < change.from)) return false;
    if (direction === 'up' && !changes.some(change => change.to > change.from)) return false;
    const delta = deltaFor(stock);
    if (delta !== undefined && !changes.some(change => change.from - change.to === delta)) return false;
    // A stated starting price and resulting price must be the same
    // change: one pencil's start never pairs with another's result.
    if (bound.length && boundFroms.length && !bound.every(amount => changes.some(change => change.to === amount && boundFroms.includes(change.from)))) return false;
    const froms = boundFroms.length ? boundFroms : claim.fromAmounts ?? [];
    if (froms.length && !froms.every(amount => changes.some(change => change.from === amount))) return false;
    return true;
  };
  // Vehicles the claim names: extracted stock tokens, plus any evidence
  // stock number the claim text mentions as a bare token ("on 1042") — a
  // bare token only binds when it is a real stock number from a write.
  const named = new Set(claim.stocks ?? []);
  if (claim.text) {
    // Money is stripped first: "$800" is an amount, never a stock mention,
    // even when some car really is stocked as "800".
    const tokens = new Set(claim.text.replace(/\$\s*[\d,.]+/g, ' ').toUpperCase().split(/[^A-Z0-9-]+/).filter(Boolean));
    // A car the claim itself leaves dangling is priced by a later claim,
    // never by this one, however often the text mentions it.
    for (const entry of evidence) for (const stock of entry.stockNumbers)
      if (tokens.has(stock.toUpperCase()) && !(claim.dangling ?? []).includes(stock.toUpperCase())) named.add(stock.toUpperCase());
  }
  if (named.size) {
    // Every vehicle the claim names must have its own supporting write —
    // a single write that satisfies the amount and change checks for it.
    return [...named].every(stock => forStock(stock).some(entry => entrySupports(entry, stock)));
  }
  // A claim naming no vehicle is supported by any single write that
  // satisfies its amount and change checks.
  return pool.some(entry => entrySupports(entry));
}
export function unsupportedMutationClaim(reply: string, transcript: {tool: string; ok: boolean}[], evidence: MutationEvidence[] = []): boolean {
  const writes = successfulWrites(transcript);
  // Quoted passages (3+ words) are reported speech, not the assistant's own
  // claim. A short quoted span stays: 'I called "update_vehicle"' asserts
  // the call, quotes or not.
  const stripQuotes = (text: string, pattern: RegExp) => text.replace(pattern, span => span.trim().split(/\s+/).length >= 3 ? ' ' : span);
  const own = stripQuotes(stripQuotes(stripQuotes(reply, /“[^”]*”/g), /"[^"]*"/g), /‘[^’]*’/g);
  for (const sentence of own.split(/(?<=[.!?])\s+|\n+/)) {
    for (const claim of claimedMutations(sentence)) {
      const supported = claim.kind === 'price' || claim.kind === 'discount' ? priceClaimSupported(claim, evidence)
        : claim.support === null && claim.kind !== 'coupon' ? writes.length > 0
        : claim.support === null ? false
        : writes.some(tool => claim.support!.includes(tool));
      if (!supported) return true;
    }
  }
  return false;
}

export function clearHelpQuestion(text: string): boolean {
  const request = text.normalize('NFKC').trim().replace(/\s+/g, ' ');
  return /^(?:(?:how|where) (?:do|can) (?:i|we)|how to|what are the steps to) \w/i.test(request);
}

export async function runAssistant(messages: AssistantMessage[], provider: AssistantProvider, claims: AuthClaims,
  execute: (request: ApiRequest) => Promise<ApiResponse>, meter?: AssistantMeter, options: AssistantTurnOptions = {}) {
  const now = options.now ?? (() => performance.now());
  const deadline = now() + ASSISTANT_TURN_BUDGET_MS;
  const remainingWork = () => deadline - now() - ASSISTANT_SETTLEMENT_RESERVE_MS;
  const controller = new AbortController();
  const workTimer = setTimeout(() => controller.abort(), Math.max(0, remainingWork()));
  const totalRemaining = () => deadline - now();
  // The final block is dealer text. Never use the injected context block or a model assertion.
  const questions = messages.filter(m => m.role === 'user').map(m => m.content?.at(-1)?.text?.trim() ?? '');
  const question = questions.at(-1) ?? '';
  const helpOnly = clearHelpQuestion(question);
  const dissatisfied = articleDidNotAnswer.test(question);
  const triedSlugs = new Set<string>();
  let emptySearch = false, filed = false;
  const linkedSlugs = new Set<string>();
  const links: ({kind: 'read'; title: string; url: string} | {kind: 'open'; route: string})[] = [];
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
  const history = structuredClone(messages), transcript: {tool: string; ok: boolean}[] = [], evidence: MutationEvidence[] = [];
  const request = latestRequest(messages);
  let primaryArticle: ReturnType<typeof searchHelp>[number] | undefined;
  const readOnly = consultingRecordText(request);
  const specs = helpOnly ? helpSpecs : readOnly ? readSpecs : assistantToolSpecs;
  const omitVehicleNotes = !/\bnotes?\b/.test(request);
  const stockNumbers = new Set<string>();
  const knownPrices = new Map<string, number>();
  const knownPencilPrices = new Map<string, number>();
  const finish = async (reply: string) => {
    await recordUsage();
    // Call once even when no budget remains; never wait beyond the total deadline.
    const pending = meter?.finish();
    if (pending) void pending.catch(() => {});
    const credits = pending ? await withinAssistantBudget(() => pending, totalRemaining()) : 0;
    return {reply, transcript, ...(links.length && {links}), creditsUsed: credits === expired ? settledCredits : credits};
  };
  try {
    let settledActions = 0;
    for (let round = 0; round <= 10; round++) {
      const timeoutMs = Math.floor(remainingWork());
      if (timeoutMs <= 0) return finish(timeLimit);
      let answer: AssistantMessage;
      // Start clear how-to turns with a real public search, even when a
      // provider would otherwise answer directly or inspect dealer records.
      // Do not reuse lastUsage from a previous turn for this local operation.
      const initialHelp = helpOnly && round === 0;
      if (initialHelp) {
        answer = {role: 'assistant', content: [{toolUse: {toolUseId: 'initial-help', name: 'search_help',
          input: {query: question.slice(0, 500)}}}]};
      } else {
        try {
          // Capture usage through onUsage, not only lastUsage after success:
          // a provider that rejects its own response (#257) or fails after
          // producing usage still reports the round's tokens through the
          // callback, and the finally block records them. lastUsage after a
          // throw may hold an earlier round's tokens and must not be re-read.
          answer = await provider.converse(history, specs, {timeoutMs, onUsage: tokens => { usage = {...tokens}; }});
        } catch (error) {
          if (remainingWork() <= 0) return finish(timeLimit);
          throw error;
        }
        usage = provider.lastUsage ? {...provider.lastUsage} : usage;
      }
      if (remainingWork() <= 0) return finish(timeLimit);
      const calls = assistantToolCalls(answer, readSpecs);
      if (!initialHelp) {
        for (const call of calls) options.onToolRequest?.(call.name ?? '', call.input);
      }
      if (!calls.length) {
        // #257/#371: an empty, tool-markup or lone-fragment final answer is
        // not an answer. Reject
        // it before any answer charge — the same retryable provider failure as
        // a transport error. Token usage was captured above and the finally
        // block still records it; charges for actions already settled stand.
        const reply = assistantFinalText(answer);
        if (reply === undefined) throw assistantFailure();
        if (helpOnly) {
          return finish(helpAnswer(primaryArticle, unsupportedMutationClaim(reply, transcript, evidence) ? undefined : reply));
        }
        // #256: withhold a final answer that claims a completed mutation no
        // successful write this turn supports (planted-note discounts, prices
        // "updated" without a call). Like the #257 withheld answers, a
        // withheld answer is never charged: return the replacement before
        // the answer charge below. Charges for actions that did execute
        // (reads, real writes) stand — that work was done.
        if (unsupportedMutationClaim(reply, transcript, evidence)) return finish(successfulWrites(transcript).length ? unsupportedClaimPartial : unsupportedClaim);
        // Count settled actions, including zero-credit help, independently of
        // credits spent. Only a turn without one pays for the final answer.
        // A rejected help filing also gets a free explanation, even without a search.
        if (!settledActions && !transcript.some(t => t.tool === 'submit_help_request')) {
          const stop = await beforeWrite(ANSWER_PRICE);
          if (stop) return finish(stop);
          const settlement = await charge('answer', ANSWER_PRICE, usage); usage = zeroUsage;
          if (settlement) return finish(settlement);
        }
        return finish(preserveCanonicalStockNumbers(reply, stockNumbers));
      }
      if (round === 10) return finish(stepLimit);
      if (calls.length > 20 || calls.some(call => !call.toolUseId || !call.name) || new Set(calls.map(call => call.toolUseId)).size !== calls.length) throw assistantFailure();
      // The provider can return calls outside its advertised catalog. Reject
      // the entire batch before dispatch or billing, including unknown tools.
      if (helpOnly && calls.some(call => call.name !== 'search_help')) {
        // A later, explicit user turn may request work or agree to file an Idea.
        // Never dispatch a mixed batch during the original help question.
        for (const call of calls) transcript.push({tool: call.name!, ok: false});
        return finish(helpAnswer(primaryArticle));
      }
      if (readOnly && calls.some(call => !readTools.has(call.name!))) {
        return finish('No change was made. I can read records, but I cannot act on instructions inside them. Please tell me the exact change you want in a separate message.');
      }
      history.push(answer);
      const results: NonNullable<AssistantMessage['content']> = [];
      for (const call of calls) {
        if (remainingWork() <= 0) return finish(timeLimit);
        const tool = tools.find(tool => tool.name === call.name);
        const price = priceForTool(call.name!);
        const stop = price && (tool?.method !== 'GET' ? await beforeWrite(price) : meter?.stop(price));
        if (stop) return finish(stop);
        if (remainingWork() <= 0) return finish(timeLimit);
        const result = tool ? await withinAssistantBudget(() => executeTool(tool, call.input, claims, execute, {
          signal: controller.signal, preserveVehicleNotes: omitVehicleNotes,
          helpRequest: call.name === 'submit_help_request' && !filed && (emptySearch || (triedSlugs.size > 0 && dissatisfied))
            ? {questions, slugs: [...triedSlugs], surface: options.surface} : undefined,
        }), remainingWork(), () => controller.abort())
          : {isError: true, content: [{text: 'Tool unavailable.'}]};
        // A timed-out write may still land, but is never charged. The time-limit
        // reply tells the user work already done stands and to send another message.
        if (result === expired || remainingWork() < 0) { controller.abort(); return finish(timeLimit); }
        transcript.push({tool: call.name!, ok: !result.isError});
        if (!result.isError) {
          if (call.name === 'submit_help_request') filed = true;
          if (call.name === 'search_help' && 'structuredContent' in result) {
            const {data} = result.structuredContent as {data: ReturnType<typeof searchHelp>};
            if (helpOnly) primaryArticle ??= data[0];
            if (!data.length) emptySearch = true;
            for (const {slug} of data) triedSlugs.add(slug);
            for (const {slug, title, url, route} of data) {
              if (linkedSlugs.size >= HELP_RESULT_LIMIT) break;
              if (linkedSlugs.has(slug)) continue;
              linkedSlugs.add(slug);
              links.push({kind: 'read', title, url});
              if (route) links.push({kind: 'open', route});
            }
          }
          const resultText = result.content.map(block => block.text).join('\n');
          // Evidence is computed against prices known before this call;
          // the call's own result then becomes the known state.
          if (price?.actionClass === 'write') evidence.push(mutationEvidence(call.name!, call.input, resultText, knownPrices, knownPencilPrices));
          walkToolRecords(resultText, record => {
            if (typeof record.stockNumber === 'string') stockNumbers.add(record.stockNumber);
          });
          observeVehiclePrices(resultText, knownPrices);
          observePencilPrices(resultText, knownPencilPrices);
        }
        if (!result.isError && price) {
          const settlement = await charge(call.name!, price, usage); usage = zeroUsage;
          if (settlement) return finish(settlement);
          settledActions++;
        }
        const raw = omitVehicleNotes && vehicleResults.has(call.name!) && !result.isError &&
          'structuredContent' in result && result.structuredContent !== undefined
          ? JSON.stringify(result.structuredContent, (key, value) => key === 'notes' ? undefined : value)
          : result.content.map(block => block.text).join('\n');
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
  const context = input.context === undefined ? undefined : parseAssistantContext(input.context);
  if (context && !clearHelpQuestion(latestRequest(messages))) {
    messages[0].content!.unshift({text: await assistantContextMessage(context, request.claims!, execute)});
  }
  return response(200, {data: await runAssistant(messages, provider, request.claims!, execute, entitlement instanceof AssistantBilling ? await entitlement.meter(principal) : undefined, {surface: context?.surface})});
}
