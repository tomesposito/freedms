// Offline UI verification using the real tenant-scoped handler and seeded local data.
// node --import tsx packages/web/test/lot-analytics-tour.mjs
import {createRequire} from 'node:module';
import {spawn} from 'node:child_process';
import {mkdir} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {homedir} from 'node:os';
import assert from 'node:assert/strict';
import {MemoryRepositories} from '../../api/src/memory.ts';
import {createHandler} from '../../api/src/handler.ts';
import {seedDemo} from '../../api/src/demo-seed.ts';
const require=createRequire(resolve(process.env.PLAYWRIGHT_ROOT || `${homedir()}/workspace/tools/screenshots`, 'package.json'));
const {chromium}=require('playwright-core');
const now=new Date(); let clock=now;
const claims={sub:'admin','custom:tenant_id':'analytics-demo',iss:'offline',aud:'offline',exp:9999999999,token_use:'id'};
let handle, state='populated', release;
async function setup(seed=true) {
  const repositories=new MemoryRepositories();
  await repositories.forTenant('analytics-demo').provision({id:'analytics-demo',name:'Demo Motors',createdAt:now.toISOString()}, {id:'admin',name:'Demo Owner',email:'owner@example.test'}, {tenantId:'analytics-demo',userId:'admin',role:'admin',active:true}, {id:'created',tenantId:'analytics-demo',actorId:'admin',aggregateId:'analytics-demo',aggregateVersion:1,type:'tenant.created',occurredAt:now.toISOString(),deliveryStatus:'pending'});
  if(seed) await seedDemo(repositories,'analytics-demo','admin',now);
  handle=createHandler(repositories,{decode:async()=>{throw new Error('Offline tour');}},()=>clock);
  if(seed==='full'){
    const repo=repositories.forTenant('analytics-demo'), buyer=(await repo.crmList('customer'))[0];
    const call=async(method,path,body)=>{ const res=await handle({method,path,body:JSON.stringify(body),claims});assert.ok(res.statusCode<300,res.body);return JSON.parse(res.body).data; };
    for(let i=0;i<15;i++){
      clock=new Date(+now-(14-i)*16*86400000);
      const v=await call('POST','/vehicles',{stockNumber:'DEMO-S'+i,vin:'1HGCM82633A004352',year:2020,make:i<8?'Ford':'Toyota',model:i<8?'F-150':'Camry',trim:'',status:'available',listPrice:i<8?2950000:2400000,cost:i<8?2680000:2210000,mileage:null,reconCosts:[],location:'Demo lot',notes:'',dateStocked:new Date(+clock-(20+2*i)*86400000).toISOString().slice(0,10)});
      let d=await call('POST','/deals',{vehicleId:v.id,customerId:buyer.id,type:'cash'});
      d=await call('PUT','/deals/'+d.id,{version:d.version,status:'approved'});
      await call('PUT','/deals/'+d.id,{version:d.version,status:'sold'});
    }
    clock=now;
  }

}
await setup('full');
const vite=spawn(process.execPath,['node_modules/vite/bin/vite.js','packages/web','--host','127.0.0.1','--port','5198','--strictPort'],{env:{...process.env,VITE_COGNITO_DOMAIN:'',VITE_API_URL:'/api'},stdio:'ignore'});
let browser;
try {
  for(let i=0;i<100;i++){try{await fetch('http://127.0.0.1:5198');break;}catch{await new Promise(r=>setTimeout(r,100));}}
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH || (existsSync('/usr/bin/chromium')?'/usr/bin/chromium':`${homedir()}/.cache/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell`),args:['--no-sandbox']});
  const page=await browser.newPage({viewport:{width:1440,height:1000}});
  const errors=[]; page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(()=>sessionStorage.setItem('freedms-token','offline'));
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.pathname.startsWith('/api/')){
      if(url.pathname==='/api/reports/analytics' && state==='loading') await new Promise(r=>{release=r;});
      const r=await handle({method:route.request().method(),path:url.pathname.slice(4),query:Object.fromEntries(url.searchParams),body:route.request().postData() || undefined,claims});
      if(url.pathname==='/api/reports/analytics' && ['partial','error'].includes(state)) {
        const body=JSON.parse(r.body);
        for(const source of state==='partial'?['aging']:Object.keys(body.data)) body.data[source]={status:'rejected',reason:'The report could not be loaded. Please retry.'};
        r.body=JSON.stringify(body);
      }
      await route.fulfill({status:r.statusCode,headers:r.headers,body:r.body});
    } else if(url.hostname==='127.0.0.1') await route.continue();
    else {errors.push(`External request: ${url}`);await route.abort();}
  });
  await mkdir('docs/screenshots',{recursive:true});
  const directory=process.env.ANALYTICS_SCREENSHOTS || '/tmp/freedms-analytics-states';
  await mkdir(directory,{recursive:true});
  let visit=0;
  const goto=()=>page.goto(`http://127.0.0.1:5198/?tour=${++visit}#/analytics`,{waitUntil:'domcontentloaded'});
  const ready=()=>page.locator('.analytics-tiles strong').first().waitFor();
  const shot=name=>page.screenshot({path:`${directory}/${name}.png`,fullPage:true});
  await goto(); await ready(); await page.locator('.overview-chart svg').first().waitFor();
  await page.screenshot({path:'docs/screenshots/lot-analytics.png',fullPage:true});

  await shot('1-populated-desktop');
  const reprice=page.getByRole('row').filter({hasText:'Reprice to'});
  const writes=[];
  page.on('request', request=>{if(request.method()!=='GET' && new URL(request.url()).pathname.startsWith('/api/vehicles')) writes.push(request.method());});
  await reprice.getByText('Approve').click();
  assert.equal(await page.locator('input[name=listPrice]').inputValue(),'29500.00');
  await goto(); await ready();
  await reprice.getByText('Dismiss').click();
  await goto(); await ready();
  await page.getByText('Dismissed this session').waitFor();
  await page.setViewportSize({width:390,height:844});
  await page.waitForFunction(()=>document.documentElement.scrollWidth<=innerWidth);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.evaluate(()=>sessionStorage.clear()); await goto(); await ready(); await shot('4-mobile-populated');
  await page.setViewportSize({width:1440,height:1000});
  await setup(); await goto(); await ready(); await page.getByText('Sales so far').waitFor(); await shot('2-thin-desktop');
  await setup(false); await goto(); await page.getByText('No vehicles yet').waitFor(); await shot('3-empty');
  await setup(); state='partial'; await goto(); await page.locator('[data-retry]').waitFor();
  state='populated'; await page.locator('[data-retry]').click(); await ready();
  state='error'; await goto(); await page.locator('#retry-load').waitFor();
  state='loading'; await goto(); await page.locator('.overview-skeleton').first().waitFor();
  while(!release) await new Promise(resolve=>setTimeout(resolve,10));
  state='populated'; release(); await ready();
  assert.deepEqual(writes,[]);
  assert.deepEqual(errors,[]);
} finally {await browser?.close();vite.kill('SIGTERM');}
