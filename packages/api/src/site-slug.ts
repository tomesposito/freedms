/** Dealer site slug (#267, ruled design D-S1..D-S4): the readable name in
 * the public site path — app.freedms.co/public/{slug}/site/. One shared
 * rule set: validation lives here, resolution reads the SLUG# pointer
 * (Dynamo) or the same settings records (memory), and the slug appears
 * in no record id and no event. */
export const RESERVED_SLUGS = new Set([
  'freedms', 'app', 'api', 'public', 'www', 'mail', 'support', 'help',
  'admin', 'operator', 'login', 'signup', 'share', 'invite', 'mcp',
  'site', 'inventory', 'vehicles', 'photos', 'chat', 'llms', 'facebook',
  'google', 'carsforsale',
]);
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Returns a plain-language problem, or null when the slug may be claimed. */
export function slugProblem(raw: string): string | null {
  const slug = raw.trim().toLowerCase();
  if (!/^[a-z0-9-]{3,40}$/.test(slug) || !/^[a-z]/.test(slug) || slug.endsWith('-') || slug.includes('--'))
    return 'Site name must be 3–40 characters: lowercase letters, numbers, and single hyphens, starting with a letter.';
  if (RESERVED_SLUGS.has(slug) || UUID_SHAPE.test(slug) || /^\d+$/.test(slug))
    return 'That site name is reserved. Pick another.';
  return null;
}
export const isUuidShaped = (value: string) => UUID_SHAPE.test(value);
/** Store-name suggestion (D-S2): punctuation dropped, spaces to hyphens,
 * truncated at a word boundary. A suggestion only — never auto-claimed. */
export function suggestSlug(storeName: string): string {
  let slug = storeName.toLowerCase().replace(/[^a-z0-9\s-]/g, '').replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-').replace(/^-+|-+$/g, '');
  if (slug.length > 40) {
    // Truncate at a word boundary, never mid-word: a separator exactly at
    // the limit keeps the first 40 whole; otherwise cut at the last
    // separator inside the limit; with no separator at all (one long
    // word) there is no honest suggestion.
    if (slug[40] === '-') slug = slug.slice(0, 40);
    else {
      const cut = slug.slice(0, 40);
      const boundary = cut.lastIndexOf('-');
      slug = boundary > 0 ? cut.slice(0, boundary) : '';
    }
    slug = slug.replace(/-+$/g, '');
  }
  // A suggestion that cannot be claimed (too short, starts with a digit,
  // reserved) is no suggestion at all.
  return slugProblem(slug) ? '' : slug;
}
export interface SlugResolution {
  tenantId: string;
  /** The tenant's current slug, or null when the alias outlived a claim. */
  currentSlug: string | null;
  alias: boolean;
  /** ISO timestamp; only set for an alias resolution. */
  expiresAt?: string;
}
export const ALIAS_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export function aliasLive(resolution: SlugResolution, now: Date): boolean {
  return !resolution.alias || !resolution.expiresAt || Date.parse(resolution.expiresAt) > now.getTime();
}
