import { ROLES, toPlatformUserId, toTenantId } from '@integr8/core';
import { withTenant } from '@integr8/db';
import { z } from 'zod';
import { defineRoute, noSchema } from '../../../http/routes.js';
import { makeTestTwin } from '../../../platform/test-twin.js';
import { type SentBack, sendSetupBack } from '../../../platform/test-twin-send-back.js';
import { recordPlatformAction } from './audit.js';

/**
 * Making a test twin of a company (P44, option A), from the staff app's
 * company page: a new test company with the company's setup and none of its
 * business, for the developer MCP server to build in. What is copied and why
 * is in `platform/test-twin.ts`.
 *
 * A full staff session only (no `platformScopes`): a session limited to test
 * companies is refused with 403 `session_scope`, because this reads a real
 * company. The reason is required and lands in the platform audit log, and
 * the real company's own audit log says a twin was made of it.
 */

const companyRefSchema = z.object({ id: z.uuid(), slug: z.string(), name: z.string() });

const testTwinSchema = z.object({
  source: companyRefSchema,
  twin: companyRefSchema,
  /**
   * The made-up people, one per built-in role and one per company role
   * (`companyRole` names it; null for a built-in one); none can sign in.
   */
  people: z.array(
    z.object({
      role: z.enum(ROLES),
      companyRole: z.string().nullable(),
      email: z.string(),
      userId: z.uuid(),
    }),
  ),
  copied: z.object({
    people: z.number().int(),
    roles: z.number().int(),
    qualificationTypes: z.number().int(),
    jobTypes: z.number().int(),
    deadlineRules: z.number().int(),
    expenseCategories: z.number().int(),
    ledgerAccounts: z.number().int(),
    forms: z.number().int(),
    publishedForms: z.number().int(),
    documentTemplates: z.number().int(),
    pictures: z.number().int(),
    modules: z.number().int(),
    droppedActions: z.number().int(),
  }),
  /**
   * Set when the twin's storage could not take the pictures: the logo, the app
   * icon and the PDF templates were left out, everything else was copied.
   */
  storageProblem: z.string().nullable(),
});

export const makeTestTwinRoute = defineRoute({
  method: 'post',
  path: '/v1/platform/companies/:tenantId/test-twin',
  operationId: 'makeTestTwin',
  summary: 'Make a test twin of a company',
  description:
    'Creates a new test company with this company’s setup and none of its business: settings and branding (logo and app icon copied), modules and tabs, company roles, qualification types, job types with their forms and required qualifications, deadline rules, expense categories, and every form that is not archived (its last published version published again, its draft kept) with its PDF templates and their pictures. With `chartOfAccounts`, the ledger’s chart of accounts and settings too, and expense categories keep their accounts. Never copied: people, customers, sites, jobs, submissions, documents, stock, money, journals, HR, payroll, contracts, website keys, the website address, e-invoicing settings, sign-in accounts. The twin gets one made-up member per built-in role and per company role (addresses under example.com, no sign-in), so the developer MCP server can act as each. Full staff session only; audited in the platform audit log and in both companies’ own logs.',
  tags: ['platform'],
  security: 'platform',
  params: z.object({ tenantId: z.uuid() }),
  query: noSchema,
  body: z.object({
    /** Why, for the audit logs: whose build this is for. */
    reason: z.string().trim().min(3).max(500),
    name: z.string().trim().min(1).max(200).optional(),
    /** Copy the ledger's chart of accounts and its settings too (no journals). */
    chartOfAccounts: z.boolean().optional(),
    slug: z
      .string()
      .min(2)
      .max(63)
      .regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/u, 'Lower case letters, digits and hyphens')
      .optional(),
  }),
  responses: {
    201: { description: 'The twin, and what was copied into it.', schema: testTwinSchema },
    403: { description: 'A staff session limited to test companies (`session_scope`).' },
    404: { description: 'No such company.' },
    409: {
      description:
        'The company is closed (`company_closed`), the slug is taken (`slug_taken`), or a picture its PDF templates use is gone from storage (`document_template_image_missing`).',
    },
  },
  handler: async ({ params, body }, context) => {
    const made = await makeTestTwin({
      sourceTenantId: params.tenantId,
      ...(body.name === undefined ? {} : { name: body.name }),
      ...(body.slug === undefined ? {} : { slug: body.slug }),
      ...(body.chartOfAccounts === undefined ? {} : { chartOfAccounts: body.chartOfAccounts }),
      by: toPlatformUserId(context.platform.platformUserId),
      media: context.services.media,
    });

    await recordPlatformAction(context, {
      action: 'tenant.test_twin_made',
      tenantId: made.source.id,
      tenantSlug: made.source.slug,
      targetKind: 'tenant',
      targetId: made.twin.id,
      reason: body.reason,
      metadata: {
        twinTenantId: made.twin.id,
        twinSlug: made.twin.slug,
        copied: made.counts,
        storageProblem: made.storageProblem,
      },
    });
    // The real company's own log says a copy of its setup was made, and by whom.
    await withTenant(toTenantId(made.source.id), (tx) =>
      tx.auditLog.append({
        actorKind: 'platform_user',
        actorId: context.platform.platformUserId,
        actorLabel: 'Integr8 staff',
        action: 'tenant.test_twin_made',
        resourceType: 'tenant',
        resourceId: made.source.id,
        requestId: context.requestId,
        ipAddress: context.ipAddress,
        userAgent: context.userAgent,
        metadata: { twinTenantId: made.twin.id, twinSlug: made.twin.slug, reason: body.reason },
      }),
    );

    const ref = (tenant: { id: string; slug: string; name: string }) => ({
      id: tenant.id,
      slug: tenant.slug,
      name: tenant.name,
    });
    return {
      status: 201,
      body: {
        source: ref(made.source),
        twin: ref(made.twin),
        people: made.people,
        copied: made.counts,
        storageProblem: made.storageProblem,
      },
    };
  },
});

const sendBackSchema = z.object({
  twin: companyRefSchema,
  /** The real company the twin was made from, which receives the setup. */
  source: companyRefSchema,
  /** False for the preview: nothing was changed. */
  applied: z.boolean(),
  changes: z.object({
    settings: z.array(z.string()),
    modules: z.array(z.object({ key: z.string(), enabled: z.boolean() })),
    roles: z.object({
      added: z.array(z.string()),
      updated: z.array(z.string()),
      /** Their base role differs, so they were left as they are. */
      skipped: z.array(z.string()),
    }),
    qualificationTypes: z.array(z.string()),
    jobTypes: z.object({ added: z.array(z.string()), updated: z.array(z.string()) }),
    deadlineRules: z.boolean(),
    expenseCategories: z.array(z.string()),
    ledgerAccounts: z.array(z.string()),
    forms: z.object({
      /** New forms, each with a draft. */
      added: z.array(z.string()),
      /** Forms the company has, each given a new draft. */
      drafted: z.array(z.string()),
    }),
    documentTemplates: z.array(z.string()),
    droppedActions: z.number().int(),
  }),
  storageProblem: z.string().nullable(),
});

function sendBackBody(sent: SentBack) {
  const ref = (tenant: { id: string; slug: string; name: string }) => ({
    id: tenant.id,
    slug: tenant.slug,
    name: tenant.name,
  });
  return {
    twin: ref(sent.twin),
    source: ref(sent.source),
    applied: sent.applied,
    changes: sent.plan,
    storageProblem: sent.storageProblem,
  };
}

const SEND_BACK_WHAT =
  'Adds and updates, never removes: settings and branding (not the currency, website or e-invoicing), modules, company roles by name, qualification types, expense categories, job types by code, deadline rules, ledger accounts by code (when both have a ledger), and forms by title, each arriving as a draft that is never published here, with PDF templates the form does not have yet.';

export const previewSendBackRoute = defineRoute({
  method: 'get',
  path: '/v1/platform/companies/:tenantId/test-twin/send-back',
  operationId: 'previewTestTwinSendBack',
  summary: 'What sending a test twin’s setup back would change',
  description: `The preview of sending this test twin’s setup back to the real company it was made from (P44, D5); nothing changes. ${SEND_BACK_WHAT} 409 \`not_a_twin\` for a company that is not a twin. Full staff session only.`,
  tags: ['platform'],
  security: 'platform',
  params: z.object({ tenantId: z.uuid() }),
  query: noSchema,
  body: noSchema,
  responses: {
    200: { description: 'What would change.', schema: sendBackSchema },
    403: { description: 'A staff session limited to test companies (`session_scope`).' },
    404: { description: 'No such company.' },
    409: {
      description:
        'Not a test twin (`not_a_twin`), or the real company is gone (`twin_source_gone`) or closed (`company_closed`).',
    },
  },
  handler: async ({ params }, context) => {
    const sent = await sendSetupBack({
      twinId: params.tenantId,
      by: toPlatformUserId(context.platform.platformUserId),
      media: context.services.media,
      dryRun: true,
    });
    return { status: 200, body: sendBackBody(sent) };
  },
});

export const sendBackRoute = defineRoute({
  method: 'post',
  path: '/v1/platform/companies/:tenantId/test-twin/send-back',
  operationId: 'sendTestTwinSetupBack',
  summary: 'Send a test twin’s setup back to its real company',
  description: `Sends this test twin’s whole setup back to the real company it was made from (P44, D5). ${SEND_BACK_WHAT} A reason is required; audited in the platform audit log and in both companies’ own logs. Full staff session only.`,
  tags: ['platform'],
  security: 'platform',
  params: z.object({ tenantId: z.uuid() }),
  query: noSchema,
  body: z.object({
    /** Why, for the audit logs. */
    reason: z.string().trim().min(3).max(500),
  }),
  responses: {
    200: { description: 'What changed.', schema: sendBackSchema },
    403: { description: 'A staff session limited to test companies (`session_scope`).' },
    404: { description: 'No such company.' },
    409: {
      description:
        'Not a test twin (`not_a_twin`), the real company is gone (`twin_source_gone`) or closed (`company_closed`), or a picture its PDF templates use is gone from storage (`document_template_image_missing`).',
    },
  },
  handler: async ({ params, body }, context) => {
    const sent = await sendSetupBack({
      twinId: params.tenantId,
      by: toPlatformUserId(context.platform.platformUserId),
      media: context.services.media,
      dryRun: false,
    });
    await recordPlatformAction(context, {
      action: 'tenant.test_twin_sent_back',
      tenantId: sent.source.id,
      tenantSlug: sent.source.slug,
      targetKind: 'tenant',
      targetId: sent.twin.id,
      reason: body.reason,
      metadata: {
        twinTenantId: sent.twin.id,
        changes: sent.plan,
        storageProblem: sent.storageProblem,
      },
    });
    for (const [tenantId, metadata] of [
      [sent.source.id, { twinTenantId: sent.twin.id, reason: body.reason }],
      [sent.twin.id, { sourceTenantId: sent.source.id, reason: body.reason }],
    ] as const) {
      await withTenant(toTenantId(tenantId), (tx) =>
        tx.auditLog.append({
          actorKind: 'platform_user',
          actorId: context.platform.platformUserId,
          actorLabel: 'Integr8 staff',
          action: 'tenant.test_twin_sent_back',
          resourceType: 'tenant',
          resourceId: tenantId,
          requestId: context.requestId,
          ipAddress: context.ipAddress,
          userAgent: context.userAgent,
          metadata,
        }),
      );
    }
    return { status: 200, body: sendBackBody(sent) };
  },
});

export const platformTestTwinRoutes = [makeTestTwinRoute, previewSendBackRoute, sendBackRoute];
