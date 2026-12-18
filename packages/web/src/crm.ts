import { bindNoteCapture, captureWork, leadSavedOnPhone, noteCaptureHtml, offlineCaptureEnabled, paint as paintCapture } from './capture-ui';
import type { CaptureTarget } from './capture-queue';
import { openAssistantSkill, askAssistant, assistantIsReady } from './assistant';
import { equityOutreachDraft, declinedWorkOutreachDraft } from './equity-draft';
import { fetchAllVehicles } from './vehicles.js';
import { serviceHistoryHtml } from './service';
import type { RepairOrderView } from '@freedms/shared';
import type { DeclinedWorkEntry, EquityMiningEntry, CustomerTimelineEntry } from '@freedms/shared';
import { bindDraftOutcome } from './quick-entry';
import { quickEntryCard, bindQuickEntry, takeLeadDraft, fillDraft, reviewNote } from './quick-entry';
import { communicationTypes, isOverdue, leadSources, leadStages, type Customer, type CustomerInput, type LeadView, type User, type VehicleView } from '@freedms/shared';
import { escapeHtml as e, currency } from './format';
type Api = <T>(path: string, method?: string, body?: unknown) => Promise<T>;
interface UI { sendOnlineLead: (payload: object) => Promise<{lead: LeadView; duplicateCustomerIds: string[]}>; sendOnlineNote: (target: CaptureTarget, summary: string) => Promise<void>; api: Api; apiEnvelope: <T>(path: string) => Promise<{data: T; total?: number}>; shell: (content: string) => void; flash: (error: unknown) => void; current: () => boolean; refresh: () => void; admin: boolean }
const options = (values: readonly string[], selected = '') => values.map(v => `<option value="${e(v)}" ${selected === v ? 'selected' : ''}>${e(v)}</option>`).join('');
const input = (label: string, name: string, value = '', attrs = '') => `<label>${label}<input name="${name}" value="${e(value)}" ${attrs}></label>`;
const select = (label: string, name: string, content: string) => `<label>${label}<select name="${name}">${content}</select></label>`;
const userOptions = (users: readonly User[], selected: string | null = null) => `<option value="">Unassigned</option>${users.map(u => `<option value="${u.id}" ${u.id === selected ? 'selected' : ''}>${e(u.name)}</option>`).join('')}`;
const vehicleOptions = (vehicles: readonly VehicleView[], selected: string | null = null) => `<option value="">No vehicle selected</option>${vehicles.map(v => `<option value="${v.id}" ${v.id === selected ? 'selected' : ''}>${e(`${v.stockNumber} · ${v.year} ${v.make} ${v.model}`)}</option>`).join('')}`;
function bind(ui: UI, id: string, action: (data: FormData) => Promise<void>) {
  document.querySelector<HTMLFormElement>(`#${id}`)?.addEventListener('submit', async event => {
    event.preventDefault(); const form = event.currentTarget as HTMLFormElement; const button = form.querySelector<HTMLButtonElement>('button[type=submit], button:not([type])')!; button.disabled = true; button.dataset.busy = '';
    try { await action(new FormData(form)); } catch (error) { if (ui.current()) ui.flash(error); } finally { delete button.dataset.busy; button.disabled = button.hasAttribute('data-offline-disabled'); paintCapture(); }
  });
}
function customerFields(c?: Customer): string {
  return `<div class="form-grid">${input('Name', 'name', c?.name, 'required maxlength="120"')}${input('Phone', 'phone', c?.phone, 'type="tel" maxlength="50"')}${input('Email', 'email', c?.email, 'type="email" maxlength="254"')}${input('Address', 'address', c?.address, 'maxlength="1000"')}${select('TCPA consent', 'consentStatus', options(['unknown', 'granted', 'revoked'], c?.consent.status ?? 'unknown'))}${input('Consent timestamp (local time)', 'consentTimestamp', c?.consent.timestamp ? localDate(c.consent.timestamp) : '', 'type="datetime-local"')}${input('Consent source', 'consentSource', c?.consent.source, 'maxlength="200"')}</div><label>Customer notes<textarea name="notes" maxlength="10000">${e(c?.notes ?? '')}</textarea></label>`;
}
function localDate(value: string): string { const date = new Date(value); return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16); }
function customerData(d: FormData): CustomerInput {
  const val = (key: string) => String(d.get(key) ?? '');
  return {name: val('name'), phone: val('phone'), email: val('email'), address: val('address'), notes: val('notes'), consent: {status: val('consentStatus') as CustomerInput['consent']['status'], timestamp: val('consentTimestamp') ? new Date(val('consentTimestamp')).toISOString() : null, source: val('consentSource')}};
}
let filters = {search: '', stage: '', assignee: ''}; let warning = ''; let boardOffset = 0;
export async function crmRoute(parts: string[], ui: UI): Promise<void> {
  if (parts[1] === 'new') {
    const [customers, vehicles, users] = navigator.onLine
      ? await Promise.all([ui.api<Customer[]>('/customers'), fetchAllVehicles<VehicleView>(ui.api), ui.api<User[]>('/users')])
        .catch(error => { if (!navigator.onLine) return [[], [], []] as const; throw error; })
      : [[], [], []] as const;
    if (!ui.current()) return;
    const draft = takeLeadDraft();
    const captureId = crypto.randomUUID();
    ui.shell(`<a class="back" href="#/leads">← Leads</a><h1>Add lead</h1>${draft ? reviewNote : ''}<form id="lead-form" data-offline-action><section class="card"><h2>Customer</h2>${select('Choose customer', 'customerId', '<option value="">Create a new customer</option>' + customers.map(c => `<option value="${c.id}">${e(`${c.name} · ${c.email || c.phone}`)}</option>`).join(''))}<fieldset id="new-customer">${customerFields()}</fieldset></section><section class="card"><h2>Lead details</h2><div class="form-grid">${select('Source', 'source', options(leadSources))}${input('Vehicle description / interest', 'vehicleDescription', '', 'maxlength="1000"')}${input('Source details', 'sourceDetail', '', 'maxlength="500"')}${select('Assigned to', 'assigneeId', userOptions(users))}${select('Vehicle of interest', 'vehicleId', vehicleOptions(vehicles))}</div><label ${offlineCaptureEnabled() ? '' : 'hidden'}>First lead note<textarea name="firstNote" maxlength="2000"></textarea></label></section><div class="form-actions"><a class="button" href="#/leads">Cancel</a><button class="primary">Save lead</button></div></form>`);
    const form = document.querySelector<HTMLFormElement>('#lead-form')!;
    if (draft) fillDraft(form, {...draft.customer, vehicleDescription: draft.vehicleDescription ?? '', source: draft.source ?? 'walk-in', sourceDetail: draft.sourceDetail ?? ''});
    document.querySelector<HTMLSelectElement>('[name=customerId]')!.addEventListener('change', event => { const fieldset = document.querySelector<HTMLFieldSetElement>('#new-customer')!; fieldset.disabled = !!(event.target as HTMLSelectElement).value; fieldset.hidden = fieldset.disabled; });
    const draftSaved = draft ? bindDraftOutcome(document.querySelector<HTMLFormElement>('#lead-form')!, 'lead', ui.api) : () => {};
    bind(ui, 'lead-form', async d => {
      const customer = customerData(d);
      const summary = String(d.get('firstNote') ?? '').trim();
      const customerId = d.get('customerId');
      const vehicleId = form.querySelector<HTMLSelectElement>('[name=vehicleId]')!.value;
      const vehicle = vehicles.find(candidate => candidate.id === vehicleId);
      const payload = {...(customerId ? {customerId} : {customer}), source: d.get('source'),
        sourceDetail: d.get('sourceDetail'), vehicleDescription: d.get('vehicleDescription'),
        captureId, assigneeId: form.querySelector<HTMLSelectElement>('[name=assigneeId]')!.value || null, vehicleId: vehicleId || null};
      if (!navigator.onLine || summary) {
        if (!customerId && (!customer.name.trim() || (!customer.phone.trim() && !customer.email.trim()))) {
          throw new Error('Enter the customer’s name and a phone number or email.');
        }
        if (!navigator.onLine && document.querySelector<HTMLFieldSetElement>('#new-customer')?.disabled) {
          throw new Error('Choose “Create a new customer” to start a lead offline.');
        }
        const label = customerId ? customers.find(candidate => candidate.id === customerId)?.name ?? 'Existing customer' : customer.name.trim();
        await captureWork({kind: 'lead', payload, label, target: vehicle
          ? {kind: 'vehicle', id: vehicle.id, label: `${vehicle.year} ${vehicle.make} ${vehicle.model} · ${vehicle.stockNumber}`} : null}, summary, captureId);
        if (ui.current()) ui.shell(`<h1>Lead captured</h1><p role="status">${leadSavedOnPhone}</p><div class="form-actions"><a class="button" href="#/capture">Work on this phone</a><a class="button" href="#/leads">Back to leads</a></div>`);
        return;
      }
      const result = await ui.sendOnlineLead(payload);
      if (!ui.current()) return;
      draftSaved();
      warning = result.duplicateCustomerIds.length ? `Customer saved. ${result.duplicateCustomerIds.length} existing customer(s) share this phone or email. Review the customer before further outreach.` : '';
      location.hash = `#/leads/${result.lead.id}`;
    });
    paintCapture();
    return;
  }
  ui.shell('<p>Loading leads…</p>');
  const users = await ui.api<User[]>('/users'); if (!ui.current()) return;
  const customerId = new URLSearchParams(location.hash.split('?')[1]).get('customerId');
  if (!parts[1] && customerId) {
    const customer = await ui.api<Customer>(`/customers/${encodeURIComponent(customerId)}`); if (!ui.current()) return;
    ui.shell(`<a class="back" href="#/leads">← Leads</a><h1>${e(customer.name)}</h1><form id="customer-edit"><section class="card"><h2>Customer</h2>${customerFields(customer)}</section><button type="submit">Save customer</button></form>`);
    bind(ui, 'customer-edit', async data => { await ui.api(`/customers/${encodeURIComponent(customerId)}`, 'PUT', {...customerData(data), version: customer.version}); if (ui.current()) ui.refresh(); });
    return;
  }
  if (parts[0] === 'equity') { await equityMining(ui); return; }
  if (parts[1] === 'equity') { location.hash = '#/equity'; return; }
  if (parts[1]) { await leadDetail(parts[1], users, ui); return; }
  const params = new URLSearchParams(filters); params.set('limit', '100'); params.set('offset', String(boardOffset));
  const {data: leads, total = 0} = await ui.apiEnvelope<LeadView[]>(`/leads?${params}`); if (!ui.current()) return;
  if (total > 0 && boardOffset >= total) { boardOffset = Math.floor((total - 1) / 100) * 100; ui.refresh(); return; }
  ui.shell(`<div class="heading"><div><p class="eyebrow">YOUR CUSTOMERS</p><h1>Leads</h1><p class="muted">Keep every conversation and next step in view.</p></div><div class="form-actions"><button type="button" id="assistant-cleanup">Cleanup pass</button><a class="button" href="#/equity">Equity mining</a><a class="button primary" href="#/leads/new">+ Add lead</a></div></div>${quickEntryCard}<form id="lead-filters" class="filters">${input('Search leads', 'search', filters.search, 'type="search" maxlength="200"')}${select('Stage', 'stage', '<option value="">All stages</option>' + options(leadStages, filters.stage))}${select('Assignee', 'assignee', '<option value="">All assignees</option><option value="unassigned">Unassigned</option>' + users.map(u => `<option value="${u.id}" ${filters.assignee === u.id ? 'selected' : ''}>${e(u.name)}</option>`).join(''))}<button>Search</button></form><section aria-live="polite">${total ? `<p class="muted count">Showing ${boardOffset + 1}–${boardOffset + leads.length} of ${total} leads</p><div class="table-wrap"><table><thead><tr><th>Customer</th><th>Stage</th><th>Source</th><th>Assigned to</th><th>Follow-ups</th></tr></thead><tbody>${leads.map(l => `<tr><td><a class="vehicle-link" href="#/leads/${l.id}">${e(l.customer.name)}</a><small>${e(l.customer.email || l.customer.phone)}</small></td><td><span class="badge">${e(l.stage)}</span></td><td>${e(l.source)}</td><td>${e(users.find(u => u.id === l.assigneeId)?.name || 'Unassigned')}</td><td>${l.overdue ? '<strong class="overdue">Overdue</strong>' : `${l.followUps.filter(t => !t.done && !t.dismissed).length} open`}</td></tr>`).join('')}</tbody></table></div><div class="form-actions"><button id="prev-leads" ${boardOffset === 0 ? 'disabled' : ''}>Prev</button><button id="next-leads" ${boardOffset + leads.length >= total ? 'disabled' : ''}>Next</button></div>` : `<div class="empty"><div class="empty-icon" aria-hidden="true">◇</div><h2>${Object.values(filters).some(Boolean) ? 'No matching leads' : 'Your next customer starts here'}</h2><p>${Object.values(filters).some(Boolean) ? 'Try another search or clear the filters.' : 'Add a lead to track conversations, appointments, and follow-ups.'}</p><a class="button primary" href="#/leads/new">Add lead</a> <button id="clear-leads">Clear filters</button></div>`}</section>${ui.admin ? '<section class="card intake-card"><h2>ADF intake</h2><p class="muted">The intake token expires in 90 days. Rotate it before it expires and give the new token to your lead providers. Rotation immediately invalidates the previous token.</p><button id="intake-token">Generate / rotate intake token</button><p id="token-result" class="notes" role="status"></p></section>' : ''}`);
  document.querySelector('#assistant-cleanup')?.addEventListener('click', () => openAssistantSkill('cleanup_pass'));
  void bindQuickEntry('lead', ui.api, ui.current);
  document.querySelector('#prev-leads')?.addEventListener('click', () => { boardOffset = Math.max(0, boardOffset - 100); ui.refresh(); });
  document.querySelector('#next-leads')?.addEventListener('click', () => { boardOffset += 100; ui.refresh(); });
  if (filters.assignee === 'unassigned') (document.querySelector('[name=assignee]') as HTMLSelectElement).value = 'unassigned';
  bind(ui, 'lead-filters', async d => { filters = {search: String(d.get('search') ?? ''), stage: String(d.get('stage') ?? ''), assignee: String(d.get('assignee') ?? '')}; boardOffset = 0; ui.refresh(); });
  document.querySelector('#clear-leads')?.addEventListener('click', () => { filters = {search: '', stage: '', assignee: ''}; boardOffset = 0; ui.refresh(); });
  document.querySelector<HTMLButtonElement>('#intake-token')?.addEventListener('click', async event => {
    const button = event.currentTarget as HTMLButtonElement; button.disabled = true;
    try { const result = await ui.api<{token: string; expiresAt: string}>('/intake-token', 'POST', {}); if (ui.current()) document.querySelector('#token-result')!.textContent = `Expires ${new Date(result.expiresAt).toLocaleDateString()}. Copy this token now. It appears only once. ${result.token}`; } catch (error) { if (ui.current()) ui.flash(error); } finally { button.disabled = false; }
  });
}
async function leadDetail(id: string, users: User[], ui: UI) {
  const [l, vehicles] = await Promise.all([ui.api<LeadView>(`/leads/${encodeURIComponent(id)}`), fetchAllVehicles<VehicleView>(ui.api)]); if (!ui.current()) return;
  const c = l.customer; const vehicle = vehicles.find(v => v.id === l.vehicleId);
  const serviceHistory = await ui.api<RepairOrderView[]>(`/service/repair-orders?customerId=${encodeURIComponent(c.id)}`); if (!ui.current()) return;
  const communications = await ui.api<Customer & {timeline: CustomerTimelineEntry[]}>(`/customers/${c.id}`); if (!ui.current()) return;
  const notice = warning; warning = '';
  const target: CaptureTarget = {kind: 'lead', id, label: c.name};
  ui.shell(`<a class="back" href="#/leads">← Leads</a><div class="heading"><div><p class="eyebrow">${e(l.source)}${l.sourceDetail ? ` · ${e(l.sourceDetail)}` : ''}</p><h1>${e(c.name)}</h1><p>${e(c.phone)} ${e(c.email)}</p></div><div class="form-actions"><button type="button" id="assistant-summary">Assistant: Summarize</button><button type="button" id="assistant-clean">Assistant: Clean this record</button><span class="badge">${e(l.stage)}</span><a class="button primary" href="#/deals/new/lead/${l.id}">Start deal</a></div></div>${notice ? `<p class="warning" role="status">${e(notice)}</p>` : ''}<div class="detail-grid"><section class="card"><h2>Customer</h2><dl><dt>Address</dt><dd>${e(c.address) || 'Not set'}</dd><dt>TCPA consent</dt><dd>${e(c.consent.status)}${c.consent.timestamp ? ` · ${e(new Date(c.consent.timestamp).toLocaleString())}` : ''}<small>${e(c.consent.source)}</small></dd><dt>Notes</dt><dd class="notes">${e(c.notes) || 'No notes added.'}</dd><dt>Vehicle of interest</dt><dd>${vehicle ? `<a href="#/vehicles/${vehicle.id}">${e(`${vehicle.year} ${vehicle.make} ${vehicle.model} · ${vehicle.stockNumber}`)}</a>` : l.vehicleId ? 'Vehicle no longer in inventory' : 'Not linked'}<small>${e(l.vehicleDescription)}</small></dd></dl><details><summary>Edit customer / consent</summary><form id="customer-edit">${customerFields(c)}<button>Save customer</button></form></details></section><section class="card"><h2>Pipeline & assignment</h2><form id="pipeline">${select('Stage', 'stage', options(leadStages, l.stage))}${select('Assigned to', 'assigneeId', userOptions(users, l.assigneeId))}${select('Vehicle of interest', 'vehicleId', vehicleOptions(vehicles, l.vehicleId))}<button>Save lead</button></form></section></div><div class="detail-grid"><section class="card"><h2>Follow-ups</h2>${l.followUps.length ? `<ul class="task-list">${l.followUps.map(t => `<li><span>${e(t.type)} · ${e(new Date(t.dueAt).toLocaleString())} ${isOverdue(t, new Date()) ? '<strong class="overdue">Overdue</strong>' : ''} ${t.done ? ' · Done' : ''} ${t.origin === 'ownership-cycle' ? '<span class="badge">Ownership cycle</span>' : ''} ${t.dismissed ? ' · Dismissed' : ''}</span>${t.dismissed ? `<button type="button" data-task="${t.id}" data-action="dismissed">Restore</button>` : `${!t.done ? `<button type="button" data-task="${t.id}" data-action="dueAt">Snooze (+30 days)</button><button type="button" data-task="${t.id}" data-action="dismissed">Dismiss</button>` : ''}<button type="button" data-task="${t.id}">${t.done ? 'Reopen' : 'Mark done'}</button>`}</li>`).join('')}</ul>` : '<p class="muted">No follow-ups scheduled.</p>'}<form id="follow-up">${select('Type', 'type', options(communicationTypes))}${input('Due date (local time)', 'dueAt', '', 'type="datetime-local" required')}<button>Add follow-up</button></form></section><section class="card"><h2>Log communication</h2><p class="muted">Record a conversation manually. Nothing is sent.</p><form id="communication">${select('Type', 'type', options(communicationTypes))}${select('Direction', 'direction', options(['inbound', 'outbound']))}${input('When (local time)', 'timestamp', localDate(new Date().toISOString()), 'type="datetime-local" required')}<label>Summary<textarea name="summary" required maxlength="2000"></textarea></label><button>Log communication</button></form></section></div><section class="card"><h2>Activity timeline</h2><ol class="timeline">${[...l.activities].sort((a, b) => b.timestamp.localeCompare(a.timestamp)).map(a => `<li><strong>${e(a.kind)}${a.type ? ` · ${e(a.type)}` : ''}${a.direction ? ` · ${e(a.direction)}` : ''}</strong><p class="notes">${e(a.summary)}</p><small>${e(new Date(a.timestamp).toLocaleString())} · ${e(users.find(u => u.id === a.actorId)?.name || a.actorId)}</small></li>`).join('')}</ol></section><section class="card"><h2>Customer timeline</h2>${communications.timeline.length ? `<ul class="timeline">${communications.timeline.map(a => `<li>${e(a.kind)}${a.type ? ` · ${e(a.type)}` : ''}${a.direction ? ` · ${e(a.direction)}` : ''} · ${e(new Date(a.timestamp).toLocaleString())}<p class="notes">${e(a.summary)}</p>${a.leadId ? `<a href="#/leads/${a.leadId}">View lead</a>` : ''}${a.dealId ? `<a href="#/deals/${a.dealId}">View deal</a>` : ''}</li>`).join('')}</ul>` : '<p class="muted">No history yet for this customer.</p>'}</section><section class="card"><h2>Service history</h2>${serviceHistoryHtml(serviceHistory)}</section>${noteCaptureHtml(target)}`);
  bindNoteCapture(target, ui.sendOnlineNote);
  document.querySelector('#assistant-summary')?.addEventListener('click', () => openAssistantSkill('lead_summary'));
  document.querySelector('#assistant-clean')?.addEventListener('click', () => openAssistantSkill('clean_record'));
  const update = async (path: string, method: string, data: unknown) => { await ui.api(path, method, data); if (ui.current()) ui.refresh(); };
  bind(ui, 'pipeline', d => update(`/leads/${l.id}`, 'PUT', {version: l.version, stage: d.get('stage'), assigneeId: d.get('assigneeId') || null, vehicleId: d.get('vehicleId') || null}));
  bind(ui, 'customer-edit', d => update(`/customers/${c.id}`, 'PUT', {...customerData(d), version: c.version}));
  bind(ui, 'follow-up', d => update(`/leads/${l.id}/follow-ups`, 'POST', {version: l.version, type: d.get('type'), dueAt: new Date(String(d.get('dueAt'))).toISOString()}));
  bind(ui, 'communication', d => update(`/leads/${l.id}/communications`, 'POST', {version: l.version, type: d.get('type'), direction: d.get('direction'), summary: d.get('summary'), timestamp: new Date(String(d.get('timestamp'))).toISOString()}));
  document.querySelectorAll<HTMLButtonElement>('[data-task]').forEach(button => button.addEventListener('click', async () => {
    button.disabled = true; const task = l.followUps.find(t => t.id === button.dataset.task)!;
    try { await update(`/leads/${l.id}/follow-ups/${task.id}`, 'PUT', {version: l.version, ...(button.dataset.action === 'dueAt' ? {dueAt: new Date(Date.parse(task.dueAt) + 30 * 86400000).toISOString()} : button.dataset.action === 'dismissed' ? {dismissed: !task.dismissed} : {done: !task.done})}); } catch (error) { if (ui.current()) ui.flash(error); button.disabled = false; }
  }));
}

let equitySearch = '';
interface EquityCounts { opportunities: number; termEndingSoon: number; termEnded: number; tradeWindow: number; servicedRecently: number; goneQuiet: number }
interface EquitySummary { soldDeals: number; oldestSaleMonths: number | null }
const equityLimitsPanel = `<section class="card"><h2>What this list cannot tell you</h2><p>It cannot tell you what a customer's car is worth today, or what they actually owe — there is no market feed and no lender feed behind it. Payoff figures are estimates from the contract written here, assuming payments were made on time. It also cannot tell you whether a customer still owns the car. The list is a starting point for a conversation, not a valuation.</p></section>`;
function equityCard(r: EquityMiningEntry): string {
  const revoked = r.consent.status === 'revoked', unknown = r.consent.status === 'unknown';
  const recordHref = r.leadId ? `#/leads/${r.leadId}` : `#/leads?customerId=${r.customerId}`;
  const payoff = r.dealType === 'cash'
    ? `<dt>Estimated remaining payoff</dt><dd>Not applicable — cash sale<p class="muted">${e(r.payoffBasis)}</p></dd>`
    : `<dt>Estimated ${r.dealType === 'lease' ? 'lease payments plus purchase option' : 'remaining payoff'}</dt><dd>${r.estimatedPayoffCents === null ? 'Not available' : currency(r.estimatedPayoffCents)}<p class="muted">${e(r.payoffBasis)}</p></dd>`;
  return `<section class="card"><h2>${r.leadId ? `<a href="#/leads/${r.leadId}">${e(r.customer.name)}</a>` : e(r.customer.name)}${r.repeatBuyer ? ' <span class="badge">Repeat buyer</span>' : ''}${revoked ? ' <span class="badge">Consent revoked</span>' : unknown ? ' <span class="badge">No consent on file</span>' : ''}</h2><p>${r.vehicle ? e(`${r.vehicle.year} ${r.vehicle.make} ${r.vehicle.model} · ${r.vehicle.stockNumber}`) : 'Vehicle unavailable'} · <a href="#/deals/${r.dealId}">View ${e(r.dealType)} deal</a></p><dl><dt>Bought here</dt><dd>${e(new Date(r.saleDate).toLocaleDateString())} · ${r.monthsOwned} whole months owned</dd><dt>Contract</dt><dd>${r.termMonths === null ? 'Cash sale' : `${r.termMonths}-month term · ${r.remainingPayments} scheduled payments remain`}</dd>${payoff}${r.service.lastVisitAt ? `<dt>Service here</dt><dd>Last visit ${e(new Date(r.service.lastVisitAt).toLocaleDateString())} · ${r.service.visitsSinceSale} ${r.service.visitsSinceSale === 1 ? 'visit' : 'visits'} since the sale</dd>` : ''}</dl><h3>Why flagged</h3><ul>${r.reasons.map(reason => `<li>${e(reason)}</li>`).join('')}</ul>${revoked ? '<p class="warning" role="status">Consent revoked — do not contact</p>' : `${unknown ? '<p class="muted">No consent on file — confirm before contacting.</p>' : ''}<div class="form-actions"><a class="button" href="${recordHref}">View record</a><button type="button" data-draft-equity="${r.dealId}">Draft outreach</button>${r.leadId ? `<button type="button" data-followup="${r.leadId}">Add follow-up</button>` : ''}</div><p class="muted" data-followup-status role="status"></p><div data-draft-output></div>`}</section>`;
}
function declinedWorkCard(r: DeclinedWorkEntry): string {
  const revoked = r.consent.status === 'revoked', unknown = r.consent.status === 'unknown';
  const recordHref = r.leadId ? `#/leads/${r.leadId}` : `#/leads?customerId=${r.customerId}`;
  return `<section class="card"><h2>${r.leadId ? `<a href="#/leads/${r.leadId}">${e(r.customer.name)}</a>` : e(r.customer.name)}${revoked ? ' <span class="badge">Consent revoked</span>' : unknown ? ' <span class="badge">No consent on file</span>' : ''}</h2><p>${e(r.vehicleDescription)} · <a href="#/service/repair-orders/${r.repairOrderId}">View repair order</a></p><dl><dt>Recommendation</dt><dd>${e(r.description)}</dd><dt>Status</dt><dd>${e(r.status)} · estimated ${currency(r.estimatedPriceCents)}</dd><dt>Repair order</dt><dd>${e(new Date(r.repairOrderDate).toLocaleDateString())} · ${r.daysSince} days ago</dd></dl>${revoked ? '<p class="warning" role="status">Consent revoked — do not contact</p>' : `${unknown ? '<p class="muted">No consent on file — confirm before contacting.</p>' : ''}<div class="form-actions"><a class="button" href="${recordHref}">View record</a><button type="button" data-draft-declined="${r.recommendationId}">Draft outreach</button>${r.leadId ? `<button type="button" data-followup="${r.leadId}">Add follow-up</button>` : ''}</div><p class="muted" data-followup-status role="status"></p><div data-draft-output></div>`}</section>`;
}
async function equityMining(ui: UI) {
  const heading = `<div class="heading"><div><p class="eyebrow">YOUR CUSTOMERS</p><h1>Equity mining</h1><p class="muted">Past customers whose contract, car, or service history says it may be time to talk — from your own records.</p></div><div class="form-actions"><button type="button" id="generate-cycle">Generate ownership-cycle follow-ups</button></div></div>`;
  ui.shell(`${heading}<div class="overview-tiles equity-tiles">${'<section class="card overview-tile"><div class="overview-skeleton" aria-hidden="true"></div></section>'.repeat(4)}</div><p class="muted">Loading the worklist…</p>`);
  const envelope = await ui.apiEnvelope<EquityMiningEntry[]>(`/equity-mining?${new URLSearchParams({search: equitySearch})}`) as {data: EquityMiningEntry[]; counts?: EquityCounts; summary?: EquitySummary; declinedWork?: DeclinedWorkEntry[]; declinedTotal?: number};
  if (!ui.current()) return;
  const entries = envelope.data, counts = envelope.counts ?? {opportunities: entries.length, termEndingSoon: 0, termEnded: 0, tradeWindow: 0, servicedRecently: 0, goneQuiet: 0}, summary = envelope.summary ?? {soldDeals: 0, oldestSaleMonths: null};
  const declinedWork = envelope.declinedWork ?? [], declinedTotal = envelope.declinedTotal ?? declinedWork.length;
  const declinedSection = declinedWork.length ? `<h2>Declined work</h2><p class="muted">Work the shop recommended at least 90 days ago that was never approved. It is a service opportunity, kept apart from the trade list above.</p>${declinedWork.map(declinedWorkCard).join('')}${declinedTotal > declinedWork.length ? `<p class="muted">Showing ${declinedWork.length} of ${declinedTotal} declined-work rows, oldest first.</p>` : ''}` : '';
  const tile = (n: number, label: string, basis: string) => `<section class="card overview-tile"><span>${label}</span><strong>${n}</strong><small>${basis}</small></section>`;
  const tiles = `<div class="overview-tiles equity-tiles">${tile(counts.opportunities, 'Opportunities now', 'Past customers with at least one reason to talk')}${tile(counts.termEndingSoon, 'Term ending soon', '6 or fewer scheduled payments left')}${tile(counts.termEnded, 'Term ended', 'Finance or lease term has run its scheduled months')}${tile(counts.tradeWindow, 'In the trade window', 'Owned 35 whole months or more')}</div>`;
  let body: string;
  if (entries.length) body = `<h2>The worklist</h2>${entries.map(equityCard).join('')}`;
  else if (equitySearch) body = `<div class="empty"><h2>No matching customers</h2><p>No flagged customers match your search. Try clearing it.</p></div>`;
  else if (summary.soldDeals === 0) body = `<div class="empty"><h2>Equity mining builds from your past sales</h2><p>When you have sold cars here, this page watches the contracts and service visits for the right time to talk to those customers again.</p><a class="button primary" href="#/deals">View deals</a></div>`;
  else body = `<div class="empty"><h2>No opportunities yet</h2><p>You have sold ${summary.soldDeals} ${summary.soldDeals === 1 ? 'car' : 'cars'} here. The earliest signals need a sale 24 months old with a car 8 years old, a contract near its end (6 or fewer payments left), a trade window at 35 months, or a service visit in the last 90 days on an older or long-owned car.${summary.oldestSaleMonths !== null ? ` Your oldest sale is ${summary.oldestSaleMonths} whole ${summary.oldestSaleMonths === 1 ? 'month' : 'months'} old, so nothing can fire yet.` : ''} This page fills in on its own as your sales age.</p></div>`;
  ui.shell(`${heading}<p id="cycle-result" role="status"></p><form id="equity-search" class="filters">${input('Search customers', 'search', equitySearch, 'type="search" maxlength="200"')}<button>Search</button></form>${tiles}${body}${declinedSection}${equityLimitsPanel}<p class="muted">Every row comes from a deal, a contract, or a repair order in this workspace.</p>`);
  bind(ui, 'equity-search', async d => { equitySearch = String(d.get('search') ?? ''); ui.refresh(); });
  document.querySelector<HTMLButtonElement>('#generate-cycle')!.addEventListener('click', async event => {
    const button = event.currentTarget as HTMLButtonElement; button.disabled = true;
    try {
      const result = await ui.api<{created: number; skippedDeals: number; leadsUpdated: number}>('/ownership-cycle/generate', 'POST', {});
      if (ui.current()) document.querySelector('#cycle-result')!.textContent = `Created ${result.created} follow-ups on ${result.leadsUpdated} leads; ${result.skippedDeals} deals skipped (no lead or activity limit). Nothing was sent.`;
    } catch (error) { if (ui.current()) ui.flash(error); } finally { button.disabled = false; }
  });
  // Draft outreach (#236, D-E3): drafts only — the assistant drafts from the
  // row's facts when it is ready; otherwise the fixed template filled from
  // the same row shows in the card. Nothing is sent and nothing is logged
  // by the product either way. Revoked rows render no Draft button at all.
  const draftFromRow = async (button: HTMLButtonElement, template: string, prompt: string) => {
    button.disabled = true; const card = button.closest('section')!; const status = card.querySelector<HTMLElement>('[data-followup-status]')!;
    const output = card.querySelector<HTMLElement>('[data-draft-output]')!;
    try {
      // The template is the fallback both when the assistant is not ready
      // and when a ready-looking assistant turn does not complete.
      let drafted = false;
      if (await assistantIsReady()) drafted = await askAssistant(prompt);
      if (!ui.current()) return;
      if (drafted) status.textContent = 'The assistant drafted from this row\'s facts. Nothing is sent — you send the draft yourself, then log it on the lead.';
      else {
        output.innerHTML = `<div class="draft-box"><h3>Draft outreach</h3><p>${e(template)}</p><p class="muted">Draft built from this row's facts — nothing is sent. Send it yourself through your own phone, text, or email, then log it on the lead.</p></div>`;
        status.textContent = '';
      }
    } catch (error) { if (ui.current()) ui.flash(error); } finally { button.disabled = false; }
  };
  document.querySelectorAll<HTMLButtonElement>('[data-draft-equity]').forEach(button => button.addEventListener('click', () => {
    const row = entries.find(r => r.dealId === button.dataset.draftEquity); if (!row || row.consent.status === 'revoked') return;
    const car = row.vehicle ? `${row.vehicle.year} ${row.vehicle.make} ${row.vehicle.model}` : 'car';
    void draftFromRow(button, equityOutreachDraft(row),
      `Draft an outreach message for ${row.customer.name} about the ${car} they bought here. Use get_equity_opportunities for the facts; quote any payoff only as the labeled estimate with its basis, name no value for their car, and do not draft anything if their consent is revoked. The draft is a proposal for me to send myself through my own channels — nothing is sent by freeDMS.`);
  }));
  document.querySelectorAll<HTMLButtonElement>('[data-draft-declined]').forEach(button => button.addEventListener('click', () => {
    const row = declinedWork.find(r => r.recommendationId === button.dataset.draftDeclined); if (!row || row.consent.status === 'revoked') return;
    void draftFromRow(button, declinedWorkOutreachDraft(row),
      `Draft an outreach message for ${row.customer.name} about the service work recommended for their ${row.vehicleDescription}: ${row.description} (estimated ${currency(row.estimatedPriceCents)}). Use get_equity_opportunities for the facts and do not draft anything if their consent is revoked. The draft is a proposal for me to send myself through my own channels — nothing is sent by freeDMS.`);
  }));
  document.querySelectorAll<HTMLButtonElement>('[data-followup]').forEach(button => button.addEventListener('click', async () => {
    button.disabled = true; const card = button.closest('section')!; const status = card.querySelector<HTMLElement>('[data-followup-status]')!;
    try {
      const lead = await ui.api<LeadView>(`/leads/${encodeURIComponent(button.dataset.followup!)}`);
      const dueAt = new Date(Date.now() + 7 * 86400000).toISOString();
      await ui.api(`/leads/${lead.id}/follow-ups`, 'POST', {version: lead.version, type: 'call', dueAt});
      if (ui.current()) status.textContent = `Follow-up added on the lead, due ${new Date(dueAt).toLocaleDateString()}. Nothing was sent.`;
    } catch (error) { if (ui.current()) ui.flash(error); button.disabled = false; }
  }));
}
