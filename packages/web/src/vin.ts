// VIN validation for the camera scanner (#276). A barcode read is only offered
// for confirmation when the format is right AND the position-9 check digit
// verifies — a misread VIN poisons the vehicle record, so the scanner rejects
// bad reads in the sheet and keeps scanning instead of filling the form.

export type VinValidation =
  | { ok: true; vin: string }
  | { ok: false; vin: string; reason: 'length' | 'characters' | 'check-digit' };

const VIN_PATTERN = /^[A-HJ-NPR-Z0-9]{17}$/;

// ISO 3779 transliteration: digits keep their value, letters map as below
// (I, O and Q never appear in a VIN).
const VALUES: Record<string, number> = {
  '0': 0, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9,
  A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8, J: 1, K: 2, L: 3, M: 4, N: 5,
  P: 7, R: 9, S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9,
};
const WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];

export function normalizeVin(raw: string): string {
  return raw.trim().toUpperCase().replace(/[\s-]+/g, '');
}

export function vinCheckDigitOk(vin: string): boolean {
  if (!VIN_PATTERN.test(vin)) return false;
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += VALUES[vin[i]] * WEIGHTS[i];
  const remainder = sum % 11;
  const expected = remainder === 10 ? 'X' : String(remainder);
  return vin[8] === expected;
}

export function validateScannedVin(raw: string): VinValidation {
  const vin = normalizeVin(raw);
  if (vin.length !== 17) return { ok: false, vin, reason: 'length' };
  if (!VIN_PATTERN.test(vin)) return { ok: false, vin, reason: 'characters' };
  if (!vinCheckDigitOk(vin)) return { ok: false, vin, reason: 'check-digit' };
  return { ok: true, vin };
}

export function vinScanFailureMessage(reason: 'length' | 'characters' | 'check-digit'): string {
  if (reason === 'check-digit') return 'That read failed the VIN check digit, so it is probably a misread. Keep scanning.';
  if (reason === 'length') return 'That read was not a full 17-character VIN. Keep scanning.';
  return 'That read contains characters a VIN never uses. Keep scanning.';
}
