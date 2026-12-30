import { describe, expect, it } from 'vitest';
import { loadApiConfig } from '../config.js';
import { allRoutes } from '../routes/index.js';
import {
  openDuringReopen,
  platformRouteOpen,
  REOPEN_PLATFORM_ROUTES,
  REOPEN_ROUTES,
  setupReach,
  setupRoutesOnly,
} from './setup-phase.js';

const now = new Date('2026-12-10T12:00:00Z');
const company = {
  isTest: false,
  phase: 'published' as const,
  setupOpenUntil: null as Date | null,
  deletedAt: null as Date | null,
};

describe('how far the developer MCP server reaches into a company (P46)', () => {
  it('reaches a test company and a real one in setup', () => {
    expect(setupReach({ ...company, isTest: true, phase: 'setup' }, now)).toBe('test');
    expect(setupReach({ ...company, phase: 'setup' }, now)).toBe('setup');
  });

  it('reaches a published company for its setup only, and a deleted one or none not at all', () => {
    expect(setupReach(company, now)).toBe('live');
    expect(setupRoutesOnly('live')).toBe(true);
    expect(setupReach({ ...company, deletedAt: now }, now)).toBe('none');
    expect(setupReach({ ...company, phase: 'setup', deletedAt: now }, now)).toBe('none');
    expect(setupReach(undefined, now)).toBe('none');
  });

  it('reaches a company in a demo for its setup, and to see what ending it deletes and end it', () => {
    const demo = setupReach({ ...company, phase: 'demo' }, now);
    expect(demo).toBe('demo');
    expect(setupRoutesOnly(demo)).toBe(true);
    const end = { method: 'post', path: '/v1/platform/companies/:tenantId/demo/end' };
    expect(platformRouteOpen('demo', end)).toBe(true);
    expect(platformRouteOpen('live', end)).toBe(false);
    for (const path of ['publish', 'website-keys', 'app-builds']) {
      const route = { method: 'post', path: `/v1/platform/companies/:tenantId/${path}` };
      expect(platformRouteOpen('demo', route), path).toBe(false);
      expect(platformRouteOpen('live', route), path).toBe(false);
      expect(platformRouteOpen('setup', route), path).toBe(true);
    }
  });

  it('reaches a reopened company until the reopen ends, then as a live one', () => {
    const until = new Date(now.getTime() + 60_000);
    expect(setupReach({ ...company, setupOpenUntil: until }, now)).toBe('reopened');
    expect(setupReach({ ...company, setupOpenUntil: until }, until)).toBe('live');
    expect(setupRoutesOnly('reopened')).toBe(true);
    expect(setupRoutesOnly('setup')).toBe(false);
    expect(setupRoutesOnly('test')).toBe(false);
  });
});

describe('company routes open on a reopened or live company', () => {
  const routes = allRoutes(loadApiConfig({}));
  const byKey = new Map(
    routes.map((route) => [`${route.method.toUpperCase()} ${route.path}`, route]),
  );

  it('are all real company routes', () => {
    for (const key of REOPEN_ROUTES) {
      expect(byKey.get(key)?.security, key).toBe('authenticated');
    }
  });

  it('never reach other companies, submissions, people or business records', () => {
    for (const key of REOPEN_ROUTES) {
      expect(byKey.get(key)?.crossTenant, key).not.toBe(true);
      expect(key).not.toMatch(
        /(\/v1\/(submissions|members|invitations|customers|sites|work-orders|audit|qualifications|hr|payroll|finance|ledger|inventory|documents)\b)|test-submission/u,
      );
      // Claim categories, never the claims themselves.
      if (key.includes('/v1/expenses')) {
        expect(key, key).toMatch(/^\S+ \/v1\/expenses\/categories\b/u);
      }
    }
  });

  it('on the staff side are open platform routes naming the company', () => {
    for (const key of REOPEN_PLATFORM_ROUTES) {
      const route = byKey.get(key);
      expect(route?.security, key).toBe('platform');
      expect(route?.platformScopes, key).toContain('test_companies');
      expect(key).toContain(':tenantId');
      expect(key).not.toMatch(
        /website-keys|test-outbox|test-audit|app-builds|\/apps\b|store-reviewer|members|invitations/u,
      );
    }
  });

  it('match by method and path', () => {
    expect(openDuringReopen({ method: 'get', path: '/v1/forms' })).toBe(true);
    expect(openDuringReopen({ method: 'get', path: '/v1/submissions' })).toBe(false);
    expect(openDuringReopen({ method: 'get', path: '/v1/customers' })).toBe(false);
    expect(openDuringReopen({ method: 'get', path: '/v1/expenses/categories' })).toBe(true);
    expect(openDuringReopen({ method: 'get', path: '/v1/expenses' })).toBe(false);
    expect(openDuringReopen({ method: 'patch', path: '/v1/settings/website-access' })).toBe(true);
    expect(openDuringReopen({ method: 'get', path: '/v1/members' })).toBe(false);
  });
});
