import {
  EXPENSE_CLAIM_STATUSES,
  expenseClaimStatusSchema,
  expensePaidViaSchema,
  expenseSettlementSchema,
  formatExpenseReference,
  formatWorkOrderReference,
  holds,
  ledgerAmountSchema,
  parseExpenseReference,
  toUnits,
  type Principal,
} from '@integr8/core';
import {
  type ExpenseCategory,
  type ExpenseClaim,
  type TenantTransaction,
  withTenant,
} from '@integr8/db';
import { z } from 'zod';
import {
  ApiError,
  conflict,
  type ErrorDetail,
  forbidden,
  notFound,
  unprocessable,
} from '../../http/errors.js';
import { isFeatureEnabled } from '../../http/features.js';
import { defineRoute, noSchema, type RequestContext } from '../../http/routes.js';
import { crmAudit as audit, versionConflict } from './crm-shared.js';
import {
  attachmentBodies,
  attachmentSchema,
  many,
  type People,
  peopleOf,
  personBody,
  personSchema,
  readableWorkOrder,
} from './operations.js';
import { companyToday } from './sales-quotes.js';
import { detailBody, detailSchema as submissionDetailSchema } from './submissions.js';
import { iso, isoOrNull } from './schemas.js';

/**
 * Staff expense claims (seventh round; ADR-0010).
 *
 * Every member claims, with receipts attached as files; somebody else — an
 * owner, admin or HR manager — approves or rejects, and pays back directly or
 * through the next pay run. Claims are in the company's currency. A claim
 * never changes once submitted: a wrong one is withdrawn and claimed again.
 * Approving and paying back post to the ledger when it is set up.
 */

const TAGS = ['expenses'];
const HR = 'hr' as const;

export const expenseCategorySchema = z.object({
  id: z.uuid(),
  name: z.string(),
  /** The ledger account an approved claim posts to; the staff expenses account when null. */
  accountId: z.uuid().nullable(),
  archived: z.boolean(),
  version: z.number().int(),
});

export const expenseClaimSchema = z.object({
  id: z.uuid(),
  /** `EX-000123`. */
  reference: z.string(),
  claimant: personSchema,
  category: z.object({ id: z.uuid(), name: z.string() }),
  workOrder: z.object({ id: z.uuid(), reference: z.string() }).nullable(),
  /** The customer it was spent for (0025): named on the claim, or its job's customer. */
  customer: z.object({ id: z.uuid(), name: z.string() }).nullable(),
  spentOn: z.iso.date(),
  amount: z.string(),
  currency: z.string(),
  description: z.string(),
  status: expenseClaimStatusSchema,
  submittedAt: z.iso.datetime(),
  decidedBy: personSchema.nullable(),
  decidedAt: z.iso.datetime().nullable(),
  rejectReason: z.string().nullable(),
  settleVia: expenseSettlementSchema.nullable(),
  paidVia: expensePaidViaSchema.nullable(),
  paidBy: personSchema.nullable(),
  paidAt: z.iso.datetime().nullable(),
  paymentReference: z.string().nullable(),
  /** What the approver settled on when it differs from `amount` (P40), and why. */
  approvedAmount: z.string().nullable(),
  amountNote: z.string().nullable(),
  /** What is posted and paid back: `approvedAmount` when set, otherwise `amount`. */
  payableAmount: z.string(),
  /** The submitted form whose action made this claim (P40). */
  submission: z.object({ id: z.uuid(), formId: z.uuid(), title: z.string() }).nullable(),
  /** The expense line of that submission it was made from (0025, the daily expense form). */
  formEntryId: z.string().nullable(),
  /** The claim this one replaced when its claimant changed a waiting line (0025). */
  replacesClaimId: z.uuid().nullable(),
  version: z.number().int(),
});

const claimDetailSchema = expenseClaimSchema.extend({
  receipts: z.array(attachmentSchema),
  /** The claim that replaced this one when its line was changed (0025). */
  replacedBy: z.object({ id: z.uuid(), reference: z.string() }).nullable(),
  can: z.object({
    attach: z.boolean(),
    withdraw: z.boolean(),
    /** Change it while it waits: `POST /v1/expenses/{id}/revise` (0025). */
    revise: z.boolean(),
    decide: z.boolean(),
    pay: z.boolean(),
  }),
});

const claimParams = z.object({ claimId: z.uuid() });
const versionBody = z.object({ expectedVersion: z.number().int().min(1) });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function categoryBody(category: ExpenseCategory): z.infer<typeof expenseCategorySchema> {
  return {
    id: category.id,
    name: category.name,
    accountId: category.accountId,
    archived: category.archivedAt !== null,
    version: category.version,
  };
}

async function claimBodies(
  tx: TenantTransaction,
  claims: readonly ExpenseClaim[],
  people?: People,
): Promise<z.infer<typeof expenseClaimSchema>[]> {
  const [known, categories, jobs, sources] = await Promise.all([
    people === undefined ? peopleOf(tx) : Promise.resolve(people),
    tx.hrExpenses.categories({ includeArchived: true }),
    Promise.all(
      [
        ...new Set(
          claims.flatMap((claim) => (claim.workOrderId === null ? [] : [claim.workOrderId])),
        ),
      ].map((id) => tx.workOrders.find(id)),
    ),
    claimSources(tx, claims),
  ]);
  const jobCustomer = new Map(
    jobs.flatMap((job) => (job === undefined ? [] : [[job.id, job.customerId] as const])),
  );
  const customerOf = (claim: ExpenseClaim): string | null =>
    claim.customerId ??
    (claim.workOrderId === null ? null : (jobCustomer.get(claim.workOrderId) ?? null));
  const customerNames = new Map(
    (
      await Promise.all(
        [
          ...new Set(
            claims.flatMap((claim) => {
              const id = customerOf(claim);
              return id === null ? [] : [id];
            }),
          ),
        ].map((id) => tx.customers.find(id)),
      )
    ).flatMap((customer) =>
      customer === undefined ? [] : [[customer.id, customer.name] as const],
    ),
  );
  const categoryName = new Map(categories.map((category) => [category.id, category.name]));
  const jobReference = new Map(
    jobs.flatMap((job) =>
      job === undefined ? [] : [[job.id, formatWorkOrderReference(job.reference)] as const],
    ),
  );
  return claims.map((claim) => ({
    id: claim.id,
    reference: formatExpenseReference(claim.reference),
    claimant: personBody(claim.claimantId, known),
    category: { id: claim.categoryId, name: categoryName.get(claim.categoryId) ?? '' },
    workOrder:
      claim.workOrderId === null
        ? null
        : { id: claim.workOrderId, reference: jobReference.get(claim.workOrderId) ?? '' },
    customer: ((id) => (id === null ? null : { id, name: customerNames.get(id) ?? '' }))(
      customerOf(claim),
    ),
    spentOn: claim.spentOn,
    amount: claim.amount,
    currency: claim.currency,
    description: claim.description,
    status: claim.status,
    submittedAt: iso(claim.submittedAt),
    decidedBy: claim.decidedBy === null ? null : personBody(claim.decidedBy, known),
    decidedAt: isoOrNull(claim.decidedAt),
    rejectReason: claim.rejectReason,
    settleVia: claim.settleVia,
    paidVia: claim.paidVia,
    paidBy: claim.paidBy === null ? null : personBody(claim.paidBy, known),
    paidAt: isoOrNull(claim.paidAt),
    paymentReference: claim.paymentReference,
    approvedAmount: claim.approvedAmount,
    amountNote: claim.amountNote,
    payableAmount: claim.payableAmount,
    submission: claim.submissionId === null ? null : (sources.get(claim.submissionId) ?? null),
    formEntryId: claim.formEntryId,
    replacesClaimId: claim.replacesClaimId,
    version: claim.version,
  }));
}

/** The submissions form actions made these claims from, with the names they show. */
async function claimSources(
  tx: TenantTransaction,
  claims: readonly ExpenseClaim[],
): Promise<Map<string, { id: string; formId: string; title: string }>> {
  const ids = [
    ...new Set(
      claims.flatMap((claim) => (claim.submissionId === null ? [] : [claim.submissionId])),
    ),
  ];
  const found = new Map<string, { id: string; formId: string; title: string }>();
  if (ids.length === 0) {
    return found;
  }
  const submissions = (await Promise.all(ids.map((id) => tx.submissions.findById(id)))).flatMap(
    (submission) => (submission === undefined ? [] : [submission]),
  );
  const forms = new Map(
    (
      await Promise.all(
        [...new Set(submissions.map((submission) => submission.formId))].map((id) =>
          tx.forms.findForm(id),
        ),
      )
    ).flatMap((form) => (form === undefined ? [] : [[form.id, form.title] as const])),
  );
  for (const submission of submissions) {
    found.set(submission.id, {
      id: submission.id,
      formId: submission.formId,
      title: submission.title ?? forms.get(submission.formId) ?? '',
    });
  }
  return found;
}

const own = (principal: Principal, claim: ExpenseClaim) => claim.claimantId === principal.userId;

/** A claim this person may read: their own, or any for an approver. */
export async function readableClaim(
  tx: TenantTransaction,
  principal: Principal,
  claimId: string,
  lock = false,
): Promise<ExpenseClaim> {
  const claim = lock ? await tx.hrExpenses.lock(claimId) : await tx.hrExpenses.find(claimId);
  if (claim === undefined || !(own(principal, claim) || holds(principal, 'expense.approve'))) {
    throw notFound('This expense claim does not exist.');
  }
  return claim;
}

/** May this person add or remove receipts on this claim: its claimant while it waits, or an approver. */
export function mayAttachReceipt(principal: Principal, claim: ExpenseClaim): boolean {
  return (
    (own(principal, claim) && claim.status === 'submitted') ||
    (holds(principal, 'expense.approve') && claim.status !== 'withdrawn')
  );
}

async function claimDetail(
  tx: TenantTransaction,
  principal: Principal,
  claim: ExpenseClaim,
): Promise<z.infer<typeof claimDetailSchema>> {
  const people = await peopleOf(tx);
  const [body] = await claimBodies(tx, [claim], people);
  const receipts = await attachmentBodies(
    tx,
    await tx.attachments.list({ expenseClaimId: claim.id }),
    people,
  );
  const approver = holds(principal, 'expense.approve');
  if (body === undefined) {
    throw notFound('This expense claim does not exist.');
  }
  const replacement =
    claim.status === 'withdrawn' ? await tx.hrExpenses.replacementOf(claim.id) : undefined;
  return {
    ...body,
    receipts,
    replacedBy:
      replacement === undefined
        ? null
        : { id: replacement.id, reference: formatExpenseReference(replacement.reference) },
    can: {
      attach: mayAttachReceipt(principal, claim),
      withdraw: own(principal, claim) && claim.status === 'submitted',
      revise: own(principal, claim) && claim.status === 'submitted',
      decide: approver && !own(principal, claim) && claim.status === 'submitted',
      pay: approver && claim.status === 'approved' && claim.settleVia === 'direct',
    },
  };
}

function encodeCursor(next: { at: string; id: string } | undefined): string | null {
  return next === undefined
    ? null
    : Buffer.from(JSON.stringify(next), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string | undefined): { at: string; id: string } | undefined {
  if (cursor === undefined) {
    return undefined;
  }
  try {
    const parsed = z
      .object({ at: z.iso.datetime(), id: z.uuid() })
      .safeParse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

async function auditClaim(
  tx: TenantTransaction,
  context: RequestContext,
  action: string,
  claim: ExpenseClaim,
  extra: Record<string, unknown> = {},
) {
  await audit(tx, context, action, 'expense_claim', claim.id, {
    reference: formatExpenseReference(claim.reference),
    amount: claim.amount,
    ...(claim.approvedAmount === null
      ? {}
      : { approvedAmount: claim.approvedAmount, amountNote: claim.amountNote }),
    ...(claim.submissionId === null
      ? {}
      : { submissionId: claim.submissionId, formActionId: claim.formActionId }),
    ...extra,
  });
}

// ---------------------------------------------------------------------------
// Categories
// ---------------------------------------------------------------------------

export const listExpenseCategoriesRoute = defineRoute({
  method: 'get',
  path: '/v1/expenses/categories',
  operationId: 'listExpenseCategories',
  summary: 'What expenses may be claimed for',
  tags: TAGS,
  security: 'authenticated',
  permission: 'expense.submit',
  feature: HR,
  params: noSchema,
  query: z.object({ archived: z.enum(['true', 'false']).optional() }),
  body: noSchema,
  responses: {
    200: {
      description: 'Categories.',
      schema: z.object({ items: z.array(expenseCategorySchema) }),
    },
  },
  handler: async ({ query }, context) => {
    const { principal } = context;
    const items = await withTenant(principal.tenantId, async (tx) =>
      (
        await tx.hrExpenses.categories({
          includeArchived: query.archived === 'true' && holds(principal, 'expense.approve'),
        })
      ).map(categoryBody),
    );
    return { status: 200, body: { items } };
  },
});

async function checkAccount(tx: TenantTransaction, accountId: string | null | undefined) {
  if (accountId === undefined || accountId === null) {
    return;
  }
  const account = await tx.ledger.account(accountId);
  if (account?.archivedAt !== null || account.type !== 'expense') {
    throw unprocessable('account_not_usable', 'Choose an expense account in use.', [
      {
        field: 'body.accountId',
        code: 'account_not_usable',
        message: 'An expense account in use.',
      },
    ]);
  }
}

export const createExpenseCategoryRoute = defineRoute({
  method: 'post',
  path: '/v1/expenses/categories',
  operationId: 'createExpenseCategory',
  summary: 'Add an expense category',
  description:
    '`accountId`, when given, is an expense account in the ledger (422 `account_not_usable`). 409 `name_taken`.',
  tags: TAGS,
  security: 'authenticated',
  permission: 'expense.approve',
  feature: HR,
  params: noSchema,
  query: noSchema,
  body: z.object({
    name: z.string().trim().min(1).max(100),
    accountId: z.uuid().nullable().optional(),
  }),
  responses: {
    201: { description: 'The category.', schema: expenseCategorySchema },
    409: { description: 'Another category has this name.' },
  },
  handler: async ({ body }, context) => {
    const { principal } = context;
    const created = await withTenant(principal.tenantId, async (tx) => {
      await checkAccount(tx, body.accountId);
      const result = await tx.hrExpenses.createCategory(
        { name: body.name, accountId: body.accountId ?? null },
        principal.userId,
      );
      if (result === 'name_taken') {
        throw conflict('name_taken', 'Another category has this name.');
      }
      await audit(tx, context, 'expense.category_created', 'expense_category', result.id, {
        name: result.name,
      });
      return categoryBody(result);
    });
    return { status: 201, body: created };
  },
});

export const updateExpenseCategoryRoute = defineRoute({
  method: 'patch',
  path: '/v1/expenses/categories/:categoryId',
  operationId: 'updateExpenseCategory',
  summary: 'Rename, re-point or archive an expense category',
  tags: TAGS,
  security: 'authenticated',
  permission: 'expense.approve',
  feature: HR,
  params: z.object({ categoryId: z.uuid() }),
  query: noSchema,
  body: versionBody.extend({
    name: z.string().trim().min(1).max(100).optional(),
    accountId: z.uuid().nullable().optional(),
    archived: z.boolean().optional(),
  }),
  responses: {
    200: { description: 'The category.', schema: expenseCategorySchema },
    404: { description: 'No such category.' },
    409: { description: 'Changed elsewhere, or the name is taken.' },
  },
  handler: async ({ params, body }, context) => {
    const { principal } = context;
    const updated = await withTenant(principal.tenantId, async (tx) => {
      if ((await tx.hrExpenses.category(params.categoryId)) === undefined) {
        throw notFound('No such category.');
      }
      await checkAccount(tx, body.accountId);
      const result = await tx.hrExpenses.updateCategory(params.categoryId, body.expectedVersion, {
        ...(body.name === undefined ? {} : { name: body.name }),
        ...(body.accountId === undefined ? {} : { accountId: body.accountId }),
        ...(body.archived === undefined ? {} : { archived: body.archived }),
      });
      if (result === 'version_conflict') {
        throw versionConflict();
      }
      if (result === 'name_taken') {
        throw conflict('name_taken', 'Another category has this name.');
      }
      await audit(tx, context, 'expense.category_updated', 'expense_category', result.id, {
        changed: Object.keys(body).filter((key) => key !== 'expectedVersion'),
      });
      return categoryBody(result);
    });
    return { status: 200, body: updated };
  },
});

// ---------------------------------------------------------------------------
// Claims
// ---------------------------------------------------------------------------

export const listExpenseClaimsRoute = defineRoute({
  method: 'get',
  path: '/v1/expenses',
  operationId: 'listExpenseClaims',
  summary: 'Expense claims, newest first',
  description:
    '`scope=mine` (the default) is one’s own claims; `scope=all` is everybody’s, for approvers (owners, admins, HR managers, accountants). `q` is a claim number (`EX-000123`); `from` and `to` are the days spent, inclusive.',
  tags: TAGS,
  security: 'authenticated',
  permission: 'expense.submit',
  feature: HR,
  params: noSchema,
  query: z.object({
    scope: z.enum(['mine', 'all']).default('mine'),
    status: many(z.enum(EXPENSE_CLAIM_STATUSES), 5),
    claimantId: z.uuid().optional(),
    q: z.string().trim().max(40).optional(),
    /** Spent on or after this day (0025). */
    from: z.iso.date().optional(),
    /** Spent on or before this day (0025). */
    to: z.iso.date().optional(),
    cursor: z.string().max(300).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  }),
  body: noSchema,
  responses: {
    200: {
      description: 'A page, and how many claims wait for a decision (approvers only).',
      schema: z.object({
        items: z.array(expenseClaimSchema),
        nextCursor: z.string().nullable(),
        waiting: z.number().int().nullable(),
      }),
    },
    403: { description: 'Everybody’s claims are for approvers.' },
  },
  handler: async ({ query }, context) => {
    const { principal } = context;
    const approver = holds(principal, 'expense.approve');
    if (query.scope === 'all' && !approver) {
      throw forbidden('Only those who approve claims see everybody’s.');
    }
    const body = await withTenant(principal.tenantId, async (tx) => {
      const reference = query.q === undefined ? undefined : parseExpenseReference(query.q);
      const page = await tx.hrExpenses.list({
        ...(query.scope === 'mine'
          ? { claimantId: principal.userId }
          : query.claimantId === undefined
            ? {}
            : { claimantId: query.claimantId }),
        statuses: query.status,
        ...(query.q === undefined ? {} : { reference: reference ?? -1 }),
        from: query.from,
        to: query.to,
        before: decodeCursor(query.cursor),
        limit: query.limit,
      });
      return {
        items: await claimBodies(tx, page.items),
        nextCursor: encodeCursor(page.next),
        waiting: approver ? await tx.hrExpenses.waitingCount() : null,
      };
    });
    return { status: 200, body };
  },
});

export const getExpenseClaimRoute = defineRoute({
  method: 'get',
  path: '/v1/expenses/:claimId',
  operationId: 'getExpenseClaim',
  summary: 'An expense claim, its receipts and what this person may do with it',
  tags: TAGS,
  security: 'authenticated',
  permission: 'expense.submit',
  feature: HR,
  params: claimParams,
  query: noSchema,
  body: noSchema,
  responses: {
    200: { description: 'The claim.', schema: claimDetailSchema },
    404: { description: 'No such claim, or not one this person may read.' },
  },
  handler: async ({ params }, context) => {
    const { principal } = context;
    const body = await withTenant(principal.tenantId, async (tx) =>
      claimDetail(tx, principal, await readableClaim(tx, principal, params.claimId)),
    );
    return { status: 200, body };
  },
});

export const submitClaimBody = z.object({
  categoryId: z.uuid(),
  spentOn: z.iso.date(),
  amount: ledgerAmountSchema,
  description: z.string().trim().min(1).max(1000),
  workOrderId: z.uuid().nullable().optional(),
  /** The customer it was spent for (0025). */
  customerId: z.uuid().nullable().optional(),
  /** The phone's id for this claim, so a resent one lands once. */
  clientActionId: z.uuid().optional(),
});

/**
 * Submits a claim for this person; shared with the phone's outbox and with
 * form actions (P40), which pass the submission and action that made it.
 */
export async function submitClaim(
  tx: TenantTransaction,
  principal: Principal,
  body: z.infer<typeof submitClaimBody>,
  origin?: {
    submissionId: string | null;
    formActionId: string | null;
    formEntryId?: string | null;
    /** The waiting claim this one replaces (a changed line); withdrawn by the caller. */
    replacesClaimId?: string;
  },
): Promise<{ claim: ExpenseClaim; created: boolean }> {
  const category = await tx.hrExpenses.category(body.categoryId);
  if (category?.archivedAt !== null) {
    throw unprocessable('category_not_usable', 'Choose a category in use.', [
      { field: 'body.categoryId', code: 'category_not_usable', message: 'A category in use.' },
    ]);
  }
  if (body.spentOn > (await companyToday(tx))) {
    throw unprocessable('spent_in_future', 'An expense is claimed once it is spent.', [
      { field: 'body.spentOn', code: 'spent_in_future', message: 'Today or earlier.' },
    ]);
  }
  if (body.workOrderId !== undefined && body.workOrderId !== null) {
    await readableWorkOrder(tx, principal, body.workOrderId);
  }
  if (
    body.customerId !== undefined &&
    body.customerId !== null &&
    (await tx.customers.find(body.customerId)) === undefined
  ) {
    throw unprocessable('customer_not_found', 'Choose a customer of this company.', [
      { field: 'body.customerId', code: 'customer_not_found', message: 'A customer.' },
    ]);
  }
  // A phone resending a claim it already made gets that claim, even once its
  // month has closed; only a new claim is refused there.
  const resent =
    body.clientActionId === undefined
      ? undefined
      : await tx.hrExpenses.findByClientAction(body.clientActionId);
  if (resent === undefined) {
    await refuseClosedMonth(tx, body.spentOn);
  }
  const company = await tx.settings.get();
  return tx.hrExpenses.submit({
    claimantId: principal.userId,
    categoryId: category.id,
    workOrderId: body.workOrderId ?? null,
    customerId: body.customerId ?? null,
    spentOn: body.spentOn,
    amount: body.amount,
    currency: company.currency,
    description: body.description,
    clientActionId: body.clientActionId ?? null,
    submissionId: origin?.submissionId ?? null,
    formActionId: origin?.formActionId ?? null,
    formEntryId: origin?.formEntryId ?? null,
    replacesClaimId: origin?.replacesClaimId ?? null,
  });
}

/** 409 `expense_month_closed` for a day in a month a reviewer has closed (0025). */
export async function refuseClosedMonth(tx: TenantTransaction, day: string): Promise<void> {
  const month = await tx.expenseMonths.find(`${day.slice(0, 7)}-01`);
  if (month?.closedAt !== null && month !== undefined) {
    throw conflict(
      'expense_month_closed',
      `The expenses of ${day.slice(0, 7)} are closed. Ask a reviewer to reopen the month first.`,
    );
  }
}

export const submitExpenseClaimRoute = defineRoute({
  method: 'post',
  path: '/v1/expenses',
  operationId: 'submitExpenseClaim',
  summary: 'Claim an expense back',
  description:
    'In the company’s currency, spent today or earlier, for a category in use, optionally for a job this person may read. Attach receipts with `POST /v1/attachments` and `{ expenseClaimId }`. Honours `Idempotency-Key`; `clientActionId` makes a phone’s resent claim land once.',
  tags: TAGS,
  security: 'authenticated',
  permission: 'expense.submit',
  feature: HR,
  idempotent: true,
  params: noSchema,
  query: noSchema,
  body: submitClaimBody,
  responses: {
    201: { description: 'The claim.', schema: claimDetailSchema },
    422: { description: 'A category not in use, a date ahead, or a job not this person’s.' },
  },
  handler: async ({ body }, context) => {
    const { principal } = context;
    const detail = await withTenant(principal.tenantId, async (tx) => {
      const { claim, created } = await submitClaim(tx, principal, body);
      if (created) {
        await auditClaim(tx, context, 'expense.submitted', claim);
      }
      return claimDetail(tx, principal, claim);
    });
    return { status: 201, body: detail };
  },
});

export const withdrawExpenseClaimRoute = defineRoute({
  method: 'post',
  path: '/v1/expenses/:claimId/withdraw',
  operationId: 'withdrawExpenseClaim',
  summary: 'Withdraw one’s own claim while it waits',
  tags: TAGS,
  security: 'authenticated',
  permission: 'expense.submit',
  feature: HR,
  params: claimParams,
  query: noSchema,
  body: versionBody,
  responses: {
    200: { description: 'The claim.', schema: claimDetailSchema },
    404: { description: 'No such claim.' },
    409: { description: 'Not waiting, not one’s own, or changed elsewhere.' },
  },
  handler: async ({ params, body }, context) => {
    const { principal } = context;
    const detail = await withTenant(principal.tenantId, async (tx) => {
      const claim = await readableClaim(tx, principal, params.claimId, true);
      if (!own(principal, claim)) {
        throw conflict('not_own_claim', 'Only the person who claimed withdraws a claim.');
      }
      if (claim.status !== 'submitted') {
        throw conflict('not_waiting', 'Only a claim waiting for a decision is withdrawn.');
      }
      await refuseClosedMonth(tx, claim.spentOn);
      const moved = await tx.hrExpenses.withdraw(claim.id, body.expectedVersion);
      if (moved === undefined) {
        throw versionConflict();
      }
      await auditClaim(tx, context, 'expense.withdrawn', moved);
      return claimDetail(tx, principal, moved);
    });
    return { status: 200, body: detail };
  },
});

export const reviseExpenseClaimRoute = defineRoute({
  method: 'post',
  path: '/v1/expenses/:claimId/revise',
  operationId: 'reviseExpenseClaim',
  summary: 'Change one’s own claim while it waits',
  description:
    'Withdraws the claim and makes a new one with these values that names it (`replacesClaimId`); both are kept, so the change can be followed. A line of the daily expense form stays that line of its submission. Receipts are carried over unless `keepReceipts` is false; add more with `POST /v1/attachments`. Refused for somebody else’s claim (409 `not_own_claim`), once decided (409 `not_waiting`), and when the old or the new day is in a closed month (409 `expense_month_closed`). Honours `Idempotency-Key`; `clientActionId` makes a phone’s resent change land once.',
  tags: TAGS,
  security: 'authenticated',
  permission: 'expense.submit',
  feature: HR,
  idempotent: true,
  params: claimParams,
  query: noSchema,
  body: submitClaimBody.extend({
    expectedVersion: z.number().int().min(1),
    keepReceipts: z.boolean().default(true),
  }),
  responses: {
    201: { description: 'The new claim.', schema: claimDetailSchema },
    404: { description: 'No such claim.' },
    409: { description: 'Not one’s own, not waiting, changed elsewhere, or in a closed month.' },
    422: { description: 'A category not in use, a date ahead, or a job or customer not found.' },
  },
  handler: async ({ params, body }, context) => {
    const { principal } = context;
    const detail = await withTenant(principal.tenantId, async (tx) => {
      const { expectedVersion, keepReceipts, ...values } = body;
      const resent =
        values.clientActionId === undefined
          ? undefined
          : await tx.hrExpenses.findByClientAction(values.clientActionId);
      if (resent?.replacesClaimId === params.claimId) {
        return claimDetail(tx, principal, resent);
      }
      const claim = await readableClaim(tx, principal, params.claimId, true);
      if (!own(principal, claim)) {
        throw conflict('not_own_claim', 'Only the person who claimed changes a claim.');
      }
      if (claim.status !== 'submitted') {
        throw conflict('not_waiting', 'Only a claim waiting for a decision is changed.');
      }
      await refuseClosedMonth(tx, claim.spentOn);
      const withdrawn = await tx.hrExpenses.withdraw(claim.id, expectedVersion);
      if (withdrawn === undefined) {
        throw versionConflict();
      }
      const { claim: replacement } = await submitClaim(tx, principal, values, {
        submissionId: claim.submissionId,
        formActionId: claim.formActionId,
        formEntryId: claim.formEntryId,
        replacesClaimId: claim.id,
      });
      if (keepReceipts) {
        for (const receipt of await tx.attachments.list({ expenseClaimId: claim.id })) {
          await tx.attachments.add(
            { expenseClaimId: replacement.id },
            { fileId: receipt.fileId, title: receipt.title, kind: receipt.kind },
            principal.userId,
          );
        }
      }
      await auditClaim(tx, context, 'expense.revised', replacement, {
        replacesClaimId: claim.id,
        replacesReference: formatExpenseReference(claim.reference),
        previousAmount: claim.amount,
      });
      return claimDetail(tx, principal, replacement);
    });
    return { status: 201, body: detail };
  },
});

/** The most claims one request approves or rejects. */
export const APPROVE_MANY_LIMIT = 200;

const manyClaimsSchema = z
  .array(z.object({ claimId: z.uuid(), expectedVersion: z.number().int().min(1) }))
  .min(1)
  .max(APPROVE_MANY_LIMIT);

export const approveExpenseClaimsRoute = defineRoute({
  method: 'post',
  path: '/v1/expenses/approve',
  operationId: 'approveExpenseClaims',
  summary: 'Approve several claims at once, all paid back the same way',
  description:
    'Up to 200 waiting claims, each at the amount claimed (correct an amount with the single approve). All or none: when any claim cannot be approved — one’s own, already decided, changed elsewhere (its `expectedVersion`), or not found — nothing is, and 409 `claims_not_approved` lists each in `details` by its id. `settleVia: payroll` needs the payroll module (422 `payroll_off`). Each posts to the ledger when it is set up.',
  tags: TAGS,
  security: 'authenticated',
  permission: 'expense.approve',
  feature: HR,
  params: noSchema,
  query: noSchema,
  body: z.object({
    claims: manyClaimsSchema,
    settleVia: expenseSettlementSchema.default('direct'),
  }),
  responses: {
    200: {
      description: 'The approved claims.',
      schema: z.object({ items: z.array(expenseClaimSchema) }),
    },
    409: { description: 'At least one claim could not be approved; none were.' },
    422: { description: 'Payroll is not switched on.' },
  },
  handler: async ({ body }, context) => {
    const { principal } = context;
    if (body.settleVia === 'payroll' && !(await isFeatureEnabled(principal.tenantId, 'payroll'))) {
      throw unprocessable('payroll_off', 'Payroll is not switched on; pay it back directly.');
    }
    const items = await withTenant(principal.tenantId, async (tx) => {
      const approved = await decideAll(tx, principal, body.claims, 'approved', (claim, version) =>
        tx.hrExpenses.approve(claim.id, version, principal.userId, body.settleVia),
      );
      for (const claim of approved) {
        await auditClaim(tx, context, 'expense.approved', claim, {
          settleVia: body.settleVia,
          together: approved.length,
        });
      }
      return claimBodies(tx, approved);
    });
    return { status: 200, body: { items } };
  },
});

export const rejectExpenseClaimsRoute = defineRoute({
  method: 'post',
  path: '/v1/expenses/reject',
  operationId: 'rejectExpenseClaims',
  summary: 'Reject several claims at once, for one reason',
  description:
    'Up to 200 waiting claims. All or none, as approving several: 409 `claims_not_approved` lists in `details` each claim that cannot be rejected (one’s own, already decided, changed elsewhere, or not found), and none is.',
  tags: TAGS,
  security: 'authenticated',
  permission: 'expense.approve',
  feature: HR,
  params: noSchema,
  query: noSchema,
  body: z.object({
    claims: manyClaimsSchema,
    reason: z.string().trim().min(1).max(1000),
  }),
  responses: {
    200: {
      description: 'The rejected claims.',
      schema: z.object({ items: z.array(expenseClaimSchema) }),
    },
    409: { description: 'At least one claim could not be rejected; none were.' },
  },
  handler: async ({ body }, context) => {
    const { principal } = context;
    const items = await withTenant(principal.tenantId, async (tx) => {
      const rejected = await decideAll(tx, principal, body.claims, 'rejected', (claim, version) =>
        tx.hrExpenses.reject(claim.id, version, principal.userId, body.reason),
      );
      for (const claim of rejected) {
        await auditClaim(tx, context, 'expense.rejected', claim, {
          reason: body.reason,
          together: rejected.length,
        });
      }
      return claimBodies(tx, rejected);
    });
    return { status: 200, body: { items } };
  },
});

/**
 * Decides every claim named, or none: the refusals are gathered so the
 * reviewer sees them all at once, then thrown inside the transaction so the
 * decisions made so far are undone.
 */
async function decideAll(
  tx: TenantTransaction,
  principal: Principal,
  claims: readonly { claimId: string; expectedVersion: number }[],
  outcome: 'approved' | 'rejected',
  decide: (claim: ExpenseClaim, expectedVersion: number) => Promise<ExpenseClaim | undefined>,
): Promise<ExpenseClaim[]> {
  const ids = claims.map((entry) => entry.claimId);
  if (new Set(ids).size !== ids.length) {
    throw unprocessable('duplicate_claims', 'Name each claim once.');
  }
  const refused: ErrorDetail[] = [];
  const decided: ExpenseClaim[] = [];
  for (const [index, entry] of claims.entries()) {
    try {
      const claim = await forDecision(tx, principal, entry.claimId);
      const moved = await decide(claim, entry.expectedVersion);
      if (moved === undefined) {
        throw versionConflict();
      }
      decided.push(moved);
    } catch (error) {
      if (!(error instanceof ApiError)) {
        throw error;
      }
      refused.push({
        field: `body.claims[${String(index)}]`,
        code: error.code,
        message: `${entry.claimId}: ${error.message}`,
      });
    }
  }
  if (refused.length > 0) {
    throw new ApiError(
      409,
      'claims_not_approved',
      `${String(refused.length)} of ${String(claims.length)} claims cannot be ${outcome}, so none were.`,
      refused,
    );
  }
  return decided;
}

/** The checks before deciding, said in words. */
async function forDecision(
  tx: TenantTransaction,
  principal: Principal,
  claimId: string,
): Promise<ExpenseClaim> {
  const claim = await readableClaim(tx, principal, claimId, true);
  if (own(principal, claim)) {
    throw conflict('self_approval', 'Somebody other than the claimant decides a claim.');
  }
  if (claim.status !== 'submitted') {
    throw conflict('not_waiting', 'This claim has already been decided or withdrawn.');
  }
  return claim;
}

/**
 * A different approved amount, or none when it is the amount claimed. A
 * correction always says why, so the claimant and the books can see it.
 */
export function approvedCorrection(
  claim: ExpenseClaim,
  approvedAmount: string | undefined,
  note: string | undefined,
): { amount: string; note: string } | null {
  if (approvedAmount === undefined || toUnits(approvedAmount) === toUnits(claim.amount)) {
    return null;
  }
  if (note === undefined) {
    throw unprocessable(
      'amount_note_required',
      'Say why the approved amount differs from the claim.',
      [{ field: 'body.amountNote', code: 'amount_note_required', message: 'Why it differs.' }],
    );
  }
  return { amount: approvedAmount, note };
}

export const approveExpenseClaimRoute = defineRoute({
  method: 'post',
  path: '/v1/expenses/:claimId/approve',
  operationId: 'approveExpenseClaim',
  summary: 'Approve a claim, to be paid back directly or through payroll',
  description:
    'By an approver who is not the claimant (409 `self_approval`). `settleVia: payroll` needs the payroll module (422 `payroll_off`). `approvedAmount` approves a different amount than was claimed, with `amountNote` saying why (422 `amount_note_required`); the claim itself is unchanged, and the approved amount is what is posted and paid back. Posts to the ledger when it is set up.',
  tags: TAGS,
  security: 'authenticated',
  permission: 'expense.approve',
  feature: HR,
  params: claimParams,
  query: noSchema,
  body: versionBody.extend({
    settleVia: expenseSettlementSchema.default('direct'),
    approvedAmount: ledgerAmountSchema.optional(),
    amountNote: z.string().trim().min(1).max(1000).optional(),
  }),
  responses: {
    200: { description: 'The claim.', schema: claimDetailSchema },
    404: { description: 'No such claim.' },
    409: { description: 'One’s own, already decided, or changed elsewhere.' },
    422: { description: 'Payroll is not switched on, or a different amount without a note.' },
  },
  handler: async ({ params, body }, context) => {
    const { principal } = context;
    if (body.settleVia === 'payroll' && !(await isFeatureEnabled(principal.tenantId, 'payroll'))) {
      throw unprocessable('payroll_off', 'Payroll is not switched on; pay it back directly.');
    }
    const detail = await withTenant(principal.tenantId, async (tx) => {
      const claim = await forDecision(tx, principal, params.claimId);
      const correction = approvedCorrection(claim, body.approvedAmount, body.amountNote);
      const moved = await tx.hrExpenses.approve(
        claim.id,
        body.expectedVersion,
        principal.userId,
        body.settleVia,
        correction,
      );
      if (moved === undefined) {
        throw versionConflict();
      }
      await auditClaim(tx, context, 'expense.approved', moved, { settleVia: body.settleVia });
      return claimDetail(tx, principal, moved);
    });
    return { status: 200, body: detail };
  },
});

export const rejectExpenseClaimRoute = defineRoute({
  method: 'post',
  path: '/v1/expenses/:claimId/reject',
  operationId: 'rejectExpenseClaim',
  summary: 'Reject a claim, saying why',
  tags: TAGS,
  security: 'authenticated',
  permission: 'expense.approve',
  feature: HR,
  params: claimParams,
  query: noSchema,
  body: versionBody.extend({ reason: z.string().trim().min(1).max(1000) }),
  responses: {
    200: { description: 'The claim.', schema: claimDetailSchema },
    404: { description: 'No such claim.' },
    409: { description: 'One’s own, already decided, or changed elsewhere.' },
  },
  handler: async ({ params, body }, context) => {
    const { principal } = context;
    const detail = await withTenant(principal.tenantId, async (tx) => {
      const claim = await forDecision(tx, principal, params.claimId);
      const moved = await tx.hrExpenses.reject(
        claim.id,
        body.expectedVersion,
        principal.userId,
        body.reason,
      );
      if (moved === undefined) {
        throw versionConflict();
      }
      await auditClaim(tx, context, 'expense.rejected', moved, { reason: body.reason });
      return claimDetail(tx, principal, moved);
    });
    return { status: 200, body: detail };
  },
});

export const payExpenseClaimRoute = defineRoute({
  method: 'post',
  path: '/v1/expenses/:claimId/pay',
  operationId: 'payExpenseClaim',
  summary: 'Record paying an approved claim back',
  description:
    'By cash or bank transfer, with an optional reference. A claim approved to go through payroll is paid by the pay run (409 `settles_through_payroll`). Posts to the ledger when it is set up.',
  tags: TAGS,
  security: 'authenticated',
  permission: 'expense.approve',
  feature: HR,
  params: claimParams,
  query: noSchema,
  body: versionBody.extend({
    via: expensePaidViaSchema.exclude(['payroll']),
    reference: z.string().trim().min(1).max(200).nullable().optional(),
  }),
  responses: {
    200: { description: 'The claim.', schema: claimDetailSchema },
    404: { description: 'No such claim.' },
    409: { description: 'Not approved, settled through payroll, or changed elsewhere.' },
  },
  handler: async ({ params, body }, context) => {
    const { principal } = context;
    const detail = await withTenant(principal.tenantId, async (tx) => {
      const claim = await readableClaim(tx, principal, params.claimId, true);
      if (claim.status !== 'approved') {
        throw conflict('not_approved', 'Only an approved claim is paid back.');
      }
      if (claim.settleVia === 'payroll') {
        throw conflict('settles_through_payroll', 'This claim is paid back by the next pay run.');
      }
      const moved = await tx.hrExpenses.pay(
        claim.id,
        body.expectedVersion,
        principal.userId,
        body.via,
        body.reference ?? null,
      );
      if (moved === undefined) {
        throw versionConflict();
      }
      await auditClaim(tx, context, 'expense.paid', moved, { via: body.via });
      return claimDetail(tx, principal, moved);
    });
    return { status: 200, body: detail };
  },
});

export const getExpenseClaimSubmissionRoute = defineRoute({
  method: 'get',
  path: '/v1/expenses/:claimId/submission',
  operationId: 'getExpenseClaimSubmission',
  summary: 'The submitted form a claim was made from, read-only',
  description:
    'For those who approve claims (P40): the one submission whose form action made this claim, even without access to other submissions, so the claim is decided beside the answers it came from. 404 when the claim was not made by a form.',
  tags: TAGS,
  security: 'authenticated',
  permission: 'expense.approve',
  feature: HR,
  params: claimParams,
  query: noSchema,
  body: noSchema,
  responses: {
    200: { description: 'The submission, as its page shows it.', schema: submissionDetailSchema },
    404: { description: 'No such claim, or it was not made by a form.' },
  },
  handler: async ({ params }, context) => {
    const { principal } = context;
    const body = await withTenant(principal.tenantId, async (tx) => {
      const claim = await readableClaim(tx, principal, params.claimId);
      const submission =
        claim.submissionId === null ? undefined : await tx.submissions.findById(claim.submissionId);
      if (submission === undefined) {
        throw notFound('This claim was not made by a form.');
      }
      const detail = await detailBody(tx, principal, submission);
      // Read-only here, whatever else this person may do with submissions.
      return { ...detail, can: { edit: false, submit: false, reopen: false } };
    });
    return { status: 200, body };
  },
});

export const expenseRoutes = [
  listExpenseCategoriesRoute,
  createExpenseCategoryRoute,
  updateExpenseCategoryRoute,
  listExpenseClaimsRoute,
  submitExpenseClaimRoute,
  getExpenseClaimRoute,
  getExpenseClaimSubmissionRoute,
  withdrawExpenseClaimRoute,
  reviseExpenseClaimRoute,
  approveExpenseClaimsRoute,
  rejectExpenseClaimsRoute,
  approveExpenseClaimRoute,
  rejectExpenseClaimRoute,
  payExpenseClaimRoute,
];
