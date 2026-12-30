import { mintInvitationToken } from '@integr8/auth';
import { toTenantId, toUserId } from '@integr8/core';
import { getPlatformDataSource, type Tenant, withTenant } from '@integr8/db';
import { z } from 'zod';
import { deliverInvitation } from '../../../email/deliver.js';
import { conflict, notFound } from '../../../http/errors.js';
import { defineRoute, noSchema, type PlatformRequestContext } from '../../../http/routes.js';
import { assertCompanyAppReadyFor } from '../../../platform/company-app-gate.js';
import { DEFAULT_REOPEN_HOURS, MAX_REOPEN_HOURS } from '../../../platform/setup-phase.js';
import { sessionScopeRefusal } from '../../../http/session-scope.js';
import { iso, isoOrNull } from '../schemas.js';
import { recordPlatformAction } from './audit.js';
import { INTEGR8_INVITER } from './support.js';

/**
 * A company's setup phase (P46): publishing it, and reopening it for setup.
 *
 * Only a full staff session, from the staff app, may use these: they are what
 * decides whether the developer MCP server can reach a real company, so the
 * server's own limited session must not be able to open a door for itself.
 * One exception, the owner's decision (0031): it may publish a company whose
 * demo has been ended, which closes a door and opens none.
 * Each one is written to the platform audit log and to the company's own.
 */

const INVITATION_TTL_SECONDS = 7 * 24 * 60 * 60;

const phaseSchema = z.object({
  tenantId: z.uuid(),
  phase: z.enum(['setup', 'demo', 'published']),
  publishedAt: z.string().nullable(),
  setupOpenUntil: z.string().nullable(),
});

function toPhase(tenant: Tenant): z.infer<typeof phaseSchema> {
  return {
    tenantId: tenant.id,
    phase: tenant.phase,
    publishedAt: isoOrNull(tenant.publishedAt),
    setupOpenUntil: isoOrNull(tenant.setupOpenUntil),
  };
}

async function realCompany(tenantId: string): Promise<Tenant> {
  const tenant = await getPlatformDataSource().tenants.findById(tenantId);
  if (tenant?.deletedAt !== null) {
    throw notFound(`No company with id ${tenantId}`);
  }
  if (tenant.isTest) {
    throw conflict(
      'test_company_never_published',
      'A test company is never published: the developer MCP server may always reach it.',
    );
  }
  return tenant;
}

async function companyLog(
  context: PlatformRequestContext,
  tenant: Tenant,
  action: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  await withTenant(toTenantId(tenant.id), (tx) =>
    tx.auditLog.append({
      actorKind: 'platform_user',
      actorId: context.platform.platformUserId,
      actorLabel: 'Integr8 staff',
      action,
      resourceType: 'tenant',
      resourceId: tenant.id,
      requestId: context.requestId,
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      metadata,
    }),
  );
}

export const publishCompanyRoute = defineRoute({
  method: 'post',
  path: '/v1/platform/companies/:tenantId/publish',
  operationId: 'publishCompany',
  summary: 'Finish a company’s setup and send its invitations',
  description:
    'Ends the setup phase (P46): the developer MCP server can no longer reach the company, including with a grant it already holds, and every invitation made while it was in setup is issued again (a new link, valid for seven days) and emailed. Refused with 409 `company_app_not_built` until the company’s own desktop app exists (P42), 409 `already_published` when it is published already, 409 `test_company_never_published` for a test company, 409 `company_in_demo` while a demo runs (end it first), and 409 `no_owner_added` when no owner has been added. The developer MCP server’s limited session may publish only a company whose demo has been ended.',
  tags: ['platform'],
  security: 'platform',
  platformScopes: ['full', 'test_companies'],
  params: z.object({ tenantId: z.uuid() }),
  query: noSchema,
  body: z.object({ note: z.string().max(500).optional() }),
  responses: {
    200: {
      description: 'Published; what was sent.',
      schema: phaseSchema.extend({
        invitations: z.array(
          z.object({
            id: z.uuid(),
            email: z.string(),
            role: z.string(),
            emailed: z.boolean(),
            emailProblem: z.string().nullable(),
          }),
        ),
      }),
    },
    404: { description: 'No such company.' },
    409: {
      description:
        '`already_published`, `test_company_never_published`, `company_in_demo`, `no_owner_added` or `company_app_not_built`.',
    },
  },
  handler: async ({ params, body }, context) => {
    if (context.platform.scope === 'test_companies') {
      const company = await getPlatformDataSource().tenants.findById(params.tenantId);
      if (company?.phase !== 'setup' || company.demoEndedAt === null) {
        throw await sessionScopeRefusal(
          context,
          { method: 'post', path: '/v1/platform/companies/:tenantId/publish' },
          'route',
          params.tenantId,
        );
      }
    }
    const tenant = await realCompany(params.tenantId);
    if (tenant.phase === 'published') {
      throw conflict('already_published', 'This company is published already.');
    }
    if (tenant.phase === 'demo') {
      throw conflict('company_in_demo', 'This company is in a demo. End the demo first.');
    }
    // A company can be made with no owner named (0031); it cannot be used without one.
    const hasOwner = await withTenant(
      toTenantId(tenant.id),
      async (tx) =>
        (await tx.invitations.listPending()).some((invitation) => invitation.role === 'owner') ||
        (await tx.tenantUsers.list()).some(
          (member) => member.role === 'owner' && member.status === 'active',
        ),
    );
    if (!hasOwner) {
      throw conflict('no_owner_added', 'Add the company’s owner before publishing it.');
    }
    // Its people are invited now, so they need an app to sign in to.
    await assertCompanyAppReadyFor(tenant.id, context.services.appReleases);

    const published = await getPlatformDataSource().tenants.publish(tenant.id);
    if (published === undefined) {
      throw conflict('already_published', 'This company is published already.');
    }

    // Each held invitation gets a fresh token: the old ones were never sent,
    // and they may have run out while the company was being set up.
    const tenantId = toTenantId(tenant.id);
    const staffId = toUserId(context.platform.platformUserId);
    const reissued = await withTenant(tenantId, async (tx) => {
      const made = [];
      for (const pending of await tx.invitations.listPending()) {
        await tx.invitations.revoke(pending.id, staffId);
        const secret = mintInvitationToken(tenantId);
        const invitation = await tx.invitations.create({
          email: pending.email,
          role: pending.role,
          invitedByUserId: staffId,
          tokenHash: secret.hash,
          expiresAt: new Date(Date.now() + INVITATION_TTL_SECONDS * 1000),
        });
        made.push({ invitation, token: secret.token });
      }
      return made;
    });

    const invitations = [];
    for (const { invitation, token } of reissued) {
      const delivery = await deliverInvitation({
        sender: context.services.email,
        config: context.config,
        logger: context.logger,
        tenantId,
        email: invitation.email,
        token,
        invitedBy: INTEGR8_INVITER,
        expiresAt: invitation.expiresAt,
      });
      invitations.push({
        id: invitation.id,
        email: invitation.email,
        role: invitation.role,
        emailed: delivery.sent,
        emailProblem: delivery.problem,
      });
    }

    const metadata = {
      invitations: invitations.length,
      emailed: invitations.filter((item) => item.emailed).length,
      ...(body.note === undefined ? {} : { note: body.note }),
    };
    await recordPlatformAction(context, {
      action: 'tenant.published',
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      targetKind: 'tenant',
      targetId: tenant.id,
      metadata,
    });
    await companyLog(context, published, 'tenant.published', metadata);

    return { status: 200, body: { ...toPhase(published), invitations } };
  },
});

export const reopenCompanySetupRoute = defineRoute({
  method: 'post',
  path: '/v1/platform/companies/:tenantId/setup/reopen',
  operationId: 'reopenCompanySetup',
  summary: 'Let the developer MCP server set up a published company again, for a while',
  description:
    'P46 D3: until `hours` from now (1 to 24, 8 by default) a staff session limited to test companies and companies in setup may reach this published company again, but only its setup routes: settings, branding, roles, job types, qualifications, deadline rules, forms and their PDF templates; never its customers, jobs, submissions, money, stock, assets, HR, documents, members or audit log. Reopening one that is open already moves the end. A reason is required. Full staff session only.',
  tags: ['platform'],
  security: 'platform',
  params: z.object({ tenantId: z.uuid() }),
  query: noSchema,
  body: z.object({
    reason: z.string().trim().min(10).max(500),
    hours: z.number().int().min(1).max(MAX_REOPEN_HOURS).default(DEFAULT_REOPEN_HOURS),
  }),
  responses: {
    200: { description: 'Open for setup until `setupOpenUntil`.', schema: phaseSchema },
    404: { description: 'No such company.' },
    409: {
      description: '`still_in_setup` (it is open already) or `test_company_never_published`.',
    },
  },
  handler: async ({ params, body }, context) => {
    const tenant = await realCompany(params.tenantId);
    if (tenant.phase !== 'published') {
      throw conflict('still_in_setup', 'This company is still in setup, so it is open already.');
    }
    const until = new Date(Date.now() + body.hours * 60 * 60 * 1000);
    const reopened = await getPlatformDataSource().tenants.setSetupOpenUntil(tenant.id, until);
    if (reopened === undefined) {
      throw notFound(`No company with id ${params.tenantId}`);
    }

    const metadata = { until: iso(until), hours: body.hours, reason: body.reason };
    await recordPlatformAction(context, {
      action: 'tenant.setup_reopened',
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      targetKind: 'tenant',
      targetId: tenant.id,
      reason: body.reason,
      metadata,
    });
    await companyLog(context, reopened, 'tenant.setup_reopened', metadata);

    return { status: 200, body: toPhase(reopened) };
  },
});

export const closeCompanySetupRoute = defineRoute({
  method: 'post',
  path: '/v1/platform/companies/:tenantId/setup/close',
  operationId: 'closeCompanySetup',
  summary: 'End a reopened setup now',
  description:
    'P46: the developer MCP server can no longer reach this published company, before its reopen would have ended. Closing one that is not open does nothing. Full staff session only.',
  tags: ['platform'],
  security: 'platform',
  params: z.object({ tenantId: z.uuid() }),
  query: noSchema,
  body: noSchema,
  responses: {
    200: { description: 'Closed.', schema: phaseSchema },
    404: { description: 'No such company.' },
    409: { description: '`still_in_setup` or `test_company_never_published`.' },
  },
  handler: async ({ params }, context) => {
    const tenant = await realCompany(params.tenantId);
    if (tenant.phase !== 'published') {
      throw conflict('still_in_setup', 'This company is still in setup: publish it instead.');
    }
    if (tenant.setupOpenUntil === null) {
      return { status: 200, body: toPhase(tenant) };
    }
    const closed = await getPlatformDataSource().tenants.setSetupOpenUntil(tenant.id, null);
    if (closed === undefined) {
      throw notFound(`No company with id ${params.tenantId}`);
    }

    const metadata = { wasOpenUntil: iso(tenant.setupOpenUntil) };
    await recordPlatformAction(context, {
      action: 'tenant.setup_closed',
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      targetKind: 'tenant',
      targetId: tenant.id,
      metadata,
    });
    await companyLog(context, closed, 'tenant.setup_closed', metadata);

    return { status: 200, body: toPhase(closed) };
  },
});

export const platformSetupPhaseRoutes = [
  publishCompanyRoute,
  reopenCompanySetupRoute,
  closeCompanySetupRoute,
];
