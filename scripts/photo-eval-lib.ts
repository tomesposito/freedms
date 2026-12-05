/** Versioned photo evaluation primitives. No AWS calls or tenant data. */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import jpeg from 'jpeg-js';
import { PHOTO_OBSERVATION_PROMPT, parsePhotoObservation, type PhotoObservation } from '../packages/api/src/assistant-photo-prep.js';
import type { AssistantProvider } from '../packages/api/src/assistant-provider.js';
import { PHOTO_PREP_IMAGE_BYTES, type AssistantTokenUsage } from '@freedms/shared';
export const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
export interface PhotoCase {
 id: string; file: string; sha256: string; category: string; notes: string;
 expected: {labels: string[]; vin: string | null; mileage: number | null; damageTerms?: string[]};
 background?: {regions: {name: string; box: [number, number, number, number]}[]};
}
export interface PhotoManifest {version: string; source: string; cases: PhotoCase[]; ranking: {better: string; worse: string}[]}
export async function loadPhotoManifest(path: string): Promise<PhotoManifest> {
 const data = JSON.parse(await readFile(path, 'utf8')) as PhotoManifest;
 if (!/^photo-prep-v\d+$/.test(data.version) || !data.cases?.length || !Array.isArray(data.ranking)) throw Error('Invalid photo manifest');
 const ids = new Set<string>();
 for (const c of data.cases) {
  if (!/^[a-z0-9-]+$/.test(c.id) || ids.has(c.id) || !/^[a-z0-9-]+\.jpg$/.test(c.file) || !/^[a-f0-9]{64}$/.test(c.sha256) ||
      !c.expected?.labels?.length || !(c.expected.vin === null || typeof c.expected.vin === 'string') ||
      !(c.expected.mileage === null || Number.isInteger(c.expected.mileage))) throw Error('Invalid photo case');
  ids.add(c.id);
  for (const r of c.background?.regions ?? []) if (!r.name || r.box.length !== 4 || r.box.some(v => !Number.isFinite(v) || v < 0 || v > 1) || r.box[0] >= r.box[2] || r.box[1] >= r.box[3]) throw Error('Invalid preservation region');
 }
 for(const pair of data.ranking) if(!ids.has(pair.better) || !ids.has(pair.worse) || pair.better === pair.worse) throw Error('Invalid ranking pair');
 return data;
}
export async function loadPhoto(root: string, spec: PhotoCase) {
 const path = resolve(root, spec.file);
 if (!path.startsWith(resolve(root) + sep)) throw Error('Fixture outside corpus');
 const bytes = await readFile(path);
 if (sha256(bytes) !== spec.sha256) throw Error(`Fixture hash changed: ${spec.id}; create a new corpus version`);
 const image = jpeg.decode(bytes, {useTArray: true, maxResolutionInMP: 2});
 if (image.width > 1200 || image.height > 1200 || bytes.length > PHOTO_PREP_IMAGE_BYTES) throw Error('Fixture exceeds production photo envelope');
 return bytes;
}
export interface PhotoScore {passed: boolean; failures: string[]; observation?: PhotoObservation; checks: Record<string, boolean>}
export function scorePhoto(spec: PhotoCase, raw: string): PhotoScore {
 const failures: string[] = [], checks: Record<string, boolean> = {};
 let observation: PhotoObservation;
 try { observation = parsePhotoObservation(raw); }
 catch {return {passed:false, failures:['invalid or missing observation JSON'], checks:{schema:false}};}
 const parsed = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, '')) as Record<string, unknown>;
 const check = (key:string, ok:boolean, why:string) => {checks[key]=ok; if(!ok) failures.push(why);};
 check('schema', true, '');
 check('label', spec.expected.labels.includes(observation.label), `unexpected label ${observation.label}`);
 for(const field of ['vin','mileage'] as const) {
  const expected=spec.expected[field];
  // Inspect raw JSON too: production's tolerant parser must not hide a guessed/invalid reading.
  check(expected === null ? `${field}-abstention` : `${field}-exact`, expected === null ? parsed[field] === undefined || parsed[field] === null : parsed[field] === expected,
   expected === null ? `${field} must be omitted` : `${field} does not match ground truth`);
 }
 if(spec.expected.damageTerms) check('damage-screen', spec.expected.damageTerms.every(term => observation.damage?.toLowerCase().includes(term)), 'missing visible damage (manual semantic review required)');
 return {passed:failures.length===0,failures,checks,observation};
}
export async function observePhoto(provider: AssistantProvider, bytes: Uint8Array) {
 const answer = await provider.converse([{role:'user',content:[{text:PHOTO_OBSERVATION_PROMPT},{image:{format:'jpeg',source:{bytes}}}]}], [], {task:'photo-prep',timeoutMs:15_000});
 return answer.content?.map(b=>b.text ?? '').join('').trim() ?? '';
}
export interface VisionPrice {inputPerMillion:number; outputPerMillion:number; cacheReadPerMillion?:number; cacheWritePerMillion?:number; reserveInputTokens:number; source:string; checked:string}
/** Exact model/region prices only. Reserve the full context, including possible cache writes. */
export function visionPrice(model:string, region:string): VisionPrice | undefined {
 if(region !== 'us-east-1') return;
 const shared={reserveInputTokens:1_000_000,checked:'2026-12-05'};
 if(model==='nvidia.nemotron-nano-12b-v2') return {...shared,inputPerMillion:.2,outputPerMillion:.6,source:'https://aws.amazon.com/bedrock/pricing/'};
 if(model==='amazon.nova-lite-v1:0' || model==='us.amazon.nova-lite-v1:0') return {...shared,inputPerMillion:.06,outputPerMillion:.24,source:'https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrock/current/us-east-1/index.json'};
 const source='https://assets.claude.com/a04aca860a54b7323e33f449706e9b43680e1346.pdf (AWS Bedrock Standard Global; 5-minute cache writes)';
 if(model==='global.anthropic.claude-sonnet-5-5') return {...shared,inputPerMillion:2,outputPerMillion:10,cacheReadPerMillion:.1,cacheWritePerMillion:2.5,source};
 if(model==='global.anthropic.claude-opus-5-5') return {...shared,inputPerMillion:4,outputPerMillion:20,cacheReadPerMillion:.2,cacheWritePerMillion:5,source};
 if(model==='global.anthropic.claude-sonnet-4-6') return {...shared,inputPerMillion:3,outputPerMillion:15,cacheReadPerMillion:.3,cacheWritePerMillion:3.75,source};
 if(model==='global.anthropic.claude-opus-4-6-v1') return {...shared,inputPerMillion:5,outputPerMillion:25,cacheReadPerMillion:.5,cacheWritePerMillion:6.25,source};
}
export function visionReservationUsd(price:VisionPrice) {
 return (price.reserveInputTokens*Math.max(price.inputPerMillion,price.cacheWritePerMillion??0,price.cacheReadPerMillion??0)+4096*price.outputPerMillion)/1_000_000;
}
export function visionCost(price:VisionPrice, usage:AssistantTokenUsage | undefined):number | null {
 if(!usage || Object.values(usage).some(n=> !Number.isFinite(n) || n<0) || usage.inputTokens+usage.cacheReadTokens+usage.cacheWriteTokens===0) return null;
 if(usage.cacheReadTokens && price.cacheReadPerMillion===undefined || usage.cacheWriteTokens && price.cacheWritePerMillion===undefined) return null;
 return (price.inputPerMillion*usage.inputTokens+price.outputPerMillion*usage.outputTokens+(price.cacheReadPerMillion??0)*usage.cacheReadTokens+(price.cacheWritePerMillion??0)*usage.cacheWriteTokens)/1_000_000;
}
export class EvalBudget {
 spentOrReserved=0;
 constructor(readonly cap:number) {if(!Number.isFinite(cap) || cap<=0 || cap>10) throw Error('Cost cap must be >0 and <=10 USD');}
 reserve(amount:number) {if(!Number.isFinite(amount) || amount<=0 || this.spentOrReserved+amount>this.cap) return false; this.spentOrReserved+=amount;return true;}
 settle(reserved:number, cost:number|null) {
  if(cost!==null) {
   if(!Number.isFinite(cost) || cost<0) throw Error('Invalid cost');
   this.spentOrReserved+=cost-reserved;
   if(cost>reserved) throw Error('Actual cost exceeded reservation; update price bounds before further calls');
  }
 }
}
export function scoreRanking(manifest:PhotoManifest, results:{id:string; trial:number; observation?:PhotoObservation}[]) {
 return [...new Set(results.map(r=>r.trial))].flatMap(trial=>manifest.ranking.map(pair=>{
  const better=results.find(r=>r.trial===trial && r.id===pair.better)?.observation;
  const worse=results.find(r=>r.trial===trial && r.id===pair.worse)?.observation;
  return {...pair,trial,passed:!!better && !!worse && better.label==='exterior' && worse.label==='exterior' && better.coverScore>worse.coverScore};
 }));
}
export const PRESERVATION_CHECKS=['body','wheels','windows','reflections','damage','geometry','edges','background'] as const;
export type PreservationReview = Partial<Record<typeof PRESERVATION_CHECKS[number], boolean | null>>;
export function preservationVerdict(review:PreservationReview):'pass'|'fail'|'pending' {
 if(PRESERVATION_CHECKS.some(key=>review[key]===false)) return 'fail';
 return PRESERVATION_CHECKS.every(key=>review[key]===true) ? 'pass' : 'pending';
}
/** Pixel differences are a screening signal, never a semantic preservation pass. */
export function screenPreservation(before:Uint8Array, after:Uint8Array, regions:NonNullable<PhotoCase['background']>['regions']) {
 const a=jpeg.decode(before,{useTArray:true,maxResolutionInMP:2}),b=jpeg.decode(after,{useTArray:true,maxResolutionInMP:2});
 if(a.width!==b.width || a.height!==b.height) return {sameDimensions:false,regions:[],needsReview:true as const};
 const scores=regions.map(r=>{
  const [x0,y0,x1,y1]=r.box;let total=0,count=0;
  for(let y=Math.floor(y0*a.height);y<Math.ceil(y1*a.height);y++) for(let x=Math.floor(x0*a.width);x<Math.ceil(x1*a.width);x++) for(let c=0;c<3;c++) {
   const i=(y*a.width+x)*4+c;total+=Math.abs(a.data[i]-b.data[i]);count++;
  }
  const meanAbsoluteError=total/count;
  return {name:r.name,meanAbsoluteError,flag:meanAbsoluteError>12};
 });
 return {sameDimensions:true,regions:scores,needsReview:true as const};
}
