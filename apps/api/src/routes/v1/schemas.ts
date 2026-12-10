import { companyThemeSchema } from '@integr8/db';
import { GRANTS, PERMISSIONS, ROLES } from '@integr8/core';
import { z } from 'zod';

/**
 * The response shapes, which are the contract.
 *
 * Every one is declared here rather than beside its handler, because these are
 * what the generated clients become. A field added here appears in three apps;
 * a field removed breaks a signed binary somebody is still running. Keeping
 * them together makes that consequence visible when the change is made.
 *
 * Timestamps are ISO 8601 strings, not numbers. JSON has no date type, and a
 * number leaves every client guessing about seconds versus milliseconds and
 * about the timezone — a mistake that shows up as work logged an hour out
 * twice a year.
 */

const timestamp = z.iso.datetime();

export const roleSchema = z.enum(ROLES);
export const permissionSchema = z.enum(PERMISSIONS);

export const clientAppSchema = z.enum(['web', 'desktop', 'mobile', 'api']);

export const tokensSchema = z.object({
  accessToken: z.string(),
  accessTokenExpiresAt: timestamp,
  /**
   * Opaque and single-use. Store it where a script cannot read it — the OS
   * keychain, SecureStore, or an httpOnly cookie — never in `localStorage`.
   */
  refreshToken: z.string(),
  refreshTokenExpiresAt: timestamp,
  sessionId: z.uuid(),
  /**
   * The phone's offline grant (docs/auth/offline-access.md): a signed token that
   * lets the mobile app open on what it has downloaded, with no network, until
   * `offlineGrantExpiresAt`. Sent to `clientApp: mobile` only, with every pair,
   * and replacing the one before. Not an API credential.
   */
  offlineGrant: z
    .string()
    .optional()
    .describe(
      'Mobile only. A signed grant (EdDSA JWT, `typ: offline`) the phone keeps and checks with no network; replaces the previous one. Absent for the desktop and web apps.',
    ),
  offlineGrantExpiresAt: timestamp
    .optional()
    .describe('When the offline grant ends: seven days by default, never after the session does.'),
});

export const membershipSchema = z.object({
  tenantId: z.uuid(),
  role: roleSchema,
  status: z.enum(['invited', 'active', 'suspended']),
});

export const signInResponseSchema = z.object({
  tokens: tokensSchema,
  tenantId: z.uuid(),
  userId: z.uuid(),
  /**
   * Every company this person belongs to.
   *
   * Returned even when there is one, so a client can render a switcher without
   * a second call — and so signing in never has to become a two-step flow with
   * a token in between whose only job is to say "password accepted, company not
   * yet chosen".
   */
  memberships: z.array(membershipSchema),
});

export const meSchema = z.object({
  userId: z.uuid(),
  tenantId: z.uuid(),
  email: z.string(),
  displayName: z.string(),
  role: roleSchema,
  /** Capabilities given on top of the role (ADR-0010). */
  grants: z.array(z.enum(GRANTS)),
  /** The company's own role, whose base is `role` (ADR-0013); null for a built-in role. */
  customRole: z.object({ id: z.uuid(), name: z.string() }).nullable().optional(),
  /**
   * What this role may do, resolved server-side.
   *
   * Sent so a client can hide a button it would be refused for, rather than
   * reimplementing the matrix and drifting from it. It is not a security
   * control: every request is checked again on arrival.
   */
  permissions: z.array(permissionSchema),
  impersonatedBy: z
    .object({ platformUserId: z.uuid(), grantId: z.uuid() })
    .optional()
    .describe('Present only while a super admin is acting as this user.'),

  /**
   * The company this seat is in, as the apps should wear it.
   *
   * Each company's apps carry its own name, logo and accent colour rather than
   * ours. Here rather than in `/v1/settings` because every client already
   * calls this on launch, and because everybody in the company may see it,
   * where the settings are the owner's to change.
   */
  company: z.object({
    name: z.string(),
    /** The company's short name: what a build of its apps is stamped with. */
    slug: z.string(),
    /** A stored image of the company's; `GET /v1/media/{mediaId}` gives a link to it. */
    logoMediaId: z.uuid().nullable(),
    /** A square image for app icons, or null for the product's own. */
    appIconMediaId: z.uuid().nullable(),
    /** `#rrggbb`, or null for the product's own accent. */
    brandColour: z.string().nullable(),
    /** `#rrggbb` for the dashboard shell (sidebar, top bar), or null for the product's own. */
    shellColour: z.string().nullable(),
    /** The theme every app of this company opens in. People do not choose. */
    defaultTheme: companyThemeSchema,
    /** The company's own website, https only, or null. */
    websiteUrl: z.string().nullable(),
    /**
     * Whether to print the name beside the logo (0075). Set by Integr8 on the
     * branding screen; apps show the name anyway while there is no logo.
     */
    showCompanyName: z.boolean(),
    /**
     * The menu tabs Integr8 switched off for this company, by navigation key
     * (`@integr8/core` NAV_SECTIONS; 0075). The apps leave them out of the menu
     * and the phone's home screen, and show "not available" on their pages.
     */
    hiddenSections: z.array(z.string()),
  }),

  /**
   * The features this company has, resolved against the platform defaults
   * (P15). Same status as `permissions`: it is what to show, not what is
   * allowed — a flag a client ignores changes nothing the server will accept.
   */
  features: z.record(z.string(), z.boolean()),

  /**
   * Banners to put in front of this person, from the platform.
   *
   * Delivered here rather than through their own endpoint because every client
   * already calls this on launch and on resume, so a banner reaches all three
   * apps without any of them growing a poll of its own.
   */
  announcements: z.array(
    z.object({
      id: z.uuid(),
      severity: z.enum(['info', 'warning', 'critical']),
      /** By language tag; show the viewer's, falling back to whatever is there. */
      message: z.record(z.string(), z.string()),
      dismissible: z.boolean(),
      startsAt: z.iso.datetime(),
      endsAt: z.iso.datetime().nullable(),
    }),
  ),
});

export const sessionSchema = z.object({
  id: z.uuid(),
  clientApp: clientAppSchema,
  deviceLabel: z.string().nullable(),
  ipAddress: z.string().nullable(),
  createdAt: timestamp,
  lastSeenAt: timestamp,
  expiresAt: timestamp,
  revokedAt: timestamp.nullable(),
  revokedReason: z.string().nullable(),
  isCurrent: z.boolean(),
});

export const memberSchema = z.object({
  userId: z.uuid(),
  email: z.string(),
  displayName: z.string(),
  role: roleSchema,
  /** Capabilities given on top of the role (ADR-0010). */
  grants: z.array(z.enum(GRANTS)),
  /** The company's own role, whose base is `role` (ADR-0013); null for a built-in role. */
  customRole: z.object({ id: z.uuid(), name: z.string() }).nullable().optional(),
  status: z.enum(['invited', 'active', 'suspended']),
  /** Whether this member may use the assistant when the company has it (ADR-0001). */
  aiEnabled: z.boolean(),
  /**
   * The app stores' reviewer account, made by Integr8 staff for a company that
   * publishes its phone app in its own stores (0023): it holds no seat and its
   * role cannot be changed. Absent from servers before 0023.
   */
  storeReviewer: z.boolean().optional(),
  createdAt: timestamp,
});

export const invitationSchema = z.object({
  id: z.uuid(),
  email: z.string(),
  role: roleSchema,
  createdAt: timestamp,
  expiresAt: timestamp,
  /**
   * Whether the message actually left the building (P18).
   *
   * Null on an invitation read back from a list, where nobody recorded it;
   * true or false on one just created or resent. An invitation whose email
   * failed is still valid — the screen offers to resend rather than pretending
   * it arrived, which is what this API did before there was any sender at all.
   */
  emailed: z.boolean().nullable().default(null),
  /**
   * Held until the company is published (P46): it was made while the company
   * is in setup, so it is neither emailed nor linked yet. Absent on a list.
   */
  held: z.boolean().optional(),
});

/** One installer file of an app's release, as `@integr8/releases` lists it. */
export const installerSchema = z.object({
  name: z.string(),
  url: z.string(),
  platform: z.enum(['windows', 'macos', 'linux', 'android']),
  kind: z.enum(['exe', 'msi', 'dmg', 'appimage', 'deb', 'rpm', 'apk']),
  arch: z.enum(['x64', 'arm64', 'universal']).nullable(),
  size: z.number().int().nullable(),
});

/** `none`: nothing published (or no releases read here); `unavailable`: GitHub did not answer. */
export const lookupSchema = <T extends z.ZodType>(release: T) =>
  z.discriminatedUnion('status', [
    z.object({ status: z.literal('found'), release }),
    z.object({ status: z.literal('none') }),
    z.object({ status: z.literal('unavailable') }),
  ]);

export const acceptedSchema = z.object({
  accepted: z.boolean(),
  /**
   * The address the invitation was sent to (P18).
   *
   * So the page can send the new member to sign in with the address filled
   * in, instead of asking them to work out which address they were invited
   * at. No tokens in this response, and since 1.2.4 no session behind it
   * either: accepting makes the membership, and the person then signs in.
   */
  email: z.string(),
  /**
   * The address already had a sign-in (another company's member, or somebody
   * invited back), so they sign in with the password they already have; any
   * password sent with the acceptance was not applied. Added in 1.2.4.
   */
  existingAccount: z.boolean(),
  /** Always true since 1.2.4: accepting signs nobody in, so sign in next. */
  signInRequired: z.boolean(),
  /**
   * The company joined (P42): its name and short name, since its people sign
   * in in its own desktop or phone app.
   */
  company: z.object({ name: z.string(), slug: z.string() }).nullable(),
  /**
   * That company's newest desktop and phone installers, so the page can offer
   * them at once. Listed only here, to somebody who has just used a real
   * invitation, since the public download page that anybody could ask by
   * company name was removed. `none` with no company or nothing published.
   */
  apps: lookupSchema(
    z.object({ tag: z.string(), version: z.string(), installers: z.array(installerSchema) }),
  ),
});

/** What an invitation link's page may know before accepting it (1.2.4). */
export const invitationSummarySchema = z.object({
  /** The address it was sent to: the one to sign in with afterwards. */
  email: z.string(),
  /** No sign-in exists for the address yet, so accepting must include a password. */
  passwordRequired: z.boolean(),
});
export const revokedSchema = z.object({ revoked: z.boolean() });

export const listSchema = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item) });

/** `Date` to the ISO string the contract promises. */
export const iso = (date: Date): string => date.toISOString();

/** The same, for a field that may be absent. */
export const isoOrNull = (date: Date | null): string | null =>
  date === null ? null : date.toISOString();
