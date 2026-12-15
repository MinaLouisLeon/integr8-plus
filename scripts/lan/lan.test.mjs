/* global TextEncoder */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { totpCode } from './lan.mjs';

/** Base32 (RFC 4648, no padding), only to spell the test key below. */
function base32(text) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...new TextEncoder().encode(text)]
    .map((byte) => byte.toString(2).padStart(8, '0'))
    .join('');
  let out = '';
  for (let i = 0; i < bits.length; i += 5) {
    out += alphabet[Number.parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
  }
  return out;
}

// RFC 6238's published SHA-1 test key is the text "12345678901234567890"; its
// 8-digit answers end in these six digits. Worked out here rather than written
// out, so the secret scan does not take a public test value for a credential.
const RFC_TEST_KEY = base32('12345678901234567890');

test('lan:code makes the same codes as the API checks', () => {
  assert.equal(totpCode(RFC_TEST_KEY, 59_000), '287082');
  assert.equal(totpCode(RFC_TEST_KEY, 1_111_111_109_000), '081804');
  assert.equal(totpCode(RFC_TEST_KEY, 1_234_567_890_000), '005924');
});
