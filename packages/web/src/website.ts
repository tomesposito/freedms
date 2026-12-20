import type { DescriptionProgress, CopyDraft, SiteCopyFacts, WebsiteSettings } from '@freedms/shared';
import type { UI } from './desking';
import { escapeHtml as e } from './format';
export function websiteSettingsHtml(s: Pick<WebsiteSettings, 'storeName' | 'logoUrl' | 'phone' | 'address' | 'hours' | 'about' | 'primaryColor' | 'storePhotoUrl' | 'chatEnabled'> & {siteUrl: string; slug?: string | null; suggestedSlug?: string; previousSlug?: string | null}) {
  return `<a class="back" href="#/deals/settings">← Workspace settings</a><h1>Website</h1><p>Your website is free with the DMS. Inventory and prices update live. These are the only site controls; all five pages are included.</p><p><a href="${e(s.siteUrl)}" target="_blank" rel="noopener">View your public website</a></p><form id="website-settings" class="card"><h2>Your site address</h2><p>Pick the name in your website's address. It is yours while you use freeDMS — no other store can take it. Lowercase letters, numbers, and hyphens, 3–40 characters, starting with a letter.</p><label>Site name in the address<span class="slug-row">app.freedms.co/public/<input name="slug" value="${e(s.slug || s.suggestedSlug || '')}" maxlength="40" autocomplete="off">/site/</span></label><p>Your website address: <b>${e(s.siteUrl)}</b>${s.slug ? '' : ' The name above is a suggestion from your store name — saving claims it if it is still available.'}</p><p>One name per store. You can change it later — your previous name keeps sending shoppers to the new address for 90 days, then it is released for another store to claim. Only one previous name is kept: changing it again releases the older name right away.</p><div class="form-grid">${[['storeName', 'Store name'], ['phone', 'Phone'], ['address', 'Address'], ['hours', 'Hours'], ['logoUrl', 'Logo URL'], ['storePhotoUrl', 'Store photo URL'], ['primaryColor', 'Primary color']].map(([key, label]) => `<label>${label}<input name="${key}" value="${e(s[key as keyof typeof s])}" ${key.endsWith('Url') ? 'type="url"' : key === 'primaryColor' ? 'type="color" required' : ''} maxlength="${key.endsWith('Url') ? 2000 : 500}"></label>`).join('')}</div><label>About your store<textarea name="about" maxlength="2000" rows="5">${e(s.about)}</textarea></label><label class="check"><input type="checkbox" name="chatEnabled" ${s.chatEnabled ? 'checked' : ''}> Sales chat on your website — shoppers can ask about live inventory and request a callback. Answers come only from your public listings and site settings, and each answered question uses one credit from your AI assistant pool. Off by default; when off, nothing about the chat appears on your site.</label><p>Leave store name, phone, or address blank to use your workspace identity. Use HTTP(S) image URLs. Hours and about text appear as written.</p><button class="primary">Save website</button><p id="website-saved" role="status"></p></form>`;
}
export interface WebsiteCopyData {
  batch?: DescriptionProgress;
  state: 'populated' | 'thin' | 'empty';
  assistantState: 'available' | 'off' | 'disabled' | 'exhausted';
  facts: SiteCopyFacts;
  gaps: {gap: string; cost: string}[];
  draftsWaiting: (CopyDraft & {replacesText: string | null})[];
  needsDescriptionList: {id: string; stockNumber: string; year: number; make: string; model: string; trim: string; mileage: number | null; listPriceCents: number; photoCount: number}[];
  rejectedDescriptionList: WebsiteCopyData['needsDescriptionList'];
  staleDescriptions: {vehicleId: string; stockNumber: string; title: string; text: string; stale: string[]}[];
  currentAbout: string;
  live: {slot: string; liveText: string | null; version: number; stale: string[]}[];
  stale: {slot: string; liveText: string | null; stale: string[]}[];
  tiles: {draftsWaiting: number; needsDescription: number; stale: number};
}
const slotLabel = (slot: string) => slot === 'home-hero' ? 'Home hero' : slot === 'about' ? 'About page' : slot === 'local-page' ? 'Local page' : slot === 'vehicle' ? 'Vehicle description' : slot;
function batchHtml(copy: WebsiteCopyData, batch = copy.batch, running = false) {
  const count = Math.min(copy.needsDescriptionList.length, 100);
  const start = copy.assistantState === 'available' && count > 1 && (!batch || batch.complete);
  if (!batch && !start && !running) return '';
  const finished = batch?.outcomes.length ?? 0;
  const failures = batch?.outcomes.filter(o => o.result.status === 'failed').length ?? 0;
  return `<div class="card"><h3>Vehicle descriptions</h3>
    ${batch ? `<p role="status"><b>${batch.complete ? 'Complete' : running ? 'Drafting' : 'Batch saved'}</b> · ${finished} of ${batch.total} processed · ${batch.creditsCharged} credit${batch.creditsCharged === 1 ? '' : 's'} charged</p>
    <progress aria-label="Vehicles processed" style="width:100%" max="${batch.total}" value="${finished}"></progress>
    <details><summary>${finished - failures} drafted · ${failures} failed</summary><ul>${batch.outcomes.map(o =>
      `<li>${o.stockNumber ? 'Stock ' + e(o.stockNumber) : e(o.vehicleId)} — ${o.result.status === 'failed' ? e(o.result.message) : 'Drafted'} (${o.creditsCharged} credit${o.creditsCharged === 1 ? '' : 's'})</li>`).join('')}</ul></details>
    ${batch.processing ? '<p>Waiting for the current draft and its charge to settle. This may take a few minutes.</p>' : ''}` : ''}
    ${running ? '<button data-pause>Pause after this vehicle</button>' :
      start ? `<p>Review each draft before publishing. You can pause and resume here.</p><button class="primary" data-draft-all>${copy.needsDescriptionList.length > 100 ? 'Draft first 100' : `Draft all ${count}`} · ${count} credits</button>` :
      batch && !batch.complete && (copy.assistantState === 'available' || copy.assistantState === 'exhausted' || (batch.processing && copy.assistantState !== 'disabled')) ?
        '<button class="primary" data-resume>Resume drafting</button>' : ''}
  </div>`;
}

/** Website copy section (#239): drafts queue and all four states — populated,
 * thin, true empty, assistant-off — below the identity form (D-W2). */
export function websiteCopyHtml(c: WebsiteCopyData) {
  const off = c.assistantState !== 'available';
  const tiles = `<div class="metrics"><div><span>Drafts waiting</span><strong>${c.tiles.draftsWaiting}</strong></div><div><span>Vehicles with no description</span><strong>${c.tiles.needsDescription}</strong></div><div><span>Live pages stale</span><strong>${c.tiles.stale}</strong></div></div>`;
  if (c.state === 'empty') {
    return `<section class="card" id="website-copy"><h2>Website copy</h2><div id="copy-batch">${batchHtml(c)}</div><p>Your site currently shows the built-in text: “Used cars, priced plainly.” There is nothing to draft yet — no inventory facts and no store facts.</p><div class="form-actions"><a class="button primary" href="#/new">Add vehicle</a><a class="button" href="#/deals/settings/website">Open Website settings</a></div><p class="muted">Drafts are written only from your store facts and vehicle records — never from reviews, awards, or sales claims the records do not support.</p></section>`;
  }
  const thin = c.state === 'thin' ? `<div class="card"><h3>What the assistant has to work with</h3><p>${e(c.facts.storeName)} · ${c.facts.vehicleCount} vehicle${c.facts.vehicleCount === 1 ? '' : 's'} on the lot${c.facts.makes.length ? ` · ${e(c.facts.makes.join(', '))}` : ''}</p>${c.gaps.length ? `<ul>${c.gaps.map(g => `<li><b>${e(g.gap)}</b> — ${e(g.cost)}.</li>`).join('')}</ul>` : ''}<p class="muted">Adding facts is free and changes nothing live by itself.</p></div>` : '';
  const drafts = c.draftsWaiting.length ? c.draftsWaiting.map(d => `<article class="card copy-draft" data-draft="${e(d.id)}" data-slot="${e(d.slot)}"><h3>${d.slot === 'vehicle' && d.vehicleFacts ? `${d.vehicleFacts.year} ${e(d.vehicleFacts.make)} ${e(d.vehicleFacts.model)}${d.vehicleFacts.trim ? ` ${e(d.vehicleFacts.trim)}` : ''} — ` : ''}${e(slotLabel(d.slot))}${d.editedByDealer ? ' — Edited by you' : ''}</h3><p class="copy-text">${e(d.text)}</p>${d.slot === 'vehicle' ? '<p class="muted">Approving writes this to the vehicle’s listing description. The same text is used word for word in the Facebook catalog feed and the other destination feeds.</p>' : ''}${d.replacesText ? `<p class="muted">${d.slot === 'about' ? 'Suggested rewrite — your current text:' : 'This would replace:'}</p><p class="copy-text muted">${e(d.replacesText)}</p>` : ''}<p class="muted">${e(d.basis)}</p>${d.flags.length ? `<ul class="flags">${d.flags.map(f => `<li>${e(f)}</li>`).join('')}</ul>` : ''}<div class="form-actions"><button class="primary" data-act="approve">Approve &amp; publish</button><button data-act="edit">Edit</button><button data-act="reject">Reject</button></div><div class="copy-edit" hidden><label>Your text<textarea rows="5" maxlength="5000">${e(d.text)}</textarea></label><div class="form-actions"><button data-act="save-edit" class="primary">Save edit</button></div></div><p class="copy-status" role="status"></p></article>`).join('') : '<p class="muted">No drafts waiting.</p>';
  const vehicleCard = (v: WebsiteCopyData['needsDescriptionList'][number], canDraft: boolean) => `<div class="card"><b>${v.year} ${e(v.make)} ${e(v.model)}${v.trim ? ` ${e(v.trim)}` : ''}</b><p class="muted">Stock ${e(v.stockNumber)} · ${v.mileage === null ? 'Mileage not listed' : `${v.mileage.toLocaleString('en-US')} miles`} · $${Math.round(v.listPriceCents / 100).toLocaleString('en-US')} · ${v.photoCount} photo${v.photoCount === 1 ? '' : 's'}</p>${!canDraft ? '' : `<div class="form-actions"><button data-draft-vehicle="${e(v.id)}">Draft description · 1 credit</button></div>`}</div>`;
  const needs = c.needsDescriptionList.length ? `<h3>Needs a description</h3>${c.needsDescriptionList.map(v => vehicleCard(v, !off)).join('')}` : '';
  const rejected = c.rejectedDescriptionList.length ? `<h3>Rejected descriptions</h3><p>You rejected these drafts. Update the vehicle’s price or mileage before drafting again.</p>${c.rejectedDescriptionList.map(v => vehicleCard(v, false)).join('')}` : '';
  const staleDesc = c.staleDescriptions.length ? `<h3>Stale descriptions</h3>${c.staleDescriptions.map(s => `<div class="card"><b>${e(s.title)}</b><p class="copy-text">${e(s.text)}</p><p class="flags">Stale: ${e(s.stale.join('; '))}. The live text stays up until you draft fresh or edit it.</p></div>`).join('')}` : '';
  const aboutLive = c.live.some(l => l.slot === 'about');
  const currentAbout = !aboutLive && c.currentAbout ? `<h3>Live copy</h3><div class="card"><b>About page</b><p class="copy-text">${e(c.currentAbout)}</p><p class="muted">This is the About text from your settings above — it is what shoppers see today.</p></div>` : '';
  const live = c.live.length ? `<h3>Live copy</h3>${c.live.map(l => `<div class="card"><b>${e(slotLabel(l.slot))}</b><p class="copy-text">${e(l.liveText ?? '')}</p>${l.stale.length ? `<p class="flags">Stale: ${e(l.stale.join('; '))}. The live text stays up until you draft fresh or edit it.</p>` : ''}${l.slot === 'about' ? '<p class="muted">This approved copy is what shoppers see. Editing the About field above does not change it — draft a fresh version to replace it.</p>' : ''}</div>`).join('')}` : '';
  const draftButtons = off ? '' : `<div class="form-actions"><button data-draft-slot="home-hero">Draft home hero · 1 credit</button><button data-draft-slot="about">Draft About page · 1 credit</button>${c.facts.city && c.facts.vehicleCount > 0 ? '<button data-draft-slot="local-page">Draft local page · 1 credit</button>' : ''}</div><p class="copy-status" id="copy-draft-status" role="status"></p>${!c.facts.city ? '<p class="muted">No local page yet — set your store address above and your site gains a “Used cars in your town” page for the town in that address.</p>' : c.facts.vehicleCount === 0 ? '<p class="muted">Your local page is up. Draft copy for it once a vehicle is on the lot — it is built from your live inventory facts.</p>' : ''}`;
  const offLine = c.assistantState === 'exhausted' ? '<p>The assistant credit pool is empty. Add credits or wait for the next cycle to draft more descriptions.</p>'
    : c.assistantState === 'disabled' ? '<p>Your live copy and these lists work without the assistant. Hand-edit paths: the About field above and each vehicle’s description on its edit page.</p>'
    : off ? '<p>Drafting needs the AI assistant. Your site and these lists work without it.</p><p class="muted">Hand-edit paths: the About field above and each vehicle’s description on its edit page.</p>' : '';
  return `<section class="card" id="website-copy"><h2>Website copy</h2><div id="copy-batch">${batchHtml(c)}</div>${tiles}${offLine}${thin}<h3>Drafts waiting</h3>${drafts}${draftButtons}${needs}${rejected}${currentAbout}${live}${staleDesc}<p class="muted">Drafts are written only from your store facts and vehicle records — never from reviews, awards, or sales claims the records do not support.</p></section>`;
}
export async function websiteRoute(ui: UI) {
  if (!ui.admin) { ui.shell('<h1>Website</h1><p>Only administrators can manage the website.</p>'); return; }
  const s = await ui.api<WebsiteSettings & {siteUrl: string; suggestedSlug?: string}>('/settings/website'); if (!ui.current()) return;
  let copy: WebsiteCopyData | undefined;
  try { copy = await ui.api<WebsiteCopyData>('/settings/website-copy'); } catch { copy = undefined; }
  if (!ui.current()) return;
  ui.shell(websiteSettingsHtml(s) + (copy ? websiteCopyHtml(copy) : ''));
  const form = document.querySelector<HTMLFormElement>('#website-settings')!;
  form.addEventListener('submit', async event => {
    event.preventDefault(); const button = form.querySelector('button')!; button.disabled = true;
    try {
      await ui.api<WebsiteSettings>('/settings/website', 'PUT', {...Object.fromEntries(new FormData(form)), chatEnabled: form.querySelector<HTMLInputElement>('[name=chatEnabled]')!.checked, version: s.version});
      // Re-render so the address and public link shown are the ones just
      // saved — a claimed or changed slug changes both — and keep the
      // saved confirmation on the fresh render. If the re-read fails, the
      // save still stands: confirm it on the form already on screen.
      try { if (ui.current()) await websiteRoute(ui); } catch { /* The save committed; fall through to the confirmation. */ }
      if (ui.current()) { const note = document.querySelector('#website-saved'); if (note) note.textContent = 'Website saved. Your public pages now use these settings.'; }
    } catch (error) { if (ui.current()) ui.flash(error); }
    finally { button.disabled = false; }
  });
  if (copy) bindWebsiteCopy(ui, copy);
}

function bindWebsiteCopy(ui: UI, copy: WebsiteCopyData) {
  const versions = new Map(copy.draftsWaiting.map(d => [d.id, d.version]));
  const slotVersions = new Map(copy.live.map(l => [l.slot, l.version]));
  document.querySelectorAll<HTMLButtonElement>('[data-draft-slot]').forEach(button => button.addEventListener('click', async () => {
    button.disabled = true;
    try { await ui.api('/settings/website-copy/draft', 'POST', {slot: button.dataset.draftSlot}); if (ui.current()) await websiteRoute(ui); }
    catch (error) { if (ui.current()) ui.flash(error); button.disabled = false; }
  }));
  document.querySelectorAll<HTMLButtonElement>('[data-draft-vehicle]').forEach(button => button.addEventListener('click', async () => {
    button.disabled = true;
    try { await ui.api('/settings/website-copy/draft', 'POST', {vehicleId: button.dataset.draftVehicle}); if (ui.current()) await websiteRoute(ui); }
    catch (error) { if (ui.current()) ui.flash(error); button.disabled = false; }
  }));
  const panel = document.querySelector<HTMLElement>('#copy-batch')!;
  let batch = copy.batch;
  let startId: string | undefined;
  let running = false;
  const active = () => ui.current() && panel.isConnected;
  panel.addEventListener('click', async event => {
    const button = (event.target as Element).closest('button');
    if (!button) return;
    if (button.hasAttribute('data-pause')) {
      running = false;
      button.disabled = true;
      button.textContent = 'Pausing…';
      return;
    }
    if (running) return;
    running = true;
    const path = '/settings/website-copy/draft-batch';
    try {
      panel.innerHTML = batchHtml(copy, batch, true);
      if (button.hasAttribute('data-draft-all')) {
        startId ??= crypto.randomUUID();
        batch = await ui.api<DescriptionProgress>(path, 'POST', {batchId: startId, vehicleIds: copy.needsDescriptionList.slice(0, 100).map(v => v.id)});
      }
      while (active() && running && batch && !batch.complete) {
        panel.innerHTML = batchHtml(copy, batch, true);
        batch = await ui.api<DescriptionProgress>(path, 'POST', {batchId: batch.batchId});
        if (batch.processing && running) await new Promise(resolve => setTimeout(resolve, 5000));
      }
      // A long batch can finish while the dealer is editing site settings.
      // Refresh just the copy section so those unsaved fields survive.
      if (active()) {
        const updated = await ui.api<WebsiteCopyData>('/settings/website-copy');
        if (active()) {
          panel.closest('#website-copy')!.outerHTML = websiteCopyHtml(updated);
          bindWebsiteCopy(ui, updated);
        }
      }
    } catch (error) {
      if (active()) ui.flash(error);
    } finally {
      running = false;
      if (active()) panel.innerHTML = batchHtml(copy, batch);
    }
  });
  document.querySelectorAll<HTMLElement>('.copy-draft').forEach(card => {
    const id = card.dataset.draft!;
    card.querySelectorAll<HTMLButtonElement>('[data-act]').forEach(button => button.addEventListener('click', async () => {
      const act = button.dataset.act!;
      if (act === 'edit') { card.querySelector<HTMLElement>('.copy-edit')!.hidden = false; return; }
      button.disabled = true;
      try {
        if (act === 'save-edit') {
          const text = card.querySelector<HTMLTextAreaElement>('.copy-edit textarea')!.value;
          const saved = await ui.api<CopyDraft>(`/settings/website-copy/drafts/${id}/edit`, 'POST', {version: versions.get(id), text});
          versions.set(id, saved.version);
        } else {
          await ui.api(`/settings/website-copy/drafts/${id}/${act}`, 'POST', act === 'approve'
            ? {version: versions.get(id), slotVersion: slotVersions.get(card.dataset.slot ?? '') ?? 0}
            : {version: versions.get(id)});
        }
        if (ui.current()) await websiteRoute(ui);
      } catch (error) { if (ui.current()) ui.flash(error); button.disabled = false; }
    }));
  });
}
