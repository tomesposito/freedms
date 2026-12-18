import type { DocumentStore } from './document-store.js';
import { projectedPhotoUrls, publiclyVisibleVehicles, serveVehiclePhoto } from './vehicle-photos.js';
import { buildFacebookRows, facebookCsv, feedDestinationFingerprint } from './facebook-feed.js';
import { buildCarsforsaleRows, buildGoogleRows, carsforsaleCsv, googleCsv } from './destination-feeds.js';
import { destinationFeedVehicles } from './feed-selection.js';
import { cityOf } from './site-address.js';
import type { Vehicle } from '@freedms/shared';
import { ApiError, missing } from './errors.js';
import { response, type ApiRequest, type ApiResponse } from './handler.js';
import type { RepositoryFactory } from './repository.js';

export function buildPublicInventory(dealer: string, vehicles: Vehicle[], photoBase = '') {
  return {
    '@context': 'https://schema.org', '@type': 'ItemList', name: `${dealer} — Inventory`,
    numberOfItems: publiclyVisibleVehicles(vehicles).length,
    itemListElement: publiclyVisibleVehicles(vehicles)
      .sort((a, b) => a.stockNumber.localeCompare(b.stockNumber) || a.id.localeCompare(b.id))
      .map((v, i) => {
        const image = projectedPhotoUrls(v, photoBase);
        return {
          '@type': 'ListItem', position: i + 1,
          item: {
            '@type': 'Offer', availability: 'https://schema.org/InStock',
            itemCondition: 'https://schema.org/UsedCondition', price: v.listPrice / 100, priceCurrency: 'USD',
            seller: {'@type': 'AutoDealer', name: dealer},
            itemOffered: {
              '@type': 'Car', name: [v.year, v.make, v.model, v.trim].filter(String).join(' '),
              vehicleIdentificationNumber: v.vin, modelDate: v.year,
              brand: {'@type': 'Brand', name: v.make}, model: v.model, vehicleModelDate: v.year,
              ...(v.mileage === null ? {} : {mileageFromOdometer: {'@type': 'QuantitativeValue', value: v.mileage, unitCode: 'SMI'}}),
              sku: v.stockNumber,
              ...(image.length ? {image} : {}),
            },
          },
        };
      }),
  };
}
export const escapeHtml = (value: string | number) => String(value).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]!));
export function publicInventoryHtml(dealer: string, document: ReturnType<typeof buildPublicInventory>): string {
  const list = document.itemListElement.map(({item: offer}) => {
    const car = offer.itemOffered;
    return `<li><h2>${escapeHtml(car.name)}</h2><p>$${escapeHtml(offer.price.toFixed(2))}</p>${car.mileageFromOdometer ? `<p>Mileage: ${escapeHtml(car.mileageFromOdometer.value)} miles</p>` : ''}<p>VIN: ${escapeHtml(car.vehicleIdentificationNumber)}</p><p>Stock number: ${escapeHtml(car.sku)}</p></li>`;
  }).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(document.name)}</title><meta name="description" content="${escapeHtml(`Used cars for sale at ${dealer}: ${document.numberOfItems} vehicles with live prices from the store's own records.`.slice(0, 160))}"><script type="application/ld+json">${JSON.stringify(document).replace(/</g, '\\u003c')}</script></head><body><h1>${escapeHtml(dealer)}</h1>${list ? `<ul>${list}</ul>` : '<p>No vehicles are currently available.</p>'}</body></html>`;
}

const PUBLIC_READS_PER_IP_PER_MINUTE = 120;
export type RateLimitBuckets = Map<string, {start: number; count: number}>;
export function createPublicInventoryHandler(documents?: DocumentStore, photoBase = '', publicBase = '', buckets: RateLimitBuckets = new Map()) {
  // The module-scope Lambda map rejects local bursts before a repository
  // call. The tenant repository enforces the same cap across instances.
  return async (request: ApiRequest, repositories: RepositoryFactory, now: Date): Promise<ApiResponse> => {
    const match = /^\/public\/([\w-]{1,128})\/(inventory\.json|inventory\.html|llms\.txt|facebook\.csv|google\.csv|carsforsale\.csv|photos\/([\w-]{1,128}))$/.exec(request.path);
    if (!match || Object.keys(request.query ?? {}).length) throw missing();
    if (request.method.toUpperCase() !== 'GET') throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
    const [, segment, format, photoId] = match;
    // #267: a slug segment resolves to its tenant exactly as in the dealer
    // site handler; a live alias 301s this GET to the current slug. The
    // document, feed and photo URLs themselves stay on the UUID form.
    let tenantId = segment;
    let repo = repositories.forTenant(segment), tenant = await repo.tenant();
    if (!tenant) {
      const resolution = repositories.tenantForSlug ? await repositories.tenantForSlug(segment.toLowerCase()) : undefined;
      if (!resolution || (resolution.alias && resolution.expiresAt && Date.parse(resolution.expiresAt) <= now.getTime())) throw missing();
      if (resolution.alias) {
        if (!resolution.currentSlug) throw missing();
        const redirect = response(301, null);
        redirect.headers['location'] = `/public/${resolution.currentSlug}` + request.path.slice(`/public/${segment}`.length);
        redirect.body = '';
        return redirect;
      }
      tenantId = resolution.tenantId;
      repo = repositories.forTenant(tenantId); tenant = await repo.tenant();
      if (!tenant) throw missing();
    }
    const time = now.getTime();
    // Expire idle keys so public traffic cannot accumulate buckets indefinitely.
    for (const [key, bucket] of buckets) if (time - bucket.start >= 60000) buckets.delete(key);
    const sourceIp = request.sourceIp ?? 'shared';
    const key = `${tenantId}:${sourceIp}`;
    const bucket = buckets.get(key) ?? {start: time, count: 0};
    buckets.set(key, bucket);
    if (++bucket.count > PUBLIC_READS_PER_IP_PER_MINUTE ||
        !await repo.consumePublicReadAttempt(sourceIp, Math.floor(time / 60000), PUBLIC_READS_PER_IP_PER_MINUTE)) {
      throw new ApiError(429, 'RATE_LIMITED', 'Too many requests. Try again later.');
    }
    if (photoId) return serveVehiclePhoto(repo, photoId, documents?.forTenant(tenantId));
    if (format === 'facebook.csv' || format === 'google.csv' || format === 'carsforsale.csv') {
      // Bounded published-feed pointer (#171, generalized to every
      // destination in #205): one config read, one pointer read for this
      // destination, then rows rebuilt from current inventory so withdrawals
      // and price/status/photo changes are reconciled at serve time. A
      // settings change since generation invalidates the pointer until
      // regeneration; feed history is never scanned on this public path.
      const destination = format === 'facebook.csv' ? 'facebook' : format === 'google.csv' ? 'google' : 'carsforsale';
      const config = await repo.feedConfig();
      if (!(destination === 'facebook' ? config?.facebookEnabled : destination === 'google' ? config?.googleEnabled : config?.carsforsaleEnabled)) throw missing();
      const pointer = await repo.destinationFeedPointer(destination);
      if (!pointer || pointer.fingerprint !== feedDestinationFingerprint(config!, destination)) throw missing();
      const vehicles = await destinationFeedVehicles(repo, config!);
      const result = response(200, null);
      result.headers['content-type'] = 'text/csv; charset=utf-8';
      result.body = destination === 'facebook' ? facebookCsv(buildFacebookRows(vehicles, config!, tenantId, tenant.name, photoBase, publicBase))
        : destination === 'google' ? googleCsv(buildGoogleRows(vehicles, config!, tenantId, tenant.name, photoBase, publicBase))
        : carsforsaleCsv(buildCarsforsaleRows(vehicles, config!, tenantId, tenant.name, photoBase, publicBase));
      return result;
    }
    // The agent index is a static pointer list: serve it without reading any
    // vehicles (#170). Only the inventory document formats enumerate inventory,
    // and they ask the repository for available vehicles directly.
    if (format === 'llms.txt') {
      const result = response(200, null);
      result.headers['content-type'] = 'text/plain; charset=utf-8';
      // #267: the site line names the slug address when one exists; the
      // inventory document links stay on the UUID form, as designed.
      const settings = await repo.crmGet('website-settings', 'website');
      // #241/#294: the local page joins the agent index only when the store
      // address names a city — no city, no page, no index entry. The decision
      // uses the same cityOf() the page itself resolves with: a segment
      // count alone lets a state/ZIP-only tail ("412 W Main St, IL 61101")
      // advertise a page that 404s.
      const address = settings?.address || tenant.address || '';
      const localLine = cityOf(address) ? `- /public/${settings?.slug ?? tenantId}/site/local\n` : '';
      result.body = `# ${tenant.name}\n\nInventory:\n- /public/${tenantId}/inventory.json\n- /public/${tenantId}/inventory.html\n- /public/${settings?.slug ?? tenantId}/site/\n${localLine}`;
      return result;
    }
    const document = buildPublicInventory(tenant.name, await repo.list({status: 'available'}), photoBase);
    const result = response(200, document);
    if (format === 'inventory.html') {
      result.headers['content-type'] = 'text/html; charset=utf-8';
      result.body = publicInventoryHtml(tenant.name, document);
    }
    return result;
  };
}
