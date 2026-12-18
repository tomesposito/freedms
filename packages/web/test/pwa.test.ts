import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import {
  PWA_CACHE_NAME,
  PWA_CACHE_VERSION,
  PWA_INSTALL_DISMISSED_KEY,
  PWA_OFFLINE_URL,
  PWA_SERVICE_WORKER_URL,
  InstallPromptCapture,
  classifyPwaRequest,
  detectInstallPlatform,
  installOfferMode,
  isIosSafari,
  isStandaloneDisplay,
  readInstallDismissed,
  registerCaptureBackgroundSync,
  registerServiceWorker,
  writeInstallDismissed,
  CAPTURE_BACKGROUND_SYNC_TAG,
} from '../src/pwa.js';
import { installOfferHtml, iosInstallGuideHtml } from '../src/install.js';

const webRoot = new URL('../', import.meta.url);
const publicFile = (name: string) => new URL(`public/${name}`, webRoot);
const readPublic = (name: string) => readFileSync(publicFile(name), 'utf8');

test('sign-in defers signed-in screens and the workspace includes offline lead entry', async () => {
  // Follow transitive imports too. A shared formatter can accidentally pull
  // an entire screen back into the shell.
  const {metafile} = await build({
    absWorkingDir: fileURLToPath(webRoot), entryPoints: ['src/main.ts'],
    bundle: true, format: 'esm', packages: 'external', outdir: 'dist',
    write: false, metafile: true,
  });
  function staticImports(entry: string) {
    const paths = new Set([entry]);
    for (const path of paths) {
      for (const dependency of metafile.inputs[path]?.imports ?? []) {
        if (dependency.kind !== 'dynamic-import') paths.add(dependency.path);
      }
    }
    return paths;
  }
  const login = staticImports('src/main.ts');
  assert.ok(login.has('amazon-cognito-identity-js'));
  for (const path of ['src/workspace.ts', 'src/assistant.ts', 'src/inventory.ts', 'src/lead-entry.ts', 'src/crm.ts',
    'src/service.ts', 'src/accounting.ts', 'echarts/core', 'qrcode-generator', '@zxing/browser', '@zxing/library']) {
    assert.ok(!login.has(path), `${path} must stay out of the sign-in bundle`);
  }
  const workspace = staticImports('src/workspace.ts');
  assert.ok(workspace.has('src/lead-entry.ts'));
  assert.ok(!workspace.has('src/crm.ts'));
});

function pngSize(name: string): {width: number; height: number} {
  const bytes = readFileSync(publicFile(name));
  assert.equal(bytes.subarray(1, 4).toString('ascii'), 'PNG', `${name} is a PNG`);
  return {width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20)};
}

interface ManifestIcon {src: string; sizes: string; type: string; purpose?: string}
interface Manifest {name: string; short_name: string; start_url: string; scope: string; display: string; theme_color: string; background_color: string; icons: ManifestIcon[]}
const manifest = JSON.parse(readPublic('manifest.webmanifest')) as Manifest;

test('manifest makes the dealer app installable with the navy chrome', () => {
  assert.equal(manifest.name, 'freeDMS');
  assert.equal(manifest.short_name, 'freeDMS');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.theme_color, '#0B1F2C');
  assert.equal(manifest.background_color, '#0B1F2C');
});

test('manifest icons exist at the declared sizes and purposes are honest', () => {
  for (const sizes of ['192x192', '512x512']) {
    const icon = manifest.icons.find(candidate => candidate.sizes === sizes && (candidate.purpose ?? 'any').split(' ').includes('any'));
    assert.ok(icon, `manifest declares a ${sizes} icon`);
    assert.equal(icon.type, 'image/png');
    assert.ok((icon.purpose ?? 'any').split(' ').includes('any'), `${sizes} icon is usable as a regular icon`);
    const [width, height] = sizes.split('x').map(Number);
    assert.deepEqual(pngSize(icon.src.replace(/^\//, '')), {width, height});
  }
  const maskable = manifest.icons.find(icon => (icon.purpose ?? '').split(' ').includes('maskable'));
  assert.ok(maskable, 'manifest declares a maskable icon');
  const [width, height] = maskable.sizes.split('x').map(Number);
  assert.ok(width >= 192 && width === height, 'maskable icon is square and large enough');
  assert.deepEqual(pngSize(maskable.src.replace(/^\//, '')), {width, height});
});

test('apple touch icon is a square 180x180 PNG', () => {
  assert.deepEqual(pngSize('apple-touch-icon.png'), {width: 180, height: 180});
});

test('the HTML entry links the manifest and the Apple install metadata', () => {
  const html = readFileSync(new URL('index.html', webRoot), 'utf8');
  assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest">/);
  assert.match(html, /<link rel="apple-touch-icon" href="\/apple-touch-icon\.png">/);
  assert.match(html, /name="apple-mobile-web-app-capable" content="yes"/);
  assert.match(html, /name="mobile-web-app-capable" content="yes"/);
  assert.match(html, /name="theme-color" content="#0B1F2C"/);
});

test('request classification never treats tenant data as shell', () => {
  const origin = 'https://app.freedms.co';
  const kind = (method: string, url: string, mode?: string) => classifyPwaRequest({method, url, mode}, origin);
  assert.equal(kind('GET', `${origin}/`, 'navigate'), 'navigation');
  assert.equal(kind('GET', `${origin}/#/vehicles`, 'navigate'), 'navigation');
  assert.equal(kind('GET', `${origin}/assets/index-abc123.js`), 'shell');
  assert.equal(kind('GET', `${origin}/manifest.webmanifest`), 'shell');
  assert.equal(kind('GET', `${origin}/icons/icon-512.png`), 'shell');
  // Data paths are data even when they look like documents or downloads.
  assert.equal(kind('GET', `${origin}/api/session`), 'data');
  assert.equal(kind('GET', `${origin}/api/reports/inventory.csv`), 'data');
  assert.equal(kind('GET', `${origin}/public/tenant/facebook.csv`), 'data');
  assert.equal(kind('GET', `${origin}/api`, 'navigate'), 'data');
  // Writes and other origins are never the shell worker's business.
  assert.equal(kind('POST', `${origin}/api/vehicles`), 'other');
  assert.equal(kind('POST', `${origin}/`), 'other');
  assert.equal(kind('GET', 'https://cdn.example.com/assets/index.js'), 'other');
});

test('service worker registration targets the root-scope worker and is a no-op without support', async () => {
  const calls: Array<{url: string; options?: {scope?: string}}> = [];
  const result = registerServiceWorker({register: async (url, options) => { calls.push({url, options}); return 'registration'; }});
  assert.equal(await result, 'registration');
  assert.deepEqual(calls, [{url: PWA_SERVICE_WORKER_URL, options: {scope: '/'}}]);
  assert.equal(PWA_SERVICE_WORKER_URL, '/sw.js');
  assert.equal(registerServiceWorker(undefined), undefined);
});

test('the shipped service worker implements the tested cache policy', () => {
  assert.ok(existsSync(publicFile('sw.js')), 'public/sw.js exists so it is served from the app origin root');
  const worker = readPublic('sw.js');
  assert.ok(worker.includes(`const CACHE_NAME = '${PWA_CACHE_NAME}';`), 'worker cache name matches PWA_CACHE_NAME');
  assert.match(PWA_CACHE_NAME, new RegExp(`^freedms-shell-v${PWA_CACHE_VERSION}$`));
  // Data paths are excluded before any caching branch.
  assert.match(worker, /pathname\.startsWith\('\/api\/'\)/);
  assert.match(worker, /pathname\.startsWith\('\/public\/'\)/);
  assert.match(worker, /if \(isDataPath\(url\.pathname\)\) return;/);
  // Navigations are network-first; activation drops older shell caches.
  assert.match(worker, /request\.mode === 'navigate'/);
  assert.match(worker, /caches\.delete\(key\)/);
  assert.match(worker, /key !== CACHE_NAME/);
  // The offline fallback is precached and points at the plain offline page.
  assert.ok(worker.includes(`const OFFLINE_URL = '${PWA_OFFLINE_URL}';`));
  assert.ok(existsSync(publicFile(PWA_OFFLINE_URL.replace(/^\//, ''))), 'offline page exists in public/');
  const offline = readPublic(PWA_OFFLINE_URL.replace(/^\//, ''));
  assert.match(offline, /not connected/i);
  assert.doesNotMatch(offline, /<script[^>]+src=/, 'offline page loads no app code or data');
});

const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const IPHONE_SAFARI_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const IPHONE_CHROME_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0.6099.119 Mobile/15E148 Safari/604.1';
const IPHONE_WEBVIEW_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/441.0.0.27.111;]';
const IPAD_DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
const FIREFOX_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:121.0) Gecko/20100101 Firefox/121.0';

test('install platform detection separates iOS, Chromium and the rest', () => {
  assert.equal(detectInstallPlatform(CHROME_UA), 'chromium');
  assert.equal(detectInstallPlatform(IPHONE_SAFARI_UA), 'ios');
  // iPadOS asks for desktop sites: the Macintosh UA only reads as iOS with touch.
  assert.equal(detectInstallPlatform(IPAD_DESKTOP_UA, 5), 'ios');
  assert.equal(detectInstallPlatform(IPAD_DESKTOP_UA, 0), 'other');
  assert.equal(detectInstallPlatform(FIREFOX_UA), 'other');
});

test('only real iOS Safari gets the guide: not iOS Chrome, not in-app webviews', () => {
  assert.equal(isIosSafari(IPHONE_SAFARI_UA), true);
  assert.equal(isIosSafari(IPHONE_CHROME_UA), false);
  assert.equal(isIosSafari(IPHONE_WEBVIEW_UA), false);
  assert.equal(isIosSafari(CHROME_UA), false);
});

test('standalone detection accepts the media query or the legacy iOS flag', () => {
  assert.equal(isStandaloneDisplay({displayModeStandalone: true}), true);
  assert.equal(isStandaloneDisplay({displayModeStandalone: false, navigatorStandalone: true}), true);
  assert.equal(isStandaloneDisplay({displayModeStandalone: false, navigatorStandalone: false}), false);
  assert.equal(isStandaloneDisplay({displayModeStandalone: false}), false);
});

test('install offer visibility: prompt wins, standalone and dismissal always hide', () => {
  const base = {standalone: false, dismissed: false, promptAvailable: false, platform: 'chromium' as const, iosSafari: false};
  assert.equal(installOfferMode({...base, promptAvailable: true}), 'install');
  assert.equal(installOfferMode({...base, promptAvailable: true, standalone: true}), 'hidden', 'installed users never see the offer');
  assert.equal(installOfferMode({...base, promptAvailable: true, dismissed: true}), 'hidden', 'a remembered dismissal hides the offer');
  assert.equal(installOfferMode({...base, platform: 'ios', iosSafari: true}), 'ios-guide');
  assert.equal(installOfferMode({...base, platform: 'ios', iosSafari: false}), 'hidden', 'iOS webviews and other iOS browsers get no Safari guide');
  assert.equal(installOfferMode({...base, platform: 'ios', iosSafari: true, standalone: true}), 'hidden');
  assert.equal(installOfferMode(base), 'hidden', 'no prompt event and not iOS Safari: nothing to offer');
  assert.equal(installOfferMode({...base, platform: 'other'}), 'hidden');
});

test('install dismissal is remembered through the store and nothing else is written', () => {
  const entries = new Map<string, string>();
  const store = {getItem: (key: string) => entries.get(key) ?? null, setItem: (key: string, value: string) => { entries.set(key, value); }};
  assert.equal(readInstallDismissed(store), false);
  writeInstallDismissed(store);
  assert.equal(readInstallDismissed(store), true);
  assert.deepEqual([...entries.keys()], [PWA_INSTALL_DISMISSED_KEY]);
  assert.equal(readInstallDismissed(undefined), false, 'no storage means no remembered dismissal, never a crash');
});

test('the captured install prompt is single-use and appinstalled clears it', async () => {
  const capture = new InstallPromptCapture();
  assert.equal(capture.available, false);
  assert.equal(await capture.promptInstall(), 'unavailable');
  let prevented = 0;
  let prompted = 0;
  capture.capture({
    preventDefault: () => { prevented += 1; },
    prompt: () => { prompted += 1; },
    userChoice: Promise.resolve({outcome: 'accepted' as const}),
  });
  assert.equal(prevented, 1, 'capture defers the browser mini-infobar');
  assert.equal(capture.available, true);
  assert.equal(await capture.promptInstall(), 'accepted');
  assert.equal(prompted, 1);
  assert.equal(capture.available, false, 'the deferred event is consumed by prompting');
  capture.capture({preventDefault: () => {}, prompt: () => {}, userChoice: Promise.resolve({outcome: 'dismissed' as const})});
  capture.clear();
  assert.equal(capture.available, false, 'appinstalled clears any pending prompt');
});

test('mobile form controls render at 16px so iOS does not zoom on focus, and the viewport keeps pinch zoom', () => {
  const css = readFileSync(new URL('src/style.css', webRoot), 'utf8');
  const mobileBlocks = [...css.matchAll(/@media\(max-width:760px\)\{[^@]*?(?=@media|\n\n|$)/g)].map(match => match[0]);
  assert.ok(mobileBlocks.some(block => /input,select,textarea\{font-size:16px\}/.test(block)), 'a max-width:760px block sets input, select and textarea to 16px');
  const html = readFileSync(new URL('index.html', webRoot), 'utf8');
  const viewport = html.match(/<meta name="viewport" content="([^"]*)">/)![1];
  assert.doesNotMatch(viewport, /maximum-scale|user-scalable/, 'pinch zoom stays available');
});

test('install offer markup labels each platform honestly', () => {
  const chromium = installOfferHtml('install');
  assert.match(chromium, /Install freeDMS/);
  assert.match(chromium, /data-install-action/);
  assert.match(chromium, /data-install-dismiss/, 'the offer is dismissible');
  const ios = installOfferHtml('ios-guide');
  assert.match(ios, /Add to Home Screen/);
  assert.doesNotMatch(ios, /Install freeDMS/, 'the iOS button never pretends it can install');
  assert.equal(installOfferHtml('hidden'), '');
  const guide = iosInstallGuideHtml();
  assert.match(guide, /role="dialog"/);
  assert.match(guide, /Share/);
  assert.match(guide, /Add to Home Screen/);
  assert.match(guide, /install-guide-target/, 'the guide highlights the Add to Home Screen row');
  assert.match(guide, /data-install-guide-close/);
});

test('background sync registers the capture tag only where the platform offers it', async () => {
  const tags: string[] = [];
  assert.equal(await registerCaptureBackgroundSync({sync: {register: async (tag: string) => { tags.push(tag); }}}), true);
  assert.deepEqual(tags, [CAPTURE_BACKGROUND_SYNC_TAG]);
  assert.equal(await registerCaptureBackgroundSync({}), false);
  assert.equal(await registerCaptureBackgroundSync(undefined), false);
  assert.equal(await registerCaptureBackgroundSync({sync: {register: async () => { throw new Error('no'); }}}), false);
  const worker = readPublic('sw.js');
  assert.ok(worker.includes(`const CAPTURE_SYNC_TAG = '${CAPTURE_BACKGROUND_SYNC_TAG}';`), 'worker sync tag matches the page-side tag');
  assert.match(worker, /addEventListener\('sync'/);
  assert.match(worker, /postMessage\(\{type: CAPTURE_SYNC_TAG\}\)/);
});
