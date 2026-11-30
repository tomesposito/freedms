import type {AgingAction, LotAnalytics, OverviewSection} from '@freedms/shared';
import {init} from 'echarts/core';
import {chartOption, overviewDefinition} from './overview';
import type {UI} from './desking';
import {currency, escapeHtml as e} from './format';
import {loadErrorHtml, bindLoadRetry} from './load-error';

const money = (cents: number) => (cents / 100).toLocaleString('en-US', {style: 'currency', currency: 'USD', maximumFractionDigits: 0});
const value = <T>(section?: OverviewSection<T>) => section?.status === 'fulfilled' ? section.value : undefined;
const skeleton = '<div class="overview-skeleton" aria-hidden="true"></div>';
const retry = '<p role="alert">This section could not be loaded. <button data-retry>Retry</button></p>';
const header = '<div class="overview-header"><p class="eyebrow">Your store</p><h1>Lot analytics</h1><p class="muted">How your lot turns, what each day on the lot earns, and the cars that need a decision — all from your own records.</p></div>';
const comparison = '<section class="card"><h2>How you compare</h2><p>When enough dealers are sharing anonymized numbers, this section puts your days to sell and gross per day next to dealers like you. The pool is too small today for a comparison that means anything, so there is nothing here yet. The numbers above stand on their own — they come from your records only.</p></section>';
const price = (cents: number) => cents % 100 ? currency(cents) : money(cents);
function proposal(r: AgingAction) {
  if (r.kind === 'recon') return ['Start or finish recon', r.days + ' days on lot. ' + r.reconBasis + (r.medianDays === null ? '' : ' Your family median is ' + r.medianDays + ' days to sell.')];
  if (r.suggestedPrice !== null) return ['Reprice to ' + price(r.suggestedPrice), 'Your ' + r.familySales + ' ' + r.model + ' sales had a median price of ' + price(r.suggestedPrice) + '.'];
  return ['Review this car', r.familySales < 5 ? 'Only ' + r.familySales + ' ' + r.model + ' sales in 12 months. A suggested price needs 5.' : 'Already priced at or below your family median.'];
}
function proposalHtml(r: AgingAction, scope: string) {
  const record = '#/vehicles/' + encodeURIComponent(r.id);
  const href = record + (r.kind === 'reprice' ? '/edit?suggestedPrice=' + r.suggestedPrice : r.kind === 'recon' ? '?section=recon' : '');
  const key = JSON.stringify(['analytics', scope, r.id, r.kind, r.suggestedPrice]);
  let dismissed = false;
  try {dismissed = sessionStorage.getItem(key) === '1';} catch {}
  const [title, basis] = proposal(r);
  return dismissed ? 'Dismissed this session' : `<div><strong>${e(title)}</strong><p>${e(basis)}</p><a class="button primary" href="${e(href)}">Approve</a> <button data-dismiss="${e(key)}">Dismiss</button></div>`;
}
function actionTable(rows: AgingAction[], scope: string) {
  return '<div class="table-wrap"><table><thead><tr>' + ['Stock', 'Vehicle', 'Days', 'List price', 'Total cost', 'Proposal'].map(h => '<th>' + h + '</th>').join('') + '</tr></thead><tbody>' + rows.map(r => {
    const record = '#/vehicles/' + encodeURIComponent(r.id);
    return `<tr><td><a href="${e(record)}">${e(r.stockNumber)}</a></td><td>${e(r.vehicle)}</td><td>${r.days}</td><td>${price(r.listPrice)}</td><td>${price(r.totalCost)}</td><td>${proposalHtml(r, scope)}</td></tr>`;
  }).join('') + '</tbody></table></div>';
}
function aging(data: LotAnalytics, scope: string) {
  const list = value(data.aging), inv = value(data.inventory);
  const agedRows = list?.rows.filter(r => r.kind !== 'recon') ?? [];
  const chart = inv ? '<h3>Inventory aging</h3><div class="overview-chart analytics-chart" role="img" aria-label="' + e(inv.buckets.map(b => b.bucket + ' days: ' + b.count).join(', ')) + '"></div>' : retry;
  const recon = list?.rows.filter(r => r.kind === 'recon') ?? [];
  const reconPanel = recon.length ? '<div><h3>Stuck in recon</h3>' + recon.map(r => {
    return '<article><strong>' + e(r.stockNumber) + ' · ' + e(r.vehicle) + '</strong><p>' + r.days + ' days · list ' + price(r.listPrice) + ' · cost ' + price(r.totalCost) + '</p>' + proposalHtml(r, scope) + '</article>';
  }).join('') + '</div>' : '';
  return '<div class="analytics-aging"><div>' + chart + '</div>' + reconPanel + '</div>' +
    (!list ? retry : list.total === 0 ? '<p>No cars at 61 days or more and none stuck in recon.</p>' : (list.total > 50 ? `<p>Showing the oldest 50 of ${list.total} vehicles needing a decision.</p>` : '') + (agedRows.length ? '<h3>On the lot 61 days or more</h3>' + actionTable(agedRows, scope) : ''));

}
function segments(data: LotAnalytics) {
  const s = value(data.segments);
  if (!s) return retry;
  const sales = value(data.sales);
  const thinBasis = sales && sales.count < 5 ? `<p>Median days to sell and gross per day for your store need 5 sales. You have ${sales.count}.</p>` : '';
  return thinBasis + (s.rows.length ? '<div class="table-wrap"><table><thead><tr>' + ['Make', 'Sales · 12 mo', 'Median days · 12 mo', 'Avg front gross · 12 mo', 'Gross/day · 12 mo', 'On lot now', 'Sold · 90 days', 'Days of supply · 90 days'].map(h => '<th>' + h + '</th>').join('') + '</tr></thead><tbody>' + s.rows.map(r => `<tr><th>${e(r.make)}</th><td>${r.count}</td><td>${r.medianDays ?? '—'}</td><td>${money(r.averageGross)}</td><td>${money(r.grossPerDay)}</td><td>${r.onLot}</td><td>${r.sold90}</td><td>${r.daysSupply ?? 'No sales in 90 days'}</td></tr>`).join('') + '</tbody></table></div>' : '<p>A make needs 3 sales to appear here.</p>') + `<small>Medians need 5 sales. ${s.omittedSales} sales across ${s.omittedMakes} makes below the 3-sale minimum.</small>`;
}
type TileResult = {amount: string | number; basis: string};
interface Tile {
  label: string;
  mode?: 'thin' | 'standard';
  warning?: boolean;
  read: (data: LotAnalytics) => TileResult | undefined;
}
const tiles: Tile[] = [
  {
    label: 'Vehicles on lot', mode: 'thin', read: data => {
      const stock = value(data.inventory);
      return stock && {amount: stock.count, basis: 'Current'};
    }
  },
  {
    label: 'Capital on lot', mode: 'thin', read: data => {
      const stock = value(data.inventory);
      return stock && {amount: money(stock.totalCost), basis: 'Cost plus recon · current'};
    }
  },
  {
    label: 'Sales so far', mode: 'thin', read: data => {
      const sales = value(data.sales);
      return sales && {amount: sales.count, basis: 'Trailing 12 months'};
    }
  },
  {
    label: 'Turn rate', read: data => {
      const turn = value(data.turn), sales = value(data.sales);
      if (!turn || !sales) return;
      if (turn.rate !== null) return {amount: turn.rate.toFixed(1) + '×', basis: `${sales.count} sold ÷ ${Number(turn.average.toFixed(2))} average on lot · month ends reconstructed from current records`};
      return {
        amount: '—', basis: sales.count >= 10 && sales.span >= 180 ? 'No inventory at the reconstructed month ends.' :
          `Needs 10 sales across 6 months. You have ${sales.count} sales spanning ${sales.span} days.`
      };
    }
  },
  {
    label: 'Median days to sell', mode: 'standard', read: data => {
      const sales = value(data.sales);
      return sales && {amount: sales.medianDays === null ? '—' : sales.medianDays + ' days', basis: sales.count + ' sales · trailing 12 months'};
    }
  },
  {
    label: 'Gross per day', mode: 'standard', read: data => {
      const sales = value(data.sales);
      return sales && {amount: sales.grossPerDay === null ? '—' : money(sales.grossPerDay), basis: 'Front gross ÷ days on lot, sold cars · trailing 12 months'};
    }
  },
  {
    label: 'Capital in aged 91+', mode: 'standard', warning: true, read: data => {
      const bucket = value(data.inventory)?.buckets[3];
      return bucket && {amount: money(bucket.totalCost), basis: bucket.count + ' vehicles · current'};
    }
  },
];
export const analyticsDefinition = {
  tiles,
  sections: [{title: 'Aging — cars that need a decision', render: aging}, {title: 'What sells, and what to stock', render: segments}],
};
export function analyticsHtml(data?: LotAnalytics, scope = '') {
  const inv = value(data?.inventory), sales = value(data?.sales);
  const empty = inv?.count === 0 && sales?.count === 0, mode = !empty && sales && sales.count < 5 ? 'thin' : 'standard';
  const cards = analyticsDefinition.tiles.filter(tile => !tile.mode || tile.mode === mode).map(tile => {
    const metric = data && tile.read(data);
    const content = !data ? skeleton : metric ? `<strong>${e(metric.amount)}</strong><small>${e(metric.basis)}</small>` : retry;
    const warning = tile.warning && inv && inv.buckets[3].totalCost > 0 ? ' overview-warning' : '';
    return `<section class="card overview-tile${warning}"><span>${tile.label}</span>${content}</section>`;
  });
  return header + '<div class="analytics-page"><div class="analytics-tiles">' + cards.join('') + '</div>' +
    (empty ? '<section class="card overview-empty"><h2>No vehicles yet</h2><p>Analytics builds from your inventory and sales. Add your first vehicle or import your lot, and this page starts with aging and days on lot. Sales numbers appear after your first sales.</p><a class="button primary" href="#/new">Add vehicle</a> <a class="button" href="#/import">Import CSV</a></section>' : analyticsDefinition.sections.map(s => `<section class="card"><h2>${s.title}</h2>${data ? s.render(data, scope) : skeleton}</section>`).join('')) + comparison +
    (empty ? '' : '<small>Sales use trailing 12 months, supply uses trailing 90 days, and aging is current. Make rows need 3 sales. Medians and suggested prices need 5. Every number on this page also appears in Reports or is computed from the same records.</small>') + '</div>';
}
export async function analyticsRoute(ui: UI, scope: string) {
  ui.shell(analyticsHtml());
  try {
    const data = await ui.api<LotAnalytics>('/reports/analytics');
    if (!ui.current()) return;
    if (Object.values(data).every(s => s.status === 'rejected')) throw new Error('Analytics could not be loaded.');
    ui.shell(analyticsHtml(data, scope));
    document.querySelectorAll('[data-retry]').forEach(b => b.addEventListener('click', ui.refresh));
    document.querySelectorAll<HTMLButtonElement>('[data-dismiss]').forEach(b => b.onclick = () => {
      try {sessionStorage.setItem(b.dataset.dismiss!, '1');} catch {}
      b.parentElement!.textContent = 'Dismissed this session';
    });
    const el = document.querySelector<HTMLElement>('.analytics-chart'), inventory = value(data.inventory);
    if (el && inventory) {
      const chart = init(el, undefined, {renderer: 'svg'});
      chart.setOption(chartOption(overviewDefinition.charts[0], inventory.buckets.map(b => ({name: b.bucket, value: b.count, totalCost: b.totalCost}))));
      const resize = new ResizeObserver(() => chart.resize());
      resize.observe(el);
      const removed = new MutationObserver(() => {if (!el.isConnected) {resize.disconnect(); removed.disconnect(); chart.dispose();} });
      removed.observe(document.body, {childList: true, subtree: true});
    }
  } catch (error) {if (ui.current()) {ui.shell(header + loadErrorHtml(error)); bindLoadRetry(ui.refresh);} }
}
