import { randomBytes } from 'node:crypto';
import type { IdentityProvider, SessionService } from '@integr8/auth';
import { type Role, toTenantId, toUserId } from '@integr8/core';
import { getPlatformDataSource, type Tenant, withTenant } from '@integr8/db';
import { formatDate } from '@integr8/i18n/core';
import { conflict, notFound, unprocessable } from '../http/errors.js';
import type { Logger } from '../http/logger.js';
import { forgetTenantStatus } from '../http/suspension.js';
import { dateLocale, fill, type MessageLocale, wordsFor } from '../notifications/words.js';
import { runMediaMaintenance } from '../media/maintenance.js';
import type { MediaStorage } from '../media/storage.js';
import { deleteOrphanedIdentities } from './purge.js';

/**
 * A company's demo (0031): between setup and publishing, its people try the
 * company's own apps with made-up sign-ins, and nobody real is invited.
 *
 * Starting one copies the company's records aside (`start_company_demo`) and
 * makes one made-up person per role chosen, each with a password shown once.
 * Ending one puts those records back exactly, keeps the setup as it stands,
 * and deletes the made-up people with their sign-in accounts and the files
 * the demo added. The company is then in setup again, for its real people to
 * be added and the company published.
 */

export const MAX_DEMO_DAYS = 180;

export interface DemoAccount {
  userId: string;
  email: string;
  displayName: string;
  role: Role;
  /** The company's own role this person holds, or null for a built-in one. */
  companyRole: string | null;
}

export interface DemoAccountWithPassword extends DemoAccount {
  /** Shown once. */
  password: string;
}

const ROLE_NAMES: Record<Role, string> = {
  owner: 'Demo Owner',
  admin: 'Demo Admin',
  hr_manager: 'Demo HR Manager',
  inventory_manager: 'Demo Inventory Manager',
  accountant: 'Demo Accountant',
  dispatcher: 'Demo Dispatcher',
  engineer: 'Demo Engineer',
  viewer: 'Demo Viewer',
};

/** An address under `example.com`, where no mail is ever delivered (RFC 2606). */
export function demoEmail(role: Role, slug: string): string {
  return `${role.replaceAll('_', '.')}@${slug}.example.com`;
}

/** The person holding the company's `n`th own role: its name in plain letters, when it has any. */
export function demoRoleEmail(roleName: string, n: number, slug: string): string {
  const plain = roleName
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 40)
    .replace(/-+$/u, '');
  return `${plain === '' ? 'company-role' : plain}-${String(n)}@${slug}.example.com`;
}

/**
 * Easy to read out and type on a phone: four groups of four, with no letters
 * that look alike. 32 symbols × 16 is 80 bits.
 */
export function demoPassword(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789A';
  const characters = [...randomBytes(16)].map((byte) => alphabet[byte % alphabet.length]!);
  return [0, 4, 8, 12].map((start) => characters.slice(start, start + 4).join('')).join('-');
}

/** Refuses an end that has passed or is too far away. */
export function assertDemoEnd(endsAt: Date, now = new Date()): void {
  const days = (endsAt.getTime() - now.getTime()) / 86_400_000;
  if (days <= 0 || days > MAX_DEMO_DAYS) {
    throw unprocessable(
      'demo_end_invalid',
      `A demo ends in the future, at most ${String(MAX_DEMO_DAYS)} days from now.`,
      [{ field: 'body.endsAt', code: 'demo_end_invalid', message: endsAt.toISOString() }],
    );
  }
}

/** Refuses something that must not happen in a demo: inviting people, sending to the ETA. */
export async function refuseInDemo(tenantId: string, what: string): Promise<void> {
  const tenant = await getPlatformDataSource().tenants.findById(tenantId);
  if (tenant?.phase === 'demo') {
    throw conflict('company_in_demo', `This company is in a demo: ${what}`);
  }
}

/**
 * The banner a demo's people see on every screen. Sent as one of the
 * announcements the apps already draw, so an app built before demos existed
 * shows it too. It cannot be closed.
 */
export function demoAnnouncement(
  tenant: Pick<Tenant, 'id' | 'demoEndsAt'>,
  timeZone: string,
  now = new Date(),
) {
  const endsAt = tenant.demoEndsAt;
  if (endsAt === null) {
    return [];
  }
  const over = endsAt.getTime() <= now.getTime();
  const words = (locale: MessageLocale) =>
    fill(wordsFor(locale).demo[over ? 'over' : 'running'], {
      date: formatDate(endsAt, { locale: dateLocale(locale), timeZone }),
    });
  return [
    {
      id: tenant.id as string,
      severity: 'warning' as const,
      message: { en: words('en'), ar: words('ar') },
      dismissible: false,
      startsAt: now.toISOString(),
      endsAt: null,
    },
  ];
}

export async function demoAccounts(tenantId: string): Promise<DemoAccount[]> {
  return withTenant(toTenantId(tenantId), async (tx) => {
    const roles = new Map((await tx.tenantRoles.list()).map((role) => [role.id, role.name]));
    return (await tx.tenantUsers.list())
      .filter((member) => member.demoAccount)
      .map((member) => ({
        userId: member.userId,
        email: member.email,
        displayName: member.displayName,
        role: member.role,
        companyRole: member.customRoleId === null ? null : (roles.get(member.customRoleId) ?? null),
      }));
  });
}

export async function startDemo(input: {
  tenant: Tenant;
  endsAt: Date;
  roles: readonly Role[];
  companyRoleIds: readonly string[];
  identity: IdentityProvider;
}): Promise<{ tenant: Tenant; accounts: DemoAccountWithPassword[] }> {
  const { tenant, identity } = input;
  const platform = getPlatformDataSource();
  const tenantId = toTenantId(tenant.id);

  const companyRoles = await withTenant(tenantId, (tx) => tx.tenantRoles.list());
  const people = [
    ...[...new Set(input.roles)].map((role) => ({
      role,
      customRoleId: null as string | null,
      companyRole: null as string | null,
      email: demoEmail(role, tenant.slug),
      displayName: ROLE_NAMES[role],
    })),
    ...[...new Set(input.companyRoleIds)].map((id, index) => {
      const role = companyRoles.find((candidate) => candidate.id === id);
      if (role?.archivedAt !== null) {
        throw unprocessable('role_not_found', 'This company has no such role in use.', [
          { field: 'body.companyRoleIds', code: 'role_not_found', message: id },
        ]);
      }
      return {
        role: role.baseRole,
        customRoleId: id,
        companyRole: role.name,
        email: demoRoleEmail(role.name, index + 1, tenant.slug),
        displayName: `Demo ${role.name}`.slice(0, 120),
      };
    }),
  ];

  // Sign-in accounts first: Auth cannot join the database's transaction, and
  // an account nobody is a member under opens nothing.
  const accounts: (DemoAccountWithPassword & { customRoleId: string | null })[] = [];
  for (const person of people) {
    const password = demoPassword();
    const found = await identity.findByEmail(person.email);
    let userId: string;
    if (found === undefined) {
      userId = (await identity.createIdentity(person.email, password)).userId;
    } else {
      await identity.setPassword(found.userId, password);
      userId = found.userId;
    }
    accounts.push({ ...person, userId, password });
  }

  const started = await platform.tenants.startDemo(tenant.id, input.endsAt);
  if (started === undefined) {
    throw notFound(`No company with id ${tenant.id}`);
  }
  try {
    await withTenant(tenantId, async (tx) => {
      for (const account of accounts) {
        await tx.tenantUsers.create({
          userId: account.userId,
          email: account.email,
          displayName: account.displayName,
          role: account.role,
          status: 'active',
          demoAccount: true,
        });
        if (account.customRoleId !== null) {
          await tx.tenantUsers.updateRole(account.userId, account.role, account.customRoleId);
        }
      }
    });
  } catch (error) {
    // Back to setup, with nothing changed: a demo nobody can sign in to is no use.
    await platform.tenants.endDemo(tenant.id);
    throw error;
  } finally {
    forgetTenantStatus(tenant.id);
  }
  return {
    tenant: started,
    accounts: accounts.map(({ userId, email, displayName, role, companyRole, password }) => ({
      userId,
      email,
      displayName,
      role,
      companyRole,
      password,
    })),
  };
}

/** A new password for one made-up person, signed out of every device. */
export async function resetDemoPassword(input: {
  tenantId: string;
  userId: string;
  identity: IdentityProvider;
  sessions: SessionService;
}): Promise<DemoAccountWithPassword> {
  const account = (await demoAccounts(input.tenantId)).find(
    (candidate) => candidate.userId === input.userId,
  );
  if (account === undefined) {
    throw notFound('This demo has no such account.');
  }
  const password = demoPassword();
  await input.identity.setPassword(account.userId, password);
  await input.sessions.revokeAllForUser(
    toTenantId(input.tenantId),
    toUserId(account.userId),
    'password_changed',
  );
  return { ...account, password };
}

export interface EndedDemo {
  tenant: Tenant;
  /** Files whose objects are gone from storage now; the worker removes any left. */
  filesDeleted: number;
  accountsDeleted: number;
}

export async function endDemo(input: {
  tenant: Tenant;
  identity: IdentityProvider;
  sessions: SessionService;
  media: MediaStorage;
  logger: Logger;
}): Promise<EndedDemo> {
  const platform = getPlatformDataSource();
  const tenantId = toTenantId(input.tenant.id);
  const before = await platform.identityDeletions.membersOf(tenantId);

  // Signed out first, so nobody's request lands after the clearing.
  for (const userId of before) {
    await input.sessions.revokeAllForUser(tenantId, toUserId(userId), 'revoked_by_admin');
  }

  // Everything or nothing, in one database transaction.
  const ended = await platform.tenants.endDemo(tenantId);
  forgetTenantStatus(tenantId);
  if (ended === undefined) {
    throw notFound(`No company with id ${tenantId}`);
  }

  // What follows cannot undo the clearing, and is finished by the worker when
  // it fails here: the files are marked due, the accounts are queued.
  const left = new Set(await platform.identityDeletions.membersOf(tenantId));
  await platform.identityDeletions.queue(before.filter((userId) => !left.has(userId)));
  const accounts = await deleteOrphanedIdentities({
    identity: input.identity,
    logger: input.logger,
  });

  let filesDeleted = 0;
  for (;;) {
    const swept = await runMediaMaintenance({ media: input.media, tenantIds: [tenantId] });
    filesDeleted += swept.filesPurged;
    if (swept.failures.length > 0) {
      input.logger.error('Some demo files are not deleted yet; the worker will retry', {
        tenantId,
        failures: swept.failures.length,
      });
    }
    if (swept.filesPurged === 0 || swept.failures.length > 0) {
      break;
    }
  }
  return { tenant: ended, filesDeleted, accountsDeleted: accounts.deleted };
}
