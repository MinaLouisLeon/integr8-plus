import { randomUUID } from 'node:crypto';
import { toUserId } from '@integr8/core';
import { getPlatformDataSource, withTenant } from '@integr8/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RecordingEmailSender } from '../../../email/sender.js';
import { runMetering } from '../../../media/metering.js';
import { deliverSignInCode } from '../../../email/deliver.js';
import { forgetTenantStatus } from '../../../http/suspension.js';
import { type ApiHarness, type PlatformAdmin, startApi } from '../../../testing/api-harness.js';

/**
 * A company's demo (0031), through the API: made-up sign-ins and no mail, a
 * company cleared and back in setup when it ends, and published afterwards
 * from the staff app or by the developer MCP server's limited session.
 */

let api: ApiHarness;
let full: PlatformAdmin;
let limited: PlatformAdmin;

const json = <T>(response: { body: string }) => JSON.parse(response.body) as T;
const errorCode = (response: { body: string }) =>
  json<{ error?: { code?: string } }>(response).error?.code;
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const sentMail = () => (api.services.email as RecordingEmailSender).sent;

interface Account {
  userId: string;
  email: string;
  role: string;
  password: string;
}

beforeAll(async () => {
  api = await startApi({ env: { WEB_APP_URL: 'https://app.test.example' } });
  full = await api.platformAdmin('full');
  limited = await api.platformAdmin('developer', { scope: 'test_companies' });
});

afterAll(async () => {
  await api.close();
});

const staff = (
  admin: PlatformAdmin,
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  payload?: object,
) =>
  api.call(admin.accessToken, {
    method,
    url: `/v1/platform/companies${path}`,
    ...(payload === undefined ? {} : { payload }),
  });

async function onboard(payload: object = {}): Promise<{ id: string; slug: string }> {
  const slug = `demo-${randomUUID().slice(0, 8)}`;
  const made = await staff(full, 'POST', '', { slug, name: `${slug} Ltd`, ...payload });
  expect(made.statusCode, made.body).toBe(201);
  return { id: json<{ company: { id: string } }>(made).company.id, slug };
}

async function start(id: string, roles: string[] = ['engineer']): Promise<Account[]> {
  const started = await staff(full, 'POST', `/${id}/demo/start`, { endsAt: inDays(7), roles });
  expect(started.statusCode, started.body).toBe(200);
  return json<{ accounts: Account[] }>(started).accounts;
}

async function signIn(slug: string, account: Account) {
  return api.app.inject({
    method: 'POST',
    url: '/v1/auth/sign-in',
    remoteAddress: api.remoteAddress,
    headers: { 'x-client-version': '9.9.9', 'x-client-app': 'desktop' },
    payload: {
      email: account.email,
      password: account.password,
      clientApp: 'desktop',
      tenantSlug: slug,
    },
  });
}

async function tokenOf(slug: string, account: Account): Promise<string> {
  const response = await signIn(slug, account);
  expect(response.statusCode, response.body).toBe(200);
  const body = json<{ tokens?: { accessToken: string }; accessToken?: string }>(response);
  return body.tokens?.accessToken ?? body.accessToken ?? '';
}

async function invite(admin: PlatformAdmin, id: string, email: string, role: string) {
  const seat = await staff(admin, 'POST', `/${id}/impersonate`, {
    reason: 'Developer MCP: adding the real people',
  });
  expect(seat.statusCode, seat.body).toBe(201);
  const token = json<{ tokens: { accessToken: string } }>(seat).tokens.accessToken;
  return api.call(token, {
    method: 'POST',
    url: '/v1/members/invitations',
    headers: { 'idempotency-key': randomUUID() },
    payload: { email, role },
  });
}

describe('a demo from start to publishing', () => {
  let company: { id: string; slug: string };
  let accounts: Account[];
  let owner: string;

  it('starts from a company with no owner named, and sends nothing', async () => {
    company = await onboard();
    const before = sentMail().length;
    accounts = await start(company.id, ['engineer', 'dispatcher']);
    expect(accounts.map((account) => account.role).sort()).toEqual([
      'dispatcher',
      'engineer',
      'owner',
    ]);
    expect(accounts.find((account) => account.role === 'owner')?.email).toBe(
      `owner@${company.slug}.example.com`,
    );
    expect(sentMail().length).toBe(before);
    owner = await tokenOf(
      company.slug,
      accounts.find((account) => account.role === 'owner')!,
    );
    const me = json<{ announcements: { message: { en: string }; dismissible: boolean }[] }>(
      await api.call(owner, { method: 'GET', url: '/v1/me' }),
    );
    expect(me.announcements[0]).toMatchObject({ dismissible: false });
    expect(me.announcements[0]?.message.en).toContain('This is a demo');
  });

  it('holds no seat, emails nobody, invites nobody and charges no storage', async () => {
    const seats = await withTenant(company.id, (tx) => tx.tenantUsers.countActive());
    expect(seats).toBe(0);

    const invited = await api.call(owner, {
      method: 'POST',
      url: '/v1/members/invitations',
      headers: { 'idempotency-key': randomUUID() },
      payload: { email: 'somebody@real.example', role: 'engineer' },
    });
    expect(invited.statusCode).toBe(409);
    expect(errorCode(invited)).toBe('company_in_demo');

    const before = sentMail().length;
    await deliverSignInCode({
      sender: api.services.email,
      logger: { info: () => undefined, error: () => undefined } as never,
      email: accounts[0]!.email,
      code: '123456',
      minutes: 10,
      locale: 'en',
      tenantIds: [company.id],
    });
    expect(sentMail().length).toBe(before);

    await runMetering({
      media: api.services.media,
      workerId: 'demo-test',
      force: true,
    } as Parameters<typeof runMetering>[0]);
    const today = new Date().toISOString().slice(0, 10);
    const usage = await getPlatformDataSource().metering.usageBetween(today, today, company.id);
    expect(usage).toEqual([]);
    expect(
      (await getPlatformDataSource().billing.list()).map((item) => item.tenantId),
    ).not.toContain(company.id);
  });

  it('gives a new password and signs the old one out', async () => {
    const engineer = accounts.find((account) => account.role === 'engineer')!;
    const token = await tokenOf(company.slug, engineer);
    const reset = await staff(
      full,
      'POST',
      `/${company.id}/demo/accounts/${engineer.userId}/password`,
    );
    expect(reset.statusCode, reset.body).toBe(200);
    expect((await signIn(company.slug, engineer)).statusCode).toBe(401);
    expect((await api.call(token, { method: 'GET', url: '/v1/me' })).statusCode).toBe(401);
    await tokenOf(company.slug, json<Account>(reset));
  });

  it('is read-only past its end, until it is extended', async () => {
    const customer = (name: string) =>
      api.call(owner, {
        method: 'POST',
        url: '/v1/customers',
        headers: { 'idempotency-key': randomUUID() },
        payload: { name },
      });
    expect((await customer('Made in the demo')).statusCode).toBe(201);

    await getPlatformDataSource().tenants.setDemoEndsAt(company.id, new Date(Date.now() - 1000));
    forgetTenantStatus(company.id);
    const refused = await customer('Too late');
    expect(refused.statusCode).toBe(402);
    expect(errorCode(refused)).toBe('demo_over');
    expect((await api.call(owner, { method: 'GET', url: '/v1/customers' })).statusCode).toBe(200);

    const extended = await staff(full, 'PATCH', `/${company.id}/demo`, { endsAt: inDays(3) });
    expect(extended.statusCode, extended.body).toBe(200);
    expect((await customer('After extending')).statusCode).toBe(201);
    const far = await staff(full, 'PATCH', `/${company.id}/demo`, { endsAt: inDays(400) });
    expect(errorCode(far)).toBe('demo_end_invalid');
  });

  it('cannot be published while it runs, nor started twice', async () => {
    const publish = await staff(full, 'POST', `/${company.id}/publish`, {});
    expect(errorCode(publish)).toBe('company_in_demo');
    const again = await staff(full, 'POST', `/${company.id}/demo/start`, { endsAt: inDays(7) });
    expect(errorCode(again)).toBe('company_not_in_setup');
  });

  it('shows what would go, and clears it only for the right short name', async () => {
    const demo = json<{ deletes: { records: Record<string, number> }; accounts: object[] }>(
      await staff(full, 'GET', `/${company.id}/demo`),
    );
    expect(demo.deletes.records).toEqual({ customers: 2 });
    expect(demo.accounts).toHaveLength(3);
    expect(JSON.stringify(demo)).not.toContain('password');

    const wrong = await staff(full, 'POST', `/${company.id}/demo/end`, { confirmSlug: 'other' });
    expect(errorCode(wrong)).toBe('confirm_slug_wrong');

    const ended = await staff(full, 'POST', `/${company.id}/demo/end`, {
      confirmSlug: company.slug,
    });
    expect(ended.statusCode, ended.body).toBe(200);
    expect(json<{ accountsDeleted: number }>(ended).accountsDeleted).toBe(3);

    expect((await api.call(owner, { method: 'GET', url: '/v1/me' })).statusCode).toBe(401);
    for (const account of accounts) {
      expect(await api.services.identity.findByEmail(account.email), account.email).toBeUndefined();
    }
    const left = await withTenant(company.id, async (tx) => ({
      customers: (await tx.customers.list({})).items.length,
      people: (await tx.tenantUsers.list({ includeDeleted: true })).length,
    }));
    expect(left).toEqual({ customers: 0, people: 0 });
  });

  it('is published with its real owner, who is the only one emailed', async () => {
    const early = await staff(full, 'POST', `/${company.id}/publish`, {});
    expect(errorCode(early)).toBe('no_owner_added');

    const added = await invite(full, company.id, `owner@${company.slug}.example`, 'owner');
    expect(added.statusCode, added.body).toBe(201);
    const before = sentMail().length;
    const published = await staff(full, 'POST', `/${company.id}/publish`, {});
    expect(published.statusCode, published.body).toBe(200);
    expect(
      sentMail()
        .slice(before)
        .map((mail) => mail.to),
    ).toEqual([`owner@${company.slug}.example`]);
  });
});

describe('the developer MCP server’s limited session', () => {
  it('cannot start a demo, hand out its passwords or read its records', async () => {
    const company = await onboard();
    const start1 = await staff(limited, 'POST', `/${company.id}/demo/start`, {
      endsAt: inDays(7),
    });
    expect(start1.statusCode).toBe(403);
    const accounts = await start(company.id);
    for (const [method, path, payload] of [
      ['PATCH', 'demo', { endsAt: inDays(9) }],
      ['POST', `demo/accounts/${accounts[0]!.userId}/password`, undefined],
      ['POST', 'publish', {}],
      ['POST', 'app-builds', {}],
    ] as const) {
      const refused = await staff(limited, method, `/${company.id}/${path}`, payload);
      expect(refused.statusCode, path).toBe(403);
    }
    const page = json<{ owners: unknown[]; phase: string }>(
      await staff(limited, 'GET', `/${company.id}`),
    );
    expect(page).toMatchObject({ owners: [], phase: 'demo' });

    const seat = json<{ tokens: { accessToken: string } }>(
      await staff(limited, 'POST', `/${company.id}/impersonate`, {
        reason: 'Developer MCP: changing the demo’s forms',
      }),
    ).tokens.accessToken;
    expect((await api.call(seat, { method: 'GET', url: '/v1/forms' })).statusCode).toBe(200);
    expect((await api.call(seat, { method: 'GET', url: '/v1/customers' })).statusCode).toBe(403);
  });

  it('goes live: ends the demo, adds the real people and publishes', async () => {
    const company = await onboard();
    await start(company.id);
    const ended = await staff(limited, 'POST', `/${company.id}/demo/end`, {
      confirmSlug: company.slug,
    });
    expect(ended.statusCode, ended.body).toBe(200);
    expect(
      (await invite(limited, company.id, `owner@${company.slug}.example`, 'owner')).statusCode,
    ).toBe(201);
    const published = await staff(limited, 'POST', `/${company.id}/publish`, {});
    expect(published.statusCode, published.body).toBe(200);
    expect(json<{ phase: string }>(published).phase).toBe('published');
    // Live now, so publishing and clearing are closed to it again.
    expect((await staff(limited, 'POST', `/${company.id}/publish`, {})).statusCode).toBe(403);
    expect(
      (await staff(limited, 'POST', `/${company.id}/demo/end`, { confirmSlug: company.slug }))
        .statusCode,
    ).toBe(403);
  });

  it('cannot publish a company that never had a demo', async () => {
    const company = await onboard({ ownerEmail: 'owner@never-a-demo.example' });
    const refused = await staff(limited, 'POST', `/${company.id}/publish`, {});
    expect(refused.statusCode).toBe(403);
    expect(errorCode(refused)).toBe('session_scope');
  });
});

describe('what cannot be a demo', () => {
  it('a test company, and a company with no end in range', async () => {
    const slug = `demo-test-${randomUUID().slice(0, 8)}`;
    const noOwner = await staff(full, 'POST', '', { slug, name: slug, isTest: true });
    expect(errorCode(noOwner)).toBe('owner_email_required');
    const test = await onboard({ isTest: true, ownerEmail: 'owner@demo-test.example' });
    const refused = await staff(full, 'POST', `/${test.id}/demo/start`, { endsAt: inDays(7) });
    expect(errorCode(refused)).toBe('test_company_no_demo');

    const company = await onboard();
    const past = await staff(full, 'POST', `/${company.id}/demo/start`, { endsAt: inDays(-1) });
    expect(errorCode(past)).toBe('demo_end_invalid');
  });

  it('keeps people held from setup held, and puts back what setup added', async () => {
    const company = await onboard({ ownerEmail: 'owner@held.example' });
    await withTenant(company.id, (tx) =>
      tx.customers.create({ name: 'From setup' }, toUserId(randomUUID())),
    );
    const owner = await tokenOf(company.slug, (await start(company.id))[0]!);
    const made = await api.call(owner, {
      method: 'POST',
      url: '/v1/customers',
      headers: { 'idempotency-key': randomUUID() },
      payload: { name: 'From the demo' },
    });
    expect(made.statusCode, made.body).toBe(201);
    await staff(full, 'POST', `/${company.id}/demo/end`, { confirmSlug: company.slug });
    const left = await withTenant(company.id, async (tx) => ({
      customers: (await tx.customers.list({})).items.map((customer) => customer.name),
      invited: (await tx.invitations.listPending()).map((invitation) => invitation.email),
    }));
    expect(left).toEqual({ customers: ['From setup'], invited: ['owner@held.example'] });
  });
});
