import {
  formatExpenseReference,
  formatWorkOrderReference,
  fromUnits,
  toUnits,
} from '@integr8/core';
import type { ExpenseClaim, TenantTransaction } from '@integr8/db';
import { ar, en, formatDate } from '@integr8/i18n/core';
import { messageLocale } from '../notifications/words.js';
import { writeWorkbook, type WorkbookCell, type WorkbookSheet } from './workbook.js';

/**
 * A month of expense claims (the daily expense form): its totals by employee
 * and by type, and the Excel file a reviewer downloads or that closing the
 * month keeps. A month is a calendar month of the company's own days: a claim's
 * `spentOn` is already a day in the company's time zone.
 *
 * Withdrawn claims are left out everywhere: a withdrawn claim was taken back,
 * or replaced by the claim that changed its line, which is counted instead.
 */

/** `YYYY-MM`. */
export const MONTH_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])$/;

export interface MonthBounds {
  /** `YYYY-MM-01`. */
  first: string;
  /** The month's last day. */
  last: string;
}

export function monthBounds(month: string): MonthBounds {
  const match = MONTH_PATTERN.exec(month);
  if (match === null) {
    throw new Error(`Not a month: ${month}`);
  }
  const year = Number(match[1]);
  const index = Number(match[2]);
  const days = new Date(Date.UTC(year, index, 0)).getUTCDate();
  return { first: `${month}-01`, last: `${month}-${String(days).padStart(2, '0')}` };
}

export interface MonthTotals {
  lines: number;
  /** What was claimed, every status but withdrawn. */
  claimed: string;
  waiting: number;
  waitingAmount: string;
  /** What will be or was paid back: approved and paid claims, at their payable amount. */
  approved: string;
  paid: string;
  rejected: string;
}

export interface MonthSummary {
  totals: MonthTotals;
  byEmployee: { claimantId: string; name: string; totals: MonthTotals }[];
  byType: { categoryId: string; name: string; totals: MonthTotals }[];
}

function emptyTotals(): {
  lines: number;
  claimed: bigint;
  waiting: number;
  waitingAmount: bigint;
  approved: bigint;
  paid: bigint;
  rejected: bigint;
} {
  return {
    lines: 0,
    claimed: 0n,
    waiting: 0,
    waitingAmount: 0n,
    approved: 0n,
    paid: 0n,
    rejected: 0n,
  };
}

type Running = ReturnType<typeof emptyTotals>;

function add(running: Running, claim: ExpenseClaim): void {
  const amount = toUnits(claim.amount);
  const payable = toUnits(claim.payableAmount);
  running.lines += 1;
  running.claimed += amount;
  if (claim.status === 'submitted') {
    running.waiting += 1;
    running.waitingAmount += amount;
  } else if (claim.status === 'approved' || claim.status === 'paid') {
    running.approved += payable;
    if (claim.status === 'paid') {
      running.paid += payable;
    }
  } else if (claim.status === 'rejected') {
    running.rejected += amount;
  }
}

function finish(running: Running): MonthTotals {
  return {
    lines: running.lines,
    claimed: fromUnits(running.claimed),
    waiting: running.waiting,
    waitingAmount: fromUnits(running.waitingAmount),
    approved: fromUnits(running.approved),
    paid: fromUnits(running.paid),
    rejected: fromUnits(running.rejected),
  };
}

/** Totals of a month's claims (withdrawn ones left out), by employee and by type, by name. */
export function summarize(
  claims: readonly ExpenseClaim[],
  people: ReadonlyMap<string, string>,
  categories: ReadonlyMap<string, string>,
): MonthSummary {
  const all = emptyTotals();
  const employees = new Map<string, Running>();
  const types = new Map<string, Running>();
  for (const claim of claims) {
    if (claim.status === 'withdrawn') {
      continue;
    }
    add(all, claim);
    const employee = employees.get(claim.claimantId) ?? emptyTotals();
    add(employee, claim);
    employees.set(claim.claimantId, employee);
    const type = types.get(claim.categoryId) ?? emptyTotals();
    add(type, claim);
    types.set(claim.categoryId, type);
  }
  const byName = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name);
  return {
    totals: finish(all),
    byEmployee: [...employees]
      .map(([claimantId, running]) => ({
        claimantId,
        name: people.get(claimantId) ?? '',
        totals: finish(running),
      }))
      .sort(byName),
    byType: [...types]
      .map(([categoryId, running]) => ({
        categoryId,
        name: categories.get(categoryId) ?? '',
        totals: finish(running),
      }))
      .sort(byName),
  };
}

export interface MonthData {
  month: string;
  bounds: MonthBounds;
  /** Every claim spent in the month, withdrawn ones included (they name what replaced them). */
  claims: ExpenseClaim[];
  people: Map<string, string>;
  categories: Map<string, string>;
  summary: MonthSummary;
}

export async function monthData(tx: TenantTransaction, month: string): Promise<MonthData> {
  const bounds = monthBounds(month);
  const [claims, members, categories] = await Promise.all([
    tx.hrExpenses.forPeriod(bounds.first, bounds.last),
    tx.tenantUsers.list({ includeDeleted: true }),
    tx.hrExpenses.categories({ includeArchived: true }),
  ]);
  const people = new Map(members.map((member) => [String(member.userId), member.displayName]));
  const categoryNames = new Map(categories.map((category) => [category.id, category.name]));
  return {
    month,
    bounds,
    claims,
    people,
    categories: categoryNames,
    summary: summarize(claims, people, categoryNames),
  };
}

// ---------------------------------------------------------------------------
// The Excel file
// ---------------------------------------------------------------------------

export function exportFileName(month: string, closed: boolean): string {
  return `expenses-${month}${closed ? '' : '-draft'}.xlsx`;
}

/**
 * The month's workbook, in the company's language: every claim but withdrawn
 * ones, one row each, then a summary sheet by employee and by type.
 */
export async function monthWorkbook(
  tx: TenantTransaction,
  data: MonthData,
  state: { closedAt: Date | null; now: Date },
): Promise<{ fileName: string; content: Buffer }> {
  const settings = await tx.settings.get();
  const locale = messageLocale(settings.locale);
  const words = (locale === 'ar' ? ar : en).expenseExport;
  const kept = data.claims.filter((claim) => claim.status !== 'withdrawn');

  const jobIds = [
    ...new Set(kept.flatMap((claim) => (claim.workOrderId === null ? [] : [claim.workOrderId]))),
  ];
  const jobs = new Map(
    (await Promise.all(jobIds.map((id) => tx.workOrders.find(id)))).flatMap((job) =>
      job === undefined ? [] : [[job.id, job] as const],
    ),
  );
  const customerIds = [
    ...new Set([
      ...kept.flatMap((claim) => (claim.customerId === null ? [] : [claim.customerId])),
      ...[...jobs.values()].map((job) => job.customerId),
    ]),
  ];
  const customers = new Map(
    (await Promise.all(customerIds.map((id) => tx.customers.find(id)))).flatMap((customer) =>
      customer === undefined ? [] : [[customer.id, customer.name] as const],
    ),
  );
  const submissionIds = [
    ...new Set(kept.flatMap((claim) => (claim.submissionId === null ? [] : [claim.submissionId]))),
  ];
  const submissions = (
    await Promise.all(submissionIds.map((id) => tx.submissions.findById(id)))
  ).flatMap((found) => (found === undefined ? [] : [found]));
  const formTitles = new Map(
    (
      await Promise.all(
        [...new Set(submissions.map((found) => found.formId))].map((id) => tx.forms.findForm(id)),
      )
    ).flatMap((form) => (form === undefined ? [] : [[form.id, form.title] as const])),
  );
  const sourceTitle = new Map(
    submissions.map((found) => [found.id, found.title ?? formTitles.get(found.formId) ?? '']),
  );
  const references = new Map(data.claims.map((claim) => [claim.id, claim.reference]));
  for (const claim of kept) {
    if (claim.replacesClaimId !== null && !references.has(claim.replacesClaimId)) {
      const replaced = await tx.hrExpenses.find(claim.replacesClaimId);
      if (replaced !== undefined) {
        references.set(replaced.id, replaced.reference);
      }
    }
  }

  const text = (value: string | null | undefined): WorkbookCell =>
    value === null || value === undefined || value === '' ? null : { text: value };
  const c = words.columns;
  const lines: WorkbookCell[][] = [
    [
      c.reference,
      c.employee,
      c.spentOn,
      c.type,
      c.description,
      c.job,
      c.customer,
      c.amount,
      c.approvedAmount,
      c.amountNote,
      c.payable,
      c.currency,
      c.status,
      c.rejectReason,
      c.settleVia,
      c.paidVia,
      c.form,
      c.replaces,
    ].map((heading) => ({ text: heading })),
    ...kept.map((claim): WorkbookCell[] => {
      const job = claim.workOrderId === null ? undefined : jobs.get(claim.workOrderId);
      const customerId = claim.customerId ?? job?.customerId;
      const replaced =
        claim.replacesClaimId === null ? undefined : references.get(claim.replacesClaimId);
      return [
        { text: formatExpenseReference(claim.reference) },
        text(data.people.get(claim.claimantId)),
        { date: claim.spentOn },
        text(data.categories.get(claim.categoryId)),
        text(claim.description),
        text(job === undefined ? undefined : formatWorkOrderReference(job.reference)),
        text(customerId === undefined ? undefined : customers.get(customerId)),
        { amount: claim.amount },
        claim.approvedAmount === null ? null : { amount: claim.approvedAmount },
        text(claim.amountNote),
        claim.status === 'rejected' ? null : { amount: claim.payableAmount },
        { text: claim.currency },
        { text: words.status[claim.status] },
        text(claim.rejectReason),
        claim.settleVia === null ? null : { text: words.settleVia[claim.settleVia] },
        claim.paidVia === null ? null : { text: words.paidVia[claim.paidVia] },
        text(claim.submissionId === null ? undefined : sourceTitle.get(claim.submissionId)),
        text(replaced === undefined ? undefined : formatExpenseReference(replaced)),
      ];
    }),
  ];

  const s = words.summary;
  const totalsRow = (name: string, totals: MonthTotals, bold = false): WorkbookCell[] => [
    { text: name, bold },
    { count: totals.lines, bold },
    { amount: totals.claimed, bold },
    { count: totals.waiting, bold },
    { amount: totals.approved, bold },
    { amount: totals.paid, bold },
    { amount: totals.rejected, bold },
  ];
  const heading = (first: string): WorkbookCell[] =>
    [first, s.lines, s.claimed, s.waiting, s.approved, s.paid, s.rejected].map((word) => ({
      text: word,
      bold: true,
    }));
  const monthName = formatDate(`${data.month}-15T12:00:00Z`, {
    locale: locale === 'ar' ? 'ar-EG' : 'en-GB',
    timeZone: 'UTC',
  }).replace(/^\d+\s+/u, '');
  const summary: WorkbookCell[][] = [
    [{ text: s.title.replace('{{month}}', monthName), bold: true }],
    [
      {
        text:
          state.closedAt === null
            ? s.open
            : s.closed.replace(
                '{{date}}',
                formatDate(state.closedAt, {
                  locale: locale === 'ar' ? 'ar-EG' : 'en-GB',
                  timeZone: settings.timezone,
                }),
              ),
      },
    ],
    [],
    [{ text: s.byEmployee, bold: true }],
    heading(s.employee),
    ...data.summary.byEmployee.map((row) => totalsRow(row.name, row.totals)),
    totalsRow(s.total, data.summary.totals, true),
    [],
    [{ text: s.byType, bold: true }],
    heading(s.type),
    ...data.summary.byType.map((row) => totalsRow(row.name, row.totals)),
    totalsRow(s.total, data.summary.totals, true),
  ];

  const rightToLeft = locale === 'ar';
  const sheets: WorkbookSheet[] = [
    {
      name: words.summarySheet,
      rows: summary,
      columnWidths: [30, 10, 16, 10, 16, 16, 16],
      rightToLeft,
    },
    {
      name: words.linesSheet,
      rows: lines,
      columnWidths: [12, 24, 12, 18, 40, 12, 24, 14, 14, 30, 14, 9, 12, 30, 16, 14, 24, 14],
      headingRow: true,
      rightToLeft,
    },
  ];
  return {
    fileName: exportFileName(data.month, state.closedAt !== null),
    content: Buffer.from(writeWorkbook(sheets, state.now)),
  };
}
