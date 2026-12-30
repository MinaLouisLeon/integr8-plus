import { toTenantId } from '@integr8/core';
import { DEMO_RECORD_KINDS, getPlatformDataSource, type Tenant, withTenant } from '@integr8/db';
import { z } from 'zod';
import { seatLimitFor } from '../../../billing/entitlements.js';
import { conflict, notFound, unprocessable } from '../../../http/errors.js';
import { defineRoute, noSchema, type PlatformRequestContext } from '../../../http/routes.js';
import { forgetTenantStatus } from '../../../http/suspension.js';
import {
  assertCompanyAppReadyFor,
  companyAppReadiness,
} from '../../../platform/company-app-gate.js';
import {
  assertDemoEnd,
  demoAccounts,
  endDemo,
  resetDemoPassword,
  startDemo,
} from '../../../platform/demo.js';
import { iso, isoOrNull, roleSchema } from '../schemas.js';
import { recordPlatformAction } from './audit.js';

/**
 * A company's demo, from the staff app's company page (0031).
 *
 * Starting one, moving its end and handing out passwords are a full staff
 * session's only: the answers carry passwords, which the developer MCP server
 * never sees. Reading what ending it would delete, and ending it, are open to
 * the server's limited session too, for `/edit-company`'s Go live; so is
 * publishing, for a company whose demo has been ended (`setup-phase.ts`).
 */

const params = z.object({ tenantId: z.uuid() });

const accountSchema = z.object({
  userId: z.uuid(),
  email: z.string(),
  displayName: z.string(),
  role: roleSchema,
  /** The company's own role this made-up person holds, or null. */
  companyRole: z.string().nullable(),
});
const accountWithPasswordSchema = accountSchema.extend({
  /** Shown once. */
  password: z.string(),
});

const demoSchema = z.object({
  tenantId: z.uuid(),
  phase: z.enum(['setup', 'demo', 'published']),
  /** When the running demo becomes read-only; null while none runs. */
  endsAt: z.string().nullable(),
  /** Past its end: the company is read-only until it is extended or ended. */
  over: z.boolean(),
  /** When the last demo was cleared. */
  endedAt: z.string().nullable(),
  accounts: z.array(accountSchema),
  /** Real people already added and not invited yet: publishing invites them too. */
  held: z.array(z.object({ email: z.string(), role: roleSchema })),
  /** The company's own roles in use, which a demo account may be made for. */
  companyRoles: z.array(z.object({ id: z.uuid(), name: z.string() })),
  /** What ending it now would delete; null while no demo runs. */
  deletes: z
    .object({
      /** Records added since the demo started, by kind; only kinds with any. */
      records: z.partialRecord(z.enum(DEMO_RECORD_KINDS), z.number().int()),
      files: z.number().int(),
      fileBytes: z.number().int(),
    })
    .nullable(),
  /** Whether its people have an app to sign in to; publishing needs `ready`. */
  companyApp: z.enum(['ready', 'apps_off', 'not_built', 'unavailable']),
  /** How many people the company may have, or null for no limit. */
  seats: z.number().int().nullable(),
});

async function companyOf(tenantId: string): Promise<Tenant> {
  const tenant = await getPlatformDataSource().tenants.findById(tenantId);
  if (tenant?.deletedAt !== null) {
    throw notFound(`No company with id ${tenantId}`);
  }
  return tenant;
}

async function inDemo(tenantId: string): Promise<Tenant> {
  const tenant = await companyOf(tenantId);
  if (tenant.phase !== 'demo') {
    throw conflict('not_in_demo', 'This company is not in a demo.');
  }
  return tenant;
}

async function record(
  context: PlatformRequestContext,
  tenant: Tenant,
  action: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  await recordPlatformAction(context, {
    action,
    tenantId: tenant.id,
    tenantSlug: tenant.slug,
    targetKind: 'tenant',
    targetId: tenant.id,
    metadata,
  });
}

export const getCompanyDemoRoute = defineRoute({
  method: 'get',
  path: '/v1/platform/companies/:tenantId/demo',
  operationId: 'getCompanyDemo',
  summary: 'A company’s demo, and what ending it would delete',
  description:
    'The made-up accounts (never their passwords), when the demo becomes read-only, how many records and files it has added, and whether the company could be published afterwards. Open to the developer MCP server’s limited session.',
  tags: ['platform'],
  security: 'platform',
  platformScopes: ['full', 'test_companies'],
  params,
  query: noSchema,
  body: noSchema,
  responses: {
    200: { description: 'The demo.', schema: demoSchema },
    404: { description: 'No such company.' },
  },
  handler: async ({ params: { tenantId } }, context) => {
    const tenant = await companyOf(tenantId);
    const running = tenant.phase === 'demo';
    const additions = running
      ? await getPlatformDataSource().tenants.demoAdditions(tenant.id)
      : null;
    const { settings, roles, held } = await withTenant(toTenantId(tenant.id), async (tx) => ({
      settings: await tx.settings.get(),
      roles: await tx.tenantRoles.list(),
      held: await tx.invitations.listPending(),
    }));
    return {
      status: 200,
      body: {
        tenantId: tenant.id,
        phase: tenant.phase,
        endsAt: isoOrNull(tenant.demoEndsAt),
        over: tenant.demoEndsAt !== null && tenant.demoEndsAt.getTime() <= Date.now(),
        endedAt: isoOrNull(tenant.demoEndedAt),
        accounts: running ? await demoAccounts(tenant.id) : [],
        held: held.map((invitation) => ({ email: invitation.email, role: invitation.role })),
        companyRoles: roles
          .filter((role) => role.archivedAt === null)
          .map((role) => ({ id: role.id, name: role.name })),
        deletes:
          additions === null
            ? null
            : {
                records: Object.fromEntries(
                  Object.entries(additions.records).filter(([, count]) => count > 0),
                ),
                files: additions.files,
                fileBytes: additions.fileBytes,
              },
        companyApp: await companyAppReadiness(
          { slug: tenant.slug, isTest: tenant.isTest, appsEnabled: settings.appsEnabled },
          context.services.appReleases,
        ),
        seats: await seatLimitFor(tenant.id, tenant.plan),
      },
    };
  },
});

export const startCompanyDemoRoute = defineRoute({
  method: 'post',
  path: '/v1/platform/companies/:tenantId/demo/start',
  operationId: 'startCompanyDemo',
  summary: 'Show a company in setup to its people as a demo',
  description:
    'Copies the company’s records aside, so ending the demo can put them back, and makes one made-up person for each role named, with an address under `example.com` and a password shown once in this answer. No invitation is sent: those already added stay held. During the demo no email leaves the company, nobody can be invited, nothing is sent to the Tax Authority, no storage is charged and no seat is used. At `endsAt` the company becomes read-only; nothing is cleared by itself. Refused with 409 `company_app_not_built` until the company’s own desktop app exists, 409 `company_not_in_setup` for a company that is not in setup and 409 `test_company_no_demo` for a test company. Full staff session only.',
  tags: ['platform'],
  security: 'platform',
  params,
  query: noSchema,
  body: z.object({
    endsAt: z.iso.datetime(),
    /** The built-in roles to make a person for; an owner is always made. */
    roles: z.array(roleSchema).max(20).default([]),
    /** The company’s own roles to make a person for. */
    companyRoleIds: z.array(z.uuid()).max(20).default([]),
  }),
  responses: {
    200: {
      description: 'Started; the accounts with their passwords, shown once.',
      schema: z.object({
        endsAt: z.string(),
        accounts: z.array(accountWithPasswordSchema),
      }),
    },
    404: { description: 'No such company.' },
    409: {
      description: '`company_not_in_setup`, `test_company_no_demo` or `company_app_not_built`.',
    },
    422: { description: '`demo_end_invalid`, or a role the company does not have.' },
  },
  handler: async ({ params: { tenantId }, body }, context) => {
    const tenant = await companyOf(tenantId);
    if (tenant.isTest) {
      throw conflict(
        'test_company_no_demo',
        'A test company has no demo: it has no apps and is never published.',
      );
    }
    if (tenant.phase !== 'setup') {
      throw conflict('company_not_in_setup', 'Only a company in setup can start a demo.');
    }
    const endsAt = new Date(body.endsAt);
    assertDemoEnd(endsAt);
    await assertCompanyAppReadyFor(tenant.id, context.services.appReleases);

    const started = await startDemo({
      tenant,
      endsAt,
      roles: ['owner', ...body.roles],
      companyRoleIds: body.companyRoleIds,
      identity: context.services.identity,
    });
    await record(context, tenant, 'tenant.demo_started', {
      endsAt: iso(endsAt),
      accounts: started.accounts.map((account) => account.email),
    });
    return { status: 200, body: { endsAt: iso(endsAt), accounts: started.accounts } };
  },
});

export const extendCompanyDemoRoute = defineRoute({
  method: 'patch',
  path: '/v1/platform/companies/:tenantId/demo',
  operationId: 'extendCompanyDemo',
  summary: 'Move the end of a company’s demo',
  description: 'A demo past its end is read-only until this moves it on. Full staff session only.',
  tags: ['platform'],
  security: 'platform',
  params,
  query: noSchema,
  body: z.object({ endsAt: z.iso.datetime() }),
  responses: {
    200: { description: 'Moved.', schema: z.object({ endsAt: z.string() }) },
    404: { description: 'No such company.' },
    409: { description: '`not_in_demo`.' },
    422: { description: '`demo_end_invalid`.' },
  },
  handler: async ({ params: { tenantId }, body }, context) => {
    const tenant = await inDemo(tenantId);
    const endsAt = new Date(body.endsAt);
    assertDemoEnd(endsAt);
    if ((await getPlatformDataSource().tenants.setDemoEndsAt(tenant.id, endsAt)) === undefined) {
      throw conflict('not_in_demo', 'This company is not in a demo.');
    }
    forgetTenantStatus(tenant.id);
    await record(context, tenant, 'tenant.demo_extended', {
      from: isoOrNull(tenant.demoEndsAt),
      to: iso(endsAt),
    });
    return { status: 200, body: { endsAt: iso(endsAt) } };
  },
});

export const resetDemoPasswordRoute = defineRoute({
  method: 'post',
  path: '/v1/platform/companies/:tenantId/demo/accounts/:userId/password',
  operationId: 'resetDemoPassword',
  summary: 'Give a demo account a new password',
  description:
    'Shown once in this answer; the account is signed out of every device. Full staff session only.',
  tags: ['platform'],
  security: 'platform',
  params: z.object({ tenantId: z.uuid(), userId: z.uuid() }),
  query: noSchema,
  body: noSchema,
  responses: {
    200: { description: 'The account and its new password.', schema: accountWithPasswordSchema },
    404: { description: 'No such company, or no such account in its demo.' },
    409: { description: '`not_in_demo`.' },
  },
  handler: async ({ params: { tenantId, userId } }, context) => {
    const tenant = await inDemo(tenantId);
    const account = await resetDemoPassword({
      tenantId: tenant.id,
      userId,
      identity: context.services.identity,
      sessions: context.services.sessions,
    });
    await record(context, tenant, 'tenant.demo_password_set', { email: account.email });
    return { status: 200, body: account };
  },
});

export const endCompanyDemoRoute = defineRoute({
  method: 'post',
  path: '/v1/platform/companies/:tenantId/demo/end',
  operationId: 'endCompanyDemo',
  summary: 'End a demo: clear what it added and return the company to setup',
  description:
    'Puts the company’s records back exactly as they were when the demo started, number counters included; keeps its setup as it is now (settings, look, modules, roles, job types, forms, PDF templates); deletes the made-up accounts and the files the demo added; and signs every device out. All or nothing, and it cannot be undone. `confirmSlug` must be the company’s short name. The company is then in setup: add its real people and publish it. Open to the developer MCP server’s limited session.',
  tags: ['platform'],
  security: 'platform',
  platformScopes: ['full', 'test_companies'],
  params,
  query: noSchema,
  body: z.object({ confirmSlug: z.string().max(100) }),
  responses: {
    200: {
      description: 'Cleared; the company is in setup.',
      schema: z.object({
        endedAt: z.string(),
        filesDeleted: z.number().int(),
        accountsDeleted: z.number().int(),
      }),
    },
    404: { description: 'No such company.' },
    409: { description: '`not_in_demo`.' },
    422: { description: '`confirm_slug_wrong`: the short name typed is not this company’s.' },
  },
  handler: async ({ params: { tenantId }, body }, context) => {
    const tenant = await inDemo(tenantId);
    if (body.confirmSlug.trim() !== tenant.slug) {
      throw unprocessable('confirm_slug_wrong', 'Type the company’s short name to confirm.', [
        { field: 'body.confirmSlug', code: 'confirm_slug_wrong', message: 'Not this company.' },
      ]);
    }
    const deleted = await getPlatformDataSource().tenants.demoAdditions(tenant.id);
    const ended = await endDemo({
      tenant,
      identity: context.services.identity,
      sessions: context.services.sessions,
      media: context.services.media,
      logger: context.logger,
    });
    await record(context, tenant, 'tenant.demo_ended', {
      records: deleted.records,
      files: deleted.files,
      accountsDeleted: ended.accountsDeleted,
      ...(context.platform.scope === 'test_companies' ? { fromLimitedSession: true } : {}),
    });
    return {
      status: 200,
      body: {
        endedAt: iso(ended.tenant.demoEndedAt ?? new Date()),
        filesDeleted: ended.filesDeleted,
        accountsDeleted: ended.accountsDeleted,
      },
    };
  },
});

export const platformDemoRoutes = [
  getCompanyDemoRoute,
  startCompanyDemoRoute,
  extendCompanyDemoRoute,
  resetDemoPasswordRoute,
  endCompanyDemoRoute,
];
