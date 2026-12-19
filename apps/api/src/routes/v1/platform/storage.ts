import {
  MONTH_PATTERN,
  monthBounds,
  monthlyOverage,
  toPlatformUserId,
  toTenantId,
  utcMonthOf,
} from '@integr8/core';
import {
  getPlatformDataSource,
  OVERAGE_POLICIES,
  type OverageSample,
  type PlanAllowance,
  type Reconciliation,
  type StorageRate,
  type StorageSample,
  PLAN_KEY_PATTERN,
  withTenant,
} from '@integr8/db';
import { z } from 'zod';
import { conflict, notFound, unprocessable } from '../../../http/errors.js';
import { defineRoute, noSchema } from '../../../http/routes.js';
import { forgetAllowances } from '../../../media/quota.js';
import { monthFigures } from '../../../media/statements.js';
import { iso, isoOrNull } from '../schemas.js';
import { recordPlatformAction } from './audit.js';
import { platformListSchema } from './schemas.js';
import {
  closedStatementSchema,
  figuresBody,
  statementBody,
  statementFiguresSchema,
} from './storage-statements.js';

/** Company accounts whose key failed its last check, with who the company is. */
async function failingAccounts() {
  const platform = getPlatformDataSource();
  const failing = (await platform.storage.accounts()).filter(
    (account) => account.status === 'failing',
  );
  const rows = [];
  for (const account of failing) {
    const tenant = await platform.tenants.findById(account.tenantId);
    rows.push({
      tenantId: account.tenantId,
      name: tenant?.name ?? account.tenantId,
      slug: tenant?.slug ?? '',
      problem: account.problem ?? '',
      problemSince: isoOrNull(account.problemSince),
    });
  }
  return rows;
}

/** This month's statement figures so far for one company, or null when it gets none. */
export async function thisMonthFor(tenantId: string) {
  const [line] = await monthFigures(utcMonthOf(new Date()), tenantId);
  return line === undefined ? null : figuresBody(line.figures);
}

/**
 * Storage, seen from the platform (P16).
 *
 * The question this answers is "what does each company cost, and is the number
 * true". Two numbers exist and both matter: the ledger is what we bill from,
 * because it is attributable to a company, a file and a job; Cloudflare is what
 * we audit against. When they disagree the ledger is wrong until proven
 * otherwise, and these screens are how somebody finds out.
 */

const sampleSchema = z.object({
  day: z.string(),
  bytes: z.number().int(),
  objects: z.number().int(),
  byCategory: z.record(z.string(), z.number()),
  allowanceBytes: z.number().int().nullable(),
  overageBytes: z.number().int().nullable(),
  classAOperations: z.number().int().nullable(),
  classBOperations: z.number().int().nullable(),
});

const reconciliationSchema = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  ranAt: z.iso.datetime(),
  ledgerBytes: z.number().int(),
  ledgerObjects: z.number().int(),
  cloudflareBytes: z.number().int().nullable(),
  cloudflareObjects: z.number().int().nullable(),
  cloudflareSampledAt: z.iso.datetime().nullable(),
  /** Signed: positive means the ledger claims more than Cloudflare reports. */
  driftBytes: z.number().int().nullable(),
  status: z.enum(['matched', 'drifted', 'unavailable']),
  note: z.string().nullable(),
});

/**
 * A company over its storage allowance, for the staff dashboard's "Over
 * allowance" list and the invoice (Low 2). Plans with overage `allow` keep
 * taking uploads past the line; this is what Integr8 bills for it.
 */
const overAllowanceSchema = z.object({
  tenantId: z.uuid(),
  name: z.string(),
  slug: z.string(),
  plan: z.string().regex(PLAN_KEY_PATTERN),
  /** The latest sample: what the company stores, and what its plan allowed that day. */
  usedBytes: z.number().int(),
  allowanceBytes: z.number().int().nullable(),
  /** How far over the company is on the latest sample; 0 when it is back under. */
  overNowBytes: z.number().int(),
  /** Days in the month with a sample over the allowance. */
  daysOver: z.number().int(),
  /** The most it was over on any day of the month. */
  peakBytes: z.number().int(),
  /**
   * The month's daily overage, summed and divided by the days in the month:
   * byte-months, so a thousand million of them is the GB-month to invoice.
   * Accrues as the month goes on; the figure on its last day is the bill.
   */
  averageBytes: z.number().int(),
});

const planNameSchema = z.object({
  en: z.string().trim().min(1).max(60),
  /** Null or absent shows the English name in Arabic too. */
  ar: z.string().trim().min(1).max(60).nullable().optional(),
});

const allowanceSchema = z.object({
  plan: z.string().regex(PLAN_KEY_PATTERN),
  /** What staff and companies see (0026); staff may rename it, the key never changes. */
  name: z.object({ en: z.string(), ar: z.string().nullable() }),
  /** One of the four plans the product came with: never deleted. */
  builtIn: z.boolean(),
  /** When a company first took the plan; a plan ever used is never deleted. */
  firstUsedAt: z.iso.datetime().nullable(),
  /** Companies on the plan now. */
  companies: z.number().int(),
  /** Whether staff may delete it: not built in and never used. */
  deletable: z.boolean(),
  storageBytes: z.number().int().nullable(),
  retentionDays: z.number().int().nullable(),
  overage: z.enum(OVERAGE_POLICIES),
  warnAtPercent: z.number().int(),
  /** What the plan costs and allows (P17). Null is uncapped, or unpriced. */
  seats: z.number().int().nullable(),
  submissionsPerMonth: z.number().int().nullable(),
  priceCents: z.number().int().nullable(),
  currency: z.string().nullable(),
  /** Percent added on top of Cloudflare's cost in the storage statements (P48 D2). */
  storageMarginPct: z.number(),
  updatedAt: z.iso.datetime(),
});

export const companyStorageRoute = defineRoute({
  method: 'get',
  path: '/v1/platform/companies/:tenantId/storage',
  operationId: 'getCompanyStorage',
  summary: 'What this company is using, and whether the number is true',
  description:
    'The live ledger with its breakdown, the last ninety days of daily samples, and the most recent reconciliations against Cloudflare.',
  tags: ['platform'],
  security: 'platform',
  params: z.object({ tenantId: z.uuid() }),
  query: z.object({ days: z.coerce.number().int().min(1).max(365).default(90) }),
  body: noSchema,
  responses: {
    200: {
      description: 'Storage for one company.',
      schema: z.object({
        usage: z.object({
          categories: z.array(
            z.object({
              category: z.string(),
              bytes: z.number().int(),
              objects: z.number().int(),
            }),
          ),
          totalBytes: z.number().int(),
          totalObjects: z.number().int(),
        }),
        allowanceBytes: z.number().int().nullable(),
        trend: z.array(sampleSchema),
        reconciliations: z.array(reconciliationSchema),
        /** This month's storage figures so far (P48); null when the company gets no statement. */
        thisMonth: statementFiguresSchema.nullable(),
        /** Closed months' statements, newest first. */
        statements: z.array(closedStatementSchema),
      }),
    },
    404: { description: 'No such company.' },
  },
  handler: async ({ params, query }, context) => {
    void context;
    const platform = getPlatformDataSource();
    const tenant = await platform.tenants.findById(params.tenantId);
    if (tenant === undefined) {
      throw notFound(`No company with id ${params.tenantId}`);
    }

    // The live figure comes from the company's own connection, so what the
    // dashboard shows is what the company's own screen shows. A second way of
    // computing it would be a second thing to be wrong.
    const usage = await withTenant(toTenantId(tenant.id), (tx) => tx.files.usage());
    const allowance = await platform.metering.allowanceFor(tenant.plan);

    return {
      status: 200,
      body: {
        usage,
        allowanceBytes: allowance?.storageBytes ?? null,
        trend: (await platform.metering.samplesFor(tenant.id, query.days)).map(toSampleBody),
        reconciliations: (await platform.metering.reconciliationsFor(tenant.id)).map(
          toReconciliationBody,
        ),
        thisMonth: await thisMonthFor(tenant.id),
        statements: (await platform.metering.companyStatements(tenant.id)).map(statementBody),
      },
    };
  },
});

export const storageOverviewRoute = defineRoute({
  method: 'get',
  path: '/v1/platform/storage',
  operationId: 'getStorageOverview',
  summary: 'Platform-wide storage, and what it is likely to cost',
  description:
    'The latest sample for every company, the totals, and the projected monthly Cloudflare bill from them. Also the companies whose ledger last disagreed with Cloudflare, and when each nightly task last ran.',
  tags: ['platform'],
  security: 'platform',
  params: noSchema,
  query: z.object({
    /** The month the "Over allowance" list covers, `YYYY-MM`. This month (UTC) when absent. */
    month: z.string().regex(MONTH_PATTERN).optional(),
  }),
  body: noSchema,
  responses: {
    200: {
      description: 'Platform-wide storage.',
      schema: z.object({
        totalBytes: z.number().int(),
        totalObjects: z.number().int(),
        companies: z.number().int(),
        /** What a month at this size and rate would cost, in US dollars. */
        projectedMonthlyCost: z.object({
          storage: z.number(),
          classA: z.number(),
          classB: z.number(),
          total: z.number(),
        }),
        drifted: z.array(reconciliationSchema),
        /** Companies whose own Cloudflare key stopped working (P48): their uploads are refused. */
        failingAccounts: z.array(
          z.object({
            tenantId: z.uuid(),
            name: z.string(),
            slug: z.string(),
            problem: z.string(),
            problemSince: z.iso.datetime().nullable(),
          }),
        ),
        /**
         * Companies over their allowance in the month asked for (this month by
         * default): every company with a day over in it, and, for this month,
         * any company over on its latest sample. Most over first.
         */
        overAllowance: z.object({
          month: z.string(),
          daysInMonth: z.number().int(),
          companies: z.array(overAllowanceSchema),
        }),
        tasks: z.array(
          z.object({
            task: z.string(),
            lastRunAt: z.iso.datetime(),
            lastFinishedAt: z.iso.datetime().nullable(),
            lastError: z.string().nullable(),
          }),
        ),
      }),
    },
  },
  handler: async ({ query }, context) => {
    void context;
    const platform = getPlatformDataSource();
    const metering = platform.metering;
    const samples = await metering.latestSamples();

    const totalBytes = samples.reduce((sum, sample) => sum + sample.bytes, 0);
    const totalObjects = samples.reduce((sum, sample) => sum + sample.objects, 0);
    const classA = samples.reduce((sum, sample) => sum + (sample.classAOperations ?? 0), 0);
    const classB = samples.reduce((sum, sample) => sum + (sample.classBOperations ?? 0), 0);

    const drifted = (await metering.latestReconciliations()).filter(
      (row) => row.status === 'drifted',
    );

    return {
      status: 200,
      body: {
        totalBytes,
        totalObjects,
        companies: samples.length,
        projectedMonthlyCost: projectCost(
          { bytes: totalBytes, classA, classB },
          await metering.storageRateOn(monthBounds(utcMonthOf(new Date())).first),
        ),
        drifted: drifted.map(toReconciliationBody),
        failingAccounts: await failingAccounts(),
        overAllowance: await overAllowance(query.month, samples),
        tasks: (await metering.taskRuns()).map((run) => ({
          task: run.task,
          lastRunAt: iso(run.lastRunAt),
          lastFinishedAt: isoOrNull(run.lastFinishedAt),
          lastError: run.lastError,
        })),
      },
    };
  },
});

export const listAllowancesRoute = defineRoute({
  method: 'get',
  path: '/v1/platform/plans',
  operationId: 'listPlanAllowances',
  summary: 'What each plan allows',
  tags: ['platform'],
  security: 'platform',
  params: noSchema,
  query: noSchema,
  body: noSchema,
  responses: {
    200: { description: 'The plans.', schema: platformListSchema(allowanceSchema) },
  },
  handler: async (_input, context) => {
    void context;
    const metering = getPlatformDataSource().metering;
    const [allowances, companies] = await Promise.all([
      metering.allowances(),
      metering.companiesPerPlan(),
    ]);
    return {
      status: 200,
      body: { items: allowances.map((row) => allowanceBody(row, companies.get(row.plan) ?? 0)) },
    };
  },
});

const planLimitsSchema = {
  /** Null is uncapped. */
  storageBytes: z.number().int().positive().nullable(),
  /** Null keeps media for ever. */
  retentionDays: z.number().int().min(1).max(36_500).nullable(),
  overage: z.enum(OVERAGE_POLICIES),
  warnAtPercent: z.number().int().min(1).max(100),
  /** Null is uncapped. Zero is refused by the database: a plan nobody can use is not a plan. */
  seats: z.number().int().positive().nullable(),
  submissionsPerMonth: z.number().int().positive().nullable(),
  /**
   * The list price, in minor units, with its currency: what the pricing page
   * shows and what Integr8 invoices (P42).
   */
  priceCents: z.number().int().min(0).nullable(),
  currency: z.string().length(3).nullable(),
};

export const createPlanRoute = defineRoute({
  method: 'post',
  path: '/v1/platform/plans',
  operationId: 'createPlan',
  summary: 'Add a plan',
  description:
    'A new plan with its name, limits and price (0026). Its key is made from the English name unless one is given, and never changes. Its assistant policy starts off, as every plan’s did. Recorded in the platform audit log.',
  tags: ['platform'],
  security: 'platform',
  // Not `idempotent`: the dedupe table is tenant-scoped. The unique name is
  // what stops a double submission making two plans.
  params: noSchema,
  query: noSchema,
  body: z.object({
    name: planNameSchema,
    /**
     * The key, for a plan that must match one on another server (a company
     * moved with `transfer` keeps its plan's key). Made from the name when absent.
     */
    key: z.string().regex(PLAN_KEY_PATTERN).optional(),
    storageBytes: planLimitsSchema.storageBytes.default(null),
    retentionDays: planLimitsSchema.retentionDays.default(null),
    overage: planLimitsSchema.overage.default('block'),
    warnAtPercent: planLimitsSchema.warnAtPercent.default(80),
    seats: planLimitsSchema.seats.default(null),
    submissionsPerMonth: planLimitsSchema.submissionsPerMonth.default(null),
    priceCents: planLimitsSchema.priceCents.default(null),
    currency: planLimitsSchema.currency.default(null),
    /** Percent on top of Cloudflare's cost in storage statements (P48). */
    storageMarginPct: z.number().min(0).max(1000).default(0),
  }),
  responses: {
    201: { description: 'Added.', schema: allowanceSchema },
    409: {
      description: 'Another plan has that name (`plan_name_taken`) or key (`plan_key_taken`).',
    },
    422: {
      description: 'A price without a currency, or the other way round (`price_needs_currency`).',
    },
  },
  handler: async ({ body }, context) => {
    if ((body.priceCents === null) !== (body.currency === null)) {
      throw unprocessable(
        'price_needs_currency',
        'A price needs its currency, and a currency its price',
      );
    }
    const metering = getPlatformDataSource().metering;
    const existing = await metering.allowances();
    const name = { en: body.name.en, ar: body.name.ar ?? null };
    if (existing.some((plan) => sameName(plan.name.en, name.en))) {
      throw conflict('plan_name_taken', `A plan is already called "${name.en}"`);
    }
    const taken = new Set(existing.map((plan) => plan.plan));
    if (body.key !== undefined && taken.has(body.key)) {
      throw conflict('plan_key_taken', `A plan already has the key "${body.key}"`);
    }
    const key = body.key ?? planKeyFor(name.en, taken);

    let created;
    try {
      created = await metering.createPlan({
        plan: key,
        name,
        storageBytes: body.storageBytes,
        retentionDays: body.retentionDays,
        overage: body.overage,
        warnAtPercent: body.warnAtPercent,
        seats: body.seats,
        submissionsPerMonth: body.submissionsPerMonth,
        priceCents: body.priceCents,
        currency: body.currency,
        storageMarginPct: body.storageMarginPct,
        createdBy: toPlatformUserId(context.platform.platformUserId),
      });
    } catch (error) {
      // Two staff adding the same plan at once: the second meets the unique index.
      if (isUniqueViolation(error)) {
        throw conflict('plan_name_taken', `A plan is already called "${name.en}"`);
      }
      throw error;
    }

    await recordPlatformAction(context, {
      action: 'plan.created',
      targetKind: 'plan',
      targetId: key,
      metadata: { ...body, key },
    });
    return { status: 201, body: allowanceBody(created, 0) };
  },
});

export const deletePlanRoute = defineRoute({
  method: 'delete',
  path: '/v1/platform/plans/:plan',
  operationId: 'deletePlan',
  summary: 'Delete a plan no company ever had',
  description:
    'Refused for the four plans the product came with (`plan_built_in`) and for any plan a company has ever been on (`plan_used`), even if none is on it now, so history keeps pointing at a plan that exists. Recorded in the platform audit log.',
  tags: ['platform'],
  security: 'platform',
  params: z.object({ plan: z.string().regex(PLAN_KEY_PATTERN) }),
  query: noSchema,
  body: noSchema,
  responses: {
    204: { description: 'Deleted.' },
    404: { description: 'No such plan.' },
    409: { description: 'Built in (`plan_built_in`) or used by a company (`plan_used`).' },
  },
  handler: async ({ params }, context) => {
    const metering = getPlatformDataSource().metering;
    const before = await metering.allowanceFor(params.plan);
    const outcome = await metering.deletePlan(params.plan);
    switch (outcome) {
      case 'missing':
        throw notFound(`No plan ${params.plan}`);
      case 'built_in':
        throw conflict('plan_built_in', 'This plan came with the product and cannot be deleted');
      case 'used':
        throw conflict(
          'plan_used',
          'A company has been on this plan, so it cannot be deleted. Rename it instead.',
        );
      case 'deleted':
        break;
    }
    forgetAllowances();
    await recordPlatformAction(context, {
      action: 'plan.deleted',
      targetKind: 'plan',
      targetId: params.plan,
      metadata: { name: before?.name ?? null },
    });
    return { status: 204, body: {} };
  },
});

export const setAllowanceRoute = defineRoute({
  method: 'patch',
  path: '/v1/platform/plans/:plan',
  operationId: 'setPlanAllowance',
  summary: 'Change what a plan allows',
  description:
    'Only what is sent is changed, so raising one number does not reset a retention window somebody agreed with a customer. Takes effect within a minute everywhere, and at once on the instance that served this request.',
  tags: ['platform'],
  security: 'platform',
  params: z.object({ plan: z.string().regex(PLAN_KEY_PATTERN) }),
  query: noSchema,
  body: z.object({
    /** Renames the plan (0026); its key, and so its history, stays. */
    name: planNameSchema.optional(),
    /** Null is uncapped. */
    storageBytes: z.number().int().positive().nullable().optional(),
    /** Null keeps media for ever. */
    retentionDays: z.number().int().min(1).max(36_500).nullable().optional(),
    overage: z.enum(OVERAGE_POLICIES).optional(),
    warnAtPercent: z.number().int().min(1).max(100).optional(),
    /** Null is uncapped. Zero is refused by the database: a plan nobody can use is not a plan. */
    seats: z.number().int().positive().nullable().optional(),
    submissionsPerMonth: z.number().int().positive().nullable().optional(),
    /**
     * The list price, in minor units, with its currency: what the pricing page
     * shows and what Integr8 invoices (P42).
     */
    priceCents: z.number().int().min(0).nullable().optional(),
    currency: z.string().length(3).nullable().optional(),
    /** Percent on top of Cloudflare's cost in storage statements, from the next statement on (P48). */
    storageMarginPct: z.number().min(0).max(1000).optional(),
  }),
  responses: {
    200: { description: 'Changed.', schema: allowanceSchema },
    404: { description: 'No such plan.' },
    409: { description: 'Another plan has that name (`plan_name_taken`).' },
  },
  handler: async ({ params, body }, context) => {
    const metering = getPlatformDataSource().metering;
    const before = await metering.allowanceFor(params.plan);
    if (before === undefined) {
      throw notFound(`No allowance for plan ${params.plan}`);
    }
    const { name: newName, ...limits } = body;
    const name = newName === undefined ? undefined : { en: newName.en, ar: newName.ar ?? null };
    if (
      name !== undefined &&
      (await metering.allowances()).some(
        (plan) => plan.plan !== params.plan && sameName(plan.name.en, name.en),
      )
    ) {
      throw conflict('plan_name_taken', `A plan is already called "${name.en}"`);
    }
    let allowance;
    try {
      allowance = await metering.setAllowance(params.plan, {
        ...limits,
        name,
        updatedBy: toPlatformUserId(context.platform.platformUserId),
      });
    } catch (error) {
      if (isUniqueViolation(error) && name !== undefined) {
        throw conflict('plan_name_taken', `A plan is already called "${name.en}"`);
      }
      throw error;
    }
    if (allowance === undefined) {
      throw notFound(`No allowance for plan ${params.plan}`);
    }

    // This instance stops using the cached rule at once; the others age out
    // within the minute their cache allows.
    forgetAllowances();

    if (name !== undefined && (name.en !== before.name.en || name.ar !== before.name.ar)) {
      await recordPlatformAction(context, {
        action: 'plan.renamed',
        targetKind: 'plan',
        targetId: params.plan,
        metadata: { from: before.name, to: name },
      });
    }
    if (Object.keys(limits).length > 0) {
      await recordPlatformAction(context, {
        action: 'plan.allowance_changed',
        targetKind: 'plan',
        targetId: params.plan,
        metadata: { ...limits },
      });
    }

    const companies = (await metering.companiesPerPlan()).get(params.plan) ?? 0;
    return { status: 200, body: allowanceBody(allowance, companies) };
  },
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The operation counts on a sample are one day's; a month is thirty of them. */
const DAYS_PER_MONTH = 30;

/**
 * What a month at this size and rate would cost, at the rates in force
 * (`storage_rates`, P48). Labelled projected: it ignores the free tier and any
 * negotiated rate; the statements are what is invoiced.
 */
export function projectCost(
  input: { bytes: number; classA: number; classB: number },
  rate: Pick<StorageRate, 'storageUsdPerGbMonth' | 'classAUsdPerMillion' | 'classBUsdPerMillion'>,
) {
  const gigabytes = input.bytes / 1_000_000_000;
  const storage = gigabytes * rate.storageUsdPerGbMonth;
  const classA = (input.classA / 1_000_000) * rate.classAUsdPerMillion * DAYS_PER_MONTH;
  const classB = (input.classB / 1_000_000) * rate.classBUsdPerMillion * DAYS_PER_MONTH;

  const round = (value: number) => Math.round(value * 100) / 100;
  return {
    storage: round(storage),
    classA: round(classA),
    classB: round(classB),
    total: round(storage + classA + classB),
  };
}

/**
 * The "Over allowance" list for a month: each company's days over, added up the
 * way it is invoiced ({@link monthlyOverage}), beside where it stands now.
 */
async function overAllowance(
  requested: string | undefined,
  latest: readonly StorageSample[],
): Promise<{
  month: string;
  daysInMonth: number;
  companies: z.infer<typeof overAllowanceSchema>[];
}> {
  const thisMonth = utcMonthOf(new Date());
  const month = requested ?? thisMonth;
  const { first, last, days } = monthBounds(month);
  const platform = getPlatformDataSource();

  const byTenant = new Map<string, OverageSample[]>();
  for (const day of await platform.metering.overageBetween(first, last)) {
    byTenant.set(day.tenantId, [...(byTenant.get(day.tenantId) ?? []), day]);
  }
  const latestByTenant = new Map(latest.map((sample) => [sample.tenantId, sample]));

  const companies: z.infer<typeof overAllowanceSchema>[] = [];
  for (const [tenantId, rows] of byTenant) {
    const company = rows[0];
    if (company === undefined) {
      continue;
    }
    const now = latestByTenant.get(tenantId);
    const total = monthlyOverage(
      rows.map((row) => ({ day: row.sampledOn, overageBytes: row.overageBytes })),
      month,
    );
    companies.push({
      tenantId,
      name: company.tenantName,
      slug: company.tenantSlug,
      plan: company.plan,
      usedBytes: now?.bytes ?? rows.at(-1)?.bytes ?? 0,
      allowanceBytes: now?.allowanceBytes ?? company.allowanceBytes,
      overNowBytes: now?.overageBytes ?? 0,
      daysOver: total.daysOver,
      peakBytes: total.peakBytes,
      averageBytes: total.averageBytes,
    });
  }

  // On the first of the month, before the sampler has run, a company over
  // yesterday has no day in this month yet; it is still over, so it is listed.
  if (month === thisMonth) {
    for (const sample of latest) {
      if ((sample.overageBytes ?? 0) <= 0 || byTenant.has(sample.tenantId)) {
        continue;
      }
      const tenant = await platform.tenants.findById(sample.tenantId);
      if (tenant === undefined) {
        continue;
      }
      companies.push({
        tenantId: tenant.id,
        name: tenant.name,
        slug: tenant.slug,
        plan: tenant.plan,
        usedBytes: sample.bytes,
        allowanceBytes: sample.allowanceBytes,
        overNowBytes: sample.overageBytes ?? 0,
        daysOver: 0,
        peakBytes: 0,
        averageBytes: 0,
      });
    }
  }

  companies.sort((a, b) => b.averageBytes - a.averageBytes || b.overNowBytes - a.overNowBytes);
  return { month, daysInMonth: days, companies };
}

function toSampleBody(sample: StorageSample): z.infer<typeof sampleSchema> {
  return {
    day: sample.sampledOn,
    bytes: sample.bytes,
    objects: sample.objects,
    byCategory: sample.byCategory,
    allowanceBytes: sample.allowanceBytes,
    overageBytes: sample.overageBytes,
    classAOperations: sample.classAOperations,
    classBOperations: sample.classBOperations,
  };
}

function toReconciliationBody(row: Reconciliation): z.infer<typeof reconciliationSchema> {
  return {
    id: row.id,
    tenantId: row.tenantId,
    ranAt: iso(row.ranAt),
    ledgerBytes: row.ledgerBytes,
    ledgerObjects: row.ledgerObjects,
    cloudflareBytes: row.cloudflareBytes,
    cloudflareObjects: row.cloudflareObjects,
    cloudflareSampledAt: isoOrNull(row.cloudflareSampledAt),
    driftBytes: row.driftBytes,
    status: row.status,
    note: row.note,
  };
}

export const platformStorageRoutes = [
  storageOverviewRoute,
  companyStorageRoute,
  listAllowancesRoute,
  createPlanRoute,
  setAllowanceRoute,
  deletePlanRoute,
];

function allowanceBody(row: PlanAllowance, companies: number) {
  return {
    ...row,
    firstUsedAt: isoOrNull(row.firstUsedAt),
    updatedAt: iso(row.updatedAt),
    companies,
    deletable: !row.builtIn && row.firstUsedAt === null,
  };
}

function sameName(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * A key from the English name: lower case letters, digits and underscores,
 * starting with a letter, with a number added when it is taken. Names in
 * other scripts make `plan`, then `plan_2` and so on.
 */
export function planKeyFor(name: string, taken: ReadonlySet<string>): string {
  let base = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '_')
    .replace(/^_+|_+$/gu, '')
    .slice(0, 34)
    .replace(/_+$/u, '');
  if (!/^[a-z]/u.test(base)) {
    base = base === '' ? 'plan' : `plan_${base}`.slice(0, 34);
  }
  if (base.length < 2) {
    base = `plan_${base}`;
  }
  if (!taken.has(base)) {
    return base;
  }
  for (let n = 2; ; n += 1) {
    const candidate = `${base}_${String(n)}`;
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505'
  );
}
