import {test} from 'node:test';
import assert from 'node:assert/strict';
import {analyticsHtml} from '../src/lot-analytics.js';
import type {LotAnalytics} from '@freedms/shared';

// #255: singular wording when a sale count (or the span in days) is exactly 1.
const fulfilled = <T,>(value: T) => ({status: 'fulfilled' as const, value});
function analytics(salesCount: number, span: number, omittedSales = 0, omittedMakes = 0): LotAnalytics {
  return {
    inventory: fulfilled({count: 2, totalCost: 100000, buckets: ['0-30', '31-60', '61-90', '91+'].map(bucket => ({bucket: bucket as '0-30', count: 0, totalCost: 0}))}),
    sales: fulfilled({
      count: salesCount, medianDays: null, grossPerDay: null,
      last30: {dealsSold: 0, totalFrontGross: 0}, last90: {dealsSold: 0, totalFrontGross: 0}, span,
      medianDaysToReady: null, medianDaysReadyToSell: null, splitSales: 0, unsplitSales: salesCount,
    }),
    turn: fulfilled({rate: null, average: 0}),
    aging: fulfilled({rows: [], total: 0}),
    pricing: fulfilled({rows: [], total: 0, coveredAbove: 0, decidableFamilies: 0}),
    segments: fulfilled({rows: [], omittedMakes, omittedSales}),
  };
}

test('lot analytics uses singular wording for one sale spanning zero or one days', () => {
  const zeroSpan = analyticsHtml(analytics(1, 0));
  assert.match(zeroSpan, /You have 1 sale spanning 0 days\./);
  assert.match(zeroSpan, /You have 1 sale in total\./);
  assert.doesNotMatch(zeroSpan, /1 sales/);
  const oneSpan = analyticsHtml(analytics(1, 1));
  assert.match(oneSpan, /You have 1 sale spanning 1 day\./);
});

test('lot analytics keeps plural wording for counts other than one', () => {
  const html = analyticsHtml(analytics(2, 3, 1, 1));
  assert.match(html, /You have 2 sales spanning 3 days\./);
  assert.match(html, /You have 2 sales in total\./);
  // The median-days tile renders only in standard mode (5+ sales).
  assert.match(analyticsHtml(analytics(6, 200)), /6 sales · trailing 12 months/);
  // The segments footer singularizes its own counts independently.
  assert.match(html, /1 sale across 1 make below the 3-sale minimum\./);
  const pluralFooter = analyticsHtml(analytics(4, 9, 2, 3));
  assert.match(pluralFooter, /2 sales across 3 makes below the 3-sale minimum\./);
});
