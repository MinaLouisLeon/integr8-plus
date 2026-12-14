import { toUserId, type UserId } from '@integr8/core';
import { type Selectable, sql } from 'kysely';
import type { ExpenseMonthExportsTable, ExpenseMonthsTable } from '../schema.js';
import { toDayString } from './crm-leads.js';
import { TenantScopedRepository, type TenantScope } from './tenant-scope.js';

/**
 * Months of expense claims (0025): closed by a reviewer once every claim in
 * them is decided, reopened with a reason. A month nobody has closed has no
 * row. The database refuses a claim dated in a closed month, and serialises
 * closing against claim writes with the month's advisory lock, which `lock`
 * takes here before the caller counts what still waits.
 */

export interface ExpenseMonth {
  /** The first day, `YYYY-MM-01`. */
  month: string;
  closedAt: Date | null;
  closedBy: UserId | null;
  reopenedAt: Date | null;
  reopenedBy: UserId | null;
  reopenReason: string | null;
  version: number;
}

/** A kept export without its bytes. */
export interface ExpenseMonthExport {
  id: string;
  month: string;
  madeBy: UserId;
  madeAt: Date;
  fileName: string;
  byteSize: number;
}

function toMonth(row: Selectable<ExpenseMonthsTable>): ExpenseMonth {
  return {
    month: toDayString(row.month) ?? '',
    closedAt: row.closed_at,
    closedBy: row.closed_by === null ? null : toUserId(row.closed_by),
    reopenedAt: row.reopened_at,
    reopenedBy: row.reopened_by === null ? null : toUserId(row.reopened_by),
    reopenReason: row.reopen_reason,
    version: row.version,
  };
}

function toExport(
  row: Pick<
    Selectable<ExpenseMonthExportsTable>,
    'id' | 'month' | 'made_by' | 'made_at' | 'file_name' | 'byte_size'
  >,
): ExpenseMonthExport {
  return {
    id: row.id,
    month: toDayString(row.month) ?? '',
    madeBy: toUserId(row.made_by),
    madeAt: row.made_at,
    fileName: row.file_name,
    byteSize: row.byte_size,
  };
}

export class ExpenseMonthsRepository extends TenantScopedRepository {
  constructor(scope: TenantScope) {
    super(scope);
  }

  async find(month: string): Promise<ExpenseMonth | undefined> {
    const row = await this.db
      .selectFrom('expense_months')
      .selectAll()
      .where('tenant_id', '=', this.tenantId)
      .where('month', '=', month)
      .executeTakeFirst();
    return row === undefined ? undefined : toMonth(row);
  }

  /** Months with a row between these first days, inclusive, newest first. */
  async list(from: string, to: string): Promise<ExpenseMonth[]> {
    const rows = await this.db
      .selectFrom('expense_months')
      .selectAll()
      .where('tenant_id', '=', this.tenantId)
      .where('month', '>=', from)
      .where('month', '<=', to)
      .orderBy('month', 'desc')
      .execute();
    return rows.map(toMonth);
  }

  /**
   * Holds the month against claim writes until the transaction ends: a claim
   * being written now finishes first, and one written after waits.
   */
  async lock(month: string): Promise<void> {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`expense_month:${this.tenantId}:${month}`}, 0))`.execute(
      this.db,
    );
  }

  /** Closes the month; undefined when it is already closed. */
  async close(month: string, by: UserId | string): Promise<ExpenseMonth | undefined> {
    const row = await this.db
      .insertInto('expense_months')
      .values({
        tenant_id: this.tenantId,
        month,
        closed_at: sql<Date>`now()`,
        closed_by: toUserId(by),
      })
      .onConflict((conflict) =>
        conflict
          .columns(['tenant_id', 'month'])
          .doUpdateSet({
            closed_at: sql<Date>`now()`,
            closed_by: toUserId(by),
            version: sql<number>`expense_months.version + 1`,
          })
          .where('expense_months.closed_at', 'is', null),
      )
      .returningAll()
      .executeTakeFirst();
    return row === undefined ? undefined : toMonth(row);
  }

  /** Reopens a closed month; undefined when it is not closed or changed elsewhere. */
  async reopen(
    month: string,
    expectedVersion: number,
    by: UserId | string,
    reason: string,
  ): Promise<ExpenseMonth | undefined> {
    const row = await this.db
      .updateTable('expense_months')
      .set({
        closed_at: null,
        closed_by: null,
        reopened_at: sql<Date>`now()`,
        reopened_by: toUserId(by),
        reopen_reason: reason,
        version: sql<number>`version + 1`,
      })
      .where('tenant_id', '=', this.tenantId)
      .where('month', '=', month)
      .where('version', '=', expectedVersion)
      .where('closed_at', 'is not', null)
      .returningAll()
      .executeTakeFirst();
    return row === undefined ? undefined : toMonth(row);
  }

  async saveExport(input: {
    month: string;
    madeBy: UserId | string;
    fileName: string;
    content: Buffer;
  }): Promise<ExpenseMonthExport> {
    const row = await this.db
      .insertInto('expense_month_exports')
      .values({
        tenant_id: this.tenantId,
        month: input.month,
        made_by: toUserId(input.madeBy),
        file_name: input.fileName,
        content: input.content,
        byte_size: input.content.byteLength,
      })
      .returning(['id', 'month', 'made_by', 'made_at', 'file_name', 'byte_size'])
      .executeTakeFirstOrThrow();
    return toExport(row);
  }

  /** A month's kept exports, newest first. */
  async exports(month: string): Promise<ExpenseMonthExport[]> {
    const rows = await this.db
      .selectFrom('expense_month_exports')
      .select(['id', 'month', 'made_by', 'made_at', 'file_name', 'byte_size'])
      .where('tenant_id', '=', this.tenantId)
      .where('month', '=', month)
      .orderBy('made_at', 'desc')
      .orderBy('id', 'desc')
      .execute();
    return rows.map(toExport);
  }

  async exportFile(id: string): Promise<(ExpenseMonthExport & { content: Buffer }) | undefined> {
    const row = await this.db
      .selectFrom('expense_month_exports')
      .selectAll()
      .where('tenant_id', '=', this.tenantId)
      .where('id', '=', id)
      .executeTakeFirst();
    return row === undefined ? undefined : { ...toExport(row), content: row.content };
  }
}
