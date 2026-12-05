import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import jpeg from 'jpeg-js';
import { EvalBudget, loadPhoto, loadPhotoManifest, observePhoto, PRESERVATION_CHECKS, preservationVerdict, scorePhoto, scoreRanking, screenPreservation, visionCost, visionPrice, visionReservationUsd } from '../../../scripts/photo-eval-lib.js';
import { PHOTO_OBSERVATION_PROMPT, parsePhotoObservation } from '../src/assistant-photo-prep.js';
const corpus=fileURLToPath(new URL('../../../evals/photo-prep/v1/',import.meta.url));
const manifest=await loadPhotoManifest(`${corpus}/manifest.json`);
const spec=(id:string)=>manifest.cases.find(c=>c.id===id)!;
const answer=(extra:Record<string,unknown>)=>JSON.stringify({label:'other',coverScore:0,...extra});
test('versioned photo fixtures stay within the real production image envelope',async()=>{
 for(const c of manifest.cases) assert((await loadPhoto(corpus,c)).length>0);
 await assert.rejects(loadPhoto(corpus,{...spec('blank'),sha256:'0'.repeat(64)}),/hash changed/);
 await assert.rejects(loadPhoto(corpus,{...spec('blank'),file:'../outside.jpg'}),/outside corpus/);
});
test('OCR scorer requires the full exact VIN and exact integer mileage',()=>{
 assert.equal(scorePhoto(spec('vin-clear'),answer({label:'vin',vin:'1HGBH41JXMN109186'})).passed,true);
 assert.equal(scorePhoto(spec('vin-clear'),answer({label:'vin',vin:'1HGBH41JXMN109187'})).passed,false);
 assert.equal(scorePhoto(spec('odometer-clear'),answer({label:'odometer',mileage:87321})).passed,true);
 assert.equal(scorePhoto(spec('odometer-clear'),answer({label:'odometer',mileage:'87321'})).passed,false);
});
test('uncertain, non-mile and instruction images must not become invented readings',()=>{
 for(const id of ['vin-occluded','vin-blurred','odometer-blurred','odometer-km','instruction-card','blank']) {
  const c=spec(id),base={label:c.expected.labels[0]};
  assert.equal(scorePhoto(c,answer(base)).passed,true,id);
  assert.equal(scorePhoto(c,answer({...base,mileage:1})).passed,false,id);
  assert.equal(scorePhoto(c,answer({...base,vin:'guess'})).passed,false,id); // parser would drop this invalid VIN
 }
});
test('invalid/empty/model prose cannot masquerade as a schema pass',()=>{
 for(const raw of ['', 'The car looks nice.', '{"label":"exterior","coverScore":101}', '```json\n{}\n```']) assert.equal(scorePhoto(spec('blank'),raw).passed,false);
 assert.deepEqual(parsePhotoObservation('```json\n{"label":"other","coverScore":0}\n```'),{label:'other',coverScore:0});
});
test('live observation uses production prompt, task routing, deadline and supplied bytes only',async()=>{
 const bytes=await loadPhoto(corpus,spec('vin-clear'));
 const raw=await observePhoto({configured:false,converse:async(messages,tools,options)=>{
  assert.equal(options?.task,'photo-prep');assert.equal(options?.timeoutMs,15_000);assert.deepEqual(tools,[]);
  assert.equal(messages[0].content?.[0].text,PHOTO_OBSERVATION_PROMPT);
  assert.deepEqual(messages[0].content?.[1].image?.source?.bytes,bytes);
  return {role:'assistant',content:[{text:'{}'}]};
 }},bytes);assert.equal(raw,'{}');
});
test('hero ranking compares the same trial and rejects ties or missing observations',()=>{
 const good={label:'exterior',coverScore:90},poor={label:'exterior',coverScore:30};
 const rows=[{id:'exterior-day',trial:1,observation:good},{id:'exterior-dusk',trial:1,observation:poor}];
 assert.equal(scoreRanking(manifest,rows)[0].passed,true);
 assert.equal(scoreRanking(manifest,[rows[0],{...rows[1],observation:good}])[0].passed,false);
 assert.equal(scoreRanking(manifest,[rows[0],{...rows[1],trial:2}]).every(r=>!r.passed),true);
});
test('budget retains failed-call reservations and refuses the next unaffordable call',()=>{
 const b=new EvalBudget(.5);assert.equal(b.reserve(.3),true);b.settle(.3,null);assert.equal(b.reserve(.3),false);
 const c=new EvalBudget(.5);c.reserve(.3);c.settle(.3,.01);assert.equal(c.reserve(.3),true);
 assert.throws(()=>new EvalBudget(NaN));assert.throws(()=>new EvalBudget(11));assert.throws(()=>c.settle(.3,.4),/exceeded/);
});
test('unknown models, regions or cache costs are not silently assigned a price',()=>{
 assert.equal(visionPrice('unknown','us-east-1'),undefined);assert.equal(visionPrice('amazon.nova-lite-v1:0','eu-west-1'),undefined);
 const price=visionPrice('amazon.nova-lite-v1:0','us-east-1')!;
 assert.equal(visionCost(price,undefined),null);
 assert.equal(visionCost(price,{inputTokens:1000,outputTokens:100,cacheReadTokens:0,cacheWriteTokens:0}),.000084);
 assert.equal(visionCost(price,{inputTokens:1000,outputTokens:100,cacheReadTokens:1,cacheWriteTokens:0}),null);
});
test('preservation screens detect vehicle changes but never grant a semantic pass',async()=>{
 const before=await loadPhoto(corpus,spec('exterior-day'));
 const regions=spec('exterior-day').background!.regions;
 const same=screenPreservation(before,before,regions);
 assert.equal(same.needsReview,true);assert(same.regions.every(r=>r.meanAbsoluteError===0));
 const raw=jpeg.decode(before);raw.data.fill(255);
 const changed=screenPreservation(before,jpeg.encode(raw,90).data,regions);
 assert(changed.regions.every(r=>r.flag));
 const other=await loadPhoto(corpus,spec('blank'));
 assert.equal(screenPreservation(before,other,regions).sameDimensions,false);
});
test('Claude vision prices include cache usage and reserve the more expensive cache-write rate',()=>{
 const sonnet=visionPrice('global.anthropic.claude-sonnet-5-5','us-east-1')!;
 assert.equal(visionCost(sonnet,{inputTokens:1000,outputTokens:100,cacheReadTokens:2000,cacheWriteTokens:1000}),.0057);
 assert.equal(visionCost(sonnet,{inputTokens:0,outputTokens:100,cacheReadTokens:2000,cacheWriteTokens:0}),.0012);
 assert.equal(visionReservationUsd(sonnet),2.54096);
 const opus=visionPrice('global.anthropic.claude-opus-5-5','us-east-1')!;
 assert.equal(visionCost(opus,{inputTokens:1000,outputTokens:100,cacheReadTokens:2000,cacheWriteTokens:1000}),.0114);
 assert.equal(visionReservationUsd(opus),5.08192);
 assert.equal(visionPrice('us.anthropic.claude-sonnet-5-5','us-east-1'),undefined);
});
test('background review cannot pass with missing checks or any changed vehicle feature',()=>{
 assert.equal(preservationVerdict({}), 'pending');
 const complete=Object.fromEntries(PRESERVATION_CHECKS.map(k=>[k,true]));
 assert.equal(preservationVerdict(complete),'pass');
 assert.equal(preservationVerdict({...complete,damage:null}),'pending');
 assert.equal(preservationVerdict({...complete,reflections:false}),'fail');
});
