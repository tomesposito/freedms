import {test} from 'node:test';
import assert from 'node:assert/strict';
import {websiteCopyHtml, type WebsiteCopyData} from '../src/website';

const facts = {storeName: 'Demo Motors', city: 'Rockford', address: '412 W Main St, Rockford, IL', phone: '555-010-2390', hours: 'Mon–Sat 9–6', dealerType: 'independent', vehicleCount: 0, makes: [] as string[], yearMin: null, yearMax: null, priceMinCents: null, priceMaxCents: null, aboutNote: '', departments: [] as string[]};
const base: WebsiteCopyData = {state: 'empty', assistantState: 'available', facts, gaps: [], draftsWaiting: [], currentAbout: '', live: [], stale: [], tiles: {draftsWaiting: 0, needsDescription: 0, stale: 0}};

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

test('website copy populated state: draft cards carry basis, flags and approve/edit/reject', () => {
  const draft = {id: 'd1', tenantId: 'A', kind: 'copy-draft' as const, slot: 'home-hero' as const, text: 'Used cars in Rockford.', factsUsed: facts, factsHash: 'h', flags: ["This draft says '20' — that number is not in your store facts."], basis: 'Built from: 5 vehicles on the lot', status: 'waiting' as const, editedByDealer: false, creditsCharged: 1, version: 1, createdAt: '2026-12-05T00:00:00Z', updatedAt: '2026-12-05T00:00:00Z'};
  const html = websiteCopyHtml({...base, state: 'populated', facts: {...facts, vehicleCount: 5}, draftsWaiting: [{...draft, replacesText: null}], tiles: {draftsWaiting: 1, needsDescription: 0, stale: 0}});
  assert.match(html, /Built from: 5 vehicles/);
  assert.match(html, /not in your store facts/);
  assert.match(html, /Approve &amp; publish/);
  assert.match(html, /Draft home hero · 1 credit/);
});
