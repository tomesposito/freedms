// PWA support for the dealer app (issue #206): service-worker registration
// plus the cache policy the worker in public/sw.js implements. The policy
// lives here as pure functions so tests can pin it down; public/sw.js is a
// plain script (service workers cannot be ES modules from the app bundle)
// and its cache name is asserted against PWA_CACHE_NAME by the tests.
//
// Policy, in one place:
// - Only the static app shell is ever cached: the HTML entry, built assets,
//   the manifest and the icons. Tenant data is never cached.
// - /api/* and /public/* are data paths (the API and public inventory/feeds)
//   and are never intercepted for caching, on any origin.
// - Navigations are network-first so a new deploy is never hidden behind a
//   stale shell; the cached shell (or the offline page) only appears when
//   the network is gone, and it shows the app's normal load-error state
//   rather than any cached record, because no API response is ever cached.

export const PWA_CACHE_VERSION = 1;
export const PWA_CACHE_NAME = `freedms-shell-v${PWA_CACHE_VERSION}`;
export const PWA_SERVICE_WORKER_URL = '/sw.js';
export const PWA_OFFLINE_URL = '/offline.html';

const DATA_PATH_PREFIXES = ['/api/', '/public/'];
const SHELL_EXTENSIONS = new Set([
  'html', 'js', 'mjs', 'css', 'svg', 'png', 'jpg', 'jpeg', 'webp', 'ico',
  'webmanifest', 'woff', 'woff2', 'json',
]);

export type PwaRequestKind = 'navigation' | 'shell' | 'data' | 'other';

export function classifyPwaRequest(input: {method: string; url: string; mode?: string}, origin: string): PwaRequestKind {
  if (input.method !== 'GET') return 'other';
  let url: URL;
  try {
    url = new URL(input.url);
  } catch {
    return 'other';
  }
  if (DATA_PATH_PREFIXES.some(prefix => url.pathname.startsWith(prefix)) || url.pathname === '/api' || url.pathname === '/public') return 'data';
  if (url.origin !== origin) return 'other';
  if (input.mode === 'navigate') return 'navigation';
  const extension = url.pathname.split('.').pop()?.toLowerCase() ?? '';
  if (url.pathname === '/' || SHELL_EXTENSIONS.has(extension)) return 'shell';
  return 'other';
}

export interface ServiceWorkerContainerLike {
  register: (url: string, options?: {scope?: string}) => Promise<unknown>;
}

// Registers the shell service worker. Returns undefined (a no-op) wherever
// service workers are unavailable — insecure contexts, older browsers — so
// the app behaves exactly as before there.
export function registerServiceWorker(container: ServiceWorkerContainerLike | undefined): Promise<unknown> | undefined {
  if (!container) return undefined;
  return container.register(PWA_SERVICE_WORKER_URL, {scope: '/'});
}

// Background Sync for the capture queue (issue #274, slice 3 of offline
// capture). A bonus path only, per the ruled design: where the platform
// offers it (Chromium), the page registers this tag when work is queued
// and the worker's `sync` handler messages open clients to run their
// normal sync. iOS offers an installed PWA no background execution, so
// sync-on-open/foreground stays the designed path there and no copy
// implies otherwise. The worker cannot sync on its own — the queue's
// session lives in the page — so the tag is a wake-up nudge, never a
// delivery promise.
export const CAPTURE_BACKGROUND_SYNC_TAG = 'freedms-capture-sync';

export interface BackgroundSyncRegistrationLike {
  sync?: {register: (tag: string) => Promise<void> | void};
}

// Registers the capture tag on a service-worker registration. Returns
// false (a no-op) wherever Background Sync is unavailable, and swallows
// a rejected registration — the queue's own retry schedule is unaffected
// either way.
export async function registerCaptureBackgroundSync(
  registration: BackgroundSyncRegistrationLike | undefined | null,
): Promise<boolean> {
  if (!registration?.sync?.register) return false;
  try {
    await registration.sync.register(CAPTURE_BACKGROUND_SYNC_TAG);
    return true;
  } catch {
    return false;
  }
}

// In-app install offer (issue #269). The decision logic lives here as pure
// functions over injected environment facts, in the same style as the cache
// policy above, so tests pin the visibility rules without a browser:
// - Chromium fires beforeinstallprompt; the captured event makes the offer
//   a real one-tap install ("Install freeDMS").
// - iOS Safari has no install API, so the offer is an honestly labeled
//   "Add to Home Screen" button that opens a short visual guide sheet.
// - The offer never shows when the app is already installed (standalone),
//   after the dealer dismisses it (remembered in localStorage — UI state,
//   not tenant data), or inside an in-app webview that cannot install.

export const PWA_INSTALL_DISMISSED_KEY = 'freedms-install-dismissed';

export interface KeyValueStoreLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

function browserStore(): KeyValueStoreLike | undefined {
  try { return globalThis.localStorage; } catch { return undefined; }
}

export function readInstallDismissed(store: KeyValueStoreLike | undefined = browserStore()): boolean {
  try { return store?.getItem(PWA_INSTALL_DISMISSED_KEY) === 'yes'; } catch { return false; }
}

export function writeInstallDismissed(store: KeyValueStoreLike | undefined = browserStore()): void {
  try { store?.setItem(PWA_INSTALL_DISMISSED_KEY, 'yes'); } catch { /* The offer still hides for this session when storage is unavailable. */ }
}

export type InstallPlatform = 'ios' | 'chromium' | 'other';

// iPadOS 13+ reports a desktop Macintosh user agent; touch points give it away.
export function detectInstallPlatform(userAgent: string, maxTouchPoints = 0): InstallPlatform {
  if (/iPhone|iPad|iPod/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1)) return 'ios';
  if (/Chrome\/|Chromium\/|Edg\//.test(userAgent)) return 'chromium';
  return 'other';
}

const IOS_WEBVIEW_MARKERS = ['FBAN', 'FBAV', 'Instagram', 'Line/', 'MicroMessenger', 'Twitter for iPhone', 'Snapchat'];

// True only for real iOS Safari: third-party iOS browsers (CriOS/FxiOS/EdgiOS)
// put the Share action elsewhere, and in-app webviews cannot install at all,
// so neither gets the Safari-anchored guide.
export function isIosSafari(userAgent: string): boolean {
  if (detectInstallPlatform(userAgent) !== 'ios') return false;
  if (/CriOS|FxiOS|EdgiOS|OPiOS/.test(userAgent)) return false;
  if (IOS_WEBVIEW_MARKERS.some(marker => userAgent.includes(marker))) return false;
  return userAgent.includes('Safari');
}

// Installed means either signal: the display-mode media query (Chromium,
// modern iOS) or the legacy navigator.standalone flag (older iOS).
export function isStandaloneDisplay(input: {displayModeStandalone: boolean; navigatorStandalone?: boolean}): boolean {
  return input.displayModeStandalone || input.navigatorStandalone === true;
}

export type InstallOfferMode = 'install' | 'ios-guide' | 'hidden';

export interface InstallVisibilityFacts {
  standalone: boolean;
  dismissed: boolean;
  promptAvailable: boolean;
  platform: InstallPlatform;
  iosSafari: boolean;
}

export function installOfferMode(facts: InstallVisibilityFacts): InstallOfferMode {
  if (facts.standalone || facts.dismissed) return 'hidden';
  if (facts.promptAvailable) return 'install';
  if (facts.platform === 'ios' && facts.iosSafari) return 'ios-guide';
  return 'hidden';
}

export interface BeforeInstallPromptEventLike {
  preventDefault: () => void;
  prompt: () => Promise<void> | void;
  userChoice: Promise<{outcome: 'accepted' | 'dismissed'}>;
}

// Holds the deferred beforeinstallprompt event between the browser firing
// it (possibly before the app shell renders) and the dealer tapping Install.
// The event is single-use: prompting consumes it, and appinstalled clears it.
export class InstallPromptCapture {
  private deferred: BeforeInstallPromptEventLike | null = null;

  capture(event: BeforeInstallPromptEventLike): void {
    event.preventDefault();
    this.deferred = event;
  }

  get available(): boolean { return this.deferred !== null; }

  clear(): void { this.deferred = null; }

  async promptInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
    const event = this.deferred;
    if (!event) return 'unavailable';
    this.deferred = null;
    await event.prompt();
    const choice = await event.userChoice;
    return choice.outcome;
  }
}
