import { websiteRoute } from './website';
import { fetchAllVehicles } from './vehicles.js';
import { mountSharePanel } from './retail';
import { leaseSummary } from './lease';
import { menuHtml } from './fi';
import { track } from './analytics';
import { defaultLeaseTerms, residualFromPercent, residualPercentFromAmount, moneyFactorToAprBps, dealStatuses, pencilMath, paymentGrid, type FiProduct, type Customer, type DealView, type LeadView, type Pencil, type ReconTemplate, type TaxSettings, type Vehicle, type WorkspaceSettings } from '@freedms/shared';
import { cents, currency, escapeHtml as e } from './format';
export interface UI { api: <T>(path: string, method?: string, body?: unknown) => Promise<T>; shell: (content: string) => void; flash: (error: unknown) => void; current: () => boolean; refresh: () => void; admin: boolean }
const input = (label: string, name: string, value: unknown, attrs = '') => `<label>${label}<input name="${name}" value="${e(value)}" ${attrs}></label>`;
const amount = (label: string, name: string, value: number) => input(`${label} (USD)`, name, (value / 100).toFixed(2), 'type="number" min="0" max="100000000" step="0.01" required');
const options = (values: readonly string[], selected: string) => values.map(v => `<option ${v === selected ? 'selected' : ''}>${e(v)}</option>`).join('');
const select = (label: string, name: string, html: string) => `<label>${label}<select name="${name}">${html}</select></label>`;
const title = (v: Vehicle) => `${v.year} ${v.make} ${v.model} · ${v.stockNumber}`;
let filter = '';
export async function dealsRoute(parts: string[], ui: UI): Promise<void> {
  ui.shell('<p>Loading deals…</p>');
  if (parts[1] === 'settings') { if (parts[2] === 'website') await websiteRoute(ui); else await settings(ui); return; }
  if (parts[1] === 'new') { await startDeal(parts, ui); return; }
  if (parts[1]) { const d = await ui.api<DealView>(`/deals/${encodeURIComponent(parts[1])}`); const products = await ui.api<FiProduct[]>('/fi-products'); if (ui.current()) worksheet(d, ui, products); return; }
  const deals = await ui.api<DealView[]>(`/deals?${new URLSearchParams({status: filter})}`); if (!ui.current()) return;
  ui.shell(`<div class="heading"><div><p class="eyebrow">THE PENCIL</p><h1>Deals</h1><p class="muted">Work the numbers, compare options, and close the sale.</p></div><div class="form-actions">${ui.admin ? '<a class="button" href="#/deals/settings">Workspace settings</a>' : ''}<a class="button primary" href="#/deals/new">Start deal</a></div></div><form id="deal-filter" class="filters">${select('Status', 'status', '<option value="">All statuses</option>' + options(dealStatuses, filter))}<button>Filter</button></form>${deals.length ? `<div class="table-wrap"><table><thead><tr><th>Buyer</th><th>Vehicle</th><th>Type</th><th>Status</th><th>Monthly payment</th></tr></thead><tbody>${deals.map(d => { const p = d.pencils.find(p => p.id === d.workingPencilId)!; return `<tr><td><a class="vehicle-link" href="#/deals/${d.id}">${e(d.customer.name)}</a></td><td>${e(title(d.vehicle))}</td><td>${e(d.type)}</td><td><span class="badge">${e(d.status)}</span></td><td>${d.type === 'cash' ? 'Cash deal' : currency(pencilMath(p, d.trade, d, d.vehicle, p.type ?? d.type).payment)}</td></tr>`; }).join('')}</tbody></table></div>` : `<div class="empty"><div class="empty-icon" aria-hidden="true">◇</div><h2>${filter ? 'No matching deals' : 'Your first deal starts here'}</h2><p>Choose a stocked vehicle and a customer to start a cash, finance, or lease pencil.</p><a class="button primary" href="#/deals/new">Start deal</a></div>`}`);
  document.querySelector<HTMLFormElement>('#deal-filter')!.addEventListener('submit', event => { event.preventDefault(); filter = String(new FormData(event.currentTarget as HTMLFormElement).get('status')); ui.refresh(); });
}
async function startDeal(parts: string[], ui: UI) {
  const [vehicles, customers, lead] = await Promise.all([fetchAllVehicles<Vehicle>(ui.api), ui.api<Customer[]>('/customers'), parts[2] === 'lead' && parts[3] ? ui.api<LeadView>(`/leads/${encodeURIComponent(parts[3])}`) : Promise.resolve(null)]); if (!ui.current()) return;
  const available = vehicles.filter(v => v.status !== 'sold');
  const selected = lead?.vehicleId ?? (parts[2] === 'vehicle' ? parts[3] : '');
  ui.shell(`<a class="back" href="#/deals">← Deals</a><h1>Start deal</h1>${!available.length || !customers.length ? `<section class="empty"><h2>${!available.length ? 'Add a vehicle to get started' : 'Add a buyer to get started'}</h2><p>A deal needs an unsold inventory vehicle and a customer.</p><a class="button" href="#/new">Add vehicle</a> <a class="button" href="#/leads/new">Add customer / lead</a></section>` : `<form id="start-deal" class="card"><div class="form-grid">${select('Vehicle', 'vehicleId', available.map(v => `<option value="${v.id}" ${selected === v.id ? 'selected' : ''}>${e(title(v))}</option>`).join(''))}${select('Buyer', 'customerId', (lead ? customers.filter(c => c.id === lead.customerId) : customers).map(c => `<option value="${c.id}">${e(c.name)}</option>`).join(''))}${select('Deal type', 'type', options(['cash', 'finance', 'lease'], 'finance'))}</div>${lead ? `<p>Originating lead: <a href="#/leads/${lead.id}">${e(lead.customer.name)}</a></p>` : ''}<button class="primary">Start worksheet</button></form>`}`);
  document.querySelector<HTMLFormElement>('#start-deal')?.addEventListener('submit', async event => {
    event.preventDefault(); const form = event.currentTarget as HTMLFormElement; const button = form.querySelector('button')!; button.disabled = true;
    try { const d = await ui.api<DealView>('/deals', 'POST', {...Object.fromEntries(new FormData(form)), leadId: lead?.id ?? null}); if (ui.current()) location.hash = `#/deals/${d.id}`; }
    catch (error) { if (ui.current()) ui.flash(error); button.disabled = false; }
  });
}
async function settings(ui: UI) {
  if (!ui.admin) { ui.shell('<h1>Workspace settings</h1><p>Only administrators can change workspace settings.</p>'); return; }
  const s = await ui.api<TaxSettings & {version: number; commissionRateBps?: number; shareExpiryDays: number; offlineCaptureEnabled?: boolean}>('/settings'); if (!ui.current()) return;
  const template = await ui.api<ReconTemplate>('/settings/recon-template'); if (!ui.current()) return;
  ui.shell(`<a class="back" href="#/deals">← Deals</a><h1>Workspace settings</h1><a class="button" href="#/deals/settings/website">Website</a><p class="muted">Defaults apply to new deals. Existing deals retain their tax rule and doc fee.</p><form id="settings" class="card"><div class="form-grid">${input('Share link expiry (days)', 'shareExpiryDays', s.shareExpiryDays, 'type="number" min="1" max="90" step="1" required')}${input('Sales tax (%)', 'taxRate', (s.taxRateBps / 100).toFixed(2), 'type="number" min="0" max="100" step="0.01" required')}${amount('Default doc fee', 'docFee', s.docFee)}${input('Commission (% of front gross)', 'commissionRate', ((s.commissionRateBps ?? 0) / 100).toFixed(2), 'type="number" min="0" max="100" step="0.01" required')}</div><label class="check"><input type="checkbox" name="difference" ${s.taxTradeDifference ? 'checked' : ''}> Tax price minus trade allowance</label><p class="muted">Tax applies to selling price, or price minus trade allowance (minimum zero). Doc fees and payoff are excluded from the taxable base.</p><label class="check"><input type="checkbox" name="offlineCaptureEnabled" ${s.offlineCaptureEnabled !== false ? 'checked' : ''}> Allow offline capture</label><button class="primary">Save settings</button><p id="settings-saved" role="status"></p></form><form id="recon-template" class="card"><h2>Reconditioning steps</h2><p class="muted">The pipeline copied onto a car when recon starts. Changes apply to cars that start recon afterwards; a car already in recon keeps the steps it started with.</p><div id="recon-template-steps">${template.steps.map(name => `<label>Step<input name="reconStepName" value="${e(name)}" required maxlength="60"></label>`).join('')}</div><div class="form-actions"><button type="button" id="recon-template-add">+ Add step</button><button class="primary">Save steps</button></div><p id="recon-template-saved" role="status"></p></form>`);
  document.querySelector('#recon-template-add')!.addEventListener('click', () => {
    const label = document.createElement('label'); label.textContent = 'Step';
    const field = document.createElement('input'); field.name = 'reconStepName'; field.required = true; field.maxLength = 60;
    label.append(field); document.querySelector('#recon-template-steps')!.append(label); field.focus();
  });
  document.querySelector<HTMLFormElement>('#recon-template')!.addEventListener('submit', async event => {
    event.preventDefault(); const form = event.currentTarget as HTMLFormElement, button = form.querySelector<HTMLButtonElement>('button.primary')!; button.disabled = true;
    try { const steps = [...form.querySelectorAll<HTMLInputElement>('[name=reconStepName]')].map(field => field.value.trim()).filter(Boolean); const saved = await ui.api<ReconTemplate>('/settings/recon-template', 'PUT', {version: template.version, steps}); template.version = saved.version; template.steps = saved.steps; if (ui.current()) document.querySelector('#recon-template-saved')!.textContent = 'Recon steps saved. They apply to the next car that starts recon.'; }
    catch (error) { if (ui.current()) ui.flash(error); } finally { button.disabled = false; }
  });
  document.querySelector<HTMLFormElement>('#settings')!.addEventListener('submit', async event => {
    event.preventDefault(); const form = event.currentTarget as HTMLFormElement, data = new FormData(form), button = form.querySelector('button')!; button.disabled = true;
    try { const saved = await ui.api<WorkspaceSettings>('/settings', 'PUT', {version: s.version, offlineCaptureEnabled: data.has('offlineCaptureEnabled'), shareExpiryDays: Number(data.get('shareExpiryDays')), commissionRateBps: cents(String(data.get('commissionRate'))), taxRateBps: cents(String(data.get('taxRate'))), taxTradeDifference: data.has('difference'), docFee: cents(String(data.get('docFee')))}); s.version = saved.version; if (ui.current()) document.dispatchEvent(new CustomEvent('offline-capture-setting', {detail: saved.offlineCaptureEnabled !== false})); if (ui.current()) document.querySelector('#settings-saved')!.textContent = 'Settings saved. Commission rate applies to all sold deals. Tax and fee defaults apply to new deals.'; }
    catch (error) { if (ui.current()) ui.flash(error); } finally { button.disabled = false; }
  });
}
function worksheet(original: DealView, ui: UI, products: FiProduct[]) {
  let d = structuredClone(original); const closed = d.status === 'sold' || d.status === 'dead';
  const working = () => d.pencils.find(p => p.id === d.workingPencilId)!;
  const p = working(), t = d.trade;
  ui.shell(`<a class="back" href="#/deals">← Deals</a><div class="heading"><div><p class="eyebrow">DEAL WORKSHEET</p><h1>${e(d.customer.name)}</h1><p>${e(title(d.vehicle))}</p></div><div>${['approved', 'sold'].includes(d.status) ? `<a class="button" href="#/deals/${e(d.id)}/jacket">Deal jacket</a> ` : ''}<a class="button" href="#/deals/${e(d.id)}/compliance">Compliance</a> <a class="button" href="#/deals/${e(d.id)}/credit">Credit application</a> <a class="button" href="#/accounting/deals/${e(d.id)}">Accounting pack</a> <span class="badge">${e(d.status)}</span></div></div><section class="card"><h2>Vehicle & buyer</h2><p><a href="#/vehicles/${d.vehicleId}">${e(title(d.vehicle))}</a> · ${e(d.customer.name)} ${d.leadId ? `· <a href="#/leads/${d.leadId}">Originating lead</a>` : ''}</p><p class="muted">Vehicle cost ${currency(d.vehicle.cost)} · Recon ${currency(d.vehicle.reconCosts.reduce((s, r) => s + r.amount, 0))}</p></section><form id="worksheet"><fieldset ${closed ? 'disabled' : ''}><section class="card"><h2>Trade-in</h2><label class="check"><input name="hasTrade" type="checkbox" ${t ? 'checked' : ''}> Include a trade-in</label><div id="trade-fields" class="form-grid" ${t ? '' : 'hidden'}>${input('Year', 'year', t?.year ?? '', 'maxlength="20"')}${input('Make', 'make', t?.make ?? '', 'maxlength="120"')}${input('Model', 'model', t?.model ?? '', 'maxlength="120"')}${input('VIN (free text)', 'vin', t?.vin ?? '', 'maxlength="100"')}${amount('Allowance', 'allowance', t?.allowance ?? 0)}${amount('Payoff', 'payoff', t?.payoff ?? 0)}${amount('Actual cash value', 'actualCashValue', t?.actualCashValue ?? 0)}</div></section><section class="card"><h2>Numbers</h2><div class="form-grid">${select('Deal type', 'type', options(['cash', 'finance', 'lease'], d.type))}${input('Pencil name', 'name', p.name, 'required maxlength="80"')}${amount('Selling price', 'price', p.price)}${amount('Cash down payment', 'down', p.down)}${amount('Dealer doc fee', 'docFee', d.docFee)}<span id="apr-field">${input('APR (%)', 'apr', (p.aprBps / 100).toFixed(2), 'type="number" min="0" max="100" step="0.01" required')}</span><p id="equivalent-apr"></p>${input('Term (months)', 'term', p.term, 'type="number" min="1" max="120" step="1" required')}</div><p class="muted" id="tax-rule"></p></section><section class="card" id="lease-terms"><h2>Lease terms</h2><div class="form-grid">${amount('MSRP', 'msrp', p.lease?.msrp ?? d.vehicle.listPrice)}${input('Money factor (6 decimal places)', 'moneyFactor', ((p.lease?.moneyFactorMicro ?? 0) / 1000000).toFixed(6), 'type="text" inputmode="decimal" required')}${select('Residual mode', 'residualMode', '<option value="percent">Percent of MSRP</option><option value="amount" selected>Amount</option>')}${input('Residual value (% or USD)', 'residualValue', ((p.lease?.residualAmount ?? 0) / 100).toFixed(2), 'type="number" min="0" step="0.01" required')}${amount('Acquisition fee', 'acquisitionFee', p.lease?.acquisitionFee ?? 0)}${amount('Security deposit', 'securityDeposit', p.lease?.securityDeposit ?? 0)}${input('Miles per year', 'milesPerYear', p.lease?.milesPerYear ?? 12000, 'type="number" min="0" max="100000" step="1" required')}</div></section><section class="card"><h2>F&I menu</h2><p>Accept or decline each presented product. Choices save with this pencil.</p><div id="fi-menu"></div></section></fieldset><section class="card"><h2>Worksheet totals</h2><div id="totals" aria-live="polite"></div></section><section class="card"><h2>Payment grid</h2><p class="muted">Computed from the current draft. Each column changes cash down; each row changes term.</p><div id="payment-grid"></div></section><section class="card"><h2>Saved pencils</h2><p>One working pencil drives the worksheet. Trade, fees, and tax are shared across scenarios.</p><p id="draft-status" class="muted" role="status">${closed ? 'Closed deal · read only' : 'All changes saved'}</p><div id="pencil-comparison" class="table-wrap"></div>${closed ? '' : '<button type="submit" name="action" value="copy">Save as new pencil</button>'}</section>${closed ? '' : `<div class="form-actions"><button class="primary" type="submit" name="action" value="save">Save worksheet</button>${d.status === 'working' ? '<button type="submit" name="action" value="approved">Save & approve</button>' : '<button type="submit" name="action" value="sold">Save & mark sold</button>'}<button type="submit" name="action" value="dead">Save & mark dead</button></div>`}</form><section class="card"><h2>Status history</h2><ol class="timeline">${d.history.map(h => `<li><strong>${e(h.status)}</strong><small>${e(new Date(h.timestamp).toLocaleString())} · ${e(h.actorId)}</small></li>`).join('')}</ol></section><section class="card"><h2>Share with buyer</h2><div id="share-panel"></div></section>`);
  void mountSharePanel(ui, d.id, d.status);
  const form = document.querySelector<HTMLFormElement>('#worksheet')!;
  const control = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
  const val = (name: string) => control(name).value;
  const tradeVisibility = () => { const enabled = control('hasTrade').checked; document.querySelector<HTMLElement>('#trade-fields')!.hidden = !enabled; for (const name of ['year', 'make', 'model']) control(name).required = enabled; };
  const leaseVisibility = () => {
    const lease = val('type') === 'lease';
    document.querySelector<HTMLElement>('#lease-terms')!.hidden = !lease;
    document.querySelector<HTMLElement>('#apr-field')!.hidden = lease;
    control('apr').disabled = closed || lease;
    for (const name of ['msrp', 'moneyFactor', 'residualMode', 'residualValue', 'acquisitionFee', 'securityDeposit', 'milesPerYear']) control(name).disabled = closed || !lease;
    document.querySelector('#tax-rule')!.textContent = lease ? `Payment-based tax: ${(d.taxRateBps / 100).toFixed(2)}% of each monthly payment. Trade equity reduces capitalized cost.` : `Tax rule: ${(d.taxRateBps / 100).toFixed(2)}% of ${d.taxTradeDifference ? 'price minus trade allowance, minimum zero' : 'selling price'}. Fees and payoff are excluded. APR and term apply to finance deals.`;
  };
  tradeVisibility(); leaseVisibility();
  const read = () => {
    const pencil: Pencil = {...working(), type: val('type') as Pencil['type'], name: val('name').trim(), price: cents(val('price')), down: cents(val('down')), term: Number(val('term')), aprBps: cents(val('apr'))};
    if (val('type') === 'lease') {
      if (!/^(?:0|0?\.\d{1,6})$/.test(val('moneyFactor'))) throw new Error('Enter a money factor with at most six decimal places.');
      const moneyFactorMicro = Math.round(Number(val('moneyFactor')) * 1000000), msrp = cents(val('msrp'));
      const residualAmount = val('residualMode') === 'percent' ? residualFromPercent(msrp, cents(val('residualValue'))) : cents(val('residualValue'));
      pencil.lease = {msrp, moneyFactorMicro, residualAmount, residualPercentBps: val('residualMode') === 'percent' ? cents(val('residualValue')) : residualPercentFromAmount(msrp, residualAmount), acquisitionFee: cents(val('acquisitionFee')), securityDeposit: cents(val('securityDeposit')), milesPerYear: Number(val('milesPerYear'))};
      pencil.aprBps = moneyFactorToAprBps(moneyFactorMicro);
    } else pencil.lease = null;
    const trade = control('hasTrade').checked ? {year: val('year'), make: val('make'), model: val('model'), vin: val('vin'), allowance: cents(val('allowance')), payoff: cents(val('payoff')), actualCashValue: cents(val('actualCashValue'))} : null;
    const next = {...d, type: val('type') as DealView['type'], docFee: cents(val('docFee')), trade, pencils: d.pencils.map(p => p.id === pencil.id ? pencil : p)};
    // Validate before replacing the draft, even for cash deals.
    if (!Number.isInteger(pencil.term) || pencil.term < 1 || pencil.term > 120 || pencil.aprBps > 10000) throw new Error('Enter a term of 1–120 months and APR of 0–100%.');
    for (const p of next.pencils) pencilMath(p, trade, next, next.vehicle, p.type); d = next;
  };
  let gridTracked = false;
  const render = () => {
    const p = working(), m = pencilMath(p, d.trade, d, d.vehicle, p.type ?? d.type);
    leaseVisibility();
    document.querySelector('#equivalent-apr')!.textContent = m.lease ? `Equivalent APR ${(m.lease.aprBpsEquivalent / 100).toFixed(2)}% from money factor` : '';
    document.querySelector('#fi-menu')!.innerHTML = menuHtml(products, p.fiSelections);
    const rows: [string, number][] = [['Taxable base', m.taxableBase], ['Sales tax', m.salesTax], ['Trade net equity', m.netEquity], ['Trade overallowance', m.tradeOverallowance], ['Front gross', m.frontGross], ['F&I retail total', m.fiRetailTotal], ['F&I gross', m.fiGross], ...(d.type === 'finance' ? [['Amount financed', m.amountFinanced], ['Monthly payment', m.payment], ['Total of payments', m.totalPayments], ['Finance charge', m.financeCharge]] as [string, number][] : [['Remaining cash due', m.cashDue]] as [string, number][]), ['Total cost (price + fees + tax + F&I + finance charge)', m.totalCost], ['Credit due for excess down / equity', m.creditDue]];
    document.querySelector('#totals')!.innerHTML = m.lease ? leaseSummary(p, d, m) : `<div class="metrics pencil-totals">${rows.map(([name, value]) => `<div><span>${name}</span><strong>${currency(value)}</strong></div>`).join('')}</div><p class="muted">Total of payments = rounded monthly payment × term. This is an equal-payment estimate; a lender's final payment may differ. Total cost is before cash down and trade equity.</p>`;
    const grid = d.type === 'finance' ? paymentGrid(p, d.trade, d, d.vehicle) : [];
    document.querySelector('#payment-grid')!.innerHTML = d.type !== 'finance' ? '<p class="muted">Payment grid applies to finance deals</p>' : `<div class="table-wrap"><table><thead><tr><th>Term / cash down</th>${grid[0].options.map(o => `<th>${currency(o.down)}</th>`).join('')}</tr></thead><tbody>${grid.map(row => `<tr><th>${row.term} months</th>${row.options.map(o => `<td>${currency(o.payment)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
    if (d.type === 'finance' && !gridTracked) { gridTracked = true; void track(ui.api, {event: 'pencil_grid_viewed'}); }
    document.querySelector('#pencil-comparison')!.innerHTML = `<table><thead><tr><th>Scenario</th>${d.pencils.map(p => `<th>${e(p.name)}${p.id === d.workingPencilId ? ' · Working' : ''}</th>`).join('')}</tr></thead><tbody>${(['price', 'down', 'term', 'aprBps'] as const).map(key => `<tr><th>${{price: 'Selling price', down: 'Cash down', term: 'Months', aprBps: 'APR'}[key]}</th>${d.pencils.map(p => `<td>${key === 'term' ? p.term : key === 'aprBps' ? `${(p.aprBps / 100).toFixed(2)}%` : currency(p[key])}</td>`).join('')}</tr>`).join('')}<tr><th>${d.pencils.every(p => p.type === 'cash') ? 'Remaining cash due' : d.pencils.every(p => p.type !== 'cash') ? 'Monthly payment' : 'Monthly payment / cash due'}</th>${d.pencils.map(p => { const m = pencilMath(p, d.trade, d, d.vehicle, p.type ?? d.type); return `<td>${currency(p.type !== 'cash' ? m.payment : m.cashDue)}</td>`; }).join('')}</tr>${d.pencils.some(p => p.type === 'lease') ? `<tr><th>Residual</th>${d.pencils.map(p => `<td>${p.type === 'lease' ? `${currency(p.lease!.residualAmount)} (${(p.lease!.residualPercentBps / 100).toFixed(2)}%)` : '—'}</td>`).join('')}</tr><tr><th>Money factor</th>${d.pencils.map(p => `<td>${p.type === 'lease' ? (p.lease!.moneyFactorMicro / 1000000).toFixed(6) : '—'}</td>`).join('')}</tr>` : ''}<tr><th>F&I gross</th>${d.pencils.map(p => `<td>${currency(pencilMath(p, d.trade, d, d.vehicle, p.type ?? d.type).fiGross)}</td>`).join('')}</tr>${closed ? '' : `<tr><th>Working pencil</th>${d.pencils.map(p => `<td><button type="button" data-pencil="${e(p.id)}" ${p.id === d.workingPencilId ? 'disabled' : ''}>Use pencil</button></td>`).join('')}</tr>`}</tbody></table>`;
  };
  const invalid = (error: unknown) => { document.querySelector('#totals')!.textContent = error instanceof Error ? error.message : 'Enter valid numbers.'; document.querySelector('#payment-grid')!.textContent = 'Enter valid numbers to calculate payments.'; document.querySelector('#pencil-comparison')!.textContent = 'Enter valid numbers to compare pencils.'; };
  document.querySelector('#fi-menu')!.addEventListener('click', event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-product]'); if (!button || closed) return;
    try {
      read(); const p = working(), id = button.dataset.product!, status = button.dataset.status!;
      const source = p.fiSelections.find(s => s.productId === id) ?? original.pencils.find(saved => saved.id === p.id)?.fiSelections.find(s => s.productId === id) ?? products.find(p => p.id === id)!;
      const selections = p.fiSelections.filter(s => s.productId !== id);
      if (status !== 'undecided') { const {name, category, cost, retailPrice, termNotes} = source; selections.push({productId: id, name, category, cost, retailPrice, termNotes, status: status as 'accepted' | 'declined'}); }
      const next = {...p, fiSelections: selections}; pencilMath(next, d.trade, d, d.vehicle, p.type ?? d.type);
      d.pencils = d.pencils.map(p => p.id === next.id ? next : p); render(); document.querySelector('#draft-status')!.textContent = 'Unsaved menu changes';
    } catch (error) { invalid(error); }
  });
  form.addEventListener('input', event => { if ((event.target as HTMLInputElement).name === 'residualMode') return; tradeVisibility(); leaseVisibility(); document.querySelector('#draft-status')!.textContent = 'Unsaved changes · totals reflect this draft'; try { read(); render(); } catch (error) { invalid(error); } });
  const syncLease = (p: Pencil) => {
    const l = p.lease ?? defaultLeaseTerms(d.vehicle.listPrice);
    for (const key of ['msrp', 'acquisitionFee', 'securityDeposit'] as const) control(key).value = (l[key] / 100).toFixed(2);
    control('moneyFactor').value = (l.moneyFactorMicro / 1000000).toFixed(6);
    control('milesPerYear').value = String(l.milesPerYear);
    control('residualMode').value = 'amount'; control('residualValue').value = (l.residualAmount / 100).toFixed(2);
  };
  control('residualMode').addEventListener('change', () => {
    const l = working().lease;
    if (l) control('residualValue').value = ((val('residualMode') === 'percent' ? l.residualPercentBps : l.residualAmount) / 100).toFixed(2);
    try { read(); render(); } catch (error) { invalid(error); }
  });
  document.querySelector('#pencil-comparison')!.addEventListener('click', event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-pencil]'); if (!button || closed) return;
    try { read(); d.workingPencilId = button.dataset.pencil!; const p = working(); d.type = p.type; control('type').value = p.type; for (const key of ['name', 'price', 'down', 'term', 'apr'] as const) control(key).value = key === 'apr' ? (p.aprBps / 100).toFixed(2) : key === 'price' || key === 'down' ? (p[key] / 100).toFixed(2) : String(p[key]); syncLease(p); render(); document.querySelector('#draft-status')!.textContent = 'Unsaved working pencil selection'; } catch (error) { invalid(error); }
  });
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (closed) return;
    const action = (event.submitter as HTMLButtonElement | null)?.value ?? 'save';
    const buttons = [...form.querySelectorAll<HTMLButtonElement>('button')]; buttons.forEach(b => b.disabled = true);
    try {
      read(); let pencils = d.pencils, workingPencilId = d.workingPencilId;
      if (action === 'copy') { const copy = {...structuredClone(working()), sourcePencilId: working().id, id: crypto.randomUUID(), name: `${working().name.slice(0, 73)} (copy)`}; pencils = [...pencils.map(p => p.id === d.workingPencilId ? structuredClone(original.pencils.find(saved => saved.id === p.id)!) : p), copy]; workingPencilId = copy.id; }
      const saved = await ui.api<DealView>(`/deals/${d.id}`, 'PUT', {version: original.version, type: d.type, trade: d.trade, docFee: d.docFee, pencils: pencils.map(p => ({...p, lease: p.lease ? {...p.lease, ...(residualFromPercent(p.lease.msrp, p.lease.residualPercentBps) === p.lease.residualAmount ? {residualAmount: null} : {residualPercentBps: null})} : null, fiSelections: p.fiSelections.map(({productId, status}) => ({productId, status}))})), workingPencilId, status: ['approved', 'sold', 'dead'].includes(action) ? action : d.status});
      if (ui.current()) worksheet(saved, ui, products);
    } catch (error) { if (ui.current()) { ui.flash(error); buttons.forEach(b => b.disabled = false); } }
  });
  render();
}
