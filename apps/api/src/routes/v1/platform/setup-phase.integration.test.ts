import { randomUUID } from 'node:crypto';
import { withTenant } from '@integr8/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RecordingEmailSender } from '../../../email/sender.js';
import { type ApiHarness, type PlatformAdmin, startApi } from '../../../testing/api-harness.js';

/**
 * A company's setup phase (P46).
 *
 * The developer MCP server's limited session may create a real company and
 * set it up while it is in setup; once published (live), or reopened, it
 * reaches only the setup routes, a grant already held included, and never the
 * company's people. The API holds all of it, not the tool.
 */

let api: ApiHarness;
let full: PlatformAdmin;
let limited: PlatformAdmin;

const json = <T>(response: { body: string }) => JSON.parse(response.body) as T;
const errorCode = (response: { body: string }) =>
  json<{ error?: { code?: string } }>(response).error?.code;

beforeAll(async () => {
  api = await startApi({ env: { WEB_APP_URL: 'https://app.test.example' } });
  full = await api.platformAdmin('full');
  limited = await api.platformAdmin('developer', { scope: 'test_companies' });
});

afterAll(async () => {
  await api.close();
});

/** Acting as the company, as the developer MCP server does. */
async function actAsCompany(tenantId: string): Promise<string> {
  const response = await api.call(limited.accessToken, {
    method: 'POST',
    url: `/v1/platform/companies/${tenantId}/impersonate`,
    payload: { reason: 'Developer MCP: setting up a company in setup' },
  });
  expect(response.statusCode, response.body).toBe(201);
  return json<{ tokens: { accessToken: string } }>(response).tokens.accessToken;
}

describe('a real company in setup', () => {
  let tenantId: string;
  let seat: string;

  it('is created by the limited session, in setup, and listed for it', async () => {
    const slug = `setup-${randomUUID().slice(0, 8)}`;
    const made = await api.call(limited.accessToken, {
      method: 'POST',
      url: '/v1/platform/companies',
      payload: { slug, name: `${slug} Ltd`, ownerEmail: `owner@${slug}.example` },
    });
    expect(made.statusCode, made.body).toBe(201);
    const company = json<{ company: { id: string; isTest: boolean; phase: string } }>(made).company;
    expect(company.isTest).toBe(false);
    expect(company.phase).toBe('setup');
    tenantId = company.id;

    const list = json<{ items: { id: string }[] }>(
      await api.call(limited.accessToken, { method: 'GET', url: '/v1/platform/companies' }),
    );
    expect(list.items.map((item) => item.id)).toContain(tenantId);
  });

  it('is set up by it: tabs, modules, the assistant, and its people held', async () => {
    const tabs = await api.call(limited.accessToken, {
      method: 'PUT',
      url: `/v1/platform/companies/${tenantId}/tabs`,
      payload: { tabs: [] },
    });
    expect(tabs.statusCode, tabs.body).toBe(200);
    const crm = await api.call(limited.accessToken, {
      method: 'PUT',
      url: `/v1/platform/companies/${tenantId}/flags/crm`,
      payload: { enabled: true },
    });
    expect(crm.statusCode, crm.body).toBe(200);
    const settings = await api.call(limited.accessToken, {
      method: 'PATCH',
      url: `/v1/platform/companies/${tenantId}/settings`,
      payload: { aiDesktopEnabled: true },
    });
    expect(settings.statusCode, settings.body).toBe(200);
    // P47: while it is in setup, the onboarding tool switches its apps on,
    // starts their build and watches for the release. How its phone app is
    // published stays the staff app's.
    const apps = await api.call(limited.accessToken, {
      method: 'PATCH',
      url: `/v1/platform/companies/${tenantId}/settings`,
      payload: { appsEnabled: true },
    });
    expect(apps.statusCode, apps.body).toBe(200);
    const stores = await api.call(limited.accessToken, {
      method: 'PATCH',
      url: `/v1/platform/companies/${tenantId}/settings`,
      payload: { phoneDistribution: 'stores' },
    });
    expect(stores.statusCode).toBe(403);
    const build = await api.call(limited.accessToken, {
      method: 'POST',
      url: `/v1/platform/companies/${tenantId}/app-builds`,
      payload: {},
    });
    expect(build.statusCode, build.body).toBe(200);
    const release = await api.call(limited.accessToken, {
      method: 'GET',
      url: `/v1/platform/companies/${tenantId}/apps`,
    });
    expect(release.statusCode, release.body).toBe(200);

    seat = await actAsCompany(tenantId);
    const before = (api.services.email as RecordingEmailSender).sent.length;
    const invited = await api.call(seat, {
      method: 'POST',
      url: '/v1/members/invitations',
      headers: { 'idempotency-key': randomUUID() },
      payload: { email: `engineer@${tenantId.slice(0, 8)}.example`, role: 'engineer' },
    });
    expect(invited.statusCode, invited.body).toBe(201);
    expect(json<{ held: boolean; emailed: boolean }>(invited)).toMatchObject({
      held: true,
      emailed: false,
    });
    expect((api.services.email as RecordingEmailSender).sent.length).toBe(before);
  });

  it('may not be published, reopened or closed by the limited session', async () => {
    for (const path of ['publish', 'setup/reopen', 'setup/close']) {
      const refused = await api.call(limited.accessToken, {
        method: 'POST',
        url: `/v1/platform/companies/${tenantId}/${path}`,
        payload: path === 'setup/reopen' ? { reason: 'Letting the tool back in' } : {},
      });
      expect(refused.statusCode, path).toBe(403);
      expect(errorCode(refused), path).toBe('session_scope');
    }
  });

  it('is reached for its setup only once published, a grant already held included', async () => {
    const published = await api.call(full.accessToken, {
      method: 'POST',
      url: `/v1/platform/companies/${tenantId}/publish`,
      payload: {},
    });
    expect(published.statusCode, published.body).toBe(200);
    expect(json<{ invitations: unknown[] }>(published).invitations).toHaveLength(2);

    const platformRead = await api.call(limited.accessToken, {
      method: 'GET',
      url: `/v1/platform/companies/${tenantId}`,
    });
    expect(platformRead.statusCode).toBe(200);
    expect(json<{ invitations: unknown[] }>(platformRead).invitations).toEqual([]);
    expect((await api.call(seat, { method: 'GET', url: '/v1/forms' })).statusCode).toBe(200);
    for (const url of ['/v1/customers', '/v1/members', '/v1/submissions']) {
      const refused = await api.call(seat, { method: 'GET', url });
      expect(refused.statusCode, url).toBe(403);
      expect(errorCode(refused), url).toBe('session_scope');
    }
    // Nor may it build a published company's apps or read its installers.
    for (const [method, path] of [
      ['POST', 'app-builds'],
      ['GET', 'apps'],
    ] as const) {
      const refused = await api.call(limited.accessToken, {
        method,
        url: `/v1/platform/companies/${tenantId}/${path}`,
        ...(method === 'POST' ? { payload: {} } : {}),
      });
      expect(refused.statusCode, path).toBe(403);
    }
  });

  it('is reachable again when reopened, for its setup routes only, until closed', async () => {
    const reopened = await api.call(full.accessToken, {
      method: 'POST',
      url: `/v1/platform/companies/${tenantId}/setup/reopen`,
      payload: { reason: 'Rework its forms with the developer tool', hours: 2 },
    });
    expect(reopened.statusCode, reopened.body).toBe(200);
    const until = json<{ setupOpenUntil: string }>(reopened).setupOpenUntil;
    const hours = (new Date(until).getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(1.9);
    expect(hours).toBeLessThanOrEqual(2);

    expect((await api.call(seat, { method: 'GET', url: '/v1/forms' })).statusCode).toBe(200);
    for (const url of ['/v1/customers', '/v1/members', '/v1/submissions']) {
      const refused = await api.call(seat, { method: 'GET', url });
      expect(refused.statusCode, url).toBe(403);
      expect(errorCode(refused), url).toBe('session_scope');
    }
    // On the staff side: its tabs yes, its website keys no.
    const tabs = await api.call(limited.accessToken, {
      method: 'PUT',
      url: `/v1/platform/companies/${tenantId}/tabs`,
      payload: { tabs: [] },
    });
    expect(tabs.statusCode, tabs.body).toBe(200);
    const keys = await api.call(limited.accessToken, {
      method: 'GET',
      url: `/v1/platform/companies/${tenantId}/website-keys`,
    });
    expect(keys.statusCode).toBe(403);
    // Its apps are not a setup route once it is published, reopened or not.
    const apps = await api.call(limited.accessToken, {
      method: 'PATCH',
      url: `/v1/platform/companies/${tenantId}/settings`,
      payload: { appsEnabled: false },
    });
    expect(apps.statusCode).toBe(403);
    const build = await api.call(limited.accessToken, {
      method: 'POST',
      url: `/v1/platform/companies/${tenantId}/app-builds`,
      payload: {},
    });
    expect(build.statusCode).toBe(403);
    // People are not a setup route during a reopen.
    const invite = await api.call(seat, {
      method: 'POST',
      url: '/v1/members/invitations',
      headers: { 'idempotency-key': randomUUID() },
      payload: { email: `late@${tenantId.slice(0, 8)}.example`, role: 'engineer' },
    });
    expect(invite.statusCode).toBe(403);

    const closed = await api.call(full.accessToken, {
      method: 'POST',
      url: `/v1/platform/companies/${tenantId}/setup/close`,
      payload: {},
    });
    expect(closed.statusCode, closed.body).toBe(200);
    expect(json<{ setupOpenUntil: string | null }>(closed).setupOpenUntil).toBeNull();
    // Closed, it is live again: its setup still open, its people not.
    expect((await api.call(seat, { method: 'GET', url: '/v1/forms' })).statusCode).toBe(200);
    expect((await api.call(seat, { method: 'GET', url: '/v1/members' })).statusCode).toBe(403);
  });

  it('records publishing and the reopen in the company’s own audit log', async () => {
    const lines = await withTenant(tenantId, (tx) => tx.auditLog.list({ limit: 50 }));
    const actions = lines.map((line) => line.action);
    expect(actions).toEqual(
      expect.arrayContaining(['tenant.published', 'tenant.setup_reopened', 'tenant.setup_closed']),
    );
  });
});

describe('a test company', () => {
  it('is never published', async () => {
    const slug = `test-${randomUUID().slice(0, 8)}`;
    const made = await api.call(full.accessToken, {
      method: 'POST',
      url: '/v1/platform/companies',
      payload: { slug, name: `${slug} Ltd`, ownerEmail: `owner@${slug}.example`, isTest: true },
    });
    const id = json<{ company: { id: string } }>(made).company.id;
    const refused = await api.call(full.accessToken, {
      method: 'POST',
      url: `/v1/platform/companies/${id}/publish`,
      payload: {},
    });
    expect(refused.statusCode).toBe(409);
    expect(errorCode(refused)).toBe('test_company_never_published');
  });
});
