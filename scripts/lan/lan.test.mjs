import assert from 'node:assert/strict';
import { test } from 'node:test';
import { totpCode } from './lan.mjs';

// RFC 6238's SHA-1 test secret ("12345678901234567890" in base32); its
// 8-digit answers end in these six digits.
const SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

test('lan:code makes the same codes as the API checks', () => {
  assert.equal(totpCode(SECRET, 59_000), '287082');
  assert.equal(totpCode(SECRET, 1_111_111_109_000), '081804');
  assert.equal(totpCode(SECRET, 1_234_567_890_000), '005924');
});
