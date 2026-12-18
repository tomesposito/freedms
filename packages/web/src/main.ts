import { requestCapture, requestCaptureStatus } from './capture-request';
import { sendQueuedPhoto } from './capture-photo';
import { belongs, type CaptureAck, type CaptureItem, type CaptureTarget } from './capture-queue';
import { bindCaptureQueue, bindNoteCapture, hasCaptureWork, localLeadTarget, noteCaptureHtml, offlineQueueHtml, paint as paintCapture, pauseCapture, resumeCapture, setCaptureSession, setCaptureVehicleLister, syncCapture, warnAndSignOut } from './capture-ui';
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
import { buyerRoute } from './retail';
import type { ApiEnvelope, LeadView, Session, VehicleView } from '@freedms/shared';
import { escapeHtml as e } from './format';
import { mountLogin } from './login';
import { authFlow, cognito, storeTokens, freshToken, refreshSession, clearSession, finishSignIn, getToken, tokenPrincipal, tokenExpired, sessionEpoch, localMode, setToken, signIn, signOut, onSharedSessionChange } from './auth';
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
let workspace: typeof import('./workspace') | undefined;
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
  workspace?.resetAssistant();
  workspace?.clearDrafts();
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

let routeSequence = 0;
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
  const {mountCommandBar, commandBarHtml, mountAssistant} = workspace!;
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
  const activeSession = session;
  const controls = {shell, flash, current: () => sequence === routeSequence, refresh: () => { void route(); }, admin: session.principal.role === 'admin'};
  const ui = {api, ...controls};
  // A slower import must never mount a previous route after navigation or sign-out.
  async function run<T>(loading: Promise<T>, render: (module: T) => Promise<void>) {
    const module = await loading;
    if (ui.current()) await render(module);
  }
  try {
    workspace ??= await import('./workspace');
    if (!ui.current()) return;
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
      if (parts[2] === 'compliance' && parts[1]) await run(import('./compliance'), ({dealComplianceRoute}) => dealComplianceRoute(parts[1], ui));
      else if (parts[2] === 'credit' && parts[1]) await run(import('./credit'), ({creditRoute}) => creditRoute(parts[1], ui));
      else if (parts[2] === 'jacket' && parts[1]) await run(import('./jacket'), ({jacketRoute}) => jacketRoute(parts[1], ui));
      else await run(import('./desking'), ({dealsRoute}) => dealsRoute(parts, ui));
    }
    else if (parts[0] === 'migration') await run(import('./migration'), ({migrationRoute}) => migrationRoute(ui));
    else if (parts[0] === 'import') await run(import('./import'), ({importRoute}) => importRoute(ui));
    else if (parts[0] === 'overview') await run(import('./overview'), ({overviewRoute}) => overviewRoute(ui));
    else if (parts[0] === 'analytics') await run(import('./lot-analytics'), ({analyticsRoute}) => analyticsRoute(ui, JSON.stringify([activeSession.principal.tenantId, activeSession.principal.userId])));
    else if (parts[0] === 'recon') await run(import('./recon-board'), ({reconBoardRoute}) => reconBoardRoute(ui, JSON.stringify([activeSession.principal.tenantId, activeSession.principal.userId])));
    else if (parts[0] === 'reports') await run(import('./reports'), ({reportsRoute}) => reportsRoute({...ui, download}));
    else if (parts[0] === 'parts') await run(import('./parts'), ({partsRoute}) => partsRoute(parts, ui));
    else if (parts[0] === 'service') await run(import('./service'), ({serviceRoute}) => serviceRoute(parts, {api, apiEnvelope, ...controls}));
    else if (parts[0] === 'compliance') await run(import('./compliance'), ({complianceRoute}) => complianceRoute(ui, parts[1]));
    else if (parts[0] === 'documents') await run(import('./documents'), ({documentsRoute}) => documentsRoute(ui));
    else if (parts[0] === 'pilot-requests') await run(import('./pilot-requests'), ({pilotRequestsRoute}) => pilotRequestsRoute(ui, activeSession.canManagePilotRequests === true, parts[1]));
    else if (parts[0] === 'ai-connections') await run(import('./ai-connections'), ({aiConnectionsRoute}) => aiConnectionsRoute(ui));
    else if (parts[0] === 'ideas') await run(import('./ideas'), ({ideasRoute}) => ideasRoute(ui, activeSession.principal.userId));
    else if (parts[0] === 'ideas-review') await run(import('./ideas'), ({ideasQueueRoute}) => ideasQueueRoute(ui, activeSession.canManagePilotRequests === true));
    else if (parts[0] === 'users') await run(import('./users'), ({usersRoute}) => usersRoute({...ui, refresh: () => { void start(); }}, activeSession.principal.tenantId, !localMode));
    else if (parts[0] === 'webhooks') await run(import('./webhooks'), ({webhooksRoute}) => webhooksRoute(ui));
    else if (parts[0] === 'account' && parts[1] === 'assistant') await run(import('./assistant-admin'), ({assistantAdminRoute}) => assistantAdminRoute(ui));
    else if (parts[0] === 'account') await run(import('./mfa'), ({accountRoute}) => accountRoute(ui, {}, !localMode, cognito));
    else if (parts[0] === 'feeds') await run(import('./feed'), ({feedRoute}) => feedRoute({...ui, download}));
    else if (parts[0] === 'accounting') await run(import('./accounting'), ({accountingRoute}) => accountingRoute(parts, ui));
    else if (parts[0] === 'fi-products') await run(import('./fi'), ({fiRoute}) => fiRoute(ui));
    else if (parts[0] === 'leads' || parts[0] === 'equity') {
      const leadControls = {...controls, sendOnlineNote, sendOnlineLead: sendOnlineLead.bind(null, activeSession.principal)};
      if (parts[1] === 'new') await workspace.newLeadRoute({api, apiEnvelope, ...leadControls});
      else await run(import('./crm'), ({crmRoute}) => crmRoute(parts, {api, apiEnvelope, ...leadControls}));
    }
    else await run(import('./inventory'), ({inventoryRoute}) => inventoryRoute(parts, {...ui, base, apiEnvelope, sendOnlineNote, errorMessage}));
  } catch (error) {
    if (sequence !== routeSequence) return;
    if (!getToken()) { closeSession(); await login(); flash(error); return; }
    if (!workspace) {
      app.innerHTML = loadErrorHtml(error);
      bindLoadRetry(() => { void route(); });
      return;
    }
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
  onlineControls(); workspace?.paintQuickEntryConnection(); paintCapture(); void syncCapture('automatic'); refreshCapturePolicy();
});
window.addEventListener('offline', () => { onlineControls(); workspace?.paintQuickEntryConnection(); paintCapture(); });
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
