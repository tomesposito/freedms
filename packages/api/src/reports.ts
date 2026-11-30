import { lotAnalytics } from './lot-analytics.js';
import { stockedCost } from './fixed-ops.js';
import { repairOrderTotals, type FixedOpsReport } from '@freedms/shared';
import type { Track } from './analytics.js';
import { agingBuckets, pencilMath, type OverviewReport, type OverviewSection, type InventoryReport, type LeadReport, type SalesReport, type Vehicle } from '@freedms/shared';
import { ApiError, missing } from './errors.js';
import { csvResponse, response, type ApiRequest } from './handler.js';
import { soldDate, type TenantRepository } from './repository.js';
export { soldDate } from './repository.js';
import { invalid, onlyKeys, view } from './validation.js';

export function toCsv(rows: string[][]): string {
  return rows.map(row => row.map(cell => {
    // Keep plain signed amounts numeric, but neutralize spreadsheet formulas before CSV escaping.
    if (!/^[+-]?\d+(\.\d+)?$/.test(cell.trim()) && (/^[\t\r]/.test(cell) || /^[ \t]*[=+\-@]/.test(cell))) cell = `'${cell}`;
    return /[,"\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
  }).join(',')).join('\r\n') + '\r\n';
}
const dollars = (cents: number) => (cents / 100).toFixed(2);
const description = (v: Vehicle) => `${v.year} ${v.make} ${v.model}`;
const MAX_REPORT_RANGE_DAYS = 366;
const DAY_MS = 86400000;
function checkReportSpan(from: string, to: string) {
  if (Date.parse(to) - Date.parse(from) > (MAX_REPORT_RANGE_DAYS - 1) * DAY_MS) throw invalid(`Date range must be ${MAX_REPORT_RANGE_DAYS} days or fewer.`);
}
export function dateRange(query: ApiRequest['query'] = {}) {
  onlyKeys(query, ['from', 'to']);
  for (const value of [query.from, query.to]) {
    if (value !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value)) throw invalid('Dates must be real calendar dates in YYYY-MM-DD format.');
  }
  if (query.from && query.to && query.from > query.to) throw invalid('From must be on or before to.');
  if (query.from && query.to) checkReportSpan(query.from, query.to);
  return {from: query.from ?? null, to: query.to ?? null};
}
export async function inventoryReport(repo: TenantRepository, now: Date): Promise<InventoryReport> {
  return inventorySnapshot((await repo.inventoryReportRows()).map(v => inventoryRow(v, now)));
}
export function inventoryRow(vehicle: Vehicle, now: Date) {
  const v = view(vehicle, now);
  const bucket = agingBuckets[v.agingDays <= 30 ? 0 : v.agingDays <= 60 ? 1 : v.agingDays <= 90 ? 2 : 3];
  return {stockNumber: v.stockNumber, vehicle: [description(v), v.trim].filter(Boolean).join(' '), status: v.status, dateStocked: v.dateStocked, agingDays: v.agingDays, bucket, listPrice: v.listPrice, cost: v.cost, reconTotal: v.reconTotal, totalCost: v.cost + v.reconTotal};
}
export function inventorySnapshot(rows: InventoryReport['rows']): InventoryReport {
  rows.sort((a, b) => b.agingDays - a.agingDays || a.stockNumber.localeCompare(b.stockNumber));
  return {rows, buckets: agingBuckets.map(bucket => ({bucket, count: rows.filter(r => r.bucket === bucket).length, totalCost: rows.filter(r => r.bucket === bucket).reduce((sum, r) => sum + r.totalCost, 0)})),
    totals: {count: rows.length, totalCost: rows.reduce((sum, r) => sum + r.totalCost, 0), totalListPrice: rows.reduce((sum, r) => sum + r.listPrice, 0)}};
}
export async function salesReport(repo: TenantRepository, range: ReturnType<typeof dateRange>): Promise<SalesReport> {
  // Explicit ranges keep the 366-day cap (dateRange enforces it at the routes;
  // direct callers get the same contract here, before any rows are read).
  if (range.from && range.to) checkReportSpan(range.from, range.to);
  return summarizeSales(await repo.salesReportRows(range), range);
}
export function summarizeSales({deals, vehicles, customers}: Awaited<ReturnType<TenantRepository['salesReportRows']>>, range: ReturnType<typeof dateRange>): SalesReport {
  const vehicleMap = new Map(vehicles.map(v => [v.id, v])), customerMap = new Map(customers.map(c => [c.id, c]));
  const rows: SalesReport['rows'] = [];
  for (const deal of deals) {
    const date = soldDate(deal);
    const vehicle = vehicleMap.get(deal.vehicleId), customer = customerMap.get(deal.customerId), pencil = deal.pencils.find(p => p.id === deal.workingPencilId);
    if (!vehicle || !customer || !pencil) throw missing();
    const numbers = pencilMath(pencil, deal.trade, deal, vehicle, pencil.type ?? deal.type);
    rows.push({soldDate: date, dealId: deal.id, buyer: customer.name, vehicle: `${description(vehicle)} (${vehicle.stockNumber})`, price: pencil.price, frontGross: numbers.frontGross, fiGross: numbers.fiGross, fiRetail: numbers.fiRetailTotal,
      cost: vehicle.cost, recon: vehicle.reconCosts.reduce((sum, r) => sum + r.amount, 0), tax: numbers.salesTax, fees: deal.docFee});
  }
  rows.sort((a, b) => a.soldDate.localeCompare(b.soldDate) || a.dealId.localeCompare(b.dealId));
  const totalFrontGross = rows.reduce((sum, r) => sum + r.frontGross, 0);
  // The trend is bounded independently of the rows: explicit ranges are already
  // capped at 366 days by dateRange(), and open ranges aggregate by month once
  // the observed span passes a year instead of rejecting the whole report.
  const first = range.from ?? rows[0]?.soldDate, last = range.to ?? rows.at(-1)?.soldDate;
  let trend: SalesReport['trend'] = [], trendGranularity: SalesReport['trendGranularity'] = 'day';
  if (first && last) {
    if (Date.parse(last) - Date.parse(first) <= (MAX_REPORT_RANGE_DAYS - 1) * DAY_MS) {
      const counts = new Map<string, number>();
      for (const row of rows) counts.set(row.soldDate, (counts.get(row.soldDate) ?? 0) + 1);
      for (let day = Date.parse(first); day <= Date.parse(last); day += DAY_MS) {
        const date = new Date(day).toISOString().slice(0, 10);
        if (!counts.has(date)) counts.set(date, 0);
      }
      trend = [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([date, count]) => ({date, count}));
    } else {
      trendGranularity = 'month';
      const counts = new Map<string, number>();
      for (const row of rows) { const month = row.soldDate.slice(0, 7); counts.set(month, (counts.get(month) ?? 0) + 1); }
      const [startYear, startMonth] = first.slice(0, 7).split('-').map(Number), [endYear, endMonth] = last.slice(0, 7).split('-').map(Number);
      // Zero-fill the months in between, unless the span is so large that only observed months keep the output bounded.
      if ((endYear - startYear) * 12 + endMonth - startMonth < 1200) {
        for (let year = startYear, month = startMonth; year < endYear || (year === endYear && month <= endMonth);) {
          const key = `${year}-${String(month).padStart(2, '0')}`;
          if (!counts.has(key)) counts.set(key, 0);
          if (++month > 12) { month = 1; year++; }
        }
      }
      trend = [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([month, count]) => ({date: `${month}-01`, count}));
    }
  }
  return {...range, rows, trend, trendGranularity, totals: {dealsSold: rows.length, totalFrontGross, totalFiGross: rows.reduce((sum, r) => sum + r.fiGross, 0), averageGross: rows.length ? Math.round(totalFrontGross / rows.length) : 0}};
}
export async function leadReport(repo: TenantRepository): Promise<LeadReport> {
  return repo.leadSummary();
}
export function inventoryCsv(data: InventoryReport): string {
  return toCsv([['stockNumber', 'vehicle', 'status', 'dateStocked', 'agingDays', 'bucket', 'listPrice', 'cost', 'reconTotal', 'totalCost'], ...data.rows.map(r => [r.stockNumber, r.vehicle, r.status, r.dateStocked, String(r.agingDays), r.bucket, ...[r.listPrice, r.cost, r.reconTotal, r.totalCost].map(dollars)])]);
}
export function salesCsv(data: SalesReport, accounting = false): string {
  return toCsv(accounting ? [['date', 'deal', 'buyer', 'vehicle', 'price', 'cost', 'recon', 'tax', 'fees', 'gross', 'fiGross'], ...data.rows.map(r => [r.soldDate, r.dealId, r.buyer, r.vehicle, ...[r.price, r.cost, r.recon, r.tax, r.fees, r.frontGross, r.fiGross].map(dollars)])]
    : [['soldDate', 'dealId', 'buyer', 'vehicle', 'price', 'frontGross', 'fiGross'], ...data.rows.map(r => [r.soldDate, r.dealId, r.buyer, r.vehicle, dollars(r.price), dollars(r.frontGross), dollars(r.fiGross)])]);
}
export function leadCsv(data: LeadReport): string {
  return toCsv([['dimension', 'value', 'count'], ...data.byStage.map(r => ['stage', r.stage, String(r.count)]), ...data.bySource.map(r => ['source', r.source, String(r.count)]), ['total', 'all', String(data.total)]]);
}
export async function reports(request: ApiRequest, repo: TenantRepository, now: Date, track: Track = async () => {}) {
  const match = /^\/reports\/(analytics|overview|inventory|sales|leads|accounting|fixed-ops)(\.csv)?$/.exec(request.path.replace(/\/$/, ''));
  if (!match || (match[1] === 'accounting' && !match[2])) throw missing();
  if (request.method.toUpperCase() !== 'GET') throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
  const name = match[1], csv = Boolean(match[2]);
  const exported = async (filename: string, body: string) => {
    const result = csvResponse(filename, body);
    try { await track({event: 'report_exported', report: name === 'inventory' ? 'aging' : name === 'leads' ? 'pipeline' : name as 'sales' | 'accounting'}); } catch { /* Export remains usable. */ }
    return result;
  };
  if (name === 'analytics') { if (csv) throw missing(); onlyKeys(request.query ?? {}, []); return response(200, {data: await lotAnalytics(repo, now)}); }
  if (name === 'overview') { if (csv) throw missing(); return response(200, {data: await overviewReport(repo, now, dateRange(request.query))}); }
  if (name === 'fixed-ops') { if (csv) throw missing(); return response(200, {data:await fixedOpsReport(repo, dateRange(request.query))}); }
  if (name === 'sales' || name === 'accounting') {
    const data = await salesReport(repo, dateRange(request.query));
    return csv ? await exported(`${name}.csv`, salesCsv(data, name === 'accounting')) : response(200, {data});
  }
  onlyKeys(request.query ?? {}, []);
  if (name === 'inventory') { const data = await inventoryReport(repo, now); return csv ? await exported('inventory.csv', inventoryCsv(data)) : response(200, {data}); }
  const data = await leadReport(repo); return csv ? await exported('lead-pipeline.csv', leadCsv(data)) : response(200, {data});
}

export async function fixedOpsReport(repo: TenantRepository, range: ReturnType<typeof dateRange>): Promise<FixedOpsReport> {
  // Operational basis: currently finalized ROs and counter sales by creation date; current catalog costs, free-text cost zero.
  const inRange = (r: {createdAt:string}) => (!range.from || r.createdAt.slice(0,10) >= range.from) && (!range.to || r.createdAt.slice(0,10) <= range.to);
  const ros = (await repo.crmList('repair-order')).filter(r => ['completed','picked-up'].includes(r.status) && inRange(r));
  const sales = (await repo.crmList('parts-sale')).filter(inRange);
  let laborCents = 0, partsCents = 0, partsCostCents = 0;
  for (const ro of ros) { const t = repairOrderTotals(ro.lineItems); laborCents += t.laborCents; partsCents += t.partsCents; partsCostCents += await stockedCost(repo, ro); }
  for (const sale of sales) { const part = await repo.crmGet('part',sale.partId); if (!part) throw missing(); partsCostCents += sale.quantity * part.costCents; }
  const counterTotalCents = sales.reduce((s,r) => s+r.totalCents,0);
  return {...range, roCount:ros.length, laborCents, partsCents, roTotalCents:laborCents+partsCents, counterSaleCount:sales.length, counterTotalCents, partsCostCents, laborGrossCents:laborCents, partsGrossCents:partsCents+counterTotalCents-partsCostCents};
}

export async function overviewReport(repo: TenantRepository, now: Date, range: ReturnType<typeof dateRange>): Promise<OverviewReport> {
  const section = async <T>(load: () => Promise<T>): Promise<OverviewSection<T>> => {
    try { return {status: 'fulfilled', value: await load()}; }
    catch { return {status: 'rejected', reason: 'The report could not be loaded. Please retry.'}; }
  };
  const [inventory, sales, leads] = await Promise.all([
    section(async () => { const {totals, buckets} = await inventoryReport(repo, now); return {totals, buckets}; }),
    section(async () => { const {totals, trend, trendGranularity, from, to} = await salesReport(repo, range); return {totals, trend, trendGranularity, from, to}; }),
    section(async () => { const {byStage, total} = await leadReport(repo); return {byStage, total}; }),
  ]);
  return {inventory, sales, leads};
}
