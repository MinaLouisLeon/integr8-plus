import type { PlatformUserId } from '@integr8/core';
import { type Kysely, type Selectable, sql } from 'kysely';
import type {
  Database,
  OveragePolicy,
  PlanAllowancesTable,
  ReconciliationStatus,
  StorageRatesTable,
  StorageReconciliationsTable,
  StorageStatementsTable,
  TenantPlan,
  TenantStorageSamplesTable,
  UsageCategory,
} from '../schema.js';

/**
 * What a company is allowed, what they have used, and what that has cost
 * (P16).
 *
 * All of it runs on the platform connection. The allowances belong to a plan
 * rather than to a company; the samples and reconciliations span every company
 * at once, which is the point of them. A company reads its own history through
 * the tenant connection instead — see {@link TenantStorageHistory}.
 */

export interface PlanAllowance {
  plan: TenantPlan;
  /** What staff and companies see (0026); Arabic is null when not given. */
  name: { en: string; ar: string | null };
  /** One of the four the product came with: never deleted. */
  builtIn: boolean;
  /** When a company first took it; a plan ever used is never deleted. */
  firstUsedAt: Date | null;
  /** Null is uncapped. */
  storageBytes: number | null;
  /** Null keeps media for ever. */
  retentionDays: number | null;
  overage: OveragePolicy;
  warnAtPercent: number;
  /** The rest of what a plan allows (P17). Null is uncapped, as above. */
  seats: number | null;
  submissionsPerMonth: number | null;
  /** What it costs, for a screen to show. The provider does the arithmetic. */
  priceCents: number | null;
  currency: string | null;
  /** Percent added on top of Cloudflare's cost in a storage statement (P48 D2). */
  storageMarginPct: number;
  updatedAt: Date;
}

/** Cloudflare's rates from one month on (P48). */
export interface StorageRate {
  /** `YYYY-MM-DD`, the first of a month. */
  validFrom: string;
  storageUsdPerGbMonth: number;
  classAUsdPerMillion: number;
  classBUsdPerMillion: number;
  note: string | null;
  createdAt: Date;
}

/** What one company used in a month, added up from its daily samples (P48). */
export interface StorageMonthUsage {
  tenantId: string;
  plan: TenantPlan;
  isTest: boolean;
  /** Whose Cloudflare account the bucket is in at the time of reading. */
  owner: 'integr8' | 'company';
  storageMarginPct: number;
  daysSampled: number;
  byteDays: number;
  /** Null when no day of the month had Cloudflare's counts. */
  classAOperations: number | null;
  classBOperations: number | null;
}

/** A closed month's statement, as written. */
export interface StorageStatement {
  id: string;
  tenantId: string;
  /** `YYYY-MM-DD`, the first of the month. */
  month: string;
  plan: string;
  daysSampled: number;
  byteDays: number;
  gbMonths: number;
  classAOperations: number | null;
  classBOperations: number | null;
  storageUsdPerGbMonth: number;
  classAUsdPerMillion: number;
  classBUsdPerMillion: number;
  marginPct: number;
  storageUsd: number;
  operationsUsd: number;
  marginUsd: number;
  totalUsd: number;
  closedAt: Date;
}

/** A statement with who the company is and its currency, for the staff list. */
export interface StorageStatementRow extends StorageStatement {
  tenantName: string;
  tenantSlug: string;
  currency: string;
}

export interface StorageSample {
  tenantId: string;
  /** `YYYY-MM-DD`. */
  sampledOn: string;
  bytes: number;
  objects: number;
  byCategory: Record<string, number>;
  allowanceBytes: number | null;
  overageBytes: number | null;
  classAOperations: number | null;
  classBOperations: number | null;
}

/** A day a company spent over its allowance, with who the company is, for the overage list. */
export interface OverageSample {
  tenantId: string;
  tenantName: string;
  tenantSlug: string;
  plan: TenantPlan;
  /** `YYYY-MM-DD`. */
  sampledOn: string;
  bytes: number;
  allowanceBytes: number;
  overageBytes: number;
}

export interface Reconciliation {
  id: string;
  tenantId: string;
  ranAt: Date;
  ledgerBytes: number;
  ledgerObjects: number;
  cloudflareBytes: number | null;
  cloudflareObjects: number | null;
  cloudflareSampledAt: Date | null;
  driftBytes: number | null;
  status: ReconciliationStatus;
  note: string | null;
}

export class StorageMeteringRepository {
  constructor(private readonly db: Kysely<Database>) {}

  // -------------------------------------------------------------------------
  // Allowances
  // -------------------------------------------------------------------------

  async allowances(): Promise<PlanAllowance[]> {
    return (await this.db.selectFrom('plan_allowances').selectAll().orderBy('plan').execute()).map(
      toAllowance,
    );
  }

  /** How many companies are on each plan now, for the Plans page. */
  async companiesPerPlan(): Promise<Map<TenantPlan, number>> {
    const rows = await this.db
      .selectFrom('tenants')
      .select(['plan', (eb) => eb.fn.countAll<string>().as('companies')])
      .groupBy('plan')
      .execute();
    return new Map(rows.map((row) => [row.plan, Number(row.companies)]));
  }

  /**
   * Adds a plan (0026), with an assistant policy that starts off, as every
   * plan's did. The key is made by the caller and never changes.
   */
  async createPlan(input: {
    plan: TenantPlan;
    name: { en: string; ar: string | null };
    storageBytes: number | null;
    retentionDays: number | null;
    overage: OveragePolicy;
    warnAtPercent: number;
    seats: number | null;
    submissionsPerMonth: number | null;
    priceCents: number | null;
    currency: string | null;
    /** Percent on top of Cloudflare's cost in storage statements (P48); 0 when absent. */
    storageMarginPct?: number | undefined;
    createdBy: PlatformUserId | string | null;
  }): Promise<PlanAllowance> {
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .insertInto('plan_allowances')
        .values({
          plan: input.plan,
          name_en: input.name.en,
          name_ar: input.name.ar,
          storage_bytes: input.storageBytes,
          retention_days: input.retentionDays,
          overage: input.overage,
          warn_at_percent: input.warnAtPercent,
          seats: input.seats,
          submissions_per_month: input.submissionsPerMonth,
          price_cents: input.priceCents,
          currency: input.currency,
          storage_margin_pct: input.storageMarginPct ?? 0,
          created_by: input.createdBy,
          updated_by: input.createdBy,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('ai_plan_policies')
        .values({ plan: input.plan, updated_by: input.createdBy })
        .execute();
      return toAllowance(row);
    });
  }

  /**
   * Deletes a plan no company ever had (0026). Returns what happened, so the
   * caller can say why it did not; the database refuses the rest as well.
   */
  async deletePlan(plan: TenantPlan): Promise<'deleted' | 'missing' | 'built_in' | 'used'> {
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('plan_allowances')
        .select(['built_in', 'first_used_at'])
        .where('plan', '=', plan)
        .forUpdate()
        .executeTakeFirst();
      if (row === undefined) {
        return 'missing';
      }
      if (row.built_in) {
        return 'built_in';
      }
      if (row.first_used_at !== null) {
        return 'used';
      }
      await trx.deleteFrom('plan_allowances').where('plan', '=', plan).execute();
      return 'deleted';
    });
  }

  async allowanceFor(plan: TenantPlan): Promise<PlanAllowance | undefined> {
    const row = await this.db
      .selectFrom('plan_allowances')
      .selectAll()
      .where('plan', '=', plan)
      .executeTakeFirst();

    return row === undefined ? undefined : toAllowance(row);
  }

  /**
   * Changes what a plan allows.
   *
   * Every field is optional and only what is passed is written, so raising one
   * company's storage does not silently reset the retention window somebody
   * agreed with a customer.
   */
  async setAllowance(
    plan: TenantPlan,
    input: {
      storageBytes?: number | null | undefined;
      retentionDays?: number | null | undefined;
      overage?: OveragePolicy | undefined;
      warnAtPercent?: number | undefined;
      seats?: number | null | undefined;
      submissionsPerMonth?: number | null | undefined;
      priceCents?: number | null | undefined;
      currency?: string | null | undefined;
      /** Percent on top of Cloudflare's cost in storage statements (P48). */
      storageMarginPct?: number | undefined;
      /** Renames the plan; the key stays (0026). */
      name?: { en: string; ar: string | null } | undefined;
      updatedBy: PlatformUserId | string | null;
    },
  ): Promise<PlanAllowance | undefined> {
    const row = await this.db
      .updateTable('plan_allowances')
      .set({
        ...(input.name === undefined ? {} : { name_en: input.name.en, name_ar: input.name.ar }),
        ...(input.storageBytes === undefined ? {} : { storage_bytes: input.storageBytes }),
        ...(input.retentionDays === undefined ? {} : { retention_days: input.retentionDays }),
        ...(input.overage === undefined ? {} : { overage: input.overage }),
        ...(input.warnAtPercent === undefined ? {} : { warn_at_percent: input.warnAtPercent }),
        ...(input.seats === undefined ? {} : { seats: input.seats }),
        ...(input.submissionsPerMonth === undefined
          ? {}
          : { submissions_per_month: input.submissionsPerMonth }),
        ...(input.priceCents === undefined ? {} : { price_cents: input.priceCents }),
        ...(input.currency === undefined ? {} : { currency: input.currency }),
        ...(input.storageMarginPct === undefined
          ? {}
          : { storage_margin_pct: input.storageMarginPct }),
        updated_by: input.updatedBy ?? null,
      })
      .where('plan', '=', plan)
      .returningAll()
      .executeTakeFirst();

    return row === undefined ? undefined : toAllowance(row);
  }

  // -------------------------------------------------------------------------
  // What storage costs (P48)
  // -------------------------------------------------------------------------

  /** Every rate row, newest first. */
  async storageRates(): Promise<StorageRate[]> {
    return (
      await this.db.selectFrom('storage_rates').selectAll().orderBy('valid_from', 'desc').execute()
    ).map(toRate);
  }

  /** The rates in force on a day (the first of a month). */
  async storageRateOn(day: string): Promise<StorageRate> {
    const row = await this.db
      .selectFrom('storage_rates')
      .selectAll()
      .where('valid_from', '<=', day)
      .orderBy('valid_from', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (row === undefined) {
      throw new Error(`No storage rate is in force on ${day}.`);
    }
    return toRate(row);
  }

  /** Adds (or, for a month not yet closed, corrects) the rates from a month on. */
  async setStorageRate(input: {
    validFrom: string;
    storageUsdPerGbMonth: number;
    classAUsdPerMillion: number;
    classBUsdPerMillion: number;
    note: string | null;
    createdBy: string | null;
  }): Promise<StorageRate> {
    const values = {
      storage_usd_per_gb_month: input.storageUsdPerGbMonth,
      class_a_usd_per_million: input.classAUsdPerMillion,
      class_b_usd_per_million: input.classBUsdPerMillion,
      note: input.note,
    };
    const row = await this.db
      .insertInto('storage_rates')
      .values({ valid_from: input.validFrom, created_by: input.createdBy, ...values })
      .onConflict((conflict) => conflict.column('valid_from').doUpdateSet(values))
      .returningAll()
      .executeTakeFirstOrThrow();
    return toRate(row);
  }

  /** Units of each currency per dollar for a month, as staff entered them. */
  async exchangeRates(month: string): Promise<Map<string, number>> {
    const rows = await this.db
      .selectFrom('storage_exchange_rates')
      .select(['currency', 'per_usd'])
      .where('month', '=', month)
      .execute();
    return new Map(rows.map((row) => [row.currency, Number(row.per_usd)]));
  }

  async setExchangeRate(input: {
    month: string;
    currency: string;
    perUsd: number;
    setBy: string | null;
  }): Promise<void> {
    await this.db
      .insertInto('storage_exchange_rates')
      .values({
        month: input.month,
        currency: input.currency,
        per_usd: input.perUsd,
        set_by: input.setBy,
      })
      .onConflict((conflict) =>
        conflict.columns(['month', 'currency']).doUpdateSet({
          per_usd: input.perUsd,
          set_by: input.setBy,
        }),
      )
      .execute();
  }

  /**
   * What every company used between two days, from its daily samples: the
   * byte-days a GB-month is made of, and the operations Cloudflare counted.
   * Companies with no sample in the window are left out.
   */
  async usageBetween(first: string, last: string, tenantId?: string): Promise<StorageMonthUsage[]> {
    let query = this.db
      .selectFrom('tenant_storage_samples as s')
      .innerJoin('tenants as t', 't.id', 's.tenant_id')
      .innerJoin('plan_allowances as p', 'p.plan', 't.plan')
      .leftJoin('tenant_storage as ts', 'ts.tenant_id', 's.tenant_id')
      .select((eb) => [
        's.tenant_id as tenantId',
        't.plan as plan',
        't.is_test as isTest',
        sql<string>`coalesce(${eb.ref('ts.owner')}, 'integr8')`.as('owner'),
        'p.storage_margin_pct as margin',
        eb.fn.countAll<string>().as('days'),
        sql<string>`coalesce(sum(${eb.ref('s.bytes')}), 0)`.as('byteDays'),
        sql<string | null>`sum(${eb.ref('s.class_a_operations')})`.as('classA'),
        sql<string | null>`sum(${eb.ref('s.class_b_operations')})`.as('classB'),
      ])
      .where('s.sampled_on', '>=', first)
      .where('s.sampled_on', '<=', last)
      .groupBy(['s.tenant_id', 't.plan', 't.is_test', 'ts.owner', 'p.storage_margin_pct'])
      .orderBy('s.tenant_id');
    if (tenantId !== undefined) {
      query = query.where('s.tenant_id', '=', tenantId);
    }
    const rows = await query.execute();
    return rows.map((row) => ({
      tenantId: row.tenantId,
      plan: row.plan,
      isTest: row.isTest,
      owner: row.owner === 'company' ? 'company' : 'integr8',
      storageMarginPct: Number(row.margin),
      daysSampled: Number(row.days),
      byteDays: Number(row.byteDays),
      classAOperations: row.classA === null ? null : Number(row.classA),
      classBOperations: row.classB === null ? null : Number(row.classB),
    }));
  }

  /** Writes a closed month's statement once; a second write for the month is ignored. */
  async recordStatement(input: Omit<StorageStatement, 'id' | 'closedAt'>): Promise<boolean> {
    const inserted = await this.db
      .insertInto('storage_statements')
      .values({
        tenant_id: input.tenantId,
        month: input.month,
        plan: input.plan,
        days_sampled: input.daysSampled,
        byte_days: input.byteDays.toFixed(0),
        gb_months: input.gbMonths.toFixed(6),
        class_a_operations: input.classAOperations,
        class_b_operations: input.classBOperations,
        storage_usd_per_gb_month: input.storageUsdPerGbMonth,
        class_a_usd_per_million: input.classAUsdPerMillion,
        class_b_usd_per_million: input.classBUsdPerMillion,
        margin_pct: input.marginPct,
        storage_usd: input.storageUsd.toFixed(6),
        operations_usd: input.operationsUsd.toFixed(6),
        margin_usd: input.marginUsd.toFixed(6),
        total_usd: input.totalUsd.toFixed(6),
      })
      .onConflict((conflict) => conflict.columns(['tenant_id', 'month']).doNothing())
      .returning('id')
      .executeTakeFirst();
    return inserted !== undefined;
  }

  /** Every company's statement for a month, with who it is and its currency. */
  async statementsFor(month: string): Promise<StorageStatementRow[]> {
    const rows = await this.db
      .selectFrom('storage_statements as st')
      .innerJoin('tenants as t', 't.id', 'st.tenant_id')
      .leftJoin('tenant_settings as ts', 'ts.tenant_id', 'st.tenant_id')
      .selectAll('st')
      .select(['t.name as tenantName', 't.slug as tenantSlug', 'ts.currency as currency'])
      .where('st.month', '=', month)
      .orderBy('t.name')
      .execute();
    return rows.map((row) => ({
      ...toStatement(row),
      tenantName: row.tenantName,
      tenantSlug: row.tenantSlug,
      currency: row.currency ?? 'EGP',
    }));
  }

  /** One company's statements, newest first. */
  async companyStatements(tenantId: string, limit = 12): Promise<StorageStatement[]> {
    return (
      await this.db
        .selectFrom('storage_statements')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .orderBy('month', 'desc')
        .limit(limit)
        .execute()
    ).map(toStatement);
  }

  // -------------------------------------------------------------------------
  // Samples
  // -------------------------------------------------------------------------

  /**
   * Records a company's use for one day.
   *
   * Keyed on the day rather than the moment, and upserted, so running the
   * sampler twice in a night leaves one row rather than two — and a run that
   * happens after a purge corrects the day rather than adding to it.
   */
  async recordSample(input: {
    tenantId: string;
    sampledOn: string;
    bytes: number;
    objects: number;
    byCategory: Record<string, number>;
    allowanceBytes: number | null;
    classAOperations?: number | null;
    classBOperations?: number | null;
  }): Promise<StorageSample> {
    const overage =
      input.allowanceBytes === null ? null : Math.max(0, input.bytes - input.allowanceBytes);

    const values = {
      tenant_id: input.tenantId,
      sampled_on: input.sampledOn,
      bytes: input.bytes,
      objects: input.objects,
      by_category: JSON.stringify(input.byCategory) as never,
      allowance_bytes: input.allowanceBytes,
      overage_bytes: overage,
      class_a_operations: input.classAOperations ?? null,
      class_b_operations: input.classBOperations ?? null,
    };

    const row = await this.db
      .insertInto('tenant_storage_samples')
      .values(values)
      .onConflict((conflict) =>
        conflict.columns(['tenant_id', 'sampled_on']).doUpdateSet({
          bytes: values.bytes,
          objects: values.objects,
          by_category: values.by_category,
          allowance_bytes: values.allowance_bytes,
          overage_bytes: values.overage_bytes,
          // Only overwrite what Cloudflare said when this run has something to
          // say. A sampler run with no analytics must not erase the numbers an
          // earlier reconciliation wrote.
          ...(values.class_a_operations === null
            ? {}
            : { class_a_operations: values.class_a_operations }),
          ...(values.class_b_operations === null
            ? {}
            : { class_b_operations: values.class_b_operations }),
        }),
      )
      .returningAll()
      .executeTakeFirstOrThrow();

    return toSample(row);
  }

  /** One company's trend, newest first. */
  async samplesFor(tenantId: string, days = 90): Promise<StorageSample[]> {
    return (
      await this.db
        .selectFrom('tenant_storage_samples')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('sampled_on', '>=', sql<string>`(current_date - make_interval(days => ${days}))`)
        .orderBy('sampled_on', 'desc')
        .execute()
    ).map(toSample);
  }

  /**
   * What every company was using on the most recent day sampled.
   *
   * One query for the platform-wide totals and the projected bill, rather than
   * a read per company.
   */
  async latestSamples(): Promise<StorageSample[]> {
    return (
      await this.db
        .selectFrom('tenant_storage_samples')
        .selectAll()
        .distinctOn('tenant_id')
        .orderBy('tenant_id')
        .orderBy('sampled_on', 'desc')
        .execute()
    ).map(toSample);
  }

  /**
   * Every day from `first` to `last` (inclusive, `YYYY-MM-DD`) on which a
   * company was over its allowance, with the company's name: what the staff
   * dashboard's "Over allowance" list is invoiced from (Low 2). Only days with
   * overage, so a quiet month is a short read.
   */
  async overageBetween(first: string, last: string): Promise<OverageSample[]> {
    const rows = await this.db
      .selectFrom('tenant_storage_samples as s')
      .innerJoin('tenants as t', 't.id', 's.tenant_id')
      .select([
        's.tenant_id',
        's.sampled_on',
        's.bytes',
        's.allowance_bytes',
        's.overage_bytes',
        't.name',
        't.slug',
        't.plan',
      ])
      .where('s.sampled_on', '>=', first)
      .where('s.sampled_on', '<=', last)
      .where('s.overage_bytes', '>', sql<string>`0`)
      // A test company (0077) is never listed for invoicing.
      .where('t.is_test', '=', false)
      .orderBy('s.tenant_id')
      .orderBy('s.sampled_on')
      .execute();

    return rows.map((row) => ({
      tenantId: row.tenant_id,
      tenantName: row.name,
      tenantSlug: row.slug,
      plan: row.plan,
      sampledOn: dayString(row.sampled_on),
      bytes: Number(row.bytes),
      allowanceBytes: Number(row.allowance_bytes ?? 0),
      overageBytes: Number(row.overage_bytes ?? 0),
    }));
  }

  // -------------------------------------------------------------------------
  // Reconciliation
  // -------------------------------------------------------------------------

  async recordReconciliation(input: {
    tenantId: string;
    ledgerBytes: number;
    ledgerObjects: number;
    cloudflareBytes: number | null;
    cloudflareObjects: number | null;
    cloudflareSampledAt: Date | null;
    status: ReconciliationStatus;
    note?: string | null;
  }): Promise<Reconciliation> {
    const row = await this.db
      .insertInto('storage_reconciliations')
      .values({
        tenant_id: input.tenantId,
        ledger_bytes: input.ledgerBytes,
        ledger_objects: input.ledgerObjects,
        cloudflare_bytes: input.cloudflareBytes,
        cloudflare_objects: input.cloudflareObjects,
        cloudflare_sampled_at: input.cloudflareSampledAt,
        drift_bytes:
          input.cloudflareBytes === null ? null : input.ledgerBytes - input.cloudflareBytes,
        status: input.status,
        note: input.note ?? null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    return toReconciliation(row);
  }

  /** The most recent result for each company, for the dashboard. */
  async latestReconciliations(): Promise<Reconciliation[]> {
    return (
      await this.db
        .selectFrom('storage_reconciliations')
        .selectAll()
        .distinctOn('tenant_id')
        .orderBy('tenant_id')
        .orderBy('ran_at', 'desc')
        .execute()
    ).map(toReconciliation);
  }

  async reconciliationsFor(tenantId: string, limit = 30): Promise<Reconciliation[]> {
    return (
      await this.db
        .selectFrom('storage_reconciliations')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .orderBy('ran_at', 'desc')
        .limit(limit)
        .execute()
    ).map(toReconciliation);
  }

  // -------------------------------------------------------------------------
  // Making a nightly job nightly
  // -------------------------------------------------------------------------

  /**
   * Claims a turn at a recurring task, or says somebody else has it.
   *
   * There is no cron in this system and no scheduler process: the worker runs
   * housekeeping on a timer and several workers run at once. The conditional
   * update is the whole mechanism — exactly one worker's statement matches, and
   * the rest are told no.
   *
   * `every` is how long must have passed since the last *start*, not the last
   * finish, so a task that dies holding its turn is retried on the next tick
   * after the interval rather than never.
   */
  async claimTask(
    task: string,
    every: { hours: number; minutes?: number } | { hours?: number; minutes: number },
    workerId: string,
  ): Promise<boolean> {
    const hours = every.hours ?? 0;
    const minutes = every.minutes ?? 0;
    const result = await this.db
      .updateTable('scheduled_task_runs')
      .set({ last_run_at: sql<Date>`now()`, claimed_by: workerId, last_finished_at: null })
      .where('task', '=', task)
      .where(
        'last_run_at',
        '<=',
        sql<Date>`now() - make_interval(hours => ${hours}, mins => ${minutes})`,
      )
      .executeTakeFirst();

    return (result.numUpdatedRows ?? 0n) > 0n;
  }

  /** Records that a claimed task finished, and whether it went wrong. */
  async finishTask(task: string, error?: string): Promise<void> {
    await this.db
      .updateTable('scheduled_task_runs')
      .set({ last_finished_at: sql<Date>`now()`, last_error: error?.slice(0, 2_000) ?? null })
      .where('task', '=', task)
      .execute();
  }

  async taskRuns(): Promise<
    { task: string; lastRunAt: Date; lastFinishedAt: Date | null; lastError: string | null }[]
  > {
    return (
      await this.db.selectFrom('scheduled_task_runs').selectAll().orderBy('task').execute()
    ).map((row) => ({
      task: row.task,
      lastRunAt: row.last_run_at,
      lastFinishedAt: row.last_finished_at,
      lastError: row.last_error,
    }));
  }
}

function toAllowance(row: Selectable<PlanAllowancesTable>): PlanAllowance {
  return {
    plan: row.plan,
    name: { en: row.name_en, ar: row.name_ar },
    builtIn: row.built_in,
    firstUsedAt: row.first_used_at,
    storageBytes: row.storage_bytes === null ? null : Number(row.storage_bytes),
    retentionDays: row.retention_days,
    overage: row.overage,
    warnAtPercent: row.warn_at_percent,
    seats: row.seats,
    submissionsPerMonth: row.submissions_per_month,
    priceCents: row.price_cents,
    currency: row.currency,
    storageMarginPct: Number(row.storage_margin_pct),
    updatedAt: row.updated_at,
  };
}

function toStatement(row: Selectable<StorageStatementsTable>): StorageStatement {
  const nullableCount = (value: string | null) => (value === null ? null : Number(value));
  return {
    id: row.id,
    tenantId: row.tenant_id,
    month: dayString(row.month),
    plan: row.plan,
    daysSampled: row.days_sampled,
    byteDays: Number(row.byte_days),
    gbMonths: Number(row.gb_months),
    classAOperations: nullableCount(row.class_a_operations),
    classBOperations: nullableCount(row.class_b_operations),
    storageUsdPerGbMonth: Number(row.storage_usd_per_gb_month),
    classAUsdPerMillion: Number(row.class_a_usd_per_million),
    classBUsdPerMillion: Number(row.class_b_usd_per_million),
    marginPct: Number(row.margin_pct),
    storageUsd: Number(row.storage_usd),
    operationsUsd: Number(row.operations_usd),
    marginUsd: Number(row.margin_usd),
    totalUsd: Number(row.total_usd),
    closedAt: row.closed_at,
  };
}

function toRate(row: Selectable<StorageRatesTable>): StorageRate {
  return {
    validFrom: dayString(row.valid_from),
    storageUsdPerGbMonth: Number(row.storage_usd_per_gb_month),
    classAUsdPerMillion: Number(row.class_a_usd_per_million),
    classBUsdPerMillion: Number(row.class_b_usd_per_million),
    note: row.note,
    createdAt: row.created_at,
  };
}

function toSample(row: Selectable<TenantStorageSamplesTable>): StorageSample {
  return {
    tenantId: row.tenant_id,
    sampledOn: dayString(row.sampled_on),
    bytes: Number(row.bytes),
    objects: row.objects,
    // `Jsonb` is a write-side wrapper; what comes back is the object itself.
    byCategory: row.by_category as unknown as Record<string, number>,
    allowanceBytes: row.allowance_bytes === null ? null : Number(row.allowance_bytes),
    overageBytes: row.overage_bytes === null ? null : Number(row.overage_bytes),
    classAOperations: row.class_a_operations === null ? null : Number(row.class_a_operations),
    classBOperations: row.class_b_operations === null ? null : Number(row.class_b_operations),
  };
}

/**
 * A `date` column as `YYYY-MM-DD`.
 *
 * The driver parses `date` into a `Date` at **local** midnight, not UTC, so
 * `toISOString` would move the day backwards by the offset — turning the first
 * of the month into the last of the previous one everywhere east of Greenwich,
 * on a row P17 bills from. The parts are read off the local date instead,
 * which is the calendar day Postgres stored.
 */
function dayString(value: unknown): string {
  if (value instanceof Date) {
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${String(value.getFullYear())}-${month}-${day}`;
  }
  return String(value).slice(0, 10);
}

function toReconciliation(row: Selectable<StorageReconciliationsTable>): Reconciliation {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    ranAt: row.ran_at,
    ledgerBytes: Number(row.ledger_bytes),
    ledgerObjects: row.ledger_objects,
    cloudflareBytes: row.cloudflare_bytes === null ? null : Number(row.cloudflare_bytes),
    cloudflareObjects: row.cloudflare_objects,
    cloudflareSampledAt: row.cloudflare_sampled_at,
    driftBytes: row.drift_bytes === null ? null : Number(row.drift_bytes),
    status: row.status,
    note: row.note,
  };
}

/**
 * A company's own history, through the tenant connection.
 *
 * P16 shows a company the same numbers the platform sees, so this exists
 * separately from the repository above rather than being reached by handing a
 * tenant id to a platform read. The company holds `select` on the samples and
 * nothing else; the reconciliation is ours.
 */
export class TenantStorageHistory {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly tenantId: string,
  ) {}

  async samples(days = 90): Promise<StorageSample[]> {
    return (
      await this.db
        .selectFrom('tenant_storage_samples')
        .selectAll()
        .where('tenant_id', '=', this.tenantId)
        .where('sampled_on', '>=', sql<string>`(current_date - make_interval(days => ${days}))`)
        .orderBy('sampled_on', 'desc')
        .execute()
    ).map(toSample);
  }

  /** The company's own closed storage statements, newest first (P48). */
  async statements(limit = 12): Promise<StorageStatement[]> {
    return (
      await this.db
        .selectFrom('storage_statements')
        .selectAll()
        .where('tenant_id', '=', this.tenantId)
        .orderBy('month', 'desc')
        .limit(limit)
        .execute()
    ).map(toStatement);
  }
}

/** The categories a sample's `byCategory` is keyed by, for a caller building one. */
export type SampleCategories = Partial<Record<UsageCategory, number>>;
