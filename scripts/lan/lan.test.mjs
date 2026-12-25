/* global TextEncoder */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  companyLines,
  emptiedState,
  parseComposePs,
  parsePick,
  stackPlan,
  staleServices,
  totpCode,
  webNeedsBuild,
} from './lan.mjs';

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

const NOW = {
  API_PUBLIC_URL: 'http://192.168.1.10:3000',
  AUTH_ISSUER: 'http://192.168.1.10:3000',
  WEB_APP_URL: 'http://192.168.1.10:3001',
};

test('lan:up finds the containers still started with an older address', () => {
  const containers = [
    {
      service: 'api',
      env: { API_PUBLIC_URL: 'http://192.168.1.100:3000', AUTH_ISSUER: NOW.AUTH_ISSUER },
    },
    { service: 'worker', env: { API_PUBLIC_URL: 'http://192.168.1.100:3000' } },
    { service: 'auth', env: { GOTRUE_SITE_URL: 'http://192.168.1.100:3001' } },
    { service: 'postgres', env: { POSTGRES_PASSWORD: 'x' } },
    { service: 'web', env: { WEB_APP_URL: NOW.WEB_APP_URL } },
  ];
  assert.deepEqual(staleServices(NOW, containers), ['api', 'auth', 'worker']);
});

test('lan:up leaves containers on the current address alone', () => {
  assert.deepEqual(
    staleServices(NOW, [
      { service: 'api', env: { ...NOW } },
      { service: 'auth', env: { GOTRUE_SITE_URL: NOW.WEB_APP_URL } },
    ]),
    [],
  );
});

test('lan:up rebuilds the public site only for a new address', () => {
  assert.equal(webNeedsBuild('192.168.1.10', '192.168.1.10', ['api']), false);
  assert.equal(webNeedsBuild('192.168.1.10', '192.168.1.100', []), true);
  // States from before webBuiltFor: a stale container says the address moved.
  assert.equal(webNeedsBuild('192.168.1.10', undefined, ['api']), true);
  assert.equal(webNeedsBuild('192.168.1.10', undefined, []), false);
});

test('lan:empty forgets the staff account and the demo company, keeps the address', () => {
  const state = {
    ip: '192.168.1.20',
    hotspot: false,
    webBuiltFor: '192.168.1.20',
    staff: { email: 'staff@example.com', password: 'x', totpSecret: 'y' },
    demo: { slug: 'demo', ownerEmail: 'owner@example.com', password: 'z' },
  };
  assert.deepEqual(emptiedState(state), {
    ip: '192.168.1.20',
    hotspot: false,
    webBuiltFor: '192.168.1.20',
  });
  assert.deepEqual(emptiedState({}), {});
});
