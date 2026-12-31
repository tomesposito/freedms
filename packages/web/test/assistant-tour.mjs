// Offline tour: real handler, billing repository records and local assistant provider.
// node --import tsx packages/web/test/assistant-tour.mjs
import {createRequire} from 'node:module';
import {spawn} from 'node:child_process';
import {mkdir, copyFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {homedir} from 'node:os';
import assert from 'node:assert/strict';
import {MemoryDocumentStore} from '../../api/src/document-store.ts';
import {MemoryRepositories} from '../../api/src/memory.ts';
import {createHandler} from '../../api/src/handler.ts';
import {seedDemo} from '../../api/src/demo-seed.ts';
import {LocalAssistantProvider} from '../../api/src/local-assistant.ts';
import {UnconfiguredAssistantProvider} from '../../api/src/assistant-provider.ts';
const require=createRequire(resolve(process.env.PLAYWRIGHT_ROOT || `${homedir()}/workspace/tools/screenshots`, 'package.json'));
const {chromium}=require('playwright-core');
const out=process.env.SCREENSHOT_DIR || `${homedir()}/workspace/tools/screenshots/freedms/assistant`;
const now=new Date('2026-11-04T12:00:00Z');
const claims={sub:'admin','custom:tenant_id':'mobile-demo',iss:'offline',aud:'offline',exp:9999999999,token_use:'id'};
let handle, repo;
const call=async(path,method='GET',body)=>{
  const r=await handle({path,method,body:body===undefined?undefined:JSON.stringify(body),claims});
  assert.ok(r.statusCode<400,`${path}: ${r.body}`); return JSON.parse(r.body).data;
};
async function setup(state, provider=new LocalAssistantProvider(), seedDate=now) {
  const repositories=new MemoryRepositories(); repo=repositories.forTenant('mobile-demo');
  await repo.provision({id:'mobile-demo',name:'Demo Motors',createdAt:now.toISOString()}, {id:'admin',name:'Demo Owner',email:'owner@example.test'}, {tenantId:'mobile-demo',userId:'admin',role:'admin',active:true}, {id:'created',tenantId:'mobile-demo',actorId:'admin',aggregateId:'mobile-demo',aggregateVersion:1,type:'tenant.created',occurredAt:now.toISOString(),deliveryStatus:'pending'});
  await seedDemo(repositories,'mobile-demo','admin',seedDate);
  handle=createHandler(repositories,{decode:async()=>{throw new Error('Offline tour');}},()=>now,new MemoryDocumentStore(),undefined,undefined,undefined,{assistantProvider:state==='unconfigured'?new UnconfiguredAssistantProvider():provider,photoPrepImageEditor:provider.photoPrepImageEditor,assistantSeedLocalPlan:state!=='paywall'});
  if(state!=='paywall') {
    const pool=await call('/assistant/pool');
    if(state==='disabled' || state==='past-due') {
      const plan=await repo.assistantPlan();
      await repo.saveAssistantPlan({...plan,...(state==='disabled'?{disabled:true}:{status:'past_due'}),version:plan.version+1},plan.version,{id:'disable',tenantId:'mobile-demo',actorId:'admin',aggregateId:plan.id,aggregateVersion:plan.version+1,type:'assistant-plan.updated',occurredAt:now.toISOString(),deliveryStatus:'pending'});
    }
    if(state==='exhausted') {
      const cycle=await repo.assistantCycle(pool.cycleStart);
      await repo.saveAssistantCycle({...cycle,allotmentCredits:0,version:cycle.version+1},cycle.version);
    }
  }
}
await setup('ready');
const tourVehicle = await call('/vehicles','POST',{stockNumber:'STOCK-100',vin:'1HGCM82633A004352',year:2003,make:'Honda',model:'Accord',trim:'',mileage:null,status:'available',listPrice:100000,cost:50000,reconCosts:[],dateStocked:'2026-11-04',location:'',notes:''});
const vite=spawn(process.execPath,['node_modules/vite/bin/vite.js','packages/web','--host','127.0.0.1','--port','5199','--strictPort'],{env:{...process.env,VITE_COGNITO_DOMAIN:'',VITE_API_URL:'/api'},stdio:'ignore'});
let browser;
try {
  for(let i=0;i<100;i++){try{await fetch('http://127.0.0.1:5199');break;}catch{await new Promise(r=>setTimeout(r,100));}}
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH || (existsSync('/usr/bin/chromium')?'/usr/bin/chromium':`${homedir()}/.cache/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell`),args:['--no-sandbox']});
  await mkdir(out,{recursive:true});
  const page=await browser.newPage({viewport:{width:1440,height:1000}});
  page.setDefaultTimeout(10000);
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(data=>localStorage.setItem('freedms-token','offline.'+btoa(JSON.stringify(data))+'.offline'), claims);
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.pathname.startsWith('/api/')){
      const r=await handle({method:route.request().method(),path:url.pathname.slice(4),query:Object.fromEntries(url.searchParams),body:route.request().postData() || undefined,...(url.pathname.startsWith('/api/share/')||url.pathname.startsWith('/api/invite/')?{}:{claims})});
      await route.fulfill({status:r.statusCode,headers:r.headers,body:r.isBase64Encoded ? Buffer.from(r.body, 'base64') : r.body});
    }else if(url.hostname==='127.0.0.1') await route.continue();
    else {errors.push(`External request: ${url}`);await route.abort();}
  });
  let visit=0;
  const goto=()=>page.goto(`http://127.0.0.1:5199/?tour=${++visit}#/`,{waitUntil:'networkidle'});
  const settle=()=>page.evaluate(async()=>{await Promise.all(document.getAnimations().map(a=>a.finished.catch(()=>{})));});
  const open=async()=>{await page.locator('#assistant-trigger').click();await settle();};
  const shot=async name=>{await page.evaluate(async()=>{await Promise.all(document.getAnimations().map(animation=>animation.finished.catch(()=>{})));});await page.screenshot({path:`${out}/${name}.png`,fullPage:false});};
  const input=page.locator('#assistant-input');
  await goto();
  // D-14: expanded/slim geometry and guarded, explicit command routing.
  const bar = page.locator('.command-bar'), prompt = page.locator('#command-prompt'), palette = page.locator('#command-palette');
  assert.equal(await bar.evaluate(el => el.getBoundingClientRect().height), 42);
  assert.equal(await bar.locator('img').count(), 0);
  assert.equal(await page.locator('.sidebar-footer #sidebar-toggle').count(), 0);
  const aligned = async () => assert.equal(await bar.evaluate(el => el.getBoundingClientRect().left), await page.locator('.sidebar').evaluate(el => el.getBoundingClientRect().right));
  await aligned();
  await page.locator('#sidebar-toggle').click(); await aligned(); await page.locator('#sidebar-toggle').click();
  for (const selector of ['#filters input', '#filters select']) {
    await page.locator(selector).focus(); await page.keyboard.press('Control+k'); assert.equal(await palette.isVisible(), false);
  }
  await page.evaluate(() => { const textarea=document.createElement('textarea'); textarea.id='guard-textarea'; document.querySelector('main').append(textarea); const editable=document.createElement('div'); editable.id='guard-editable'; editable.contentEditable='true'; editable.innerHTML='<span>Editing</span>'; document.querySelector('main').append(editable); });
  for (const selector of ['#guard-textarea', '#guard-editable']) { await page.locator(selector).focus(); await page.keyboard.press('Meta+k'); assert.equal(await palette.isVisible(), false); }
  await page.getByRole('link',{name:'Inventory',exact:true}).focus(); await page.keyboard.press('Control+k');
  assert.equal(await palette.isVisible(),true); await page.keyboard.press('Escape');
  await prompt.click(); assert.equal(await page.locator('#command-input').evaluate(el=>el===document.activeElement),true); await page.locator('#command-input').fill('STOCK-100');
  await page.locator('#command-results [data-href]').waitFor();
  await page.locator('#command-input').press('ArrowDown');
  assert.equal(await page.locator('#command-results [aria-selected=true]').getAttribute('data-ask'),'');
  await page.locator('#command-input').press('ArrowUp');
  const beforeSearch = (await call('/assistant/pool')).balanceCredits;
  await page.locator('#command-input').press('Enter'); await page.getByRole('link',{name:'Edit vehicle',exact:true}).waitFor();
  assert.equal((await call('/assistant/pool')).balanceCredits, beforeSearch);
  await page.locator('#command-prompt').focus();
  await page.locator('#command-results [data-skill="vehicle_summary"]').waitFor();
  assert.match(await page.locator('#command-results [data-skill="vehicle_summary"]').textContent(), /3 credits/);
  await shot('palette');
  await page.locator('#command-results [data-skill="vehicle_summary"]').click();
  await page.locator('.assistant-receipt').waitFor();
  await shot('skills'); await copyFile(`${out}/skills.png`, 'docs/screenshots/ai-assistant-skills.png');
  await page.locator('#assistant-close').click();
  await page.locator('#command-prompt').click(); await page.locator('#command-input').fill('Find stock STOCK-100');
  await page.locator('#command-results [data-ask]').click();
  await page.locator('.assistant-user').filter({hasText:'Find stock STOCK-100'}).waitFor();
  await page.locator('.assistant-receipt').nth(1).waitFor();
  await page.locator('#assistant-close').click();
  await page.locator('#command-prompt').click(); await page.locator('#command-input').press('Escape');
  assert.equal(await page.locator('#command-prompt').evaluate(el=>el===document.activeElement),true);
  assert.equal(await page.locator('#command-palette').isVisible(),false);
  await goto();
  const initial=(await call('/assistant/pool')).balanceCredits;
  await page.locator('#assistant-credit').filter({hasText:`${initial} credits`}).waitFor();
  assert.equal(await page.locator('#assistant-tray').isVisible(),false);
  await shot('closed');
  await page.locator('#sidebar-toggle').click();
  assert.equal(await page.locator('.sidebar.is-slim').count(),1);
  await open();
  await page.getByRole('heading',{name:'What do you need done?'}).waitFor();
  assert.equal(await input.isEnabled(),true);
  assert.equal(await input.evaluate(el=>el===document.activeElement),true);
  assert.equal(await page.locator('#assistant-tray').evaluate(el=>el.getBoundingClientRect().width),400);
  const tray=page.locator('#assistant-tray');
  assert.equal(await tray.evaluate(el=>el.tagName),'ASIDE');
  assert.equal(await tray.getAttribute('aria-modal'),null);
  assert.equal(await tray.evaluate(el=>el.getBoundingClientRect().top),42);
  assert.equal(await tray.evaluate(el=>getComputedStyle(el).boxShadow),'none');
  assert.equal(await page.locator('.app-main').evaluate(el=>getComputedStyle(el).marginRight),'400px');
  assert.equal(await page.locator('.app-main').evaluate(el=>el.getBoundingClientRect().right),1040);
  assert.equal(await bar.evaluate(el=>el.getBoundingClientRect().right),1440);
  assert.equal(await page.locator('#assistant-trigger').getAttribute('aria-expanded'),'true');
  assert.equal(await page.locator('.assistant-header').evaluate(el=>el.getBoundingClientRect().height),49);
  assert.equal(await page.getByText('Works in this workspace',{exact:false}).count(),0);
  assert.match(await page.locator('.assistant-header-credit').textContent(),/credits/);
  assert.ok(await page.evaluate(()=>[document.documentElement,document.body].every(el=>getComputedStyle(el).overflow!=='hidden')));
  // Actual wheel scrolling and record navigation work beside the dock.
  await page.locator('.app-main').hover(); await page.mouse.wheel(0,500);
  await page.waitForFunction(()=>scrollY>0);
  await page.getByRole('link',{name:/2003 Honda Accord/}).click();
  await page.getByRole('link',{name:'Edit vehicle',exact:true}).waitFor();
  assert.equal(await tray.isVisible(),true);
  await page.getByRole('link',{name:'Edit vehicle',exact:true}).focus();
  await page.keyboard.press('Escape'); // Focus outside the dock leaves it open.
  assert.equal(await page.locator('#assistant-trigger').getAttribute('aria-expanded'),'true');
  await input.focus();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#assistant-trigger').evaluate(el=>el===document.activeElement),true);
  await settle();
  assert.equal(await tray.isVisible(),false);
  assert.equal(await page.locator('.app-main').evaluate(el=>getComputedStyle(el).marginRight),'0px');
  await open(); await page.locator('#assistant-trigger').click(); await settle();
  assert.equal(await tray.isVisible(),false);
  await page.getByRole('link',{name:'Inventory',exact:true}).click();

  await page.locator('#sidebar-toggle').click();
  await open(); await shot('empty');
  await input.fill('Find stock STOCK-100'); await input.press('Enter');
  await page.locator('.assistant-receipt').waitFor();
  await page.locator('.assistant-tool').filter({hasText:'Search inventory'}).waitFor();
  assert.match(await page.locator('.assistant-reply').textContent(),/STOCK-100: 2003 Honda Accord/);
  const used=initial-(await call('/assistant/pool')).balanceCredits;
  assert.ok(used>0);
  assert.equal(await page.locator('.assistant-receipt').textContent(),`This used ${used} ${used===1?'credit':'credits'}`);
  await page.locator('#assistant-credit').filter({hasText:`${initial-used} credits`}).waitFor({state:'attached'});
  await shot('conversation');
  // A route render restores the open tray and its in-memory conversation.
  await page.evaluate(()=>{location.hash='#/leads';});
  await page.getByRole('heading',{name:'Leads',exact:true}).waitFor();
  await page.locator('.assistant-receipt').waitFor();
  assert.equal(await page.locator('#assistant-tray').isVisible(),true);
  await page.setViewportSize({width:390,height:844}); await settle();
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  assert.ok(Math.abs(await page.locator('#assistant-tray').evaluate(el=>el.getBoundingClientRect().width)-390)<1);
  assert.equal(await page.locator('#assistant-tray').evaluate(el=>el.getBoundingClientRect().top),0);
  assert.equal(await input.evaluate(el=>getComputedStyle(el).fontSize),'16px');
  assert.equal(await page.locator('body').evaluate(el=>getComputedStyle(el).overflow),'hidden');
  assert.equal(await page.locator('.app-main').evaluate(el=>getComputedStyle(el).marginRight),'0px');
  await input.focus();
  await shot('mobile');
  assert.equal(await page.locator('.sidebar-heading .command-bar').count(), 1);
  assert.equal(await page.locator('.command-bar .assistant-balance').isVisible(), false);
  await page.keyboard.press('Escape');
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  assert.ok(await page.locator('.sidebar .brand-name').evaluate(el=>el.getBoundingClientRect().width>=100 && el.getBoundingClientRect().height>20));
  await shot('mobile-closed');
  await page.locator('#command-prompt').click();
  assert.equal(await page.locator('#command-palette').evaluate(el=>el.getBoundingClientRect().width),390);
  await page.locator('#command-input').fill('Honda'); await page.locator('#command-results [data-href]').first().waitFor();
  await shot('mobile-palette'); await page.keyboard.press('Escape');
  await page.setViewportSize({width:320,height:844});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.setViewportSize({width:390,height:844});
  await page.reload({waitUntil:'networkidle'}); await open();
  assert.equal(await page.locator('.assistant-user').count(),0);
  await page.setViewportSize({width:1440,height:1000});
  await page.goto(`http://127.0.0.1:5199/?tour=${++visit}#/vehicles/${tourVehicle.id}`, {waitUntil:'networkidle'});
  const lotPhoto = await page.evaluate(async () => {
    const response = await fetch('/src/assets/dusk-lot.jpg');
    const bitmap = await createImageBitmap(await response.blob());
    const canvas = document.createElement('canvas');
    canvas.width = 760; canvas.height = 520;
    canvas.getContext('2d').drawImage(bitmap, 1490, 400, 760, 520, 0, 0, 760, 520);
    bitmap.close();
    return canvas.toDataURL('image/jpeg', .9).split(',')[1];
  });
  await page.locator('.vehicle-photos input[type=file]').setInputFiles({name:'demo-lot.jpg', mimeType:'image/jpeg', buffer:Buffer.from(lotPhoto, 'base64')});
  await page.getByText('demo-lot.jpg · Uploaded').waitFor();
  const entry = page.getByRole('button',{name:'Ask the assistant to prep these photos'});
  await entry.click();
  await page.getByRole('button',{name:'Run photo prep · 3 credits'}).waitFor();
  await page.getByRole('radio',{name:'Selected photos'}).check();
  await page.getByRole('checkbox',{name:'Photo 1'}).uncheck();
  assert.equal(await page.getByRole('button',{name:'Run photo prep · 0 credits'}).isDisabled(),true);
  await page.getByRole('radio',{name:'Whole vehicle'}).check();
  const backgroundChoice = page.getByRole('checkbox',{name:'Replace exterior photo backgrounds'});
  assert.equal(await backgroundChoice.isChecked(),false);
  await backgroundChoice.check();
  await page.getByText('Includes background replacement for exterior photos.').waitFor();
  await shot('photo-prep-estimate');
  await copyFile(`${out}/photo-prep-estimate.png`, 'docs/screenshots/ai-assistant-photo-prep-estimate.png');
  const beforePrep = await call(`/vehicles/${tourVehicle.id}`);
  const beforePrepBalance = (await call('/assistant/pool')).balanceCredits;
  await page.getByRole('button',{name:'Run photo prep · 3 credits'}).click();
  await page.getByRole('heading',{name:'Light & color fix · Photo 1'}).waitFor();
  const backgroundRow = page.locator('.prep-suggestion').filter({has:page.getByRole('heading',{name:'Background replacement · Photo 1'})});
  await backgroundRow.getByText('Local test preview. The after image is a copy of the input.').waitFor();
  await backgroundRow.locator('img').last().waitFor();
  await page.locator('.assistant-receipt').filter({hasText:'This used 3 credits'}).waitFor();
  assert.equal((await call('/assistant/pool')).balanceCredits,beforePrepBalance - 3);
  assert.deepEqual(await call(`/vehicles/${tourVehicle.id}`), beforePrep);
  assert.equal(await page.locator('.prep-comparison img').last().evaluate(img=>img.complete && img.naturalWidth>0),true);
  await page.locator('.assistant-body').evaluate(body=>{body.scrollTop=0;});
  await page.setViewportSize({width:1440,height:1840});
  await shot('photo-prep-results');
  await copyFile(`${out}/photo-prep-results.png`,'docs/screenshots/ai-assistant-photo-prep-results.png');
  await page.getByRole('textbox',{name:'Edit description'}).fill('Dealer-reviewed listing description.');
  await Promise.all([page.waitForResponse(response=>response.url().endsWith(`/api/vehicles/${tourVehicle.id}`) && response.request().method()==='PUT'), page.getByRole('button',{name:'Approve all'}).click()]);
  const approved = await call(`/vehicles/${tourVehicle.id}`);
  assert.equal(approved.listingDescription,'Dealer-reviewed listing description.');
  assert.equal(approved.photos[1].derivedFrom,approved.photos[0].id);
  assert.match(approved.photos[1].name,/Background replacement/);
  assert.equal(approved.photos[2].derivedFrom,approved.photos[0].id);
  await page.setViewportSize({width:1440,height:1000});
  for(const state of ['paywall','past-due','disabled','exhausted','unconfigured']) {
    await setup(state); await goto();
    if(state==='disabled') {
      // Since the #100 follow-up (184b71b) a disabled assistant is absent entirely:
      // no trigger, no tray. The admin surface (assistant-admin-tour) is where it is turned back on.
      await page.waitForTimeout(500);
      assert.equal(await page.locator('#assistant-trigger').isVisible(),false);
      assert.equal(await page.locator('#assistant-tray').isVisible(),false);
      assert.equal(await page.locator('#command-prompt').isVisible(), true);
      await page.locator('#command-prompt').click(); await page.locator('#command-input').fill('Honda');
      await page.locator('#command-results [data-href]').first().waitFor();
      assert.equal(await page.locator('#command-results [data-skill]').count(),0);
      await page.keyboard.press('Escape');
      await shot(state);
      continue;
    }
    await open();
    if(state==='unconfigured') {await input.fill('Hello');await input.press('Enter');}
    const text={'past-due':'The assistant is a paid add-on.',paywall:'The assistant is a paid add-on.',exhausted:'You are out of credits.',unconfigured:"The AI assistant isn't set up."}[state];
    await page.getByRole('heading',{name:text,exact:true}).waitFor();
    assert.equal(await input.isDisabled(),true);
    if(state==='paywall' || state==='past-due') assert.equal(await page.locator('#assistant-title span').textContent(),'PAID');
    if(state==='paywall') assert.equal(await page.locator('.assistant-balance').count(),0);
    if(state==='exhausted') assert.match(await page.locator('.assistant-body').textContent(),/December 4, 2026/);
    if(state==='unconfigured') {
      await page.keyboard.press('Escape'); await open();
      assert.equal(await input.isDisabled(),true);
    }
    await shot(state);
    assert.equal(await page.locator('#assistant-close').evaluate(el=>el===document.activeElement),true);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#assistant-trigger').getAttribute('aria-expanded'),'false');
  }
  // A provider failure stays visible and retry uses valid alternating history.
  let fail=true;
  const local=new LocalAssistantProvider();
  await setup('ready',{configured:true,converse:async messages=>{await new Promise(r=>setTimeout(r,150));if(fail){fail=false;throw Error('offline failure');}return local.converse(messages);}});
  await goto(); await open(); await input.fill('Hello'); await input.press('Enter');
  await page.getByText('Working…',{exact:true}).waitFor();
  await page.locator('.assistant-error').waitFor();
  assert.equal(await input.isEnabled(),true);
  assert.equal(await page.locator('.assistant-user').first().textContent(),'Hello');
  await page.getByRole('button',{name:'Retry',exact:true}).click();
  await page.locator('.assistant-receipt').waitFor();
  assert.equal(await page.locator('.assistant-receipt').textContent(),'This used 1 credit');
  // Entitlement can change after opening: the chat error must immediately lock.
  const plan=await repo.assistantPlan();
  await repo.saveAssistantPlan({...plan,disabled:true,version:plan.version+1},plan.version,{id:'disable-after-open',tenantId:'mobile-demo',actorId:'admin',aggregateId:plan.id,aggregateVersion:plan.version+1,type:'assistant-plan.updated',occurredAt:now.toISOString(),deliveryStatus:'pending'});
  await input.fill('One more question'); await input.press('Enter');
  // Since 184b71b the disabled state removes the assistant entirely instead of showing a locked tray.
  await page.locator('#assistant-trigger').waitFor({state:'hidden'});
  assert.equal(await page.locator('#assistant-tray').isVisible(),false);
  assert.equal(await page.locator('.assistant-receipt').count(),0);
  assert.equal(await page.locator('#assistant-tray').count(),0);
  assert.equal(await page.locator('#assistant-trigger').count(),0);
  assert.equal(await page.locator('body').evaluate(el=>el.classList.contains('assistant-dock-open')),false);
  await setup('ready');
  const balance=await call('/assistant/pool'), cycle=await repo.assistantCycle(balance.cycleStart);
  await repo.saveAssistantCycle({...cycle,allotmentCredits:1,version:cycle.version+1},cycle.version);
  await goto(); await open(); await input.fill('Hello'); await input.press('Enter');
  await page.getByRole('heading',{name:'You are out of credits.',exact:true}).waitFor();
  assert.equal(await input.isDisabled(),true);
  assert.equal(await page.locator('.assistant-receipt').textContent(),'This used 1 credit');
  await page.keyboard.press('Escape');
  await page.evaluate(()=>{location.hash='#/join';});
  await page.locator('#join').waitFor();
  await page.setViewportSize({width:390,height:844});
  await page.waitForTimeout(100);
  // Age the demo sale into the trade window for an explicit, priced follow-up.
  await setup('ready', new LocalAssistantProvider(), new Date('2023-11-04T12:00:00Z'));
  await page.setViewportSize({width:1440,height:1000});
  await goto(); await open();
  const ask = async (question, credits) => {
    const receipts = page.locator('.assistant-receipt');
    const index = await receipts.count();
    await input.fill(question); await input.press('Enter');
    await receipts.nth(index).waitFor();
    assert.equal(await receipts.nth(index).textContent(), `This used ${credits} ${credits === 1 ? 'credit' : 'credits'}`);
    await settle();
  };
  const cost = 'How do I record a reconditioning expense?';
  await ask(cost, 0);
  const read = page.locator('.assistant-links a[href="https://freedms.co/help/reconditioning.html"]');
  const goRecon = page.getByRole('link', {name:'Open: Reconditioning'});
  assert.equal(await read.count(), 1);
  await shot('help-links'); await copyFile(`${out}/help-links.png`, 'docs/screenshots/ai-assistant.png');
  await goRecon.click();
  await page.waitForURL(url=>url.hash==='#/recon');
  await goRecon.waitFor({state:'hidden'});
  await ask(cost, 0);
  assert.equal(await read.count(), 2);
  assert.equal(await goRecon.count(), 0);
  await shot('help-on-screen');
  await goto(); await open();
  await ask('How do I draft outreach to a past customer?', 0);
  assert.match(await page.locator('.assistant-reply').textContent(), /I can draft outreach.*freedms.co\/help\/equity-mining\.html$/s);
  await ask('Draft an outreach message for Morgan Demo.', 1);
  assert.match(await page.locator('.assistant-reply').last().textContent(), /Draft for Morgan Demo/);
  assert.equal((await call('/assistant/pool')).usedCredits, 1);
  await shot('help-outreach'); await copyFile(`${out}/help-outreach.png`, 'docs/screenshots/ai-assistant-outreach.png');
  assert.deepEqual(errors,[]);
  console.log('PASS: command palette, all assistant captures, real tool/receipt/balance, locked states, provider retry, route memory, reload reset, focus, slim sidebar and 390px open/closed layout.');
} finally {await browser?.close();vite.kill();}
