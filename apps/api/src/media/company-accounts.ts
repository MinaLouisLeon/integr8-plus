import { getPlatformDataSource, type StorageAccountRecord, type StorageOwner } from '@integr8/db';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type {
  CompanyAccountKeys,
  DownloadRequest,
  MediaStorage,
  ObjectStore,
  StoredObject,
} from './storage.js';

/**
 * A company's own Cloudflare account (P48 part B).
 *
 * The key a company makes for its one bucket is kept here sealed, the way ETA
 * credentials are: AES-256-GCM under `STORAGE_CREDENTIALS_KEY`, a fresh nonce
 * each time, and the company and the field bound in, so a ciphertext copied to
 * another company or another column does not open. It is opened only on the
 * server, to reach the bucket, and never returned, logged or exported.
 */

const SEALED_PREFIX = 'stor1';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export type StorageCredentialField = 'accessKeyId' | 'secretAccessKey' | 'analyticsToken';

/** The key's 32 bytes, from the setting's base64. */
export function storageCredentialsKey(value: string | undefined): Buffer | undefined {
  if (value === undefined) {
    return undefined;
  }
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32) {
    throw new Error('STORAGE_CREDENTIALS_KEY must be 32 bytes');
  }
  return key;
}

function additionalData(tenantId: string, field: StorageCredentialField): Buffer {
  return Buffer.from(`storage:${tenantId}:${field}`, 'utf8');
}

export function sealStorageCredential(
  plaintext: string,
  key: Buffer,
  tenantId: string,
  field: StorageCredentialField,
): string {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(additionalData(tenantId, field));
  const sealed = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return [SEALED_PREFIX, nonce.toString('base64url'), sealed.toString('base64url')].join('.');
}

/** Throws when the value is not this key's ciphertext for this company and field. */
export function openStorageCredential(
  sealed: string,
  key: Buffer,
  tenantId: string,
  field: StorageCredentialField,
): string {
  const [prefix, nonce, payload, extra] = sealed.split('.');
  if (prefix !== SEALED_PREFIX || nonce === undefined || payload === undefined || extra) {
    throw new Error('Not a sealed storage credential');
  }
  const bytes = Buffer.from(payload, 'base64url');
  if (bytes.length <= TAG_BYTES) {
    throw new Error('Sealed storage credential is too short');
  }
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64url'));
  decipher.setAAD(additionalData(tenantId, field));
  decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
  return Buffer.concat([
    decipher.update(bytes.subarray(0, bytes.length - TAG_BYTES)),
    decipher.final(),
  ]).toString('utf8');
}

/** What a screen may show of a key id: its last four characters. */
export function keyHint(accessKeyId: string): string {
  return accessKeyId.trim().slice(-4);
}

// ---------------------------------------------------------------------------
// The key the process seals with, set once when the services are built.
// ---------------------------------------------------------------------------

let processKey: Buffer | undefined;

/** Called when the API or worker builds its services. */
export function useStorageCredentialsKey(key: Buffer | undefined): void {
  processKey = key;
}

export function currentStorageCredentialsKey(): Buffer | undefined {
  return processKey;
}

/** A company account cannot be opened: no key on this server, or the key does not open it. */
export class CompanyAccountUnavailableError extends Error {
  constructor(
    readonly tenantId: string,
    readonly reason: 'key_missing' | 'not_found' | 'unsealable',
  ) {
    super(`The company ${tenantId}'s own storage account cannot be opened: ${reason}.`);
    this.name = 'CompanyAccountUnavailableError';
  }
}

/** The account's key, opened. */
export function accountKeys(record: StorageAccountRecord): CompanyAccountKeys {
  const key = processKey;
  if (key === undefined) {
    throw new CompanyAccountUnavailableError(record.tenantId, 'key_missing');
  }
  try {
    return {
      accountId: record.accountId,
      accessKeyId: openStorageCredential(
        record.accessKeyIdSealed,
        key,
        record.tenantId,
        'accessKeyId',
      ),
      secretAccessKey: openStorageCredential(
        record.secretAccessKeySealed,
        key,
        record.tenantId,
        'secretAccessKey',
      ),
      jurisdiction: record.jurisdiction,
    };
  } catch {
    throw new CompanyAccountUnavailableError(record.tenantId, 'unsealable');
  }
}

/** The analytics token, opened, when the company gave one. */
export function analyticsToken(record: StorageAccountRecord): string | undefined {
  const key = processKey;
  if (key === undefined || record.analyticsTokenSealed === null) {
    return undefined;
  }
  try {
    return openStorageCredential(
      record.analyticsTokenSealed,
      key,
      record.tenantId,
      'analyticsToken',
    );
  } catch {
    return undefined;
  }
}

/**
 * Opened accounts, kept while their record is unchanged: one S3 client per
 * company rather than one per request.
 */
const opened = new Map<string, { stamp: number; storage: MediaStorage }>();

/** Where a bucket that belongs to `owner` is reached: Integr8's account, or the company's. */
export async function storageFor(
  media: MediaStorage,
  tenantId: string,
  owner: StorageOwner,
): Promise<MediaStorage> {
  if (owner === 'integr8') {
    return media;
  }
  const record = await getPlatformDataSource().storage.account(tenantId);
  if (record === undefined) {
    throw new CompanyAccountUnavailableError(tenantId, 'not_found');
  }
  return storageForRecord(media, record);
}

export function storageForRecord(media: MediaStorage, record: StorageAccountRecord): MediaStorage {
  const stamp = record.updatedAt.getTime();
  const cached = opened.get(record.tenantId);
  if (cached?.stamp === stamp) {
    return cached.storage;
  }
  const storage = media.forAccount(accountKeys(record));
  opened.set(record.tenantId, { stamp, storage });
  return storage;
}

// ---------------------------------------------------------------------------
// Reading through a move
// ---------------------------------------------------------------------------

/**
 * A company's bucket while its files move from another one (P48 step 6).
 *
 * New things are written to the bucket the company is moving to. A read looks
 * there first and, for an object not copied yet, in the bucket it is leaving,
 * so every file opens throughout. An upload begun in the old bucket before the
 * move is finished there; the move copies it afterwards.
 */
export class MovingStore implements ObjectStore {
  constructor(
    private readonly to: ObjectStore,
    private readonly from: ObjectStore,
  ) {}

  get bucket(): string {
    return this.to.bucket;
  }

  createUpload(input: Parameters<ObjectStore['createUpload']>[0]) {
    return this.to.createUpload(input);
  }

  createMultipartUpload(input: Parameters<ObjectStore['createMultipartUpload']>[0]) {
    return this.to.createMultipartUpload(input);
  }

  createPartUploads(input: Parameters<ObjectStore['createPartUploads']>[0]) {
    return this.either((store) => store.createPartUploads(input));
  }

  listParts(input: Parameters<ObjectStore['listParts']>[0]) {
    return this.either((store) => store.listParts(input));
  }

  completeMultipartUpload(input: Parameters<ObjectStore['completeMultipartUpload']>[0]) {
    return this.either((store) => store.completeMultipartUpload(input));
  }

  async abortMultipartUpload(input: Parameters<ObjectStore['abortMultipartUpload']>[0]) {
    await Promise.allSettled([
      this.to.abortMultipartUpload(input),
      this.from.abortMultipartUpload(input),
    ]);
  }

  async head(key: string): Promise<StoredObject | undefined> {
    return (await this.to.head(key)) ?? (await this.from.head(key));
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    return (await this.to.get(key)) ?? (await this.from.get(key));
  }

  put(input: Parameters<ObjectStore['put']>[0]): Promise<StoredObject> {
    return this.to.put(input);
  }

  async delete(keys: readonly string[]): Promise<void> {
    await this.to.delete(keys);
    await this.from.delete(keys);
  }

  async createDownload(input: DownloadRequest): Promise<{ url: string; expiresAt: Date }> {
    const store = (await this.to.head(input.key)) === undefined ? this.from : this.to;
    return store.createDownload(input);
  }

  async *list(): AsyncIterable<{ key: string; byteSize: number }> {
    const seen = new Set<string>();
    for await (const object of this.to.list()) {
      seen.add(object.key);
      yield object;
    }
    for await (const object of this.from.list()) {
      if (!seen.has(object.key)) {
        yield object;
      }
    }
  }

  async abortIncompleteUploads(startedBefore: Date): Promise<number> {
    return (
      (await this.to.abortIncompleteUploads(startedBefore)) +
      (await this.from.abortIncompleteUploads(startedBefore))
    );
  }

  /** An upload in parts lives in one bucket; whichever knows its id answers. */
  private async either<T>(call: (store: ObjectStore) => Promise<T>): Promise<T> {
    try {
      return await call(this.to);
    } catch (first) {
      try {
        return await call(this.from);
      } catch {
        throw first;
      }
    }
  }
}
