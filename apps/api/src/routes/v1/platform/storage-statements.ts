import { MONTH_PATTERN, monthBounds, toTenantId, utcMonthOf } from '@integr8/core';
import {
  getPlatformDataSource,
  type StorageRate,
  type StorageStatement,
  withTenant,
} from '@integr8/db';
import { z } from 'zod';
import { unprocessable } from '../../../http/errors.js';
import { defineRoute, noSchema } from '../../../http/routes.js';
import { monthFigures, type StatementFigures } from '../../../media/statements.js';
import { iso } from '../schemas.js';
import { recordPlatformAction } from './audit.js';

/**
 * What each company's storage cost (P48 part A): the monthly statements staff
 * invoice from, the rates they are worked out at, and the exchange rates that
 * show them in a company's own currency.
 */

/** A statement's figures, closed or so far. Amounts in US dollars. */
export const statementFiguresSchema = z.object({
  /** `YYYY-MM`. */
  month: z.string(),
  plan: z.string(),
  daysSampled: z.number().int(),
  /** The month's average size in GB (10^9 bytes): what Cloudflare bills as GB-months. */
  gbMonths: z.number(),
  /** Null when Cloudflare's counts were not available for any day of the month. */
  classAOperations: z.number().int().nullable(),
  classBOperations: z.number().int().nullable(),
  storageUsdPerGbMonth: z.number(),
  classAUsdPerMillion: z.number(),
  classBUsdPerMillion: z.number(),
  marginPct: z.number(),
  storageUsd: z.number(),
  operationsUsd: z.number(),
  marginUsd: z.number(),
  totalUsd: z.number(),
});

export const closedStatementSchema = statementFiguresSchema.extend({
  id: z.uuid(),
  closedAt: z.iso.datetime(),
});

export function figuresBody(figures: StatementFigures): z.infer<typeof statementFiguresSchema> {
  return {
    month: figures.month.slice(0, 7),
    plan: figures.plan,
    daysSampled: figures.daysSampled,
    gbMonths: figures.gbMonths,
    classAOperations: figures.classAOperations,
    classBOperations: figures.classBOperations,
    storageUsdPerGbMonth: figures.storageUsdPerGbMonth,
    classAUsdPerMillion: figures.classAUsdPerMillion,
    classBUsdPerMillion: figures.classBUsdPerMillion,
    marginPct: figures.marginPct,
    storageUsd: figures.storageUsd,
    operationsUsd: figures.operationsUsd,
    marginUsd: figures.marginUsd,
    totalUsd: figures.totalUsd,
  };
}

export function statementBody(row: StorageStatement): z.infer<typeof closedStatementSchema> {
  return { ...figuresBody(row), id: row.id, closedAt: iso(row.closedAt) };
}

const rateSchema = z.object({
  /** `YYYY-MM`: the rates apply from this month on, until the next row. */
  validFrom: z.string(),
  storageUsdPerGbMonth: z.number(),
  classAUsdPerMillion: z.number(),
  classBUsdPerMillion: z.number(),
  note: z.string().nullable(),
  createdAt: z.iso.datetime(),
});

function rateBody(rate: StorageRate): z.infer<typeof rateSchema> {
  return {
    validFrom: rate.validFrom.slice(0, 7),
    storageUsdPerGbMonth: rate.storageUsdPerGbMonth,
    classAUsdPerMillion: rate.classAUsdPerMillion,
    classBUsdPerMillion: rate.classBUsdPerMillion,
    note: rate.note,
    createdAt: iso(rate.createdAt),
  };
}

const statementLineSchema = z.object({
  tenantId: z.uuid(),
  name: z.string(),
  slug: z.string(),
  /** The company's own currency. */
  currency: z.string(),
  /** Units of that currency per dollar for the month, when staff entered one. */
  perUsd: z.number().nullable(),
  /** The total in the company's currency, rounded to two places; null without a rate. */
  totalLocal: z.number().nullable(),
  statement: statementFiguresSchema,
});

export const storageStatementsRoute = defineRoute({
  method: 'get',
  path: '/v1/platform/storage/statements',
  operationId: 'listStorageStatements',
  summary: "Every company's storage statement for a month",
  description:
    "What each company's bucket cost in the month: GB-months and operations at the month's rates, plus its plan's margin. A closed month (from the 2nd of the next) gives the statements as written, which never change; this month gives the figures so far. Test companies and companies on their own Cloudflare account have none.",
  tags: ['platform'],
  security: 'platform',
  params: noSchema,
  query: z.object({
    /** `YYYY-MM`; this month (UTC) when absent. */
    month: z.string().regex(MONTH_PATTERN).optional(),
  }),
  body: noSchema,
  responses: {
    200: {
      description: 'The statements.',
      schema: z.object({
        month: z.string(),
        /** Whether the month is closed and these are the written statements. */
        closed: z.boolean(),
        rate: rateSchema,
        /** Units of each currency per dollar for the month. */
        exchangeRates: z.array(z.object({ currency: z.string(), perUsd: z.number() })),
        items: z.array(statementLineSchema),
        totalUsd: z.number(),
      }),
    },
  },
  handler: async ({ query }, context) => {
    void context;
    const month = query.month ?? utcMonthOf(new Date());
    const platform = getPlatformDataSource();
    const metering = platform.metering;
    const [rate, exchangeRates, written] = await Promise.all([
      metering.storageRateOn(monthBounds(month).first),
      metering.exchangeRates(`${month}-01`),
      metering.statementsFor(`${month}-01`),
    ]);

    let lines: {
      tenantId: string;
      name: string;
      slug: string;
      currency: string;
      figures: StatementFigures;
    }[];
    const closed = written.length > 0;
    if (closed) {
      lines = written.map((row) => ({
        tenantId: row.tenantId,
        name: row.tenantName,
        slug: row.tenantSlug,
        currency: row.currency,
        figures: row,
      }));
    } else {
      // Not closed yet: what the statements would say if the month ended now.
      const companies = new Map<string, { name: string; slug: string }>(
        (await platform.tenants.list()).map((tenant) => [tenant.id, tenant]),
      );
      lines = [];
      for (const { tenantId, figures } of await monthFigures(month)) {
        const tenant = companies.get(tenantId);
        const currency = await companyCurrency(tenantId);
        lines.push({
          tenantId,
          name: tenant?.name ?? tenantId,
          slug: tenant?.slug ?? '',
          currency,
          figures,
        });
      }
      lines.sort((a, b) => a.name.localeCompare(b.name));
    }

    const items = lines.map((line) => {
      const perUsd = exchangeRates.get(line.currency) ?? (line.currency === 'USD' ? 1 : null);
      return {
        tenantId: line.tenantId,
        name: line.name,
        slug: line.slug,
        currency: line.currency,
        perUsd,
        totalLocal: perUsd === null ? null : Math.round(line.figures.totalUsd * perUsd * 100) / 100,
        statement: figuresBody(line.figures),
      };
    });

    return {
      status: 200,
      body: {
        month,
        closed,
        rate: rateBody(rate),
        exchangeRates: [...exchangeRates].map(([currency, perUsd]) => ({ currency, perUsd })),
        items,
        totalUsd:
          Math.round(items.reduce((sum, item) => sum + item.statement.totalUsd, 0) * 1e6) / 1e6,
      },
    };
  },
});

async function companyCurrency(tenantId: string): Promise<string> {
  return (await withTenant(toTenantId(tenantId), (tx) => tx.settings.get())).currency;
}

export const setStorageExchangeRateRoute = defineRoute({
  method: 'put',
  path: '/v1/platform/storage/exchange-rates',
  operationId: 'setStorageExchangeRate',
  summary: 'Set how many units of a currency make a dollar for a month',
  description:
    "Shows the month's storage statements in each company's own currency. Changing it changes no statement, which stays in dollars. Recorded in the platform audit log.",
  tags: ['platform'],
  security: 'platform',
  params: noSchema,
  query: noSchema,
  body: z.object({
    month: z.string().regex(MONTH_PATTERN),
    currency: z.string().regex(/^[A-Z]{3}$/u),
    perUsd: z.number().positive().max(1_000_000),
  }),
  responses: {
    204: { description: 'Set.' },
  },
  handler: async ({ body }, context) => {
    await getPlatformDataSource().metering.setExchangeRate({
      month: `${body.month}-01`,
      currency: body.currency,
      perUsd: body.perUsd,
      setBy: context.platform.platformUserId,
    });
    await recordPlatformAction(context, {
      action: 'storage.exchange_rate_set',
      targetKind: 'currency',
      targetId: body.currency,
      metadata: { ...body },
    });
    return { status: 204, body: {} };
  },
});

export const listStorageRatesRoute = defineRoute({
  method: 'get',
  path: '/v1/platform/storage/rates',
  operationId: 'listStorageRates',
  summary: "Cloudflare's rates the statements are worked out at",
  tags: ['platform'],
  security: 'platform',
  params: noSchema,
  query: noSchema,
  body: noSchema,
  responses: {
    200: {
      description: 'Every rate, newest first.',
      schema: z.object({ items: z.array(rateSchema) }),
    },
  },
  handler: async (_input, context) => {
    void context;
    return {
      status: 200,
      body: { items: (await getPlatformDataSource().metering.storageRates()).map(rateBody) },
    };
  },
});

export const setStorageRateRoute = defineRoute({
  method: 'put',
  path: '/v1/platform/storage/rates/:month',
  operationId: 'setStorageRate',
  summary: "Set Cloudflare's rates from a month on",
  description:
    'For when Cloudflare changes its prices. Applies from the month given until a later row; refused for a month already closed (`storage_month_closed`), so a written statement keeps the rates it was worked out at. Recorded in the platform audit log.',
  tags: ['platform'],
  security: 'platform',
  params: z.object({ month: z.string().regex(MONTH_PATTERN) }),
  query: noSchema,
  body: z.object({
    storageUsdPerGbMonth: z.number().min(0).max(100),
    classAUsdPerMillion: z.number().min(0).max(1000),
    classBUsdPerMillion: z.number().min(0).max(1000),
    note: z.string().trim().max(200).nullable().default(null),
  }),
  responses: {
    200: { description: 'Set.', schema: rateSchema },
    422: { description: 'The month is already closed (`storage_month_closed`).' },
  },
  handler: async ({ params, body }, context) => {
    const metering = getPlatformDataSource().metering;
    if (params.month < utcMonthOf(new Date())) {
      throw unprocessable(
        'storage_month_closed',
        'Rates can be set from this month on; earlier months are closed.',
      );
    }
    const rate = await metering.setStorageRate({
      validFrom: `${params.month}-01`,
      ...body,
      createdBy: context.platform.platformUserId,
    });
    await recordPlatformAction(context, {
      action: 'storage.rates_set',
      targetKind: 'storage_rates',
      targetId: params.month,
      metadata: { ...body },
    });
    return { status: 200, body: rateBody(rate) };
  },
});

export const platformStorageStatementRoutes = [
  storageStatementsRoute,
  setStorageExchangeRateRoute,
  listStorageRatesRoute,
  setStorageRateRoute,
];
