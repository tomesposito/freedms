import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { appointmentStatuses, appointmentStatusLabels, lineItemAmountCents, repairOrderTotals, type ServiceAppointment, type ServiceBoardDay, type RepairOrderView, type RepairOrderLineItem } from '@freedms/shared';
import { serviceBoardHtml, repairOrderLinesHtml, serviceHistoryHtml } from '../src/service.js';
import { sidebarNavigation } from '../src/sidebar.js';
import { currency } from '../src/format.js';
const items: RepairOrderLineItem[] = [{id:'l',kind:'labor',description:'<script>',laborHoursHundredths:255,laborRateCents:12345,quantity:null,unitPriceCents:null},{id:'p',kind:'parts',description:'Filter',laborHoursHundredths:null,laborRateCents:null,quantity:3,unitPriceCents:1234}];
const ro = {id:'ro',createdAt:'2026-10-24T10:00:00Z',customerName:'<img>',concern:'<script>',status:'open',payType:'customer-pay',lineItems:items,totals:repairOrderTotals(items)} as RepairOrderView;
test('Service board labels every status, counts appointments, escapes text and shows RO totals', () => {
  const a = {id:'appointment',customerName:'<img>',concern:'<script>',vehicleDescription:'<b>',advisorId:'advisor',scheduledStart:'2026-10-24T09:00:00Z',scheduledEnd:'2026-10-24T10:00:00Z',status:'scheduled'} as ServiceAppointment;
  const byStatus = Object.fromEntries(appointmentStatuses.map(s=>[s,s==='scheduled'?[a]:[]])) as ServiceBoardDay['byStatus'];
  const html = serviceBoardHtml({date:'2026-10-24',appointments:[a],byStatus,repairOrders:[ro]},[{id:'advisor',name:'<advisor>'}]);
  for (const status of appointmentStatuses) assert.ok(html.includes(`${appointmentStatusLabels[status]} (${status==='scheduled'?1:0})`));
  assert.doesNotMatch(html,/<img>|<script>|<b>|<advisor>/); assert.match(html,/&lt;script&gt;/); assert.ok(html.includes(currency(repairOrderTotals(items).totalCents))); assert.match(html,/#\/service\/appointments\/appointment/);
  const empty = serviceBoardHtml({date:'2026-10-24',appointments:[],byStatus:Object.fromEntries(appointmentStatuses.map(s=>[s,[]])) as ServiceBoardDay['byStatus'],repairOrders:[]});
  assert.match(empty,/No service appointments for this day/); assert.match(empty,/Schedule appointment/); assert.match(empty,/Open walk-in repair order/);
});
test('Repair-order HTML reconciles line amounts and totals and history has honest empty states', () => {
  const html = repairOrderLinesHtml(items); for (const item of items) assert.ok(html.includes(currency(lineItemAmountCents(item))));
  const totals = repairOrderTotals(items); for (const amount of Object.values(totals)) assert.ok(html.includes(currency(amount)));
  assert.match(html,/2\.55/); assert.match(html,/&lt;script&gt;/); assert.doesNotMatch(html,/<script>/);
  assert.match(serviceHistoryHtml([]),/No service history yet\./); const history = serviceHistoryHtml([ro]); assert.match(history,/#\/service\/repair-orders\/ro/); assert.doesNotMatch(history,/<img>|<script>/);
});
test('Service navigation, history sections and form route are wired into vehicle/customer surfaces', () => {
  const read = (name:string) => readFileSync(new URL(`../src/${name}.ts`,import.meta.url),'utf8');
  const main=read('main'),crm=read('crm'),service=read('service');
  // These destinations now live in separate sidebar groups.
  assert.ok(sidebarNavigation(true).includes('href="#/deals" title="Deals"'));
  assert.ok(sidebarNavigation(true).includes('href="#/service" title="Service"'));
  assert.ok(sidebarNavigation(true).includes('href="#/accounting" title="Accounting"'));
  for (const [source,scope] of [[read('inventory'),'vehicleId'],[crm,'customerId']]) { assert.ok(source.includes(`/service/repair-orders?${scope}=`)); assert.match(source,/<h2>Service history<\/h2>\$\{serviceHistoryHtml\(serviceHistory\)\}/); }
  assert.match(main,/serviceRoute\(parts/); assert.match(service,/repair-orders\/new\/\$\{encodeURIComponent\(a.id\)\}/); assert.doesNotMatch(service.slice(service.indexOf("if (parts[1] === 'history'")),/disabled/);
});

test('Service depth shows honest inspection empty states and escaped durable decisions', async()=>{
  const {inspectionHtml,inspectionResults}=await import('../src/service-depth.js');
  assert.match(inspectionHtml(undefined,[]),/No inspection items yet/);
  assert.match(inspectionResults(ro),/No inspection photos yet/);
  assert.match(inspectionResults(ro),/No recommendations yet/);
  const html=inspectionResults({...ro,photos:[{id:'photo',name:'<img>',type:'image/png',size:12}],recommendations:[{id:'rec',inspectionItemId:'item',description:'<script>',estimatedPriceCents:100,status:'declined',lines:[],lineIds:[],decidedBy:'<actor>',decidedAt:'2026-10-24'}]});
  assert.match(html,/declined/);assert.match(html,/&lt;actor&gt;/);assert.match(html,/&lt;script&gt;/);assert.doesNotMatch(html,/<img>|<script>|data-decision/);
});

test('RO reserved-stock acknowledgement renders escaped durable details and follows finalizing status',async()=>{
  const {reservedStockWarningHtml}=await import('../src/service.js');
  assert.equal(reservedStockWarningHtml(), '');assert.equal(reservedStockWarningHtml(ro),'');
  const html=reservedStockWarningHtml({...ro,reservedStockWarning:{parts:[{partId:'p',partNumber:'<part>',quantityReserved:3}],acknowledgedBy:'<actor>',acknowledgedAt:'<time>'}});
  assert.match(html,/Recorded override: &lt;part&gt; \(3 reserved\)/);assert.match(html,/&lt;actor&gt;/);assert.match(html,/&lt;time&gt;/);assert.doesNotMatch(html,/<part>|<actor>|<time>/);
  const source=readFileSync(new URL('../src/service.ts',import.meta.url),'utf8');
  assert.match(source,/type="checkbox" name="acknowledgeReservedStock"/);
  assert.match(source,/#stock-override, #reserved-stock-override/);
  assert.match(source,/override.hidden = !\['completed','picked-up'\].includes/);
  assert.match(source,/if\(override.hidden\) override.querySelector<HTMLInputElement>\('input'\)!.checked=false/);
  assert.match(source,/if\(ro && \['completed','picked-up'\].includes\(String\(body.status\)\) && data.has\('acknowledgeReservedStock'\)\) body.acknowledgeReservedStock=true/);
  assert.match(source,/\$\{reservedStockWarningHtml\(ro\)\}/);
});

test('Service board pagination shows counts and controls for first, middle, last and empty pages', () => {
  for (const [offset,length,total,prevDisabled,nextDisabled] of [[0,100,205,true,false],[100,100,205,false,false],[200,5,205,false,true],[0,0,0,true,true]] as const) {
    const day: ServiceBoardDay = {date:'2026-10-24',appointments:[],byStatus:Object.fromEntries(appointmentStatuses.map(s=>[s,[]])) as ServiceBoardDay['byStatus'],repairOrders:Array.from({length},()=>ro)};
    const html = serviceBoardHtml(day,[],{total,offset});
    assert.ok(html.includes(`Showing ${length ? offset+1 : 0}–${length ? offset+length : 0} of ${total} repair orders`));
    assert.equal(/id="prev-service" disabled/.test(html),prevDisabled);
    assert.equal(/id="next-service" disabled/.test(html),nextDisabled);
    assert.equal((html.match(/href="#\/service\/repair-orders\/ro"/g) ?? []).length,length*2);
  }
  const source=readFileSync(new URL('../src/service.ts',import.meta.url),'utf8');
  const main=readFileSync(new URL('../src/main.ts',import.meta.url),'utf8');
  assert.match(main,/serviceRoute\(parts, \{api, apiEnvelope,/);
  assert.match(source,/ui.apiEnvelope<ServiceBoardDay>/);
  assert.match(source,/&limit=100&offset=\$\{offset\}/);
  assert.match(source,/render\(date, Math.max\(0, offset - 100\)\)/);
  assert.match(source,/render\(date, offset \+ 100\)/);
  assert.match(source,/const render = async \(date: string, offset = 0\)/);
  assert.match(source,/void render\(String\(new FormData\(event.currentTarget as HTMLFormElement\).get\('date'\)\)\)/);
});
