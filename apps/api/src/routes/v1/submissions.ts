import {
  formatAssetReference,
  formatExpenseReference,
  formatWorkOrderReference,
  holds,
  type Principal,
} from '@integr8/core';
import {
  type CarriedOver,
  type ExpenseClaim,
  type Form,
  type FormVersion,
  type ReportableValueType,
  type Submission,
  type SubmissionQuery,
  type SubmissionStatus,
  type TenantTransaction,
  type ValueFilter,
  type ValueOperator,
  withTenant,
} from '@integr8/db';
import {
  compileDefinition,
  type CompiledForm,
  type FieldError,
  type FormDefinition,
  isQuestion,
  type SubmissionIssue,
  validateSubmission,
} from '@integr8/form-engine';
import { hasCarryOver, prefillAnswers } from '@integr8/form-input';
import { z } from 'zod';
import {
  conflict,
  type ErrorDetail,
  forbidden,
  internal,
  notFound,
  unprocessable,
} from '../../http/errors.js';
import { assertSubmissionAllowed, startOfMonth } from '../../billing/entitlements.js';
import { assertFeatureEnabled } from '../../http/features.js';
import { planFor } from '../../http/suspension.js';
import { defineRoute, noSchema, type RequestContext } from '../../http/routes.js';
import { actionsOf, openNextForms, runFormActions, type NextForm } from '../../forms/actions.js';
import { companyValuesOf } from '../../forms/company-values.js';
import { answerPath, mediaProblems } from '../../forms/media-check.js';
import { currentPeriod, sheetFor } from '../../forms/sheets.js';
import { readableAsset } from './assets.js';
import { readableWorkOrder, requireWork } from './operations.js';
import { iso, isoOrNull } from './schemas.js';

/**
 * Filling, submitting, finding and correcting submissions.
 *
 * The rule that shapes every handler: **the client validates for speed, the
 * server validates for truth.** A submit is revalidated here against the version
 * the submission is bound to, with the same engine the client ran — and anything
 * the client got wrong or made up is refused: an answer to a hidden question, a
 * value for a calculated one, a question the form does not have, a photo that
 * was never uploaded.
 *
 * Who may see what:
 *
 * - A draft is its author's alone. Nobody else lists or opens it.
 * - A submitted or reopened submission is visible to its author, and to anyone
 *   holding `submission.read_all`.
 * - Filling needs `submission.fill` *and* a role the form's own fill roles include.
 * - Reopening needs `submission.amend`. A reopened submission is corrected by
 *   its author or by someone who may amend, and resubmitted with a reason.
 *
 * Anything a caller may not see answers 404, not 403, so ids cannot be probed.
 */

const TAGS = ['submissions'];
const EXPORT_ROW_LIMIT = 50_000;
const BYTE_ORDER_MARK = String.fromCharCode(0xfeff);

// ---------------------------------------------------------------------------
// Contract shapes
// ---------------------------------------------------------------------------

const statusSchema = z.enum(['draft', 'submitted', 'reopened']);
export const answersSchema = z.record(z.string(), z.unknown());

const personSchema = z.object({ id: z.uuid(), name: z.string() });

/** Decimal text for a coordinate within `limit` degrees either side of zero. */
const coordinateSchema = (limit: number) =>
  z
    .string()
    .regex(/^-?d{1,3}(.d{1,9})?$/u, 'Decimal text, like 53.800712')
    .refine((value) => Math.abs(Number(value)) <= limit, `Within ${String(limit)} degrees`);

/**
 * Where the phone was when a form was submitted, or why it does not know: the
 * person refused location access, or no fix came in time.
 */
export const submitLocationSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('captured'),
    latitude: coordinateSchema(90),
    longitude: coordinateSchema(180),
    accuracyMeters: z
      .string()
      .regex(/^d{1,7}(.d{1,3})?$/u, 'Decimal text, like 7.3')
      .optional(),
    /** When the fix was taken, by the phone's clock. Stored on the server's. */
    capturedAt: z.iso.datetime({ offset: true }),
  }),
  z.strictObject({ status: z.enum(['denied', 'unavailable']) }),
]);

const submissionSummarySchema = z.object({
  id: z.uuid(),
  /** The job this form was filled for, if any. */
  workOrder: z
    .object({ id: z.uuid(), reference: z.number().int(), referenceLabel: z.string() })
    .nullable(),
  formId: z.uuid(),
  formTitle: z.string(),
  /** The name given at the submit step (0076). Null: show `formTitle`. */
  title: z.string().nullable(),
  formVersionId: z.uuid(),
  versionNumber: z.number().int().nullable(),
  status: statusSchema,
  revision: z.number().int(),
  submittedBy: personSchema,
  submittedAt: z.string().nullable(),
  amendedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /**
   * A monthly form's sheet (P49): the first day of the month it is for,
   * `YYYY-MM-DD`. It stays a draft while the month runs. Null for any other.
   */
  periodStart: z.string().nullable(),
  /** How many answers were missing when the month's end closed the sheet (D3); null otherwise. */
  missingAtClose: z.number().int().nullable(),
});

const submissionSchema = submissionSummarySchema.extend({
  answers: answersSchema,
  /** Where the device was when this was last submitted; null when it recorded nothing (web, desktop). */
  submitLocation: submitLocationSchema.nullable(),
});

const eventSchema = z.object({
  sequence: z.number().int(),
  kind: z.enum(['submitted', 'reopened', 'amended']),
  answers: answersSchema.nullable(),
  actor: personSchema,
  reason: z.string().nullable(),
  /** For a submit or an amendment made on a phone: where it was. */
  location: submitLocationSchema.nullable(),
  occurredAt: z.string(),
});

export const detailSchema = z.object({
  submission: submissionSchema,
  version: z.object({
    id: z.uuid(),
    versionNumber: z.number().int().nullable(),
    definition: z.record(z.string(), z.unknown()),
  }),
  /** Every submit, reopening and amendment, oldest first. Empty for a draft. */
  events: z.array(eventSchema),
  /** What this caller may do next. A convenience for the screen; every action is checked again. */
  can: z.object({ edit: z.boolean(), submit: z.boolean(), reopen: z.boolean() }),
  /** The asset it was filled for (CRM/ERP plan, phase E3), if any. */
  asset: z.object({ id: z.uuid(), reference: z.string(), name: z.string() }).nullable(),
  /**
   * The questions whose answers were carried over from that asset's last
   * submission of this form when it was started, in reading order.
   */
  carriedOver: z.object({ fromSubmissionId: z.uuid(), fields: z.array(z.string()) }).nullable(),
  /**
   * What the form's actions did on submit (P40): each action's outcome, the
   * claim or follow-up it made, and the submission that opened this one.
   * Claims are shown to their claimant and to those who approve claims.
   */
  formActions: z.object({
    results: z.array(
      z.object({
        actionId: z.string(),
        kind: z.enum(['expense_claim', 'open_form', 'expense_lines']),
        outcome: z.enum(['made', 'skipped', 'failed']),
        reasonCode: z.string().nullable(),
        reason: z.string().nullable(),
        claim: z
          .object({
            id: z.uuid(),
            reference: z.string(),
            status: z.string(),
            amount: z.string(),
            payableAmount: z.string(),
            currency: z.string(),
          })
          .nullable(),
        /**
         * An `expense_lines` action's claims, one per line: each line's
         * current claim (a changed line shows its newest). Empty for other
         * kinds, and for those who may not see the claims.
         */
        lines: z.array(
          z.object({
            entryId: z.string(),
            claimId: z.uuid(),
            reference: z.string(),
            status: z.string(),
            spentOn: z.string(),
            amount: z.string(),
            payableAmount: z.string(),
            currency: z.string(),
          }),
        ),
        followUp: z
          .object({
            submissionId: z.uuid(),
            formId: z.uuid(),
            formTitle: z.string(),
            status: statusSchema,
            required: z.boolean(),
          })
          .nullable(),
      }),
    ),
    openedFrom: z.object({ submissionId: z.uuid(), formTitle: z.string() }).nullable(),
    /** Whether this caller may run the failed actions again ("Make it now"). */
    canRetry: z.boolean(),
  }),
  /** Follow-up forms waiting for this caller to fill, to open next (P40). */
  nextForms: z.array(
    z.object({
      submissionId: z.uuid(),
      formId: z.uuid(),
      formTitle: z.string(),
      required: z.boolean(),
    }),
  ),
});

const submissionParams = z.object({ submissionId: z.uuid() });

export const dateSchema = z.iso.date();

/** A submission's own name (0076): what the list shows instead of the form's title. */
export const submissionTitleSchema = z.string().trim().min(1).max(200);

const listQuery = z.object({
  formId: z.uuid().optional(),
  status: statusSchema.optional(),
  /** Only the caller's own. Always true for a caller without `submission.read_all`. */
  mine: z.enum(['true', 'false']).optional(),
  submittedBy: z.uuid().optional(),
  /** First submitted on or after this day (UTC). */
  from: dateSchema.optional(),
  /** First submitted on or before this day (UTC). */
  to: dateSchema.optional(),
  /** Words anywhere in the written answers. */
  q: z.string().trim().max(200).optional(),
  /** Filled for this job. */
  workOrderId: z.uuid().optional(),
  /**
   * `true`: monthly sheets still open (P49), the caller's own, or everyone's for
   * a caller with `submission.read_all` (D1). Ignores `status`.
   */
  openMonths: z.enum(['true', 'false']).optional(),
  /** Filled for a job at this site. */
  siteId: z.uuid().optional(),
  /** Filled for a job for this customer. */
  customerId: z.uuid().optional(),
  /**
   * `field:operator:value`, repeatable, all must match. Needs `formId`.
   * Operators: eq, ne, lt, lte, gt, gte, contains (text only).
   */
  filter: z.union([z.string().max(300), z.array(z.string().max(300)).max(10)]).optional(),
  cursor: z.string().max(300).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

// ---------------------------------------------------------------------------
// Access
// ---------------------------------------------------------------------------

export function mayRead(principal: Principal, submission: Submission): boolean {
  if (submission.submittedBy === principal.userId) {
    return true;
  }
  // A monthly sheet is read by the office while its month runs (P49 D1), read
  // only: `mayEdit` still lets only its person change it.
  return (
    (submission.status !== 'draft' || submission.periodStart !== null) &&
    holds(principal, 'submission.read_all')
  );
}

export function mayFill(principal: Principal, form: Form): boolean {
  return holds(principal, 'submission.fill') && form.fillRoles.includes(principal.role);
}

/** Whether this caller may change the answers now: their own draft, or a reopened submission they may correct. */
export function mayEdit(
  principal: Principal,
  submission: Submission,
  form: Form | undefined,
): boolean {
  if (submission.status === 'draft') {
    return (
      submission.submittedBy === principal.userId && form !== undefined && mayFill(principal, form)
    );
  }
  if (submission.status === 'reopened') {
    return submission.submittedBy === principal.userId || holds(principal, 'submission.amend');
  }
  return false;
}

export async function readable(
  tx: TenantTransaction,
  principal: Principal,
  submissionId: string,
): Promise<Submission> {
  const submission = await tx.submissions.findById(submissionId);
  if (submission === undefined || !mayRead(principal, submission)) {
    throw notFound('This submission does not exist.');
  }
  return submission;
}

// ---------------------------------------------------------------------------
// Mapping
// ---------------------------------------------------------------------------

interface Lookups {
  people: Map<string, string>;
  workOrders: Map<string, number>;
  forms: Map<string, string>;
  versions: Map<string, number | null>;
}

async function lookups(
  tx: TenantTransaction,
  submissions: readonly Submission[] = [],
): Promise<Lookups> {
  const [members, forms, versions, jobs] = await Promise.all([
    tx.tenantUsers.list({ includeDeleted: true }),
    tx.forms.listForms(),
    tx.forms.listVersionSummaries(),
    tx.workOrders.findMany(
      submissions.flatMap((submission) =>
        submission.workOrderId === null ? [] : [submission.workOrderId],
      ),
    ),
  ]);
  return {
    people: new Map(members.map((member) => [member.userId, member.displayName])),
    workOrders: new Map(jobs.map((job) => [job.id, job.reference])),
    forms: new Map(forms.map((form) => [form.id, form.title])),
    versions: new Map(versions.map((version) => [version.id, version.versionNumber])),
  };
}

const person = (id: string, known: Lookups) => ({ id, name: known.people.get(id) ?? '' });

function summaryBody(submission: Submission, known: Lookups) {
  const reference =
    submission.workOrderId === null ? undefined : known.workOrders.get(submission.workOrderId);
  return {
    id: submission.id,
    workOrder:
      submission.workOrderId === null || reference === undefined
        ? null
        : {
            id: submission.workOrderId,
            reference,
            referenceLabel: formatWorkOrderReference(reference),
          },
    formId: submission.formId,
    formTitle: known.forms.get(submission.formId) ?? '',
    title: submission.title,
    formVersionId: submission.formVersionId,
    versionNumber: known.versions.get(submission.formVersionId) ?? null,
    status: submission.status,
    revision: submission.revision,
    submittedBy: person(submission.submittedBy, known),
    submittedAt: isoOrNull(submission.submittedAt),
    amendedAt: isoOrNull(submission.amendedAt),
    createdAt: iso(submission.createdAt),
    updatedAt: iso(submission.updatedAt),
    periodStart: submission.periodStart,
    missingAtClose: submission.missingAtClose,
  };
}

export async function detailBody(
  tx: TenantTransaction,
  principal: Principal,
  submission: Submission,
) {
  const [known, version, form, events, asset] = await Promise.all([
    lookups(tx, [submission]),
    tx.forms.findVersion(submission.formVersionId),
    tx.forms.findForm(submission.formId),
    tx.submissions.listEvents(submission.id),
    submission.assetId === null ? undefined : tx.assets.find(submission.assetId),
  ]);
  if (version === undefined) {
    throw internal();
  }
  const editable = mayEdit(principal, submission, form);
  return {
    submission: {
      ...summaryBody(submission, known),
      answers: submission.answers,
      submitLocation: submission.submitLocation,
    },
    version: {
      id: version.id,
      versionNumber: version.versionNumber,
      definition: version.definition,
    },
    events: events.map((event) => ({
      sequence: event.sequence,
      kind: event.kind,
      answers: event.answers,
      actor: person(event.actorId, known),
      reason: event.reason,
      location: event.location,
      occurredAt: iso(event.occurredAt),
    })),
    can: {
      edit: editable,
      submit: editable,
      reopen: submission.status === 'submitted' && holds(principal, 'submission.amend'),
    },
    asset:
      asset === undefined
        ? null
        : { id: asset.id, reference: formatAssetReference(asset.reference), name: asset.name },
    carriedOver: submission.carriedOver,
    formActions: await formActionsBody(tx, principal, submission, known, actionsOf(version)),
    nextForms:
      submission.submittedBy === principal.userId && submission.status !== 'draft'
        ? await openNextForms(tx, submission)
        : ([] as NextForm[]),
  };
}

/** Who may run a submission's failed actions again: those who correct or decide. */
export function mayRetryActions(principal: Principal): boolean {
  return holds(principal, 'submission.amend') || holds(principal, 'expense.approve');
}

async function formActionsBody(
  tx: TenantTransaction,
  principal: Principal,
  submission: Submission,
  known: Lookups,
  actions: readonly { id: string }[],
): Promise<z.infer<typeof detailSchema>['formActions']> {
  // In the form's own order: one submit records them all at the same moment.
  const position = new Map(actions.map((action, index) => [action.id, index]));
  const [results, links, claims, company] = await Promise.all([
    tx.formActions
      .results(submission.id)
      .then((found) =>
        found.sort(
          (a, b) =>
            (position.get(a.formActionId) ?? Number.MAX_SAFE_INTEGER) -
            (position.get(b.formActionId) ?? Number.MAX_SAFE_INTEGER),
        ),
      ),
    tx.formActions.linksOf(submission.id),
    tx.hrExpenses.forSubmission(submission.id),
    tx.settings.get(),
  ]);
  const seesClaims =
    submission.submittedBy === principal.userId || holds(principal, 'expense.approve');
  const claimById = new Map(claims.map((claim) => [claim.id, claim]));
  const linkById = new Map(links.to.map((link) => [link.id, link]));
  const followUps = new Map(
    (
      await Promise.all(links.to.map((link) => tx.submissions.findById(link.toSubmissionId)))
    ).flatMap((found) => (found === undefined ? [] : [[found.id, found] as const])),
  );
  const openedFrom =
    links.from === null ? undefined : await tx.submissions.findById(links.from.fromSubmissionId);
  return {
    results: results.map((result) => {
      const claim = result.claimId === null ? undefined : claimById.get(result.claimId);
      const link = result.linkId === null ? undefined : linkById.get(result.linkId);
      const followUp = link === undefined ? undefined : followUps.get(link.toSubmissionId);
      return {
        actionId: result.formActionId,
        kind: result.kind,
        outcome: result.outcome,
        reasonCode: result.reasonCode,
        reason: result.reason,
        claim:
          claim === undefined || !seesClaims
            ? null
            : {
                id: claim.id,
                reference: formatExpenseReference(claim.reference),
                status: claim.status,
                amount: claim.amount,
                payableAmount: claim.payableAmount,
                currency: claim.currency ?? company.currency,
              },
        lines:
          result.kind !== 'expense_lines' || !seesClaims
            ? []
            : currentLines(claims, result.formActionId).map((line) => ({
                entryId: line.formEntryId ?? '',
                claimId: line.id,
                reference: formatExpenseReference(line.reference),
                status: line.status,
                spentOn: line.spentOn,
                amount: line.amount,
                payableAmount: line.payableAmount,
                currency: line.currency,
              })),
        followUp:
          link === undefined || followUp === undefined
            ? null
            : {
                submissionId: followUp.id,
                formId: followUp.formId,
                formTitle: known.forms.get(followUp.formId) ?? '',
                status: followUp.status,
                required: link.required,
              },
      };
    }),
    openedFrom:
      openedFrom === undefined
        ? null
        : {
            submissionId: openedFrom.id,
            formTitle: openedFrom.title ?? known.forms.get(openedFrom.formId) ?? '',
          },
    canRetry: mayRetryActions(principal) && results.some((result) => result.outcome === 'failed'),
  };
}

/**
 * An action's claims, one per line: the newest of each line's versions (a
 * claim no other claim replaces), in the order the lines were first made.
 */
export function currentLines(
  claims: readonly ExpenseClaim[],
  formActionId: string,
): ExpenseClaim[] {
  const mine = claims.filter(
    (claim) => claim.formActionId === formActionId && claim.formEntryId !== null,
  );
  const replaced = new Set(
    mine.flatMap((claim) => (claim.replacesClaimId === null ? [] : [claim.replacesClaimId])),
  );
  const firstMade = new Map<string, number>();
  mine.forEach((claim, index) => {
    if (claim.replacesClaimId === null && claim.formEntryId !== null) {
      firstMade.set(claim.formEntryId, index);
    }
  });
  return mine
    .filter((claim) => !replaced.has(claim.id))
    .sort(
      (a, b) =>
        (firstMade.get(a.formEntryId ?? '') ?? 0) - (firstMade.get(b.formEntryId ?? '') ?? 0),
    );
}

// ---------------------------------------------------------------------------
// Validation for truth
// ---------------------------------------------------------------------------

/**
 * The date the rules are evaluated on.
 *
 * The client's, because "before today" means the engineer's today, not the
 * server's — but only within a day of the server's, so a client cannot move
 * "today" to make an expired certificate pass.
 */
/**
 * The day the form was filled. Within a day of `reference`: now, or for a form
 * filled offline and synced later (P12), when the phone recorded it — measured
 * on the server's clock, not the phone's.
 */
export function resolveToday(claimed: string | undefined, reference: Date = new Date()): string {
  const serverDay = reference.toISOString().slice(0, 10);
  if (claimed === undefined) {
    return serverDay;
  }
  const difference = Math.abs(
    Date.parse(`${claimed}T12:00:00Z`) - Date.parse(`${serverDay}T12:00:00Z`),
  );
  if (difference > 24 * 60 * 60 * 1000) {
    throw unprocessable('today_out_of_range', 'The date the form was filled is not today.', [
      { field: 'body.today', code: 'today_out_of_range', message: `Server date is ${serverDay}.` },
    ]);
  }
  return claimed;
}

function issueDetail(issue: SubmissionIssue): ErrorDetail {
  const at =
    issue.entry !== undefined && issue.section !== undefined
      ? { section: issue.section, id: issue.entry }
      : undefined;
  const field = issue.field === undefined ? 'body.answers' : answerPath(issue.field, at);
  const messages: Record<SubmissionIssue['code'], string> = {
    not_an_object: 'The answers must be an object keyed by question.',
    unknown_field:
      at === undefined
        ? `This form has no question "${issue.field ?? ''}".`
        : `The entries of "${at.section}" have no question "${issue.field ?? ''}".`,
    answer_to_hidden_field: `"${issue.field ?? ''}" is hidden by the form's rules and cannot be answered.`,
    answer_to_calculated_field: `"${issue.field ?? ''}" is worked out by the form and cannot be answered.`,
    duplicate_entry: `Two entries of "${issue.field ?? ''}" have the id "${issue.entry ?? ''}".`,
  };
  return { field, code: issue.code, message: messages[issue.code] };
}

function errorDetail(compiled: CompiledForm, error: FieldError): ErrorDetail {
  const params = Object.entries(error.params)
    .map(([name, value]) => `${name} ${value}`)
    .join(', ');
  const section = compiled.elements.get(error.field)?.entries;
  return {
    field: answerPath(
      error.field,
      error.entry === undefined || section === undefined ? undefined : { section, id: error.entry },
    ),
    code: error.code,
    message: `"${error.field}" failed ${error.code}${params === '' ? '' : ` (${params})`}.`,
    params: { ...error.params },
  };
}

/**
 * An instant as the engine's `now` reads it (schema version 2): to the second,
 * in UTC. A difference between two instants does not depend on the offset, so
 * the server's clock and the phone's agree on it.
 */
export function engineNow(at: Date): string {
  return `${at.toISOString().slice(0, 19)}Z`;
}

/**
 * Everything the server checks before answers become a submission.
 * Returns the answers to store: the engine's, with calculated values its own.
 * A calculation that reads `now` (schema version 2) is worked out at `now`:
 * when the form was submitted, or when the phone recorded it. One that reads a
 * company value (the rate per kilometre) uses the company's value now, and the
 * stored answer keeps the amount, so a later rate never changes it.
 */
export async function revalidate(
  tx: TenantTransaction,
  compiled: CompiledForm,
  answers: Record<string, unknown>,
  today: string,
  now: Date = new Date(),
): Promise<Record<string, unknown>> {
  const check = validateSubmission(compiled, answers, {
    today,
    now: engineNow(now),
    companyValues: companyValuesOf(await tx.settings.get()),
  });
  const details = [
    ...check.issues.map(issueDetail),
    ...check.errors.map((error) => errorDetail(compiled, error)),
  ];

  if (details.length === 0) {
    details.push(...(await mediaProblems(tx, compiled, check.answers)));
  }

  if (details.length > 0) {
    throw unprocessable(
      'invalid_submission',
      `These answers cannot be accepted: ${String(details.length)} problem${details.length === 1 ? '' : 's'}.`,
      details,
    );
  }
  return { ...check.answers };
}

export function compiledVersion(version: FormVersion): CompiledForm {
  const compiled = compileDefinition(version.definition);
  // Every published version compiled when it was published.
  if (!compiled.ok) {
    throw internal();
  }
  return compiled.form;
}

/**
 * What a form started for an asset takes from that asset's last submission of
 * the same form (ADR-0008): only the questions this version marks to carry
 * over, moved across from the version it was filled on. Nothing when the form
 * marks none, the asset has no earlier submission, or none of them was answered.
 */
export async function carryOverFor(
  tx: TenantTransaction,
  assetId: string,
  version: FormVersion,
): Promise<{ answers: Record<string, unknown>; carriedOver: CarriedOver } | undefined> {
  const current = compiledVersion(version);
  if (!hasCarryOver(current)) {
    return undefined;
  }
  const last = await tx.assets.lastSubmissionOf(assetId, version.formId);
  const earlier =
    last === undefined
      ? undefined
      : last.formVersionId === version.id
        ? version
        : await tx.forms.findVersion(last.formVersionId);
  if (last === undefined || earlier === undefined) {
    return undefined;
  }
  const prefill = prefillAnswers(compiledVersion(earlier), current, last.answers, {
    only: 'marked',
  });
  return prefill.filled.length === 0
    ? undefined
    : {
        answers: prefill.answers,
        carriedOver: { fromSubmissionId: last.id, fields: prefill.filled },
      };
}

export function refusal(outcome: 'not_found' | 'conflict' | 'wrong_status'): never {
  switch (outcome) {
    case 'not_found':
      throw notFound('This submission does not exist.');
    case 'conflict':
      throw conflict(
        'submission_changed',
        'This submission was changed elsewhere since you loaded it. Reload it and try again.',
      );
    case 'wrong_status':
      throw conflict('submission_state', 'This submission cannot be changed in its current state.');
  }
}

// ---------------------------------------------------------------------------
// Querying
// ---------------------------------------------------------------------------

const OPERATORS: readonly ValueOperator[] = ['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'contains'];

async function buildQuery(
  tx: TenantTransaction,
  principal: Principal,
  query: z.infer<typeof listQuery>,
): Promise<SubmissionQuery> {
  const own = query.mine === 'true' || !holds(principal, 'submission.read_all');
  const openMonths = query.openMonths === 'true';
  const statuses: SubmissionStatus[] = openMonths
    ? ['draft']
    : query.status === undefined
      ? ['submitted', 'reopened']
      : [query.status];
  const drafts = statuses.includes('draft');

  let submittedBy = query.submittedBy;
  // Open sheets are read by the office while the month runs (D1); every other
  // draft stays private to its author.
  if (own || (drafts && !openMonths)) {
    // Drafts are private to their author, whoever asks.
    if (submittedBy !== undefined && submittedBy !== principal.userId) {
      return { formId: '00000000-0000-0000-0000-000000000000', statuses, limit: 1 };
    }
    submittedBy = principal.userId;
  }

  const filters = query.filter === undefined ? [] : [query.filter].flat();
  const values: ValueFilter[] = [];
  if (filters.length > 0) {
    if (query.formId === undefined) {
      throw unprocessable('filter_needs_form', 'Filtering by an answer needs a form.', [
        {
          field: 'query.formId',
          code: 'required',
          message: 'Choose a form to filter by its answers.',
        },
      ]);
    }
    const types = await reportableTypes(tx, query.formId);
    for (const [index, raw] of filters.entries()) {
      const [field = '', operator = '', ...rest] = raw.split(':');
      const type = types.get(field);
      const detail = (code: string, message: string): ErrorDetail => ({
        field: `query.filter.${String(index)}`,
        code,
        message,
      });
      if (type === undefined) {
        throw unprocessable(
          'invalid_filter',
          'A filter names an answer that cannot be filtered on.',
          [detail('unknown_field', `"${field}" is not a reportable question on this form.`)],
        );
      }
      if (
        !OPERATORS.includes(operator as ValueOperator) ||
        (operator === 'contains' && type !== 'text')
      ) {
        throw unprocessable('invalid_filter', 'A filter uses a comparison that does not apply.', [
          detail('invalid_operator', `"${operator}" does not apply to a ${type} answer.`),
        ]);
      }
      const value = rest.join(':');
      if (!valueFits(type, value)) {
        throw unprocessable('invalid_filter', 'A filter compares with a value of the wrong kind.', [
          detail('invalid_value', `"${value}" is not a ${type}.`),
        ]);
      }
      values.push({ field, type, operator: operator as ValueOperator, value });
    }
  }

  return {
    ...(query.formId === undefined ? {} : { formId: query.formId }),
    statuses,
    ...(submittedBy === undefined ? {} : { submittedBy }),
    ...(query.from === undefined ? {} : { submittedFrom: new Date(`${query.from}T00:00:00Z`) }),
    ...(query.to === undefined
      ? {}
      : { submittedBefore: new Date(Date.parse(`${query.to}T00:00:00Z`) + 24 * 60 * 60 * 1000) }),
    ...(query.q === undefined || query.q === '' ? {} : { text: query.q }),
    ...(query.workOrderId === undefined ? {} : { workOrderId: query.workOrderId }),
    ...(openMonths ? { openSheets: true } : {}),
    ...(query.siteId === undefined ? {} : { siteId: query.siteId }),
    ...(query.customerId === undefined ? {} : { customerId: query.customerId }),
    values,
    order: drafts ? 'updated' : 'submitted',
    ...(query.cursor === undefined ? {} : { after: decodeCursor(query.cursor) }),
    limit: query.limit,
  };
}

/** What each reportable question of a form is, across every published version; the newest wins. */
async function reportableTypes(
  tx: TenantTransaction,
  formId: string,
): Promise<Map<string, ReportableValueType>> {
  const versions = await tx.forms.listVersions(formId);
  const types = new Map<string, ReportableValueType>();
  for (const version of versions) {
    for (const spec of version.reportableFields ?? []) {
      if (!types.has(spec.field)) {
        types.set(spec.field, spec.type);
      }
    }
  }
  return types;
}

function valueFits(type: ReportableValueType, value: string): boolean {
  switch (type) {
    case 'text':
      return value.length > 0;
    case 'number':
      return /^-?\d+(\.\d+)?$/u.test(value);
    case 'date':
      return dateSchema.safeParse(value).success;
    case 'time':
      return /^([01]\d|2[0-3]):[0-5]\d$/u.test(value);
    case 'datetime':
      return z.iso.datetime({ offset: true }).safeParse(value).success;
    case 'boolean':
      return value === 'true' || value === 'false';
  }
}

function encodeCursor(next: { at: Date; id: string } | undefined): string | null {
  return next === undefined
    ? null
    : Buffer.from(JSON.stringify({ at: next.at.toISOString(), id: next.id })).toString('base64url');
}

function decodeCursor(cursor: string): { at: Date; id: string } {
  try {
    const parsed = z
      .object({ at: z.iso.datetime(), id: z.uuid() })
      .parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    return { at: new Date(parsed.at), id: parsed.id };
  } catch {
    throw unprocessable(
      'invalid_cursor',
      'This page link is not valid. Start from the first page.',
      [{ field: 'query.cursor', code: 'invalid_cursor', message: 'Not a cursor this API issued.' }],
    );
  }
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/** The asset a form is started for: one this person may record against, on the job if there is one. */
export async function assetToFillFor(
  tx: TenantTransaction,
  principal: Principal,
  assetId: string,
  workOrderId: string | undefined,
) {
  await assertFeatureEnabled(principal.tenantId, 'assets');
  if (!holds(principal, 'asset.record')) {
    throw forbidden('Your role may not record work against assets.');
  }
  const asset = await readableAsset(tx, principal, assetId);
  if (asset.status === 'retired') {
    throw conflict('asset_retired', 'This asset is retired; forms are no longer filled for it.');
  }
  if (
    workOrderId !== undefined &&
    !(await tx.assets.linksOfWorkOrders([workOrderId])).some((link) => link.assetId === asset.id)
  ) {
    throw conflict('asset_not_on_work_order', 'This asset is not one of the job’s assets.');
  }
  return asset;
}

export const startSubmissionRoute = defineRoute({
  method: 'post',
  path: '/v1/submissions',
  operationId: 'startSubmission',
  summary: 'Start filling a form',
  description:
    'Creates a draft against the form’s latest published version. The draft is saved on the server, so it can be finished on another device. For a monthly form (P49) it opens the caller’s sheet for this month instead: 200 with the sheet when it was already started, 201 when it is made now, 409 `monthly_sheet_sent` when this month’s sheet was sent; a monthly form is never filled for a job or an asset (422 `form_monthly`). Honours `Idempotency-Key`.',
  tags: TAGS,
  security: 'authenticated',
  permission: 'submission.fill',
  idempotent: true,
  params: noSchema,
  query: noSchema,
  body: z.object({
    formId: z.uuid(),
    /** Fill it for this job. The form must be one of the job's, and the job still open. */
    workOrderId: z.uuid().optional(),
    /**
     * Fill it for this asset (E3): one of the job's assets when `workOrderId` is
     * given. Questions the form marks to carry over start from the asset's last
     * submission of this form; `carriedOver` in the answer says which.
     */
    assetId: z.uuid().optional(),
  }),
  responses: {
    200: {
      description: 'A monthly form’s sheet for this month, already started (P49).',
      schema: detailSchema,
    },
    201: { description: 'The draft, with the version it is bound to.', schema: detailSchema },
    422: { description: 'A monthly form named with a job or an asset (`form_monthly`).' },
    409: {
      description:
        'This month’s sheet of a monthly form was already sent (`monthly_sheet_sent`), the job is closed (`work_order_closed`), the form is not one of its forms (`form_not_on_work_order`), the asset is not one of its assets (`asset_not_on_work_order`) or is retired (`asset_retired`), or the plan’s submissions for the month are used up (`submission_limit_reached`).',
    },
    403: { description: 'This person’s role may not fill this form.' },
    404: { description: 'No such form, or nothing published to fill.' },
  },
  handler: async ({ body }, context) => {
    const { principal } = context;

    const sheet = await openMonthlySheet(principal, body);
    if (sheet !== undefined) {
      return sheet;
    }

    // Checked before the form is opened rather than when it is submitted, so
    // nobody fills in twenty questions only to be told the month is spent. It
    // is checked again at submission, because that is the moment a submission
    // actually exists and a draft can sit unfinished across a month boundary.
    await assertSubmissionAllowed({
      tenantId: principal.tenantId,
      plan: await planFor(principal.tenantId),
    });

    const detail = await withTenant(principal.tenantId, async (tx) => {
      const form = await tx.forms.findForm(body.formId);
      const version = form === undefined ? undefined : await tx.forms.findLatestPublished(form.id);
      if (form === undefined || version === undefined) {
        throw notFound('This form does not exist, or has no published version to fill.');
      }
      if (!mayFill(principal, form)) {
        throw forbidden('Your role is not one this form may be filled by.');
      }
      if (body.workOrderId !== undefined) {
        const job = await readableWorkOrder(tx, principal, body.workOrderId);
        await requireWork(tx, principal, job);
        if (['complete', 'reviewed', 'cancelled'].includes(job.state)) {
          throw conflict(
            'work_order_closed',
            'This job is closed; reopen it to fill forms for it.',
          );
        }
        if (!(await tx.workOrders.listForms(job.id)).some((entry) => entry.formId === form.id)) {
          throw conflict('form_not_on_work_order', 'This form is not one of the job’s forms.');
        }
      }
      let carry: Awaited<ReturnType<typeof carryOverFor>>;
      if (body.assetId !== undefined) {
        const asset = await assetToFillFor(tx, principal, body.assetId, body.workOrderId);
        carry = await carryOverFor(tx, asset.id, version);
      }
      const draft = await tx.submissions.startDraft({
        formVersionId: version.id,
        submittedBy: principal.userId,
        ...(body.workOrderId === undefined ? {} : { workOrderId: body.workOrderId }),
        ...(body.assetId === undefined ? {} : { assetId: body.assetId }),
        ...(carry ?? {}),
      });
      return detailBody(tx, principal, draft);
    });
    return { status: 201, body: detail };
  },
});

/**
 * A monthly form opens the caller's sheet for this month (P49): the one already
 * started, wherever, or a new one. Undefined for a form filled each time.
 */
async function openMonthlySheet(
  principal: Principal,
  body: { formId: string; workOrderId?: string | undefined; assetId?: string | undefined },
): Promise<{ status: 200 | 201; body: z.infer<typeof detailSchema> } | undefined> {
  const found = await withTenant(principal.tenantId, async (tx) => {
    const form = await tx.forms.findForm(body.formId);
    if (form?.period !== 'month') {
      return undefined;
    }
    const version = await tx.forms.findLatestPublished(form.id);
    if (version === undefined) {
      throw notFound('This form does not exist, or has no published version to fill.');
    }
    if (!mayFill(principal, form)) {
      throw forbidden('Your role is not one this form may be filled by.');
    }
    if (body.workOrderId !== undefined || body.assetId !== undefined) {
      throw unprocessable('form_monthly', 'A monthly form is not filled for a job or an asset.', [
        {
          field: body.workOrderId === undefined ? 'body.assetId' : 'body.workOrderId',
          code: 'form_monthly',
          message: 'Open the form on its own: each person has one sheet a month.',
        },
      ]);
    }
    const existing = await tx.submissions.findSheet(
      form.id,
      principal.userId,
      await currentPeriod(tx),
    );
    if (existing === undefined) {
      return { kind: 'new' as const, form, version };
    }
    if (existing.status !== 'draft') {
      throw conflict(
        'monthly_sheet_sent',
        'This month’s sheet is sent. A new one starts next month.',
      );
    }
    return { kind: 'found' as const, body: await detailBody(tx, principal, existing) };
  });
  if (found === undefined) {
    return undefined;
  }
  if (found.kind === 'found') {
    return { status: 200, body: found.body };
  }
  // A new sheet counts like a new form: refused when the month's are used up.
  await assertSubmissionAllowed({
    tenantId: principal.tenantId,
    plan: await planFor(principal.tenantId),
  });
  const detail = await withTenant(principal.tenantId, async (tx) => {
    const { sheet } = await sheetFor(
      tx,
      principal.tenantId,
      found.form,
      found.version,
      principal.userId,
    );
    return detailBody(tx, principal, sheet);
  });
  return { status: 201, body: detail };
}

export const listSubmissionsRoute = defineRoute({
  method: 'get',
  path: '/v1/submissions',
  operationId: 'listSubmissions',
  summary: 'Find submissions',
  description:
    'Newest first, a page at a time. Without `status`, lists submitted and reopened submissions; `status=draft` lists the caller’s own drafts; `openMonths=true` lists monthly sheets still open (P49), everyone’s for people with `submission.read_all`. People without `submission.read_all` see only their own.',
  tags: TAGS,
  security: 'authenticated',
  permission: 'form.read',
  params: noSchema,
  query: listQuery,
  body: noSchema,
  responses: {
    200: {
      description: 'A page of submissions.',
      schema: z.object({
        items: z.array(submissionSummarySchema),
        nextCursor: z.string().nullable(),
      }),
    },
  },
  handler: async ({ query }, context) => {
    const { principal } = context;
    const body = await withTenant(principal.tenantId, async (tx) => {
      const built = await buildQuery(tx, principal, query);
      const page = await tx.submissions.list(built);
      const known = await lookups(tx, page.items);
      return {
        items: page.items.map((submission) => summaryBody(submission, known)),
        nextCursor: encodeCursor(page.next),
      };
    });
    return { status: 200, body };
  },
});

export const exportSubmissionsRoute = defineRoute({
  method: 'get',
  path: '/v1/submissions/export',
  operationId: 'exportSubmissions',
  summary: 'Export submissions of one form as CSV',
  description:
    "The same filters as the list, for one form. One row per submission, one column per question any published version asked, headed by its answer key. A repeatable section's questions get numbered columns, one set per entry up to the most entries any exported submission has: `appliances[1].make`, `appliances[2].make`. Up to 50,000 rows.",
  tags: TAGS,
  security: 'authenticated',
  permission: 'form.read',
  params: noSchema,
  query: listQuery.omit({ cursor: true, limit: true }).extend({ formId: z.uuid() }),
  body: noSchema,
  responses: {
    200: {
      description: 'UTF-8 CSV with a byte-order mark.',
      schema: z.string(),
      contentType: 'text/csv',
    },
    404: { description: 'No such form.' },
  },
  handler: async ({ query }, context) => {
    const { principal } = context;
    const { csv, title } = await withTenant(principal.tenantId, async (tx) => {
      const form = await tx.forms.findForm(query.formId);
      if (form === undefined) {
        throw notFound('This form does not exist.');
      }
      const built = await buildQuery(tx, principal, { ...query, limit: 200 });
      const [versions, known] = await Promise.all([tx.forms.listVersions(form.id), lookups(tx)]);

      const submissions: Submission[] = [];
      let after = built.after;
      while (submissions.length < EXPORT_ROW_LIMIT) {
        const page = await tx.submissions.list({
          ...built,
          limit: 500,
          ...(after === undefined ? {} : { after }),
        });
        submissions.push(...page.items);
        if (page.next === undefined) {
          break;
        }
        after = page.next;
      }
      const columns = exportColumns(versions, submissions);

      const rows: string[] = [
        [
          'submission_id',
          'status',
          'form_version',
          'submitted_by',
          'submitted_at',
          'amended_at',
          ...columns.map((column) => column.header),
        ]
          .map(csvCell)
          .join(','),
      ];
      for (const submission of submissions) {
        rows.push(
          [
            submission.id,
            submission.status,
            String(known.versions.get(submission.formVersionId) ?? ''),
            known.people.get(submission.submittedBy) ?? submission.submittedBy,
            isoOrNull(submission.submittedAt) ?? '',
            isoOrNull(submission.amendedAt) ?? '',
            ...columns.map((column) => exportValue(column.read(submission.answers))),
          ]
            .map(csvCell)
            .join(','),
        );
      }
      // A byte-order mark, so a spreadsheet opens Arabic answers as UTF-8.
      return { csv: `${BYTE_ORDER_MARK}${rows.join('\r\n')}\r\n`, title: form.title };
    });

    const filename = `${title.replace(/[^\w.-]+/gu, '-').slice(0, 60) || 'submissions'}.csv`;
    return {
      status: 200,
      body: csv,
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${filename}"`,
      },
    };
  },
});

interface ExportColumn {
  header: string;
  read: (answers: Record<string, unknown>) => unknown;
}

/**
 * Every question any published version asked, newest version's order first.
 *
 * A repeatable section's questions (P13b) are numbered, entry by entry, up to
 * the most entries any submission in the export has — so a submission with two
 * appliances fills `appliances[1].make` and `appliances[2].make`, and leaves the
 * third set empty. A question that was a plain question in one version and asked
 * per entry in another has columns of both kinds.
 */
function exportColumns(
  versions: readonly FormVersion[],
  submissions: readonly Submission[],
): ExportColumn[] {
  const plain: string[] = [];
  const sections = new Map<string, string[]>();
  const add = (list: string[], id: string) => {
    if (!list.includes(id)) {
      list.push(id);
    }
  };
  for (const version of versions.filter((candidate) => candidate.status === 'published')) {
    const definition = version.definition as unknown as FormDefinition;
    for (const page of definition.pages) {
      for (const section of page.sections) {
        // Questions only: an Information block (schema version 2) has no answer.
        const questions = section.fields.filter(isQuestion);
        if (section.repeat === undefined) {
          questions.forEach((field) => add(plain, field.id));
          continue;
        }
        const fields = sections.get(section.id) ?? [];
        questions.forEach((field) => add(fields, field.id));
        sections.set(section.id, fields);
        if (!plain.includes(section.id)) {
          plain.push(section.id);
        }
      }
    }
  }

  const columns: ExportColumn[] = [];
  for (const id of plain) {
    const fields = sections.get(id);
    if (fields === undefined) {
      columns.push({ header: id, read: (answers) => answers[id] });
      continue;
    }
    const most = Math.max(
      0,
      ...submissions.map((submission) => {
        const entries = submission.answers[id];
        return Array.isArray(entries) ? entries.length : 0;
      }),
    );
    for (let index = 0; index < most; index += 1) {
      for (const field of fields) {
        columns.push({
          header: `${id}[${String(index + 1)}].${field}`,
          read: (answers) => {
            const entries = answers[id];
            const entry: unknown = Array.isArray(entries) ? entries[index] : undefined;
            const values =
              typeof entry === 'object' && entry !== null
                ? (entry as { values?: unknown }).values
                : undefined;
            return typeof values === 'object' && values !== null
              ? (values as Record<string, unknown>)[field]
              : undefined;
          },
        });
      }
    }
  }
  return columns;
}

function exportValue(value: unknown): string | number | boolean {
  if (value === undefined || value === null) {
    return '';
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .map((item) =>
        typeof item === 'object' && item !== null && 'mediaId' in item
          ? String((item as { mediaId: unknown }).mediaId)
          : String(item),
      )
      .join('; ');
  }
  if (typeof value === 'object' && 'mediaId' in value) {
    return String(value.mediaId);
  }
  if (typeof value === 'object' && 'latitude' in value && 'longitude' in value) {
    const point = value;
    return `${String(point.latitude)} ${String(point.longitude)}`;
  }
  return JSON.stringify(value);
}

/**
 * One CSV cell.
 *
 * Quoted when it must be. And text that a spreadsheet would run as a formula —
 * starting `=`, `+`, `-`, `@` — is prefixed with an apostrophe, because an
 * engineer's free text is not ours to execute on an office manager's machine.
 * Plain numbers are left alone, including negative ones.
 */
export function csvCell(value: string | number | boolean): string {
  let text = String(value);
  if (typeof value === 'string' && /^[=+\-@\t\r]/u.test(text) && !/^-?\d+(\.\d+)?$/u.test(text)) {
    text = `'${text}`;
  }
  return /[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export const getSubmissionRoute = defineRoute({
  method: 'get',
  path: '/v1/submissions/:submissionId',
  operationId: 'getSubmission',
  summary: 'A submission, the version it answers, and its history',
  tags: TAGS,
  security: 'authenticated',
  permission: 'form.read',
  params: submissionParams,
  query: noSchema,
  body: noSchema,
  responses: {
    200: { description: 'The submission.', schema: detailSchema },
    404: { description: 'No such submission this person may see.' },
  },
  handler: async ({ params }, context) => {
    const { principal } = context;
    const body = await withTenant(principal.tenantId, async (tx) =>
      detailBody(tx, principal, await readable(tx, principal, params.submissionId)),
    );
    return { status: 200, body };
  },
});

export const saveAnswersRoute = defineRoute({
  method: 'put',
  path: '/v1/submissions/:submissionId/answers',
  operationId: 'saveSubmissionAnswers',
  summary: 'Autosave answers',
  description:
    'Stores the answers as they are, finished or not, on `expectedRevision`. Refused with 409 if the submission changed since, so two devices cannot overwrite each other.',
  tags: TAGS,
  security: 'authenticated',
  permission: 'form.read',
  params: submissionParams,
  query: noSchema,
  body: z.object({ answers: answersSchema, expectedRevision: z.number().int().min(1) }),
  responses: {
    200: { description: 'The saved revision.', schema: submissionSummarySchema },
    404: { description: 'No such submission this person may change.' },
    409: { description: 'Changed elsewhere, or no longer editable.' },
  },
  handler: async ({ params, body }, context) => {
    const { principal } = context;
    const saved = await withTenant(principal.tenantId, async (tx) => {
      const submission = await readable(tx, principal, params.submissionId);
      const form = await tx.forms.findForm(submission.formId);
      if (!mayEdit(principal, submission, form)) {
        throw submission.status === 'submitted'
          ? conflict(
              'submission_state',
              'A submitted form must be reopened before it can be changed.',
            )
          : forbidden('You may not change this submission.');
      }
      const result = await tx.submissions.saveAnswers(
        submission.id,
        body.answers,
        body.expectedRevision,
        principal.userId,
      );
      if (result.outcome !== 'written') {
        refusal(result.outcome);
      }
      return summaryBody(result.submission, await lookups(tx));
    });
    return { status: 200, body: saved };
  },
});

export const submitRoute = defineRoute({
  method: 'post',
  path: '/v1/submissions/:submissionId/submit',
  operationId: 'submitSubmission',
  summary: 'Submit, or submit a correction',
  description:
    'Revalidates the answers against the version the submission is bound to and stores the server’s result. Refused with 422 and field-level details when the answers break the form’s rules, answer a hidden or calculated question, or name a file that was not uploaded. A correction of a reopened submission needs `reason`.',
  tags: TAGS,
  security: 'authenticated',
  permission: 'form.read',
  params: submissionParams,
  query: noSchema,
  body: z.object({
    answers: answersSchema,
    expectedRevision: z.number().int().min(1),
    /** Required when correcting a reopened submission. */
    reason: z.string().trim().min(1).max(2000).optional(),
    /** The day the form was filled, `YYYY-MM-DD`, in the filler's calendar. Within a day of the server's. */
    today: dateSchema.optional(),
    /** The submission's own name, shown instead of the form's title (0076). Left out, its name stays. */
    title: submissionTitleSchema.optional(),
  }),
  responses: {
    200: { description: 'The submitted submission.', schema: detailSchema },
    404: { description: 'No such submission this person may change.' },
    409: {
      description:
        'Changed elsewhere, not in a state that can be submitted, a draft on a job that is completed, reviewed or cancelled (`submission_job_closed`), or the plan’s submissions for the month are used up (`submission_limit_reached`).',
    },
    422: { description: 'The answers were refused. Details name each question.' },
  },
  handler: async ({ params, body }, context) => {
    const { principal } = context;
    const detail = await withTenant(principal.tenantId, async (tx) => {
      const submission = await readable(tx, principal, params.submissionId);
      const form = await tx.forms.findForm(submission.formId);
      if (!mayEdit(principal, submission, form)) {
        throw submission.status === 'submitted'
          ? conflict('submission_state', 'This form is already submitted.')
          : forbidden('You may not submit this.');
      }
      if (submission.status === 'reopened' && body.reason === undefined) {
        throw unprocessable('reason_required', 'Say why this submission is being corrected.', [
          { field: 'body.reason', code: 'required', message: 'A correction needs a reason.' },
        ]);
      }
      // A screen is always online: a draft on a job that has since been completed,
      // reviewed or cancelled is refused, so a closed job does not quietly gain a
      // report. A phone that filled it on site before the job closed is told apart
      // in sync/push. Correcting a reopened submission is the office's own act on
      // work already submitted, and stays allowed.
      if (submission.status === 'draft' && submission.workOrderId !== null) {
        const job = await tx.workOrders.find(submission.workOrderId);
        if (job !== undefined && ['complete', 'reviewed', 'cancelled'].includes(job.state)) {
          throw conflict(
            'submission_job_closed',
            'This job is closed, so this form can no longer be submitted. Reopen the job first.',
          );
        }
      }

      const version = await tx.forms.findVersion(submission.formVersionId);
      if (version === undefined) {
        throw internal();
      }
      const answers = await revalidate(
        tx,
        compiledVersion(version),
        body.answers,
        resolveToday(body.today),
      );

      const amending = submission.status === 'reopened';

      // A correction is not a new submission. Counting one would charge a
      // company twice for the same piece of work, and refusing one would trap
      // a correction the company has already been asked to make — which is the
      // one thing a limit must never do.
      // A monthly sheet holds a month of work: sending it is never refused (P49).
      if (!amending && submission.periodStart === null) {
        await assertSubmissionAllowed({
          tenantId: principal.tenantId,
          plan: await planFor(principal.tenantId),
          submissionsUsed: await tx.submissions.countSince(startOfMonth()),
        });
      }

      const result = await tx.submissions.submit(
        submission.id,
        answers,
        body.expectedRevision,
        principal.userId,
        amending ? body.reason : undefined,
        null,
        body.title === undefined ? {} : { title: body.title },
      );
      if (result.outcome !== 'written') {
        refusal(result.outcome);
      }

      if (amending) {
        await audit(tx, context, 'submission.amended', submission.id, {
          reason: body.reason ?? '',
        });
      } else {
        // P40: claims and follow-up forms. A correction makes none: what the
        // first submit made stays, beside the corrected answers.
        await runFormActions(tx, result.submission, principal.userId, {
          today: resolveToday(body.today),
        });
      }
      return detailBody(tx, principal, result.submission);
    });
    return { status: 200, body: detail };
  },
});

export const reopenRoute = defineRoute({
  method: 'post',
  path: '/v1/submissions/:submissionId/reopen',
  operationId: 'reopenSubmission',
  summary: 'Reopen a submission to correct it',
  description:
    'Needs a reason, which is kept in the submission’s history with who reopened it and when. The answers as submitted are kept too; nothing about the original is lost.',
  tags: TAGS,
  security: 'authenticated',
  permission: 'submission.amend',
  params: submissionParams,
  query: noSchema,
  body: z.object({
    reason: z.string().trim().min(1).max(2000),
    expectedRevision: z.number().int().min(1),
  }),
  responses: {
    200: { description: 'The reopened submission.', schema: detailSchema },
    404: { description: 'No such submission.' },
    409: { description: 'Changed elsewhere, or not submitted.' },
  },
  handler: async ({ params, body }, context) => {
    const { principal } = context;
    const detail = await withTenant(principal.tenantId, async (tx) => {
      const submission = await readable(tx, principal, params.submissionId);
      const result = await tx.submissions.reopen(
        submission.id,
        body.expectedRevision,
        principal.userId,
        body.reason,
      );
      if (result.outcome !== 'written') {
        refusal(result.outcome);
      }
      await audit(tx, context, 'submission.reopened', submission.id, { reason: body.reason });
      return detailBody(tx, principal, result.submission);
    });
    return { status: 200, body: detail };
  },
});

export const retryFormActionsRoute = defineRoute({
  method: 'post',
  path: '/v1/submissions/:submissionId/actions/retry',
  operationId: 'retryFormActions',
  summary: 'Make it now: run a submission’s failed form actions again',
  description:
    'For those who correct submissions or approve claims (P40). Runs every action of the submitted form that failed, as the first submit would have, and makes each at most once; claims and follow-ups still belong to the person who submitted. Nothing to do is not an error.',
  tags: TAGS,
  security: 'authenticated',
  permission: 'form.read',
  idempotent: true,
  params: submissionParams,
  query: noSchema,
  body: noSchema,
  responses: {
    200: { description: 'The submission, with what its actions did.', schema: detailSchema },
    403: { description: 'This person neither corrects submissions nor approves claims.' },
    404: { description: 'No such submission this person may see.' },
    409: { description: 'The submission is a draft (`submission_state`).' },
  },
  handler: async ({ params }, context) => {
    const { principal } = context;
    if (!mayRetryActions(principal)) {
      throw forbidden('Only those who correct submissions or approve claims make them now.');
    }
    const detail = await withTenant(principal.tenantId, async (tx) => {
      const submission = await tx.submissions.findById(params.submissionId);
      if (
        submission === undefined ||
        !(mayRead(principal, submission) || holds(principal, 'expense.approve'))
      ) {
        throw notFound('This submission does not exist.');
      }
      if (submission.status === 'draft') {
        throw conflict('submission_state', 'A draft has not been submitted, so nothing ran.');
      }
      const before = (await tx.formActions.results(submission.id)).filter(
        (result) => result.outcome === 'failed',
      );
      const run = await runFormActions(tx, submission, principal.userId);
      await audit(tx, context, 'submission.actions_retried', submission.id, {
        failedBefore: before.map((result) => result.formActionId),
        failedAfter: run.results
          .filter((result) => result.outcome === 'failed')
          .map((result) => result.formActionId),
      });
      return detailBody(tx, principal, submission);
    });
    return { status: 200, body: detail };
  },
});

async function audit(
  tx: TenantTransaction,
  context: RequestContext,
  action: string,
  submissionId: string,
  metadata: Record<string, unknown>,
) {
  await tx.auditLog.append({
    actorKind: 'tenant_user',
    actorId: context.principal.userId,
    actorLabel: context.principal.userId,
    action,
    resourceType: 'submission',
    resourceId: submissionId,
    requestId: context.requestId,
    ipAddress: context.ipAddress,
    userAgent: context.userAgent,
    metadata,
  });
}

export const submissionRoutes = [
  startSubmissionRoute,
  listSubmissionsRoute,
  exportSubmissionsRoute,
  getSubmissionRoute,
  saveAnswersRoute,
  submitRoute,
  reopenRoute,
  retryFormActionsRoute,
];
