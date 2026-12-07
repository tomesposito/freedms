import { reconMedianMinCars, reconStallDays, type OverviewSection, type ReconBoard, type ReconBoardCar, type ReconProposal } from '@freedms/shared';
import type { UI } from './desking';
import { currency, escapeHtml as e } from './format';
import { loadErrorHtml, bindLoadRetry } from './load-error';

/** Recon board page (#231, slice 2): the daily work queue for cars between
 * stocked and ready. All figures come from GET /recon/board — one server
 * calculation path, reconciled to the vehicle records. Proposals never
 * write: Approve opens the vehicle record; Dismiss is session-only. */

const value = <T>(section?: OverviewSection<T>) => section?.status === 'fulfilled' ? section.value : undefined;
const skeleton = '<div class="overview-skeleton" aria-hidden="true"></div>';
const retry = '<p role="alert">This section could not be loaded. <button data-retry>Retry</button></p>';
const header = '<div class="overview-header"><p class="eyebrow">Your store</p><h1>Reconditioning</h1><p class="muted">Every car between the day it arrived and the day it can sell — where each one is, and what it is waiting on.</p></div>';
const initials = (name: string) => name.split(/\s+/).filter(Boolean).map(part => part[0]).slice(0, 2).join('').toUpperCase();

function tiles(data?: ReconBoard) {
  const t = value(data?.tiles);
  const card = (label: string, content: string, warning = false) =>
    `<section class="card overview-tile${warning ? ' overview-warning' : ''}"><span>${label}</span>${content}</section>`;
  if (!data) return [card('Cars in recon', skeleton), card('Median days to ready', skeleton), card('Waiting longest', skeleton)].join('');
  if (!t) return [card('Cars in recon', retry), card('Median days to ready', retry), card('Waiting longest', retry)].join('');
  const median = t.medianDaysToReady !== null
    ? `<strong>${t.medianDaysToReady} days</strong><small>${t.finishedInWindow} cars finished in the last 90 days · counted from the day recon started</small>`
    : `<strong>—</strong><small>Median days to ready needs ${reconMedianMinCars} finished cars, counted from the day recon started. ${t.finishedInWindow === 0 ? 'None have finished yet.' : `${t.finishedInWindow} ${t.finishedInWindow === 1 ? 'has' : 'have'} finished in the last 90 days.`}</small>`;
  const waiting = t.waitingLongest
    ? `<strong>Stock ${e(t.waitingLongest.stockNumber)}</strong><small>${t.waitingLongest.daysInStep} days on ${e(t.waitingLongest.step)} — ${e(t.waitingLongest.vehicle)}</small>`
    : '<strong>—</strong><small>No car is waiting on a step.</small>';
  return [
    card('Cars in recon', `<strong>${t.carsInRecon}</strong><small>${currency(t.costTiedUp)} of cost tied up in them</small>`),
    card('Median days to ready', median),
    card('Waiting longest', waiting, Boolean(t.waitingLongest && t.waitingLongest.daysInStep >= reconStallDays)),
  ].join('');
}

function carCard(car: ReconBoardCar) {
  const record = `#/vehicles/${encodeURIComponent(car.id)}`;
  const move = car.currentStep === null || car.currentStepId === null ? ''
    : car.currentStepState === 'not-started'
      ? `<button type="button" class="primary" data-move="${e(car.id)}" data-step="${e(car.currentStepId!)}" data-version="${car.version}" data-to="in-progress">Start</button>`
      : `<button type="button" class="primary" data-move="${e(car.id)}" data-step="${e(car.currentStepId!)}" data-version="${car.version}" data-to="done">Mark done</button>`;
  const owner = car.ownerName
    ? `<span class="recon-owner" title="${e(car.ownerName)}">${e(initials(car.ownerName))}</span> <span class="muted">${e(car.ownerName)}</span>`
    : '<span class="muted">No owner</span>';
  return `<article class="recon-card${car.daysInStep >= reconStallDays && car.currentStep !== null ? ' recon-card-warn' : ''}">
    <div class="recon-card-head"><strong>${e(car.vehicle)}</strong></div>
    <small class="muted">Stock ${e(car.stockNumber)}</small>
    <div class="recon-card-row"><span>${car.currentStep === null ? 'Finished — waiting to be marked available' : `${car.daysInStep} day${car.daysInStep === 1 ? '' : 's'} in step`}</span><strong>${currency(car.reconCost)}</strong></div>
    <div class="recon-card-row"><span class="muted">${car.daysSinceStocked} days since stocked</span>${owner}</div>
    ${car.blockedNote ? `<p><span class="recon-blocked-flag">Blocked — waiting on: ${e(car.blockedNote.replace(/^waiting on:\s*/i, ''))}</span></p>` : ''}
    <div class="form-actions recon-actions">${move}<a class="button" href="${record}">Vehicle record</a></div>
  </article>`;
}

function proposalHtml(p: ReconProposal, scope: string) {
  const record = `#/vehicles/${encodeURIComponent(p.id)}`;
  const href = p.kind === 'ready' ? record : `${record}?section=recon`;
  const key = JSON.stringify(['recon', scope, p.id, p.kind]);
  let dismissed = false;
  try { dismissed = sessionStorage.getItem(key) === '1'; } catch {}
  if (dismissed) return 'Dismissed this session';
  const title = p.kind === 'ready' ? 'Mark it available?' : p.kind === 'no-plan' ? 'Start the pipeline' : 'Chase this step';
  return `<div><strong>${e(title)}</strong><p>${e(p.basis)}</p><a class="button primary" href="${e(href)}">Open</a> <button data-dismiss="${e(key)}">Dismiss</button></div>`;
}

export function reconBoardHtml(data?: ReconBoard, scope = '') {
  const t = value(data?.tiles), g = value(data?.groups), s = value(data?.stalled), r = value(data?.ready);
  const empty = data !== undefined && t !== undefined && t.carsInRecon === 0;
  const groupsHtml = !data ? skeleton : !g ? retry
    : (g.shown < g.total ? `<p class="muted">Showing the ${g.shown} longest waits of ${g.total} cars with a current step.</p>` : '') +
      g.groups.map(group => `<section class="recon-group"><h3>${e(group.step)} · <strong>${group.cars.length}</strong></h3>${group.cars.map(carCard).join('')}</section>`).join('');
  const stalledHtml = !data ? skeleton : !s ? retry
    : s.total === 0 ? '<p>No car has waited 5 days in one step, and no car is sitting with work unstarted.</p>'
      : (s.total > s.rows.length ? `<p>Showing the ${s.rows.length} longest waits of ${s.total}.</p>` : '') +
        '<div class="table-wrap"><table><thead><tr><th>Vehicle / stock</th><th>Waiting on</th><th>Days</th><th>Proposal</th></tr></thead><tbody>' +
        s.rows.map(p => `<tr><td><a href="#/vehicles/${encodeURIComponent(p.id)}">${e(p.vehicle)}</a><br><small class="muted">Stock ${e(p.stockNumber)}</small></td><td>${e(p.step ?? '')}</td><td>${p.days}</td><td>${proposalHtml(p, scope)}</td></tr>`).join('') +
        '</tbody></table></div>';
  const readyHtml = !data ? ''
    : !r ? `<section class="card"><h2>Ready — your call</h2>${retry}</section>`
    : r.rows.length === 0 ? ''
    : `<section class="card"><h2>Ready — your call</h2>${r.total > r.rows.length ? `<p>Showing ${r.rows.length} of ${r.total} finished cars.</p>` : ''}${r.rows.map(p => proposalHtml(p, scope)).join('')}</section>`;
  return header + '<div class="analytics-page"><div class="overview-tiles">' + tiles(data) + '</div>' +
    (empty
      ? '<section class="card overview-empty"><div class="empty-icon" aria-hidden="true">◇</div><h2>Nothing is in reconditioning</h2><p>When a car you stock needs work before it can sell, set it to In recon and it will appear here with its steps. If cars are on the lot and none is in recon, that is good news.</p><a class="button" href="#/">View inventory</a> <a class="button primary" href="#/new">Add vehicle</a></section>'
      : `<div class="recon-board">${groupsHtml}</div><section class="card"><h2>Stalled — needs a decision</h2>${stalledHtml}</section>${readyHtml}`) +
    '</div>';
}

export async function reconBoardRoute(ui: UI, scope: string) {
  ui.shell(reconBoardHtml());
  try {
    const data = await ui.api<ReconBoard>('/recon/board');
    if (!ui.current()) return;
    if (Object.values(data).every(section => section.status === 'rejected')) throw new Error('The recon board could not be loaded.');
    ui.shell(reconBoardHtml(data, scope));
    document.querySelectorAll('[data-retry]').forEach(b => b.addEventListener('click', ui.refresh));
    document.querySelectorAll<HTMLButtonElement>('[data-dismiss]').forEach(b => b.onclick = () => {
      try { sessionStorage.setItem(b.dataset.dismiss!, '1'); } catch {}
      b.parentElement!.textContent = 'Dismissed this session';
    });
    document.querySelectorAll<HTMLButtonElement>('[data-move]').forEach(b => b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        await ui.api(`/vehicles/${b.dataset.move}/recon/steps/${b.dataset.step}`, 'POST', {version: Number(b.dataset.version), to: b.dataset.to});
        ui.refresh();
      } catch (error) { ui.flash(error); b.disabled = false; }
    }));
  } catch (error) { if (ui.current()) { ui.shell(header + loadErrorHtml(error)); bindLoadRetry(ui.refresh); } }
}
