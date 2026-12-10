// Store-address parsing for the public site and its copy layer (#239/#241).
// Free-text addresses, parsed plainly: the city is the second comma
// segment and the state the third — no city, no local page (D-W6).

export function cityOf(address: string): string {
  // "412 W Main St, Rockford, IL 61101" -> "Rockford".
  const parts = address.split(',').map(part => part.trim()).filter(Boolean);
  if (parts.length < 2) return '';
  const segment = parts[1];
  // A second segment that is really the state/ZIP tail of an address with
  // no city ("412 W Main St, IL 61101") is not a city — naming it as one
  // would put a state code in the page title and the draft prompt.
  if (/^\d{5}(-\d{4})?$/.test(segment)) return '';
  if (/^[A-Za-z]{2}(\s+\d{5}(-\d{4})?)?$/.test(segment) && US_STATES[segment.slice(0, 2).toUpperCase()]) return '';
  return segment;
}

const US_STATES: Record<string, string> = {AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming'};

export function stateOf(address: string): string {
  // "412 W Main St, Rockford, IL 61101" -> "Illinois". ZIP stripped; a
  // known US abbreviation expands to the full name, anything else is
  // carried as written.
  const parts = address.split(',').map(part => part.trim()).filter(Boolean);
  if (parts.length < 3) return '';
  const raw = parts[2].replace(/\b\d{5}(?:-\d{4})?\b/, '').trim();
  return US_STATES[raw.toUpperCase()] ?? raw;
}
