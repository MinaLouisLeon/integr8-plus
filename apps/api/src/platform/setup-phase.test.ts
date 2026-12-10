import { describe, expect, it } from 'vitest';
import { loadApiConfig } from '../config.js';
import { allRoutes } from '../routes/index.js';
import {
  openDuringReopen,
  REOPEN_PLATFORM_ROUTES,
  REOPEN_ROUTES,
  setupReach,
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

  it('does not reach a published company, a deleted one or none', () => {
    expect(setupReach(company, now)).toBe('none');
    expect(setupReach({ ...company, phase: 'setup', deletedAt: now }, now)).toBe('none');
    expect(setupReach(undefined, now)).toBe('none');
  });

  it('reaches a reopened company until the reopen ends, and not after', () => {
    const until = new Date(now.getTime() + 60_000);
    expect(setupReach({ ...company, setupOpenUntil: until }, now)).toBe('reopened');
    expect(setupReach({ ...company, setupOpenUntil: until }, until)).toBe('none');
  });
});

describe('company routes open during a reopen', () => {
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
    }
  });

  it('on the staff side are open platform routes naming the company', () => {
    for (const key of REOPEN_PLATFORM_ROUTES) {
      const route = byKey.get(key);
      expect(route?.security, key).toBe('platform');
      expect(route?.platformScopes, key).toContain('test_companies');
      expect(key).toContain(':tenantId');
      expect(key).not.toMatch(/website-keys|test-outbox|test-audit/u);
    }
  });

  it('match by method and path', () => {
    expect(openDuringReopen({ method: 'get', path: '/v1/forms' })).toBe(true);
    expect(openDuringReopen({ method: 'get', path: '/v1/submissions' })).toBe(false);
    expect(openDuringReopen({ method: 'get', path: '/v1/customers' })).toBe(false);
  });
});
