import { monthBounds, previousMonth, utcMonthOf } from '@integr8/core';
import {
  getPlatformDataSource,
  type StorageMonthUsage,
  type StorageRate,
  type StorageStatement,
} from '@integr8/db';

/**
 * What a company's storage cost in a month (P48 part A).
 *
 * Worked out from what is already measured every night: the daily samples'
 * bytes, added up into byte-days and divided by the days in the month, are the
 * month's average size, which is the GB-month Cloudflare bills; the samples'
 * Class A and B counts are each a day's operations, so the month's are their
 * sum. Every GB and every operation is charged, at cost, plus the plan's margin
 * (the owner's decisions D1 and D2).
 *
 * A month closes on the 2nd: the worker writes each company's statement once,
 * at the rates in force on the month's first day, and it never changes. Test
 * companies and companies paying Cloudflare themselves get none.
 */

export const STATEMENTS_TASK = 'storage.statements';

/** A gigabyte, as Cloudflare bills it and the cost estimate has always counted it. */
const BYTES_PER_GB = 1_000_000_000;

/** The day of the month from which last month is closed: the 1st's sample is the last one in. */
export const CLOSE_ON_DAY = 2;

export type StatementFigures = Omit<StorageStatement, 'id' | 'closedAt' | 'tenantId'>;

/** The arithmetic of one statement, with nothing read or written. */
export function computeStatement(input: {
  month: string;
  usage: Pick<
    StorageMonthUsage,
    'plan' | 'daysSampled' | 'byteDays' | 'classAOperations' | 'classBOperations'
  > & { storageMarginPct: number };
  rate: Pick<StorageRate, 'storageUsdPerGbMonth' | 'classAUsdPerMillion' | 'classBUsdPerMillion'>;
}): StatementFigures {
  const { days } = monthBounds(input.month);
  const gbMonths = input.usage.byteDays / BYTES_PER_GB / days;
  const storageUsd = gbMonths * input.rate.storageUsdPerGbMonth;
  const operationsUsd =
    ((input.usage.classAOperations ?? 0) / 1_000_000) * input.rate.classAUsdPerMillion +
    ((input.usage.classBOperations ?? 0) / 1_000_000) * input.rate.classBUsdPerMillion;
  const marginUsd = ((storageUsd + operationsUsd) * input.usage.storageMarginPct) / 100;
  return {
    month: `${input.month}-01`,
    plan: input.usage.plan,
    daysSampled: input.usage.daysSampled,
    byteDays: input.usage.byteDays,
    gbMonths: round(gbMonths, 6),
    classAOperations: input.usage.classAOperations,
    classBOperations: input.usage.classBOperations,
    storageUsdPerGbMonth: input.rate.storageUsdPerGbMonth,
    classAUsdPerMillion: input.rate.classAUsdPerMillion,
    classBUsdPerMillion: input.rate.classBUsdPerMillion,
    marginPct: input.usage.storageMarginPct,
    storageUsd: round(storageUsd, 6),
    operationsUsd: round(operationsUsd, 6),
    marginUsd: round(marginUsd, 6),
    totalUsd: round(storageUsd + operationsUsd + marginUsd, 6),
  };
}

/** Whether a company gets a statement: not a test company, and not paying Cloudflare itself. */
export function billsStorage(usage: Pick<StorageMonthUsage, 'isTest' | 'owner'>): boolean {
  return !usage.isTest && usage.owner === 'integr8';
}

/**
 * A month's figures for every company that gets a statement, worked out now:
 * for a closed month what the statement will say, for this month what it says
 * so far.
 */
export async function monthFigures(
  month: string,
  tenantId?: string,
): Promise<{ tenantId: string; figures: StatementFigures }[]> {
  const metering = getPlatformDataSource().metering;
  const { first, last } = monthBounds(month);
  const rate = await metering.storageRateOn(first);
  return (await metering.usageBetween(first, last, tenantId)).filter(billsStorage).map((usage) => ({
    tenantId: usage.tenantId,
    figures: computeStatement({ month, usage, rate }),
  }));
}

/**
 * Closes last month, from the 2nd on: writes every company's statement that
 * is not written yet. Safe to run again; a written statement is never touched.
 */
export async function closeStatements(now: Date): Promise<{ month: string; written: number }> {
  const month = previousMonth(utcMonthOf(now));
  if (now.getUTCDate() < CLOSE_ON_DAY) {
    return { month, written: 0 };
  }
  const metering = getPlatformDataSource().metering;
  let written = 0;
  for (const { tenantId, figures } of await monthFigures(month)) {
    if (await metering.recordStatement({ tenantId, ...figures })) {
      written += 1;
    }
  }
  return { month, written };
}

function round(value: number, places: number): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}
