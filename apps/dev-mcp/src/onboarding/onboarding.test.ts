import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  request,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Connection } from '../connection.js';
import { RouteIndex } from '../openapi.js';
import { createDevServer } from '../server.js';
import { Trace } from '../trace.js';
import {
  applyUpdate,
  checkProgressFolder,
  newProgress,
  progressFile,
  ProgressError,
  readProgress,
  repositoryAround,
  writeProgress,
} from './progress.js';
import { editPrompt } from './edit-prompt.js';
import { onboardingPrompt } from './prompt.js';
import { OnboardingSession } from './session.js';
import { previewMenu, startOnboardingWindow, windowState } from './window.js';

/**
 * The onboarding tool (P47): progress files keep no secret and are private
 * to the user; the window refuses a request without its token, from another
 * host name or from another site, and passes an answer to the AI tool; the
 * tools start an app build only for a company in setup, and never publish.
 */

const TENANT = '11111111-1111-4111-8111-111111111111';
// JWT-shaped stand-ins, built at run time so the secret scan does not take a
// literal for a credential; they sign nothing and reach no real server.
const fakeJwt = (subject: string) =>
  [{ alg: 'EdDSA' }, { sub: subject }, `${subject}-signature`]
    .map((part) =>
      Buffer.from(typeof part === 'string' ? part : JSON.stringify(part)).toString('base64url'),
    )
    .join('.');
const STAFF_TOKEN = fakeJwt('staff-one');
const GRANT_TOKEN = fakeJwt('grant-one');

let home: string;
const saved = () => join(home, 'saved');

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'dev-mcp-onboarding-'));
});
afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('progress files', () => {
  it('are named by the short name only', () => {
    expect(() => progressFile('../etc/passwd', saved())).toThrow(ProgressError);
    expect(progressFile('nile-co', saved())).toBe(join(saved(), 'nile-co.json'));
  });

  it('go only where the person said: a full folder path, no default', () => {
    expect(() => checkProgressFolder('')).toThrow(ProgressError);
    expect(() => checkProgressFolder('onboarding')).toThrow(ProgressError);
    expect(checkProgressFolder(saved())).toBe(saved());
    expect(repositoryAround(home)).toBeUndefined();
  });

  it('refuse a note that gives a password away and hide tokens', () => {
    const start = newProgress('nile-co');
    expect(() => applyUpdate(start, { note: 'The owner’s password is Nile2026!' })).toThrow(
      ProgressError,
    );
    expect(() => applyUpdate(start, { decisions: { owner: 'secret: abc' } })).toThrow(
      ProgressError,
    );
    const next = applyUpdate(start, {
      note: `Website key i8wk_${'a'.repeat(43)} and token ${STAFF_TOKEN} were seen`,
    });
    const text = JSON.stringify(next);
    expect(text).not.toContain('i8wk_');
    expect(text).not.toContain(STAFF_TOKEN);
    expect(text).toContain('[hidden]');
  });

  it('move through the stages and are written private to the user', () => {
    let progress = newProgress('nile-co');
    progress = applyUpdate(progress, { status: 'done', note: 'Made the company' });
    progress = applyUpdate(progress, { stage: 'modules', decisions: { 'modules.crm': 'yes' } });
    const file = writeProgress(progress, saved());
    const back = readProgress('nile-co', saved());
    expect(back?.stage).toBe('modules');
    expect(back?.stages.company.status).toBe('done');
    expect(back?.stages.modules.status).toBe('doing');
    expect(back?.decisions['modules.crm']).toBe('yes');
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(saved()).mode & 0o777).toBe(0o700);
    }
  });
});

interface Answer {
  status: number;
  body: string;
  headers: IncomingMessage['headers'];
}

function fetchRaw(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const sent = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: { host: `127.0.0.1:${String(port)}`, ...options.headers },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            headers: response.headers,
          });
        });
      },
    );
    sent.on('error', reject);
    sent.end(options.body);
  });
}

describe('the onboarding window', () => {
  it('answers only its own page, on its own host name, with its token', async () => {
    const session = new OnboardingSession(newProgress('nile-co'));
    const window = await startOnboardingWindow(session);
    try {
      const token = new URL(window.url).searchParams.get('k') ?? '';
      expect(window.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?k=[0-9a-f]+$/u);
      expect((await fetchRaw(window.port, '/state')).status).toBe(404);
      expect((await fetchRaw(window.port, '/state?k=wrong')).status).toBe(404);
      const rebinding = await fetchRaw(window.port, `/state?k=${token}`, {
        headers: { host: `evil.example:${String(window.port)}` },
      });
      expect(rebinding.status).toBe(403);
      const otherSite = await fetchRaw(window.port, `/answer?k=${token}`, {
        method: 'POST',
        headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
        body: '{}',
      });
      expect(otherSite.status).toBe(403);
      const page = await fetchRaw(window.port, `/?k=${token}`);
      expect(page.status).toBe(200);
      expect(page.headers['content-security-policy']).toContain("default-src 'none'");
      expect(page.headers['access-control-allow-origin']).toBeUndefined();
      const state = JSON.parse((await fetchRaw(window.port, `/state?k=${token}`)).body) as {
        strings: { title: string };
        stages: Record<string, string>;
      };
      expect(state.strings.title).toBe('Onboarding');
      expect(Object.keys(state.stages)).toHaveLength(11);
    } finally {
      await window.close();
    }
  });

  it('passes an answer to the question being asked, and no other', async () => {
    const session = new OnboardingSession(newProgress('nile-co'));
    const window = await startOnboardingWindow(session);
    try {
      const token = new URL(window.url).searchParams.get('k') ?? '';
      const asked = session.ask({
        text: 'Does the company use the CRM?',
        choices: [
          { value: 'yes', label: 'Yes' },
          { value: 'no', label: 'No' },
        ],
        multiple: false,
        allowText: false,
      });
      const post = (body: unknown) =>
        fetchRaw(window.port, `/answer?k=${token}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: `http://127.0.0.1:${String(window.port)}`,
          },
          body: JSON.stringify(body),
        });
      expect((await post({ questionId: 'old', choices: ['yes'] })).status).toBe(409);
      expect((await post({ questionId: asked.id, choices: ['maybe'] })).status).toBe(409);
      const waiting = session.waitForAnswer(5000);
      expect((await post({ questionId: asked.id, choices: ['yes'] })).status).toBe(200);
      const answer = await waiting;
      expect(answer?.choices).toEqual(['yes']);
      expect(session.question).toBeUndefined();
      expect(await session.waitForAnswer(10)).toBeUndefined();
    } finally {
      await window.close();
    }
  });

  it('logs an edit after onboarding without touching the stages', () => {
    const done = applyUpdate(newProgress('nile-co'), { stage: 'look', status: 'done' });
    const edited = applyUpdate(done, { edit: { area: 'forms', note: 'Renamed the visit form' } });
    expect(edited.stages).toEqual(done.stages);
    expect(edited.stage).toBe('look');
    expect(edited.edits).toEqual([
      expect.objectContaining({ area: 'forms', note: 'Renamed the visit form' }),
    ]);
    expect(() =>
      applyUpdate(done, { edit: { area: 'forms', note: 'password: hunter22' } }),
    ).toThrow(ProgressError);
  });

  it('shows areas in edit mode, people closed on a live company, and what changed', () => {
    const progress = newProgress('nile-co');
    const session = new OnboardingSession(progress);
    expect(windowState(session).areas).toBeNull();
    session.startEditing();
    session.preview.phase = 'live';
    const areas = () =>
      Object.fromEntries(
        (windowState(session).areas as { key: string; status: string }[]).map((area) => [
          area.key,
          area.status,
        ]),
      );
    expect(areas().people).toBe('closed');
    expect(areas().forms).toBe('open');
    expect(areas()).not.toHaveProperty('company');
    session.followProgress(applyUpdate(progress, { edit: { area: 'look', note: 'New colours' } }));
    expect(areas().look).toBe('now');
    session.area = 'forms';
    expect(areas().look).toBe('changed');
    session.preview.phase = 'setup';
    expect(areas().people).toBe('open');
  });

  it('asks before every change in the edit prompt, and never reaches a live company’s people', () => {
    const words = editPrompt('nile-co');
    expect(words).toContain('"nile-co"');
    expect(words).toContain('Ask before every write');
    expect(words).toContain('LIVE:');
    expect(words).toContain('mode "edit"');
    expect(words).toContain('edit: { area, note }');
    expect(words).toContain('never add, change or read the people of a published company');
    // The same words as onboarding for each area.
    expect(words).toContain('Always ask how often it is filled');
    expect(editPrompt(undefined)).toContain('list_test_companies');
  });

  it('chooses nothing for the company in either prompt', () => {
    for (const words of [onboardingPrompt('nile-co'), editPrompt('nile-co')]) {
      expect(words).toContain('NO DEFAULTS');
      expect(words).toContain('A value the company already holds is not an answer');
      expect(words).toContain('never call a tab, module or stage fixed');
      expect(words).toContain('set_onboarding_folder');
      expect(words).toContain('there is no default');
    }
    const onboarding = onboardingPrompt(undefined);
    expect(onboarding).toContain('there is no default plan');
    expect(onboarding).toContain('field work included');
    expect(onboarding).toContain('A new company has no job types');
  });

  it('draws the owner’s menu from the tabs chosen, in the window’s language', () => {
    const session = new OnboardingSession(newProgress('nile-co'));
    session.preview.shownTabs = ['customers'];
    const keys = previewMenu(session).flatMap((group) => group.sections.map((item) => item.key));
    expect(keys).toContain('dashboard');
    expect(keys).toContain('customers');
    expect(keys).not.toContain('payroll');
    session.language = 'ar';
    expect(previewMenu(session)[0]?.label).not.toBe(
      previewMenu(new OnboardingSession(newProgress('x1')))[0]?.label,
    );
  });
});

// ---------------------------------------------------------------------------
// The tools, through MCP, against a stand-in API
// ---------------------------------------------------------------------------

let api: Server;
let folder: string;
let phase: 'setup' | 'published' = 'setup';
let appsEnabled = false;
const seen: string[] = [];
const client = new Client({ name: 'test', version: '1.0.0' });

function reply(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

async function handle(incoming: IncomingMessage, response: ServerResponse) {
  for await (const chunk of incoming as AsyncIterable<Buffer>) {
    void chunk;
  }
  const url = new URL(incoming.url ?? '/', 'http://127.0.0.1');
  const route = `${incoming.method ?? ''} ${url.pathname}`;
  seen.push(route);
  switch (route) {
    case 'GET /v1/platform/companies':
      return reply(response, 200, {
        items: [{ id: TENANT, name: 'Nile Co', slug: 'nile-co', isTest: false, phase }],
      });
    case `GET /v1/platform/companies/${TENANT}`:
      return reply(response, 200, {
        id: TENANT,
        name: 'Nile Co',
        slug: 'nile-co',
        isTest: false,
        phase,
        setupOpenUntil: null,
        settings: { websiteUrl: null, tabs: ['customers'], appsEnabled },
        // A live company's people reach this server as counts only (the API's rule).
        invitations: phase === 'published' ? [] : [{ email: 'owner@nile.example', role: 'owner' }],
        roleCounts: { owner: 1, engineer: 4 },
        featureFlags: { crm: true },
      });
    case `PATCH /v1/platform/companies/${TENANT}/settings`:
      appsEnabled = true;
      return reply(response, 200, { ok: true });
    case `POST /v1/platform/companies/${TENANT}/app-builds`:
      return reply(response, 200, {
        status: 'started',
        runsUrl: null,
        runUrl: null,
        message: null,
      });
    case `GET /v1/platform/companies/${TENANT}/apps`:
      return reply(response, 200, {
        status: 'found',
        release: {
          tag: 'nile-co-v1.0.0',
          version: '1.0.0',
          installers: [
            {
              name: 'Nile.exe',
              url: 'https://example.com/Nile.exe',
              platform: 'windows',
              kind: 'exe',
              arch: 'x64',
              size: 1,
            },
          ],
        },
      });
    case `POST /v1/platform/companies/${TENANT}/impersonate`:
      return reply(response, 201, {
        grantId: '44444444-4444-4444-8444-444444444444',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        tokens: { accessToken: GRANT_TOKEN, refreshToken: 'i8r1.grant-refresh-token-abcdef' },
      });
    case 'GET /v1/members':
      return reply(response, 200, { items: [] });
    case 'GET /v1/settings':
      return reply(response, 200, {
        brandColour: '#0f766e',
        shellColour: '#0b1f3a',
        showCompanyName: true,
        aiDesktopEnabled: false,
        timezone: 'Africa/Cairo',
        currency: 'EGP',
        kmRate: '2.50',
        websiteUrl: null,
      });
    case 'GET /v1/forms':
      return reply(response, 200, {
        items: [
          { title: 'Daily expenses', latestPublishedAt: null, hasDraft: true, period: null },
          {
            title: 'Monthly vehicle log',
            latestPublishedAt: '2026-12-01T00:00:00.000Z',
            hasDraft: false,
            period: 'month',
          },
        ],
      });
    case 'GET /v1/roles':
      return reply(response, 200, { items: [] });
    default:
      return reply(response, 404, { error: { code: 'not_found' } });
  }
}

beforeAll(async () => {
  process.env.INTEGR8_DEV_MCP_HOME = join(home, 'tools');
  api = createServer((incoming, response) => {
    void handle(incoming, response);
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  folder = mkdtempSync(join(tmpdir(), 'dev-mcp-onboarding-trace-'));
  const trace = new Trace({ folder });
  const connection = new Connection({
    api: `http://127.0.0.1:${String((api.address() as AddressInfo).port)}`,
    tokens: {
      accessToken: STAFF_TOKEN,
      refreshToken: 'i8p1.first-refresh-token-value-abcdef',
      sessionExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
    trace,
    clientVersion: '2.3.0',
    persist: () => Promise.resolve(),
  });
  const server = createDevServer({
    routes: RouteIndex.load(),
    trace,
    context: () => Promise.resolve({ mode: 'remote', connection }),
    forms: {
      host: {
        platform: process.platform,
        arch: process.arch,
        home: join(folder, 'home'),
        env: { INTEGR8_FORMS_OUTPUT: join(folder, 'forms') },
      },
      scratch: join(folder, 'scratch'),
      browser: () => undefined,
      openUrl: () => Promise.resolve(false),
    },
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
});

afterAll(async () => {
  await client.close();
  await new Promise((resolve) => api.close(resolve));
  rmSync(folder, { recursive: true, force: true });
  delete process.env.INTEGR8_DEV_MCP_HOME;
});

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: { text?: string }[];
  };
  return {
    text: result.content.map((part) => part.text ?? '').join('\n'),
    error: result.isError === true,
  };
}

describe('the onboarding tools', () => {
  it('offer the onboard_company prompt, which never publishes', async () => {
    const { prompts } = await client.listPrompts();
    expect(prompts.map((prompt) => prompt.name)).toContain('onboard_company');
    const prompt = await client.getPrompt({
      name: 'onboard_company',
      arguments: { slug: 'nile-co' },
    });
    const message = prompt.messages[0]?.content;
    const words = message?.type === 'text' ? message.text : '';
    expect(words).toContain('"nile-co"');
    expect(words).toContain('You never publish');
    expect(words).toContain('Ask before every write');
    // Storage (P48): asked at hand-over, set by staff only, never a key in the AI's hands.
    expect(words).toContain('company page → File storage');
    expect(words).toContain('must never ask for the account');
    // Monthly forms (P49): asked for every form, and offered for expenses.
    expect(words).toContain('once per person per month');
    expect(words).toContain('settings.period "month"');
    expect(words).toContain('monthly_expenses');
    // Colours are tried on the window's preview before they are sent.
    expect(words).toContain('question.colour "brand" or "shell"');
    // The website stage: the site's own look, a test company first, and the key never shown.
    expect(words).toContain('10. website');
    expect(words).toContain('never Integr8 Plus');
    expect(words).toContain('with a TEST company');
    expect(words).toContain('copyFrom set to the website');
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).filter((name) => name.includes('publish'))).toEqual([]);
  });

  it('keep progress only in the folder the person chose, with no secret in it', async () => {
    // No default folder: every progress tool refuses until one is chosen.
    const noFolder = await call('get_onboarding', { slug: 'nile-co' });
    expect(noFolder.error).toBe(true);
    expect(noFolder.text).toContain('set_onboarding_folder');
    expect((await call('update_onboarding', { slug: 'nile-co', note: 'x' })).error).toBe(true);
    expect((await call('open_onboarding_window', { slug: 'nile-co' })).error).toBe(true);
    expect((await call('set_onboarding_folder', { folder: 'relative' })).error).toBe(true);
    const chosen = await call('set_onboarding_folder', { folder: join(home, 'chosen') });
    expect(chosen.error).toBe(false);
    expect(chosen.text).toContain('No company has progress saved there yet');
    expect((await call('get_onboarding', { slug: 'nile-co' })).text).toContain('No onboarding');
    const refused = await call('update_onboarding', {
      slug: 'nile-co',
      note: 'password: hunter22',
    });
    expect(refused.error).toBe(true);
    const kept = await call('update_onboarding', {
      slug: 'nile-co',
      status: 'done',
      note: `Made it; grant ${GRANT_TOKEN}`,
      name: 'Nile Co',
    });
    expect(kept.error).toBe(false);
    const file = readFileSync(join(home, 'chosen', 'nile-co.json'), 'utf8');
    expect(file).not.toContain(GRANT_TOKEN);
    expect(file).not.toContain('hunter22');
    expect((await call('get_onboarding', { slug: 'nile-co' })).text).toContain('company: done');
  });

  it('fill the window from the company, and refuse a logo that is not a picture', async () => {
    expect((await call('use_company', { company: 'nile-co' })).error).toBe(false);
    const opened = await call('open_onboarding_window', { slug: 'nile-co', language: 'en' });
    expect(opened.text).toMatch(/http:\/\/127\.0\.0\.1:\d+\/\?k=/u);
    const notPicture = join(home, 'logo.txt');
    writeFileSync(notPicture, 'hello');
    expect((await call('update_onboarding_window', { logoPath: notPicture })).error).toBe(true);
    const filled = await call('update_onboarding_window', {
      fromCompany: true,
      question: {
        text: 'Which tabs?',
        choices: [
          {
            value: 'crm',
            label: 'CRM',
            description: 'Leads and opportunities, with their own menu tab.',
          },
        ],
      },
    });
    expect(filled.error).toBe(false);
    const page = new URL(/http:\/\/\S+/u.exec(opened.text)?.[0] ?? '');
    const state = JSON.parse(
      (await fetchRaw(Number(page.port), `/state?k=${page.searchParams.get('k') ?? ''}`)).body,
    ) as {
      question?: { choices: { description?: string }[] };
      preview: { forms: { title: string; monthly?: boolean }[] };
    };
    expect(state.preview.forms).toEqual([
      expect.objectContaining({ title: 'Daily expenses', monthly: false }),
      expect.objectContaining({ title: 'Monthly vehicle log', monthly: true }),
    ]);
    expect(state.question?.choices[0]?.description).toBe(
      'Leads and opportunities, with their own menu tab.',
    );
    // A colour question: each choice carries the frame's colours, worked out by
    // the app's own rules, and the page can try a colour of the person's own.
    const coloured = await call('update_onboarding_window', {
      question: {
        text: 'Which brand colour?',
        colour: 'brand',
        choices: [
          { value: 'teal', label: 'Teal', description: 'From the logo.', colour: '#0F766E' },
          { value: 'gold', label: 'Gold', description: 'From the website.', colour: '#facc15' },
        ],
      },
    });
    expect(coloured.error).toBe(false);
    const colourState = JSON.parse(
      (await fetchRaw(Number(page.port), `/state?k=${page.searchParams.get('k') ?? ''}`)).body,
    ) as {
      question: {
        colour: string;
        allowText: boolean;
        choices: { colour: string; palette: Record<string, string> }[];
      };
    };
    expect(colourState.question.colour).toBe('brand');
    expect(colourState.question.allowText).toBe(true);
    expect(colourState.question.choices[0]?.colour).toBe('#0f766e');
    expect(colourState.question.choices[0]?.palette.accent).toBe('#0f766e');
    expect(colourState.question.choices[0]?.palette.accentText).toBe('#ffffff');
    // A light colour gets dark writing on it.
    expect(colourState.question.choices[1]?.palette.accentText).not.toBe('#ffffff');
    const own = JSON.parse(
      (
        await fetchRaw(
          Number(page.port),
          `/colours?for=shell&colour=%23123456&k=${page.searchParams.get('k') ?? ''}`,
        )
      ).body,
    ) as Record<string, string>;
    expect(own.shell).toBe('#123456');
    expect(
      (
        await fetchRaw(
          Number(page.port),
          `/colours?for=shell&colour=red&k=${page.searchParams.get('k') ?? ''}`,
        )
      ).status,
    ).toBe(400);
    const refusedMany = await call('update_onboarding_window', {
      question: { text: 'Colours?', colour: 'shell', multiple: true, choices: [] },
    });
    expect(refusedMany.error).toBe(true);
    // The website card: names and plain values, a secret only as the file to copy it from.
    const keyValue = await call('update_onboarding_window', {
      website: {
        variables: [{ name: 'INTEGR8_WEBSITE_KEY', value: 'anything' }],
      },
    });
    expect(keyValue.error).toBe(true);
    expect(keyValue.text).toContain('copyFrom');
    const leaked = await call('update_onboarding_window', {
      website: {
        variables: [{ name: 'SITE_NOTE', value: `i8wk_${'a'.repeat(43)}` }],
      },
    });
    expect(leaked.error).toBe(true);
    const card = await call('update_onboarding_window', {
      website: {
        repoPath: 'C:\\sites\\nile-co',
        host: 'Vercel',
        variables: [
          { name: 'INTEGR8_API_URL', value: 'https://api.integr8-media.com' },
          { name: 'INTEGR8_WEBSITE_KEY', copyFrom: 'C:\\sites\\nile-co\\.env.local' },
        ],
        steps: ['Project → Settings → Environment Variables', 'Redeploy'],
      },
    });
    expect(card.error).toBe(false);
    const cardState = JSON.parse(
      (await fetchRaw(Number(page.port), `/state?k=${page.searchParams.get('k') ?? ''}`)).body,
    ) as { preview: { website: { variables: { name: string; value?: string }[] } } };
    expect(cardState.preview.website.variables.map((variable) => variable.name)).toEqual([
      'INTEGR8_API_URL',
      'INTEGR8_WEBSITE_KEY',
    ]);
    expect(cardState.preview.website.variables[1]?.value).toBeUndefined();
    const waited = await call('wait_for_onboarding_answer', { seconds: 1 });
    expect(waited.text).toContain('No answer yet');
    expect((await call('close_onboarding_window')).text).toContain('closed');
  });

  it('start the build of a company in setup, and refuse one that is published', async () => {
    const first = await call('start_app_build', { confirmed: true });
    expect(first.error).toBe(false);
    expect(seen).toContain(`PATCH /v1/platform/companies/${TENANT}/settings`);
    const again = await call('start_app_build', { confirmed: true });
    expect(again.text).toContain('has started');
    expect(seen).toContain(`POST /v1/platform/companies/${TENANT}/app-builds`);
    expect((await call('get_app_release')).text).toContain('Nile.exe');

    phase = 'published';
    const before = seen.length;
    const refused = await call('start_app_build', { confirmed: true });
    expect(refused.error).toBe(true);
    expect(
      seen.slice(before).filter((route) => route.startsWith('POST') || route.startsWith('PATCH')),
    ).toEqual([]);
    expect((await call('start_app_build', { confirmed: false })).error).toBe(true);
  });

  it('offer edit_company, and open a live company in edit mode with its people as counts', async () => {
    const { prompts } = await client.listPrompts();
    expect(prompts.map((prompt) => prompt.name)).toContain('edit_company');
    // phase is 'published' from the test before: a live company.
    const opened = await call('open_onboarding_window', {
      slug: 'nile-co',
      language: 'en',
      mode: 'edit',
    });
    expect(opened.error).toBe(false);
    expect(
      (await call('update_onboarding_window', { fromCompany: true, area: 'forms' })).error,
    ).toBe(false);
    const page = new URL(/http:\/\/\S+/u.exec(opened.text)?.[0] ?? '');
    const state = JSON.parse(
      (await fetchRaw(Number(page.port), `/state?k=${page.searchParams.get('k') ?? ''}`)).body,
    ) as {
      mode: string;
      preview: { phase: string; people: unknown[]; roleCounts: Record<string, number> };
      areas: { key: string; status: string }[];
    };
    expect(state.mode).toBe('edit');
    expect(state.preview.phase).toBe('live');
    expect(state.preview.people).toEqual([]);
    expect(state.preview.roleCounts).toEqual({ owner: 1, engineer: 4 });
    expect(state.areas.find((area) => area.key === 'people')?.status).toBe('closed');
    expect(state.areas.find((area) => area.key === 'forms')?.status).toBe('now');
    const logged = await call('update_onboarding', {
      slug: 'nile-co',
      edit: { area: 'forms', note: 'Added a question to the visit form (draft)' },
    });
    expect(logged.error).toBe(false);
    expect(logged.text).toContain('Changed later');
    expect((await call('close_onboarding_window')).text).toContain('closed');
  });
});
