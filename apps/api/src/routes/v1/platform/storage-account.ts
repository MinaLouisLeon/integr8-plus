import {
  getPlatformDataSource,
  STORAGE_JURISDICTIONS,
  type StorageAccountRecord,
  StorageMoveInProgressError,
  type StorageMove,
} from '@integr8/db';
import { z } from 'zod';
import { ApiError, conflict, notFound, unprocessable } from '../../../http/errors.js';
import { defineRoute, noSchema, type PlatformRequestContext } from '../../../http/routes.js';
import {
  currentStorageCredentialsKey,
  keyHint,
  sealStorageCredential,
  storageForRecord,
} from '../../../media/company-accounts.js';
import {
  checkNewAccount,
  companyBucketCorsRules,
  describeStorageError,
  probeBucket,
  suggestedCompanyBucket,
} from '../../../media/company-moves.js';
import { iso, isoOrNull } from '../schemas.js';
import { recordPlatformAction } from './audit.js';

/**
 * A company's own Cloudflare account (P48 part B), from the staff app.
 *
 * Full staff sessions only (the default scope): a company's storage key never
 * passes through the developer MCP server or any AI tool. The key goes in once
 * and never comes back out: answers carry the account id, the bucket and the
 * key's last four characters.
 */

const accountViewSchema = z.object({
  /** Whose account the company's bucket is in now. */
  owner: z.enum(['integr8', 'company']),
  /** Whether this server can seal a key (`STORAGE_CREDENTIALS_KEY`). */
  keyConfigured: z.boolean(),
  account: z
    .object({
      accountId: z.string(),
      bucket: z.string(),
      jurisdiction: z.enum(STORAGE_JURISDICTIONS),
      /** The key id's last four characters. */
      keyHint: z.string(),
      hasAnalyticsToken: z.boolean(),
      status: z.enum(['active', 'failing', 'leaving']),
      checkedAt: z.iso.datetime(),
      problem: z.string().nullable(),
      problemSince: z.iso.datetime().nullable(),
    })
    .nullable(),
  /** The latest move between accounts, running or finished. */
  move: z
    .object({
      status: z.enum(['running', 'done', 'abandoned']),
      fromOwner: z.enum(['integr8', 'company']),
      toOwner: z.enum(['integr8', 'company']),
      filesTotal: z.number().int(),
      filesMoved: z.number().int(),
      bytesMoved: z.number().int(),
      lastError: z.string().nullable(),
      reason: z.string(),
      startedAt: z.iso.datetime(),
      finishedAt: z.iso.datetime().nullable(),
    })
    .nullable(),
  /** What the company is asked to set up, for the instruction sheet. */
  instructions: z.object({
    bucket: z.string(),
    corsRules: z.string(),
  }),
});

const tenantParams = z.object({ tenantId: z.uuid() });

async function accountView(
  context: PlatformRequestContext,
  tenantId: string,
  slug: string,
): Promise<z.infer<typeof accountViewSchema>> {
  const registry = getPlatformDataSource().storage;
  const [location, account, move] = await Promise.all([
    registry.find(tenantId),
    registry.account(tenantId),
    registry.currentMove(tenantId),
  ]);
  return {
    owner: location?.owner ?? 'integr8',
    keyConfigured: currentStorageCredentialsKey() !== undefined,
    account: account === undefined ? null : accountBody(account),
    move: move === undefined ? null : moveBody(move),
    instructions: {
      bucket: account?.bucket ?? suggestedCompanyBucket(slug),
      corsRules: companyBucketCorsRules(context.config),
    },
  };
}

function accountBody(account: StorageAccountRecord) {
  return {
    accountId: account.accountId,
    bucket: account.bucket,
    jurisdiction: account.jurisdiction,
    keyHint: account.keyHint,
    hasAnalyticsToken: account.analyticsTokenSealed !== null,
    status: account.status,
    checkedAt: iso(account.checkedAt),
    problem: account.problem,
    problemSince: isoOrNull(account.problemSince),
  };
}

function moveBody(move: StorageMove) {
  return {
    status: move.status,
    fromOwner: move.fromOwner,
    toOwner: move.toOwner,
    filesTotal: move.filesTotal,
    filesMoved: move.filesMoved,
    bytesMoved: move.bytesMoved,
    lastError: move.lastError,
    reason: move.reason,
    startedAt: iso(move.startedAt),
    finishedAt: isoOrNull(move.finishedAt),
  };
}

async function companyOrThrow(tenantId: string) {
  const tenant = await getPlatformDataSource().tenants.findById(tenantId);
  if (tenant === undefined) {
    throw notFound(`No company with id ${tenantId}`);
  }
  return tenant;
}

export const getStorageAccountRoute = defineRoute({
  method: 'get',
  path: '/v1/platform/companies/:tenantId/storage/account',
  operationId: 'getCompanyStorageAccount',
  summary: "Where a company's files are kept, and its own Cloudflare account if it has one",
  description:
    "Whose Cloudflare account the company's bucket is in, the company account (never its key: the id's last four characters only), the latest move between accounts, and what the company is asked to set up.",
  tags: ['platform'],
  security: 'platform',
  params: tenantParams,
  query: noSchema,
  body: noSchema,
  responses: {
    200: { description: 'Where the files are.', schema: accountViewSchema },
    404: { description: 'No such company.' },
  },
  handler: async ({ params }, context) => {
    const tenant = await companyOrThrow(params.tenantId);
    return { status: 200, body: await accountView(context, tenant.id, tenant.slug) };
  },
});

export const setStorageAccountRoute = defineRoute({
  method: 'put',
  path: '/v1/platform/companies/:tenantId/storage/account',
  operationId: 'setCompanyStorageAccount',
  summary: "Use the company's own Cloudflare account, or replace its key",
  description:
    "Checks the key first: it must write, read, list and delete a test file in the bucket, and the bucket's CORS rules must answer the apps' origins. On any problem nothing changes (422 `storage_account_check_failed`, each problem in words). For a company on Integr8's account, new uploads go to its own bucket at once and the worker copies the existing files across. For a company already on this account and bucket, the key is replaced. The key and secret are sealed and never returned. Full staff sessions only; a reason is required; recorded in the platform audit log.",
  tags: ['platform'],
  security: 'platform',
  params: tenantParams,
  query: noSchema,
  body: z.object({
    accountId: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-f0-9]{32}$/u),
    bucket: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u),
    jurisdiction: z.enum(STORAGE_JURISDICTIONS).default('default'),
    accessKeyId: z.string().trim().min(8).max(200),
    secretAccessKey: z.string().trim().min(8).max(500),
    /** An Account Analytics: Read token, so the nightly check can compare with Cloudflare. */
    analyticsToken: z.string().trim().min(8).max(500).nullable().default(null),
    reason: z.string().trim().min(5).max(500),
  }),
  responses: {
    200: { description: 'Saved.', schema: accountViewSchema },
    404: { description: 'No such company.' },
    409: {
      description:
        'Files are moving already (`storage_move_in_progress`), the company is on another account or bucket of its own (`storage_account_differs`: go back to Integr8 first), or it has no storage yet (`storage_not_ready`).',
    },
    422: { description: 'The check failed (`storage_account_check_failed`); nothing changed.' },
    503: { description: 'This server has no `STORAGE_CREDENTIALS_KEY` (`storage_key_missing`).' },
  },
  handler: async ({ params, body }, context) => {
    const tenant = await companyOrThrow(params.tenantId);
    const key = currentStorageCredentialsKey();
    if (key === undefined) {
      throw new ApiError(
        503,
        'storage_key_missing',
        'This server cannot keep a company storage key: STORAGE_CREDENTIALS_KEY is not set.',
      );
    }
    const registry = getPlatformDataSource().storage;
    const [location, existing, move] = await Promise.all([
      registry.find(tenant.id),
      registry.account(tenant.id),
      registry.currentMove(tenant.id),
    ]);
    if (location?.purgedAt !== null) {
      throw conflict('storage_not_ready', 'This company has no file storage yet.');
    }
    if (move?.status === 'running') {
      throw conflict(
        'storage_move_in_progress',
        'Files are still moving between accounts. Wait for the move to finish.',
      );
    }
    const replacing = location.owner === 'company';
    if (replacing && (existing?.accountId !== body.accountId || existing.bucket !== body.bucket)) {
      throw conflict(
        'storage_account_differs',
        'The company keeps its files in another account or bucket of its own. Move it back to Integr8 first.',
      );
    }

    const problems = await checkNewAccount({
      media: context.services.media,
      config: context.config,
      keys: {
        accountId: body.accountId,
        accessKeyId: body.accessKeyId,
        secretAccessKey: body.secretAccessKey,
        jurisdiction: body.jurisdiction,
      },
      bucket: body.bucket,
    });
    if (problems.length > 0) {
      throw unprocessable(
        'storage_account_check_failed',
        problems.join(' '),
        problems.map((message) => ({
          field: 'body',
          code: 'storage_account_check_failed',
          message,
        })),
      );
    }

    const sealed = {
      accessKeyIdSealed: sealStorageCredential(body.accessKeyId, key, tenant.id, 'accessKeyId'),
      secretAccessKeySealed: sealStorageCredential(
        body.secretAccessKey,
        key,
        tenant.id,
        'secretAccessKey',
      ),
      analyticsTokenSealed:
        body.analyticsToken === null
          ? null
          : sealStorageCredential(body.analyticsToken, key, tenant.id, 'analyticsToken'),
      keyHint: keyHint(body.accessKeyId),
    };

    if (replacing) {
      await registry.replaceAccountKey(tenant.id, sealed);
    } else {
      try {
        await registry.startMove({
          tenantId: tenant.id,
          toBucket: body.bucket,
          toOwner: 'company',
          reason: body.reason,
          startedBy: context.platform.platformUserId,
          account: {
            accountId: body.accountId,
            bucket: body.bucket,
            jurisdiction: body.jurisdiction,
            ...sealed,
          },
        });
      } catch (error) {
        if (error instanceof StorageMoveInProgressError) {
          throw conflict('storage_move_in_progress', 'Files are already moving.');
        }
        throw error;
      }
    }

    await recordPlatformAction(context, {
      action: replacing ? 'storage.account_key_replaced' : 'storage.account_started',
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      targetKind: 'tenant',
      targetId: tenant.id,
      reason: body.reason,
      // Never the key: where it points, and its last four characters.
      metadata: {
        accountId: body.accountId,
        bucket: body.bucket,
        jurisdiction: body.jurisdiction,
        keyHint: sealed.keyHint,
        analyticsToken: body.analyticsToken !== null,
      },
    });
    return { status: 200, body: await accountView(context, tenant.id, tenant.slug) };
  },
});

export const checkStorageAccountRoute = defineRoute({
  method: 'post',
  path: '/v1/platform/companies/:tenantId/storage/account/check',
  operationId: 'checkCompanyStorageAccount',
  summary: "Check the company's own Cloudflare key now",
  description:
    'Runs the nightly check at once (a test file written, read, listed and deleted) and records the answer: a key that works again lets uploads through, one that fails refuses them. Full staff sessions only.',
  tags: ['platform'],
  security: 'platform',
  params: tenantParams,
  query: noSchema,
  body: noSchema,
  responses: {
    200: { description: 'Checked.', schema: accountViewSchema },
    404: { description: 'No such company, or it has no account of its own.' },
  },
  handler: async ({ params }, context) => {
    const tenant = await companyOrThrow(params.tenantId);
    const registry = getPlatformDataSource().storage;
    const account = await registry.account(tenant.id);
    if (account === undefined) {
      throw notFound('This company keeps its files in Integr8’s account.');
    }
    let problem: string | null;
    try {
      problem = await probeBucket(
        storageForRecord(context.services.media, account),
        account.bucket,
      );
    } catch (error) {
      problem = describeStorageError(error, 'reach', account.bucket);
    }
    await registry.recordAccountCheck(tenant.id, problem);
    return { status: 200, body: await accountView(context, tenant.id, tenant.slug) };
  },
});

export const leaveStorageAccountRoute = defineRoute({
  method: 'post',
  path: '/v1/platform/companies/:tenantId/storage/account/return',
  operationId: 'returnCompanyStorageToIntegr8',
  summary: "Move a company's files back to Integr8's account",
  description:
    "A new bucket in Integr8's account takes new uploads at once; the worker copies the files back, empties the company's bucket (which stays the company's) and then deletes the company's key from this server. Full staff sessions only; a reason is required; recorded in the platform audit log.",
  tags: ['platform'],
  security: 'platform',
  params: tenantParams,
  query: noSchema,
  body: z.object({ reason: z.string().trim().min(5).max(500) }),
  responses: {
    200: { description: 'Moving back.', schema: accountViewSchema },
    404: { description: 'No such company.' },
    409: {
      description:
        'The company is on Integr8’s account already (`storage_on_integr8`) or files are moving (`storage_move_in_progress`).',
    },
  },
  handler: async ({ params, body }, context) => {
    const tenant = await companyOrThrow(params.tenantId);
    const registry = getPlatformDataSource().storage;
    const location = await registry.find(tenant.id);
    if (location?.owner !== 'company') {
      throw conflict('storage_on_integr8', 'This company keeps its files in Integr8’s account.');
    }
    if (location.movingFrom !== null) {
      throw conflict('storage_move_in_progress', 'Files are still moving between accounts.');
    }
    const media = context.services.media;
    const bucket = media.bucketFor(tenant.id);
    await media.provision(bucket);
    try {
      await registry.startMove({
        tenantId: tenant.id,
        toBucket: bucket,
        toOwner: 'integr8',
        reason: body.reason,
        startedBy: context.platform.platformUserId,
      });
    } catch (error) {
      if (error instanceof StorageMoveInProgressError) {
        throw conflict('storage_move_in_progress', 'Files are already moving.');
      }
      throw error;
    }
    await recordPlatformAction(context, {
      action: 'storage.account_left',
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      targetKind: 'tenant',
      targetId: tenant.id,
      reason: body.reason,
      metadata: { bucket },
    });
    return { status: 200, body: await accountView(context, tenant.id, tenant.slug) };
  },
});

export const platformStorageAccountRoutes = [
  getStorageAccountRoute,
  setStorageAccountRoute,
  checkStorageAccountRoute,
  leaveStorageAccountRoute,
];
