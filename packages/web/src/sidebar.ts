import { escapeHtml as e } from './format';

export function sidebarUserHtml(user: {name: string; email: string | null} | null | undefined): string {
  if (!user) return '';
  const name = user.name.trim();
  const initial = Array.from(name)[0]?.toUpperCase() || '?';
  const identity = user.email ? `${name} (${user.email})` : name;
  return `<div class="sidebar-user"><span class="sidebar-avatar" role="img" title="${e(identity)}" aria-label="${e(identity)}">${e(initial)}</span><div class="sidebar-user-text nav-text"><strong>${e(name)}</strong>${user.email ? `<span class="sidebar-user-email">${e(user.email)}</span>` : ''}</div></div>`;
}

export const icon = (paths: string): string => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20" aria-hidden="true">${paths}</svg>`;
export function sidebarToggleIcon(slim: boolean): string {
  return icon(`<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18${slim ? 'm4-13 4 4-4 4' : 'm7-13-4 4 4 4'}"/>`);
}
type Destination = { label: string; href: string; icon: string };
const destination = (label: string, href: string, paths: string): Destination => ({ label, href, icon: icon(paths) });
function sidebarGroups(admin: boolean, pilotOperator: boolean): [string, Destination[]][] {
  return [
    ['Sales', [
      destination('Overview', '#/overview', '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>'),
      destination('Analytics', '#/analytics', '<path d="M3 20h18M6 16v-5m6 5V4m6 12V8"/>'),
      destination('Inventory', '#/', '<path d="m5 10 2-5h10l2 5M4 10h16v8H4zM7 18v2m10-2v2M7 14h1m8 0h1"/>'),
      destination('Equity mining', '#/equity', '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3M11 8v3l2 2"/>'),
      destination('Leads', '#/leads', '<circle cx="12" cy="7" r="4"/><path d="M4 21v-2a8 8 0 0 1 16 0v2"/>'),
      destination('Deals', '#/deals', '<path d="M6 3h8l4 4v14H6zM14 3v5h4M9 12h6m-6 4h6"/>'),
    ]],
    ['Operations', [
      destination('Reconditioning', '#/recon', '<path d="M14.7 6.3a4.5 4.5 0 0 0-6 6L3 18l3 3 5.7-5.7a4.5 4.5 0 0 0 6-6L14 13l-3-3 3.7-3.7z"/>'),
      destination('Service', '#/service', '<path d="M14 4a6 6 0 0 0-7 7l-4 6a3 3 0 0 0 4 4l6-6a6 6 0 0 0 7-7l-4 4-4-4 4-4z"/>'),
      destination('Parts', '#/parts', '<path d="m10 2 4 0 .5 3 2 1 2.5-1 2 3-2 2v4l2 2-2 3-2.5-1-2 1-.5 3h-4l-.5-3-2-1-2.5 1-2-3 2-2v-4L3 8l2-3 2.5 1 2-1z"/><circle cx="12" cy="12" r="3"/>'),
    ]],
    ['Back office', [
      destination('Accounting', '#/accounting', '<rect x="5" y="2" width="14" height="20" rx="2"/><path d="M8 6h8v4H8zM8 14h1m6 0h1m-8 4h1m6 0h1"/>'),
      destination('F&I', '#/fi-products', '<path d="m12 2 8 3v6c0 5-4 8-8 11-4-3-8-6-8-11V5z"/>'),
      destination('Documents', '#/documents', '<path d="M3 6V4h6l3 3h9v13H3z"/>'),
      destination('Compliance', '#/compliance', '<path d="m12 2 8 3v6c0 5-4 8-8 11-4-3-8-6-8-11V5zM8 9l1 1 2-2m2 1h3m-8 5 1 1 2-2m2 1h2"/>'),
      destination('Reports', '#/reports', '<path d="M3 3v18h18M7 17v-5h3v5m3 0V8h3v9m3 0V4h3v13"/>'),
    ]],
    ['Connect', [
      destination('Feeds', '#/feeds', '<circle cx="5" cy="19" r="1"/><path d="M4 11a9 9 0 0 1 9 9M4 4a16 16 0 0 1 16 16"/>'),
      destination('Webhooks', '#/webhooks', '<path d="m10 7 3-3a5 5 0 0 1 7 7l-3 3m-3 3-3 3a5 5 0 0 1-7-7l3-3m1 6 8-8"/>'),
    ]],
    ...(admin && pilotOperator ? [['Pilot', [destination('Ideas review', '#/ideas-review', '<path d="M4 4h16v16H4zM8 8h8M8 12h8M8 16h4"/>'), destination('Pilot requests', '#/pilot-requests', '<path d="M4 4h16v16H4zM4 13h5l2 3h2l2-3h5M8 8h8"/>')]] as [string, Destination[]]] : []),
    ['Workspace', [
      destination('Ideas', '#/ideas', '<path d="M9 18h6m-6 3h6M8 14a6 6 0 1 1 8 0l-1 4H9z"/>'),
      destination('AI connections', '#/ai-connections', '<path d="M8 12h8M9 5H5v14h4m6-14h4v14h-4"/>'),
      destination('Account', '#/account', '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="9" r="3"/><path d="M6 20v-2a6 6 0 0 1 12 0v2"/>'),
      ...(admin ? [destination('Users', '#/users', '<circle cx="9" cy="7" r="3"/><path d="M3 21v-3a6 6 0 0 1 12 0v3M16 4a3 3 0 0 1 0 6m2 4a5 5 0 0 1 3 4v3"/>')] : []),
    ]],
  ];
}

export const sidebarLabels = new Map(sidebarGroups(true, false).flatMap(([, links]) =>
  links.map(({href, label}) => [href, label] as const)));

export function sidebarNavigation(admin: boolean, pilotOperator = false): string {
  return sidebarGroups(admin, pilotOperator).map(([label, links]) => `<div class="nav-group"><p class="nav-label">${label}</p>${links.map(link => `<a href="${link.href}" title="${e(link.label)}" aria-label="${e(link.label)}">${link.icon}<span class="nav-text">${e(link.label)}</span></a>`).join('')}</div>`).join('');
}

export function readSidebarPreference(): boolean {
  try { return localStorage.getItem('freedms-sidebar') === 'slim'; } catch { return false; }
}
export function writeSidebarPreference(slim: boolean): void {
  try { localStorage.setItem('freedms-sidebar', slim ? 'slim' : 'expanded'); } catch { /* Display still works when storage is unavailable. */ }
}
