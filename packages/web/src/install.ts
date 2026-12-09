// In-app install offer UI (issue #269). The visibility decision and the
// deferred-prompt handling live in pwa.ts as pure, tested logic; this module
// is the thin DOM layer: it captures beforeinstallprompt as early as the app
// boots, renders the offer into the sidebar slot on each shell render, and
// wires the tap — prompt() on Chromium, the guide sheet on iOS Safari.
import {
  InstallPromptCapture,
  detectInstallPlatform,
  installOfferMode,
  isIosSafari,
  isStandaloneDisplay,
  readInstallDismissed,
  writeInstallDismissed,
  type BeforeInstallPromptEventLike,
  type InstallOfferMode,
} from './pwa';
import { icon } from './sidebar';

const capture = new InstallPromptCapture();
let listening = false;
let slot: HTMLElement | null = null;

const downloadIcon = icon('<path d="M12 3v11m0 0 4-4m-4 4-4-4"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>');
const shareIcon = icon('<path d="M12 14V4m0 0L8.5 7.5M12 4l3.5 3.5"/><path d="M6 10H5a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-9a1 1 0 0 0-1-1h-1"/>');
const closeIcon = icon('<path d="M6 6l12 12M18 6 6 18"/>');

export function installOfferHtml(mode: InstallOfferMode): string {
  if (mode === 'hidden') return '';
  const label = mode === 'install' ? 'Install freeDMS' : 'Add to Home Screen';
  const glyph = mode === 'install' ? downloadIcon : shareIcon;
  return `<div class="install-cta"><button type="button" class="install-button" data-install-action title="${label}" aria-label="${label}">${glyph}<span class="nav-text">${label}</span></button><button type="button" class="install-dismiss" data-install-dismiss title="Dismiss" aria-label="Dismiss install suggestion">${closeIcon}</button></div>`;
}

// The iOS guide: visual and brief — the Share icon, the one row to tap, and a
// pointer toward the bottom toolbar where Share lives in Safari. It never
// claims the button installs; iOS offers no install API.
export function iosInstallGuideHtml(): string {
  return `<div class="install-guide-backdrop" data-install-guide><section class="install-guide" role="dialog" aria-modal="true" aria-label="Add freeDMS to your Home Screen">
    <button type="button" class="install-guide-close" data-install-guide-close aria-label="Close">${closeIcon}</button>
    <h2>Add freeDMS to your Home Screen</h2>
    <ol class="install-guide-steps">
      <li>${shareIcon}<span>Tap <strong>Share</strong> in the toolbar below.</span></li>
      <li class="install-guide-target">${icon('<rect x="3" y="3" width="18" height="18" rx="4"/><path d="M12 8v8m-4-4h8"/>')}<span>Tap <strong>Add to Home Screen</strong>.</span></li>
      <li>${icon('<path d="M5 13l4 4L19 7"/>')}<span>Tap <strong>Add</strong>. freeDMS opens like an app.</span></li>
    </ol>
    <div class="install-guide-pointer" aria-hidden="true"></div>
  </section></div>`;
}

export function currentInstallOfferMode(): InstallOfferMode {
  const userAgent = navigator.userAgent;
  return installOfferMode({
    standalone: isStandaloneDisplay({
      displayModeStandalone: window.matchMedia('(display-mode: standalone)').matches,
      navigatorStandalone: (navigator as {standalone?: boolean}).standalone,
    }),
    dismissed: readInstallDismissed(),
    promptAvailable: capture.available,
    platform: detectInstallPlatform(userAgent, navigator.maxTouchPoints),
    iosSafari: isIosSafari(userAgent),
  });
}

function render(): void {
  if (!slot || !slot.isConnected) return;
  slot.innerHTML = installOfferHtml(currentInstallOfferMode());
  slot.querySelector('[data-install-action]')?.addEventListener('click', () => { void onInstallAction(); });
  slot.querySelector('[data-install-dismiss]')?.addEventListener('click', () => {
    writeInstallDismissed();
    render();
  });
}

async function onInstallAction(): Promise<void> {
  if (currentInstallOfferMode() === 'install') {
    await capture.promptInstall();
    render();
    return;
  }
  openIosGuide();
}

function openIosGuide(): void {
  closeIosGuide();
  document.body.insertAdjacentHTML('beforeend', iosInstallGuideHtml());
  const backdrop = document.querySelector<HTMLElement>('[data-install-guide]')!;
  const close = backdrop.querySelector<HTMLButtonElement>('[data-install-guide-close]')!;
  close.focus();
  close.addEventListener('click', closeIosGuide);
  backdrop.addEventListener('click', event => { if (event.target === backdrop) closeIosGuide(); });
  backdrop.addEventListener('keydown', event => { if (event.key === 'Escape') closeIosGuide(); });
}

function closeIosGuide(): void {
  document.querySelector('[data-install-guide]')?.remove();
}

// Bind the window listeners once, as early as the app boots: the browser can
// fire beforeinstallprompt before the first shell render, and the event is
// lost if nobody is listening yet.
export function initInstallOffer(): void {
  if (listening) return;
  listening = true;
  window.addEventListener('beforeinstallprompt', event => {
    capture.capture(event as unknown as BeforeInstallPromptEventLike);
    render();
  });
  window.addEventListener('appinstalled', () => {
    capture.clear();
    render();
  });
}

export function mountInstallOffer(root: ParentNode): void {
  slot = root.querySelector<HTMLElement>('#install-slot');
  render();
}
