import { type TenantId, toTenantId } from '@integr8/core';
import { type Kysely, sql } from 'kysely';
import type {
  Database,
  StorageAccountStatus,
  StorageJurisdiction,
  StorageMoveStatus,
  StorageOwner,
  StorageProvider,
} from '../schema.js';

export interface TenantBucket {
  tenantId: TenantId;
  provider: StorageProvider;
  bucket: string;
  provisionedAt: Date;
  purgedAt: Date | null;
  /** Whose Cloudflare account the bucket is in (P48). */
  owner: StorageOwner;
  /** While files move into `bucket`, the bucket they are leaving and whose it is. */
  movingFrom: { bucket: string; owner: StorageOwner } | null;
}

/**
 * A company's own Cloudflare account (P48), as stored: the key and secret are
 * sealed by the API and opened only there.
 */
export interface StorageAccountRecord {
  tenantId: string;
  accountId: string;
  bucket: string;
  jurisdiction: StorageJurisdiction;
  accessKeyIdSealed: string;
  secretAccessKeySealed: string;
  analyticsTokenSealed: string | null;
  keyHint: string;
  status: StorageAccountStatus;
  checkedAt: Date;
  problem: string | null;
  problemSince: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface StorageMove {
  id: string;
  tenantId: string;
  fromBucket: string;
  fromOwner: StorageOwner;
  toBucket: string;
  toOwner: StorageOwner;
  status: StorageMoveStatus;
  filesTotal: number;
  filesMoved: number;
  bytesMoved: number;
  lastError: string | null;
  reason: string;
  startedBy: string | null;
  startedAt: Date;
  finishedAt: Date | null;
}

/**
 * Which bucket each company has, and the platform's side of removing a
 * company's media.
 *
 * On the owner connection: provisioning happens as a company is created, before
 * any request of its own, and purging removes ledger rows the runtime role is
 * not allowed to delete.
 */
export class StorageRegistry {
  constructor(private readonly db: Kysely<Database>) {}

  async find(tenantId: string): Promise<TenantBucket | undefined> {
    const row = await this.db
      .selectFrom('tenant_storage')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    return row === undefined ? undefined : toBucket(row);
  }

  /** Records a provisioned bucket. Idempotent: provisioning twice returns the first record. */
  async record(input: {
    tenantId: string;
    provider: StorageProvider;
    bucket: string;
  }): Promise<TenantBucket> {
    await this.db
      .insertInto('tenant_storage')
      .values({ tenant_id: input.tenantId, provider: input.provider, bucket: input.bucket })
      .onConflict((conflict) => conflict.column('tenant_id').doNothing())
      .execute();
    return (await this.find(input.tenantId))!;
  }

  /** Every company with a bucket that has not been purged, for maintenance to visit. */
  async listActive(): Promise<TenantBucket[]> {
    const rows = await this.db
      .selectFrom('tenant_storage')
      .selectAll()
      .where('purged_at', 'is', null)
      .orderBy('provisioned_at')
      .execute();
    return rows.map(toBucket);
  }

  /**
   * Removes a company's media records, after its objects and bucket are gone.
   *
   * Ledger rows first, so the usage trigger winds the rollup down to zero, then
   * the rollup and any intents, then the bucket record is marked purged — kept,
   * so the fact that a bucket existed and was emptied is not lost with it.
   */
  async purgeRecords(tenantId: string): Promise<{ files: number; intents: number }> {
    return this.db.transaction().execute(async (trx) => {
      const files = await trx
        .deleteFrom('files')
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      const intents = await trx
        .deleteFrom('upload_intents')
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      await trx.deleteFrom('tenant_storage_usage').where('tenant_id', '=', tenantId).execute();
      await trx
        .updateTable('tenant_storage')
        .set({ purged_at: sql<Date>`now()`, moving_from_bucket: null, moving_from_owner: null })
        .where('tenant_id', '=', tenantId)
        .execute();
      // A company's own key goes with its files (P48): its bucket is its own.
      await trx.deleteFrom('tenant_storage_accounts').where('tenant_id', '=', tenantId).execute();
      await trx
        .updateTable('storage_moves')
        .set({ status: 'abandoned', finished_at: sql<Date>`now()` })
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'running')
        .execute();
      return { files: Number(files.numDeletedRows), intents: Number(intents.numDeletedRows) };
    });
  }

  // -------------------------------------------------------------------------
  // A company's own Cloudflare account (P48)
  // -------------------------------------------------------------------------

  async account(tenantId: string): Promise<StorageAccountRecord | undefined> {
    const row = await this.db
      .selectFrom('tenant_storage_accounts')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    return row === undefined ? undefined : toAccount(row);
  }

  /** Every company account, for the nightly check. */
  async accounts(): Promise<StorageAccountRecord[]> {
    return (
      await this.db
        .selectFrom('tenant_storage_accounts')
        .selectAll()
        .orderBy('created_at')
        .execute()
    ).map(toAccount);
  }

  /**
   * Points a company's storage at another bucket and starts moving its files
   * there, in one transaction: from this moment uploads go to the new bucket,
   * and reads fall back to the old one until the move ends.
   *
   * `account` is written (or replaced) when the new bucket is the company's
   * own; going back to Integr8 marks the existing account as leaving, so its
   * key still opens the old bucket while files are copied out.
   */
  async startMove(input: {
    tenantId: string;
    toBucket: string;
    toOwner: StorageOwner;
    reason: string;
    startedBy: string | null;
    account?: {
      accountId: string;
      bucket: string;
      jurisdiction: StorageJurisdiction;
      accessKeyIdSealed: string;
      secretAccessKeySealed: string;
      analyticsTokenSealed: string | null;
      keyHint: string;
    };
  }): Promise<StorageMove> {
    return this.db.transaction().execute(async (trx) => {
      const current = await trx
        .selectFrom('tenant_storage')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .forUpdate()
        .executeTakeFirst();
      // No row, or a purged one: nothing to move.
      if (current?.purged_at !== null) {
        throw new Error(`Company ${input.tenantId} has no storage to move.`);
      }
      if (current.moving_from_bucket !== null) {
        throw new StorageMoveInProgressError(input.tenantId);
      }
      if (input.account !== undefined) {
        const values = {
          account_id: input.account.accountId,
          bucket: input.account.bucket,
          jurisdiction: input.account.jurisdiction,
          access_key_id_sealed: input.account.accessKeyIdSealed,
          secret_access_key_sealed: input.account.secretAccessKeySealed,
          analytics_token_sealed: input.account.analyticsTokenSealed,
          key_hint: input.account.keyHint,
          status: 'active' as const,
          checked_at: sql<Date>`now()`,
          problem: null,
          problem_since: null,
          updated_at: sql<Date>`now()`,
        };
        await trx
          .insertInto('tenant_storage_accounts')
          .values({ tenant_id: input.tenantId, created_by: input.startedBy, ...values })
          .onConflict((conflict) => conflict.column('tenant_id').doUpdateSet(values))
          .execute();
      } else if (input.toOwner === 'integr8') {
        await trx
          .updateTable('tenant_storage_accounts')
          .set({
            status: 'leaving',
            problem: null,
            problem_since: null,
            updated_at: sql<Date>`now()`,
          })
          .where('tenant_id', '=', input.tenantId)
          .execute();
      }
      await trx
        .updateTable('tenant_storage')
        .set({
          bucket: input.toBucket,
          owner: input.toOwner,
          moving_from_bucket: current.bucket,
          moving_from_owner: current.owner,
        })
        .where('tenant_id', '=', input.tenantId)
        .execute();
      const move = await trx
        .insertInto('storage_moves')
        .values({
          tenant_id: input.tenantId,
          from_bucket: current.bucket,
          from_owner: current.owner,
          to_bucket: input.toBucket,
          to_owner: input.toOwner,
          reason: input.reason,
          started_by: input.startedBy,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      return toMove(move);
    });
  }

  /** Replaces a company account's key in place, after it was checked (P48). */
  async replaceAccountKey(
    tenantId: string,
    input: {
      accessKeyIdSealed: string;
      secretAccessKeySealed: string;
      analyticsTokenSealed: string | null;
      keyHint: string;
    },
  ): Promise<StorageAccountRecord | undefined> {
    const row = await this.db
      .updateTable('tenant_storage_accounts')
      .set({
        access_key_id_sealed: input.accessKeyIdSealed,
        secret_access_key_sealed: input.secretAccessKeySealed,
        analytics_token_sealed: input.analyticsTokenSealed,
        key_hint: input.keyHint,
        status: sql<StorageAccountStatus>`case when status = 'leaving' then 'leaving' else 'active' end`,
        problem: null,
        problem_since: null,
        checked_at: sql<Date>`now()`,
        updated_at: sql<Date>`now()`,
      })
      .where('tenant_id', '=', tenantId)
      .returningAll()
      .executeTakeFirst();
    return row === undefined ? undefined : toAccount(row);
  }

  /**
   * Records the nightly check's answer. Returns whether the account has just
   * started failing, so the caller tells people once rather than every night.
   */
  async recordAccountCheck(
    tenantId: string,
    problem: string | null,
  ): Promise<{ startedFailing: boolean; recovered: boolean }> {
    return this.db.transaction().execute(async (trx) => {
      const before = await trx
        .selectFrom('tenant_storage_accounts')
        .select(['status'])
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();
      if (before === undefined) {
        return { startedFailing: false, recovered: false };
      }
      if (before.status === 'leaving') {
        // Files are being copied out; a failing key shows on the move instead.
        await trx
          .updateTable('tenant_storage_accounts')
          .set({ checked_at: sql<Date>`now()` })
          .where('tenant_id', '=', tenantId)
          .execute();
        return { startedFailing: false, recovered: false };
      }
      await trx
        .updateTable('tenant_storage_accounts')
        .set(
          problem === null
            ? { status: 'active', problem: null, problem_since: null, checked_at: sql<Date>`now()` }
            : {
                status: 'failing',
                problem,
                problem_since: sql<Date>`coalesce(problem_since, now())`,
                checked_at: sql<Date>`now()`,
              },
        )
        .where('tenant_id', '=', tenantId)
        .execute();
      return {
        startedFailing: problem !== null && before.status !== 'failing',
        recovered: problem === null && before.status === 'failing',
      };
    });
  }

  async currentMove(tenantId: string): Promise<StorageMove | undefined> {
    const row = await this.db
      .selectFrom('storage_moves')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .orderBy('started_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    return row === undefined ? undefined : toMove(row);
  }

  async runningMoves(): Promise<StorageMove[]> {
    return (
      await this.db
        .selectFrom('storage_moves')
        .selectAll()
        .where('status', '=', 'running')
        .orderBy('started_at')
        .execute()
    ).map(toMove);
  }

  async recordMoveProgress(
    moveId: string,
    input: { copied: number; bytes: number; total?: number; error?: string | null },
  ): Promise<void> {
    await this.db
      .updateTable('storage_moves')
      .set((eb) => ({
        files_moved: eb('files_moved', '+', input.copied),
        bytes_moved: sql<number>`${eb.ref('bytes_moved')} + ${input.bytes}`,
        ...(input.total === undefined ? {} : { files_total: input.total }),
        ...(input.error === undefined ? {} : { last_error: input.error }),
      }))
      .where('id', '=', moveId)
      .execute();
  }

  /**
   * Whether an upload begun before the move may still land in the old bucket:
   * the move cannot finish while one could.
   */
  async openIntentsIn(tenantId: string, bucket: string): Promise<number> {
    const row = await this.db
      .selectFrom('upload_intents')
      .select((eb) => eb.fn.countAll<string>().as('open'))
      .where('tenant_id', '=', tenantId)
      .where('bucket', '=', bucket)
      .where('expires_at', '>', sql<Date>`now()`)
      .executeTakeFirstOrThrow();
    return Number(row.open);
  }

  /**
   * Ends a move once every object is across: every file row now names the new
   * bucket, the old one is forgotten, and a company account the company left
   * is deleted with its key.
   */
  async finishMove(move: StorageMove): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('files')
        .set({ bucket: move.toBucket })
        .where('tenant_id', '=', move.tenantId)
        .where('bucket', '=', move.fromBucket)
        .execute();
      await trx
        .updateTable('tenant_storage')
        .set({ moving_from_bucket: null, moving_from_owner: null })
        .where('tenant_id', '=', move.tenantId)
        .where('moving_from_bucket', '=', move.fromBucket)
        .execute();
      if (move.toOwner === 'integr8') {
        await trx
          .deleteFrom('tenant_storage_accounts')
          .where('tenant_id', '=', move.tenantId)
          .execute();
      }
      await trx
        .updateTable('storage_moves')
        .set({ status: 'done', finished_at: sql<Date>`now()`, last_error: null })
        .where('id', '=', move.id)
        .execute();
    });
  }
}

/** A company already moving its files cannot start another move. */
export class StorageMoveInProgressError extends Error {
  constructor(tenantId: string) {
    super(`Company ${tenantId} is already moving its files.`);
    this.name = 'StorageMoveInProgressError';
  }
}

function toAccount(row: {
  tenant_id: string;
  account_id: string;
  bucket: string;
  jurisdiction: StorageJurisdiction;
  access_key_id_sealed: string;
  secret_access_key_sealed: string;
  analytics_token_sealed: string | null;
  key_hint: string;
  status: StorageAccountStatus;
  checked_at: Date;
  problem: string | null;
  problem_since: Date | null;
  created_at: Date;
  updated_at: Date;
}): StorageAccountRecord {
  return {
    tenantId: row.tenant_id,
    accountId: row.account_id,
    bucket: row.bucket,
    jurisdiction: row.jurisdiction,
    accessKeyIdSealed: row.access_key_id_sealed,
    secretAccessKeySealed: row.secret_access_key_sealed,
    analyticsTokenSealed: row.analytics_token_sealed,
    keyHint: row.key_hint,
    status: row.status,
    checkedAt: row.checked_at,
    problem: row.problem,
    problemSince: row.problem_since,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toMove(row: {
  id: string;
  tenant_id: string;
  from_bucket: string;
  from_owner: StorageOwner;
  to_bucket: string;
  to_owner: StorageOwner;
  status: StorageMoveStatus;
  files_total: number;
  files_moved: number;
  bytes_moved: string;
  last_error: string | null;
  reason: string;
  started_by: string | null;
  started_at: Date;
  finished_at: Date | null;
}): StorageMove {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    fromBucket: row.from_bucket,
    fromOwner: row.from_owner,
    toBucket: row.to_bucket,
    toOwner: row.to_owner,
    status: row.status,
    filesTotal: row.files_total,
    filesMoved: row.files_moved,
    bytesMoved: Number(row.bytes_moved),
    lastError: row.last_error,
    reason: row.reason,
    startedBy: row.started_by,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function toBucket(row: {
  tenant_id: string;
  provider: StorageProvider;
  bucket: string;
  provisioned_at: Date;
  purged_at: Date | null;
  owner: StorageOwner;
  moving_from_bucket: string | null;
  moving_from_owner: StorageOwner | null;
}): TenantBucket {
  return {
    tenantId: toTenantId(row.tenant_id),
    provider: row.provider,
    bucket: row.bucket,
    provisionedAt: row.provisioned_at,
    purgedAt: row.purged_at,
    owner: row.owner,
    movingFrom:
      row.moving_from_bucket === null
        ? null
        : { bucket: row.moving_from_bucket, owner: row.moving_from_owner ?? 'integr8' },
  };
}
