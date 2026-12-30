import { permissionsHeld, type Principal, type Role, roleSchema, toUserId } from '@integr8/core';
import { getPlatformDataSource, withTenant } from '@integr8/db';
import { z } from 'zod';
import { notFound } from '../../http/errors.js';
import { defineRoute, noSchema } from '../../http/routes.js';
import { assertSeatAvailable } from '../../billing/entitlements.js';
import { deliverInvitation } from '../../email/deliver.js';
import { planFor } from '../../http/suspension.js';
import { assertMayAssign } from './member-rules.js';
import {
  acceptedSchema,
  invitationSchema,
  invitationSummarySchema,
  iso,
  isoOrNull,
  listSchema,
  memberSchema,
  meSchema,
  revokedSchema,
  sessionSchema,
} from './schemas.js';
import { customRoleBody, customRoleNames, customRoleOf } from './roles.js';
import { assertCompanyAppReadyFor } from '../../platform/company-app-gate.js';
import { demoAnnouncement, refuseInDemo } from '../../platform/demo.js';
import { invitationsHeld } from '../../platform/setup-phase.js';

/**
 * Who I am, my devices, and the people in this company.
 *
 * The first real surface, and the one the exit criteria are demonstrated
 * against: `POST /v1/members/invitations` is a mutation with a durable effect,
 * which is what makes the idempotency claim testable rather than theoretical.
 */

export const meRoute = defineRoute({
  method: 'get',
  path: '/v1/me',
  operationId: 'getMe',
  summary: 'The signed-in person and what they may do',
  description:
    'Includes the resolved permission list so a client can hide what it would be refused. That is presentation, not a control: every request is checked again on arrival.',
  tags: ['workspace'],
  security: 'authenticated',
  params: noSchema,
  query: noSchema,
  body: noSchema,
  responses: {
    200: { description: 'The current principal.', schema: meSchema },
    404: { description: 'The membership behind this token no longer exists.' },
  },
  handler: async (_input, context) => {
    const { member, grants, customRole, features, settings } = await withTenant(
      context.principal.tenantId,
      async (tx) => ({
        member: await tx.tenantUsers.findByUserId(context.principal.userId),
        grants: await tx.memberGrants.forUser(context.principal.userId),
        customRole: await customRoleOf(tx, context.principal.userId),
        features: await tx.featureFlags.resolved(),
        settings: await tx.settings.get(),
      }),
    );

    // Integr8 staff acting as the company hold no membership: the seat is the
    // owner role on the platform user's own id. The answer is who they are, not
    // a 404, because the apps read this to paint the banner that says so.
    const seat =
      member !== undefined
        ? {
            userId: member.userId,
            email: member.email,
            displayName: member.displayName,
            role: member.role,
          }
        : await companySeat(context.principal);

    if (seat === undefined) {
      // The token is valid but the membership has gone — removed while this
      // access token was still in its fifteen minutes.
      throw notFound('This membership no longer exists.');
    }

    const tenant = await getPlatformDataSource().tenants.findById(context.principal.tenantId);

    return {
      status: 200,
      body: {
        userId: seat.userId,
        tenantId: context.principal.tenantId,
        email: seat.email,
        displayName: seat.displayName,
        role: seat.role,
        grants: member === undefined ? [] : grants,
        customRole:
          member === undefined || customRole === undefined
            ? null
            : { id: customRole.id, name: customRole.name },
        // What this seat may do now, not the role's ceiling: form and job-type
        // management are held only while Integr8 staff sit in the seat. Read
        // from the membership and its grants, as the next token will carry.
        permissions: permissionsHeld({
          role: seat.role,
          grants: member === undefined ? [] : grants,
          customRole: member === undefined ? undefined : customRole,
          impersonatedBy: context.principal.impersonatedBy,
        }),
        company: await companyBrand(context.principal.tenantId, settings),
        features,
        announcements: [
          // Says it is a demo on every screen of the desktop and phone apps (0031).
          ...(tenant === undefined ? [] : demoAnnouncement(tenant, settings.timezone)),
          ...(
            await getPlatformDataSource().settings.announcementsFor(context.principal.tenantId)
          ).map((announcement) => ({
            id: announcement.id,
            severity: announcement.severity,
            message: announcement.message,
            dismissible: announcement.dismissible,
            startsAt: announcement.startsAt.toISOString(),
            endsAt: announcement.endsAt?.toISOString() ?? null,
          })),
        ],
        ...(context.principal.impersonatedBy === undefined
          ? {}
          : {
              impersonatedBy: {
                platformUserId: context.principal.impersonatedBy.pid,
                grantId: context.principal.impersonatedBy.gid,
              },
            }),
      },
    };
  },
});

/** The brand the apps wear, from the company row and its settings. */
async function companyBrand(
  tenantId: string,
  settings: {
    logoMediaId: string | null;
    appIconMediaId: string | null;
    brandColour: string | null;
    shellColour: string | null;
    defaultTheme: 'light' | 'dark' | 'system';
    websiteUrl: string | null;
    showCompanyName: boolean;
    hiddenNavSections: readonly string[];
  },
) {
  const tenant = await getPlatformDataSource().tenants.findById(tenantId);
  return {
    name: tenant?.name ?? '',
    slug: tenant?.slug ?? '',
    logoMediaId: settings.logoMediaId,
    appIconMediaId: settings.appIconMediaId,
    brandColour: settings.brandColour,
    shellColour: settings.shellColour,
    defaultTheme: settings.defaultTheme,
    websiteUrl: settings.websiteUrl,
    showCompanyName: settings.showCompanyName,
    hiddenSections: [...settings.hiddenNavSections],
  };
}

/**
 * The seat behind an impersonation token that names no member.
 *
 * Only ever a platform user acting as the company (see ImpersonationService):
 * the id on the token is theirs, so their own platform record supplies the
 * name and address, and the role is what the grant minted — owner.
 */
async function companySeat(
  principal: Principal,
): Promise<{ userId: string; email: string; displayName: string; role: Role } | undefined> {
  // The branded types differ on purpose; the equality is the whole point here.
  if ((principal.impersonatedBy?.pid as string | undefined) !== (principal.userId as string)) {
    return undefined;
  }
  const staff = await getPlatformDataSource().platformUsers.findById(principal.userId);
  if (staff === undefined) {
    return undefined;
  }
  return {
    userId: principal.userId,
    email: staff.email,
    displayName: `${staff.displayName} (Integr8)`,
    role: principal.role,
  };
}

export const listSessionsRoute = defineRoute({
  method: 'get',
  path: '/v1/sessions',
  operationId: 'listSessions',
  summary: 'Devices signed in to this company',
  tags: ['workspace'],
  security: 'authenticated',
  permission: 'session.read',
  params: noSchema,
  query: z.object({
    /** Mine only, by default: "my devices" is the common question. */
    scope: z.enum(['mine', 'company']).default('mine'),
    includeRevoked: z.stringbool().default(false),
  }),
  body: noSchema,
  responses: { 200: { description: 'Sessions.', schema: listSchema(sessionSchema) } },
  handler: async ({ query }, context) => {
    const sessions = await context.services.sessions.list(context.principal.tenantId, {
      ...(query.scope === 'mine' ? { userId: context.principal.userId } : {}),
      includeRevoked: query.includeRevoked,
    });

    return {
      status: 200,
      body: {
        items: sessions.map((session) => ({
          id: session.id,
          clientApp: session.clientApp,
          deviceLabel: session.deviceLabel,
          ipAddress: session.ipAddress,
          createdAt: iso(session.createdAt),
          lastSeenAt: iso(session.lastSeenAt),
          expiresAt: iso(session.expiresAt),
          revokedAt: isoOrNull(session.revokedAt),
          revokedReason: session.revokedReason,
          isCurrent: session.id === context.principal.sessionId,
        })),
      },
    };
  },
});

export const revokeSessionRoute = defineRoute({
  method: 'delete',
  path: '/v1/sessions/:sessionId',
  operationId: 'revokeSession',
  summary: 'Sign a device out',
  description:
    'Revokes the session and the offline grant issued with it. A phone learns of it the next time it reaches the API, and is then signed out and wiped. Until then, with no signal, it can still open on the grant it holds, which ends at most seven days (`AUTH_OFFLINE_GRANT_TTL_SECONDS`) after the phone last reached the API.',
  tags: ['workspace'],
  security: 'authenticated',
  permission: 'session.revoke',
  params: z.object({ sessionId: z.uuid() }),
  query: noSchema,
  body: noSchema,
  responses: { 200: { description: 'Whether a live session was revoked.', schema: revokedSchema } },
  handler: async ({ params }, context) => {
    const revoked = await context.services.sessions.revoke(
      context.principal.tenantId,
      params.sessionId,
      'revoked_by_admin',
    );

    return { status: 200, body: { revoked } };
  },
});

export const listMembersRoute = defineRoute({
  method: 'get',
  path: '/v1/members',
  operationId: 'listMembers',
  summary: 'People in this company',
  tags: ['workspace'],
  security: 'authenticated',
  permission: 'member.read',
  params: noSchema,
  query: z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }),
  body: noSchema,
  responses: { 200: { description: 'Members.', schema: listSchema(memberSchema) } },
  handler: async ({ query }, context) => {
    const { members, grants, roleNames } = await withTenant(
      context.principal.tenantId,
      async (tx) => {
        const listed = await tx.tenantUsers.list({ limit: query.limit });
        return {
          members: listed,
          grants: await tx.memberGrants.forUsers(listed.map((member) => member.userId)),
          roleNames: await customRoleNames(tx),
        };
      },
    );

    return {
      status: 200,
      body: {
        items: members.map((member) => ({
          userId: member.userId,
          email: member.email,
          displayName: member.displayName,
          role: member.role,
          grants: grants.get(member.userId) ?? [],
          customRole: customRoleBody(member.customRoleId, roleNames),
          status: member.status,
          aiEnabled: member.aiEnabled,
          storeReviewer: member.storeReviewer,
          createdAt: iso(member.createdAt),
        })),
      },
    };
  },
});

/**
 * Who an invitation says it is from.
 *
 * Their display name, falling back to their address and then to the company
 * itself. An invitation that names nobody reads like phishing, and this one
 * arrives at an address its recipient never gave us.
 */
export async function inviterName(principal: Principal): Promise<string> {
  const member = await withTenant(principal.tenantId, (tx) =>
    tx.tenantUsers.findByUserId(principal.userId),
  );
  return member?.displayName ?? member?.email ?? 'A colleague';
}

export const inviteMemberRoute = defineRoute({
  method: 'post',
  path: '/v1/members/invitations',
  operationId: 'inviteMember',
  summary: 'Invite somebody to this company',
  description:
    'Sends an invitation at a fixed role. Nobody may invite at a role above their own. Honours `Idempotency-Key`: retrying after a dropped connection returns the original invitation rather than sending a second one.',
  tags: ['workspace'],
  security: 'authenticated',
  permission: 'member.invite',
  idempotent: true,
  params: noSchema,
  query: noSchema,
  body: z.object({
    email: z.string().min(3).max(320),
    role: roleSchema,
  }),
  responses: {
    201: { description: 'The invitation was created.', schema: invitationSchema },
    409: {
      description:
        'Every seat on this plan is taken (`seat_limit_reached`), or the company’s own desktop app is not built yet (`company_app_not_built`).',
    },
    422: { description: 'Already a member, or a role above the inviter’s own.' },
  },
  handler: async ({ body }, context) => {
    // Pay and ID numbers are the owner's to open to someone (ADR-0010).
    assertMayAssign(context.principal, body.role);
    await refuseInDemo(context.principal.tenantId, 'nobody can be invited until it has ended.');
    // Checked here as well as at acceptance (P17). Here so somebody is told
    // before they send an invitation that cannot be accepted; there because an
    // invitation sent last week may be accepted after the plan has changed.
    await assertSeatAvailable({
      tenantId: context.principal.tenantId,
      plan: await planFor(context.principal.tenantId),
    });
    // A company in setup keeps its invitations until it is published (P46),
    // and its app is not needed until then. Otherwise nobody is invited before
    // the company's own desktop app exists (P42, D6).
    const held = await invitationsHeld(context.principal.tenantId);
    if (!held) {
      await assertCompanyAppReadyFor(context.principal.tenantId, context.services.appReleases);
    }

    const { invitation, token } = await context.services.invitations.invite(context.principal, {
      email: body.email,
      role: body.role,
    });

    // And now it is actually sent (P18). Until this phase the token went
    // nowhere at all: the row was written, the response withheld it, and no
    // sender existed — so every invitation made through the app was
    // undeliverable. The delivery cannot fail the request, because the
    // invitation is already real and rolling it back would be worse.
    const delivery = held
      ? { sent: false }
      : await deliverInvitation({
          sender: context.services.email,
          config: context.config,
          logger: context.logger,
          tenantId: context.principal.tenantId,
          email: invitation.email,
          token,
          invitedBy: await inviterName(context.principal),
          expiresAt: invitation.expiresAt,
        });

    // The token is deliberately absent from the response. It goes to the
    // invitee's mailbox and nowhere else: returning it here would let anyone
    // who can invite also accept on that person's behalf.
    return {
      status: 201,
      body: {
        id: invitation.id,
        email: invitation.email,
        role: invitation.role,
        createdAt: iso(invitation.createdAt),
        expiresAt: iso(invitation.expiresAt),
        emailed: delivery.sent,
        held,
      },
    };
  },
});

export const listInvitationsRoute = defineRoute({
  method: 'get',
  path: '/v1/members/invitations',
  operationId: 'listInvitations',
  summary: 'Invitations not yet accepted',
  tags: ['workspace'],
  security: 'authenticated',
  permission: 'invitation.read',
  params: noSchema,
  query: noSchema,
  body: noSchema,
  responses: { 200: { description: 'Pending invitations.', schema: listSchema(invitationSchema) } },
  handler: async (_input, context) => {
    const invitations = await context.services.invitations.listPending(context.principal);

    return {
      status: 200,
      body: {
        items: invitations.map((invitation) => ({
          id: invitation.id,
          email: invitation.email,
          role: invitation.role,
          createdAt: iso(invitation.createdAt),
          expiresAt: iso(invitation.expiresAt),
        })),
      },
    };
  },
});

export const revokeInvitationRoute = defineRoute({
  method: 'delete',
  path: '/v1/members/invitations/:invitationId',
  operationId: 'revokeInvitation',
  summary: 'Withdraw an invitation',
  tags: ['workspace'],
  security: 'authenticated',
  permission: 'invitation.revoke',
  params: z.object({ invitationId: z.uuid() }),
  query: noSchema,
  body: noSchema,
  responses: {
    200: { description: 'Whether a live invitation was withdrawn.', schema: revokedSchema },
  },
  handler: async ({ params }, context) => {
    const revoked = await context.services.invitations.revoke(
      context.principal,
      params.invitationId,
    );

    return { status: 200, body: { revoked } };
  },
});

const invitationTokenSchema = z.string().min(1).max(512);

export const inspectInvitationRoute = defineRoute({
  method: 'post',
  path: '/v1/invitations/inspect',
  operationId: 'inspectInvitation',
  summary: 'What accepting an invitation will need',
  description:
    'Public, for the page an invitation link opens: the address it was sent to, and whether that address has no sign-in yet and so must choose a password when accepting. Changes nothing. A POST so the token stays out of URLs and logs; an unknown, spent, withdrawn or expired token is the same 422 as at acceptance.',
  tags: ['authentication'],
  security: 'public',
  params: noSchema,
  query: noSchema,
  body: z.object({ token: invitationTokenSchema }),
  responses: {
    200: { description: 'The invitation, still waiting.', schema: invitationSummarySchema },
    422: { description: 'The invitation is unknown, spent, withdrawn or expired.' },
  },
  handler: async ({ body }, context) => {
    const summary = await context.services.invitations.inspect(body.token);
    return { status: 200, body: summary, headers: { 'cache-control': 'no-store' } };
  },
});

export const acceptInvitationRoute = defineRoute({
  method: 'post',
  path: '/v1/invitations/accept',
  operationId: 'acceptInvitation',
  summary: 'Accept an invitation',
  description:
    'Public, because the invitee has no session yet. The company comes from the token: there is no parameter in which to name a different one. Makes the membership and signs nobody in: the person signs in afterwards with the address returned, in the company’s own app (`company` names it). An address with no sign-in yet must send a `password` meeting the password policy (422 `auth.invitation_password_required` without one, `auth.weak_password` for one refused); an address that already signs in needs none, and one sent is not applied (`existingAccount`).',
  tags: ['authentication'],
  security: 'public',
  params: noSchema,
  query: noSchema,
  body: z.object({
    token: invitationTokenSchema,
    displayName: z.string().min(1).max(120),
    password: z.string().min(1).max(200).optional(),
    clientApp: z.enum(['web', 'desktop', 'mobile']).default('web'),
  }),
  responses: {
    200: { description: 'Accepted. Sign in next.', schema: acceptedSchema },
    422: {
      description:
        'The invitation is unknown, spent, withdrawn or expired (`auth.invitation_invalid`); a new sign-in needs a password (`auth.invitation_password_required`); or the password was refused (`auth.weak_password`).',
    },
  },
  handler: async ({ body }, context) => {
    const accepted = await context.services.invitations.accept({
      token: body.token,
      ...(body.password === undefined ? {} : { password: body.password }),
      displayName: body.displayName,
      clientApp: body.clientApp,
    });

    // No tokens, and no session: the invitation token travels by email and
    // may sit in a mailbox, a proxy log or a screenshot, so it buys a
    // membership and nothing more. The page sends the person to their
    // company's app (P42), listing its installers from this answer: a real
    // invitation is the only key to that list, where the old download page
    // gave it to anybody who guessed a company's short name.
    const company = await getPlatformDataSource().tenants.findById(accepted.tenantId);
    const apps =
      company === undefined
        ? ({ status: 'none' } as const)
        : await context.services.appReleases.companyInstallers(company.slug);
    return {
      status: 200,
      body: {
        accepted: true,
        email: accepted.email,
        existingAccount: accepted.existingAccount,
        signInRequired: true,
        company: company === undefined ? null : { name: company.name, slug: company.slug },
        apps,
      },
    };
  },
});

export const revokeMemberSessionsRoute = defineRoute({
  method: 'post',
  path: '/v1/members/:userId/sessions/revoke',
  operationId: 'revokeMemberSessions',
  summary: 'Sign one person out of every device',
  description: 'What an admin reaches for when somebody loses a phone or leaves.',
  tags: ['workspace'],
  security: 'authenticated',
  permission: 'session.revoke',
  idempotent: true,
  params: z.object({ userId: z.uuid() }),
  query: noSchema,
  body: noSchema,
  responses: {
    200: {
      description: 'How many sessions were revoked.',
      schema: z.object({ revoked: z.number() }),
    },
  },
  handler: async ({ params }, context) => {
    const revoked = await context.services.sessions.revokeAllForUser(
      context.principal.tenantId,
      toUserId(params.userId),
      'revoked_by_admin',
    );

    return { status: 200, body: { revoked } };
  },
});

export const workspaceRoutes = [
  meRoute,
  listSessionsRoute,
  revokeSessionRoute,
  listMembersRoute,
  inviteMemberRoute,
  listInvitationsRoute,
  revokeInvitationRoute,
  inspectInvitationRoute,
  acceptInvitationRoute,
  revokeMemberSessionsRoute,
];
