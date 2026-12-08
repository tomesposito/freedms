import {test} from 'node:test';
import assert from 'node:assert/strict';
import {crmRoute} from '../src/crm.js';

// #255: the equity-mining empty state uses singular wording when the oldest
// sale is exactly 1 whole month old (and for the one car sold).
async function equityHtml(oldestSaleMonths: number | null, soldDeals: number) {
  const originals = {
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    location: Object.getOwnPropertyDescriptor(globalThis, 'location'),
  };
  const element = {addEventListener: () => {}};
  Object.defineProperty(globalThis, 'document', {configurable: true, value: {querySelector: () => element, querySelectorAll: () => []}});
  Object.defineProperty(globalThis, 'location', {configurable: true, value: {hash: '#/equity'}});
  let html = '';
  try {
    await crmRoute(['equity'], {
      admin: true, current: () => true, flash: () => {}, refresh: () => {},
      shell: value => { html = value; },
      api: async <T,>(path: string) => { assert.equal(path, '/users'); return [] as T; },
      apiEnvelope: async <T,>() => ({data: [] as T, summary: {soldDeals, oldestSaleMonths}}),
    });
  } finally {
    for (const [key, descriptor] of Object.entries(originals)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
    }
  }
  return html;
}

test('equity mining empty state uses singular wording for one sale one month old', async () => {
  const html = await equityHtml(1, 1);
  assert.match(html, /You have sold 1 car here\./);
  assert.match(html, /Your oldest sale is 1 whole month old, so nothing can fire yet\./);
  assert.doesNotMatch(html, /1 whole months/);
});

test('equity mining empty state keeps plural wording for other counts', async () => {
  const html = await equityHtml(2, 3);
  assert.match(html, /You have sold 3 cars here\./);
  assert.match(html, /Your oldest sale is 2 whole months old, so nothing can fire yet\./);
});
