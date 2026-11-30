import type {AgingAction, LotAnalytics, OverviewSection} from '@freedms/shared';
import type {TenantRepository} from './repository.js';
import {inventoryRow, inventorySnapshot, summarizeSales} from './reports.js';

const day = 86_400_000;
const iso = (time: number) => new Date(time).toISOString().slice(0, 10);
function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
}
const key = (value: string) => value.trim().toLowerCase();
const family = (make: string, model: string) => JSON.stringify([key(make), key(model)]);
interface Sale {id: string; make: string; model: string; stocked: string; sold: string; days: number; gross: number; price: number}
function summary(rows: Sale[]) {
  return {dealsSold: rows.length, totalFrontGross: rows.reduce((sum, r) => sum + r.gross, 0)};
}
function daily(rows: Sale[]) {
  return Math.round(summary(rows).totalFrontGross / rows.reduce((sum, r) => sum + Math.max(1, r.days), 0));
}
function group<T>(rows: T[], label: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const k = label(row), existing = groups.get(k);
    if (existing) existing.push(row); else groups.set(k, [row]);
  }
  return groups;
}
async function settle<T>(promise: Promise<T>): Promise<OverviewSection<T>> {
  try {return {status: 'fulfilled', value: await promise};}
  catch {return {status: 'rejected', reason: 'The report could not be loaded. Please retry.'};}
}
export async function lotAnalytics(repo: TenantRepository, now: Date): Promise<LotAnalytics> {
  const to = iso(+now), cutoff = (days: number) => iso(Date.parse(to) - (days - 1) * day);
  const range = {from: cutoff(365), to};
  const inventory = repo.inventoryReportRows().then(vehicles => {
    const records = new Map(vehicles.map(v => [inventoryRow(v, now), v]));
    return {vehicles, records, report: inventorySnapshot([...records.keys()])};
  });
  const sales = repo.salesReportRows(range).then(selection => {
    const deals = new Map(selection.deals.map(d => [d.id, d]));
    const vehicles = new Map(selection.vehicles.map(v => [v.id, v]));
    return summarizeSales(selection, range).rows.map(row => {
      const v = vehicles.get(deals.get(row.dealId)!.vehicleId)!;
      return {
        id: v.id, make: v.make, model: v.model, stocked: v.dateStocked, sold: row.soldDate,
        days: Math.max(0, (Date.parse(row.soldDate) - Date.parse(v.dateStocked)) / day), gross: row.frontGross, price: row.price
      };
    });
  });
  const both = Promise.all([inventory, sales]);
  const span = (rows: Sale[]) => rows.length ? (Date.parse(rows.at(-1)!.sold) - Date.parse(rows[0].sold)) / day : 0;
  const [snapshot, metrics, turn, aging, segments] = await Promise.all([
    settle(inventory.then(({report}) => ({...report.totals, buckets: report.buckets}))),
    settle(sales.then(rows => ({
      count: rows.length, span: span(rows), medianDays: rows.length >= 5 ? median(rows.map(r => r.days)) : null,
      grossPerDay: rows.length >= 5 ? daily(rows) : null, last30: summary(rows.filter(r => r.sold >= cutoff(30))), last90: summary(rows.filter(r => r.sold >= cutoff(90)))
    }))),
    settle(both.then(([{vehicles}, rows]) => {
      let total = 0;
      const sold = new Map(rows.map(r => [r.id, r]));
      for (let i = 0; i < 12; i++) {
        const end = iso(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 0));
        total += vehicles.filter(v => v.dateStocked <= end && !sold.has(v.id)).length;
        total += [...sold.values()].filter(r => r.stocked <= end && r.sold > end).length;
      }
      const average = total / 12;
      return {average, rate: rows.length >= 10 && span(rows) >= 180 && average > 0 ? rows.length / average : null};
    })),
    settle(both.then(([{records, report}, sales]) => {
      const families = group(sales, r => family(r.make, r.model));
      const eligible = report.rows.filter(r => r.agingDays >= 61 || (r.status === 'in recon' && r.agingDays >= 30));
      const rows = eligible.slice(0, 50).map((r): AgingAction => {
        const v = records.get(r)!, basis = families.get(family(v.make, v.model)) ?? [];
        const price = basis.length >= 5 ? Math.round(median(basis.map(s => s.price))) : null;
        const kind = v.status === 'in recon' ? 'recon' : price !== null && r.listPrice > price ? 'reprice' : 'review';
        return {
          id: v.id, stockNumber: r.stockNumber, vehicle: r.vehicle, days: r.agingDays, listPrice: r.listPrice, totalCost: r.totalCost,
          kind, suggestedPrice: kind === 'reprice' ? price : null, familySales: basis.length, model: v.model,
          medianDays: basis.length >= 5 ? median(basis.map(s => s.days)) : null,
          reconBasis: v.reconCosts.length ? 'Stocked ' + v.dateStocked + '; recon work recorded.' : 'No recon work recorded.'
        };
      });
      return {rows, total: eligible.length};
    })),
    settle(both.then(([{vehicles}, sales]) => {
      const makes = group(sales, r => key(r.make)), stock = group(vehicles, v => key(v.make));
      let omittedSales = 0, omittedMakes = 0;
      const rows = [];
      for (const [name, basis] of makes) {
        if (basis.length < 3) {omittedSales += basis.length; omittedMakes++; continue;}
        const sold90 = basis.filter(r => r.sold >= cutoff(90)).length, onLot = stock.get(name)?.length ?? 0;
        rows.push({
          make: basis[0].make, count: basis.length, medianDays: basis.length >= 5 ? median(basis.map(r => r.days)) : null,
          averageGross: Math.round(summary(basis).totalFrontGross / basis.length), grossPerDay: daily(basis),
          sold90, onLot, daysSupply: sold90 ? Math.round(onLot * 90 / sold90) : null
        });
      }
      return {rows: rows.sort((a, b) => a.make.localeCompare(b.make)), omittedMakes, omittedSales};
    })),
  ]);
  return {inventory: snapshot, sales: metrics, turn, aging, segments};
}
