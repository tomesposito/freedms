import { requestCapture, requestCaptureStatus } from './capture-request';
import { sendQueuedPhoto } from './capture-photo';
import { belongs, type CaptureAck, type CaptureItem, type CaptureTarget } from './capture-queue';
import { bindCaptureQueue, bindNoteCapture, capturePhotos, hasCaptureWork, localLeadTarget, noteCaptureHtml, offlineQueueHtml, paint as paintCapture, pauseCapture, resumeCapture, setCaptureSession, setCaptureVehicleLister, syncCapture, warnAndSignOut } from './capture-ui';
import { hydrateVehiclePhotos, inventoryPhoto, mountVehiclePhotos, vehiclePhotosCard } from './vehicle-photos';
import { analyticsRoute } from './lot-analytics';
import { reconBoardRoute } from './recon-board';
import { overviewRoute } from './overview';
import { mountCommandBar, commandBarHtml } from './command-bar';
import { assistantAdminRoute } from './assistant-admin';
import { mountAssistant, resetAssistant, openAssistantSkill, mountPhotoPrepEntry } from './assistant';
import { aiConnectionsRoute } from './ai-connections';
import { ideasRoute, ideasQueueRoute } from './ideas';
import { fetchWithRetry } from './api-client';
import { loadErrorHtml, bindLoadRetry } from './load-error';
import { brandIconUrl, brandLogoUrl, brandReversedLogoUrl } from './brand';
import { legalPageHtml } from './legal';
import { mountOnboarding } from './onboarding';
import { inviteLandingHtml, invitedEmailMatches, inviteSignInHtml, welcomeHtml, welcomeDismissed, dismissWelcome, type InviteView } from './invites';
import { bindHearAbout } from './hear-about';
import { publicApi } from './retail';
import type { Invite } from '@freedms/shared';
import { icon, sidebarUserHtml, sidebarToggleIcon, sidebarNavigation, readSidebarPreference, writeSidebarPreference } from './sidebar';
import { partsRoute } from './parts';
import { serviceRoute, serviceHistoryHtml } from './service';
import type { RepairOrderView } from '@freedms/shared';
import { complianceRoute, dealComplianceRoute } from './compliance';
import { buyerRoute } from './retail';
import { pilotRequestsRoute } from './pilot-requests';
import { usersRoute } from './users';
import { creditRoute } from './credit';
import { accountingRoute } from './accounting';
import { documentsRoute } from './documents';
import { accountRoute } from './mfa';
import { webhooksRoute } from './webhooks';
import { fiRoute } from './fi';
import { feedRoute } from './feed';
import { importRoute } from './import';
import { migrationRoute } from './migration';
import { bindDraftOutcome, quickEntryCard, bindQuickEntry, takeVehicleDraft, takeVehicleDraftPhoto, fillDraft, reviewNote, clearDrafts, paintQuickEntryConnection } from './quick-entry';
import { reportsRoute } from './reports';
import { jacketRoute } from './jacket';
import { dealsRoute } from './desking';
import { crmRoute } from './crm';
import { vehicleStatuses, type ApiEnvelope, type DecodedVin, type LeadView, type ReconStep, type Session, type User, type VehicleInput, type VehicleView } from '@freedms/shared';
import { cents, currency, escapeHtml as e } from './format';
import { mountLogin } from './login';
import { authFlow, cognito, storeTokens, freshToken, refreshSession, clearSession, finishSignIn, getToken, tokenPrincipal, tokenExpired, sessionEpoch, localMode, setToken, signIn, signOut, onSharedSessionChange } from './auth';
import { openVinScanner } from './vin-scan';
import { registerServiceWorker } from './pwa';
import { initInstallOffer, mountInstallOffer } from './install';
import './style.css';
// Installable app shell (#206): register the service worker in production
// builds only, so local development is never served a cached shell. The
// worker caches the static shell only — never API or tenant data.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => { void registerServiceWorker(navigator.serviceWorker)?.catch(() => {}); });
}
// Install offer (#269): start listening for beforeinstallprompt immediately —
// the browser may fire it before the first shell render.
initInstallOffer();
const app = document.querySelector<HTMLDivElement>('#app')!;
const base = (import.meta.env.VITE_API_URL || '/api').replace(/\/$/, '');
let session: Session | undefined;
const captureSessionKey = 'freedms-capture-session';

function identityMatches(owner: Session['principal']): boolean {
  const token = tokenPrincipal(getToken());
  return !!token && belongs(owner, token);
}

function rememberSession(): void {
  if (!session) return;
  // Only identity and capture policy are needed to boot the shell offline.
  const {principal, offlineCaptureEnabled, user, tenant} = session;
  try {
    localStorage.setItem(captureSessionKey, JSON.stringify({epoch: sessionEpoch(), session: {
      principal, offlineCaptureEnabled, user: user ? {id: user.id, name: user.name, email: null} : null,
      tenant: tenant ? {id: tenant.id, name: tenant.name, createdAt: ''} : undefined, mfaEnabled: false,
    }}));
  } catch { /* A locked-down browser can still use the live session. */ }
}

function cachedSession(): Session | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(captureSessionKey) ?? 'null') as {epoch: number; session: Session} | null;
    if (saved && saved.epoch === sessionEpoch() && identityMatches(saved.session.principal)) return saved.session;
  } catch { /* The live session will repopulate these identity fields. */ }
}

function adoptSession(next: Session, paused = false): void {
  session = next;
  rememberSession();
  const epoch = sessionEpoch();
  const active = () => session === next && epoch === sessionEpoch() && identityMatches(next.principal);
  setCaptureSession(next, item => sendCapture(item, active), active, paused);
  setCaptureVehicleLister(async () => {
    const page = await api<{vehicles?: VehicleView[]} | VehicleView[]>('/vehicles?limit=100').catch(() => []);
    const rows = Array.isArray(page) ? page : page.vehicles ?? [];
    return rows.map(vehicle => ({id: vehicle.id, label: `${vehicle.year} ${vehicle.make} ${vehicle.model} · ${vehicle.stockNumber}`}));
  });
}

function closeSession(): void {
  ++routeSequence;
  session = undefined;
  setCaptureSession(undefined);
  resetAssistant();
  clearDrafts();
}

function captureRequest<T>(owner: Session['principal'] | CaptureItem, path: string, body: object, method = 'POST', active?: () => boolean): Promise<T> {
  return requestCapture(base, owner, path, body, method, active);
}

function notePath(target: CaptureTarget): string {
  return target.kind === 'vehicle' ? `/vehicles/${encodeURIComponent(target.id)}/notes` :
    `/leads/${encodeURIComponent(target.id)}/communications`;
}

function noteBody(target: CaptureTarget, summary: string, timestamp: string) {
  return {summary, timestamp, ...(target.kind === 'vehicle' ? {} : {type: 'note', ...(target.kind === 'lead-capture' ? {targetIsCapture: true} : {})})};
}

async function sendCapture(item: CaptureItem, active: () => boolean): Promise<CaptureAck> {
  const captureOwner = {tenantId: item.tenantId, userId: item.userId};
  const data = {captureId: item.captureId, captureOwner};
  if (item.kind === 'photo') {
    return sendQueuedPhoto(item, {
      get: path => captureRequest(item, path, {}, 'GET', active),
      post: (path, body) => requestCaptureStatus(base, item, path, body, 'POST', active),
    });
  }
  return item.kind === 'lead'
    ? captureRequest(item, '/leads', {...item.payload, ...data, capturedAt: item.capturedAt}, 'POST', active)
    : captureRequest(item, notePath(item.target), {...noteBody(item.target, item.payload.summary, item.capturedAt), ...data}, 'POST', active);
}

function sendOnlineLead(owner: Session['principal'], payload: object) {
  return captureRequest<{lead: LeadView; duplicateCustomerIds: string[]}>(owner, '/leads', {
    ...payload, captureOwner: {tenantId: owner.tenantId, userId: owner.userId},
  });
}

async function sendOnlineNote(target: CaptureTarget, summary: string): Promise<void> {
  if (!session) throw new Error('Sign in before adding a note.');
  const {tenantId, userId} = session.principal;
  await captureRequest(session.principal, notePath(target), {...noteBody(target, summary, new Date().toISOString()),
    captureId: crypto.randomUUID(), captureOwner: {tenantId, userId}});
}

function signInForCapture(): void {
  clearSession();
  closeSession();
  if (authFlow === 'inapp' || localMode) void login();
  else void signIn().catch(flash);
}

function onlineControls(): void {
  for (const control of app.querySelectorAll<HTMLElement>('.app-main button, .app-main input[type=file], .app-main select, .app-main [data-setting], .app-main a.button')) {
    if (control.closest('[data-offline-action], #capture-items, .load-error, #quick-entry') ||
      control.matches('#capture-sync, #capture-signin, #command-prompt, #retry-load') ||
      control.getAttribute('href') === '#/leads/new' ||
      control.matches('a.back')) continue;
    if (control instanceof HTMLAnchorElement && !/^#\/(new|import|deals\/new|vehicles\/[^/]+\/edit|settings|account\/assistant)([/?]|$)/.test(control.hash)) continue;
    if (navigator.onLine) {
      if (!control.hasAttribute('data-offline-disabled')) continue;
      control.removeAttribute('data-offline-disabled');
      if (control instanceof HTMLAnchorElement) control.removeAttribute('aria-disabled');
      else (control as HTMLButtonElement).disabled = false;
      control.title = control.dataset.onlineTitle ?? '';
      delete control.dataset.onlineTitle;
    } else if (!control.hasAttribute('disabled') && !control.hasAttribute('data-offline-disabled')) {
      control.dataset.offlineDisabled = '';
      control.dataset.onlineTitle = control.title;
      control.title = control.id.startsWith('assistant') ? 'Needs a connection — the assistant is online-only.' : 'Needs a connection — this action is online-only.';
      if (control instanceof HTMLAnchorElement) control.setAttribute('aria-disabled', 'true');
      else (control as HTMLButtonElement).disabled = true;
    }
  }
}
app.addEventListener('submit', event => {
  const form = event.target as HTMLFormElement;
  if (!navigator.onLine && form.closest('.app-main') && !form.closest('[data-offline-action], .load-error, #quick-entry')) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}, true);
app.addEventListener('click', event => {
  if ((event.target as Element).closest('a[data-offline-disabled]')) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}, true);

let search = ''; let status = ''; let offset = 0; let routeSequence = 0;
async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  return (await apiEnvelope<T>(path, method, body)).data;
}
async function apiEnvelope<T>(path: string, method = 'GET', body?: unknown, retried = false): Promise<Extract<ApiEnvelope<T>, {data: T}>> {
  if (!navigator.onLine) throw new Error('Needs a connection — this action is online-only.');
  if (session && tokenExpired(getToken() ?? '') && !(await refreshSession())) {
    await handleSessionExpiry();
    throw new Error('Sign in to continue.');
  }
  await freshToken();
  if (session && !identityMatches(session.principal)) throw new Error('Sign in to continue.');
  const response = await fetchWithRetry(`${base}${path}`, {method, headers: {'content-type': 'application/json', ...(getToken() ? {authorization: `Bearer ${getToken()}`} : {})}, ...(body === undefined ? {} : {body: JSON.stringify(body)})});
  const result = await response.json() as ApiEnvelope<T>;
  if (response.status === 401 && !('error' in result && result.error.code === 'MFA_INVALID')) {
    if (!retried && await refreshSession()) return apiEnvelope<T>(path, method, body, true);
    await handleSessionExpiry();
  }
  if ('error' in result) {
    throw Object.assign(new Error(result.error.message), {status: response.status, code: result.error.code});
  }
  if (!response.ok) throw new Error('The request could not be completed.');
  return result;
}
async function handleSessionExpiry(): Promise<void> {
  const current = session;
  if (current && await hasCaptureWork()) {
    if (session === current) pauseCapture();
  } else if (session === current) {
    clearSession();
  }
}
async function download(path: string, filename: string): Promise<void> {
  const token = getToken();
  const result = await fetchWithRetry(`${base}${path}`, {headers: token ? {authorization: `Bearer ${token}`} : {}});
  if (!result.ok) {
    const body = await result.json() as {error?: {message: string}};
    throw new Error(body.error?.message || 'The download could not be completed.');
  }
  const url = URL.createObjectURL(await result.blob());
  const anchor = document.createElement('a'); anchor.href = url; anchor.download = filename;
  document.body.append(anchor); anchor.click(); anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function errorMessage(error: unknown): string { return error instanceof Error ? error.message : 'Something went wrong. Please retry.'; }
function flash(error: unknown): void { const el = document.querySelector<HTMLElement>('#message')!; el.textContent = errorMessage(error); el.hidden = false; el.focus(); }
function shell(content: string): void {
  const section = location.hash.split('?')[0].replace(/^#\//, '').split('/')[0];
  const active = ['', 'new', 'import', 'vehicles'].includes(section) ? '' : section;
  const slim = readSidebarPreference();
  app.innerHTML = `<aside class="sidebar${slim ? ' is-slim' : ''}">
    <div class="sidebar-heading"><a class="brand" href="#/" aria-label="freeDMS" title="freeDMS"><img class="brand-mark" src="${brandIconUrl}" alt="freeDMS"><img class="brand-name" src="${brandReversedLogoUrl}" alt="freeDMS"></a><button type="button" class="menu-toggle" aria-expanded="false" aria-controls="nav-panel">Menu</button></div>
    <div id="nav-panel" class="nav-panel">
      <div class="workspace">${e(session?.tenant?.name || 'Your dealership')}</div>
      <nav aria-label="Main navigation">
        ${sidebarNavigation(session?.principal.role === 'admin', session?.canManagePilotRequests)}
      </nav>
      <div id="install-slot" class="install-slot"></div>
      <div class="sidebar-footer">${sidebarUserHtml(session?.user)}${localMode ? '<span class="local-label">Local workspace</span>' : ''}<button id="signout" class="quiet" title="Sign out" aria-label="Sign out">${icon('<path d="M9 3H3v18h6m6-14 5 5-5 5m-7-5h12"/>')}<span class="nav-text">Sign out</span></button></div>
    </div>
  </aside>${commandBarHtml(`<button type="button" id="sidebar-toggle" class="quiet" aria-expanded="${!slim}" aria-label="${slim ? 'Expand sidebar' : 'Collapse sidebar'}" title="${slim ? 'Expand sidebar' : 'Collapse sidebar'}">${sidebarToggleIcon(slim)}</button>`)}<a id="capture-banner" href="#/capture" role="status" hidden></a><main class="app-main"><div id="message" class="error" role="alert" tabindex="-1" hidden></div>${content}</main>`;
  mountCommandBar(app, api);
  mountInstallOffer(app);
  mountAssistant(app.querySelector<HTMLElement>('.command-assistant')!, api, `${session?.principal.tenantId}:${session?.principal.userId}`);
  app.querySelectorAll<HTMLAnchorElement>('.sidebar nav a').forEach(anchor => {
    if (anchor.getAttribute('href') === `#/${active}`) anchor.setAttribute('aria-current', 'page');
  });
  const sidebar = app.querySelector<HTMLElement>('.sidebar')!;
  const slimToggle = app.querySelector<HTMLButtonElement>('#sidebar-toggle')!;
  slimToggle.addEventListener('click', () => {
    const slim = sidebar.classList.toggle('is-slim');
    writeSidebarPreference(slim);
    slimToggle.setAttribute('aria-expanded', String(!slim));
    slimToggle.innerHTML = sidebarToggleIcon(slim);
    const label = slim ? 'Expand sidebar' : 'Collapse sidebar';
    slimToggle.setAttribute('aria-label', label);
    slimToggle.title = label;
  });
  const toggle = app.querySelector<HTMLButtonElement>('.menu-toggle')!;
  const setMenu = (open: boolean) => {
    sidebar.classList.toggle('is-open', open);
    toggle.setAttribute('aria-expanded', String(open));
  };
  toggle.addEventListener('click', () => setMenu(toggle.getAttribute('aria-expanded') !== 'true'));
  sidebar.querySelectorAll('a').forEach(anchor => anchor.addEventListener('click', () => setMenu(false)));
  sidebar.addEventListener('keydown', event => {
    if (event.key === 'Escape') { setMenu(false); toggle.focus(); }
  });
  document.querySelector('#signout')?.addEventListener('click', () => {
    void warnAndSignOut(() => { closeSession(); void signOut(); });
  });
  paintCapture();
  queueMicrotask(onlineControls);
}
function badge(value: string): string { return `<span class="badge ${value.replace(' ', '-')}">${e(value)}</span>`; }
async function login(): Promise<void> {
  if (authFlow === 'inapp') { mountLogin(app, cognito!, async tokens => { storeTokens(tokens); await start(); }); return; }
  app.innerHTML = `<main class="login"><a class="brand" href="#/"><img src="${brandLogoUrl}" alt="freeDMS"></a><h1>Your inventory, in one place.</h1><p>${localMode ? 'Create an empty local workspace to start stocking vehicles. This development session lasts one hour; data is cleared when the API restarts.' : 'Invite-only pilot. Sign in with the account provided by your pilot operator.'}</p><div id="message" class="error" role="alert" tabindex="-1" hidden></div>${localMode ? '<section id="onboarding"></section><h2>Join an existing local workspace</h2><form id="join"><label>Workspace ID<input name="tenantId" required maxlength="128"></label><label>Email<input name="email" type="email" required maxlength="254"></label><label>Authenticator or recovery code (if MFA enabled)<input name="code" autocomplete="one-time-code" maxlength="32"></label><button>Sign in locally</button></form>' : '<button id="cognito" class="primary">Sign in</button>'}</main>`;
  if (localMode) mountOnboarding(document.querySelector<HTMLElement>('#onboarding')!, async data => {
    const result = await publicApi<{token: string; invites: Invite[]}>('/local/session', 'POST', data);
    setToken(result.token);
    document.querySelector('#join')?.remove();
    document.querySelector('.login > h2')?.remove();
    return result;
  }, () => { void start(); });
  const joinParams = new URLSearchParams(location.hash.split('?')[1]);
  for (const field of ['tenantId', 'email']) { const input = document.querySelector<HTMLInputElement>(`#join [name=${field}]`); if (input) input.value = joinParams.get(field) ?? ''; }
  document.querySelector('#cognito')?.addEventListener('click', () => { void signIn().catch(flash); });
  document.querySelectorAll<HTMLFormElement>('#join').forEach(form => form.addEventListener('submit', async event => {
    event.preventDefault(); const form = event.currentTarget as HTMLFormElement; const button = form.querySelector('button')!; button.disabled = true;
    try { const data = Object.fromEntries(new FormData(form)); const result = await publicApi<{token: string}>('/local/session', 'POST', data); setToken(result.token); history.replaceState(null, '', '#/'); await start(); }
    catch (error) { flash(error); button.disabled = false; }
  }));
}
async function list(sequence: number): Promise<void> {
  shell(`<div class="heading"><div><p class="eyebrow">YOUR LOT</p><h1>Inventory</h1><p class="muted">Stock, price, and track every vehicle.</p></div><div class="form-actions"><a class="button" href="#/import">Import CSV</a><a class="button primary" href="#/new">+ Add vehicle</a></div></div>${quickEntryCard}<form id="filters" class="filters"><label class="search">Search inventory<input name="search" type="search" maxlength="200" placeholder="Stock number, VIN, make, model, location" value="${e(search)}"></label><label>Status<select name="status"><option value="">All statuses</option>${vehicleStatuses.map(s => `<option ${s === status ? 'selected' : ''}>${s}</option>`).join('')}</select></label><button>Search</button></form><section id="results" aria-live="polite"><p class="muted">Loading inventory…</p></section>`);
  void bindQuickEntry('vehicle', api, () => sequence === routeSequence);
  document.querySelector<HTMLFormElement>('#filters')!.addEventListener('submit', event => { event.preventDefault(); const data = new FormData(event.currentTarget as HTMLFormElement); search = String(data.get('search') || '').trim(); status = String(data.get('status') || ''); offset = 0; void route(); });
  document.querySelector<HTMLSelectElement>('[name=status]')!.addEventListener('change', () => document.querySelector<HTMLFormElement>('#filters')!.requestSubmit());
  const params = new URLSearchParams(); if (search) params.set('search', search); if (status) params.set('status', status);
  params.set('limit', '100'); params.set('offset', String(offset));
  const {data: vehicles, total = 0} = await apiEnvelope<VehicleView[]>(`/vehicles?${params}`); if (sequence !== routeSequence) return;
  if (total && offset >= total) { offset = Math.floor((total - 1) / 100) * 100; await route(); return; }
  const results = document.querySelector('#results')!;
  if (!total) {
    results.innerHTML = `<div class="empty"><div class="empty-icon" aria-hidden="true">◇</div><h2>${search || status ? 'No matching vehicles' : 'Your lot starts here'}</h2><p>${search || status ? 'Try a different search or status filter.' : 'Add your first vehicle to track pricing, reconditioning, and time on the lot.'}</p>${search || status ? '<button id="clear">Clear filters</button>' : '<a class="button primary" href="#/new">Add your first vehicle</a>'}</div>`;
    document.querySelector('#clear')?.addEventListener('click', () => { search = ''; status = ''; offset = 0; void route(); }); return;
  }
  results.innerHTML = `<p class="muted count">Showing ${vehicles.length ? offset + 1 : 0}–${offset + vehicles.length} of ${total} vehicles</p><div class="table-wrap"><table><thead><tr><th>Vehicle / stock</th><th>Status</th><th>Mileage</th><th>List price</th><th>Recon</th><th>Age</th><th>Location</th></tr></thead><tbody>${vehicles.map(v => `<tr><td><div class="inventory-vehicle">${inventoryPhoto(v, base)}<div><a class="vehicle-link" href="#/vehicles/${v.id}">${e(`${v.year} ${v.make} ${v.model}`)}</a><small>${e(v.stockNumber)} · ${e(v.trim)}</small></div></div></td><td>${badge(v.status)}</td><td>${v.mileage == null ? '—' : v.mileage.toLocaleString('en-US')}</td><td>${currency(v.listPrice)}</td><td>${currency(v.reconTotal)}</td><td>${v.agingDays} days</td><td>${e(v.location) || '—'}</td></tr>`).join('')}</tbody></table></div><div class="form-actions"><button id="prev" ${offset === 0 ? 'disabled' : ''}>Prev</button><button id="next" ${offset + vehicles.length >= total ? 'disabled' : ''}>Next</button></div>`;
  hydrateVehiclePhotos(results);
  document.querySelector('#prev')!.addEventListener('click', () => { offset = Math.max(0, offset - 100); void route(); });
  document.querySelector('#next')!.addEventListener('click', () => { offset += 100; void route(); });
}
function reconPipelineHtml(v: VehicleView, users: User[]): string {
  const steps = [...(v.reconSteps ?? [])].sort((a, b) => a.sort - b.sort);
  if (!steps.length) return v.status === 'sold'
    ? `<div class="recon-pipeline"><p class="muted">No recon pipeline was started for this car.</p></div>`
    : `<div class="recon-pipeline"><p class="muted">No recon pipeline started. Start recon to copy this store's steps onto the car and track it to ready.</p><button type="button" id="recon-start">Start recon</button></div>`;
  const current = steps.find(s => s.state !== 'done' && s.state !== 'skipped');
  const ownerOptions = (ownerId: string | null) => `<option value="">Unassigned</option>${users.map(u => `<option value="${u.id}" ${u.id === ownerId ? 'selected' : ''}>${e(u.name)}</option>`).join('')}`;
  const actions = (s: ReconStep): string => {
    if (s.state === 'done' || s.state === 'skipped') return `<button type="button" data-recon-move="${s.id}" data-to="not-started">Reopen</button>`;
    return `${s.state === 'not-started' ? `<button type="button" data-recon-move="${s.id}" data-to="in-progress">Start</button>` : ''}${s.state === 'blocked' ? `<button type="button" data-recon-move="${s.id}" data-to="in-progress">Resume</button>` : ''}<button type="button" data-recon-move="${s.id}" data-to="done">Mark done</button>${s.state !== 'blocked' ? `<button type="button" data-recon-move="${s.id}" data-to="blocked">Block</button>` : ''}<button type="button" data-recon-move="${s.id}" data-to="skipped">Skip</button>`;
  };
  return `<div class="recon-pipeline"><p class="muted">${v.reconStartedAt ? `In recon since ${e(v.reconStartedAt)}.` : ''} ${v.readyAt ? `Ready since ${e(v.readyAt)}.` : current ? `Current step: ${e(current.name)}.` : ''}</p><ol class="recon-steps">${steps.map(s => `<li class="recon-step"><div class="recon-step-head"><strong>${e(s.name)}</strong>${badge(s.state.replace('-', ' '))}</div><label>Owner<select data-recon-owner="${s.id}">${ownerOptions(s.ownerId)}</select></label>${s.startedAt ? `<p class="muted">Started ${e(s.startedAt)}${s.completedAt ? ` · Done ${e(s.completedAt)}` : ''}</p>` : ''}${s.state === 'blocked' && s.blockedNote ? `<p class="recon-blocked">Waiting on: ${e(s.blockedNote)}</p>` : ''}${s.state !== 'done' && s.state !== 'skipped' ? `<label>Waiting on<input data-recon-note="${s.id}" maxlength="500" placeholder="What is this step waiting on?"></label>` : ''}<div class="form-actions recon-actions">${actions(s)}</div></li>`).join('')}</ol></div>`;
}
async function detail(id: string, sequence: number): Promise<void> {
  shell('<p>Loading vehicle…</p>'); let v = await api<VehicleView>(`/vehicles/${encodeURIComponent(id)}`); if (sequence !== routeSequence) return;
  const serviceHistory = await api<RepairOrderView[]>(`/service/repair-orders?vehicleId=${encodeURIComponent(id)}`); if (sequence !== routeSequence) return;
  const users = await api<User[]>('/users').catch(() => [] as User[]); if (sequence !== routeSequence) return;
  const target: CaptureTarget = {kind: 'vehicle', id, label: `${v.year} ${v.make} ${v.model} · ${v.stockNumber}`};
  shell(`<a class="back" href="#/">← Inventory</a><div class="heading"><div><p class="eyebrow">STOCK ${e(v.stockNumber)}</p><h1>${e(`${v.year} ${v.make} ${v.model}`)}</h1><p class="muted">${e(v.trim)} · <span class="mono">${e(v.vin)}</span></p></div><div class="form-actions">${v.status !== 'sold' ? `<a class="button primary" href="#/deals/new/vehicle/${v.id}">Start deal</a>` : ''}<button type="button" id="assistant-summary">Assistant: Summarize</button><a class="button" href="#/vehicles/${v.id}/edit">Edit vehicle</a></div></div>${vehiclePhotosCard}<section class="card" aria-label="Capture photos on this phone" data-offline-action><h2>Capture on this phone</h2><p class="muted">No signal? Photos taken here are saved on this phone for this vehicle and upload when you're back online.</p><input id="vehicle-capture-file" type="file" accept="image/jpeg,image/png,image/webp" multiple hidden><button type="button" id="vehicle-capture-add">Capture photos for this vehicle</button><p id="vehicle-capture-status" role="status"></p></section><div class="metrics"><div><span>Status</span>${badge(v.status)}</div><div><span>List price</span><strong>${currency(v.listPrice)}</strong></div><div><span>Acquisition cost</span><strong>${currency(v.cost)}</strong></div><div><span>Time on lot</span><strong>${v.agingDays} days</strong></div></div><div class="detail-grid"><section class="card"><h2>Vehicle details</h2><dl><dt>Mileage</dt><dd>${v.mileage == null ? 'Not set' : v.mileage.toLocaleString('en-US')}</dd><dt>Date stocked</dt><dd>${e(v.dateStocked)}</dd><dt>Location</dt><dd>${e(v.location) || 'Not set'}</dd><dt>Notes</dt><dd class="notes">${e(v.notes) || 'No notes added.'}</dd><dt>Listing description</dt><dd class="notes">${e(v.listingDescription) || 'No listing description saved.'}</dd></dl>${noteCaptureHtml(target)}</section><section id="vehicle-recon" class="card"><h2>Reconditioning</h2>${reconPipelineHtml(v, users)}${v.reconCosts.length ? `<ul class="recon-summary">${v.reconCosts.map(item => `<li><span>${e(item.description)}${item.stepId && (v.reconSteps?.some(s => s.id === item.stepId) || v.reconHistorySteps?.some(s => s.id === item.stepId)) ? ` <small class="muted">(${e((v.reconSteps?.find(s => s.id === item.stepId) ?? v.reconHistorySteps!.find(s => s.id === item.stepId))!.name)}${v.reconSteps?.some(s => s.id === item.stepId) ? '' : ', earlier run'})</small>` : ''}</span><strong>${currency(item.amount)}</strong></li>`).join('')}</ul>` : '<p class="muted">No recon costs added.</p>'}<div class="total"><span>Recon total</span><strong>${currency(v.reconTotal)}</strong></div><div class="total"><span>Cost + recon</span><strong>${currency(v.cost + v.reconTotal)}</strong></div></section></div><section class="card"><h2>Service history</h2>${serviceHistoryHtml(serviceHistory)}</section>${session?.principal.role === 'admin' ? '<div class="danger-zone"><button id="delete" class="danger">Delete vehicle</button><p class="muted">Removes the vehicle from inventory. The audit event is retained.</p></div>' : ''}`);
  bindNoteCapture(target, sendOnlineNote);
  if (new URLSearchParams(location.hash.split('?')[1]).get('section') === 'recon') document.querySelector('#vehicle-recon')?.scrollIntoView();
  const reconMove = async (stepId: string, body: Record<string, unknown>) => {
    try { await api<VehicleView>(`/vehicles/${v.id}/recon/steps/${stepId}`, 'POST', {version: v.version, ...body}); await detail(id, sequence); }
    catch (error) { flash(error); }
  };
  document.querySelector('#recon-start')?.addEventListener('click', async event => {
    const button = event.currentTarget as HTMLButtonElement; button.disabled = true;
    try { await api<VehicleView>(`/vehicles/${v.id}/recon/start`, 'POST', {version: v.version}); await detail(id, sequence); }
    catch (error) { flash(error); button.disabled = false; }
  });
  document.querySelectorAll<HTMLButtonElement>('[data-recon-move]').forEach(button => button.addEventListener('click', () => {
    const stepId = button.dataset.reconMove!, to = button.dataset.to!;
    const note = document.querySelector<HTMLInputElement>(`[data-recon-note="${stepId}"]`)?.value.trim();
    void reconMove(stepId, {to, ...(to === 'blocked' && note ? {blockedNote: note} : {})});
  }));
  document.querySelectorAll<HTMLSelectElement>('[data-recon-owner]').forEach(select => select.addEventListener('change', () => {
    const step = v.reconSteps?.find(s => s.id === select.dataset.reconOwner);
    if (step) void reconMove(step.id, {to: step.state, ownerId: select.value || null});
  }));
  const photos = mountVehiclePhotos(document.querySelector('.vehicle-photos')!, v, api, base, saved => { v = saved; }, mountPhotoPrepEntry);
  const vehicleCaptureFile = document.querySelector<HTMLInputElement>('#vehicle-capture-file');
  document.querySelector('#vehicle-capture-add')?.addEventListener('click', () => vehicleCaptureFile?.click());
  vehicleCaptureFile?.addEventListener('change', () => {
    const status = document.querySelector<HTMLElement>('#vehicle-capture-status');
    void (async () => {
      const errors = await capturePhotos(Array.from(vehicleCaptureFile.files ?? []), target);
      if (status) status.textContent = errors[0] ?? 'On this phone — will upload';
      vehicleCaptureFile.value = '';
    })();
  });
  document.querySelector('#assistant-summary')?.addEventListener('click', () => openAssistantSkill('vehicle_summary'));
  document.querySelector<HTMLButtonElement>('#delete')?.addEventListener('click', async event => {
    if (photos.busy()) return;
    if (!confirm(`Delete stock ${v.stockNumber}? This cannot be undone.`)) return;
    const button = event.currentTarget as HTMLButtonElement; button.disabled = true;
    try { await api(`/vehicles/${v.id}`, 'DELETE', {version: v.version}); location.hash = '#/'; }
    catch (error) { flash(error); button.disabled = false; }
  });
}
function field(label: string, name: string, value: unknown, attributes = ''): string {
  return `<label>${label}<input name="${name}" value="${e(value)}" ${attributes}></label>`;
}
async function form(id: string | undefined, sequence: number): Promise<void> {
  const draft = id ? undefined : takeVehicleDraft();
  const sourcePhoto = draft ? takeVehicleDraftPhoto() : undefined;
  let v: VehicleView | undefined;
  if (id) { shell('<p>Loading vehicle…</p>'); v = await api<VehicleView>(`/vehicles/${encodeURIComponent(id)}`); if (sequence !== routeSequence) return; }
  shell(`<a class="back" href="${v ? `#/vehicles/${v.id}` : '#/'}">← ${v ? 'Vehicle details' : 'Inventory'}</a><div class="heading"><div><p class="eyebrow">INVENTORY</p><h1>${v ? 'Edit vehicle' : 'Add vehicle'}</h1><p class="muted">Decode the VIN, then verify the details before saving.</p></div></div>${draft ? reviewNote : ''}<form id="vehicle-form"><section class="card"><h2>Vehicle identity</h2><div class="vin-row">${field('VIN', 'vin', v?.vin || '', 'required minlength="17" maxlength="17" pattern="[A-HJ-NPR-Za-hj-npr-z0-9]{17}" autocapitalize="characters"')}<button type="button" id="scan-vin">Scan VIN</button><button type="button" id="decode">Decode VIN</button></div><p id="decode-status" class="muted" role="status"></p><div class="form-grid">${field('Stock number', 'stockNumber', v?.stockNumber || '', 'required maxlength="50"')}${field('Year', 'year', v?.year || '', 'type="number" required min="1886" max="' + (new Date().getUTCFullYear() + 2) + '"')}${field('Make', 'make', v?.make || '', 'required maxlength="120"')}${field('Model', 'model', v?.model || '', 'required maxlength="120"')}${field('Trim', 'trim', v?.trim || '', 'maxlength="120"')}</div></section><section class="card"><h2>Stock & pricing</h2><div class="form-grid"><label>Status<select name="status">${vehicleStatuses.map(s => `<option ${s === (v?.status || 'available') ? 'selected' : ''}>${s}</option>`).join('')}</select></label>${field('Date stocked (UTC)', 'dateStocked', v?.dateStocked || new Date().toISOString().slice(0, 10), 'type="date" required max="' + new Date().toISOString().slice(0, 10) + '"')}${field('Mileage', 'mileage', v?.mileage ?? '', 'type="number" min="0" max="10000000" step="1"')}${field('List price (USD)', 'listPrice', v ? (v.listPrice / 100).toFixed(2) : '', 'type="number" min="0" max="100000000" step="0.01" required')}${field('Acquisition cost (USD)', 'cost', v ? (v.cost / 100).toFixed(2) : '', 'type="number" min="0" max="100000000" step="0.01" required')}${field('Location', 'location', v?.location || '', 'maxlength="200"')}</div></section><section class="card"><h2>Reconditioning</h2><p class="muted">Add actual work and costs as they occur.</p><div id="recon-items"></div><button type="button" id="add-recon">+ Add recon cost</button><p id="recon-total" class="total" aria-live="polite"></p></section>${sourcePhoto ? '<label class="draft-photo-option"><input type="checkbox" id="draft-photo" checked> Keep the quick-entry photo as the first vehicle photo</label>' : ''}${vehiclePhotosCard}<section class="card"><label>Listing description<textarea name="listingDescription" rows="4" maxlength="5000">${e(v?.listingDescription || '')}</textarea></label><p class="muted">The public copy shown on your dealer site and listing feeds. Leave it empty if you have not written one.</p><label>Notes<textarea name="notes" rows="4" maxlength="10000">${e(v?.notes || '')}</textarea></label></section><div class="form-actions"><a class="button" href="${v ? `#/vehicles/${v.id}` : '#/'}">Cancel</a><button id="save" class="primary">${v ? 'Save changes' : 'Add vehicle'}</button></div></form>`);
  const formEl = document.querySelector<HTMLFormElement>('#vehicle-form')!;
  const photos = mountVehiclePhotos(document.querySelector('.vehicle-photos')!, v, api, base, saved => { v = saved; });
  if (sourcePhoto) {
    const checkbox = formEl.querySelector<HTMLInputElement>('#draft-photo')!;
    photos.offerSourcePhoto(sourcePhoto, checkbox);
  }
  const proposal = new URLSearchParams(location.hash.split('?')[1]).get('suggestedPrice');
  if (v && proposal && /^\d{1,11}$/.test(proposal) && Number(proposal) <= 10_000_000_000) {
    formEl.querySelector<HTMLInputElement>('[name="listPrice"]')!.value = (Number(proposal) / 100).toFixed(2);
  }
  if (draft) fillDraft(formEl, draft, ['listPrice', 'cost']);
  const draftSaved = draft ? bindDraftOutcome(formEl, 'inventory', api) : () => {};
  const input = (name: string) => formEl.elements.namedItem(name) as HTMLInputElement;
  const total = () => {
    try { document.querySelector('#recon-total')!.textContent = `Recon total: ${currency([...formEl.querySelectorAll<HTMLInputElement>('[name=reconAmount]')].reduce((sum, el) => sum + cents(el.value || '0'), 0))}`; }
    catch { document.querySelector('#recon-total')!.textContent = 'Enter valid recon amounts to calculate the total.'; }
  };
  const addRecon = (description = '', amount = '', stepId = '') => {
    if (formEl.querySelectorAll('.recon-row').length >= 100) { flash(new Error('At most 100 recon items are supported.')); return; }
    const row = document.createElement('div'); row.className = 'recon-row';
    const historical = stepId && !(v?.reconSteps ?? []).some(s => s.id === stepId) ? (v?.reconHistorySteps ?? []).find(s => s.id === stepId) : undefined;
    const stepOptions = `<option value="">No step</option>${[...(v?.reconSteps ?? [])].sort((a, b) => a.sort - b.sort).map(s => `<option value="${s.id}" ${s.id === stepId ? 'selected' : ''}>${e(s.name)}</option>`).join('')}${historical ? `<option value="${historical.id}" selected>${e(historical.name)} (earlier run)</option>` : ''}`;
    row.innerHTML = `${field('Work description', 'reconDescription', description, 'required maxlength="200"')}${field('Cost (USD)', 'reconAmount', amount, 'type="number" min="0" max="100000000" step="0.01" required')}<label>Recon step<select name="reconStep">${stepOptions}</select></label><button type="button" aria-label="Remove recon item">Remove</button>`;
    row.querySelector('button')!.addEventListener('click', () => { row.remove(); total(); }); row.addEventListener('input', total);
    document.querySelector('#recon-items')!.append(row); total();
  };
  v?.reconCosts.forEach(item => addRecon(item.description, (item.amount / 100).toFixed(2), item.stepId ?? '')); total();
  document.querySelector('#add-recon')!.addEventListener('click', () => addRecon());
  const decodeButton = document.querySelector<HTMLButtonElement>('#decode')!;
  const runDecode = async () => {
    const requestedVin = input('vin').value.trim().toUpperCase();
    const message = document.querySelector('#decode-status')!; decodeButton.disabled = true; message.textContent = 'Decoding VIN…';
    try {
      const decoded = await api<DecodedVin>(`/vin/${encodeURIComponent(requestedVin)}`);
      if (sequence !== routeSequence || input('vin').value.trim().toUpperCase() !== requestedVin) return;
      for (const key of ['year', 'make', 'model', 'trim'] as const) input(key).value = String(decoded[key] ?? '');
      message.textContent = decoded.warnings.length ? decoded.warnings.join(' ') : 'VIN decoded. Verify the vehicle details before saving.';
    } catch (error) { message.textContent = errorMessage(error); } finally { decodeButton.disabled = false; }
  };
  decodeButton.addEventListener('click', runDecode);
  document.querySelector<HTMLButtonElement>('#scan-vin')!.addEventListener('click', () => {
    openVinScanner({
      // A confirmed scan fills the field and decodes exactly as if typed. If
      // the decode fails (e.g. offline), the VIN stays in the field and the
      // status line says why; the dealer can decode again when back online.
      onConfirm: (vin) => { input('vin').value = vin; input('vin').dispatchEvent(new Event('input', {bubbles: true})); void runDecode(); },
      onDismiss: () => { input('vin').focus(); },
    });
  });
  formEl.addEventListener('submit', async event => {
    event.preventDefault(); if (photos.busy()) return;
    const button = document.querySelector<HTMLButtonElement>('#save')!; button.disabled = true;
    photos.setBusy(true);
    try {
      const data: VehicleInput = {mileage: input('mileage').value === '' ? null : Number(input('mileage').value), stockNumber: input('stockNumber').value, vin: input('vin').value, year: Number(input('year').value), make: input('make').value, model: input('model').value, trim: input('trim').value,
        status: input('status').value as VehicleInput['status'], dateStocked: input('dateStocked').value, listPrice: cents(input('listPrice').value), cost: cents(input('cost').value), location: input('location').value, notes: input('notes').value,
        // Send the listing description only when it changed (#266 review): the
        // API preserves it when the field is omitted, and a textarea normalizes
        // CRLF to LF, so resubmitting an untouched value would silently rewrite
        // a description saved through the API with CRLF line endings. Clearing
        // the box still sends '' and clears it deliberately.
        ...(input('listingDescription').value !== (v?.listingDescription ?? '').replace(/\r\n/g, '\n') ? {listingDescription: input('listingDescription').value} : {}),
        reconCosts: [...formEl.querySelectorAll('.recon-row')].map(row => ({description: row.querySelector<HTMLInputElement>('[name=reconDescription]')!.value, amount: cents(row.querySelector<HTMLInputElement>('[name=reconAmount]')!.value), ...(row.querySelector<HTMLSelectElement>('[name=reconStep]')!.value ? {stepId: row.querySelector<HTMLSelectElement>('[name=reconStep]')!.value} : {})}))};
      const saved = await api<VehicleView>(v ? `/vehicles/${v.id}` : '/vehicles', v ? 'PUT' : 'POST', {...data, ...(v ? {version: v.version} : {photos: photos.urlsForCreate()})});
      draftSaved();
      if (!v && !await photos.finishCreate(saved)) {
        button.textContent = 'Save changes';
        button.disabled = false;
        flash(new Error('Vehicle saved. Review the photo upload results and retry any failed files.'));
        return;
      }
      location.hash = `#/vehicles/${saved.id}`;
    } catch (error) { flash(error); button.disabled = false; }
    finally { photos.setBusy(false); }
  });
}
async function route(): Promise<void> {
  if (location.hash === '#/terms' || location.hash === '#/privacy') { ++routeSequence; app.innerHTML = legalPageHtml(location.hash === '#/terms' ? 'terms' : 'privacy'); return; }
  if (location.hash.startsWith('#/join')) { ++routeSequence; await login(); return; }
  if (location.hash.startsWith('#/invite/')) {
    const sequence = ++routeSequence;
    app.innerHTML = '<main class="login"><p>Loading invite…</p></main>';
    try {
      const view = await publicApi<InviteView>(`/invite/${encodeURIComponent(location.hash.slice(9))}`);
      if (sequence !== routeSequence) return;
      app.innerHTML = inviteLandingHtml(view, !localMode, !!getToken());
      document.querySelector('#invite-signin')?.addEventListener('click', () => { if (authFlow === 'inapp') void login(); else void signIn().catch(flash); });
      if (view.valid) {
        const form = app.querySelector<HTMLFormElement>('#accept-invite')!;
        bindHearAbout(form);
        const email = form.querySelector<HTMLInputElement>('[name=email]')!;
        email.addEventListener('input', () => { form.querySelector<HTMLElement>('#email-warning')!.hidden = invitedEmailMatches(email.value, view.email); });
        const path = `/invite/${encodeURIComponent(location.hash.slice(9))}/accept`;
        form.addEventListener('submit', async event => {
          event.preventDefault(); const button = form.querySelector('button')!; button.disabled = true;
          const message = form.querySelector<HTMLElement>('#invite-message')!;
          try {
            const result = await (localMode ? publicApi : api)<{outcome: string; reason?: 'expired' | 'revoked' | 'accepted'; message?: string; tenantId: string; email: string}>(path, 'POST', Object.fromEntries(new FormData(form)));
            if (sequence !== routeSequence) return;
            if (result.outcome === 'email-mismatch') { message.textContent = result.message!; return; }
            if (result.outcome === 'refused') { app.innerHTML = inviteLandingHtml({valid: false, reason: result.reason}); if (result.message) app.querySelector('main')!.append(Object.assign(document.createElement('p'), {textContent: result.message})); return; }
            if (result.outcome === 'already-member') { app.innerHTML = inviteSignInHtml(result.tenantId, result.email, true, !localMode); return; }
            app.innerHTML = inviteSignInHtml(result.tenantId, result.email, false, !localMode);
            if (localMode) {
              try {
                const signed = await publicApi<{token: string}>('/local/session', 'POST', {tenantId: result.tenantId, email: result.email});
                if (sequence !== routeSequence) return;
                setToken(signed.token); adoptSession(await api('/session'));
                history.replaceState(null, '', '#/welcome'); await route();
              } catch { /* The accepted panel provides a manual sign-in path. */ }
            }
          } catch (error) { message.textContent = errorMessage(error); }
          finally { button.disabled = false; }
        });
      }
    } catch {
      if (sequence === routeSequence) app.innerHTML = '<main class="login"><h1>Unable to check this invite</h1><p>Please reload to try again.</p></main>';
    }
    return;
  }
  if (location.hash.startsWith('#/share/')) { ++routeSequence; await buyerRoute(location.hash.slice(8)); return; }
  if (!session) { await start(); return; } const sequence = ++routeSequence;
  try {
    const parts = location.hash.split('?')[0].replace(/^#\//, '').split('/');
    if (parts[0] === 'capture') {
      if (parts[1] === 'lead' && parts[2]) {
        const target = await localLeadTarget(parts[2]);
        if (sequence !== routeSequence) return;
        shell(`<a class="back" href="#/capture">← Work on this phone</a>${target ?
          `<h1>${e(target.label)}</h1>${noteCaptureHtml(target)}` : '<p>This lead is no longer waiting on this phone.</p>'}`);
        if (target) bindNoteCapture(target, sendOnlineNote);
        return;
      }
      shell(offlineQueueHtml());
      bindCaptureQueue(signInForCapture);
      return;
    }
    if (parts[0] === 'welcome') {
      const {tenantId, userId, role} = session.principal;
      if (welcomeDismissed(localStorage, tenantId, userId)) { location.hash = '#/'; return; }
      shell(welcomeHtml(role, session.tenant?.name || 'Your dealership', !localMode));
      app.querySelectorAll<HTMLButtonElement>('[data-welcome]').forEach(button => button.addEventListener('click', () => { dismissWelcome(localStorage, tenantId, userId); location.hash = `#${button.dataset.welcome}`; }));
    }
    else if (parts[0] === 'deals') {
      const ui = {api, shell, flash, current: () => sequence === routeSequence, refresh: () => { void route(); }, admin: session.principal.role === 'admin'};
      if (parts[2] === 'compliance' && parts[1]) await dealComplianceRoute(parts[1], ui);
      else if (parts[2] === 'credit' && parts[1]) await creditRoute(parts[1], ui);
      else if (parts[2] === 'jacket' && parts[1]) await jacketRoute(parts[1], ui);
      else await dealsRoute(parts, ui);
    }
    else if (parts[0] === 'migration') await migrationRoute({api, shell, flash, current: () => sequence === routeSequence, refresh: () => { void route(); }, admin: session.principal.role === 'admin'});
    else if (parts[0] === 'import') await importRoute({api, shell, flash, current: () => sequence === routeSequence, refresh: () => { void route(); }, admin: session.principal.role === 'admin'});
    else if (parts[0] === 'overview') await overviewRoute({api, shell, flash, current: () => sequence === routeSequence, refresh: () => { void route(); }, admin: session.principal.role === 'admin'});
    else if (parts[0] === 'analytics') await analyticsRoute({api, shell, flash, current: () => sequence === routeSequence, refresh: () => { void route(); }, admin: session.principal.role === 'admin'}, JSON.stringify([session.principal.tenantId, session.principal.userId]));
    else if (parts[0] === 'recon') await reconBoardRoute({api, shell, flash, current: () => sequence === routeSequence, refresh: () => { void route(); }, admin: session.principal.role === 'admin'}, JSON.stringify([session.principal.tenantId, session.principal.userId]));
    else if (parts[0] === 'reports') await reportsRoute({api, download, shell, flash, current: () => sequence === routeSequence, refresh: () => { void route(); }, admin: session.principal.role === 'admin'});
    else if (parts[0] === 'parts') await partsRoute(parts, {api, shell, flash, current: () => sequence === routeSequence, refresh: () => { void route(); }, admin: session.principal.role === 'admin'});
    else if (parts[0] === 'service') await serviceRoute(parts, {api, apiEnvelope, shell, flash, current: () => sequence === routeSequence, refresh: () => { void route(); }, admin: session.principal.role === 'admin'});
    else if (parts[0] === 'compliance') await complianceRoute({api, shell, flash, current: () => sequence === routeSequence, refresh: () => { void route(); }, admin: session.principal.role === 'admin'}, parts[1]);
    else if (parts[0] === 'documents') await documentsRoute({api, shell, flash, current: () => sequence === routeSequence, refresh: () => { void route(); }, admin: session.principal.role === 'admin'});
    else if (parts[0] === 'pilot-requests') await pilotRequestsRoute({api, shell, flash, current: () => sequence === routeSequence, refresh: () => { void route(); }, admin: session.principal.role === 'admin'}, session.canManagePilotRequests === true, parts[1]);
    else if (parts[0] === 'ai-connections') await aiConnectionsRoute({api, shell, flash, current: () => sequence === routeSequence, refresh: () => { void route(); }, admin: session.principal.role === 'admin'});
    else if (parts[0] === 'ideas') await ideasRoute({api, shell, flash, current: () => sequence === routeSequence, refresh: () => { void route(); }, admin: session.principal.role === 'admin'}, session.principal.userId);
    else if (parts[0] === 'ideas-review') await ideasQueueRoute({api, shell, flash, current: () => sequence === routeSequence, refresh: () => { void route(); }, admin: session.principal.role === 'admin'}, session.canManagePilotRequests === true);
    else if (parts[0] === 'users') await usersRoute({api, shell, flash, current: () => sequence === routeSequence, refresh: () => { void start(); }, admin: session.principal.role === 'admin'}, session.principal.tenantId, !localMode);
    else if (parts[0] === 'webhooks') await webhooksRoute({api, shell, flash, current: () => sequence === routeSequence, refresh: () => { void route(); }, admin: session.principal.role === 'admin'});
    else if (parts[0] === 'account' && parts[1] === 'assistant') await assistantAdminRoute({api, shell, flash, current: () => sequence === routeSequence, refresh: () => { void route(); }, admin: session.principal.role === 'admin'});
    else if (parts[0] === 'account') await accountRoute({api, shell, flash, current: () => sequence === routeSequence, refresh: () => { void route(); }, admin: session.principal.role === 'admin'}, {}, !localMode, cognito);
    else if (parts[0] === 'feeds') await feedRoute({api, download, shell, flash, current: () => sequence === routeSequence, refresh: () => { void route(); }, admin: session.principal.role === 'admin'});
    else if (parts[0] === 'accounting') await accountingRoute(parts, {api, shell, flash, current: () => sequence === routeSequence, refresh: () => { void route(); }, admin: session.principal.role === 'admin'});
    else if (parts[0] === 'fi-products') await fiRoute({api, shell, flash, current: () => sequence === routeSequence, refresh: () => { void route(); }, admin: session.principal.role === 'admin'});
    else if (parts[0] === 'leads' || parts[0] === 'equity') await crmRoute(parts, {api, apiEnvelope, shell, flash, sendOnlineNote, sendOnlineLead: sendOnlineLead.bind(null, session.principal), current: () => sequence === routeSequence, refresh: () => { void route(); }, admin: session.principal.role === 'admin'});
    else if (parts[0] === 'new') await form(undefined, sequence);
    else if (parts[0] === 'vehicles' && parts[1]) { if (parts[2] === 'edit') await form(parts[1], sequence); else await detail(parts[1], sequence); }
    else await list(sequence);
  } catch (error) {
    if (sequence !== routeSequence) return;
    if (!getToken()) { closeSession(); await login(); flash(error); return; }
    const match = /^#\/(vehicles|leads)\/([\w-]+)(?:\?.*)?$/.exec(location.hash);
    const target: CaptureTarget | undefined = !navigator.onLine && match
      ? {kind: match[1] === 'vehicles' ? 'vehicle' : 'lead', id: match[2], label: `${match[1] === 'vehicles' ? 'Vehicle' : 'Lead'} ${match[2]}`}
      : undefined;
    shell(loadErrorHtml(error) + (!navigator.onLine && /^#\/leads(?:\?|$)/.test(location.hash) ? '<a class="button primary" href="#/leads/new">Add lead</a>' : '') +
      (target ? noteCaptureHtml(target) : ''));
    if (target) bindNoteCapture(target, sendOnlineNote);
    bindLoadRetry(() => { void route(); });
    if (navigator.onLine) flash(error);
  }
}
async function start(): Promise<void> {
  try {
    if (location.hash === '#/terms' || location.hash === '#/privacy') { await route(); return; }
    await finishSignIn();
    if (location.hash.startsWith('#/share/') || location.hash.startsWith('#/invite/')) { await route(); return; }
    if (!getToken()) { await login(); return; }
    const saved = cachedSession();
    let next = saved;
    if (navigator.onLine) {
      try { next = saved ? await captureRequest<Session>(saved.principal, '/session', {}, 'GET') : await api<Session>('/session'); }
      catch (error) {
        if (!saved || ((error as {status?: number}).status !== 401 && navigator.onLine)) throw error;
        if (navigator.onLine) {
          if (!identityMatches(saved.principal)) return;
          adoptSession(saved, true);
          if (!(await hasCaptureWork())) { closeSession(); clearSession(); await login(); return; }
          history.replaceState(null, '', '#/capture');
          await route();
          return;
        }
      }
    }
    if (!next) { await login(); return; }
    if (!identityMatches(next.principal)) return;
    adoptSession(next);
    await route();
  }
  catch (error) { await login(); flash(error); }
}
const mcpOAuth = new URLSearchParams(location.search).has('mcp_oauth');
// Cross-tab session sync (#190): sign-out or an account change in another
// tab must not leave this tab showing a stale session or another user's data.
onSharedSessionChange(kind => {
  if (mcpOAuth || !session) return;
  if (kind === 'signed-out') { closeSession(); void login(); }
  else if (kind === 'account-changed') { closeSession(); void start(); }
  else if (identityMatches(session.principal) && !tokenExpired(getToken() ?? '')) resumeCapture();
});
window.addEventListener('hashchange', () => { if (!mcpOAuth) void route(); });
if (mcpOAuth) void import('./mcp-oauth').then(({mountMcpOAuth}) => mountMcpOAuth(app, cognito));
else void start();

document.addEventListener('vehicle-photo-prep-approved', event => {
  const vehicle = (event as CustomEvent<VehicleView>).detail;
  if (location.hash === `#/vehicles/${vehicle.id}`) void route();
});

function refreshCapturePolicy(): void {
  const current = session;
  if (!current || !navigator.onLine) return;
  void captureRequest<Session>(current.principal, '/session', {}, 'GET').then(next => {
    if (session !== current || !identityMatches(next.principal)) return;
    current.offlineCaptureEnabled = next.offlineCaptureEnabled;
    rememberSession();
    paintCapture();
  }).catch(error => { if (session === current && (error as {status?: number}).status === 401) pauseCapture(); });
}
window.addEventListener('online', () => {
  onlineControls(); paintQuickEntryConnection(); paintCapture(); void syncCapture('automatic'); refreshCapturePolicy();
});
window.addEventListener('offline', () => { onlineControls(); paintQuickEntryConnection(); paintCapture(); });
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) { void syncCapture('automatic'); refreshCapturePolicy(); }
});
document.addEventListener('offline-capture-setting', event => {
  if (!session) return;
  session.offlineCaptureEnabled = (event as CustomEvent<boolean>).detail;
  rememberSession();
  paintCapture();
});
window.addEventListener('storage', event => {
  if (event.key !== captureSessionKey || !session) return;
  const saved = cachedSession();
  if (!saved || !belongs(saved.principal, session.principal)) return;
  session.offlineCaptureEnabled = saved.offlineCaptureEnabled;
  paintCapture();
});
