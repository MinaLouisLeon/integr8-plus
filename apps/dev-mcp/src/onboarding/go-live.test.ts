import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Connection } from '../connection.js';
import { RouteIndex } from '../openapi.js';
import { createDevServer } from '../server.js';
import { Trace } from '../trace.js';
import { newProgress } from './progress.js';
import { goLivePlan } from './go-live.js';
import { OnboardingSession } from './session.js';

/**
 * Go live (0031): nothing is deleted before every check has passed and the
 * person has typed the short name in the window, and a run that stops part
 * way is finished by the next one.
 */

const TENANT = '11111111-1111-4111-8111-111111111111';
const OWNER = { name: 'Mona', email: 'mona@nile.example', role: 'owner' };

const demoFacts = () => ({
  phase: 'demo' as 'setup' | 'demo' | 'published',
  endedAt: null as string | null,
  held: [] as { email: string; role: string }[],
  deletes: { records: { customers: 3 }, files: 2 } as {
    records: Record<string, number>;
    files: number;
  } | null,
  companyApp: 'ready' as 'ready' | 'not_built',
  seats: null as number | null,
});

describe('the plan', () => {
  it('refuses no owner, too few seats, a repeated person, another role and no app', () => {
    expect(goLivePlan(demoFacts(), [OWNER]).problems).toEqual([]);
    const { problems } = goLivePlan(
      {
        ...demoFacts(),
        held: [{ email: 'Ali@nile.example', role: 'engineer' }],
        companyApp: 'not_built',
        seats: 1,
      },
      [
        { email: 'ali@nile.example', role: 'admin' },
        { email: 'sara@nile.example', role: 'admin' },
        { email: 'SARA@nile.example', role: 'admin' },
      ],
    );
    expect(problems).toHaveLength(5);
  });

  it('counts people added during setup, and adds them once', () => {
    const plan = goLivePlan({ ...demoFacts(), held: [{ email: OWNER.email, role: 'owner' }] }, [
      OWNER,
      { email: 'ali@nile.example', role: 'engineer' },
    ]);
    expect(plan.problems).toEqual([]);
    expect(plan.toAdd.map((person) => person.email)).toEqual(['ali@nile.example']);
    expect(plan.invited).toHaveLength(2);
  });
});

describe('the confirmation', () => {
  const request = { ending: true, records: {}, files: 0, people: [OWNER] };
  const ask = () => new OnboardingSession(newProgress('nile-co'));

  it('needs the exact short name, and is used once', async () => {
    const session = ask();
    const waiting = session.confirmGoLive(request, 5000);
    const id = session.goLive?.id;
    expect(session.decideGoLive({ id, slug: 'nile', cancel: false })).toContain('exactly');
    expect(session.decideGoLive({ id: 'other', slug: 'nile-co', cancel: false })).toBeDefined();
    expect(session.decideGoLive({ id, slug: 'nile-co', cancel: false })).toBeUndefined();
    expect(await waiting).toBe('confirmed');
    expect(await session.confirmGoLive(request, 10)).toBeUndefined();
  });

  it('given while nobody waited counts for the same people only', async () => {
    const session = ask();
    expect(await session.confirmGoLive(request, 5)).toBeUndefined();
    session.decideGoLive({ id: session.goLive?.id, slug: 'nile-co', cancel: false });
    const others = { ...request, people: [{ email: 'other@nile.example', role: 'owner' }] };
    expect(await session.confirmGoLive(others, 5)).toBeUndefined();
    expect(await session.confirmGoLive(request, 5)).toBeUndefined();
    session.decideGoLive({ id: session.goLive?.id, slug: 'nile-co', cancel: false });
    expect(await session.confirmGoLive(request, 5)).toBe('confirmed');
  });
});

let api: Server;
let folder: string;
let facts = demoFacts();
let refuse: string | undefined;
const writes: { route: string; body: unknown }[] = [];
const client = new Client({ name: 'test', version: '1.0.0' });

async function handle(incoming: IncomingMessage, response: ServerResponse) {
  const chunks: Buffer[] = [];
  for await (const chunk of incoming as AsyncIterable<Buffer>) {
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  const body: unknown = text === '' ? null : JSON.parse(text);
  const route = `${incoming.method ?? ''} ${(incoming.url ?? '/').split('?')[0] ?? ''}`;
  const reply = (status: number, value: unknown) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(value));
  };
  const base = `/v1/platform/companies/${TENANT}`;
  if (route === `POST ${base}/impersonate`) {
    return reply(201, {
      grantId: '44444444-4444-4444-8444-444444444444',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      tokens: { accessToken: 'grant', refreshToken: 'grant-refresh' },
    });
  }
  if (route.startsWith('POST') && !route.includes('/impersonate')) {
    writes.push({ route, body });
    if (refuse !== undefined && route.endsWith(refuse)) {
      return reply(503, { error: { code: 'unavailable' } });
    }
  }
  switch (route) {
    case 'GET /v1/platform/companies':
      return reply(200, {
        items: [{ id: TENANT, name: 'Nile Co', slug: 'nile-co', isTest: false, ...facts }],
      });
    case 'GET /v1/members':
      return reply(200, { items: [] });
    case `GET ${base}/demo`:
      return reply(200, facts);
    case `POST ${base}/demo/end`:
      facts = { ...facts, phase: 'setup', endedAt: '2026-12-30T10:00:00.000Z', deletes: null };
      return reply(200, { endedAt: facts.endedAt, filesDeleted: 2, accountsDeleted: 1 });
    case 'POST /v1/members/invitations':
      facts.held.push(body as { email: string; role: string });
      return reply(201, { held: true, emailed: null });
    case `POST ${base}/publish`:
      facts = { ...facts, phase: 'published' };
      return reply(200, {
        invitations: facts.held.map((item) => ({ ...item, emailed: true, emailProblem: null })),
      });
    default:
      return reply(404, { error: { code: 'not_found' } });
  }
}

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), 'dev-mcp-go-live-'));
  process.env.INTEGR8_DEV_MCP_HOME = join(folder, 'tools');
  api = createServer((incoming, response) => {
    void handle(incoming, response);
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const trace = new Trace({ folder });
  const connection = new Connection({
    api: `http://127.0.0.1:${String((api.address() as AddressInfo).port)}`,
    tokens: {
      accessToken: 'staff',
      refreshToken: 'staff-refresh',
      sessionExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
    trace,
    clientVersion: '2.4.1',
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
  await call('use_company', { company: 'nile-co' });
});

afterAll(async () => {
  await client.close();
  await new Promise((resolve) => api.close(resolve));
  rmSync(folder, { recursive: true, force: true });
  delete process.env.INTEGR8_DEV_MCP_HOME;
});

beforeEach(() => {
  facts = demoFacts();
  refuse = undefined;
  writes.length = 0;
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

async function openWindow(): Promise<(path: string, body?: object) => Promise<Response>> {
  await call('set_onboarding_folder', { folder: join(folder, 'progress') });
  const opened = await call('open_onboarding_window', { slug: 'nile-co', mode: 'edit' });
  const page = new URL(/http:\/\/\S+/u.exec(opened.text)?.[0] ?? '');
  return (path, body) =>
    fetch(`${page.origin}${path}${page.search}`, {
      ...(body === undefined
        ? {}
        : {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
    });
}

/** The person, at the window: types `slug` once the confirmation is there. */
async function decide(page: (path: string, body?: object) => Promise<Response>, slug: string) {
  for (let tries = 0; tries < 100; tries += 1) {
    const { goLive } = (await (await page('/state')).json()) as {
      goLive: { id: string; records: object; people: object[] } | null;
    };
    if (goLive !== null) {
      return { goLive, status: (await page('/go-live', { id: goLive.id, slug })).status };
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('The confirmation never appeared.');
}

describe('go_live', () => {
  it('changes nothing when a check fails or the window is closed', async () => {
    const noOwner = await call('go_live', {
      people: [{ email: 'ali@nile.example', role: 'engineer' }],
    });
    expect(noOwner).toMatchObject({ error: true });
    expect(noOwner.text).toContain('owner');
    expect((await call('go_live', { people: [OWNER] })).text).toContain('open_onboarding_window');
    facts = { ...demoFacts(), phase: 'setup' };
    expect((await call('go_live', { people: [OWNER] })).text).toContain('has not been a demo');
    expect(writes).toEqual([]);
  });

  it('waits for the short name typed in the window, then ends, adds and publishes', async () => {
    const page = await openWindow();
    const running = call('go_live', { people: [OWNER] });
    const wrong = await decide(page, 'nile');
    expect(wrong.status).toBe(409);
    expect(writes).toEqual([]);
    expect(wrong.goLive).toMatchObject({ records: { customers: 3 }, people: [OWNER] });
    expect((await decide(page, 'nile-co')).status).toBe(200);
    const result = await running;
    expect(result.error, result.text).toBe(false);
    expect(result.text).toContain('is LIVE');
    expect(writes.map((item) => item.route.split('/').slice(-2).join('/'))).toEqual([
      'demo/end',
      'members/invitations',
      `${TENANT}/publish`,
    ]);
  });

  it('finishes a run that stopped part way, without adding anybody twice', async () => {
    const page = await openWindow();
    refuse = '/publish';
    const first = call('go_live', { people: [OWNER] });
    await decide(page, 'nile-co');
    const stopped = await first;
    expect(stopped.error).toBe(true);
    expect(stopped.text).toContain('nobody was emailed');
    refuse = undefined;
    writes.length = 0;
    const second = call('go_live', { people: [OWNER] });
    await decide(page, 'nile-co');
    expect((await second).text).toContain('is LIVE');
    expect(writes.map((item) => item.route.split('/').at(-1))).toEqual(['publish']);
  });

  it('does nothing when the person cancels', async () => {
    const page = await openWindow();
    const running = call('go_live', { people: [OWNER] });
    const { goLive } = await decide(page, 'wrong');
    await page('/go-live', { id: goLive.id, cancel: true });
    expect((await running).text).toContain('cancelled');
    expect(writes).toEqual([]);
  });
});
