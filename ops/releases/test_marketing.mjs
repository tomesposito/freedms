import apiArticles from '../../packages/api/help-articles.mjs';
import {readHelpArticles} from './help.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cpSync, writeFileSync, mkdtempSync, readFileSync, readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {runInNewContext} from 'node:vm';
import {createHash} from 'node:crypto';
import {buildMarketing, marketingPages, rootIcons} from './marketing.mjs';
import {defaultSettings, paymentGrid, pencilMath} from '../../packages/shared/src/desking.ts';

test('marketing image references match immutable packaged assets and pilot links', () => {
  const destination = mkdtempSync(`${tmpdir()}/freedms-marketing-test-`);
  try {
    buildMarketing('site', destination, {});
    const html = readFileSync(`${destination}/index.html`, 'utf8');
    assert.match(html, /<script defer src="assets\/lot-tour-[a-f0-9]{20}\.js"/);
    assert.match(html, /<link rel="stylesheet" href="assets\/lot-tour-[a-f0-9]{20}\.css"/);
    assert.match(html, /src="assets\/demo-f150-[a-f0-9]{20}\.jpg"/);
    const references = [...html.matchAll(/(?:src|data-src)="(assets\/[^"]+)"/g)].map(match => match[1]);
    assert.ok(references.length >= 10);
    for (const path of references) {
      const hash = createHash('sha256').update(readFileSync(`${destination}/${path}`)).digest('hex').slice(0, 20);
      assert.ok(path.endsWith(`-${hash}.${path.slice(path.lastIndexOf('.') + 1)}`));
    }
    const screenshots = new Set(marketingPages.filter(page => page.startsWith('help/')).flatMap(page =>
      [...readFileSync(`${destination}/${page}`, 'utf8').matchAll(/src="(\/assets\/[^"]+\.png)"/g)].map(match => match[1])));
    assert.equal(readdirSync(`${destination}/assets`).length, readdirSync('site/assets').length + screenshots.size);
    assert.ok(readdirSync(`${destination}/assets`).some(name => /^og-image-[a-f0-9]{20}\.jpg$/.test(name)));
    // Discover source pages independently so a new guide cannot silently miss a release.
    const pages = readdirSync('site').filter(name => name.endsWith('.html'));
    assert.deepEqual(readdirSync(destination).filter(name => name.endsWith('.html')).sort(), pages.sort());
    for (const page of pages) {
      const content = readFileSync(`${destination}/${page}`, 'utf8');
      const assets = [...content.matchAll(/(?:src|data-src|href|content)="(?:https:\/\/freedms\.co\/)?(assets\/[^"]+)"/g)].map(match => match[1]);
      assert.ok(assets.length >= 3);
      for (const path of assets) {
        const hash = createHash('sha256').update(readFileSync(`${destination}/${path}`)).digest('hex').slice(0, 20);
        assert.ok(path.endsWith(`-${hash}.${path.slice(path.lastIndexOf('.') + 1)}`));
      }
      for (const meta of ['property="og:image"', 'name="twitter:image"']) {
        const path = content.match(new RegExp(`<meta ${meta} content="https://freedms\\.co/(assets/og-image-[a-f0-9]{20}\\.jpg)"`))?.[1];
        assert.ok(path, `${page}: ${meta}`);
        assert.deepEqual(readFileSync(`${destination}/${path}`), readFileSync('site/assets/og-image.jpg'));
      }
    }
    for (const name of ['robots.txt', 'sitemap.xml', 'llms.txt', ...rootIcons]) {
      assert.deepEqual(readFileSync(`${destination}/${name}`), readFileSync(`site/${name}`));
    }
    for (const match of readFileSync(`${destination}/sitemap.xml`, 'utf8').matchAll(/<loc>([^<]+)<\/loc>/g)) {
      const url = new URL(match[1]);
      assert.equal(url.origin, 'https://freedms.co');
      const page = readFileSync(`${destination}/${url.pathname.slice(1) + (url.pathname.endsWith('/') ? 'index.html' : '')}`, 'utf8');
      const snippet = [...page.split('</head>')[0].matchAll(/<script>([\s\S]*?)<\/script>/g)]
        .map(match => match[1]).find(script => script.includes('window.posthog'));
      assert.ok(snippet, url.pathname);
      const window = {};
      const scripts = [];
      const document = {createElement: () => ({}), head: {appendChild: script => scripts.push(script)}};
      runInNewContext(snippet, {window, document});
      assert.equal(scripts.length, 1);
      assert.equal(scripts[0].async, true);
      const [, config] = window.posthog._i[0];
      assert.equal(config.capture_pageview, true);
      assert.equal(config.capture_pageleave, false);
      assert.equal(config.autocapture, false);
      assert.equal(config.person_profiles, 'never');
      // No-persistent-identifier pageview counting (#175): memory-only
      // persistence means the SDK does not store its distinct_id across
      // page loads — it is never written to localStorage or a cookie. That
      // is the whole guarantee: the analytics endpoint still sees the
      // request IP, as any web server does.
      assert.equal(config.persistence, 'memory', `${url.pathname}: persistence must be memory-only`);
      assert.ok(!/persistence:\s*'(localStorage|cookie)/.test(snippet), `${url.pathname}: snippet must not opt into durable persistence`);
      assert.equal(config.disable_session_recording, true);
      assert.equal(config.before_send({event: '$autocapture'}), null);
      const properties = {
        token: 'test-project',
        distinct_id: 'anonymous-id',
        $process_person_profile: false,
        $current_url: 'https://freedms.co/',
        $referrer: 'https://example.com',
      };
      const event = config.before_send({event: '$pageview', properties: {
        ...properties,
        $current_url: 'https://freedms.co/?query=private#fragment',
        $referrer: 'https://example.com/?query=private',
        $browser: 'unneeded metadata',
      }});
      assert.deepEqual({...event.properties}, properties);
      // #222: a referrer path can carry an identifier (a tokenized or
      // per-user path), so only its origin may reach PostHog.
      const tokenized = config.before_send({event: '$pageview', properties: {
        ...properties,
        $referrer: 'https://example.com/invite/secret-token?x=1#y',
      }});
      assert.equal(tokenized.properties.$referrer, 'https://example.com');
      assert.ok(!JSON.stringify(tokenized.properties).includes('secret-token'));
      // A non-URL referrer (PostHog's $direct marker) forwards nothing.
      const direct = config.before_send({event: '$pageview', properties: {
        ...properties,
        $referrer: '$direct',
      }});
      assert.equal(direct.properties.$referrer, undefined);
      // Userinfo is not part of an origin: a referrer carrying it (or any
      // malformed host) forwards nothing rather than a partial match.
      for (const bad of ['https://alice@example.com/invite', 'https://bad host/path']) {
        const event = config.before_send({event: '$pageview', properties: {
          ...properties,
          $referrer: bad,
        }});
        assert.equal(event.properties.$referrer, undefined, bad);
      }
      // A port is part of an origin and survives.
      const ported = config.before_send({event: '$pageview', properties: {
        ...properties,
        $referrer: 'http://localhost:8080/some/path',
      }});
      assert.equal(ported.properties.$referrer, 'http://localhost:8080');
    }
    assert.ok(html.includes('https://app.freedms.co/'));
    assert.ok(html.includes('invite-only'));
    assert.ok(!/href="\/(signup|login)"/.test(html));
  } finally {
    rmSync(destination, {recursive: true, force: true});
  }
});

test('each demo scene has a chapter and the advertised length includes the lot review', () => {
  const html = readFileSync('site/index.html', 'utf8');
  const chapters = html.split('<div class="chapters"')[1].split('</div>')[0];
  const scenes = [...html.matchAll(/class="scene" data-duration="(\d+)"/g)];
  const seconds = scenes.reduce((sum, scene) => sum + Number(scene[1]), 0);
  assert.equal(chapters.match(/<button /g).length, scenes.length);
  assert.ok(chapters.includes('Lot analytics'));
  assert.ok(html.includes(`In ${seconds} seconds`));
  assert.ok(html.includes(`0:00 / 0:${seconds}`));
});

test('both demo payment grids and front gross match the real deal worksheet', () => {
  const html = readFileSync('site/index.html', 'utf8');
  const cells = [...html.matchAll(/data-next="([^"]+)">([^<]+)</g)];
  const vehicle = {cost: 2_500_000, reconCosts: [{description: 'Recon', amount: 75_000}]};
  const pencil = {price: 2_999_500, term: 60, aprBps: 690, type: 'finance', fiSelections: []};
  const cents = text => Math.round(Number(text.replace(/[$,]/g, '')) * 100);
  for (const [column, down] of [[2, 200_000], [1, 300_000]]) {
    const grid = paymentGrid({...pencil, down}, null, defaultSettings, vehicle);
    const amounts = [...grid[0].options.map(o => o.down), ...grid.flatMap(row => row.options.map(o => o.payment))];
    assert.deepEqual(cells.map(cell => cents(cell[column])), amounts);
  }
  const result = pencilMath({...pencil, down: 300_000}, null, defaultSettings, vehicle, 'finance');
  assert.equal(cents(html.match(/Front gross<\/span><strong>([^<]+)/)[1]), result.frontGross);
});

test('the release role names each packaged marketing page explicitly', () => {
  const access = readFileSync('infra/release-access.yaml', 'utf8');
  const pages = [...access.matchAll(/\$\{FrontendBucket\}\/marketing\/([^']+\.html)'/g)].map(match => match[1]);
  assert.deepEqual(pages.sort(), [...marketingPages].sort());
  assert.ok(access.includes('${FrontendBucket}/marketing/help/search-index.json'));
});

const template = readFileSync('infra/template.yaml', 'utf8');
const code = template.split('      FunctionCode: !Sub |\n')[1].split('\n  WebAcl:')[0]
  .replaceAll('${RootDomain}', 'freedms.co');
const handler = runInNewContext(code + '\nhandler;');
const route = (host, uri, method = 'GET', querystring = {}) =>
  handler({request: {headers: {host: {value: host}}, uri, method, querystring}});

test('www redirects only navigation to the HTTPS apex before app or API routing', () => {
  for (const method of ['GET', 'HEAD']) {
    for (const path of ['/', '/switching.html', '/unknown', '/api/session', '/login', '//example.org/a']) {
      const response = route('www.freedms.co', path, method);
      assert.equal(response.statusCode, 301);
      assert.equal(response.headers.location.value, 'https://freedms.co' + path);
    }
  }
  const response = route('www.freedms.co', '/guide%20one', 'GET', {
    tag: {value: 'a%2Bb', multiValue: [{value: 'a%2Bb'}, {value: 'c%26d'}]},
    'ref%20id': {value: 'one+two'}, empty: {value: ''},
  });
  assert.equal(response.headers.location.value, 'https://freedms.co/guide%20one?tag=a%2Bb&tag=c%26d&ref%20id=one+two&empty=');
  for (const method of ['POST', 'PUT', 'DELETE']) {
    assert.equal(route('www.freedms.co', '/api/access-requests', method).statusCode, 405);
  }
  assert.equal(route('www.freedms.co.example.org', '/').statusCode, 404);
});

test('apex routes to marketing objects without sharing the app asset cache keys', () => {
  for (const path of ['/', '/index.html']) assert.equal(route('freedms.co', path).uri, '/marketing/index.html');
  assert.equal(route('freedms.co', '/assets/hero-abc.png').uri, '/marketing/assets/hero-abc.png');
  assert.equal(route('freedms.co', '/assets/og-image-abc.jpg').uri, '/marketing/assets/og-image-abc.jpg');
  for (const path of ['/robots.txt', '/sitemap.xml', '/llms.txt', ...readdirSync('site').filter(name => name.endsWith('.html') && name !== 'index.html').map(name => `/${name}`)]) {
    assert.equal(route('freedms.co', path).uri, `/marketing${path}`);
    assert.equal(route('app.freedms.co', path).statusCode, 404);
  }
  assert.equal(route('app.freedms.co', '/assets/hero-abc.png').uri, '/assets/hero-abc.png');
  assert.equal(route('app.freedms.co', '/api/session').uri, '/session');
  assert.equal(route('app.freedms.co', '/').uri, '/');
});

test('root icons route independently on app and marketing hosts without allowing arbitrary files', () => {
  for (const name of rootIcons) {
    assert.equal(route('freedms.co', `/${name}`).uri, `/marketing/${name}`);
    assert.equal(route('app.freedms.co', `/${name}`).uri, `/${name}`);
    assert.equal(route('other.example', `/${name}`).statusCode, 404);
  }
  for (const path of ['/favicon.gif', '/logo.svg', '/favicon.svg/extra', '/marketing/favicon.ico']) {
    assert.equal(route('freedms.co', path).statusCode, 404);
  }
  // Mutable root icons use the default caching-disabled behavior, not /assets/*.
  assert.match(template.split('        DefaultCacheBehavior:')[1].split('        CacheBehaviors:')[0], /CachePolicyId: 4135ea2d-6df8-44a3-9df3-4b5a84be39ad/);
});

test('pilot redirects work and unsupported apex paths do not reach the API', () => {
  assert.equal(route('freedms.co', '/login').headers.location.value, 'https://app.freedms.co/');
  assert.equal(route('freedms.co', '/signup').headers.location.value, 'https://freedms.co/#signup');
  for (const path of ['/api/session', '/assets/../index.html', '/unknown', '/marketing/index.html']) {
    assert.equal(route('freedms.co', path).statusCode, 404);
  }
  assert.equal(route('app.freedms.co', '/marketing/index.html').statusCode, 404);
  assert.equal(route('other.example', '/').statusCode, 404);
});

test('unknown apex paths return the branded 404 page, not an empty body (#296)', () => {
  // Function-generated error responses bypass CloudFront custom error pages,
  // so the viewer-request function itself carries the branded body. The full
  // page also ships as site/404.html for the /404.html path.
  const response = route('freedms.co', '/this-page-does-not-exist-check');
  assert.equal(response.statusCode, 404);
  assert.equal(response.headers['content-type'].value, 'text/html; charset=utf-8');
  const body = response.body.data;
  assert.ok(body.length > 500);
  assert.ok(body.includes('This page doesn&rsquo;t exist.'));
  for (const href of ['/', '/dms-cost.html', '/switching.html', '/compare.html', '/free-dealer-management-software.html']) {
    assert.ok(body.includes(`href="${href}"`), href);
  }
});

test('only the pilot request POST reaches the API from the marketing host', () => {
  assert.equal(route('freedms.co', '/api/access-requests', 'POST').uri, '/access-requests');
  for (const method of ['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']) {
    assert.equal(route('freedms.co', '/api/access-requests', method).statusCode, 404);
  }
  for (const path of ['/api/session', '/api/mcp', '/api/access-requests/anything', '/api/access-requests/']) {
    assert.equal(route('freedms.co', path, 'POST').statusCode, 404);
  }
});

test('public dealer paths use the API without caching and stay off the marketing host', () => {
  const behavior = template.split('          - PathPattern: /public/*\n')[1].split('\n        ViewerCertificate:')[0];
  assert.match(behavior, /TargetOriginId: api/);
  assert.match(behavior, /CachePolicyId: 4135ea2d-6df8-44a3-9df3-4b5a84be39ad/);
  assert.match(behavior, /OriginRequestPolicyId: b689b0a8-53d0-40ab-baf2-68738e2966ac/);
  assert.match(behavior, /POST/);
  for (const path of ['/public/A/inventory.json', '/public/A/facebook.csv', '/public/A/site/', '/public/A/site/contact', '/public/A/photos/photo']) {
    for (const method of ['GET', 'POST']) {
      assert.equal(route('app.freedms.co', path, method).uri, path.replace(/\/$/, ''));
      assert.equal(route('app.freedms.co', '/api' + path, method).uri, path.replace(/\/$/, ''));
      assert.equal(route('freedms.co', path, method).statusCode, 404);
      assert.equal(route('other.example', path, method).statusCode, 404);
    }
  }
});

const accessHtml = readFileSync('site/index.html', 'utf8');
const accessScript = [...accessHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map(match => match[1]).find(script => script.includes("getElementById('access-form')"));

function accessHarness(fetchRequest, challenge = false) {
  let submit;
  let timeout;
  const timers = new Set();
  const button = {disabled: false};
  const panel = () => ({hidden: true, scrollIntoView() { this.scrolled = true; }, focus() { this.focused = true; }});
  const error = panel(), success = panel();
  let resets = 0;
  const hearAbout = {addEventListener: () => {}};
  const form = {hidden: false, querySelector: selector => selector === '.cf-turnstile' ? (challenge ? {} : null) : selector === '[name="hearAbout"]' ? hearAbout : button, addEventListener: (name, handler) => { submit = handler; }};
  const fields = Object.fromEntries(['contactName', 'dealershipName', 'email', 'phone', 'inventorySize', 'currentDms', 'message', 'website'].map(key => [key, `value-${key}`]));
  runInNewContext(accessScript, {
    document: {getElementById: id => ({'access-form': form, 'access-error': error, 'access-success': success})[id]},
    FormData: class { get(key) { return key === 'cf-turnstile-response' && challenge ? `token-${resets}` : fields[key]; } },
    window: {turnstile: challenge ? {reset: () => { resets++; }} : undefined},
    AbortController,
    fetch: (url, options) => {
      assert.equal(url, '/api/access-requests');
      assert.equal(options.method, 'POST');
      assert.equal(options.headers['content-type'], 'application/json');
      assert.deepEqual(JSON.parse(options.body), {...fields, ...(challenge ? {turnstileToken: `token-${resets}`} : {})});
      return fetchRequest(options);
    },
    setTimeout: (callback, delay) => {
      assert.equal(delay, 15000);
      timeout = callback;
      timers.add(callback);
      return callback;
    },
    clearTimeout: timer => timers.delete(timer)
  });
  return {button, error, success, form, timers, get resets() { return resets; }, submit: () => submit({preventDefault() {}}), expire: () => timeout()};
}

function assertOutcome(harness, succeeded) {
  const visible = succeeded ? harness.success : harness.error;
  assert.equal(visible.hidden, false);
  assert.equal(visible.scrolled, true);
  assert.equal(visible.focused, true);
  assert.equal(harness.form.hidden, succeeded);
  assert.equal((succeeded ? harness.error : harness.success).hidden, true);
  assert.equal(harness.button.disabled, false);
  assert.equal(harness.timers.size, 0);
}

test('access outcomes are focusable panels with headings and next steps', () => {
  for (const [id, role] of [['error', 'alert'], ['success', 'status']]) {
    assert.match(accessHtml, new RegExp(`<div id="access-${id}"[^>]*class="access-status[^>]*role="${role}" tabindex="-1" hidden>\\s*<h4>`));
  }
  assert.ok(accessHtml.includes("That didn't go through. Nothing was sent. Please try again."));
  assert.ok(accessHtml.includes('Thanks — your request is in. We review requests by hand and invite dealers a few at a time.'));
  assert.ok(accessHtml.includes("email an invitation if there's a fit."));
});

test('access success replaces the form and brings confirmation into view', async () => {
  const harness = accessHarness(async () => ({ok: true}));
  const pending = harness.submit();
  assert.equal(harness.button.disabled, true);
  await pending;
  assertOutcome(harness, true);
});

test('access HTTP and network failures show an error and allow a successful retry', async () => {
  for (const failure of [() => ({ok: false}), () => { throw new Error('Offline'); }]) {
    let attempts = 0;
    const harness = accessHarness(async () => ++attempts === 1 ? failure() : {ok: true});
    await harness.submit();
    assertOutcome(harness, false);
    const retry = harness.submit();
    assert.equal(harness.error.hidden, true);
    assert.equal(harness.button.disabled, true);
    await retry;
    assertOutcome(harness, true);
  }
});

test('access timeout aborts a hung request, allows retry, and ignores late success', async () => {
  let signal, complete;
  let attempts = 0;
  const harness = accessHarness(options => {
    if (++attempts > 1) return Promise.resolve({ok: true});
    signal = options.signal;
    return new Promise(resolve => { complete = resolve; });
  });
  const pending = harness.submit();
  assert.equal(harness.button.disabled, true);
  assert.equal(signal.aborted, false);
  harness.expire();
  await pending;
  assert.equal(signal.aborted, true);
  assertOutcome(harness, false);
  complete({ok: true});
  await Promise.resolve();
  assertOutcome(harness, false);
  await harness.submit();
  assertOutcome(harness, true);
});


test('marketing packages include Turnstile only when a public site key is configured', () => {
  const destination = mkdtempSync(`${tmpdir()}/freedms-turnstile-test-`);
  try {
    for (const siteKey of ['test-site-key', '', undefined, '  ']) {
      buildMarketing('site', destination, {TURNSTILE_SITE_KEY: siteKey});
      const html = readFileSync(`${destination}/index.html`, 'utf8');
      assert.ok(!html.includes('__TURNSTILE_SITE_KEY__'));
      const configured = Boolean(siteKey?.trim());
      assert.equal(html.includes('class="cf-turnstile"'), configured);
      assert.equal(html.includes('https://challenges.cloudflare.com/turnstile/v0/api.js'), configured);
      if (configured) {
        assert.match(html, /<form id="access-form">[\s\S]*data-sitekey="test-site-key"[\s\S]*<button class="btn" type="submit">/);
      }
    }
    assert.throws(() => buildMarketing('site', destination, {TURNSTILE_SITE_KEY: '\"><script>'}), /Invalid Turnstile site key/);
  } finally { rmSync(destination, {recursive: true, force: true}); }
});

test('challenge failures keep the error panel and reset the widget for a fresh retry token', async () => {
  let attempts = 0;
  const harness = accessHarness(async () => ({ok: ++attempts > 1, status: attempts === 1 ? 400 : 201}), true);
  await harness.submit();
  assertOutcome(harness, false);
  assert.equal(harness.resets, 1);
  await harness.submit();
  assertOutcome(harness, true);
  assert.equal(harness.resets, 1);
});

test('help ships as navigable static pages with a combined search index', () => {
  const destination = mkdtempSync(`${tmpdir()}/freedms-help-`);
  try {
    buildMarketing('site', destination, {});
    const read = path => readFileSync(destination + path, 'utf8');
    const generated = readdirSync(destination + '/help').map(name => 'help/' + name);
    assert.deepEqual(generated.sort(), [...marketingPages.filter(page => page.startsWith('help/')), 'help/search-index.json'].sort());
    const index = JSON.parse(read('/help/search-index.json'));
    assert.deepEqual(new Set(index.map(item => item.kind)), new Set(['article', 'release note']));
    assert.ok(index.some(item => item.href === '/help/getting-started.html'));
    // The assistant and MCP must link to the exact documents published by the site.
    const articleUrls = index.filter(item => item.kind === 'article').map(item => 'https://freedms.co' + item.href);
    assert.deepEqual(apiArticles.map(item => item.url).sort(), articleUrls.sort());
    for (const {slug, url} of apiArticles) {
      assert.equal(url, 'https://freedms.co/help/' + slug + '.html');
      assert.ok(generated.includes(new URL(url).pathname.slice(1)));
    }
    assert.ok(index.some(item => item.kind === 'release note' && item.title === 'October 2026'));
    for (const item of index) {
      const [path, id] = item.href.split('#');
      const html = read(path);
      if (item.kind === 'release note') assert.ok(id && html.includes(`id="${id}"`));
      else assert.ok(read('/help/index.html').includes(`href="${path}"`));
    }
    const article = read('/help/getting-started.html');
    assert.match(article, /Last updated with the .* release/);
    assert.match(article, /src="\/assets\/getting-started-saved-[a-f0-9]{20}\.png"/);
    assert.match(article, /<ol>[\s\S]*<li>/);
    const journeys = {
      'add-inventory': 'Add inventory', 'work-a-lead': 'Work a lead', 'pencil-a-deal': 'Pencil a deal',
      'deal-jacket': 'Print/export the deal jacket', 'invite-your-team': 'Invite your team', 'ai-credits': 'AI credits and billing',
      'account-security': 'Billing, accounts, and settings',
      'workspace-settings': 'Billing, accounts, and settings',
      'website-settings': 'Billing, accounts, and settings',
      'reconditioning': 'Reconditioning',
      'service-and-parts': 'Service and parts',
      'reports-and-accounting': 'Reports and accounting',
      'equity-mining': 'Work a lead',
      'fi-products': 'F&I products',
      'documents': 'Documents',
      'compliance': 'Compliance',
      'ai-assistant': 'AI assistant',
      'ideas': 'Ideas',
      'credit-application': 'Pencil a deal',
      'morning-review': 'Morning review',
      'ai-connections': 'AI assistant',
      'switch-from-another-dms': 'Getting started',
      'vehicle-feeds': 'Add inventory',
      'listing-descriptions': 'Add inventory',
      'lot-analytics': 'Morning review',
      'working-offline': 'Work a lead',
      'photo-edits': 'Add inventory',
    };
    for (const [slug, group] of Object.entries(journeys)) {
      const href = `/help/${slug}.html`;
      assert.ok(index.some(item => item.kind === 'article' && item.href === href), slug);
      assert.ok(read('/help/index.html').includes(`<h2>${group}</h2>`), group);
      assert.ok(read(href).includes(`src="/assets/${slug}-`), slug);
      assert.ok(read('/help/release-notes.html').includes(`href="${slug}.html"`), slug);
    }
    for (const page of marketingPages) {
      const html = read('/' + page);
      assert.match(html, /<header[^>]*>[\s\S]*?href="\/help\/"[\s\S]*?<\/header>/);
      assert.match(html, /<footer[^>]*>[\s\S]*?href="\/help\/"[\s\S]*?<\/footer>/);
      if (!page.startsWith('help/')) continue;
      const url = 'https://freedms.co/' + page.replace('index.html','');
      assert.ok(read('/sitemap.xml').includes(`<loc>${url}</loc>`));
      assert.ok(html.includes(`<meta property="og:url" content="${url}">`));
      for (const [, path] of html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) {
        const hash = createHash('sha256').update(readFileSync(destination + path)).digest('hex').slice(0, 20);
        assert.ok(path.includes('-' + hash + '.'));
      }
    }
  } finally { rmSync(destination, {recursive:true, force:true}); }
});

test('an admin article aborts publication before writing pages, images or search data', () => {
  const root = mkdtempSync(`${tmpdir()}/freedms-help-admin-`);
  try {
    cpSync('site', root + '/site', {recursive:true});
    const source = readFileSync('site/help/articles/getting-started.md', 'utf8');
    writeFileSync(root + '/site/help/articles/private.md', source.replace('audience: public', 'audience: admin'));
    assert.throws(() => buildMarketing(root + '/site', root, {}), /private.md: audience admin is not public/);
    assert.deepEqual(readdirSync(root), ['site']);
  } finally { rmSync(root, {recursive:true, force:true}); }
});

test('only public help documents route on the marketing host', () => {
  for (const path of ['/help', '/help/', ...marketingPages.filter(page => page.startsWith('help/')).map(page => '/' + page), '/help/search-index.json']) {
    const target = ['/help', '/help/'].includes(path) ? '/help/index.html' : path;
    assert.equal(route('freedms.co', path).uri, '/marketing' + target);
    assert.equal(route('app.freedms.co', path).statusCode, 404);
  }
  for (const path of ['/help/articles/private.md', '/help/private.html', '/help/release-notes.md']) {
    assert.equal(route('freedms.co', path).statusCode, 404);
  }
});

test('help metadata rejects malformed screen routes', () => {
  const root = mkdtempSync(`${tmpdir()}/freedms-help-route-`);
  try {
    cpSync('site/help/articles', root + '/articles', {recursive: true});
    const file = root + '/articles/reconditioning.md';
    const source = readFileSync(file, 'utf8');
    for (const route of ['recon', '#/Recon', '#/recon?x', '#/recon/', '#//recon', 'https://example.com']) {
      writeFileSync(file, source.replace('#/recon', route));
      assert.throws(() => readHelpArticles(root), /Invalid article metadata in reconditioning.md/);
    }
  } finally { rmSync(root, {recursive: true, force: true}); }
});
