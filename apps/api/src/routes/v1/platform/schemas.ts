import {
  ANNOUNCEMENT_SEVERITIES,
  companyThemeSchema,
  PHONE_DISTRIBUTIONS,
  PLAY_TRACKS,
  SUBSCRIPTION_STATUSES,
  TENANT_EXPORT_STATUSES,
  PLAN_KEY_PATTERN,
  TENANT_STATUSES,
} from '@integr8/db';
import { PLATFORM_SESSION_SCOPES } from '@integr8/core';
import { z } from 'zod';

/**
 * The dashboard's response shapes (P15).
 *
 * Kept apart from the customer-facing schemas next door for the same reason the
 * token type is separate: nothing here is part of the contract three shipped
 * apps depend on. These serve one first-party dashboard, so they can change
 * with it — and keeping them in their own file makes that boundary visible
 * rather than a matter of remembering which of forty schemas is which.
 */

const timestamp = z.iso.datetime();

export const platformTokensSchema = z.object({
  accessToken: z.string(),
  accessTokenExpiresAt: timestamp,
  /** Opaque, single-use, rotated. Belongs in an httpOnly cookie and nowhere else. */
  refreshToken: z.string(),
  refreshTokenExpiresAt: timestamp,
  sessionId: z.uuid(),
  /** When the session ends whatever happens (P38): refreshing never moves it. */
  sessionExpiresAt: timestamp,
  /** What the session may reach (P38): the dashboard, or test companies only. */
  scope: z.enum(PLATFORM_SESSION_SCOPES),
});

export const platformUserSchema = z.object({
  id: z.uuid(),
  email: z.string(),
  displayName: z.string(),
});

/** The signed-in account, with what it may do beyond using the dashboard. */
export const platformMeSchema = platformUserSchema.extend({
  /** Made by the terminal command, so may add and remove staff. */
  canManageStaff: z.boolean(),
  /** What this session may reach (P38). */
  scope: z.enum(PLATFORM_SESSION_SCOPES),
  /** When this session ends whatever happens (P38). */
  sessionExpiresAt: timestamp,
  /** Which deployment this is, so the developer tool can ask for care on production. */
  environment: z.enum(['development', 'test', 'staging', 'production']),
});

export const platformSignInResponseSchema = z.object({
  tokens: platformTokensSchema,
  platformUser: platformUserSchema,
});

export const planSchema = z.string().regex(PLAN_KEY_PATTERN);
export const statusSchema = z.enum(TENANT_STATUSES);

/** One row of the company directory. */
export const companySummarySchema = z.object({
  id: z.uuid(),
  slug: z.string(),
  name: z.string(),
  status: statusSchema,
  plan: planSchema,
  /** How many seats the plan allows; null means uncapped. */
  seats: z.number().int().nullable(),
  members: z.number().int(),
  activeMembers: z.number().int(),
  storageBytes: z.number().int(),
  createdAt: timestamp,
  /** The most recent thing anybody in this company did, or null if nobody has. */
  lastActivityAt: timestamp.nullable(),
  suspendedAt: timestamp.nullable(),
  suspendedReason: z.string().nullable(),
  /** Set when a deletion is scheduled; the company is purged after this. */
  deletionScheduledFor: timestamp.nullable(),
  /**
   * A test company (0077): made by the demo seeder or with the onboarding
   * switch; not billed or counted, sends no mail or push. Fixed at creation.
   */
  isTest: z.boolean(),
  /**
   * `setup` while Integr8 is still setting the company up (P46): the developer
   * MCP server may reach it and its invitations are held; `published` once it
   * is in use; `demo` in between, while its people try it with made-up
   * sign-ins (0031). A test company is always `setup`.
   */
  phase: z.enum(['setup', 'demo', 'published']),
  publishedAt: timestamp.nullable(),
  /** A published company reopened for setup until this moment, or null (P46). */
  setupOpenUntil: timestamp.nullable(),
  /** When a running demo becomes read-only (0031), or null. */
  demoEndsAt: timestamp.nullable(),
  /** When its last demo was ended and cleared (0031), or null. */
  demoEndedAt: timestamp.nullable(),
});

export const companyActivitySchema = z.object({
  /** `YYYY-MM`. */
  month: z.string(),
  jobs: z.number().int(),
  submissions: z.number().int(),
  activeUsers: z.number().int(),
  /**
   * Everything recorded in this company's audit log.
   *
   * Not "API calls", which is what the plan asked for: there is no
   * request-level counter in this system and no honest way to derive one. What
   * the audit log holds is every action worth recording, which is the question
   * people actually mean when they ask how busy a customer is.
   */
  auditedActions: z.number().int(),
});

/**
 * Where a company stands with Integr8 (P17; P42: invoiced only). Null when a
 * company has no subscription row at all; saying null is the honest answer.
 */
export const companyBillingSchema = z.object({
  status: z.enum(SUBSCRIPTION_STATUSES),
  plan: planSchema,
  trialEndsAt: timestamp.nullable(),
  /** Whether writes are refused right now, and the words the customer is shown. */
  readOnlySince: timestamp.nullable(),
  readOnlyReason: z.string().nullable(),
});

/** The brand facts the dashboard shows (and two it edits) for one company (0022). */
export const companySettingsSchema = z.object({
  logoMediaId: z.uuid().nullable(),
  appIconMediaId: z.uuid().nullable(),
  brandColour: z.string().nullable(),
  shellColour: z.string().nullable(),
  defaultTheme: companyThemeSchema,
  websiteUrl: z.string().nullable(),
  /** Whether the release pipeline builds this company's own desktop and phone apps. */
  appsEnabled: z.boolean(),
  /** Which of the company's apps show the assistant (ADR-0001). */
  aiDesktopEnabled: z.boolean(),
  aiMobileEnabled: z.boolean(),
  /** Whether the apps print the name beside the logo; set on the branding screen (0075). */
  showCompanyName: z.boolean(),
  /**
   * Where document links point: an https address with `{code}` on the
   * company's website, or null for Integr8's `/d/` page (0075).
   */
  documentLinkPattern: z.string().nullable(),
  /** The tabs switched off for this company, by navigation key (0075). */
  hiddenSections: z.array(z.string()),
  /** The switchable tabs the company sees now: not hidden, and with their module on (0075). */
  tabs: z.array(z.string()),
  /**
   * How the company's phone app reaches its people (0023): `apk`, an APK
   * Integr8 staff send, or `stores`, published in the company's own Google
   * Play and App Store accounts on `playTrack`, the App Store app record being
   * `appStoreId`.
   */
  phoneDistribution: z.enum(PHONE_DISTRIBUTIONS),
  playTrack: z.enum(PLAY_TRACKS),
  appStoreId: z.string().nullable(),
});

/**
 * What came of asking GitHub to build one company's apps. `not_configured`:
 * this deployment cannot start builds (APP_BUILDS=off), so it is done by hand
 * from GitHub Actions. `failed`: GitHub refused or could not be reached, with
 * why in `message`.
 */
export const appBuildSchema = z.object({
  status: z.enum(['started', 'not_configured', 'failed']),
  /** The workflow's list of runs on GitHub, when one was started; the newest is this one. */
  runsUrl: z.string().nullable(),
  /** The run itself, when GitHub said which run it started. */
  runUrl: z.string().nullable(),
  message: z.string().nullable(),
});

/** The settings after a change, and the build the change started, if it started one. */
export const companySettingsChangeSchema = companySettingsSchema.extend({
  /** Set when this change switched "build apps" on; otherwise null. */
  appBuild: appBuildSchema.nullable(),
});

/** An invitation nobody has accepted or withdrawn, as the company page shows it. */
export const companyInvitationSchema = z.object({
  id: z.uuid(),
  email: z.string(),
  role: z.string(),
  createdAt: timestamp,
  expiresAt: timestamp,
  /** Past its date: a fresh one (resend) is needed before it can be accepted. */
  expired: z.boolean(),
});

export const companyDetailSchema = companySummarySchema.extend({
  settings: companySettingsSchema,
  /** Invitations waiting to be accepted, the owner's among them, newest first. */
  invitations: z.array(companyInvitationSchema),
  activity: z.array(companyActivitySchema),
  billing: companyBillingSchema.nullable(),
  /**
   * Whether the company's people have an app to sign in to (P42): `ready`, or
   * why an invitation would be refused — its apps are switched off, its
   * desktop app is not built yet, or the releases could not be read.
   */
  companyApp: z.enum(['ready', 'apps_off', 'not_built', 'unavailable']),
  featureFlags: z.record(z.string(), z.boolean()),
  members: z.number().int(),
  /** Active people per role, without names: all a limited staff session sees of a live company's people. */
  roleCounts: z.record(z.string(), z.number().int()),
  /** Empty for a limited staff session on a live company, like `invitations` and `storeReviewer`. */
  owners: z.array(
    z.object({ userId: z.uuid(), email: z.string(), role: z.string(), status: z.string() }),
  ),
  /** The app stores' reviewer account (0023), or null when the company has none. */
  storeReviewer: z
    .object({ userId: z.uuid(), email: z.string(), status: z.string(), createdAt: timestamp })
    .nullable(),
});

export const onboardResponseSchema = z.object({
  company: companySummarySchema,
  /** What the owner was sent, so the dashboard can show it or resend it; null when no owner was named (0031). */
  ownerInvitation: z
    .object({
      id: z.uuid(),
      email: z.string(),
      expiresAt: timestamp,
      /**
       * The link to send by hand; never logged. Null until the company's desktop
       * app exists (P42): an invitation waits for it.
       */
      acceptUrl: z.string().nullable(),
      /** Whether it was emailed now. False by default: it is sent once the company is set up. */
      emailed: z.boolean(),
      /** Why the email did not go out, when it was asked for and failed. */
      emailProblem: z.string().nullable(),
    })
    .nullable(),
  /** The bucket that now exists in Cloudflare, so the exit criterion is checkable. */
  storage: z.object({ bucket: z.string(), created: z.boolean() }),
});

export const platformAuditEntrySchema = z.object({
  id: z.uuid(),
  occurredAt: timestamp,
  platformUserId: z.uuid().nullable(),
  actorLabel: z.string(),
  action: z.string(),
  tenantId: z.uuid().nullable(),
  tenantSlug: z.string().nullable(),
  targetKind: z.string().nullable(),
  targetId: z.string().nullable(),
  reason: z.string().nullable(),
  requestId: z.string().nullable(),
  ipAddress: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()),
});

export const platformAuditPageSchema = z.object({
  entries: z.array(platformAuditEntrySchema),
  /** Pass back as `before` to read the next page. Absent on the last one. */
  next: z.object({ occurredAt: timestamp, id: z.uuid() }).nullable(),
});

export const featureFlagSchema = z.object({
  key: z.string(),
  description: z.string(),
  /** What a company gets when it has no override of its own. */
  defaultEnabled: z.boolean(),
});

export const tenantFlagSchema = z.object({
  tenantId: z.uuid(),
  key: z.string(),
  enabled: z.boolean(),
});

export const announcementSchema = z.object({
  id: z.uuid(),
  /** Null means every company. */
  tenantId: z.uuid().nullable(),
  severity: z.enum(ANNOUNCEMENT_SEVERITIES),
  /** The text by language tag, so one banner serves every locale the apps run in. */
  message: z.record(z.string(), z.string()),
  startsAt: timestamp,
  endsAt: timestamp.nullable(),
  /** Whether somebody can close it, or has to live with it until it ends. */
  dismissible: z.boolean(),
  createdAt: timestamp,
});

export const exportSchema = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  tenantSlug: z.string(),
  status: z.enum(TENANT_EXPORT_STATUSES),
  createdAt: timestamp,
  completedAt: timestamp.nullable(),
  /** Where the archive landed, once it is ready. */
  objectKey: z.string().nullable(),
  byteSize: z.number().int().nullable(),
  /** How many rows of each kind it holds, so somebody can sanity-check it. */
  contents: z.record(z.string(), z.number().int()),
  expiresAt: timestamp.nullable(),
  error: z.string().nullable(),
});

export const deletionSchema = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  tenantSlug: z.string(),
  /** Nothing is removed before this moment, and cancelling until then undoes it. */
  purgeAfter: timestamp,
  createdAt: timestamp,
  reason: z.string(),
  /** The export that had to finish before this could be scheduled. */
  exportId: z.uuid(),
  cancelledAt: timestamp.nullable(),
  completedAt: timestamp.nullable(),
});

export const impersonationSchema = z.object({
  grantId: z.uuid(),
  tenantId: z.uuid(),
  /** Null when acting as the company rather than as one of its members. */
  targetUserId: z.uuid().nullable(),
  actsAs: z.enum(['user', 'company']),
  reason: z.string(),
  expiresAt: timestamp,
  tokens: z.object({
    accessToken: z.string(),
    accessTokenExpiresAt: timestamp,
    refreshToken: z.string(),
    refreshTokenExpiresAt: timestamp,
    sessionId: z.uuid(),
  }),
});

export const releaseSchema = z.object({
  clientApp: z.enum(['web', 'desktop', 'mobile']),
  version: z.string(),
  devices: z.number().int(),
  lastSeenAt: timestamp,
});

export const platformListSchema = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item) });
