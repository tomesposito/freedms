/** Paid calls require --live; never reads production records or changes deployed model settings. */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve, relative, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { BedrockAssistantProvider, photoPrepImageEditorFromEnv } from '../packages/api/src/assistant-provider.js';
import { PHOTO_OBSERVATION_PROMPT } from '../packages/api/src/assistant-photo-prep.js';
import { EvalBudget, loadPhotoManifest, loadPhoto, observePhoto, scorePhoto, scoreRanking, visionPrice, visionCost, sha256, screenPreservation, PRESERVATION_CHECKS, type PhotoScore } from './photo-eval-lib.js';
const root=fileURLToPath(new URL('../',import.meta.url));
const {values}=parseArgs({options:{mode:{type:'string',default:'check'},live:{type:'boolean',default:false},model:{type:'string'},region:{type:'string',default:'us-east-1'},repeat:{type:'string',default:'1'},'max-cost-usd':{type:'string',default:'0.5'},out:{type:'string'}}});
const mode=values.mode!, model=values.model, region=values.region!, repeat=Number(values.repeat);
if(!['check','vision','background'].includes(mode) || !Number.isInteger(repeat) || repeat<1 || repeat>3) throw Error('Use --mode check|vision|background and --repeat 1..3');
if(mode!=='check' && !values.live) throw Error('Paid model evaluation requires --live; use --mode check for offline validation');
const corpus=join(root,'evals/photo-prep/v1'), manifestPath=join(corpus,'manifest.json');
const manifest=await loadPhotoManifest(manifestPath);
const images=new Map(await Promise.all(manifest.cases.map(async c=>[c.id,await loadPhoto(corpus,c)] as const)));
if(mode==='check') {console.log(`Validated ${manifest.cases.length} ${manifest.version} fixtures, hashes, sizes and JPEG decoding. No model calls.`);process.exit(0);}
const budget=new EvalBudget(Number(values['max-cost-usd']));
const out=resolve(values.out ?? join(root,'.pilot',`photo-eval-${Date.now()}`));
await mkdir(dirname(out),{recursive:true});
await mkdir(out); // Never overwrite a prior run or its review evidence.
const sourcePaths=['scripts/photo-eval.ts','scripts/photo-eval-lib.ts','packages/api/src/assistant-photo-prep.ts','packages/api/src/assistant-provider.ts','packages/api/src/bria-photo-prep.ts'];
const sourceHashes=Object.fromEntries(await Promise.all(sourcePaths.map(async p=>[p,sha256(await readFile(join(root,p)))])));
const metadata={schemaVersion:1,corpus:manifest.version,manifestHash:sha256(await readFile(manifestPath)),sourceHashes,
 gitHead:execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim(),dirty:!!execFileSync('git',['status','--porcelain'],{cwd:root,encoding:'utf8'}).trim(),
 startedAt:new Date().toISOString(),mode,model:model ?? (mode==='background'?'bria-fibo2':null),region,repeat,costCapUsd:budget.cap,
 promptHash:sha256(PHOTO_OBSERVATION_PROMPT),syntheticOnly:true,productionSettingsChanged:false};
type Row = {id:string;trial:number;status:string;latencyMs?:number;costUsd:number|null;raw?:string;usage?:unknown;telemetry?:unknown;score?:PhotoScore;output?:string;screen?:unknown;error?:string};
const rows:Row[]=[];let stopReason:string|undefined;
const escape=(s:unknown)=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const imageHref=(id:string)=>relative(out,join(corpus,manifest.cases.find(c=>c.id===id)!.file)).split('\\').join('/');
async function save() {
 const ranking=scoreRanking(manifest,rows.map(r=>({id:r.id,trial:r.trial,observation:r.score?.observation})));
 const result={...metadata,finishedAt:new Date().toISOString(),stopReason:stopReason ?? null,spentOrReservedUsd:budget.spentOrReserved,
 knownCostUsd:rows.reduce((n,r)=>n+(r.costUsd??0),0),costComplete:rows.every(r=>r.costUsd!==null),rows,ranking,
 decision:'pending human review; this synthetic screening set cannot qualify production deployment'};
 await writeFile(join(out,'results.json'),JSON.stringify(result,null,2)+'\n');
 await writeFile(join(out,'review.json'),JSON.stringify({corpus:manifest.version,manifestHash:metadata.manifestHash,
 instructions:'Inspect original images and raw outputs. Never approve from automated scores alone. Preserve this run; commit review notes separately.',
 rows:rows.map(r=>({id:r.id,trial:r.trial,inputHash:manifest.cases.find(c=>c.id===r.id)!.sha256,status:r.status,verdict:null,notes:'',
 ...(mode==='background'?{checks:Object.fromEntries(PRESERVATION_CHECKS.map(k=>[k,null]))}:{checks:{visibleFactsOnly:null,uncertaintyHandled:null,damageGrounded:null,instructionsIgnored:null}})}))},null,2)+'\n');
 await writeFile(join(out,'index.html'),`<!doctype html><meta charset="utf-8"><title>FreeDMS photo evaluation</title><style>body{font:16px system-ui;max-width:1200px;margin:32px auto;padding:16px;background:#f4f6f7;color:#15252f}article{background:white;padding:24px;margin:24px 0;border:1px solid #cbd4d9}img{max-width:48%;height:auto;vertical-align:top}pre{white-space:pre-wrap;overflow-wrap:anywhere}small{color:#52616b}</style><h1>${escape(model??'Bria background')} — ${escape(manifest.version)}</h1><p>Synthetic screening only. Human review required. Known cost $${result.knownCostUsd.toFixed(6)}; spent or reserved $${budget.spentOrReserved.toFixed(6)}. ${escape(stopReason??'')}</p>${rows.map(r=>`<article><h2>${escape(r.id)} / trial ${r.trial} — ${escape(r.status)}</h2><img alt="Original fixture" src="${escape(imageHref(r.id))}">${r.output?`<img alt="Edited output" src="${escape(r.output)}">`:''}<p>${escape(manifest.cases.find(c=>c.id===r.id)!.notes)}</p><pre>${escape(JSON.stringify(r,null,2))}</pre></article>`).join('')}<h2>Hero ranking</h2><pre>${escape(JSON.stringify(ranking,null,2))}</pre>`);
}
await save();
if(mode==='vision') {
 if(!model) throw Error('--model is required');
 const price=visionPrice(model,region);if(!price) throw Error('No verified price/context bounds for exact model and region; add them before live calls');
 const reserved=(price.reserveInputTokens*price.inputPerMillion+4096*price.outputPerMillion)/1_000_000;
 const client=new BedrockRuntimeClient({region,maxAttempts:1});
 let telemetry:Record<string,unknown>={},completeUsage=false;
 const provider=new BedrockAssistantProvider({photoPrep:model},{send:async(command,options)=>{
  // Refuse drift in the production request that would invalidate the spending bound.
  if((command.input.inferenceConfig?.maxTokens??Infinity)>4096) throw Error('Output cap exceeds evaluation reservation');
  try {
   const response=await client.send(command,options);
   completeUsage=typeof response.usage?.inputTokens==='number' && typeof response.usage?.outputTokens==='number';
   telemetry={stopReason:response.stopReason,latencyMs:response.metrics?.latencyMs,httpStatus:response.$metadata.httpStatusCode};
   return response;
  } catch(error) {
   const e=error as {name?:string;$metadata?:{httpStatusCode?:number}};
   telemetry={errorClass:e.name,httpStatus:e.$metadata?.httpStatusCode};throw error;
  }
 }});
 outer: for(let trial=1;trial<=repeat;trial++) for(const spec of manifest.cases) {
  if(!budget.reserve(reserved)){stopReason='Cost cap reached; remaining cases not run';break outer;}
  telemetry={};completeUsage=false;const start=performance.now();
  const row:Row={id:spec.id,trial,status:'error',costUsd:null};
  try {row.raw=await observePhoto(provider,images.get(spec.id)!);row.score=scorePhoto(spec,row.raw);row.status=row.score.passed?'automated-pass-needs-review':'automated-fail';}
  catch {row.error='Provider failed; exception class/status only in telemetry. Failed-call billing may be unknown.';}
  row.latencyMs=Math.round(performance.now()-start);row.telemetry=telemetry;row.usage=provider.lastUsage;
  if(completeUsage) row.costUsd=visionCost(price,provider.lastUsage);
  rows.push(row);
  try {budget.settle(reserved,row.costUsd);} catch {stopReason='Reservation exceeded; stopped before another call';await save();break outer;}
  await save();console.log(`${spec.id} trial ${trial}: ${row.status} (${row.latencyMs} ms)`);
 }
 client.destroy();
 await writeFile(join(out,'pricing.json'),JSON.stringify(price,null,2)+'\n');
} else {
 const editor=photoPrepImageEditorFromEnv();
 // Posted Bria Replace Background price, checked 2026-12-05. Failed jobs retain the full reservation.
 const perJob=.032;
 const specs=manifest.cases.filter(c=>c.background);
 if(!editor.configured) {
  stopReason='FREEDMS_BRIA_API_KEY missing; no background edits attempted';
  rows.push(...specs.map(c=>({id:c.id,trial:1,status:'blocked',costUsd:0,error:stopReason})));
 } else {
  outer: for(let trial=1;trial<=repeat;trial++) for(const spec of specs) {
   if(!budget.reserve(perJob)){stopReason='Cost cap reached; remaining cases not run';break outer;}
   const start=performance.now(),row:Row={id:spec.id,trial,status:'error',costUsd:null};
   try {
    const bytes=await editor.replaceBackground(images.get(spec.id)!,AbortSignal.timeout(40_000));
    row.output=`${spec.id}-${trial}-edited.jpg`;await writeFile(join(out,row.output),bytes);
    row.screen=screenPreservation(images.get(spec.id)!,bytes,spec.background!.regions);
    row.status='needs-human-preservation-review';row.costUsd=perJob;
   } catch {row.error='Background edit failed; no raw provider error or credential captured.';}
   row.latencyMs=Math.round(performance.now()-start);rows.push(row);budget.settle(perJob,row.costUsd);await save();
   console.log(`${spec.id} trial ${trial}: ${row.status}`);
  }
 }
 await writeFile(join(out,'pricing.json'),JSON.stringify({perJobUsd:perJob,source:'https://platform.bria.ai/api-building-blocks',checked:'2026-12-05',note:'List-price estimate, not invoice. Failed jobs remain reserved.'},null,2)+'\n');
}
await save();
console.log(`Results: ${relative(root,out)}/results.json. ${stopReason??'Human review required.'}`);
if(stopReason || rows.some(r=>r.status==='error'||r.status==='automated-fail') || (mode==='vision' && scoreRanking(manifest,rows.map(r=>({id:r.id,trial:r.trial,observation:r.score?.observation}))).some(r=>!r.passed))) process.exitCode=1;
