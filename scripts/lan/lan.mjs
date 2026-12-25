#!/usr/bin/env node
/* global Buffer, console, fetch, process, setTimeout */
/**
 * Integr8 Plus on your own network, in one command (docs/deployment/README.md,
 * "Trying it on your own network").
 *
 *   pnpm lan:up        start everything (the first run also makes the settings,
 *                      a staff account and a demo company with data)
 *   pnpm lan:empty     the same with no company at all, to onboard one yourself
 *                      with /onboard-company and the developer MCP server: an
 *                      earlier run's data (every company, the staff account,
 *                      the files) is deleted first; lan:up --no-demo keeps it
 *   pnpm lan:desktop   the desktop app (development build) against it
 *   pnpm lan:code      the staff account's current authenticator code
 *   pnpm lan:status    what is running, and the addresses
 *   pnpm lan:people    pick a company, see its people, and give one a new
 *                      password (passwords are kept hashed: none can be shown)
 *   pnpm lan:down      stop it; the data stays
 *   pnpm lan:reset     stop it and delete its data; the next lan:up starts clean
 *   pnpm lan:export <short name>
 *                      one company as a transfer archive in deploy/transfers/,
 *                      to import on a server (docs/deployment/README.md,
 *                      "Moving a company to another server")
 *
 * Options: --ip <address> picks this computer's address on the network when the
 * guess is wrong; --hotspot uses Windows Mobile Hotspot's fixed address (kept
 * until --no-hotspot), for showing it away from home; --api <url> points
 * lan:desktop at another computer's stack. Each lan:up and lan:empty checks the
 * address the running containers were started with and starts again those
 * still on an older one.
 *
 * Plain Node, no packages, so it runs the same on Windows, macOS and Linux with
 * Docker (Docker Desktop on Windows). Everything it makes is in deploy/.lan/,
 * which git ignores: the settings (deploy/.lan/.env, test secrets made here and
 * nowhere else), what it has done (state.json) and the sign-ins
 * (credentials.txt). Every outside service is a stand-in: files on disk, no
 * email, no push, no maps, no app releases.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const LAN_DIR = join(ROOT, 'deploy', '.lan');
const ENV_FILE = join(LAN_DIR, '.env');
const STATE_FILE = join(LAN_DIR, 'state.json');
const CREDENTIALS_FILE = join(LAN_DIR, 'credentials.txt');
const PROJECT = 'integr8-lan';
const API_PORT = 3000;
const WEB_PORT = 3001;
const DESKTOP_PORT = 3002;
const FIREWALL_RULE = 'Integr8 Plus LAN test';
const STAFF_EMAIL = 'staff@example.com';
const OWNER_EMAIL = 'owner@example.com';
const IS_WINDOWS = process.platform === 'win32';

const COMPOSE = [
  'compose',
  '-p',
  PROJECT,
  '-f',
  'deploy/compose.yml',
  '-f',
  'deploy/compose.lan.yml',
  '--env-file',
  'deploy/.lan/.env',
];

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function say(line = '') {
  console.log(line);
}

function step(title) {
  say('');
  say(`== ${title}`);
}

function fail(message) {
  console.error('');
  console.error(`Stopped: ${message}`);
  process.exit(1);
}

function flag(name) {
  return process.argv.includes(`--${name}`);
}

function option(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

/** Runs a command where the person sees it; stops the script when it fails. */
function run(command, args, { allowFailure = false, env } = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, ...env },
  });
  if (result.error !== undefined) {
    fail(`could not start ${command}: ${result.error.message}`);
  }
  if (result.status !== 0 && !allowFailure) {
    fail(`${command} ${args.join(' ')} failed (exit code ${String(result.status)}).`);
  }
  return result.status === 0;
}

/** Runs a command quietly and returns what it printed. */
function capture(command, args, { env } = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    ok: result.error === undefined && result.status === 0,
    out: result.stdout ?? '',
    err: result.stderr ?? result.error?.message ?? '',
  };
}

/**
 * pnpm, the one that started this script when there is one: through Node and
 * its own JavaScript file, so Windows needs no shell (pnpm.cmd).
 */
function pnpmCommand(args) {
  const execPath = process.env.npm_execpath;
  if (execPath !== undefined && /pnpm/i.test(execPath) && execPath.endsWith('js')) {
    return { command: process.execPath, args: [execPath, ...args] };
  }
  return IS_WINDOWS
    ? { command: 'cmd.exe', args: ['/d', '/s', '/c', 'pnpm', ...args] }
    : { command: 'pnpm', args };
}

function secret(bytes = 24) {
  return randomBytes(bytes).toString('hex');
}

function readState() {
  return existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : {};
}

function writeState(state) {
  writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

function appendCredentials(text) {
  const before = existsSync(CREDENTIALS_FILE) ? readFileSync(CREDENTIALS_FILE, 'utf8') : '';
  writeFileSync(CREDENTIALS_FILE, `${before}${text}\n`);
}

// ---------------------------------------------------------------------------
// This computer's address on the network
// ---------------------------------------------------------------------------

/** Docker's, WSL's and virtual machines' own adapters, never the Wi-Fi. */
const VIRTUAL =
  /vEthernet|WSL|Hyper-V|docker|br-|veth|VirtualBox|VMware|vmnet|utun|tailscale|zerotier|loopback/i;
const WIRELESS = /wi-?fi|wlan|wireless|wl/i;

function isPrivate(address) {
  return (
    address.startsWith('10.') ||
    address.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(address)
  );
}

function candidateAddresses() {
  const found = [];
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal && isPrivate(entry.address)) {
        found.push({ name, address: entry.address });
      }
    }
  }
  return found;
}

/**
 * Windows Mobile Hotspot always gives this computer this address on the
 * network it makes, wherever it is: a stack started with it keeps working at a
 * client's office with nothing to restart (docs/deployment/README.md).
 */
export const HOTSPOT_ADDRESS = '192.168.137.1';

/**
 * The address to use. `--hotspot` is remembered (state.hotspot) until
 * `--no-hotspot`, so a laptop kept for demonstrations stays on the hotspot's
 * address whatever network it is on; `--ip` wins over both for one run.
 */
function chooseAddress(state) {
  if (flag('hotspot')) {
    state.hotspot = true;
  } else if (flag('no-hotspot')) {
    delete state.hotspot;
  }
  const chosen = option('ip');
  if (chosen !== undefined) {
    return chosen;
  }
  const candidates = candidateAddresses();
  if (state.hotspot === true) {
    if (!candidates.some((c) => c.address === HOTSPOT_ADDRESS)) {
      say(
        `Hotspot mode: using ${HOTSPOT_ADDRESS}, which this computer has only while its Mobile Hotspot is on (Settings > Network > Mobile hotspot). This computer reaches it at localhost either way; pnpm lan:up --no-hotspot goes back to the Wi-Fi's address.`,
      );
    }
    return HOTSPOT_ADDRESS;
  }
  const remembered = state.ip;
  if (remembered !== undefined && candidates.some((c) => c.address === remembered)) {
    return remembered;
  }
  const real = candidates.filter((c) => !VIRTUAL.test(c.name));
  const pick = real.find((c) => WIRELESS.test(c.name)) ?? real[0] ?? candidates[0];
  if (pick === undefined) {
    fail(
      'this computer has no address on a home or office network. Connect to the Wi-Fi, or name the address with --ip <address> (ipconfig shows it).',
    );
  }
  if (real.length > 1) {
    say(
      `Several network addresses: ${real.map((c) => `${c.address} (${c.name})`).join(', ')}. Using ${pick.address}; choose another with --ip <address>.`,
    );
  }
  return pick.address;
}

// ---------------------------------------------------------------------------
// The settings file
// ---------------------------------------------------------------------------

function addressLines(ip) {
  const api = `http://${ip}:${String(API_PORT)}`;
  const web = `http://${ip}:${String(WEB_PORT)}`;
  return {
    PUBLIC_API_URL: api,
    API_PUBLIC_URL: api,
    AUTH_ISSUER: api,
    WEB_APP_URL: web,
    // The public site's own pages (accepting an invitation calls the API from
    // the browser; without it every invitation link reads "no longer valid"),
    // the desktop development build on any computer (it runs on its own
    // localhost), and the real desktop app's window.
    API_CORS_ORIGINS: [
      web,
      `http://localhost:${String(DESKTOP_PORT)}`,
      `http://127.0.0.1:${String(DESKTOP_PORT)}`,
      'tauri://localhost',
      'http://tauri.localhost',
    ].join(','),
  };
}

/** The signing keys and Auth's secrets, from the repository's own generator. */
function keygen() {
  const pnpm = pnpmCommand(['--silent', '--filter', '@integr8/auth', 'keygen']);
  const result = capture(pnpm.command, pnpm.args);
  if (!result.ok) {
    fail(
      `could not make the signing keys (pnpm --filter @integr8/auth keygen). Run pnpm install first.\n${result.err}`,
    );
  }
  const lines = {};
  for (const line of result.out.split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match !== null) {
      lines[match[1]] = match[2];
    }
  }
  for (const name of [
    'AUTH_SIGNING_KEY_ID',
    'AUTH_SIGNING_KEY',
    'AUTH_VERIFICATION_KEYS',
    'PLATFORM_SECRET_KEY',
    'SUPABASE_AUTH_JWT_SECRET',
    'SUPABASE_SERVICE_ROLE_KEY',
    'SUPABASE_AUTH_DB_PASSWORD',
  ]) {
    if (lines[name] === undefined) {
      fail(`the key generator did not print ${name}.`);
    }
  }
  return lines;
}

export function newSettings(ip) {
  const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
  const owner = secret();
  const app = secret();
  const auth = secret();
  const platform = secret();
  return {
    APP_ENV: 'staging',
    ...addressLines(ip),
    CONTACT_EMAIL: 'hello@example.com',
    APP_RELEASES: 'off',
    APP_BUILDS: 'off',
    POSTGRES_PASSWORD: owner,
    INTEGR8_APP_PASSWORD: app,
    INTEGR8_AUTH_PASSWORD: auth,
    INTEGR8_PLATFORM_PASSWORD: platform,
    DATABASE_URL_ADMIN: `postgres://postgres:${owner}@postgres:5432/integr8`,
    DATABASE_URL: `postgres://integr8_app:${app}@postgres:5432/integr8`,
    DATABASE_URL_AUTH: `postgres://integr8_auth:${auth}@postgres:5432/integr8`,
    DATABASE_URL_PLATFORM: `postgres://integr8_platform:${platform}@postgres:5432/integr8`,
    ...keygen(),
    HR_DATA_KEY: randomBytes(32).toString('base64'),
    ETA_CREDENTIALS_KEY: randomBytes(32).toString('base64'),
    ETA_ALLOW_PRODUCTION: 'false',
    STORAGE_CREDENTIALS_KEY: randomBytes(32).toString('base64'),
    // Shared by the API and the worker, so a file link one makes the other accepts.
    MEDIA_URL_SECRET: secret(32),
    APP_VERSION: version,
    API_RELEASE: version,
    MEDIA_STORAGE: 'local',
    GEOCODER: 'fake',
    PUSH_SENDER: 'recording',
    EMAIL_SENDER: 'recording',
    PDF_RENDERER: 'chromium',
    // The assistant answers from the help library: no key, no model, no cost.
    AI_ENABLED: 'true',
    AI_PROVIDER: 'none',
    API_MIN_SUPPORTED_CLIENT: '0.1.0',
  };
}

function readSettings() {
  const settings = {};
  for (const line of readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (match !== null) {
      settings[match[1]] = match[2];
    }
  }
  return settings;
}

function writeSettings(settings) {
  const body = Object.entries(settings)
    .map(([name, value]) => `${name}=${value}`)
    .join('\n');
  writeFileSync(
    ENV_FILE,
    `# Made by scripts/lan/lan.mjs (pnpm lan:up) for testing on this network only.\n# Test secrets: never copy them to a server. Delete this folder to start again.\n${body}\n`,
  );
}

// ---------------------------------------------------------------------------
// Docker and the firewall
// ---------------------------------------------------------------------------

function checkDocker() {
  if (!capture('docker', ['version', '--format', '{{.Server.Version}}']).ok) {
    fail(
      IS_WINDOWS
        ? 'Docker is not running. Start Docker Desktop, wait until it says it is running, and try again.'
        : 'Docker is not running, or this user cannot use it.',
    );
  }
  if (!capture('docker', ['compose', 'version']).ok) {
    fail('this Docker has no "docker compose". Install Docker Desktop, or the Compose plugin.');
  }
}

/** deploy/compose.yml joins the network "proxy" (a server's front proxy); it must exist. */
function ensureProxyNetwork() {
  if (!capture('docker', ['network', 'inspect', 'proxy']).ok) {
    run('docker', ['network', 'create', 'proxy']);
  }
}

/** Windows asks before letting other devices in; this adds one rule for the two ports. */
function openFirewall() {
  if (!IS_WINDOWS) {
    return;
  }
  const exists = capture('netsh', [
    'advfirewall',
    'firewall',
    'show',
    'rule',
    `name=${FIREWALL_RULE}`,
  ]).ok;
  if (exists) {
    return;
  }
  const added = capture('netsh', [
    'advfirewall',
    'firewall',
    'add',
    'rule',
    `name=${FIREWALL_RULE}`,
    'dir=in',
    'action=allow',
    'protocol=TCP',
    `localport=${String(API_PORT)},${String(WEB_PORT)}`,
    'profile=private',
  ]).ok;
  if (added) {
    say(
      `Windows Firewall: allowed ports ${String(API_PORT)} and ${String(WEB_PORT)} on private networks.`,
    );
  } else {
    say(
      [
        'Windows Firewall: could not add the rule (it needs an administrator). Phones and other',
        'computers cannot reach this one until it exists. In a terminal opened "as administrator":',
        `  netsh advfirewall firewall add rule name="${FIREWALL_RULE}" dir=in action=allow protocol=TCP localport=${String(API_PORT)},${String(WEB_PORT)} profile=private`,
        'and make sure Windows calls this Wi-Fi a Private network (Settings > Network > Wi-Fi).',
      ].join('\n'),
    );
  }
}

async function waitForApi() {
  const deadline = Date.now() + 15 * 60 * 1000;
  process.stdout.write('Waiting for the API');
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${String(API_PORT)}/health`);
      if (response.ok) {
        say(' ready.');
        return;
      }
    } catch {
      // Not listening yet.
    }
    process.stdout.write('.');
    await new Promise((done) => setTimeout(done, 5000));
  }
  say('');
  fail(`the API did not answer within 15 minutes. Its log: docker ${COMPOSE.join(' ')} logs api`);
}

// ---------------------------------------------------------------------------
// The staff account and the demo company
// ---------------------------------------------------------------------------

function createStaff(state) {
  if (state.staff !== undefined) {
    return;
  }
  step('A staff account (the Integr8 staff side of the desktop app)');
  const result = capture('docker', [
    ...COMPOSE,
    'run',
    '--rm',
    'api',
    'node',
    'dist/platform/admin-cli.js',
    'create',
    STAFF_EMAIL,
    'LAN',
    'Staff',
  ]);
  const password = /Password:\s+(\S+)/.exec(result.out)?.[1];
  const totp = /Secret:\s+(\S+)/.exec(result.out)?.[1];
  if (!result.ok || password === undefined || totp === undefined) {
    fail(`could not create the staff account.\n${result.out}\n${result.err}`);
  }
  state.staff = { email: STAFF_EMAIL, password, totpSecret: totp };
  writeState(state);
  appendCredentials(
    [
      'STAFF ACCOUNT (staff door of the desktop app)',
      `  Email:     ${STAFF_EMAIL}`,
      `  Password:  ${password}`,
      `  Secret:    ${totp}   (authenticator app, or run: pnpm lan:code)`,
      '',
    ].join('\n'),
  );
  say(`Created ${STAFF_EMAIL}.`);
}

function seedDemo(state) {
  if (state.demo !== undefined) {
    return;
  }
  step('A demo company with data in every section (a few minutes)');
  const password = `Lan-${randomBytes(9).toString('base64url')}`;
  const result = capture('docker', [
    ...COMPOSE,
    'run',
    '--rm',
    'api',
    'node',
    'dist/demo/cli.js',
    '--owner-email',
    OWNER_EMAIL,
    '--password',
    password,
    '--platform-user',
    STAFF_EMAIL,
    '--confirm-production',
  ]);
  process.stdout.write(result.out);
  const slug = /slug (\S+?),/.exec(result.out)?.[1];
  if (!result.ok || slug === undefined) {
    fail(`the demo company was not made.\n${result.err}`);
  }
  const people = result.out
    .split(/\r?\n/)
    .filter((line) => line.includes('@') && line.includes('password'))
    .map((line) => `  ${line.trim()}`);
  state.demo = { slug, ownerEmail: OWNER_EMAIL, password };
  writeState(state);
  appendCredentials(
    [
      `DEMO COMPANY (company door of the desktop app), short name: ${slug}`,
      `  Every person's password: ${password}`,
      ...people,
      '',
    ].join('\n'),
  );
}

// ---------------------------------------------------------------------------
// The second factor, for `pnpm lan:code`
// ---------------------------------------------------------------------------

function base32Decode(text) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const char of text.replace(/=+$/, '').toUpperCase()) {
    const value = alphabet.indexOf(char);
    if (value === -1) {
      throw new Error('The saved secret is not base32.');
    }
    bits += value.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(Number.parseInt(bits.slice(i, i + 8), 2));
  }
  return Buffer.from(bytes);
}

/** RFC 6238, the same as packages/auth/src/totp.ts: SHA-1, 30 seconds, 6 digits. */
export function totpCode(secretText, at = Date.now()) {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30)));
  const digest = createHmac('sha1', base32Decode(secretText)).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

// ---------------------------------------------------------------------------
// The commands
// ---------------------------------------------------------------------------

function summary(state, ip, withoutDemo = false) {
  say('');
  say('==================================================================');
  say(' Integr8 Plus is running on this network');
  say('==================================================================');
  say(
    `  API:          http://${ip}:${String(API_PORT)}   (this computer: http://localhost:${String(API_PORT)})`,
  );
  say(`  Public site:  http://${ip}:${String(WEB_PORT)}`);
  say(`  Sign-ins:     ${CREDENTIALS_FILE}`);
  say('');
  say('  Desktop app on this computer:   pnpm lan:desktop   (then open http://localhost:3002)');
  say(
    `  On another computer with the repository:  pnpm lan:desktop --api http://${ip}:${String(API_PORT)}`,
  );
  say('  Staff sign-in code:             pnpm lan:code');
  if (state.demo !== undefined) {
    say(`  Demo company short name:        ${state.demo.slug}`);
  }
  if (withoutDemo) {
    say('');
    say('  No demo company. To onboard one with Claude Code:');
    say(`    1. pnpm dev-mcp login --api http://localhost:${String(API_PORT)}`);
    say('       (the staff email, password and code from pnpm lan:code)');
    say('    2. restart Claude Code here so the integr8-dev server connects');
    say('    3. /onboard-company');
    say('  To move it to a server afterwards: pnpm lan:export <short name>');
  }
  say('  Stop: pnpm lan:down      Start clean: pnpm lan:reset, then pnpm lan:up');
  say('');
  say('  Nothing is emailed: sign-in codes and invitations are kept, not sent. Give a');
  say(
    `  person a password with: docker ${COMPOSE.join(' ')} run --rm api node dist/platform/admin-cli.js user-password <email>`,
  );
}

/**
 * What to do with the stack, from its services (name → restart policy) and the
 * containers compose already has for it (service → state):
 * - `build` when a service has no container yet: pull and build, then start;
 * - `start` when every service has one but a long-running one is not running;
 * - `none` when every long-running service is running.
 * One-shot services (restart "no": bootstrap, migrate) only need a container:
 * "exited" is how they finish.
 */
export function stackPlan(services, containers) {
  const missing = Object.keys(services).filter((name) => containers[name] === undefined);
  if (missing.length > 0) {
    return { action: 'build', services: missing };
  }
  const stopped = Object.entries(services)
    .filter(([name, restart]) => restart !== 'no' && containers[name] !== 'running')
    .map(([name]) => name);
  return stopped.length > 0
    ? { action: 'start', services: stopped }
    : { action: 'none', services: [] };
}

/** Compose's `ps --format json`: one object per line (newer) or one array (older). */
export function parseComposePs(text) {
  const trimmed = text.trim();
  if (trimmed === '') {
    return [];
  }
  if (trimmed.startsWith('[')) {
    return JSON.parse(trimmed);
  }
  return trimmed
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

function stackState() {
  const config = capture('docker', [...COMPOSE, 'config', '--format', 'json']);
  if (!config.ok) {
    fail(`docker compose could not read the stack's settings.\n${config.err}`);
  }
  const services = Object.fromEntries(
    Object.entries(JSON.parse(config.out).services).map(([name, service]) => [
      name,
      String(service.restart ?? 'no'),
    ]),
  );
  const ps = capture('docker', [...COMPOSE, 'ps', '-a', '--format', 'json']);
  if (!ps.ok) {
    fail(`docker compose could not list the stack's containers.\n${ps.err}`);
  }
  const containers = {};
  for (const container of parseComposePs(ps.out)) {
    // A running one wins when a service has more than one container.
    if (containers[container.Service] !== 'running') {
      containers[container.Service] = container.State;
    }
  }
  return stackPlan(services, containers);
}

/**
 * The address settings each container was started with, read from Docker
 * itself: state.json only says what the last run meant to do, and a run that
 * stopped halfway left it ahead of the containers.
 */
function containerAddresses() {
  const ids = capture('docker', [...COMPOSE, 'ps', '-a', '-q']);
  const list = ids.out.split(/\r?\n/).filter((id) => id.trim() !== '');
  if (!ids.ok || list.length === 0) {
    return [];
  }
  const inspected = capture('docker', ['inspect', ...list]);
  if (!inspected.ok) {
    return [];
  }
  return JSON.parse(inspected.out).map((container) => ({
    service: container.Config?.Labels?.['com.docker.compose.service'] ?? '',
    env: Object.fromEntries(
      (container.Config?.Env ?? []).map((line) => {
        const at = line.indexOf('=');
        return [line.slice(0, at), line.slice(at + 1)];
      }),
    ),
  }));
}

/**
 * The services whose containers still carry another address than `expected`
 * (addressLines' values). Auth knows the public site's address as
 * GOTRUE_SITE_URL. Containers without these settings are left out.
 */
export function staleServices(expected, containers) {
  const compared = { ...expected, GOTRUE_SITE_URL: expected.WEB_APP_URL };
  const stale = new Set();
  for (const { service, env } of containers) {
    for (const [name, value] of Object.entries(compared)) {
      if (env[name] !== undefined && env[name] !== value) {
        stale.add(service);
      }
    }
  }
  return [...stale].sort();
}

/**
 * Whether the public site's image must be built again: its browser files carry
 * the API's address. `builtFor` is the address of its last build (state.json);
 * older states lack it, and then a stale container says the address moved.
 */
export function webNeedsBuild(ip, builtFor, stale) {
  return builtFor === undefined ? stale.length > 0 : builtFor !== ip;
}

/**
 * Builds only what is missing. A new address is the exception: every
 * container still carrying the old one is started again with the new settings
 * (`up -d` recreates exactly those), and the public site is rebuilt first.
 */
function startStack({ ip, state, newSettings: madeSettings }) {
  const plan = madeSettings ? { action: 'build', services: [] } : stackState();
  if (plan.action === 'build') {
    step('Pulling, building and starting (the first time takes 10-20 minutes)');
    if (plan.services.length > 0) {
      say(`Not made yet: ${plan.services.join(', ')}.`);
    }
    run('docker', [...COMPOSE, 'pull', '--ignore-buildable']);
    run('docker', [...COMPOSE, 'up', '-d', '--build']);
    state.webBuiltFor = ip;
    writeState(state);
    return;
  }
  const stale = staleServices(addressLines(ip), containerAddresses());
  const buildWeb = webNeedsBuild(ip, state.webBuiltFor, stale);
  if (stale.length > 0 || buildWeb) {
    step(`Moving the stack to this computer's address, ${ip}`);
    if (stale.length > 0) {
      say(`Still on an older address: ${stale.join(', ')}. Starting them again.`);
    }
    if (buildWeb) {
      say('Rebuilding the public site, whose pages carry the API address.');
      run('docker', [...COMPOSE, 'build', 'web']);
      state.webBuiltFor = ip;
      writeState(state);
    }
    run('docker', [...COMPOSE, 'up', '-d']);
    return;
  }
  if (state.webBuiltFor === undefined) {
    state.webBuiltFor = ip;
    writeState(state);
  }
  if (plan.action === 'start') {
    step('Starting (no build)');
    say(`Not running: ${plan.services.join(', ')}.`);
    run('docker', [...COMPOSE, 'up', '-d']);
    return;
  }
  step('Containers');
  say('Every container is already running: nothing to build or start.');
}

async function up({ withoutDemo = flag('no-demo') } = {}) {
  checkDocker();
  mkdirSync(LAN_DIR, { recursive: true });
  const state = readState();
  const ip = chooseAddress(state);

  step('Settings');
  const hadSettings = existsSync(ENV_FILE);
  if (hadSettings) {
    const settings = readSettings();
    if (settings.API_PUBLIC_URL !== addressLines(ip).API_PUBLIC_URL) {
      say(
        `This computer's address is now ${ip} (the settings had ${String(settings.API_PUBLIC_URL)}): updating the addresses.`,
      );
    }
    writeSettings({ ...settings, ...addressLines(ip) });
  } else {
    writeSettings(newSettings(ip));
    say(`Made ${ENV_FILE} with new test secrets.`);
  }
  state.ip = ip;
  writeState(state);

  step('Docker network and firewall');
  ensureProxyNetwork();
  openFirewall();

  startStack({ ip, state, newSettings: !hadSettings });
  await waitForApi();

  createStaff(state);
  if (!withoutDemo) {
    seedDemo(state);
  }
  summary(state, ip, withoutDemo);
}

/**
 * What `lan:empty` keeps of the state once the database is gone: the address
 * choices and the web build, not the staff account or the demo company, which
 * lived in the deleted database.
 */
export function emptiedState(state) {
  return Object.fromEntries(
    Object.entries(state).filter(([key]) => key !== 'staff' && key !== 'demo'),
  );
}

/**
 * `pnpm lan:empty`: no company at all. A stack that ran before (lan:up's demo
 * company, or one onboarded since) is cleared first: its database and files
 * are deleted and a new staff account is made, so nothing of any earlier
 * company is left. The settings and the built images are kept. To start it
 * again keeping the data, use `pnpm lan:up --no-demo`.
 */
async function empty() {
  checkDocker();
  if (existsSync(ENV_FILE)) {
    step('Clearing the earlier data (every company, the staff account and the files)');
    run('docker', [...COMPOSE, 'down', '-v']);
    writeState(emptiedState(readState()));
    rmSync(CREDENTIALS_FILE, { force: true });
  }
  await up({ withoutDemo: true });
}

/**
 * `pnpm lan:export <short name>`: the company as a transfer archive, written to
 * deploy/transfers/ (compose's `transfer` service mounts it at /transfers). The
 * archive holds the company's people's password hashes: keep it like a password.
 */
function exportCompany() {
  checkDocker();
  if (!existsSync(ENV_FILE)) {
    fail('nothing to export: pnpm lan:up (or lan:empty) has not run here.');
  }
  const slug = process.argv[3];
  if (slug === undefined || slug.startsWith('--')) {
    fail('which company? pnpm lan:export <short name> [--without-passwords]');
  }
  if (!/^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/.test(slug)) {
    fail(`"${slug}" is not a company short name (lower-case letters, digits and hyphens).`);
  }
  mkdirSync(join(ROOT, 'deploy', 'transfers'), { recursive: true });
  const extra = flag('without-passwords') ? ['--without-passwords'] : [];
  step(`Exporting ${slug}`);
  run('docker', [
    ...COMPOSE,
    '--profile',
    'tools',
    'run',
    '--rm',
    'transfer',
    'node',
    'dist/transfer/cli.js',
    'export',
    slug,
    '--out',
    `/transfers/${slug}.tar.gz`,
    ...extra,
  ]);
  const file = join(ROOT, 'deploy', 'transfers', `${slug}.tar.gz`);
  say('');
  say(`Written: ${file}`);
  say('It holds password hashes (unless --without-passwords): keep it like a password,');
  say('and delete it once the company is imported. On the server, see');
  say('docs/deployment/README.md, "Moving a company to another server".');
}

function desktop() {
  const state = readState();
  const api = option('api') ?? `http://localhost:${String(API_PORT)}`;
  step('Building the shared packages the desktop app uses');
  const build = pnpmCommand(['exec', 'turbo', 'run', 'build', '--filter=@integr8/desktop^...']);
  run(build.command, build.args);
  step(`The desktop app (development build) against ${api}`);
  say(`Open http://localhost:${String(DESKTOP_PORT)} in a browser. Ctrl+C stops it.`);
  if (state.demo !== undefined) {
    say(`Company door: short name ${state.demo.slug}. Sign-ins: ${CREDENTIALS_FILE}`);
  }
  const dev = pnpmCommand(['--filter', '@integr8/desktop', 'dev']);
  const child = spawn(dev.command, dev.args, {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, VITE_API_BASE_URL: api },
  });
  child.on('exit', (code) => process.exit(code ?? 0));
}

function code() {
  const state = readState();
  if (state.staff === undefined) {
    fail('no staff account yet: run pnpm lan:up first.');
  }
  const seconds = 30 - (Math.floor(Date.now() / 1000) % 30);
  say(`${state.staff.email}  password ${state.staff.password}`);
  say(`Code: ${totpCode(state.staff.totpSecret)}   (good for ${String(seconds)} more seconds)`);
}

function status() {
  checkDocker();
  const state = readState();
  run('docker', [...COMPOSE, 'ps'], { allowFailure: true });
  if (state.ip !== undefined) {
    say('');
    say(
      `API http://${state.ip}:${String(API_PORT)} · public site http://${state.ip}:${String(WEB_PORT)}`,
    );
    if (state.hotspot === true) {
      say(`Hotspot mode (${HOTSPOT_ADDRESS}): pnpm lan:up --no-hotspot leaves it.`);
    }
    const stale = staleServices(addressLines(state.ip), containerAddresses());
    if (stale.length > 0) {
      say(
        `Still on an older address: ${stale.join(', ')}. Uploads and links fail until pnpm lan:up starts them again.`,
      );
    }
  }
}

function down() {
  checkDocker();
  if (!existsSync(ENV_FILE)) {
    say('Nothing to stop: pnpm lan:up has not run here.');
    return;
  }
  run('docker', [...COMPOSE, 'down']);
  say('Stopped. The data is kept; pnpm lan:up starts it again.');
}

function reset() {
  checkDocker();
  if (existsSync(ENV_FILE)) {
    run('docker', [...COMPOSE, 'down', '-v']);
  }
  rmSync(LAN_DIR, { recursive: true, force: true });
  say('Deleted the database, the files and deploy/.lan. pnpm lan:up starts clean.');
}

// ---------------------------------------------------------------------------
// `pnpm lan:people`: a company's people, and a new password for one of them
// ---------------------------------------------------------------------------

/**
 * Reads the local database as its owner, read-only: one query whose answer is
 * a single JSON value, so names with tabs or line breaks cannot break the
 * parsing. Only this script's own fixed queries come here.
 */
function queryJson(sql) {
  const result = capture('docker', [
    ...COMPOSE,
    'exec',
    '-T',
    'postgres',
    'psql',
    '-U',
    'postgres',
    '-d',
    'integr8',
    '-At',
    '-v',
    'ON_ERROR_STOP=1',
    '-c',
    sql,
  ]);
  if (!result.ok) {
    fail(`could not read the local database (is it running? pnpm lan:status).\n${result.err}`);
  }
  return JSON.parse(result.out.trim() || 'null') ?? [];
}

const COMPANIES_SQL = `select coalesce(json_agg(json_build_object(
  'slug', slug, 'name', name, 'phase', phase, 'test', is_test, 'status', status
) order by created_at), '[]') from tenants`;

/** Active and suspended members, and invitations nobody has accepted, revoked or let run out. */
function peopleSql(slug) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
    fail(`"${slug}" is not a company short name.`);
  }
  return `with t as (select id from tenants where slug = '${slug}')
select coalesce(json_agg(p order by p.kind, p.role, p.email), '[]') from (
  select 'member' as kind, u.email, u.display_name as name, u.role, u.status
    from tenant_users u join t on t.id = u.tenant_id
  union all
  select 'invitation', i.email, null, i.role, 'invited'
    from invitations i join t on t.id = i.tenant_id
   where i.accepted_at is null and i.revoked_at is null and i.expires_at > now()
) p`;
}

/** The number typed for a list of `count` items, or undefined when it is not one of them. */
export function parsePick(text, count) {
  const trimmed = String(text).trim();
  if (!/^\d+$/.test(trimmed)) {
    return undefined;
  }
  const number = Number(trimmed);
  return number >= 1 && number <= count ? number - 1 : undefined;
}

/** One line per company, numbered from 1, for the person to pick from. */
export function companyLines(companies) {
  return companies.map((company, index) => {
    const notes = [company.phase === 'setup' ? 'in setup' : 'published'];
    if (company.test) notes.push('test company');
    if (company.status !== 'active') notes.push(company.status);
    return `  ${String(index + 1)}. ${company.slug}  ${company.name}  (${notes.join(', ')})`;
  });
}

/**
 * One reader for the whole command, with the lines queued: answers typed ahead
 * (or piped in) arrive before their question is asked, and a second reader, or
 * readline's own question(), would drop them. Input that ends (Ctrl+D, or a pipe
 * running dry) answers "stop" from then on.
 */
let reader;
const lines = [];
const waiting = [];
let inputEnded = false;

function ask(prompt) {
  if (reader === undefined) {
    reader = createInterface({ input: process.stdin, terminal: false });
    reader.on('line', (line) => {
      const next = waiting.shift();
      if (next === undefined) lines.push(line);
      else next(line);
    });
    reader.on('close', () => {
      inputEnded = true;
      waiting.splice(0).forEach((next) => next(''));
    });
  }
  process.stdout.write(prompt);
  if (lines.length > 0) return Promise.resolve(lines.shift());
  if (inputEnded) return Promise.resolve('');
  return new Promise((next) => waiting.push(next));
}

function closeReader() {
  reader?.close();
}

async function choose(prompt, count) {
  for (;;) {
    const answer = await ask(prompt);
    if (answer.trim() === '') return undefined;
    const pick = parsePick(answer, count);
    if (pick !== undefined) return pick;
    say(`Type a number from 1 to ${String(count)}, or press Enter to stop.`);
  }
}

async function people() {
  try {
    await listPeople();
  } finally {
    closeReader();
  }
}

async function listPeople() {
  checkDocker();
  if (!existsSync(ENV_FILE)) {
    fail('nothing here yet: run pnpm lan:up (or lan:empty) first.');
  }
  const companies = queryJson(COMPANIES_SQL);
  if (companies.length === 0) {
    say('No companies yet. Make one with /onboard-company, or pnpm lan:up for the demo company.');
    return;
  }
  step('Companies on this computer');
  companyLines(companies).forEach((line) => say(line));
  const picked = await choose('\nWhich company? (number, Enter to stop) ', companies.length);
  if (picked === undefined) return;
  const company = companies[picked];

  const list = queryJson(peopleSql(company.slug));
  const members = list.filter((person) => person.kind === 'member');
  const invited = list.filter((person) => person.kind === 'invitation');
  step(`${company.name} (short name ${company.slug}, the desktop app's company door)`);
  if (members.length === 0) {
    say('  No one can sign in yet.');
  }
  members.forEach((person, index) => {
    const name = person.name ? `${person.name}  ` : '';
    const status = person.status === 'active' ? '' : `  (${person.status})`;
    say(`  ${String(index + 1)}. ${name}${person.email}  ${person.role}${status}`);
  });
  if (invited.length > 0) {
    say('');
    say('  Invited, not signed up yet (no password until the invitation is accepted):');
    invited.forEach((person) => say(`     ${person.email}  ${person.role}`));
    if (company.phase === 'setup') {
      say('  The company is in setup: invitations are held until staff publish it.');
    }
  }
  const state = readState();
  if (state.demo?.slug === company.slug) {
    say('');
    say(`  The demo company's people all use the password in ${CREDENTIALS_FILE}.`);
  }
  if (members.length === 0) return;

  say('');
  say("Passwords are kept hashed, so no one's current password can be shown. You can give");
  say('one person a new password instead; it signs them out of every device, in every company.');
  const who = await choose('Give a new password to? (number, Enter to stop) ', members.length);
  if (who === undefined) return;
  const person = members[who];
  const sure = await ask(`Set a new password for ${person.email}? (y/N) `);
  if (!/^y(es)?$/i.test(sure.trim())) {
    say('Nothing changed.');
    return;
  }
  const result = capture('docker', [
    ...COMPOSE,
    'run',
    '--rm',
    'api',
    'node',
    'dist/platform/admin-cli.js',
    'user-password',
    person.email,
  ]);
  const password = /Password:\s+(\S+)/.exec(result.out)?.[1];
  if (!result.ok || password === undefined) {
    fail(`the password was not set.\n${result.out}\n${result.err}`);
  }
  appendCredentials(
    [
      `${company.slug} (${new Date().toISOString().slice(0, 10)}): ${person.email}  ${person.role}`,
      `  Password: ${password}`,
      '',
    ].join('\n'),
  );
  say('');
  say(`${person.email}  password ${password}`);
  say(`Company door short name: ${company.slug}. Saved in ${CREDENTIALS_FILE}.`);
}

const COMMANDS = { up, empty, export: exportCompany, desktop, code, status, people, down, reset };

// Only when run, not when a test imports totpCode.
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const command = COMMANDS[process.argv[2] ?? ''];
  if (command === undefined) {
    say(
      'Usage: node scripts/lan/lan.mjs up|empty|export <short name>|desktop|code|status|people|down|reset [--ip <address>] [--hotspot|--no-hotspot] [--api <url>] [--no-demo]',
    );
    process.exit(1);
  }
  await command();
}
