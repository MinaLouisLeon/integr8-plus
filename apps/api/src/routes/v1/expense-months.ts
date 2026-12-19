import { type ExpenseMonth, type ExpenseMonthExport, withTenant } from '@integr8/db';
import { z } from 'zod';
import {
  MONTH_PATTERN,
  monthData,
  monthWorkbook,
  summarize,
  type MonthTotals,
} from '../../expenses/month-report.js';
import { XLSX_CONTENT_TYPE } from '../../expenses/workbook.js';
import { conflict, notFound } from '../../http/errors.js';
import { defineRoute, noSchema } from '../../http/routes.js';
import { crmAudit as audit, versionConflict } from './crm-shared.js';
import { personSchema } from './operations.js';
import { iso, isoOrNull } from './schemas.js';

/**
 * Months of expense claims (the daily expense form, 0025): what each month
 * holds, closing it once every claim is decided, reopening it with a reason,
 * and its Excel file — a draft at any time, and the one each close keeps.
 * For those who approve claims.
 */

const TAGS = ['expenses'];
const HR = 'hr' as const;

const monthParams = z.object({
  month: z.string().regex(MONTH_PATTERN, 'A month, YYYY-MM'),
});

const totalsSchema = z.object({
  lines: z.number().int(),
  claimed: z.string(),
  waiting: z.number().int(),
  waitingAmount: z.string(),
  /** Approved and paid claims, at what is paid back. */
  approved: z.string(),
  paid: z.string(),
  rejected: z.string(),
});

const exportSchema = z.object({
  id: z.uuid(),
  fileName: z.string(),
  byteSize: z.number().int(),
  madeAt: z.iso.datetime(),
  madeBy: personSchema,
});

const monthStateSchema = z.object({
  /** `YYYY-MM`. */
  month: z.string(),
  closed: z.boolean(),
  closedAt: z.iso.datetime().nullable(),
  closedBy: personSchema.nullable(),
  reopenedAt: z.iso.datetime().nullable(),
  reopenedBy: personSchema.nullable(),
  reopenReason: z.string().nullable(),
  /** For reopening; 0 for a month never closed. */
  version: z.number().int(),
});

const monthSummarySchema = monthStateSchema.extend({
  currency: z.string(),
  totals: totalsSchema,
  byEmployee: z.array(z.object({ person: personSchema, totals: totalsSchema })),
  byType: z.array(
    z.object({ category: z.object({ id: z.uuid(), name: z.string() }), totals: totalsSchema }),
  ),
  /** The files kept by each close, newest first. */
  exports: z.array(exportSchema),
});

const fileSchema = z.object({
  fileName: z.string(),
  contentType: z.literal(XLSX_CONTENT_TYPE),
  base64: z.string(),
});

function stateBody(
  month: string,
  row: ExpenseMonth | undefined,
  people: ReadonlyMap<string, string>,
): z.infer<typeof monthStateSchema> {
  const person = (id: string | null) =>
    id === null ? null : { id, name: people.get(String(id)) ?? '' };
  return {
    month,
    closed: row !== undefined && row.closedAt !== null,
    closedAt: isoOrNull(row?.closedAt ?? null),
    closedBy: person(row?.closedBy ?? null),
    reopenedAt: isoOrNull(row?.reopenedAt ?? null),
    reopenedBy: person(row?.reopenedBy ?? null),
    reopenReason: row?.reopenReason ?? null,
    version: row?.version ?? 0,
  };
}

function exportBody(
  kept: ExpenseMonthExport,
  people: ReadonlyMap<string, string>,
): z.infer<typeof exportSchema> {
  return {
    id: kept.id,
    fileName: kept.fileName,
    byteSize: kept.byteSize,
    madeAt: iso(kept.madeAt),
    madeBy: { id: kept.madeBy, name: people.get(String(kept.madeBy)) ?? '' },
  };
}

const totalsBody = (totals: MonthTotals): z.infer<typeof totalsSchema> => ({ ...totals });

export const listExpenseMonthsRoute = defineRoute({
  method: 'get',
  path: '/v1/expenses/months',
  operationId: 'listExpenseMonths',
  summary: 'A year of expense months: which are closed, and what each holds',
  description:
    'The twelve months of `year`, newest first, each with whether it is closed and its totals (withdrawn claims left out). Months follow the company’s own days.',
  tags: TAGS,
  security: 'authenticated',
  permission: 'expense.approve',
  feature: HR,
  params: noSchema,
  query: z.object({ year: z.coerce.number().int().min(2000).max(2100) }),
  body: noSchema,
  responses: {
    200: {
      description: 'The months.',
      schema: z.object({
        items: z.array(monthStateSchema.extend({ totals: totalsSchema })),
      }),
    },
  },
  handler: async ({ query }, context) => {
    const { principal } = context;
    const year = String(query.year);
    const items = await withTenant(principal.tenantId, async (tx) => {
      const [rows, members, claims] = await Promise.all([
        tx.expenseMonths.list(`${year}-01-01`, `${year}-12-01`),
        tx.tenantUsers.list({ includeDeleted: true }),
        tx.hrExpenses.forPeriod(`${year}-01-01`, `${year}-12-31`),
      ]);
      const people = new Map(members.map((member) => [String(member.userId), member.displayName]));
      const byMonth = new Map(rows.map((row) => [row.month.slice(0, 7), row]));
      return Array.from({ length: 12 }, (_unused, index) => {
        const month = `${year}-${String(12 - index).padStart(2, '0')}`;
        const inMonth = claims.filter((claim) => claim.spentOn.startsWith(month));
        return {
          ...stateBody(month, byMonth.get(month), people),
          totals: totalsBody(summarize(inMonth, people, new Map()).totals),
        };
      });
    });
    return { status: 200, body: { items } };
  },
});

export const getExpenseMonthRoute = defineRoute({
  method: 'get',
  path: '/v1/expenses/months/:month',
  operationId: 'getExpenseMonth',
  summary: 'An expense month: its totals by employee and by type, and its kept files',
  description:
    'Withdrawn claims are left out; the claims themselves are listed by `GET /v1/expenses?scope=all&from=…&to=…`.',
  tags: TAGS,
  security: 'authenticated',
  permission: 'expense.approve',
  feature: HR,
  params: monthParams,
  query: noSchema,
  body: noSchema,
  responses: { 200: { description: 'The month.', schema: monthSummarySchema } },
  handler: async ({ params }, context) => ({
    status: 200,
    body: await monthSummary(context.principal.tenantId, params.month),
  }),
});

export const closeExpenseMonthRoute = defineRoute({
  method: 'post',
  path: '/v1/expenses/months/:month/close',
  operationId: 'closeExpenseMonth',
  summary: 'Close a month of expenses, and keep its Excel file',
  description:
    'Once every claim spent in the month is decided (409 `expense_month_waiting` says how many still wait). A closed month takes no new claim and no change to one, except paying approved claims back; the database refuses them too. Closing keeps the month’s Excel file, listed on the month and downloaded with `GET …/exports/{exportId}`. 409 `expense_month_already_closed` when it is closed already. A month not yet ended may be closed (for a company that closes early).',
  tags: TAGS,
  security: 'authenticated',
  permission: 'expense.approve',
  feature: HR,
  params: monthParams,
  query: noSchema,
  body: noSchema,
  responses: {
    200: { description: 'The month, closed.', schema: monthSummarySchema },
    409: { description: 'Claims still wait, or it is closed already.' },
  },
  handler: async ({ params }, context) => {
    const { principal } = context;
    const first = `${params.month}-01`;
    await withTenant(principal.tenantId, async (tx) => {
      // Claims written meanwhile finish first, or wait and are then refused.
      await tx.expenseMonths.lock(first);
      const data = await monthData(tx, params.month);
      if (data.summary.totals.waiting > 0) {
        throw conflict(
          'expense_month_waiting',
          `${String(data.summary.totals.waiting)} claim(s) of ${params.month} still wait for a decision. Approve or reject them, then close the month.`,
        );
      }
      const closed = await tx.expenseMonths.close(first, principal.userId);
      if (closed === undefined) {
        throw conflict('expense_month_already_closed', `${params.month} is closed already.`);
      }
      const file = await monthWorkbook(tx, data, { closedAt: closed.closedAt, now: new Date() });
      const kept = await tx.expenseMonths.saveExport({
        month: first,
        madeBy: principal.userId,
        fileName: file.fileName,
        content: file.content,
      });
      await audit(tx, context, 'expense.month_closed', 'expense_month', first, {
        month: params.month,
        lines: data.summary.totals.lines,
        approved: data.summary.totals.approved,
        exportId: kept.id,
      });
    });
    return { status: 200, body: await monthSummary(principal.tenantId, params.month) };
  },
});

export const reopenExpenseMonthRoute = defineRoute({
  method: 'post',
  path: '/v1/expenses/months/:month/reopen',
  operationId: 'reopenExpenseMonth',
  summary: 'Reopen a closed month of expenses, saying why',
  description:
    'Claims may then be made, changed and decided in it again. The files kept by earlier closes stay; closing again keeps a new one. 409 `expense_month_not_closed` when it is open; `expectedVersion` is the month’s `version`.',
  tags: TAGS,
  security: 'authenticated',
  permission: 'expense.approve',
  feature: HR,
  params: monthParams,
  query: noSchema,
  body: z.object({
    expectedVersion: z.number().int().min(1),
    reason: z.string().trim().min(1).max(1000),
  }),
  responses: {
    200: { description: 'The month, open.', schema: monthSummarySchema },
    409: { description: 'Not closed, or changed elsewhere.' },
  },
  handler: async ({ params, body }, context) => {
    const { principal } = context;
    const first = `${params.month}-01`;
    await withTenant(principal.tenantId, async (tx) => {
      const row = await tx.expenseMonths.find(first);
      if (row?.closedAt === null || row === undefined) {
        throw conflict('expense_month_not_closed', `${params.month} is not closed.`);
      }
      const reopened = await tx.expenseMonths.reopen(
        first,
        body.expectedVersion,
        principal.userId,
        body.reason,
      );
      if (reopened === undefined) {
        throw versionConflict();
      }
      await audit(tx, context, 'expense.month_reopened', 'expense_month', first, {
        month: params.month,
        reason: body.reason,
      });
    });
    return { status: 200, body: await monthSummary(principal.tenantId, params.month) };
  },
});

export const exportExpenseMonthRoute = defineRoute({
  method: 'get',
  path: '/v1/expenses/months/:month/export',
  operationId: 'exportExpenseMonth',
  summary: 'The month’s Excel file as it stands now',
  description:
    'Every claim spent in the month but withdrawn ones, and a summary by employee and by type, in the company’s language. Named `expenses-YYYY-MM-draft.xlsx` while the month is open. Base64 in JSON, as other files the apps save.',
  tags: TAGS,
  security: 'authenticated',
  permission: 'expense.approve',
  feature: HR,
  params: monthParams,
  query: noSchema,
  body: noSchema,
  responses: { 200: { description: 'The workbook.', schema: fileSchema } },
  handler: async ({ params }, context) => {
    const { principal } = context;
    const file = await withTenant(principal.tenantId, async (tx) => {
      const [data, row] = await Promise.all([
        monthData(tx, params.month),
        tx.expenseMonths.find(`${params.month}-01`),
      ]);
      return monthWorkbook(tx, data, { closedAt: row?.closedAt ?? null, now: new Date() });
    });
    return {
      status: 200,
      body: {
        fileName: file.fileName,
        contentType: XLSX_CONTENT_TYPE,
        base64: file.content.toString('base64'),
      },
    };
  },
});

export const getExpenseMonthExportRoute = defineRoute({
  method: 'get',
  path: '/v1/expenses/months/:month/exports/:exportId',
  operationId: 'getExpenseMonthExport',
  summary: 'An Excel file a close of the month kept, as it was then',
  tags: TAGS,
  security: 'authenticated',
  permission: 'expense.approve',
  feature: HR,
  params: monthParams.extend({ exportId: z.uuid() }),
  query: noSchema,
  body: noSchema,
  responses: {
    200: { description: 'The workbook.', schema: fileSchema },
    404: { description: 'No such file for this month.' },
  },
  handler: async ({ params }, context) => {
    const { principal } = context;
    const kept = await withTenant(principal.tenantId, (tx) =>
      tx.expenseMonths.exportFile(params.exportId),
    );
    if (kept?.month.slice(0, 7) !== params.month) {
      throw notFound('This month has no such file.');
    }
    return {
      status: 200,
      body: {
        fileName: kept.fileName,
        contentType: XLSX_CONTENT_TYPE,
        base64: kept.content.toString('base64'),
      },
    };
  },
});

async function monthSummary(
  tenantId: string,
  month: string,
): Promise<z.infer<typeof monthSummarySchema>> {
  return withTenant(tenantId, async (tx) => {
    const [data, row, kept, settings] = await Promise.all([
      monthData(tx, month),
      tx.expenseMonths.find(`${month}-01`),
      tx.expenseMonths.exports(`${month}-01`),
      tx.settings.get(),
    ]);
    return {
      ...stateBody(month, row, data.people),
      currency: settings.currency,
      totals: totalsBody(data.summary.totals),
      byEmployee: data.summary.byEmployee.map((entry) => ({
        person: { id: entry.claimantId, name: entry.name },
        totals: totalsBody(entry.totals),
      })),
      byType: data.summary.byType.map((entry) => ({
        category: { id: entry.categoryId, name: entry.name },
        totals: totalsBody(entry.totals),
      })),
      exports: kept.map((file) => exportBody(file, data.people)),
    };
  });
}

export const expenseMonthRoutes = [
  listExpenseMonthsRoute,
  getExpenseMonthRoute,
  closeExpenseMonthRoute,
  reopenExpenseMonthRoute,
  exportExpenseMonthRoute,
  getExpenseMonthExportRoute,
];
