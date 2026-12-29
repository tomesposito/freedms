import {readFileSync, readdirSync} from 'node:fs';

const groups = new Map([
  ['Getting started', 'Set up your store or switch from another DMS.'],
  ['Morning review', 'Review leads, aging inventory, prices and sales.'],
  ['Add inventory', 'Stock and price vehicles, review photos and publish listings.'],
  ['Work a lead', 'Start leads on the lot, even offline, and follow up through the sale.'],
  ['Pencil a deal', 'Compare offers and record credit applications.'],
  ['Print/export the deal jacket', 'Prepare the paperwork for a sale.'],
  ['Invite your team', 'Give teammates access to your store.'],
  ['AI assistant', 'Work with the assistant and manage connected AI apps.'],
  ['AI credits and billing', 'Check costs and manage credits.'],
  ['Billing, accounts, and settings', 'Manage your plan, account and store.'],
  ['Reconditioning', 'Track work and costs until a car is ready to sell.'],
  ['Service and parts', 'Schedule repairs, sell parts and replenish stock.'],
  ['Reports and accounting', 'Run reports, post payments and reconcile bank statements.'],
  ['F&I products', 'Set up the products you offer on a deal.'],
  ['Documents', 'Find the paperwork attached to your deals.'],
  ['Ideas', 'Suggest a change and follow its progress.'],
  ['Compliance', 'Record the checks your store runs on a deal.'],
]);

const anchor = text => text.toLowerCase().replaceAll(',', '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const keywords = body => body.replace(/!?\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\s+/g, ' ').trim();
const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const link = ({href, title}) => `<a href="${escape(href)}">${escape(title)}</a>`;
const read = path => readFileSync(path, 'utf8').replaceAll('\r\n', '\n').trim();

function date(value) {
  if (!/^\d{4}-\d\d(-\d\d)?$/.test(value)) throw Error('Expected deploy YYYY-MM or YYYY-MM-DD');
  return new Date(value).toLocaleDateString('en-US', {
    timeZone: 'UTC', month: 'long', year: 'numeric', day: value.length === 10 ? 'numeric' : undefined,
  });
}

function article(root, file) {
  const slug = file.slice(0, -3);
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug) || ['index', 'release-notes'].includes(slug)) throw Error(`Invalid help slug: ${slug}`);
  const source = read(`${root}/articles/${file}`);
  const parts = source.match(/^---\n([\s\S]+?)\n---\n([\s\S]+)$/);
  if (!parts) throw Error(`Missing front matter in ${file}`);
  const meta = new Map();
  for (const line of parts[1].split('\n')) {
    const field = line.match(/^([a-z]+):\s*(.+)$/);
    if (!field || meta.has(field[1])) throw Error(`Invalid front matter in ${file}: ${line}`);
    meta.set(field[1], field[2].trim());
  }
  if (meta.get('audience') !== 'public') throw Error(`Cannot publish ${file}: audience ${meta.get('audience')} is not public`);
  const {title, who, group, deploy, related, route} = Object.fromEntries(meta);
  const siblings = related?.split(/,\s*/) ?? [];
  if ((route !== undefined && !/^#(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)+$/.test(route)) ||
      !title || !who || !groups.has(group) || ![2, 3].includes(siblings.length) ||
      new Set([slug, ...siblings]).size !== siblings.length + 1) throw Error(`Invalid article metadata in ${file}`);
  return {slug, title, who, group, ...(route && {route}), updated: date(deploy), siblings, body: parts[2], href: `/help/${slug}.html`};
}

// One block per line. Indented screenshots belong to the preceding step.
function markdown(body, images, slug) {
  const html = [];
  let list = '';
  function close() {
    if (list) html.push(`</li></${list}>`);
    list = '';
  }
  for (const raw of body.split('\n')) {
    const line = raw.trim();
    const image = line.match(/^!\[([^\]]+)\]\(img\/([a-z0-9-]+\.png)\)$/);
    if (image) {
      const [, alt, name] = image;
      if (!slug || !name.startsWith(slug + '-')) throw Error(`Invalid screenshot: ${name}`);
      images.add(name);
      html.push(`<img loading="lazy" src="/assets/${name}" alt="${escape(alt)}">`);
      continue;
    }
    const item = line.match(/^(\d+\.|-) (.+)$/);
    const kind = item ? (item[1] === '-' ? 'ul' : 'ol') : '';
    if (list !== kind) close();
    if (!line) continue;
    const prefix = line.match(/^(###|##|>) /)?.[1];
    const content = item?.[2] ?? (prefix ? line.slice(prefix.length + 1) : line);
    const text = escape(content).replace(/\[([^\]]+)\]\((#[a-z0-9-]+|https:\/\/[^\s)]+|\/(?!\/)[^\s)]*|[a-z0-9-]+\.html)\)/g, '<a href="$2">$1</a>');
    if (item) {
      html.push((list ? '</li>' : `<${kind}>`) + '<li>' + text);
      list = kind;
    } else {
      const tag = ({'##':'h2', '###':'h3', '>':'blockquote'})[prefix] ?? 'p';
      const id = tag === 'h2' ? ` id="${anchor(content)}"` : '';
      html.push(`<${tag}${id}>${text}</${tag}>`);
    }
  }
  close();
  return html.join('\n');
}

export function readHelpArticles(root) {
  return readdirSync(`${root}/articles`).sort().filter(f => f.endsWith('.md')).map(f => article(root, f));
}

export function buildHelp(root, siteHome) {
  const articles = readHelpArticles(root);
  const images = new Set();
  const search = [];
  const pages = {};
  const analytics = siteHome.split('</head>')[0].match(/<script>[\s\S]*?<\/script>/g)?.find(s => s.includes('window.posthog'));
  const render = (slug, name, description, content) => {
    const title = escape(name) + ' | freeDMS Help';
    const url = 'https://freedms.co/help/' + (slug === 'index' ? '' : slug + '.html');
    const desc = escape(description);
    pages[`help/${slug}.html`] = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta name="description" content="${desc}">
<link rel="canonical" href="${url}">
<link rel="icon" type="image/svg+xml" href="/assets/icon.svg">
<meta name="theme-color" content="#0B1F2C">
<meta property="og:type" content="${slug === 'index' ? 'website' : 'article'}">
<meta property="og:site_name" content="freeDMS">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${desc}">
<meta property="og:url" content="${url}">
<meta property="og:image" content="https://freedms.co/assets/og-image.jpg">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="freeDMS — The all-in-one DMS for independent dealers">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${title}">
<meta name="twitter:description" content="${desc}">
<meta name="twitter:image" content="https://freedms.co/assets/og-image.jpg">
<link rel="stylesheet" href="/assets/help.css">
${analytics ?? ''}
</head>
<body>
<header><nav aria-label="Main"><a class="brand" href="/">free<span>DMS</span></a>
<a href="/#features">Features</a><a href="/compare.html">Compare</a><a href="/help/">Help</a>
<a class="pilot" href="/#signup">Request pilot access</a></nav></header>
<main>${content}</main>
<footer><nav aria-label="Footer">freeDMS — Free, open-source dealer management software.<a href="/help/">Help</a></nav></footer>
</body></html>`;
  };

  // Existing public guides provide further reading while the article library grows.
  const guides = new Map();
  guides.set('switching', {title:'Switching systems without losing your lot', href:'/switching.html'});
  guides.set('recon', {title:'Track reconditioning costs', href:'/recon.html'});
  for (const a of articles) guides.set(a.slug, a);
  let cards = '', rail = '';
  for (const [group, summary] of groups) {
    const members = articles.filter(a => a.group === group);
    if (!members.length) continue;
    const links = members.map(link).join('');
    cards += `<section class="card"><h2>${group}</h2><p>${summary}</p>${links}</section>`;
    rail += `<h2>${group}</h2>${links}`;
  }
  for (const a of articles) {
    const related = a.siblings.map(slug => {
      if (!guides.has(slug)) throw Error(`Unknown related article: ${slug}`);
      return link(guides.get(slug));
    }).join('');
    search.push({kind:'article', title:a.title, href:a.href, keywords:`${a.group} ${a.who} ${keywords(a.body)}`});
    render(a.slug, a.title, a.who, `<div class="layout"><aside>${rail.replace(`href="${a.href}"`, `aria-current="page" href="${a.href}"`)}</aside>
<article><div class="label">${a.group}</div><h1>${escape(a.title)}</h1><p class="intro">${escape(a.who)}</p>
${markdown(a.body, images, a.slug)}
<p class="updated">Last updated with the ${a.updated} release.</p>
<h2>Related</h2><div class="related">${related}</div></article></div>`);
  }

  const notes = read(`${root}/release-notes.md`).split(/^## /m).slice(1);
  const releases = notes.map(entry => {
    const [title, ...lines] = entry.trim().split('\n');
    const id = anchor(title);
    const body = lines.join('\n');
    search.push({kind:'release note', title, href:`/help/release-notes.html#${id}`, keywords:keywords(body)});
    return `<section class="card release" id="${escape(id)}"><h2>${escape(title)}</h2>${markdown(body, images)}</section>`;
  });
  const label = '<a class="label" href="/help/">Help center</a>';
  const description = 'What changed in freeDMS, in plain words.';
  render('release-notes', 'Release notes', description, `${label}<h1>Release notes</h1><p class="intro">${description}</p>${releases.join('')}`);
  const intro = 'Find step-by-step help and release notes for the work you do every day.';
  render('index', 'How can we help?', intro, `${label}<h1>How can we help?</h1><p class="intro">${intro}</p>
<form role="search"><input type="search" aria-label="Search articles and release notes" placeholder="Search help — try “add a vehicle”"><button>Search</button></form>
<div id="results" aria-live="polite" hidden></div>
<div class="groups">${cards}<section class="card"><h2>Still stuck?</h2><a href="mailto:support@freedms.co">Email support@freedms.co</a><a href="/help/release-notes.html">See what changed recently</a></section></div>
<div class="strip"><strong>What’s new</strong> ${escape(notes[0].split('\n')[0])}<a href="/help/release-notes.html">Read the release notes →</a></div>
<script src="/assets/help.js" defer></script>`);
  return {pages, images, search};
}
