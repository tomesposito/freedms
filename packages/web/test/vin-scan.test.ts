import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeVin, validateScannedVin, vinCheckDigitOk, vinScanFailureMessage } from '../src/vin.js';

// 1HGCM82633A004352 is the standard worked example of a valid VIN (check
// digit 3); 1M8GDM9AXKP042788 is the standard example with check digit X.
test('valid VINs pass format and check digit, including an X check digit', () => {
  assert.deepEqual(validateScannedVin('1HGCM82633A004352'), { ok: true, vin: '1HGCM82633A004352' });
  assert.deepEqual(validateScannedVin('1M8GDM9AXKP042788'), { ok: true, vin: '1M8GDM9AXKP042788' });
  assert.equal(vinCheckDigitOk('1HGCM82633A004352'), true);
});

test('a scanned read is normalized before validation', () => {
  assert.equal(normalizeVin(' 1hgcm82633a004352 '), '1HGCM82633A004352');
  assert.deepEqual(validateScannedVin('1hgcm82633a004352'), { ok: true, vin: '1HGCM82633A004352' });
});

test('a corrupted read fails the check digit and is rejected, not filled', () => {
  // One digit off the valid example: the check digit no longer verifies.
  const result = validateScannedVin('1HGCM82633A004353');
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'check-digit');
  assert.equal(vinCheckDigitOk('1HGCM82633A004353'), false);
  // A tampered check digit itself also fails.
  assert.equal(validateScannedVin('1HGCM82643A004352').ok, false);
});

test('short reads and forbidden characters are rejected with their own reasons', () => {
  const short = validateScannedVin('1HGCM82633A00435');
  assert.equal(short.ok, false);
  if (!short.ok) assert.equal(short.reason, 'length');
  const letters = validateScannedVin('1HGCM82633A00435I'); // I never appears in a VIN
  assert.equal(letters.ok, false);
  if (!letters.ok) assert.equal(letters.reason, 'characters');
  assert.equal(validateScannedVin('OHGCM82633A004352').ok, false); // O neither
});

test('failure messages tell the dealer to keep scanning', () => {
  for (const reason of ['length', 'characters', 'check-digit'] as const) {
    assert.match(vinScanFailureMessage(reason), /Keep scanning\./);
  }
  assert.match(vinScanFailureMessage('check-digit'), /check digit/);
});
