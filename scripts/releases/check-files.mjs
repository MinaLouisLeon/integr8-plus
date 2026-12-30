#!/usr/bin/env node
/* global console, process */
// Whether a release has every file it must have, before it is published.
//
// GitHub sometimes has no Apple Silicon Mac to give: the jobs are then cancelled
// after fifteen minutes, and that held the whole 2.5.0 release back four times.
// So Forms for AI and the developer program for `macos-arm64` may be missing, with
// a warning. Everything else stops the release here, because the publish job runs
// even when a build did not succeed.
//
//   node scripts/releases/check-files.mjs --dir dist --version 2.5.0
//
// Read from the environment: DESKTOP_PLATFORMS (the JSON list of runners the
// installers were built on), FORMS_AI_BUILDS and DEV_MCP_BUILDS ("disabled" when
// the repository has switched those programs off).

import { readdirSync } from 'node:fs';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const OPTIONAL_LABEL = 'macos-arm64';
const LABELS = ['windows-x64', OPTIONAL_LABEL, 'macos-x64', 'linux-x64', 'linux-arm64'];
/** The ending that proves each runner's staff installer is there. */
const INSTALLER = { windows: '_x64-setup.exe', ubuntu: '_amd64.deb', macos: '.dmg' };

/** `{ missing, optional }`: what stops the release, and what it only goes without. */
export function checkFiles(names, version, { desktopPlatforms, formsAi = true, devMcp = true }) {
  const missing = [
    `integr8-api-${version}.tar.gz`,
    `integr8-web-${version}.tar.gz`,
    `openapi-${version}.json`,
  ].filter((name) => !names.includes(name));
  const optional = [];

  for (const platform of desktopPlatforms) {
    const ending = INSTALLER[platform.split('-')[0]];
    if (ending === undefined) {
      throw new Error(`No installer is known for the runner "${platform}"`);
    }
    const start = `integr8-plus-staff_${version}`;
    if (!names.some((name) => name.startsWith(start) && name.endsWith(ending))) {
      missing.push(`${start}…${ending}`);
    }
  }

  for (const label of LABELS) {
    const list = label === OPTIONAL_LABEL ? optional : missing;
    const program = `integr8-forms-ai-${version}-${label}${label.startsWith('windows') ? '.exe' : ''}`;
    if (formsAi && !names.includes(program)) {
      list.push(program);
    }
    const zip = `integr8-dev-mcp-${version}-${label}.zip`;
    if (devMcp && !names.includes(zip)) {
      list.push(zip);
    }
  }
  return { missing, optional };
}

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

if (process.argv[1] && relative(process.argv[1], fileURLToPath(import.meta.url)) === '') {
  const dir = argument('dir');
  const version = argument('version');
  if (dir === undefined || version === undefined) {
    console.error('Usage: check-files.mjs --dir <release files> --version X.Y.Z');
    process.exit(2);
  }
  const { missing, optional } = checkFiles(readdirSync(dir), version, {
    desktopPlatforms: JSON.parse(process.env.DESKTOP_PLATFORMS ?? '[]'),
    formsAi: process.env.FORMS_AI_BUILDS !== 'disabled',
    devMcp: process.env.DEV_MCP_BUILDS !== 'disabled',
  });
  for (const name of optional) {
    console.log(`::warning::${name} was not built: this release goes out without it.`);
  }
  for (const name of missing) {
    console.log(`::error::${name} is missing. Nothing was published: re-run the failed jobs.`);
  }
  process.exit(missing.length === 0 ? 0 : 1);
}
