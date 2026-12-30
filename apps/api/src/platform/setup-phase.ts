import { getPlatformDataSource, type Tenant } from '@integr8/db';

/**
 * How far a staff session limited to test companies (the developer MCP
 * server, P38) may reach into a company, by the company's setup phase (P46).
 *
 * - `test`: a test company, as before: everything the session may do.
 * - `setup`: a real company still being set up. It has no people signed in
 *   and no business of its own yet, so the session may set it up fully.
 * - `reopened`: a published company that staff reopened for setup, with a
 *   reason, until `setup_open_until`. It has real business records by now, and
 *   whatever the AI tool reads goes to its model provider, so only the setup
 *   routes are open (`openDuringReopen`).
 * - `live`: a published company, not reopened (2026-12-16, the owner's
 *   decision for `/edit-company`): the same setup routes as a reopen, with no
 *   time limit. Never its people, website keys, app builds or business
 *   records; the company page leaves out people's addresses too.
 * - `demo`: a company shown to its people as a demo (0031): the same setup
 *   routes as a live one, because people are putting records into it. Ending
 *   the demo is open to it too (`/edit-company`'s Go live).
 * - `none`: a deleted company, or none: refused.
 *
 * Checked by the API on every request, not when a grant is made, so
 * publishing or the end of a reopen takes effect at once on a grant already
 * in hand.
 */
export type SetupReach = 'test' | 'setup' | 'demo' | 'reopened' | 'live' | 'none';

export function setupReach(
  tenant: Pick<Tenant, 'isTest' | 'phase' | 'setupOpenUntil' | 'deletedAt'> | undefined,
  now: Date = new Date(),
): SetupReach {
  if (tenant?.deletedAt !== null) {
    return 'none';
  }
  if (tenant.isTest) {
    return 'test';
  }
  if (tenant.phase === 'setup') {
    return 'setup';
  }
  if (tenant.phase === 'demo') {
    return 'demo';
  }
  if (tenant.setupOpenUntil !== null && tenant.setupOpenUntil.getTime() > now.getTime()) {
    return 'reopened';
  }
  return 'live';
}

/** Whether only the setup routes are open: a reopened company, a live one, or one in a demo. */
export function setupRoutesOnly(reach: SetupReach): boolean {
  return reach === 'reopened' || reach === 'live' || reach === 'demo';
}

export async function setupReachOf(tenantId: string, now: Date = new Date()): Promise<SetupReach> {
  return setupReach(await getPlatformDataSource().tenants.findById(tenantId), now);
}

/** The longest a published company may be reopened for, in hours. */
export const MAX_REOPEN_HOURS = 24;
export const DEFAULT_REOPEN_HOURS = 8;

/**
 * The company routes open to the developer MCP server on a published company,
 * reopened for setup (P46 D3) or live (`/edit-company`), by method and path:
 * its settings and look, its roles, its job types, qualification types and
 * deadline rules, its forms with their PDF templates, its claim categories and
 * its website-access switches. Nothing here reads a customer, a job, a
 * submission, money, stock, an asset, an expense claim, a person (their
 * qualifications, HR record or membership) or the audit log.
 *
 * A list rather than a rule on permissions on purpose: `form.read` also opens
 * submissions, and `qualification.read` people's certificates. A new route
 * stays closed until somebody adds it here; `setup-phase.test.ts` pins it.
 */
export const REOPEN_ROUTES: ReadonlySet<string> = new Set([
  'GET /v1/settings',
  'PATCH /v1/settings',
  // Uploading a new logo or app icon for it; reading files stays closed.
  'POST /v1/media',
  'POST /v1/media/:mediaId/complete',
  'GET /v1/roles',
  'GET /v1/roles/catalogue',
  'POST /v1/roles',
  'PUT /v1/roles/:roleId',
  'POST /v1/roles/:roleId/archive',
  'GET /v1/job-types',
  'GET /v1/job-types/:jobTypeId',
  'POST /v1/job-types',
  'PATCH /v1/job-types/:jobTypeId',
  'PUT /v1/job-types/:jobTypeId/qualifications',
  'GET /v1/qualification-types',
  'POST /v1/qualification-types',
  'PATCH /v1/qualification-types/:qualificationTypeId',
  'PATCH /v1/qualification-settings',
  'GET /v1/deadline-rules',
  'PUT /v1/deadline-rules',
  'GET /v1/form-templates',
  'GET /v1/form-templates/:key',
  'POST /v1/form-templates/:key/clone',
  'GET /v1/forms',
  'POST /v1/forms',
  'POST /v1/forms/import',
  'GET /v1/forms/:formId',
  'PATCH /v1/forms/:formId',
  'POST /v1/forms/:formId/clone',
  'GET /v1/forms/:formId/export',
  'GET /v1/forms/:formId/versions',
  'GET /v1/forms/:formId/versions/:versionId',
  'PUT /v1/forms/:formId/draft',
  'PUT /v1/forms/:formId/draft/actions',
  'POST /v1/forms/:formId/draft/check',
  'POST /v1/forms/:formId/draft/publish',
  'GET /v1/document-templates',
  'POST /v1/document-templates',
  'GET /v1/document-templates/:templateId',
  'PATCH /v1/document-templates/:templateId',
  'POST /v1/document-templates/:templateId/archive',
  'POST /v1/document-templates/:templateId/copy',
  'POST /v1/document-templates/:templateId/preview',
  // What may be claimed for (names and ledger accounts), never the claims.
  'GET /v1/expenses/categories',
  'POST /v1/expenses/categories',
  'PATCH /v1/expenses/categories/:categoryId',
  // The company's own switches for its website (documents, jobs, quotes…).
  'GET /v1/settings/website-access',
  'PATCH /v1/settings/website-access',
]);

export function openDuringReopen(route: { method: string; path: string }): boolean {
  return REOPEN_ROUTES.has(`${route.method.toUpperCase()} ${route.path}`);
}

/**
 * The staff routes naming a reopened or live company that stay open to the
 * limited session (P46 D3): reading the company (without people's addresses
 * when live), acting as it, and its modules, tabs, assistant switches and
 * settings (its website address and document link address among them). Its
 * website keys, app builds, outbox and audit stay closed.
 */
export const REOPEN_PLATFORM_ROUTES: ReadonlySet<string> = new Set([
  'GET /v1/platform/companies/:tenantId',
  'GET /v1/platform/companies/:tenantId/impersonations',
  'POST /v1/platform/companies/:tenantId/impersonate',
  'POST /v1/platform/companies/:tenantId/impersonate/:grantId/end',
  'PUT /v1/platform/companies/:tenantId/tabs',
  'PUT /v1/platform/companies/:tenantId/flags/:key',
  'PATCH /v1/platform/companies/:tenantId/settings',
]);

/**
 * And these besides, while it is in a demo: what ending it would delete, and
 * ending it. The limited session cannot start one, or see its passwords.
 */
export const DEMO_PLATFORM_ROUTES: ReadonlySet<string> = new Set([
  'GET /v1/platform/companies/:tenantId/demo',
  'POST /v1/platform/companies/:tenantId/demo/end',
]);

/** Whether the limited session may call a staff route naming a company reached this far. */
export function platformRouteOpen(
  reach: SetupReach,
  route: { method: string; path: string },
): boolean {
  if (!setupRoutesOnly(reach)) {
    return reach !== 'none';
  }
  const key = `${route.method.toUpperCase()} ${route.path}`;
  return REOPEN_PLATFORM_ROUTES.has(key) || (reach === 'demo' && DEMO_PLATFORM_ROUTES.has(key));
}

/**
 * Whether a company's invitations are held (P46 D2): a real company in setup
 * adds its people as invitations that are neither emailed nor linked, so
 * nobody can sign in to a company that is not finished. Publishing sends them
 * all. A test company sends to its outbox as before.
 */
export async function invitationsHeld(tenantId: string): Promise<boolean> {
  const tenant = await getPlatformDataSource().tenants.findById(tenantId);
  return tenant !== undefined && !tenant.isTest && tenant.phase === 'setup';
}
