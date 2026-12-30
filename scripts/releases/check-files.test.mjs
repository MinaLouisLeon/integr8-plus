import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkFiles } from './check-files.mjs';

const VERSION = '2.5.0';
const desktopPlatforms = ['ubuntu-latest', 'windows-latest', 'macos-latest'];
const labels = ['windows-x64', 'macos-arm64', 'macos-x64', 'linux-x64', 'linux-arm64'];
/** Names as the 2.3.0 release had them. */
const all = [
  'integr8-api-2.5.0.tar.gz',
  'integr8-web-2.5.0.tar.gz',
  'openapi-2.5.0.json',
  'integr8-plus-staff_2.5.0_x64-setup.exe',
  'integr8-plus-staff_2.5.0_amd64.deb',
  'integr8-plus-staff_2.5.0_aarch64.dmg',
  ...labels.map((l) => `integr8-forms-ai-2.5.0-${l}${l.startsWith('windows') ? '.exe' : ''}`),
  ...labels.map((l) => `integr8-dev-mcp-2.5.0-${l}.zip`),
];
const without = (...parts) => all.filter((name) => !parts.some((part) => name.includes(part)));

test('a whole release has nothing missing', () => {
  assert.deepEqual(checkFiles(all, VERSION, { desktopPlatforms }), { missing: [], optional: [] });
});

test('the Apple Silicon programs may be missing', () => {
  assert.deepEqual(checkFiles(without('macos-arm64'), VERSION, { desktopPlatforms }), {
    missing: [],
    optional: ['integr8-forms-ai-2.5.0-macos-arm64', 'integr8-dev-mcp-2.5.0-macos-arm64.zip'],
  });
});

test('anything else missing stops the release', () => {
  for (const name of all.filter((file) => !file.includes('macos-arm64'))) {
    const { missing } = checkFiles(without(name), VERSION, { desktopPlatforms });
    assert.equal(missing.length, 1, name);
  }
  assert.ok(checkFiles([], VERSION, { desktopPlatforms }).missing.length > 0);
});

test('programs and platforms the repository switched off are not expected', () => {
  assert.deepEqual(
    checkFiles(without('forms-ai', 'dev-mcp', '.dmg'), VERSION, {
      desktopPlatforms: ['ubuntu-latest', 'windows-latest'],
      formsAi: false,
      devMcp: false,
    }),
    { missing: [], optional: [] },
  );
});
