import { describe, expect, it } from 'vitest';
import { loadApiConfig } from '../config.js';
import { allRoutes } from '../routes/index.js';
import { companyInPath, routeAllows } from './session-scope.js';

/**
 * What a staff session limited to test companies may reach (P38), pinned.
 *
 * Platform routes are closed to it unless they say otherwise, so the danger
 * is a route opened by accident. This list changes only on purpose: when it
 * fails, decide whether the developer MCP server really needs the route, and
 * whether the route is safe for it (a company in the path is checked to be a
 * test company; anything else is not), then update the list. The same way
 * the schema-invariant suite pins what `integr8_auth` may reach.
 */

const OPEN_TO_TEST_COMPANY_SESSIONS = [
  'GET /v1/platform/companies',
  'GET /v1/platform/companies/:tenantId',
  'GET /v1/platform/companies/:tenantId/impersonations',
  'GET /v1/platform/companies/:tenantId/test-audit',
  'GET /v1/platform/companies/:tenantId/test-outbox',
  'GET /v1/platform/companies/:tenantId/website-keys',
  'PATCH /v1/platform/companies/:tenantId/settings',
  'PATCH /v1/platform/companies/:tenantId/website-keys/:keyId',
  'DELETE /v1/platform/companies/:tenantId/website-keys/:keyId',
  'POST /v1/platform/companies/:tenantId/website-keys',
  'POST /v1/platform/companies/:tenantId/website-keys/:keyId/revoke',
  'PUT /v1/platform/companies/:tenantId/flags/:key',
  'GET /v1/platform/downloads',
  'GET /v1/platform/me',
  'POST /v1/platform/auth/sign-out',
  'POST /v1/platform/companies/:tenantId/impersonate',
  'POST /v1/platform/companies/:tenantId/impersonate/:grantId/end',
  // P46: the developer MCP server onboards a real company (it starts in setup)
  // and chooses its tabs while it is in setup.
  'POST /v1/platform/companies',
  'PUT /v1/platform/companies/:tenantId/tabs',
  // P47: the onboarding tool starts a company's app build and watches for its
  // release while the company is in setup (refused once it is published).
  'POST /v1/platform/companies/:tenantId/app-builds',
  'GET /v1/platform/companies/:tenantId/apps',
  // 0031: /edit-company's Go live sees what ending a demo deletes, ends it, and
  // publishes. Publishing is refused unless the company's demo was ended.
  'GET /v1/platform/companies/:tenantId/demo',
  'POST /v1/platform/companies/:tenantId/demo/end',
  'POST /v1/platform/companies/:tenantId/publish',
];

const routes = allRoutes(loadApiConfig({}));
const key = (route: { method: string; path: string }) =>
  `${route.method.toUpperCase()} ${route.path}`;

describe('routes open to a session limited to test companies', () => {
  it('are exactly the pinned list', () => {
    const open = routes
      .filter((route) => routeAllows(route, 'test_companies'))
      .map(key)
      .sort();
    expect(open).toEqual([...OPEN_TO_TEST_COMPANY_SESSIONS].sort());
  });

  it('are all platform routes, every one still open to the dashboard', () => {
    for (const route of routes.filter((candidate) => candidate.platformScopes !== undefined)) {
      expect(route.security, key(route)).toBe('platform');
      expect(routeAllows(route, 'full'), key(route)).toBe(true);
    }
  });

  it('name a company only as :tenantId, which the scope check reads', () => {
    for (const route of routes.filter((candidate) => routeAllows(candidate, 'test_companies'))) {
      if (route.path.includes('/companies/:')) {
        expect(route.path, key(route)).toMatch(/\/companies\/:tenantId(\/|$)/u);
      }
    }
  });

  it('every other platform route is closed to it by default', () => {
    const closed = routes.filter(
      (route) => route.security === 'platform' && !routeAllows(route, 'test_companies'),
    );
    expect(closed.length).toBeGreaterThan(40);
  });
});

/**
 * Company routes that reach beyond the caller's own company (`crossTenant`),
 * pinned: a seat acting under a grant from a session limited to test companies
 * is refused on every one (SEC-001). A new route that lists other companies or
 * writes into another company or the platform library must be added here.
 */
const CROSS_TENANT_ROUTES = [
  'GET /v1/forms/copy-targets',
  'POST /v1/forms/:formId/copy-to-company',
  'POST /v1/forms/:formId/library-template',
];

describe('company routes that reach other companies', () => {
  it('are exactly the pinned list', () => {
    const crossing = routes
      .filter((route) => route.crossTenant === true)
      .map(key)
      .sort();
    expect(crossing).toEqual([...CROSS_TENANT_ROUTES].sort());
  });

  it('are company routes, reached by staff acting as a company', () => {
    for (const route of routes.filter((candidate) => candidate.crossTenant === true)) {
      expect(route.security, key(route)).toBe('authenticated');
    }
  });
});

describe('the company a route names', () => {
  it('is read from :tenantId', () => {
    expect(companyInPath({ tenantId: 'abc' })).toBe('abc');
    expect(companyInPath({ grantId: 'abc' })).toBeUndefined();
    expect(companyInPath(undefined)).toBeUndefined();
  });
});
