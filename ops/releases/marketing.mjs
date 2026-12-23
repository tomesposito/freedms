import {createHash} from 'node:crypto';
import {lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {buildHelp} from './help.mjs';

const staticPages = ['index.html', 'dms-cost.html', 'free-dealer-management-software.html',
  'bhph.html', 'compare.html', 'paperwork.html', 'recon.html', 'states.html', 'switching.html', '404.html'];
export const marketingPages = [...staticPages,
  'help/index.html', 'help/getting-started.html', 'help/add-inventory.html', 'help/work-a-lead.html', 'help/pencil-a-deal.html',
  'help/deal-jacket.html', 'help/invite-your-team.html', 'help/ai-credits.html',
  'help/account-security.html', 'help/workspace-settings.html', 'help/website-settings.html',
  'help/reconditioning.html', 'help/service-and-parts.html', 'help/reports-and-accounting.html', 'help/equity-mining.html', 'help/fi-products.html', 'help/documents.html', 'help/compliance.html',
  'help/ai-assistant.html', 'help/ideas.html', 'help/credit-application.html',
  'help/morning-review.html', 'help/ai-connections.html', 'help/switch-from-another-dms.html',
  'help/vehicle-feeds.html', 'help/listing-descriptions.html', 'help/lot-analytics.html',
  'help/working-offline.html', 'help/photo-edits.html', 'help/release-notes.html'];
export const marketingDocuments = ['help/search-index.json', 'robots.txt', 'sitemap.xml', 'llms.txt', ...marketingPages.filter(page => page !== 'index.html')];
export const rootIcons = ['favicon.ico', 'favicon.svg', 'apple-touch-icon.png'];
// PWA shell files (#206) served from the app root, next to the root icons.
export const pwaFiles = ['manifest.webmanifest', 'offline.html', 'sw.js'];
export const pwaIconPattern = /^icons\/[A-Za-z0-9_-]+\.png$/;

// Content-addressed assets let CloudFront cache screenshots without serving an old
// screenshot under a new page. Previous assets remain usable during rollback.
export function buildMarketing(source, destination, env = process.env) {
  const html = Object.fromEntries(staticPages.map(name => [name, readFileSync(`${source}/${name}`, 'utf8')]));
  const help = buildHelp(`${source}/help`, html['index.html']);
  Object.assign(html, help.pages);
  const pages = Object.keys(html);
  // Keep preview generation source-driven. The release packager separately
  // checks each output against marketingDocuments before creating the archive.
  mkdirSync(`${destination}/assets`, {recursive: true});
  mkdirSync(`${destination}/help`, {recursive: true});
  const siteKey = env.TURNSTILE_SITE_KEY?.trim();
  if (siteKey) {
    // Site keys are public, but still must be safe inside an HTML attribute.
    if (!/^[A-Za-z0-9_-]+$/.test(siteKey)) throw Error('Invalid Turnstile site key');
    html['index.html'] = html['index.html'].replaceAll('__TURNSTILE_SITE_KEY__', siteKey);
  } else {
    html['index.html'] = html['index.html']
      .replace(/\s*<div class="cf-turnstile" data-sitekey="__TURNSTILE_SITE_KEY__"><\/div>/g, '')
      .replace(/\s*<script src="https:\/\/challenges\.cloudflare\.com\/turnstile\/v0\/api\.js" async defer><\/script>/g, '');
  }
  const assets = readdirSync(`${source}/assets`).sort();
  for (const name of help.images) {
    if (assets.includes(name)) throw Error(`Duplicate marketing asset: ${name}`);
  }
  for (const name of [...assets, ...help.images]) {
    const path = help.images.has(name) ? `${source}/help/img/${name}` : `${source}/assets/${name}`;
    const allowed = /^[A-Za-z0-9_-]+\.(png|svg|jpg)$/.test(name) || /^(lot-tour|help)\.(css|js)$/.test(name);
    if (!allowed || !lstatSync(path).isFile()) throw Error('Unexpected marketing asset');
    const data = readFileSync(path);
    const hash = createHash('sha256').update(data).digest('hex').slice(0, 20);
    const dot = name.lastIndexOf('.');
    const target = `${name.slice(0, dot)}-${hash}.${name.slice(dot + 1)}`;
    for (const page of pages) html[page] = html[page].replaceAll(`assets/${name}`, `assets/${target}`);
    writeFileSync(`${destination}/assets/${target}`, data);
  }
  for (const page of pages) {
    if (html[page].includes('href="/signup"') || html[page].includes('href="/login"')) throw Error('Marketing links must support the invite-only pilot');
    writeFileSync(`${destination}/${page}`, html[page]);
  }
  writeFileSync(`${destination}/help/search-index.json`, JSON.stringify(help.search));
  for (const name of ['robots.txt', 'sitemap.xml', 'llms.txt', ...rootIcons]) {
    writeFileSync(`${destination}/${name}`, readFileSync(`${source}/${name}`));
  }
}
