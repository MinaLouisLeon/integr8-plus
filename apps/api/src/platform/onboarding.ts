import { type PlatformUserId, type Role, toTenantId, toUserId } from '@integr8/core';
import { mintInvitationToken } from '@integr8/auth';
import { getPlatformDataSource, type Tenant, type TenantPlan, withTenant } from '@integr8/db';
import type { MediaStorage } from '../media/storage.js';
import { provisionTenantStorage } from '../media/tenant-storage.js';

/**
 * Onboarding a company, in one action (P15).
 *
 * The plan is blunt about why this exists: "Any manual step becomes the
 * bottleneck the moment you have ten customers." So everything a company needs
 * to be usable happens here, and the exit criterion — no manual database or
 * Cloudflare step — is a test rather than a hope.
 *
 * What that means concretely:
 *
 * - **the company row**, with its plan and seat count;
 * - **roles** — nothing to do. Roles are a fixed set in `@integr8/core`, not
 *   rows, so there is no per-company seeding to get wrong;
 * - **job types** only when the caller names them. A company starts with none
 *   (2026-12-19, the owner's choice): its job types are asked while it is set
 *   up, never guessed for it. The demo seeder passes its own;
 * - **the owner's invitation**, which is the only way in: we never create a
 *   password for somebody else;
 * - **the R2 bucket**, so their first upload does not fail.
 *
 * The first four are one transaction. The bucket is not — it is a call to
 * Cloudflare, which cannot join a database transaction — so it happens last and
 * a failure there leaves a company that is complete except for storage. That is
 * recoverable and already handled: the media maintenance sweep provisions any
 * company whose bucket is missing, and this function reports what happened
 * rather than pretending.
 */

export interface OnboardCompanyInput {
  slug: string;
  name: string;
  plan: TenantPlan;
  seats: number | null;
  /** Null only when the owner is added later (`ownerAccess`). */
  ownerEmail: string | null;
  /** The company's own website, https only; null when it has none yet (0022). */
  websiteUrl?: string | null;
  /** Which of its apps show the assistant (ADR-0001). Off everywhere when absent. */
  aiChannels?: { desktop: boolean; mobile: boolean };
  /**
   * A test company (0077, P38): the demo seeder and the dashboard's switch set
   * it. Fixed when the company is created; a trigger refuses any later change.
   */
  isTest?: boolean;
  /**
   * `setup` for a company the staff app (or the developer MCP server) is still
   * setting up (P46): its invitations are held until it is published. Absent
   * means published at once, which the demo seeder and the tests rely on.
   */
  phase?: 'setup' | 'published';
  /**
   * How the owner gets in.
   *
   * `invitation` mints a token for somebody to be emailed — the staff flow,
   * where the owner is a stranger to whoever is onboarding them. `direct` makes
   * an existing sign-in account an active owner at once: the demo seeder, which
   * has already made the account. `later` adds nobody: a company shown
   * as a demo first has made-up people, and its owner is added afterwards.
   */
  ownerAccess:
    | { kind: 'invitation' }
    | { kind: 'later' }
    | { kind: 'direct'; userId: string; displayName: string };
  /** The job types to make with the company; none when absent. */
  jobTypes?: readonly { name: string; code: string }[];
  /**
   * The super admin who onboarded them, or null when nobody did (the demo
   * seeder run from a terminal). Everything that names the onboarder — the
   * seeded job types, the owner's invitation, the audit entry — copes with
   * null rather than borrow somebody's id, because attributing a company's
   * first rows to a super admin who never touched it is a lie in the table
   * people read to work out who did what.
   */
  onboardedBy: PlatformUserId | null;
  invitationTtlSeconds: number;
  media: MediaStorage;
}

export interface OnboardedCompany {
  tenant: Tenant;
  /** Null when the owner was made directly, or is to be added later. */
  invitation: { id: string; email: string; expiresAt: Date; token: string } | null;
  jobTypes: number;
  storage: { bucket: string | null; created: boolean; error: string | null };
}

const OWNER_ROLE: Role = 'owner';

export async function onboardCompany(input: OnboardCompanyInput): Promise<OnboardedCompany> {
  const platform = getPlatformDataSource();

  const tenant = await platform.tenants.create({
    slug: input.slug,
    name: input.name,
    plan: input.plan,
    seats: input.seats,
    onboardedBy: input.onboardedBy,
    isTest: input.isTest === true,
    ...(input.phase === undefined ? {} : { phase: input.phase }),
  });

  const tenantId = toTenantId(tenant.id);
  const secret = mintInvitationToken(tenantId);
  const expiresAt = new Date(Date.now() + input.invitationTtlSeconds * 1000);
  const seeds = input.jobTypes ?? [];

  /**
   * Who the first rows are attributed to.
   *
   * On the platform path, the super admin: `created_by` carries no foreign key,
   * and naming a customer's user for work a super admin did would be a lie in
   * the table people read to work out who changed what. On the self-serve path
   * there is no super admin, so it is the owner — who really did cause it by
   * signing up.
   */
  const actor =
    input.ownerAccess.kind === 'direct'
      ? toUserId(input.ownerAccess.userId)
      : toUserId(input.onboardedBy ?? tenant.id);

  /**
   * Everything inside the company, in one transaction.
   *
   * The company row itself cannot join it — `withTenant` opens a connection
   * scoped to a company that has to exist first — so a failure in here would
   * otherwise leave a company with no owner and no job types, which no route
   * can then remove: deleting one needs a finished export and a week. So the
   * row is taken back out by hand, and `on delete restrict` everywhere else is
   * the safety net if anything did manage to attach to it.
   */
  let invitation: OnboardedCompany['invitation'];
  try {
    invitation = await withTenant(tenantId, async (tx) => {
      for (const seed of seeds) {
        await tx.jobTypes.create(seed, actor);
      }

      // The owner, one of two ways. On the self-serve path they have already
      // proved they own the address, so they are simply made an active owner;
      // inviting somebody to a company they have just created themselves would
      // be absurd, and would put a live token in an email for no reason.
      let created: OnboardedCompany['invitation'] = null;
      if (input.ownerAccess.kind === 'later') {
        // Nobody yet: publishing refuses a company with no owner.
      } else if (input.ownerEmail === null) {
        throw new Error('An owner needs an email address.');
      } else if (input.ownerAccess.kind === 'direct') {
        await tx.tenantUsers.create({
          userId: input.ownerAccess.userId,
          email: input.ownerEmail,
          displayName: input.ownerAccess.displayName,
          role: OWNER_ROLE,
          status: 'active',
        });
      } else {
        const row = await tx.invitations.create({
          email: input.ownerEmail,
          role: OWNER_ROLE,
          invitedByUserId: actor,
          tokenHash: secret.hash,
          expiresAt,
        });
        created = {
          id: row.id,
          email: row.email,
          expiresAt: row.expiresAt,
          token: secret.token,
        };
      }

      await tx.auditLog.append({
        // A company that onboarded itself has no platform actor, and saying so
        // is the truth. `system` rather than inventing one.
        actorKind: input.onboardedBy === null ? 'system' : 'platform_user',
        actorId: input.onboardedBy,
        actorLabel: input.onboardedBy === null ? 'Self-serve signup' : 'Platform onboarding',
        action: 'tenant.onboarded',
        resourceType: 'tenant',
        resourceId: tenant.id,
        metadata: { plan: input.plan, seats: input.seats, ownerEmail: input.ownerEmail },
      });

      return created;
    });
  } catch (error) {
    await platform.tenants.deleteEmpty(tenant.id);
    throw error;
  }

  // Every company gets its settings row here, so nothing downstream has to
  // cope with its absence.
  await platform.tenantSettings.ensure(tenant.id, {
    websiteUrl: input.websiteUrl ?? null,
    ...(input.aiChannels === undefined ? {} : { aiChannels: input.aiChannels }),
  });

  // After the transaction, because a failure in there takes the company row
  // back out and a subscription pointing at a deleted company would block it.
  // Integr8 invoices every company (P42), so it starts active on its plan.
  await platform.billing.start({
    tenantId: tenant.id,
    plan: input.plan,
    trialEndsAt: null,
    status: 'active',
  });

  const storage = await provision(input.media, tenant.id);

  return {
    tenant,
    invitation,
    jobTypes: seeds.length,
    storage,
  };
}

/**
 * Creates the bucket, and survives failing to.
 *
 * A Cloudflare outage must not cost us the company row we just wrote — the rest
 * of onboarding is done and correct, and re-running it would collide on the
 * slug. So the failure is reported, not thrown, and the maintenance sweep
 * finishes the job when Cloudflare is back.
 */
async function provision(
  media: MediaStorage,
  tenantId: string,
): Promise<OnboardedCompany['storage']> {
  const existing = await getPlatformDataSource().storage.find(tenantId);
  try {
    const bucket = await provisionTenantStorage(media, tenantId);
    return { bucket: bucket.bucket, created: existing === undefined, error: null };
  } catch (error) {
    return {
      bucket: null,
      created: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
