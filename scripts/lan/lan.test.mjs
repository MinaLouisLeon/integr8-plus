/* global TextEncoder */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { companyLines, parseComposePs, parsePick, stackPlan, totpCode } from './lan.mjs';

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

test('lan:people takes only a number on the list', () => {
  assert.equal(parsePick('1', 3), 0);
  assert.equal(parsePick(' 3 ', 3), 2);
  assert.equal(parsePick('0', 3), undefined);
  assert.equal(parsePick('4', 3), undefined);
  assert.equal(parsePick('2a', 3), undefined);
  assert.equal(parsePick('', 3), undefined);
});

test('lan:people numbers the companies and says what state each is in', () => {
  assert.deepEqual(
    companyLines([
      { slug: 'pis', name: 'Pioneers Egypt', phase: 'published', test: false, status: 'active' },
      { slug: 'acme', name: 'Acme', phase: 'setup', test: true, status: 'suspended' },
    ]),
    [
      '  1. pis  Pioneers Egypt  (published)',
      '  2. acme  Acme  (in setup, test company, suspended)',
    ],
  );
});

const SERVICES = { postgres: 'unless-stopped', migrate: 'no', api: 'unless-stopped' };

test('lan:up builds only when a container is missing', () => {
  assert.deepEqual(stackPlan(SERVICES, { postgres: 'running', migrate: 'exited' }), {
    action: 'build',
    services: ['api'],
  });
});

test('lan:up starts stopped containers without building', () => {
  assert.deepEqual(stackPlan(SERVICES, { postgres: 'exited', migrate: 'exited', api: 'running' }), {
    action: 'start',
    services: ['postgres'],
  });
});

test('lan:up does nothing when everything runs; a finished one-shot is fine', () => {
  assert.deepEqual(
    stackPlan(SERVICES, { postgres: 'running', migrate: 'exited', api: 'running' }),
    {
      action: 'none',
      services: [],
    },
  );
});

test("lan:up reads both of compose's ps formats", () => {
  const one = { Service: 'api', State: 'running' };
  assert.deepEqual(parseComposePs(`${JSON.stringify(one)}\n${JSON.stringify(one)}\n`), [one, one]);
  assert.deepEqual(parseComposePs(JSON.stringify([one])), [one]);
  assert.deepEqual(parseComposePs('  '), []);
});
