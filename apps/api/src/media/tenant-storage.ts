import {
  getPlatformDataSource,
  type StorageOwner,
  type TenantBucket,
  withTenant,
} from '@integr8/db';
import { ApiError } from '../http/errors.js';
import { MovingStore, storageFor } from './company-accounts.js';
import type { MediaStorage, ObjectStore } from './storage.js';

/**
 * A company's bucket: creating it, reaching it, and removing it.
 *
 * Provisioning and purging are platform operations, run by the worker and the
 * `storage` command as the schema owner — never while serving a company's
 * request. A request only reads which bucket is its own, through its tenant
 * transaction, which is what {@link getStorage} does.
 */

export class StorageNotReadyError extends Error {
  constructor(tenantId: string, reason: 'not_provisioned' | 'purged' | 'provider_changed') {
    super(`Storage for company ${tenantId} is not available: ${reason}.`);
    this.name = 'StorageNotReadyError';
    this.reason = reason;
  }

  readonly reason: 'not_provisioned' | 'purged' | 'provider_changed';
}

/**
 * The bucket feature code reads and writes a company's files in.
 *
 * The one entry point, so that the provider behind it can change without any
 * route, job or test knowing.
 */
export async function getStorage(media: MediaStorage, tenantId: string): Promise<ObjectStore> {
  const location = await withTenant(tenantId, (tx) => tx.files.storageLocation());
  if (location === undefined) {
    throw new StorageNotReadyError(tenantId, 'not_provisioned');
  }
  if (location.purged) {
    throw new StorageNotReadyError(tenantId, 'purged');
  }
  if (location.provider !== media.provider) {
    throw new StorageNotReadyError(tenantId, 'provider_changed');
  }
  // The bucket may be in the company's own Cloudflare account (P48), and while
  // files move between accounts, reads fall back to the bucket they are leaving.
  const current = (await storageFor(media, tenantId, location.owner)).open(location.bucket);
  if (location.movingFrom === null) {
    return current;
  }
  const previous = (await storageFor(media, tenantId, location.movingFrom.owner)).open(
    location.movingFrom.bucket,
  );
  return new MovingStore(current, previous);
}

/**
 * Refuses an upload when the company's own Cloudflare key stopped working
 * (P48 D6): 503 `storage_unavailable`, rather than quietly falling back to
 * Integr8's account. Returns whose account the bucket is in.
 */
export async function storageOwnerForUpload(tenantId: string): Promise<StorageOwner> {
  const registry = getPlatformDataSource().storage;
  const location = await registry.find(tenantId);
  const owner = location?.owner ?? 'integr8';
  if (owner === 'company') {
    const account = await registry.account(tenantId);
    if (account === undefined || account.status === 'failing') {
      throw new ApiError(
        503,
        'storage_unavailable',
        "This company's file storage cannot be reached right now, so nothing can be uploaded. Integr8 has been told; try again later.",
      );
    }
  }
  return owner;
}

/** Creates a company's bucket and records it. Safe to repeat. */
export async function provisionTenantStorage(
  media: MediaStorage,
  tenantId: string,
): Promise<TenantBucket> {
  const registry = getPlatformDataSource().storage;
  const existing = await registry.find(tenantId);
  if (existing !== undefined) {
    if (existing.provider !== media.provider) {
      throw new Error(
        `Company ${tenantId} keeps its files in ${existing.provider}, not ${media.provider}. Moving a company between providers is not supported.`,
      );
    }
    if (existing.purgedAt === null && existing.owner === 'integr8') {
      // Re-applying settings is cheap and repairs a bucket whose CORS rules
      // drifted. Never for a bucket in a company's own account (P48): its
      // settings are the company's, and Integr8's key cannot reach it.
      await media.provision(existing.bucket);
    }
    return existing;
  }
  const bucket = media.bucketFor(tenantId);
  await media.provision(bucket);
  return registry.record({ tenantId, provider: media.provider, bucket });
}

/**
 * The bucket company exports live in (P15).
 *
 * Not the company's own bucket, which is where they started: the purge destroys
 * that bucket, so an export kept there would be deleted by the very act it
 * exists to justify — and `tenant_exports` would go on saying the archive was
 * ready long after it was gone.
 *
 * One bucket for the platform, outliving every company in it, and keyed by
 * company inside. No customer's storage registry ever points at it, so no
 * tenant request can reach it.
 */
export const EXPORTS_BUCKET_KEY = 'platform-exports';

export async function getExportStore(media: MediaStorage): Promise<ObjectStore> {
  const bucket = media.bucketFor(EXPORTS_BUCKET_KEY);
  // Idempotent, and exports are rare enough that repairing the bucket's
  // settings on the way past costs nothing worth saving.
  await media.provision(bucket);
  return media.open(bucket);
}

/** Where one company's export archive lives inside that bucket. */
export const exportKey = (tenantId: string, exportId: string) =>
  `exports/${tenantId}/${exportId}.json.gz`;

/**
 * Removes every file a company has, from storage and from the ledger.
 *
 * Bytes first, then records: if the bucket cannot be emptied, the ledger still
 * says what is in it. Running it again after a failure finishes the job.
 */
export async function purgeTenantStorage(
  media: MediaStorage,
  tenantId: string,
): Promise<{ bucket: string | null; files: number; intents: number }> {
  const registry = getPlatformDataSource().storage;
  const existing = await registry.find(tenantId);
  if (existing === undefined) {
    return { bucket: null, files: 0, intents: 0 };
  }
  if (existing.provider !== media.provider) {
    throw new Error(
      `Company ${tenantId} keeps its files in ${existing.provider}; run this with MEDIA_STORAGE=${existing.provider}.`,
    );
  }
  // A bucket in the company's own account is emptied, never removed: the
  // bucket and the account are the company's (P48 step 13).
  for (const place of [
    { bucket: existing.bucket, owner: existing.owner },
    ...(existing.movingFrom === null ? [] : [existing.movingFrom]),
  ]) {
    if (place.owner === 'integr8') {
      await media.destroy(place.bucket);
    } else {
      await emptyBucket((await storageFor(media, tenantId, 'company')).open(place.bucket));
    }
  }
  const removed = await registry.purgeRecords(tenantId);
  return { bucket: existing.bucket, ...removed };
}

/** Deletes every object in a bucket, leaving the bucket. */
export async function emptyBucket(store: ObjectStore): Promise<number> {
  const keys: string[] = [];
  for await (const object of store.list()) {
    keys.push(object.key);
  }
  await store.delete(keys);
  await store.abortIncompleteUploads(new Date(Date.now() + 24 * 60 * 60 * 1000));
  return keys.length;
}
