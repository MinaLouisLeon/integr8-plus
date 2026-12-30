import { shownTabs, toPlatformUserId, toTenantId } from '@integr8/core';
import {
  getPlatformDataSource,
  PHONE_DISTRIBUTIONS,
  type PhoneDistribution,
  PLAY_TRACKS,
  type PlayTrack,
  PLAN_KEY_PATTERN,
  type TenantSummary,
  withTenant,
} from '@integr8/db';
import { z } from 'zod';
import { conflict, notFound, unprocessable } from '../../../http/errors.js';
import { documentLinkPatternProblem, isLocalWebAddress } from '../../../documents/render.js';
import { applyTabChoice, assertKnownTabs } from '../../../platform/company-tabs.js';
import { defineRoute, noSchema, type PlatformRequestContext } from '../../../http/routes.js';
import { sessionScopeRefusal } from '../../../http/session-scope.js';
import { forgetTenantStatus } from '../../../http/suspension.js';
import { onboardCompany } from '../../../platform/onboarding.js';
import { setupReach } from '../../../platform/setup-phase.js';
import { assertCompanyAppReady, companyAppReadiness } from '../../../platform/company-app-gate.js';
import { iso, isoOrNull } from '../schemas.js';
import { deliverInvitation } from '../../../email/deliver.js';
import { acceptInvitationUrl } from '../../../email/links.js';
import { INTEGR8_INVITER } from './support.js';
import { recordPlatformAction } from './audit.js';
import {
  appBuildSchema,
  companySettingsChangeSchema,
  type companySettingsSchema,
  companyDetailSchema,
  companySummarySchema,
  onboardResponseSchema,
  planSchema,
  platformListSchema,
} from './schemas.js';

/**
 * The company directory, and what you can do to a company from it (P15).
 *
 * The whole point of P15 is that running the business needs no terminal, so
 * every one of these replaces something that used to be a psql session or a
 * Cloudflare dashboard: onboarding, suspending, changing a plan, scheduling a
 * deletion. Each writes to the platform audit log first-class, because these
 * are the actions somebody will one day need to account for.
 */

/**
 * https, bounded; the phone app hands it to a web view. `http://localhost` or
 * `http://127.0.0.1` passes the schema too, but only a test company may keep
 * one (P43: the website being built on the developer's machine); the handlers
 * refuse it for every other company (422 `website_url_local_only`).
 */
const websiteUrlSchema = z
  .string()
  .max(2048)
  .regex(/^(https:\/\/\S+|http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?([/?#]\S*)?)$/u);

function refuseLocalWebsite(websiteUrl: string | null | undefined, isTest: boolean): void {
  if (!isTest && typeof websiteUrl === 'string' && isLocalWebAddress(websiteUrl)) {
    throw unprocessable(
      'website_url_local_only',
      'Only a test company may use a website on this machine (localhost).',
      [{ field: 'body.websiteUrl', code: 'website_url_local_only', message: websiteUrl }],
    );
  }
}

/**
 * What a staff session limited to test companies may change on a company's
 * settings (P43): its website and document links, for the developer MCP
 * server's website work. Apps and the assistant stay the dashboard's.
 */
const TEST_SESSION_SETTINGS = new Set(['websiteUrl', 'documentLinkPattern']);

/**
 * And on a real company in setup, or reopened for it (P46): the assistant's
 * switches as well. How its phone app is published stays the staff app's,
 * since it starts store reviews.
 */
const SETUP_SESSION_SETTINGS = new Set([
  ...TEST_SESSION_SETTINGS,
  'aiDesktopEnabled',
  'aiMobileEnabled',
]);

/**
 * And only while a real company is still in setup, never once it is published
 * (even reopened): switching its apps on, which starts their first build (P47
 * D2). The onboarding tool asks the person before it does.
 */
const IN_SETUP_SESSION_SETTINGS = new Set([...SETUP_SESSION_SETTINGS, 'appsEnabled']);

export const listCompaniesRoute = defineRoute({
  method: 'get',
  path: '/v1/platform/companies',
  operationId: 'listCompanies',
  summary: 'Every company on the platform',
  description:
    'Status, plan, seats, storage used, when they joined and when anybody last did anything. One query with correlated sub-selects rather than a fan-out per company: the directory is the first screen and it has to stay fast as the list grows.',
  tags: ['platform'],
  security: 'platform',
  platformScopes: ['full', 'test_companies'],
  params: noSchema,
  query: z.object({
    /** Cancelled companies are hidden unless asked for. */
    includeCancelled: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    search: z.string().max(200).optional(),
    /** `true`: test companies only; `false`: real companies only (P38). */
    test: z.enum(['true', 'false']).optional(),
  }),
  body: noSchema,
  responses: {
    200: { description: 'The directory.', schema: platformListSchema(companySummarySchema) },
  },
  handler: async ({ query }, context) => {
    const platform = getPlatformDataSource();
    // A session limited to test companies sees nothing else, whatever it
    // asks, except the real companies still in setup or reopened for it (P46).
    const limited = context.platform.scope === 'test_companies';
    const now = new Date();
    const companies = (await platform.tenants.directory({ includeDeleted: query.includeCancelled }))
      .filter((company) => !limited || setupReach(company, now) !== 'none')
      .filter((company) =>
        query.test === 'true' ? company.isTest : query.test === 'false' ? !company.isTest : true,
      );
    const scheduled = await pendingPurges();

    const needle = query.search?.trim().toLowerCase();
    const matching =
      needle === undefined || needle === ''
        ? companies
        : companies.filter(
            (company) =>
              company.name.toLowerCase().includes(needle) ||
              company.slug.toLowerCase().includes(needle),
          );

    return {
      status: 200,
      body: { items: matching.map((company) => toSummary(company, scheduled)) },
    };
  },
});

export const getCompanyRoute = defineRoute({
  method: 'get',
  path: '/v1/platform/companies/:tenantId',
  operationId: 'getCompany',
  summary: 'One company, with its activity and flags',
  tags: ['platform'],
  security: 'platform',
  platformScopes: ['full', 'test_companies'],
  params: z.object({ tenantId: z.uuid() }),
  query: noSchema,
  body: noSchema,
  responses: {
    200: { description: 'The company.', schema: companyDetailSchema },
    404: { description: 'No such company.' },
  },
  handler: async ({ params }, context) => {
    const platform = getPlatformDataSource();
    const summary = (await platform.tenants.directory({ includeDeleted: true })).find(
      (company) => company.id === params.tenantId,
    );
    if (summary === undefined) {
      throw notFound(`No company with id ${params.tenantId}`);
    }

    const scheduled = await pendingPurges();
    const flags = await platform.settings.flagsFor(params.tenantId);

    const members = await withTenant(toTenantId(params.tenantId), (tx) => tx.tenantUsers.list());
    const owners = members.filter((member) => member.role === 'owner' || member.role === 'admin');
    const roleCounts: Record<string, number> = {};
    for (const member of members) {
      if (member.status === 'active') {
        roleCounts[member.role] = (roleCounts[member.role] ?? 0) + 1;
      }
    }
    const invitations = await withTenant(toTenantId(params.tenantId), (tx) =>
      tx.invitations.listPending(),
    );
    const reviewer = await withTenant(toTenantId(params.tenantId), (tx) =>
      tx.tenantUsers.findStoreReviewer(),
    );
    const now = Date.now();

    const subscription = await platform.billing.find(params.tenantId);
    const tenant = await platform.tenants.findById(params.tenantId);
    const settings = await withTenant(toTenantId(params.tenantId), (tx) => tx.settings.get());
    // A session limited to test companies reaching a live company sees its
    // setup, never its people: no addresses, only how many hold each role.
    const withoutPeople =
      context.platform.scope === 'test_companies' &&
      ['live', 'demo'].includes(setupReach(tenant, new Date()));

    const companyApp = await companyAppReadiness(
      { slug: summary.slug, isTest: summary.isTest, appsEnabled: settings.appsEnabled },
      context.services.appReleases,
    );

    return {
      status: 200,
      body: {
        ...toSummary(summary, scheduled),
        settings: toCompanySettings(settings, flags),
        companyApp,
        invitations: (withoutPeople ? [] : invitations).map((invitation) => ({
          id: invitation.id,
          email: invitation.email,
          role: invitation.role,
          createdAt: iso(invitation.createdAt),
          expiresAt: iso(invitation.expiresAt),
          expired: invitation.expiresAt.getTime() <= now,
        })),
        activity: await platform.tenants.monthlyActivity(params.tenantId),
        billing:
          subscription === undefined
            ? null
            : {
                status: subscription.status,
                plan: subscription.plan,
                trialEndsAt: isoOrNull(subscription.trialEndsAt),
                readOnlySince: isoOrNull(tenant?.readOnlySince ?? null),
                readOnlyReason: tenant?.readOnlyReason ?? null,
              },
        featureFlags: flags,
        roleCounts,
        owners: (withoutPeople ? [] : owners).map((member) => ({
          userId: member.userId,
          email: member.email,
          role: member.role,
          status: member.status,
        })),
        storeReviewer:
          reviewer === undefined || withoutPeople
            ? null
            : {
                userId: reviewer.userId,
                email: reviewer.email,
                status: reviewer.status,
                createdAt: iso(reviewer.createdAt),
              },
      },
    };
  },
});

export const onboardCompanyRoute = defineRoute({
  method: 'post',
  path: '/v1/platform/companies',
  operationId: 'onboardCompany',
  summary: 'Onboard a company, end to end',
  description:
    'Creates the company, invites its owner and creates its R2 bucket in one call. It starts with no job types unless `jobTypes` names some. No manual database or Cloudflare step — that is the exit criterion this endpoint exists to meet.',
  tags: ['platform'],
  security: 'platform',
  // The developer MCP server may onboard a company too (P46): every company
  // made here starts in setup, which is all that session may reach.
  platformScopes: ['full', 'test_companies'],
  // Not `idempotent`: the dedupe table is tenant-scoped and a platform request
  // has no tenant to scope it to. The slug's unique index is what stops a
  // double submission creating two companies.
  params: noSchema,
  query: noSchema,
  body: z.object({
    slug: z
      .string()
      .min(2)
      .max(63)
      .regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/u, 'Lower case letters, digits and hyphens'),
    name: z.string().min(1).max(200),
    plan: z.string().regex(PLAN_KEY_PATTERN).default('trial'),
    /** Null means uncapped. */
    seats: z
      .number()
      .int()
      .min(1)
      .max(100_000)
      .nullable()
      .default(null)
      .describe(
        'The company’s own seat number. When set it replaces the plan’s, higher or lower; null uses the plan’s.',
      ),
    // A real address check, not just a length: the invitations table has one
    // too, and reaching it would mean a 500 after the company row committed.
    ownerEmail: z
      .email()
      .max(320)
      .optional()
      .describe(
        'Left out for a company shown as a demo first: its owner is added when the demo has ended, before it is published. A test company needs one.',
      ),
    /** The company's own website, https (a test company may use localhost). Its phone app opens on this page. */
    websiteUrl: websiteUrlSchema.nullable().optional(),
    /**
     * Which of the company's apps show the assistant (ADR-0001). Off everywhere
     * by default; the company's owner can change them later. They only narrow
     * what the plan or override grants.
     */
    aiChannels: z
      .object({ desktop: z.boolean(), mobile: z.boolean() })
      .default({ desktop: false, mobile: false }),
    /**
     * Email the owner's invitation now. Off by default: a company is usually
     * set up first (its forms, job types and look), and the invitation is sent
     * from the company's page once there is something to log in to. The link
     * is returned either way.
     */
    sendInvitation: z.boolean().default(false),
    /** The job types to make with the company; absent or empty makes none (a company starts with no job types). */
    jobTypes: z
      .array(
        z.object({
          name: z.string().min(1).max(120),
          code: z.string().min(1).max(32),
        }),
      )
      .max(50)
      .optional(),
    /**
     * The menu tabs the company sees (0075), by navigation key; absent shows
     * every tab its modules allow. Each module with tabs is switched on when
     * one of its tabs is listed and off when none is.
     */
    tabs: z.array(z.string().max(64)).max(200).optional(),
    /**
     * A test company (P38): left out of billing and totals, sends no real mail
     * or push, gets no app builds, and is the only kind the developer MCP
     * server may reach. Cannot be changed after the company is created.
     */
    isTest: z.boolean().default(false),
  }),
  responses: {
    201: { description: 'Onboarded.', schema: onboardResponseSchema },
    409: { description: 'That slug is taken.' },
    422: { description: 'There is no such plan (`unknown_plan`), or another field is refused.' },
  },
  handler: async ({ body }, context) => {
    const platform = getPlatformDataSource();
    if ((await platform.tenants.findBySlug(body.slug)) !== undefined) {
      throw conflict('slug_taken', `A company already uses the slug "${body.slug}"`);
    }
    await refuseUnknownPlan(body.plan);
    if (body.isTest && body.ownerEmail === undefined) {
      throw unprocessable('owner_email_required', 'A test company needs its owner’s email.', [
        { field: 'body.ownerEmail', code: 'owner_email_required', message: 'Missing.' },
      ]);
    }
    refuseLocalWebsite(body.websiteUrl, body.isTest);
    if (body.tabs !== undefined) {
      // Before anything is made, so a wrong key leaves no half-made company.
      assertKnownTabs(body.tabs);
    }
    // A real company starts in setup (P46): its owner's invitation is held
    // and sent when the company is published, whatever `sendInvitation` says.
    const sendNow = body.sendInvitation && body.isTest;
    if (sendNow) {
      // A new company's apps are off and unbuilt, so this refuses unless it is
      // a test company or the deployment reads no releases (P42).
      await assertCompanyAppReady(
        { slug: body.slug, isTest: body.isTest, appsEnabled: false },
        context.services.appReleases,
      );
    }

    const onboarded = await onboardCompany({
      slug: body.slug,
      name: body.name,
      plan: body.plan,
      seats: body.seats,
      ownerEmail: body.ownerEmail ?? null,
      websiteUrl: body.websiteUrl ?? null,
      aiChannels: body.aiChannels,
      isTest: body.isTest,
      phase: 'setup',
      ...(body.jobTypes === undefined ? {} : { jobTypes: body.jobTypes }),
      onboardedBy: toPlatformUserId(context.platform.platformUserId),
      // The platform path always invites: whoever is onboarding this company is
      // not the person who will own it. With no address there is nobody to
      // invite yet (0031).
      ownerAccess: { kind: body.ownerEmail === undefined ? 'later' : 'invitation' },
      invitationTtlSeconds: INVITATION_TTL_SECONDS,
      media: context.services.media,
    });

    const tabs =
      body.tabs === undefined
        ? null
        : await applyTabChoice(onboarded.tenant.id, body.tabs, context.platform.platformUserId);

    await recordPlatformAction(context, {
      action: 'tenant.onboarded',
      tenantId: onboarded.tenant.id,
      tenantSlug: onboarded.tenant.slug,
      targetKind: 'tenant',
      targetId: onboarded.tenant.id,
      metadata: {
        plan: body.plan,
        seats: body.seats,
        ownerEmail: body.ownerEmail ?? null,
        aiChannels: body.aiChannels,
        isTest: body.isTest,
        phase: 'setup',
        ...(context.platform.scope === 'test_companies' ? { fromLimitedSession: true } : {}),
        jobTypes: onboarded.jobTypes,
        bucket: onboarded.storage.bucket,
        storageError: onboarded.storage.error,
        ...(tabs === null ? {} : { hiddenSections: tabs.hidden, modules: tabs.modules }),
      },
    });

    const summary = (await platform.tenants.directory({ includeDeleted: true })).find(
      (company) => company.id === onboarded.tenant.id,
    );

    // Sent now only when asked: usually the company is set up first and the
    // invitation goes from its page when there is something to log in to.
    // No link for a company in setup: the invitation is held until it is published.
    const ready =
      body.isTest &&
      (await companyAppReadiness(
        { slug: onboarded.tenant.slug, isTest: body.isTest, appsEnabled: false },
        context.services.appReleases,
      )) === 'ready';
    const delivery =
      sendNow && onboarded.invitation !== null
        ? await deliverInvitation({
            sender: context.services.email,
            config: context.config,
            logger: context.logger,
            tenantId: onboarded.tenant.id,
            email: onboarded.invitation.email,
            token: onboarded.invitation.token,
            invitedBy: INTEGR8_INVITER,
            expiresAt: onboarded.invitation.expiresAt,
          })
        : { sent: false, problem: null };

    return {
      status: 201,
      body: {
        company: toSummary(summary ?? fallbackSummary(onboarded.tenant), new Map()),
        ownerInvitation:
          onboarded.invitation === null
            ? null
            : {
                id: onboarded.invitation.id,
                email: onboarded.invitation.email,
                expiresAt: iso(onboarded.invitation.expiresAt),
                // The token itself, once, so the dashboard can show a link to send by
                // hand. It is never logged and never stored in plaintext.
                acceptUrl: ready
                  ? acceptInvitationUrl(context.config.WEB_APP_URL, onboarded.invitation.token)
                  : null,
                emailed: delivery.sent,
                emailProblem: delivery.problem,
              },
        storage: { bucket: onboarded.storage.bucket ?? '', created: onboarded.storage.created },
      },
    };
  },
});

export const suspendCompanyRoute = defineRoute({
  method: 'post',
  path: '/v1/platform/companies/:tenantId/suspend',
  operationId: 'suspendCompany',
  summary: 'Stop serving this company',
  description:
    'Every request from every one of their apps is refused, reads included, with the reason. Not read-only: a suspension is a commercial event, and half-working software is worse to be on the end of than software that says plainly it has stopped.',
  tags: ['platform'],
  security: 'platform',
  params: z.object({ tenantId: z.uuid() }),
  query: noSchema,
  body: z.object({ reason: z.string().min(5).max(500) }),
  responses: {
    200: { description: 'Suspended.', schema: companySummarySchema },
    404: { description: 'No such company.' },
  },
  handler: async ({ params, body }, context) => {
    const platform = getPlatformDataSource();
    const tenant = await platform.tenants.suspend(params.tenantId, body.reason);
    if (tenant === undefined) {
      throw notFound(`No company with id ${params.tenantId}`);
    }

    forgetTenantStatus(tenant.id);
    await recordPlatformAction(context, {
      action: 'tenant.suspended',
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      targetKind: 'tenant',
      targetId: tenant.id,
      reason: body.reason,
    });

    return { status: 200, body: await summaryOf(tenant.id) };
  },
});

export const reactivateCompanyRoute = defineRoute({
  method: 'post',
  path: '/v1/platform/companies/:tenantId/reactivate',
  operationId: 'reactivateCompany',
  summary: 'Start serving this company again',
  tags: ['platform'],
  security: 'platform',
  params: z.object({ tenantId: z.uuid() }),
  query: noSchema,
  body: noSchema,
  responses: {
    200: { description: 'Reactivated.', schema: companySummarySchema },
    404: { description: 'No such company.' },
  },
  handler: async ({ params }, context) => {
    const tenant = await getPlatformDataSource().tenants.reactivate(params.tenantId);
    if (tenant === undefined) {
      throw notFound(`No company with id ${params.tenantId}`);
    }

    forgetTenantStatus(tenant.id);
    await recordPlatformAction(context, {
      action: 'tenant.reactivated',
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      targetKind: 'tenant',
      targetId: tenant.id,
    });

    return { status: 200, body: await summaryOf(tenant.id) };
  },
});

export const setCompanyPlanRoute = defineRoute({
  method: 'patch',
  path: '/v1/platform/companies/:tenantId/plan',
  operationId: 'setCompanyPlan',
  summary: 'Change a company’s plan or seat count',
  description:
    'Sets the plan the API enforces and the plan the company’s people see on its billing screen. Integr8 invoices every company directly (P42), so the subscription becomes active on that plan with no trial.',
  tags: ['platform'],
  security: 'platform',
  params: z.object({ tenantId: z.uuid() }),
  query: noSchema,
  body: z.object({
    plan: planSchema,
    seats: z
      .number()
      .int()
      .min(1)
      .max(100_000)
      .nullable()
      .describe(
        'The company’s own seat number. When set it replaces the plan’s, higher or lower; null uses the plan’s.',
      ),
  }),
  responses: {
    200: { description: 'Changed.', schema: companySummarySchema },
    404: { description: 'No such company.' },
    422: { description: 'There is no such plan (`unknown_plan`).' },
  },
  handler: async ({ params, body }, context) => {
    const platform = getPlatformDataSource();
    await refuseUnknownPlan(body.plan);
    const tenant = await platform.tenants.setPlan(params.tenantId, {
      plan: body.plan,
      seats: body.seats,
    });
    if (tenant === undefined) {
      throw notFound(`No company with id ${params.tenantId}`);
    }

    // The subscription row is what `/v1/billing/subscription` shows the
    // company, so it has to agree with the plan just set.
    const subscription = await platform.billing.find(tenant.id);
    if (subscription === undefined) {
      await platform.billing.start({
        tenantId: tenant.id,
        plan: body.plan,
        trialEndsAt: null,
        status: 'active',
      });
    } else {
      await platform.billing.update(tenant.id, {
        plan: body.plan,
        status: 'active',
        trialEndsAt: null,
      });
    }

    // The plan decides the storage allowance (P16), and the door-check caches
    // the company row that carries it. Clearing it here means the admin who
    // just moved somebody onto a bigger plan sees uploads accepted at once
    // rather than a minute later.
    forgetTenantStatus(tenant.id);

    await recordPlatformAction(context, {
      action: 'tenant.plan_changed',
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      targetKind: 'tenant',
      targetId: tenant.id,
      metadata: { plan: body.plan, seats: body.seats },
    });

    return { status: 200, body: await summaryOf(tenant.id) };
  },
});

export const updateCompanySettingsRoute = defineRoute({
  method: 'patch',
  path: '/v1/platform/companies/:tenantId/settings',
  operationId: 'updateCompanySettings',
  summary: 'Change a company’s website, its document links, or whether its own apps are built',
  description:
    'The branding facts the dashboard owns, and how its phone app is published (0023): `phoneDistribution` `apk` (an APK Integr8 staff send) or `stores` (the company’s own Google Play and App Store accounts, which the release pipeline then submits to), `playTrack` `internal` or `production`, and `appStoreId`, the App Store app record’s number (6 to 12 digits); a test company cannot publish to stores (409 `test_company_no_apps`). `documentLinkPattern` (0075) points the company’s document links at its own website: an https address with `{code}` in it, on the registered website’s host or one under it (422 `document_link_invalid`, `document_link_needs_website`, `document_link_other_site`); a test company may also use `http://localhost` or `http://127.0.0.1` for both (P43), any other company gets 422 `website_url_local_only` or `document_link_invalid`. A staff session limited to test companies may change only `websiteUrl` and `documentLinkPattern` on a test company, also the assistant switches on a real company in setup, reopened or live, and also `appsEnabled` on a real company still in setup (P47; 403 `session_scope` otherwise). Null makes links use `<websiteUrl>/documents/<code>`; codes already printed keep the address they were printed with. A live company (published, not reopened) is the same as a reopened one for that session: the assistant switches, the website and the document link address, never its apps. The rest of the look — logo, icon, colours, theme — is set from the desktop app while acting as the company, where it can be previewed. Switching `appsEnabled` on puts the company in the list the release pipeline builds for and, when the deployment can start builds (`APP_BUILDS=github`), starts its first build at once; `appBuild` says how that went, and is null when this change did not switch apps on.',
  tags: ['platform'],
  security: 'platform',
  platformScopes: ['full', 'test_companies'],
  params: z.object({ tenantId: z.uuid() }),
  query: noSchema,
  body: z.object({
    websiteUrl: websiteUrlSchema.nullable().optional(),
    appsEnabled: z.boolean().optional(),
    aiDesktopEnabled: z.boolean().optional(),
    aiMobileEnabled: z.boolean().optional(),
    documentLinkPattern: z.string().trim().max(500).nullable().optional(),
    phoneDistribution: z.enum(PHONE_DISTRIBUTIONS).optional(),
    playTrack: z.enum(PLAY_TRACKS).optional(),
    appStoreId: z
      .string()
      .trim()
      .regex(/^[0-9]{6,12}$/u)
      .nullable()
      .optional(),
  }),
  responses: {
    200: { description: 'Changed.', schema: companySettingsChangeSchema },
    404: { description: 'No such company.' },
    403: {
      description:
        'A staff session limited to test companies changing anything but the website and document links (`session_scope`).',
    },
    409: { description: '`test_company_no_apps`: a test company cannot switch its apps on.' },
    422: { description: 'A website or document link address that cannot be used.' },
  },
  handler: async ({ params, body }, context) => {
    const platform = getPlatformDataSource();
    const tenant = await platform.tenants.findById(params.tenantId);
    if (tenant?.deletedAt !== null) {
      throw notFound(`No company with id ${params.tenantId}`);
    }
    if (context.platform.scope === 'test_companies') {
      const open = tenant.isTest
        ? TEST_SESSION_SETTINGS
        : tenant.phase === 'setup'
          ? IN_SETUP_SESSION_SETTINGS
          : SETUP_SESSION_SETTINGS;
      const other = Object.keys(body).filter((field) => !open.has(field));
      if (other.length > 0) {
        throw await sessionScopeRefusal(
          context,
          { method: 'patch', path: '/v1/platform/companies/:tenantId/settings' },
          'field',
          tenant.id,
          other.join(', '),
        );
      }
    }
    refuseLocalWebsite(body.websiteUrl, tenant.isTest);
    if (tenant.isTest && (body.appsEnabled === true || body.phoneDistribution === 'stores')) {
      throw conflict('test_company_no_apps', 'A test company has no phone or desktop apps.');
    }

    const { before, settings } = await withTenant(toTenantId(tenant.id), async (tx) => {
      const current = await tx.settings.get();
      const pattern = body.documentLinkPattern === '' ? null : body.documentLinkPattern;
      // Checked against the website as it will be after this change, so both
      // can be set together, and a website change that strands the address is refused.
      const website = body.websiteUrl === undefined ? current.websiteUrl : body.websiteUrl;
      const checked = pattern === undefined ? current.documentLinkPattern : pattern;
      if (checked !== null) {
        const problem = documentLinkPatternProblem(checked, website, tenant.isTest);
        if (problem !== null) {
          throw unprocessable(problem, DOCUMENT_LINK_PROBLEMS[problem], [
            { field: 'body.documentLinkPattern', code: problem, message: checked },
          ]);
        }
      }
      return {
        before: current.appsEnabled,
        settings: await tx.settings.update({ ...body, documentLinkPattern: pattern }),
      };
    });

    await recordPlatformAction(context, {
      action: 'tenant.settings_changed',
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      targetKind: 'tenant',
      targetId: tenant.id,
      metadata: { fields: Object.keys(body), appsEnabled: settings.appsEnabled },
    });

    // Newly switched on: a company waiting for its apps should not wait for
    // the next version release. Switching off, or saving with apps already
    // on, starts nothing; "Rebuild apps" is the way to ask again.
    const appBuild =
      !before && settings.appsEnabled ? await startAppBuild(context, tenant, 'apps_enabled') : null;

    const flags = await platform.settings.flagsFor(tenant.id);
    return { status: 200, body: { ...toCompanySettings(settings, flags), appBuild } };
  },
});

const DOCUMENT_LINK_PROBLEMS = {
  document_link_invalid:
    'The address must start with https://, have {code} in its path or query, and be at most 500 characters.',
  document_link_needs_website:
    'Register the company’s website first: document links may only point to it.',
  document_link_other_site: 'The address must be on the company’s registered website.',
} as const;

export const setCompanyTabsRoute = defineRoute({
  method: 'put',
  path: '/v1/platform/companies/:tenantId/tabs',
  operationId: 'setCompanyTabs',
  summary: 'Choose exactly which menu tabs a company sees',
  description:
    'Staff only (0075). `tabs` lists the tabs to show, by navigation key; every other switchable tab is hidden from the company’s web, desktop and phone apps, and its page says it is not available. A module with tabs follows them: on when any of its tabs is listed (with the module it is built on), off when none is, which is what stops its data on the server. The dashboard, the form builder, branding and the e-invoicing switch cannot be hidden. Recorded in the platform audit log.',
  tags: ['platform'],
  security: 'platform',
  // The developer MCP server chooses a company's tabs while it sets it up (P46).
  platformScopes: ['full', 'test_companies'],
  params: z.object({ tenantId: z.uuid() }),
  query: noSchema,
  body: z.object({ tabs: z.array(z.string().max(64)).max(200) }),
  responses: {
    200: {
      description: 'The company’s tabs and flags, as they now are.',
      schema: z.object({
        tabs: z.array(z.string()),
        hiddenSections: z.array(z.string()),
        flags: z.record(z.string(), z.boolean()),
      }),
    },
    404: { description: 'No such company.' },
    422: { description: 'A key that is not a switchable tab (`unknown_tab`).' },
  },
  handler: async ({ params, body }, context) => {
    const platform = getPlatformDataSource();
    const tenant = await platform.tenants.findById(params.tenantId);
    if (tenant?.deletedAt !== null) {
      throw notFound(`No company with id ${params.tenantId}`);
    }
    const applied = await applyTabChoice(tenant.id, body.tabs, context.platform.platformUserId);
    await recordPlatformAction(context, {
      action: 'tenant.tabs_changed',
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      targetKind: 'tenant',
      targetId: tenant.id,
      metadata: { hiddenSections: applied.hidden, modules: applied.modules },
    });
    return {
      status: 200,
      body: {
        tabs: applied.tabs,
        hiddenSections: applied.hidden,
        flags: await platform.settings.flagsFor(tenant.id),
      },
    };
  },
});

export const startCompanyAppBuildRoute = defineRoute({
  method: 'post',
  path: '/v1/platform/companies/:tenantId/app-builds',
  operationId: 'startCompanyAppBuild',
  summary: 'Build a company’s own apps again',
  description:
    'Starts the `build-company-apps.yml` workflow for this one company, at the version on the deployment’s build branch: its desktop installers and phone apps, as a new release. For a later version, or after its look changed. `not_configured` when this deployment cannot start builds (`APP_BUILDS=off`): run the workflow from GitHub Actions instead. Refused while the company’s apps are switched off. Open to the developer MCP server’s limited session only for a real company in setup (P47).',
  tags: ['platform'],
  security: 'platform',
  // P47: the developer MCP server's onboarding starts a company's build while
  // the company is in setup; a published one is refused by the scope check.
  platformScopes: ['full', 'test_companies'],
  params: z.object({ tenantId: z.uuid() }),
  query: noSchema,
  body: noSchema,
  responses: {
    200: { description: 'What came of asking GitHub.', schema: appBuildSchema },
    404: { description: 'No such company.' },
    409: {
      description:
        '`apps_not_enabled`: switch "Build apps" on first. `test_company_no_apps`: a test company has no apps.',
    },
  },
  handler: async ({ params }, context) => {
    const tenant = await getPlatformDataSource().tenants.findById(params.tenantId);
    if (tenant?.deletedAt !== null) {
      throw notFound(`No company with id ${params.tenantId}`);
    }
    if (tenant.isTest) {
      throw conflict('test_company_no_apps', 'A test company has no phone or desktop apps.');
    }
    const settings = await withTenant(toTenantId(tenant.id), (tx) => tx.settings.get());
    if (!settings.appsEnabled) {
      throw conflict(
        'apps_not_enabled',
        'This company’s apps are switched off. Switch "Build apps" on first.',
      );
    }
    return { status: 200, body: await startAppBuild(context, tenant, 'rebuild') };
  },
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Asks GitHub to build one company's apps, and writes what came of it to the
 * audit log, so "who started this build, and did it start" has an answer.
 */
async function startAppBuild(
  context: PlatformRequestContext,
  tenant: { id: string; slug: string },
  reason: 'apps_enabled' | 'rebuild',
): Promise<z.infer<typeof appBuildSchema>> {
  const result = await context.services.appBuilds.start(tenant.slug);
  const appBuild: z.infer<typeof appBuildSchema> = {
    status: result.status,
    runsUrl: result.status === 'started' ? result.runsUrl : null,
    runUrl: result.status === 'started' ? result.runUrl : null,
    message: result.status === 'failed' ? result.message : null,
  };
  await recordPlatformAction(context, {
    action: 'tenant.app_build_requested',
    tenantId: tenant.id,
    tenantSlug: tenant.slug,
    targetKind: 'tenant',
    targetId: tenant.id,
    metadata: {
      reason,
      status: appBuild.status,
      provider: context.services.appBuilds.provider,
      ...(appBuild.runUrl === null ? {} : { runUrl: appBuild.runUrl }),
      ...(appBuild.message === null ? {} : { message: appBuild.message }),
    },
  });
  return appBuild;
}

function toCompanySettings(
  settings: {
    logoMediaId: string | null;
    appIconMediaId: string | null;
    brandColour: string | null;
    shellColour: string | null;
    defaultTheme: 'light' | 'dark' | 'system';
    websiteUrl: string | null;
    appsEnabled: boolean;
    aiDesktopEnabled: boolean;
    aiMobileEnabled: boolean;
    showCompanyName: boolean;
    documentLinkPattern: string | null;
    hiddenNavSections: string[];
    phoneDistribution: PhoneDistribution;
    playTrack: PlayTrack;
    appStoreId: string | null;
  },
  flags: Readonly<Record<string, boolean>>,
): z.infer<typeof companySettingsSchema> {
  return {
    logoMediaId: settings.logoMediaId,
    appIconMediaId: settings.appIconMediaId,
    brandColour: settings.brandColour,
    shellColour: settings.shellColour,
    defaultTheme: settings.defaultTheme,
    websiteUrl: settings.websiteUrl,
    appsEnabled: settings.appsEnabled,
    aiDesktopEnabled: settings.aiDesktopEnabled,
    aiMobileEnabled: settings.aiMobileEnabled,
    showCompanyName: settings.showCompanyName,
    documentLinkPattern: settings.documentLinkPattern,
    hiddenSections: [...settings.hiddenNavSections],
    tabs: shownTabs(settings.hiddenNavSections, flags),
    phoneDistribution: settings.phoneDistribution,
    playTrack: settings.playTrack,
    appStoreId: settings.appStoreId,
  };
}

/** Long enough to survive a holiday, matching the tenant-side invitation TTL. */
const INVITATION_TTL_SECONDS = 7 * 24 * 60 * 60;

function toSummary(
  company: TenantSummary,
  scheduled: Map<string, Date>,
): z.infer<typeof companySummarySchema> {
  return {
    id: company.id,
    slug: company.slug,
    name: company.name,
    status: company.status,
    plan: company.plan,
    seats: company.seats,
    members: company.members,
    activeMembers: company.activeMembers,
    storageBytes: company.storageBytes,
    createdAt: iso(company.createdAt),
    lastActivityAt: isoOrNull(company.lastActivityAt),
    suspendedAt: isoOrNull(company.suspendedAt),
    suspendedReason: company.suspendedReason,
    deletionScheduledFor: isoOrNull(scheduled.get(company.id) ?? null),
    isTest: company.isTest,
    phase: company.phase,
    publishedAt: isoOrNull(company.publishedAt),
    setupOpenUntil: isoOrNull(company.setupOpenUntil),
    demoEndsAt: isoOrNull(company.demoEndsAt),
    demoEndedAt: isoOrNull(company.demoEndedAt),
  };
}

async function summaryOf(tenantId: string): Promise<z.infer<typeof companySummarySchema>> {
  const platform = getPlatformDataSource();
  const company = (await platform.tenants.directory({ includeDeleted: true })).find(
    (row) => row.id === tenantId,
  );
  if (company === undefined) {
    throw notFound(`No company with id ${tenantId}`);
  }
  return toSummary(company, await pendingPurges());
}

function fallbackSummary(tenant: {
  id: string;
  slug: string;
  name: string;
  status: TenantSummary['status'];
  plan: TenantSummary['plan'];
  seats: number | null;
  createdAt: Date;
  suspendedAt: Date | null;
  suspendedReason: string | null;
  isTest: boolean;
  phase: TenantSummary['phase'];
  publishedAt: Date | null;
  setupOpenUntil: Date | null;
  demoEndsAt: Date | null;
  demoEndedAt: Date | null;
}): TenantSummary {
  return {
    ...tenant,
    updatedAt: tenant.createdAt,
    onboardedBy: null,
    members: 0,
    activeMembers: 0,
    storageBytes: 0,
    lastActivityAt: null,
  } as TenantSummary;
}

/** Which companies have a purge scheduled, so the directory can say so. */
async function pendingPurges(): Promise<Map<string, Date>> {
  const deletions = await getPlatformDataSource().lifecycle.listDeletions();
  return new Map(
    deletions
      .filter((row) => row.cancelledAt === null && row.completedAt === null)
      .map((row) => [row.tenantId, row.purgeAfter]),
  );
}

export const platformCompanyRoutes = [
  listCompaniesRoute,
  onboardCompanyRoute,
  getCompanyRoute,
  suspendCompanyRoute,
  reactivateCompanyRoute,
  setCompanyPlanRoute,
  updateCompanySettingsRoute,
  setCompanyTabsRoute,
  startCompanyAppBuildRoute,
];

/** Plans are rows staff make (0026): a key that is not one is refused before anything is written. */
async function refuseUnknownPlan(plan: string): Promise<void> {
  if ((await getPlatformDataSource().metering.allowanceFor(plan)) === undefined) {
    throw unprocessable('unknown_plan', `There is no plan "${plan}"`);
  }
}
