import { captureWork, leadSavedOnPhone, offlineCaptureEnabled, paint as paintCapture } from './capture-ui';
import type { CaptureTarget } from './capture-queue';
import { fetchAllVehicles } from './vehicles.js';
import { bindDraftOutcome } from './quick-entry';
import { takeLeadDraft, fillDraft, reviewNote } from './quick-entry';
import { leadSources, type Customer, type CustomerInput, type LeadView, type User, type VehicleView } from '@freedms/shared';
import { escapeHtml as e } from './format';
type Api = <T>(path: string, method?: string, body?: unknown) => Promise<T>;
export interface UI { sendOnlineLead: (payload: object) => Promise<{lead: LeadView; duplicateCustomerIds: string[]}>; sendOnlineNote: (target: CaptureTarget, summary: string) => Promise<void>; api: Api; apiEnvelope: <T>(path: string) => Promise<{data: T; total?: number}>; shell: (content: string) => void; flash: (error: unknown) => void; current: () => boolean; refresh: () => void; admin: boolean }
export const options = (values: readonly string[], selected = '') => values.map(v => `<option value="${e(v)}" ${selected === v ? 'selected' : ''}>${e(v)}</option>`).join('');
export const input = (label: string, name: string, value = '', attrs = '') => `<label>${label}<input name="${name}" value="${e(value)}" ${attrs}></label>`;
export const select = (label: string, name: string, content: string) => `<label>${label}<select name="${name}">${content}</select></label>`;
export const userOptions = (users: readonly User[], selected: string | null = null) => `<option value="">Unassigned</option>${users.map(u => `<option value="${u.id}" ${u.id === selected ? 'selected' : ''}>${e(u.name)}</option>`).join('')}`;
export const vehicleOptions = (vehicles: readonly VehicleView[], selected: string | null = null) => `<option value="">No vehicle selected</option>${vehicles.map(v => `<option value="${v.id}" ${v.id === selected ? 'selected' : ''}>${e(`${v.stockNumber} · ${v.year} ${v.make} ${v.model}`)}</option>`).join('')}`;
export function bind(ui: UI, id: string, action: (data: FormData) => Promise<void>) {
  document.querySelector<HTMLFormElement>(`#${id}`)?.addEventListener('submit', async event => {
    event.preventDefault(); const form = event.currentTarget as HTMLFormElement; const button = form.querySelector<HTMLButtonElement>('button[type=submit], button:not([type])')!; button.disabled = true; button.dataset.busy = '';
    try { await action(new FormData(form)); } catch (error) { if (ui.current()) ui.flash(error); } finally { delete button.dataset.busy; button.disabled = button.hasAttribute('data-offline-disabled'); paintCapture(); }
  });
}
export function customerFields(c?: Customer): string {
  return `<div class="form-grid">${input('Name', 'name', c?.name, 'required maxlength="120"')}${input('Phone', 'phone', c?.phone, 'type="tel" maxlength="50"')}${input('Email', 'email', c?.email, 'type="email" maxlength="254"')}${input('Address', 'address', c?.address, 'maxlength="1000"')}${select('TCPA consent', 'consentStatus', options(['unknown', 'granted', 'revoked'], c?.consent.status ?? 'unknown'))}${input('Consent timestamp (local time)', 'consentTimestamp', c?.consent.timestamp ? localDate(c.consent.timestamp) : '', 'type="datetime-local"')}${input('Consent source', 'consentSource', c?.consent.source, 'maxlength="200"')}</div><label>Customer notes<textarea name="notes" maxlength="10000">${e(c?.notes ?? '')}</textarea></label>`;
}
export function localDate(value: string): string { const date = new Date(value); return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16); }
export function customerData(d: FormData): CustomerInput {
  const val = (key: string) => String(d.get(key) ?? '');
  return {name: val('name'), phone: val('phone'), email: val('email'), address: val('address'), notes: val('notes'), consent: {status: val('consentStatus') as CustomerInput['consent']['status'], timestamp: val('consentTimestamp') ? new Date(val('consentTimestamp')).toISOString() : null, source: val('consentSource')}};
}

let warning = '';
export function takeLeadWarning() {
  const notice = warning;
  warning = '';
  return notice;
}

export async function newLeadRoute(ui: UI): Promise<void> {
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
}
