import {test} from 'node:test';
import assert from 'node:assert/strict';
import {websiteCopyHtml, type WebsiteCopyData} from '../src/website';

const facts = {storeName: 'Demo Motors', city: 'Rockford', state: 'Illinois', address: '412 W Main St, Rockford, IL', phone: '555-010-2390', hours: 'Mon–Sat 9–6', dealerType: 'independent', vehicleCount: 0, makes: [] as string[], yearMin: null, yearMax: null, priceMinCents: null, priceMaxCents: null, aboutNote: '', departments: [] as string[]};
const base: WebsiteCopyData = {state: 'empty', assistantState: 'available', facts, gaps: [], draftsWaiting: [], needsDescriptionList: [], rejectedDescriptionList: [], staleDescriptions: [], currentAbout: '', live: [], stale: [], tiles: {draftsWaiting: 0, needsDescription: 0, stale: 0}};

test('website copy true-empty state: one panel, what the site shows now, and the two fix-it buttons', () => {
  const html = websiteCopyHtml(base);
  assert.match(html, /Used cars, priced plainly/);
  assert.match(html, /nothing to draft yet/);
  assert.match(html, /Add vehicle/);
  assert.match(html, /Open Website settings/);
  assert.ok(!html.includes('data-draft-slot'), 'inventory-dependent drafts are absent, not disabled');
});

test('website copy assistant-off state: queues still compute, one plain line, no draft buttons or credit language', () => {
  const html = websiteCopyHtml({...base, state: 'populated', assistantState: 'off', facts: {...facts, vehicleCount: 5}, tiles: {draftsWaiting: 0, needsDescription: 3, stale: 0}});
  assert.match(html, /Drafting needs the AI assistant\. Your site and these lists work without it\./);
  assert.match(html, /Vehicles with no description/);
  assert.ok(!html.includes('data-draft-slot'));
  assert.ok(!/credit/i.test(html));
});

test('website copy admin-disabled state: assistant entry points do not render at all', () => {
  const html = websiteCopyHtml({...base, state: 'thin', assistantState: 'disabled', facts: {...facts, vehicleCount: 2}});
  assert.ok(!html.includes('data-draft-slot'));
  assert.ok(!/credit/i.test(html));
  assert.match(html, /Website copy/);
});

test('website copy slice 2 (#240): needs queue names vehicles, batch total is on the button, vehicle cards state the feed consequence', () => {
  const vfacts = {vehicleId: 'v1', stockNumber: 'A1', year: 2020, make: 'Ford', model: 'F-150', trim: 'XLT', mileage: 62410, listPriceCents: 3199500, photoCount: 0, vehicleVersion: 1};
  const draft = {id: 'd2', tenantId: 'A', kind: 'copy-draft' as const, slot: 'vehicle' as const, vehicleId: 'v1', vehicleFacts: vfacts, text: 'A 2020 F-150, ready to see.', factsUsed: vfacts, factsHash: 'h2', flags: [], basis: 'Built from: 2020 Ford F-150 XLT · stock A1', status: 'waiting' as const, editedByDealer: false, creditsCharged: 1, version: 2, createdAt: '2026-12-09T00:00:00Z', updatedAt: '2026-12-09T00:00:00Z'};
  const html = websiteCopyHtml({...base, state: 'populated', facts: {...facts, vehicleCount: 5},
    draftsWaiting: [{...draft, replacesText: null}],
    needsDescriptionList: [{id: 'v2', stockNumber: 'A2', year: 2021, make: 'Honda', model: 'CR-V', trim: 'EX', mileage: 41208, listPriceCents: 2340000, photoCount: 3},
      {id: 'v3', stockNumber: 'A3', year: 2019, make: 'Ford', model: 'Escape', trim: '', mileage: null, listPriceCents: 1590000, photoCount: 0}],
    staleDescriptions: [{vehicleId: 'v9', stockNumber: 'A9', title: '2022 Toyota Camry SE', text: 'Priced at $21,900.', stale: ['price changed from $21,900 to $20,900']}],
    tiles: {draftsWaiting: 1, needsDescription: 2, stale: 1}});
  assert.match(html, /Needs a description/);
  assert.match(html, /2021 Honda CR-V EX/);
  assert.match(html, /Draft all 2 · 2 credits/);
  assert.match(html, /data-draft-vehicle="v2"/);
  assert.match(html, /used word for word in the Facebook catalog feed/);
  assert.match(html, /Stale descriptions/);
  assert.match(html, /price changed from \$21,900 to \$20,900/);
  const off = websiteCopyHtml({...base, state: 'populated', assistantState: 'off', facts: {...facts, vehicleCount: 5},
    needsDescriptionList: [{id: 'v2', stockNumber: 'A2', year: 2021, make: 'Honda', model: 'CR-V', trim: 'EX', mileage: 41208, listPriceCents: 2340000, photoCount: 3}],
    tiles: {draftsWaiting: 0, needsDescription: 1, stale: 0}});
  assert.match(off, /2021 Honda CR-V EX/);
  assert.ok(!off.includes('data-draft-vehicle'));
  assert.ok(!/credit/i.test(off));
});

test('website copy slice 3 (#241): local page draft button only when a city exists; no city names why in plain words', () => {
  const withCity = websiteCopyHtml({...base, state: 'populated', facts: {...facts, vehicleCount: 5}, tiles: {draftsWaiting: 0, needsDescription: 0, stale: 0}});
  assert.match(withCity, /data-draft-slot="local-page"/);
  assert.match(withCity, /Draft local page · 1 credit/);
  const noCity = websiteCopyHtml({...base, state: 'populated', facts: {...facts, city: '', vehicleCount: 5}, tiles: {draftsWaiting: 0, needsDescription: 0, stale: 0}});
  assert.ok(!noCity.includes('data-draft-slot="local-page"'));
  assert.match(noCity, /No local page yet — set your store address/);
  const draft = {id: 'd3', tenantId: 'A', kind: 'copy-draft' as const, slot: 'local-page' as const, text: 'Used cars in Rockford.', factsUsed: facts, factsHash: 'h3', flags: [], basis: 'Built from: 5 vehicles on the lot · Rockford', status: 'waiting' as const, editedByDealer: false, creditsCharged: 1, version: 2, createdAt: '2026-12-09T00:00:00Z', updatedAt: '2026-12-09T00:00:00Z'};
  const withDraft = websiteCopyHtml({...base, state: 'populated', facts: {...facts, vehicleCount: 5}, draftsWaiting: [{...draft, replacesText: null}], tiles: {draftsWaiting: 1, needsDescription: 0, stale: 0}});
  assert.match(withDraft, /Local page/);
});

test('website copy populated state: draft cards carry basis, flags and approve/edit/reject', () => {
  const draft = {id: 'd1', tenantId: 'A', kind: 'copy-draft' as const, slot: 'home-hero' as const, text: 'Used cars in Rockford.', factsUsed: facts, factsHash: 'h', flags: ["This draft says '20' — that number is not in your store facts."], basis: 'Built from: 5 vehicles on the lot', status: 'waiting' as const, editedByDealer: false, creditsCharged: 1, version: 1, createdAt: '2026-12-05T00:00:00Z', updatedAt: '2026-12-05T00:00:00Z'};
  const html = websiteCopyHtml({...base, state: 'populated', facts: {...facts, vehicleCount: 5}, draftsWaiting: [{...draft, replacesText: null}], tiles: {draftsWaiting: 1, needsDescription: 0, stale: 0}});
  assert.match(html, /Built from: 5 vehicles/);
  assert.match(html, /not in your store facts/);
  assert.match(html, /Approve &amp; publish/);
  assert.match(html, /Draft home hero · 1 credit/);
});

test('saved batch survives an empty queue and reports failed charges safely', () => {
  const batch = {batchId: 'abc', complete: false, total: 2, processing: false, creditsCharged: 1,
    outcomes: [{vehicleId: 'v', stockNumber: '<stock>', creditsCharged: 1, result: {status: 'failed' as const, message: '<failure>'}}]};
  assert.doesNotMatch(websiteCopyHtml(base), /<progress|data-resume/);
  const saved = websiteCopyHtml({...base, batch});
  assert.match(saved, /1 of 2 processed · 1 credit charged/);
  assert.match(saved, /&lt;stock&gt; — &lt;failure&gt; \(1 credit\)/);
  assert.match(saved, /Resume drafting/);
  assert.doesNotMatch(saved, /data-draft-all/);
  assert.doesNotMatch(websiteCopyHtml({...base, batch: {...batch, total: 1, complete: true}}), /data-resume/);
});

test('#328: rejected descriptions show guidance without buttons or batch credits', () => {
  const vehicle = (id: string) => ({id, stockNumber: id, year: 2021, make: 'Honda', model: 'CR-V', trim: 'EX', mileage: 41208, listPriceCents: 2340000, photoCount: 3});
  const page = {...base, state: 'populated' as const, needsDescriptionList: [vehicle('A1'), vehicle('A2')]};
  assert.doesNotMatch(websiteCopyHtml(page), /Rejected descriptions/);
  const rejectedDescriptionList = Array.from({length: 100}, (_, i) => vehicle('R' + i));
  const html = websiteCopyHtml({...page, rejectedDescriptionList});
  assert.match(html, /Rejected descriptions.*price or mileage.*Stock R99/);
  assert.doesNotMatch(html, /data-draft-vehicle="R/);
  assert.match(html, /Draft all 2 · 2 credits/);
  const full = websiteCopyHtml({...page, rejectedDescriptionList, needsDescriptionList: Array.from({length: 101}, (_, i) => vehicle('A' + i))});
  assert.match(full, /Draft first 100 · 100 credits/);
});
