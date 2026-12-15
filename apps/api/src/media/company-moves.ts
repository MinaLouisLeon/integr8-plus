import { toTenantId } from '@integr8/core';
import { getPlatformDataSource, type StorageMove, withTenant } from '@integr8/db';
import { randomUUID } from 'node:crypto';
import type { ApiConfig } from '../config.js';
import { corsOrigins } from '../config.js';
import { deliverStorageAccountFailing } from '../email/deliver.js';
import type { EmailSender } from '../email/sender.js';
import type { Logger } from '../http/logger.js';
import { storageFor, storageForRecord } from './company-accounts.js';
import type { CompanyAccountKeys, MediaStorage, ObjectStore } from './storage.js';
import { emptyBucket } from './tenant-storage.js';

/**
 * Moving a company's files between Integr8's account and its own, and keeping
 * an eye on its own key (P48 part B, steps 3, 6–8).
 */

export const MOVE_TASK = 'storage.move';
export const ACCOUNT_CHECK_TASK = 'storage.account_check';

/** Objects copied per company per turn, so one big company does not hold the worker. */
const MOVE_BATCH = 200;

/** Where the check writes its small object. Never a key the app writes. */
const PROBE_PREFIX = 'integr8-check';

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

/**
 * Whether a key can do everything the app needs in a bucket: write, read,
 * list and delete a small object. A problem in words, or null when it can.
 */
export async function probeBucket(storage: MediaStorage, bucket: string): Promise<string | null> {
  const store = storage.open(bucket);
  const key = `${PROBE_PREFIX}/${randomUUID()}`;
  const body = new TextEncoder().encode('Integr8 Plus storage check');
  let step = 'write';
  try {
    await store.put({ key, body, contentType: 'text/plain' });
    step = 'read';
    const read = await store.get(key);
    if (read === undefined || Buffer.compare(Buffer.from(read), Buffer.from(body)) !== 0) {
      return 'A test file written to the bucket did not read back the same.';
    }
    step = 'list';
    // One page is proof enough that listing is allowed; the bucket may be large.
    for await (const object of store.list()) {
      void object;
      break;
    }
    step = 'delete';
    await store.delete([key]);
    return null;
  } catch (error) {
    return describeStorageError(error, step, bucket);
  }
}

/** A storage error as words a member of staff can act on. Never the key. */
export function describeStorageError(error: unknown, step: string, bucket: string): string {
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : String(error);
  const text = `${name} ${message}`;
  if (text.includes('NoSuchBucket')) {
    return `The bucket "${bucket}" does not exist in this Cloudflare account.`;
  }
  if (/InvalidAccessKeyId|SignatureDoesNotMatch|Unauthorized|InvalidArgument/u.test(text)) {
    return 'Cloudflare does not accept this key: check the key id and the secret.';
  }
  if (/AccessDenied|Forbidden|403/u.test(text)) {
    return `The key cannot ${step} in the bucket "${bucket}": it needs Object Read & Write on that bucket.`;
  }
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|fetch failed|network/iu.test(text)) {
    return 'Cloudflare could not be reached. Check the account id, and try again.';
  }
  return `The key could not ${step} in the bucket: ${message.slice(0, 200)}`;
}

/**
 * Checks a company account before anything changes (step 3): the key works on
 * the bucket, and the bucket's CORS rules answer the apps' origins. Problems in
 * words; empty when it is ready.
 */
export async function checkNewAccount(input: {
  media: MediaStorage;
  config: ApiConfig;
  keys: CompanyAccountKeys;
  bucket: string;
}): Promise<string[]> {
  const storage = input.media.forAccount(input.keys);
  const problem = await probeBucket(storage, input.bucket);
  if (problem !== null) {
    return [problem];
  }
  const refused = await storage.corsRefusals(input.bucket, corsOrigins(input.config));
  return refused.length === 0
    ? []
    : [
        `The bucket's CORS rules do not allow uploads from ${refused.join(', ')}. Paste the rules from the instruction sheet into the bucket's settings.`,
      ];
}

/** The bucket name a company is asked to create in its own account. */
export function suggestedCompanyBucket(slug: string): string {
  return `integr8-files-${slug}`.slice(0, 63).replace(/-+$/u, '');
}

/** The CORS rules a company pastes into its bucket's settings (Cloudflare's JSON form). */
export function companyBucketCorsRules(config: ApiConfig): string {
  return JSON.stringify(
    [
      {
        AllowedOrigins: corsOrigins(config),
        AllowedMethods: ['PUT', 'GET', 'HEAD'],
        AllowedHeaders: ['content-type'],
        ExposeHeaders: ['ETag'],
        MaxAgeSeconds: 3600,
      },
    ],
    null,
    2,
  );
}

// ---------------------------------------------------------------------------
// Moving files
// ---------------------------------------------------------------------------

export interface MoveReport {
  moves: number;
  copied: number;
  finished: number;
  failures: { tenantId: string; message: string }[];
}

/**
 * One turn of every running move: copies up to a batch of objects not yet
 * across, and ends a move whose every object is across and that has no upload
 * still able to land in the old bucket.
 */
export async function runMoves(options: {
  media: MediaStorage;
  logger: Logger;
  workerId: string;
  force?: boolean;
}): Promise<MoveReport> {
  const report: MoveReport = { moves: 0, copied: 0, finished: 0, failures: [] };
  const platform = getPlatformDataSource();
  if (
    options.force !== true &&
    !(await platform.metering.claimTask(MOVE_TASK, { minutes: 1 }, options.workerId))
  ) {
    return report;
  }
  try {
    for (const move of await platform.storage.runningMoves()) {
      report.moves += 1;
      try {
        const outcome = await moveTurn(options.media, move);
        report.copied += outcome.copied;
        if (outcome.finished) {
          report.finished += 1;
          options.logger.info('Storage move finished', {
            tenantId: move.tenantId,
            to: move.toOwner,
          });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        report.failures.push({ tenantId: move.tenantId, message });
        await platform.storage.recordMoveProgress(move.id, {
          copied: 0,
          bytes: 0,
          error: describeStorageError(error, 'copy', move.toBucket),
        });
      }
    }
    await platform.metering.finishTask(MOVE_TASK);
  } catch (error) {
    await platform.metering.finishTask(
      MOVE_TASK,
      error instanceof Error ? error.message : String(error),
    );
    throw error;
  }
  return report;
}

async function moveTurn(
  media: MediaStorage,
  move: StorageMove,
): Promise<{ copied: number; finished: boolean }> {
  const registry = getPlatformDataSource().storage;
  const from = (await storageFor(media, move.tenantId, move.fromOwner)).open(move.fromBucket);
  const to = (await storageFor(media, move.tenantId, move.toOwner)).open(move.toBucket);

  let copied = 0;
  let bytes = 0;
  let listed = 0;
  let complete = true;
  for await (const object of from.list()) {
    listed += 1;
    if (object.key.startsWith(`${PROBE_PREFIX}/`)) {
      continue;
    }
    const there = await to.head(object.key);
    if (there?.byteSize === object.byteSize) {
      continue;
    }
    if (copied >= MOVE_BATCH) {
      complete = false;
      break;
    }
    await copyObject(from, to, object.key);
    copied += 1;
    bytes += object.byteSize;
  }

  await registry.recordMoveProgress(move.id, {
    copied,
    bytes,
    ...(complete ? { total: Math.max(listed, move.filesMoved + copied) } : {}),
    error: null,
  });

  if (!complete || copied > 0) {
    // Another turn confirms nothing new arrived before the move ends.
    return { copied, finished: false };
  }
  if ((await registry.openIntentsIn(move.tenantId, move.fromBucket)) > 0) {
    return { copied, finished: false };
  }

  // Everything is across. The old bucket goes: Integr8's is removed, a
  // company's own is emptied and left to the company.
  if (move.fromOwner === 'integr8') {
    await media.destroy(move.fromBucket);
  } else {
    await emptyBucket(from);
  }
  await registry.finishMove(move);
  return { copied, finished: true };
}

/** Copies one object and confirms what arrived is the same size. */
async function copyObject(from: ObjectStore, to: ObjectStore, key: string): Promise<void> {
  const head = await from.head(key);
  const body = await from.get(key);
  if (head === undefined || body === undefined) {
    // Deleted since it was listed: nothing to copy.
    return;
  }
  const stored = await to.put({ key, body, contentType: head.contentType });
  if (stored.byteSize !== head.byteSize) {
    throw new Error(
      `The copy of ${key} is ${String(stored.byteSize)} bytes, not ${String(head.byteSize)}.`,
    );
  }
}

// ---------------------------------------------------------------------------
// The nightly check of companies' own keys
// ---------------------------------------------------------------------------

export interface AccountCheckReport {
  checked: number;
  failing: { tenantId: string; problem: string }[];
  recovered: number;
}

/**
 * Checks every company account's key once a night (step 8). A key that has
 * just started failing tells the company's owners and admins by email; staff
 * see it on the dashboard. Uploads are refused while it fails.
 */
export async function checkCompanyAccounts(options: {
  media: MediaStorage;
  email: EmailSender;
  logger: Logger;
  workerId: string;
  force?: boolean;
}): Promise<AccountCheckReport> {
  const report: AccountCheckReport = { checked: 0, failing: [], recovered: 0 };
  const platform = getPlatformDataSource();
  if (
    options.force !== true &&
    !(await platform.metering.claimTask(ACCOUNT_CHECK_TASK, { hours: 20 }, options.workerId))
  ) {
    return report;
  }
  try {
    for (const account of await platform.storage.accounts()) {
      if (account.status === 'leaving') {
        continue;
      }
      report.checked += 1;
      let problem: string | null;
      try {
        problem = await probeBucket(storageForRecord(options.media, account), account.bucket);
      } catch (error) {
        problem =
          error instanceof Error && error.name === 'CompanyAccountUnavailableError'
            ? 'This server cannot open the saved key (STORAGE_CREDENTIALS_KEY is missing or changed). Enter the key again.'
            : describeStorageError(error, 'reach', account.bucket);
      }
      const change = await platform.storage.recordAccountCheck(account.tenantId, problem);
      if (problem !== null) {
        report.failing.push({ tenantId: account.tenantId, problem });
        options.logger.error('A company storage account is failing', {
          tenantId: account.tenantId,
          problem,
        });
      }
      if (change.recovered) {
        report.recovered += 1;
      }
      if (change.startedFailing && problem !== null) {
        await tellCompany(options, account.tenantId, problem);
      }
    }
    await platform.metering.finishTask(ACCOUNT_CHECK_TASK);
  } catch (error) {
    await platform.metering.finishTask(
      ACCOUNT_CHECK_TASK,
      error instanceof Error ? error.message : String(error),
    );
    throw error;
  }
  return report;
}

async function tellCompany(
  options: { email: EmailSender; logger: Logger },
  tenantId: string,
  problem: string,
): Promise<void> {
  const tenant = await getPlatformDataSource().tenants.findById(tenantId);
  if (tenant === undefined) {
    return;
  }
  const { people, locale } = await withTenant(toTenantId(tenantId), async (tx) => ({
    people: (await tx.tenantUsers.list()).filter(
      (member) =>
        member.status === 'active' && (member.role === 'owner' || member.role === 'admin'),
    ),
    locale: (await tx.settings.get()).locale,
  }));
  for (const person of people) {
    await deliverStorageAccountFailing({
      sender: options.email,
      logger: options.logger,
      tenantId,
      email: person.email,
      companyName: tenant.name,
      problem,
      locale: locale === 'ar' ? 'ar' : 'en',
    });
  }
}
