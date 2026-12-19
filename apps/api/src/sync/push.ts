import {
  assetConditionSchema,
  findTransition,
  formatAssetReference,
  holds,
  positiveQuantitySchema,
  type Principal,
  periodStartOf,
} from '@integr8/core';
import {
  type Form,
  type FormVersion,
  type Submission,
  type TenantTransaction,
  type WorkOrder,
  withTenant,
} from '@integr8/db';
import { z } from 'zod';
import { ApiError, type ErrorDetail } from '../http/errors.js';
import { isFeatureEnabled } from '../http/features.js';
import { fingerprintRequest, legacyFingerprint } from '../http/idempotency.js';
import { freshTagCode, readableAsset } from '../routes/v1/assets.js';
import { crmAudit as assetAudit } from '../routes/v1/crm-shared.js';
import { recordUse } from '../routes/v1/materials.js';
import { mayAttachReceipt, submitClaim, submitClaimBody } from '../routes/v1/expenses.js';
import {
  addPurchaseReceipt,
  purchaseInputSchema,
  recordPurchase,
} from '../routes/v1/work-order-purchases.js';
import { deliverOnCompletion } from '../routes/v1/sales-fulfilment.js';
import type { RequestContext } from '../http/routes.js';
import { assertMayChangeAccess, updateAccessNotes } from '../routes/v1/customers.js';
import {
  mayWork,
  peopleOf,
  personSchema,
  readableWorkOrder,
  requireWork,
  workOrderStateSchema,
} from '../routes/v1/operations.js';
import {
  answersSchema,
  assetToFillFor,
  compiledVersion,
  dateSchema,
  mayEdit,
  mayFill,
  resolveToday,
  revalidate,
  submissionTitleSchema,
  submitLocationSchema,
} from '../routes/v1/submissions.js';
import { audit as auditWorkOrder, completionBlockedMessage } from '../routes/v1/work-orders.js';
import { runFormActions } from '../forms/actions.js';
import { addLateEntries, lateForClosedSheet } from '../forms/monthly.js';
import { sheetIdOf } from '../forms/sheets.js';
import { mergeAnswers, sameValue } from './merge.js';

/**
 * Applying what a phone did offline (P12).
 *
 * Each change arrives with an id the phone chose (a UUIDv7) and is applied **at
 * most once, ever**: the id is claimed in the P04 idempotency table before
 * anything is written, and the outcome is stored in the same transaction as the
 * change. A resend — however long after, up to `SYNC_REPLAY_DAYS` — gets the
 * stored outcome back and changes nothing. A server that dies mid-change leaves a
 * claim that lapses within minutes, so the resend then applies it.
 *
 * Changes are applied in the order sent. When one does not apply, later changes
 * to the same record in the same batch wait (`retry`, `blocked`), so a job never
 * receives "completed" after its "arrived" was refused.
 *
 * The server is the authority. A change made against a version of the record the
 * server no longer holds is merged if it can be without losing anyone's work, and
 * otherwise returned as a **conflict**, with both versions, for the engineer to
 * decide. Nothing is overwritten because a phone's clock says it is later.
 */

const accessFieldSchema = z.enum(['gateCode', 'parking', 'askFor', 'hazards', 'notes']);
type AccessField = z.infer<typeof accessFieldSchema>;
const ACCESS_FIELDS = accessFieldSchema.options;

const accessValuesSchema = z.object({
  gateCode: z.string().trim().max(200).nullable().optional(),
  parking: z.string().trim().max(2000).nullable().optional(),
  askFor: z.string().trim().max(500).nullable().optional(),
  hazards: z.string().trim().max(4000).nullable().optional(),
  notes: z.string().trim().max(4000).nullable().optional(),
});

const common = {
  id: z.uuid(),
  entityId: z.uuid(),
  /** When the phone recorded the change, by the phone's clock. */
  recordedAt: z.iso.datetime({ offset: true }),
};

export const mutationSchema = z.discriminatedUnion('kind', [
  z.object({
    ...common,
    kind: z.literal('work_order.transition'),
    payload: z.object({ to: workOrderStateSchema, reason: z.string().trim().max(2000).optional() }),
    base: z.object({ state: workOrderStateSchema, revision: z.number().int().min(1) }),
  }),
  z.object({
    ...common,
    kind: z.literal('work_order.checklist'),
    payload: z.object({ itemId: z.uuid(), done: z.boolean() }),
  }),
  z.object({
    ...common,
    // A visit marked done on the phone (P25). The job itself moves on separately.
    kind: z.literal('work_order.visit_done'),
    payload: z.object({ visitId: z.uuid() }),
  }),
  z.object({
    ...common,
    kind: z.literal('work_order.comment'),
    payload: z.object({
      commentId: z.uuid(),
      body: z.string().trim().min(1).max(10_000),
      visibility: z.enum(['internal', 'customer']),
    }),
  }),
  z.object({
    ...common,
    kind: z.literal('site.access'),
    payload: z.object({ changes: accessValuesSchema }),
    base: z.object({ access: accessValuesSchema }),
  }),
  z.object({
    ...common,
    kind: z.literal('submission.start'),
    payload: z.object({
      formId: z.uuid(),
      formVersionId: z.uuid(),
      workOrderId: z.uuid().nullable(),
      /** Filled for one of the job's assets (E3). Older phones leave it out. */
      assetId: z.uuid().nullable().optional(),
      /** Which of the answers that follow the phone carried over from the asset's last visit. */
      carriedOver: z
        .object({
          fromSubmissionId: z.uuid(),
          fields: z.array(z.string().max(200)).max(1_000),
        })
        .nullable()
        .optional(),
      /**
       * A monthly form's sheet (P49): the first day of the month, in the
       * company's time zone. The entity id is then `monthlySheetId` of it.
       */
      periodStart: dateSchema.optional(),
    }),
  }),
  z.object({
    ...common,
    kind: z.literal('submission.answers'),
    payload: z.object({ answers: answersSchema }),
    base: z.object({ revision: z.number().int().min(1), answers: answersSchema }),
  }),
  z.object({
    ...common,
    kind: z.literal('submission.submit'),
    payload: z.object({
      answers: answersSchema,
      /** The day the form was filled, in the engineer's calendar. */
      filledOn: dateSchema,
      reason: z.string().trim().min(1).max(2000).optional(),
      /** Where the phone was when the engineer submitted (P13). */
      location: submitLocationSchema.optional(),
      /** The name the engineer gave it (0076). Older phones send none: the name stays. */
      title: submissionTitleSchema.optional(),
    }),
    base: z.object({ revision: z.number().int().min(1), answers: answersSchema }),
  }),
  z.object({
    ...common,
    kind: z.literal('work_order.photo'),
    payload: z.object({
      /** Chosen by the phone, so a resend finds it. */
      attachmentId: z.uuid(),
      mediaId: z.uuid(),
      stage: z.enum(['before', 'after']),
      title: z.string().trim().min(1).max(200),
    }),
  }),
  z.object({
    ...common,
    kind: z.literal('work_order.photo_remove'),
    payload: z.object({ attachmentId: z.uuid() }),
  }),
  z.object({
    ...common,
    kind: z.literal('work_order.signoff'),
    payload: z.union([
      z.object({
        mediaId: z.uuid(),
        name: z.string().trim().min(1).max(200),
        role: z.string().trim().max(100).nullable(),
        /** When the customer signed, by the phone's clock. */
        signedAt: z.iso.datetime({ offset: true }),
      }),
      z.object({
        unavailableReason: z.string().trim().min(1).max(2000),
        signedAt: z.iso.datetime({ offset: true }),
      }),
    ]),
  }),
  z.object({
    ...common,
    /** `entityId` is the shift's id, chosen by the phone. */
    kind: z.literal('shift.start'),
    payload: z.object({
      startedAt: z.iso.datetime({ offset: true }),
      location: submitLocationSchema.nullable(),
    }),
  }),
  z.object({
    ...common,
    kind: z.literal('shift.end'),
    payload: z.object({
      endedAt: z.iso.datetime({ offset: true }),
      location: submitLocationSchema.nullable(),
    }),
  }),
  z.object({
    ...common,
    /** A part used on the job, from the engineer's van (CRM/ERP plan, phase E2; ADR-0005). */
    kind: z.literal('work_order.material'),
    payload: z.object({
      /** The phone's id for this use; the server posts it once under this id. */
      materialId: z.uuid(),
      itemId: z.uuid(),
      quantity: positiveQuantitySchema,
      note: z.string().trim().max(1000).nullable().optional(),
      /**
       * Serial numbers or batches picked from the van's list offline (ADR-0013);
       * one the van no longer holds makes the use a conflict.
       */
      lots: z
        .array(z.object({ lotId: z.uuid(), quantity: positiveQuantitySchema.default('1') }))
        .max(500)
        .optional(),
      /** An expired batch confirmed on the phone; the note says why. */
      allowExpired: z.boolean().optional(),
    }),
  }),
  z.object({
    ...common,
    /**
     * An asset found on site, registered from the phone on a job the engineer
     * is working (CRM/ERP plan, phase E3; ADR-0008). `entityId` is the asset's
     * id, chosen by the phone so its later changes can name it.
     */
    kind: z.literal('asset.register'),
    payload: z.object({
      workOrderId: z.uuid(),
      name: z.string().trim().min(1).max(200),
      make: z.string().trim().max(200).nullable().optional(),
      model: z.string().trim().max(200).nullable().optional(),
      serialNumber: z.string().trim().max(200).nullable().optional(),
      locationNote: z.string().trim().max(500).nullable().optional(),
      condition: assetConditionSchema.optional(),
    }),
  }),
  z.object({
    ...common,
    /** A condition recorded for the asset `entityId`, on a job or not. */
    kind: z.literal('asset.condition'),
    payload: z.object({
      condition: assetConditionSchema,
      note: z.string().trim().max(1000).nullable().optional(),
      workOrderId: z.uuid().nullable().optional(),
    }),
  }),
  z.object({
    ...common,
    /** The job `entityId` is for this asset too. */
    kind: z.literal('asset.link'),
    payload: z.object({ assetId: z.uuid() }),
  }),
  z.object({
    ...common,
    /**
     * An expense claimed from the phone (ADR-0010). `entityId` is the phone's
     * id for the claim, so a resend lands once and its receipts can name it.
     */
    kind: z.literal('expense.submit'),
    payload: submitClaimBody.omit({ clientActionId: true }),
  }),
  z.object({
    ...common,
    /** A receipt photo for the claim the phone submitted as `entityId`. */
    kind: z.literal('expense.receipt'),
    payload: z.object({
      attachmentId: z.uuid(),
      mediaId: z.uuid(),
      title: z.string().trim().min(1).max(200),
    }),
  }),
  z.object({
    ...common,
    /**
     * A part bought from a merchant for the job `entityId` (ADR-0012), with
     * the price paid. `payload.id` is the phone's id for it, so a resend
     * lands once and its receipt can name it. Nothing enters stock.
     */
    kind: z.literal('work_order.purchase'),
    payload: purchaseInputSchema.omit({ occurredAt: true }),
  }),
  z.object({
    ...common,
    /** A receipt photo for the purchase the phone recorded as `entityId`. */
    kind: z.literal('work_order.purchase_receipt'),
    payload: z.object({
      attachmentId: z.uuid(),
      mediaId: z.uuid(),
      title: z.string().trim().min(1).max(200),
    }),
  }),
]);

export type Mutation = z.infer<typeof mutationSchema>;

export const conflictSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('state_changed'),
    current: z.object({
      state: workOrderStateSchema,
      revision: z.number().int(),
      changedAt: z.string(),
      changedBy: personSchema.nullable(),
      reason: z.string().nullable(),
    }),
    /** Whether the engineer may still make their change from the job's current state. */
    canReapply: z.boolean(),
  }),
  z.object({
    kind: z.literal('incomplete'),
    /** What is still needed before the job can be completed (P14). */
    missing: z.object({
      forms: z.array(z.object({ formId: z.uuid(), title: z.string() })),
      beforePhotos: z.number().int(),
      afterPhotos: z.number().int(),
      signoff: z.boolean(),
    }),
  }),
  z.object({
    kind: z.literal('access_changed'),
    fields: z.array(
      z.object({
        field: accessFieldSchema,
        base: z.string().nullable(),
        mine: z.string().nullable(),
        theirs: z.string().nullable(),
      }),
    ),
    current: accessValuesSchema.extend({
      updatedAt: z.string().nullable(),
      updatedBy: personSchema.nullable(),
    }),
  }),
  z.object({
    kind: z.literal('answers_changed'),
    questions: z.array(
      z.object({ id: z.string(), base: z.unknown(), mine: z.unknown(), theirs: z.unknown() }),
    ),
    current: z.object({
      revision: z.number().int(),
      status: z.enum(['draft', 'submitted', 'reopened']),
      answers: answersSchema,
    }),
  }),
  z.object({
    kind: z.literal('already_submitted'),
    current: z.object({
      revision: z.number().int(),
      status: z.enum(['draft', 'submitted', 'reopened']),
      submittedAt: z.string().nullable(),
      submittedBy: personSchema,
      answers: answersSchema,
    }),
  }),
]);

export type SyncConflict = z.infer<typeof conflictSchema>;

const detailSchema = z.object({ field: z.string(), code: z.string(), message: z.string() });

export const resultSchema = z.discriminatedUnion('outcome', [
  z.object({
    id: z.uuid(),
    outcome: z.literal('applied'),
    /** This change had already been applied; this is the stored answer. */
    replayed: z.boolean(),
    /** The server already showed what the change asked for, so nothing was written. */
    alreadyApplied: z.boolean(),
    revision: z.number().int().nullable(),
    /** For a form, the answers the server now holds: the next change is merged against these. */
    answers: answersSchema.nullable(),
  }),
  z.object({
    id: z.uuid(),
    outcome: z.literal('conflict'),
    replayed: z.boolean(),
    code: z.string(),
    message: z.string(),
    conflict: conflictSchema,
  }),
  z.object({
    id: z.uuid(),
    outcome: z.literal('rejected'),
    replayed: z.boolean(),
    code: z.string(),
    message: z.string(),
    details: z.array(detailSchema),
  }),
  z.object({
    id: z.uuid(),
    outcome: z.literal('retry'),
    code: z.string(),
    message: z.string(),
    retryAfterSeconds: z.number().int(),
  }),
]);

export type MutationResult = z.infer<typeof resultSchema>;

type Settled = Exclude<MutationResult, { outcome: 'retry' }>;
type Outcome =
  | {
      outcome: 'applied';
      alreadyApplied: boolean;
      revision: number | null;
      answers: Record<string, unknown> | null;
    }
  | { outcome: 'conflict'; code: string; message: string; conflict: SyncConflict }
  | { outcome: 'rejected'; code: string; message: string; details?: readonly ErrorDetail[] }
  | { outcome: 'retry'; code: string; message: string; retryAfterSeconds?: number };

/** A claim lapses this soon if the server stops mid-change, so the resend can apply it. */
const CLAIM_SECONDS = 120;

const applied = (
  revision: number | null,
  alreadyApplied = false,
  answers: Record<string, unknown> | null = null,
): Outcome => ({
  outcome: 'applied',
  alreadyApplied,
  revision,
  answers,
});
const rejected = (code: string, message: string, details?: readonly ErrorDetail[]): Outcome => ({
  outcome: 'rejected',
  code,
  message,
  ...(details === undefined ? {} : { details }),
});

/** The record a change is to, for ordering within a batch. */
function entityKey(mutation: Mutation): string {
  return `${mutation.kind.split('.')[0]!}:${mutation.entityId}`;
}

export interface PushContext {
  context: RequestContext;
  /** The server's estimate of when the phone recorded each change. */
  recordedAt: (mutation: Mutation) => Date;
  /** Any other time the phone wrote by its own clock, on the server's. */
  phoneTime: (at: string) => Date;
}

export async function applyMutations(
  mutations: readonly Mutation[],
  push: PushContext,
): Promise<MutationResult[]> {
  const results: MutationResult[] = [];
  const blocked = new Set<string>();
  for (const mutation of mutations) {
    const key = entityKey(mutation);
    if (blocked.has(key)) {
      results.push({
        id: mutation.id,
        outcome: 'retry',
        code: 'blocked',
        message: 'An earlier change to the same record has not been applied yet.',
        retryAfterSeconds: 0,
      });
      continue;
    }
    const result = await applyOnce(mutation, push);
    if (result.outcome !== 'applied') {
      blocked.add(key);
    }
    results.push(result);
  }
  return results;
}

async function applyOnce(mutation: Mutation, push: PushContext): Promise<MutationResult> {
  const { context } = push;
  const { principal, config } = context;
  const idempotencyKey = `sync:${mutation.id}`;
  const now = new Date();

  const claim = await withTenant(principal.tenantId, (tx) =>
    tx.idempotency.claim({
      idempotencyKey,
      userId: principal.userId,
      method: 'SYNC',
      path: `/v1/sync/push#${mutation.kind}`,
      requestFingerprint: fingerprintRequest(
        context.services.requestFingerprintKey,
        'SYNC',
        mutation.kind,
        mutation,
      ),
      alsoMatches: [legacyFingerprint('SYNC', mutation.kind, mutation)],
      expiresAt: new Date(now.getTime() + CLAIM_SECONDS * 1000),
    }),
  );

  switch (claim.outcome) {
    case 'replay':
      return { ...(claim.record.responseBody as Settled), replayed: true };
    case 'in_progress':
      return {
        id: mutation.id,
        outcome: 'retry',
        code: 'in_progress',
        message: 'This change is being applied by another request.',
        retryAfterSeconds: 5,
      };
    case 'fingerprint_mismatch':
      return {
        id: mutation.id,
        outcome: 'rejected',
        replayed: false,
        code: 'mutation_id_reused',
        message: 'This change id was already used for a different change.',
        details: [],
      };
    case 'claimed':
      break;
  }

  const replayUntil = new Date(now.getTime() + config.SYNC_REPLAY_DAYS * 24 * 60 * 60 * 1000);
  const settle = (outcome: Exclude<Outcome, { outcome: 'retry' }>): Settled =>
    outcome.outcome === 'applied'
      ? { id: mutation.id, replayed: false, ...outcome }
      : outcome.outcome === 'conflict'
        ? { id: mutation.id, replayed: false, ...outcome }
        : {
            id: mutation.id,
            replayed: false,
            outcome: 'rejected',
            code: outcome.code,
            message: outcome.message,
            details: (outcome.details ?? []).map(({ field, code, message }) => ({
              field,
              code,
              message,
            })),
          };

  let outcome: Outcome;
  try {
    outcome = await withTenant(principal.tenantId, async (tx) => {
      const result = await apply(tx, mutation, push);
      if (result.outcome !== 'retry') {
        // In the same transaction as the change: applied and remembered, or neither.
        await tx.idempotency.complete(
          idempotencyKey,
          { status: 200, body: settle(result) },
          new Date(),
          replayUntil,
        );
      }
      return result;
    });
  } catch (error) {
    outcome = fromError(error);
    if (outcome.outcome !== 'retry') {
      const settled = outcome;
      await withTenant(principal.tenantId, (tx) =>
        tx.idempotency.complete(
          idempotencyKey,
          { status: 200, body: settle(settled) },
          new Date(),
          replayUntil,
        ),
      );
    } else {
      context.logger.warn('sync mutation failed; the phone will retry', {
        mutationId: mutation.id,
        kind: mutation.kind,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (outcome.outcome === 'retry') {
    await withTenant(principal.tenantId, (tx) => tx.idempotency.release(idempotencyKey)).catch(
      () => undefined,
    );
    return {
      id: mutation.id,
      outcome: 'retry',
      code: outcome.code,
      message: outcome.message,
      retryAfterSeconds: outcome.retryAfterSeconds ?? 30,
    };
  }
  return settle(outcome);
}

/** An error thrown by a shared helper, as an outcome: refusals are final, anything else is retried. */
function fromError(error: unknown): Outcome {
  if (error instanceof ApiError) {
    if (error.status >= 500 || error.status === 429) {
      return { outcome: 'retry', code: error.code, message: error.message };
    }
    return rejected(error.code, error.message, error.details);
  }
  return {
    outcome: 'retry',
    code: 'server_error',
    message: 'The change could not be applied just now.',
  };
}

async function apply(
  tx: TenantTransaction,
  mutation: Mutation,
  push: PushContext,
): Promise<Outcome> {
  switch (mutation.kind) {
    case 'work_order.transition':
      return transition(tx, mutation, push);
    case 'work_order.checklist':
      return checklist(tx, mutation, push);
    case 'work_order.visit_done':
      return visitDone(tx, mutation, push);
    case 'work_order.comment':
      return comment(tx, mutation, push);
    case 'site.access':
      return access(tx, mutation, push);
    case 'submission.start':
      return startSubmission(tx, mutation, push);
    case 'submission.answers':
      return saveAnswers(tx, mutation, push);
    case 'submission.submit':
      return submit(tx, mutation, push);
    case 'work_order.photo':
      return photo(tx, mutation, push);
    case 'work_order.photo_remove':
      return removePhoto(tx, mutation, push);
    case 'work_order.signoff':
      return signOff(tx, mutation, push);
    case 'shift.start':
      return startShift(tx, mutation, push);
    case 'shift.end':
      return endShift(tx, mutation, push);
    case 'work_order.material':
      return material(tx, mutation, push);
    case 'asset.register':
      return registerAsset(tx, mutation, push);
    case 'asset.condition':
      return assetCondition(tx, mutation, push);
    case 'asset.link':
      return linkAsset(tx, mutation, push);
    case 'expense.submit':
      return submitExpense(tx, mutation, push);
    case 'expense.receipt':
      return expenseReceipt(tx, mutation, push);
    case 'work_order.purchase':
      return purchase(tx, mutation, push);
    case 'work_order.purchase_receipt':
      return purchaseReceipt(tx, mutation, push);
  }
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

async function jobFor(tx: TenantTransaction, principal: Principal, workOrderId: string) {
  try {
    return await readableWorkOrder(tx, principal, workOrderId);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      return undefined;
    }
    throw error;
  }
}

const unavailable = () =>
  rejected(
    'work_order_unavailable',
    'This job is no longer yours to change: it was reassigned, or removed.',
  );

/**
 * When a closed job closed: completed (a reviewed job keeps that moment) or
 * cancelled. Undefined while it is open.
 */
function closedAt(job: WorkOrder): Date | undefined {
  if (job.state === 'cancelled') {
    return job.cancelledAt ?? job.updatedAt;
  }
  if (job.state === 'complete' || job.state === 'reviewed') {
    return job.completedAt ?? job.updatedAt;
  }
  return undefined;
}

async function stateChanged(
  tx: TenantTransaction,
  principal: Principal,
  job: WorkOrder,
  to: string,
): Promise<Outcome> {
  const [events, people] = await Promise.all([tx.workOrders.listEvents(job.id), peopleOf(tx)]);
  const last = events.filter((event) => event.kind === 'transitioned').at(-1);
  const transition = findTransition(job.state, to as WorkOrder['state']);
  const canReapply =
    transition !== undefined &&
    (transition.permission === 'work_order.progress'
      ? await mayWork(tx, principal, job)
      : holds(principal, transition.permission));
  return {
    outcome: 'conflict',
    code: 'state_changed',
    message: `While you were offline this job moved to ${job.state.replace('_', ' ')}.`,
    conflict: {
      kind: 'state_changed',
      current: {
        state: job.state,
        revision: job.revision,
        changedAt: (last?.occurredAt ?? job.updatedAt).toISOString(),
        changedBy:
          last === undefined ? null : { id: last.actorId, name: people.get(last.actorId) ?? '' },
        reason: last?.reason ?? job.lastReason,
      },
      canReapply,
    },
  };
}

async function transition(
  tx: TenantTransaction,
  mutation: Extract<Mutation, { kind: 'work_order.transition' }>,
  { context, recordedAt }: PushContext,
): Promise<Outcome> {
  const { principal } = context;
  const job = await jobFor(tx, principal, mutation.entityId);
  if (job === undefined) {
    return unavailable();
  }
  const { to, reason } = mutation.payload;
  if (job.state === to) {
    return applied(job.revision, true);
  }
  if (job.state !== mutation.base.state) {
    return stateChanged(tx, principal, job, to);
  }

  const allowed = findTransition(job.state, to);
  if (allowed === undefined) {
    return rejected('transition_not_allowed', `A ${job.state} job cannot move to ${to}.`);
  }
  const permitted =
    allowed.permission === 'work_order.progress'
      ? await mayWork(tx, principal, job)
      : holds(principal, allowed.permission);
  if (!permitted) {
    return rejected('forbidden', 'You may not make this change to this job.');
  }

  // The state is the one the phone saw; anything else that changed (a new
  // description, a note) does not stand in the way, so apply on the current revision.
  // Stamped with when the phone recorded it (P14): travel and time on site are
  // measured from these, and they must not move to whenever the phone found signal.
  const result = await tx.workOrders.transition(
    job.id,
    job.revision,
    to,
    principal.userId,
    reason,
    {
      happenedAt: recordedAt(mutation),
    },
  );
  switch (result.outcome) {
    case 'written':
      await auditWorkOrder(tx, context, 'work_order.transitioned', job.id, {
        from: job.state,
        to,
        via: 'sync',
        ...(reason === undefined ? {} : { reason }),
      });
      if (to === 'complete') {
        await deliverOnCompletion(tx, context, result.workOrder);
      }
      return applied(result.workOrder.revision);
    case 'conflict':
      return {
        outcome: 'retry',
        code: 'work_order_changed',
        message: 'Changed while applying.',
        retryAfterSeconds: 1,
      };
    case 'incomplete':
      return {
        outcome: 'conflict',
        code: 'completion_blocked',
        message: completionBlockedMessage(result.missing),
        conflict: { kind: 'incomplete', missing: result.missing },
      };
    case 'closed':
    case 'not_allowed':
      return stateChanged(tx, principal, result.current, to);
    case 'reason_required':
      return rejected('reason_required', 'This change needs a reason.');
    case 'nobody_assigned':
      return rejected('nobody_assigned', 'Nobody is assigned to this job.');
    case 'not_found':
      return unavailable();
  }
}

async function checklist(
  tx: TenantTransaction,
  mutation: Extract<Mutation, { kind: 'work_order.checklist' }>,
  { context }: PushContext,
): Promise<Outcome> {
  const { principal } = context;
  const job = await jobFor(tx, principal, mutation.entityId);
  if (job === undefined) {
    return unavailable();
  }
  await requireWork(tx, principal, job);
  const item = (await tx.workOrders.listChecklist(job.id)).find(
    (candidate) => candidate.id === mutation.payload.itemId,
  );
  if (item === undefined) {
    return rejected('checklist_item_unknown', 'This checklist item is no longer on the job.');
  }
  // A box is ticked or not: if it already shows what the engineer wanted, that is agreement.
  if (item.done === mutation.payload.done) {
    return applied(null, true);
  }
  if (['complete', 'reviewed', 'cancelled'].includes(job.state)) {
    return stateChanged(tx, principal, job, job.state);
  }
  await tx.workOrders.setChecklistItem(job.id, item.id, mutation.payload.done, principal.userId);
  return applied(null);
}

/**
 * A visit done, at the time the phone recorded it. Already done is agreement;
 * cancelled in the meantime is the office's decision, and the engineer is told.
 */
async function visitDone(
  tx: TenantTransaction,
  mutation: Extract<Mutation, { kind: 'work_order.visit_done' }>,
  { context, recordedAt }: PushContext,
): Promise<Outcome> {
  const { principal } = context;
  const job = await jobFor(tx, principal, mutation.entityId);
  if (job === undefined) {
    return unavailable();
  }
  await requireWork(tx, principal, job);
  const visit = await tx.visits.find(mutation.payload.visitId);
  if (visit?.workOrderId !== job.id) {
    return rejected('visit_unknown', 'This visit is no longer on the job.');
  }
  if (visit.status === 'done') {
    return applied(null, true);
  }
  const result = await tx.visits.markDone(visit.id, recordedAt(mutation), principal.userId);
  if (result.outcome === 'written') {
    return applied(null);
  }
  return result.outcome === 'final'
    ? rejected('visit_final', 'This visit was cancelled by the office.')
    : rejected('visit_unknown', 'This visit is no longer on the job.');
}

async function comment(
  tx: TenantTransaction,
  mutation: Extract<Mutation, { kind: 'work_order.comment' }>,
  { context }: PushContext,
): Promise<Outcome> {
  const { principal } = context;
  const existing = await tx.workOrders.findComment(mutation.payload.commentId);
  if (existing !== undefined) {
    return existing.workOrderId === mutation.entityId && existing.authorId === principal.userId
      ? applied(null, true)
      : rejected('comment_id_taken', 'This note id belongs to another note.');
  }
  const job = await jobFor(tx, principal, mutation.entityId);
  if (job === undefined) {
    return unavailable();
  }
  await requireWork(tx, principal, job);
  await tx.workOrders.addComment(
    job.id,
    {
      id: mutation.payload.commentId,
      body: mutation.payload.body,
      visibility: mutation.payload.visibility,
    },
    principal.userId,
  );
  return applied(null);
}

const CLOSED = ['complete', 'reviewed', 'cancelled'];

const mediaNotReady = (): Outcome => ({
  outcome: 'retry',
  code: 'media_not_ready',
  message: 'The file this change names has not finished uploading.',
  retryAfterSeconds: 30,
});

async function photo(
  tx: TenantTransaction,
  mutation: Extract<Mutation, { kind: 'work_order.photo' }>,
  { context }: PushContext,
): Promise<Outcome> {
  const { principal } = context;
  const { attachmentId, mediaId, stage, title } = mutation.payload;
  const existing = await tx.attachments.findAny(attachmentId);
  if (existing !== undefined) {
    return 'workOrderId' in existing.owner &&
      existing.owner.workOrderId === mutation.entityId &&
      existing.fileId === mediaId
      ? applied(null, true)
      : rejected('attachment_id_taken', 'This photo id belongs to another file.');
  }
  const job = await jobFor(tx, principal, mutation.entityId);
  if (job === undefined) {
    return unavailable();
  }
  await requireWork(tx, principal, job);
  if (CLOSED.includes(job.state)) {
    return rejected('work_order_closed', `This job is ${job.state}; the photo was not added.`);
  }
  const file = await tx.files.find(mediaId);
  if (file === undefined) {
    return mediaNotReady();
  }
  if (file.deletedAt !== null || !file.contentType.startsWith('image/')) {
    return rejected('media_unusable', 'This photo was deleted, or is not an image.');
  }
  await tx.attachments.add(
    { workOrderId: job.id },
    { id: attachmentId, fileId: mediaId, title, kind: 'photo', stage },
    principal.userId,
  );
  return applied(null);
}

async function removePhoto(
  tx: TenantTransaction,
  mutation: Extract<Mutation, { kind: 'work_order.photo_remove' }>,
  { context }: PushContext,
): Promise<Outcome> {
  const { principal } = context;
  const existing = await tx.attachments.findAny(mutation.payload.attachmentId);
  if (existing === undefined || existing.removed) {
    return applied(null, true);
  }
  const job = await jobFor(tx, principal, mutation.entityId);
  if (
    job === undefined ||
    !('workOrderId' in existing.owner) ||
    existing.owner.workOrderId !== job.id
  ) {
    return unavailable();
  }
  await requireWork(tx, principal, job);
  if (CLOSED.includes(job.state)) {
    return rejected('work_order_closed', `This job is ${job.state}; the photo stays.`);
  }
  await tx.attachments.remove(existing.id, principal.userId);
  return applied(null);
}

async function signOff(
  tx: TenantTransaction,
  mutation: Extract<Mutation, { kind: 'work_order.signoff' }>,
  { context, phoneTime }: PushContext,
): Promise<Outcome> {
  const { principal } = context;
  const job = await jobFor(tx, principal, mutation.entityId);
  if (job === undefined) {
    return unavailable();
  }
  await requireWork(tx, principal, job);
  const { payload } = mutation;
  const signed = 'mediaId' in payload;
  if (CLOSED.includes(job.state)) {
    const same = signed
      ? job.signoff?.fileId === payload.mediaId
      : job.signoff?.unavailableReason === payload.unavailableReason.trim();
    return same
      ? applied(null, true)
      : rejected('work_order_closed', `This job is ${job.state}; its sign-off cannot change.`);
  }
  if (signed) {
    const file = await tx.files.find(payload.mediaId);
    if (file === undefined) {
      return mediaNotReady();
    }
    if (file.deletedAt !== null || !file.contentType.startsWith('image/')) {
      return rejected('media_unusable', 'This signature was deleted, or is not an image.');
    }
  }
  const signedAt = phoneTime(payload.signedAt);
  const result = await tx.workOrders.signOff(
    job.id,
    signed
      ? { fileId: payload.mediaId, name: payload.name, role: payload.role, signedAt }
      : { unavailableReason: payload.unavailableReason, signedAt },
    principal.userId,
  );
  if (result.outcome === 'not_found') {
    return unavailable();
  }
  if (result.outcome === 'closed') {
    return rejected('work_order_closed', 'This job was closed; its sign-off cannot change.');
  }
  await auditWorkOrder(tx, context, 'work_order.signed_off', job.id, { signed, via: 'sync' });
  return applied(result.workOrder.revision);
}

function correctedLocation(
  location: z.infer<typeof submitLocationSchema> | null,
  phoneTime: (at: string) => Date,
) {
  return location?.status === 'captured'
    ? { ...location, capturedAt: phoneTime(location.capturedAt).toISOString() }
    : location;
}

async function startShift(
  tx: TenantTransaction,
  mutation: Extract<Mutation, { kind: 'shift.start' }>,
  { context, phoneTime }: PushContext,
): Promise<Outcome> {
  const result = await tx.shifts.clockIn({
    id: mutation.entityId,
    userId: context.principal.userId,
    startedAt: phoneTime(mutation.payload.startedAt),
    location: correctedLocation(mutation.payload.location, phoneTime),
  });
  switch (result.outcome) {
    case 'started':
      return applied(null);
    case 'already':
      return applied(null, true);
    case 'open_elsewhere':
      return rejected(
        'shift_open_elsewhere',
        `You are already clocked in, since ${result.open.startedAt.toISOString()}, from another phone. Clock out there first.`,
      );
    case 'not_yours':
      return rejected('shift_id_taken', 'This shift id belongs to someone else.');
  }
}

/**
 * A part used, recorded on the phone. The server decides under the lock: it
 * posts when the van holds enough and keeps a conflict when it does not; either
 * way the change is applied — the use is on record — and the job the next pull
 * brings says which. The same id arriving again finds the first record.
 */
async function material(
  tx: TenantTransaction,
  mutation: Extract<Mutation, { kind: 'work_order.material' }>,
  push: PushContext,
): Promise<Outcome> {
  const { context } = push;
  const { principal } = context;
  if (!(await isFeatureEnabled(principal.tenantId, 'inventory'))) {
    return rejected('feature_disabled', 'Inventory is not switched on for your company.');
  }
  if (!holds(principal, 'inventory.consume')) {
    return rejected('forbidden', 'You may not record parts.');
  }
  const job = await jobFor(tx, principal, mutation.entityId);
  if (job === undefined) {
    return unavailable();
  }
  await requireWork(tx, principal, job);
  // The same id arriving again finds the first record, whatever the job is now.
  const earlier = await tx.inventoryMaterials.findByClientActionId(mutation.payload.materialId);
  if (earlier !== undefined) {
    return applied(null, true);
  }
  // A part the engineer recorded on site before the job closed, arriving later
  // for want of signal, was used on the job: it is accepted, posted to stock and
  // the job's cost like any other, and marked (0062). If the job was already
  // invoiced, the job then shows parts not yet billed. One recorded after the
  // job closed is refused, and a cancelled job takes no parts at all.
  const occurredAt = push.recordedAt(mutation);
  const closed = closedAt(job);
  if (job.state === 'cancelled') {
    return rejected('work_order_closed', 'This job was cancelled; no parts can be recorded on it.');
  }
  if (closed !== undefined && occurredAt > closed) {
    return rejected(
      'work_order_closed',
      'This job was closed before the part was recorded; it was not added.',
    );
  }
  const result = await recordUse(tx, context, job, {
    itemId: mutation.payload.itemId,
    quantity: mutation.payload.quantity,
    note: mutation.payload.note ?? null,
    clientActionId: mutation.payload.materialId,
    occurredAt,
    lots: mutation.payload.lots,
    allowExpired: mutation.payload.allowExpired,
    ...(closed === undefined ? {} : { recordedAfterClose: true }),
  });
  return applied(null, result.outcome === 'already_recorded');
}

async function purchasesAllowed(principal: Principal): Promise<Outcome | undefined> {
  if (!(await isFeatureEnabled(principal.tenantId, 'inventory'))) {
    return rejected('feature_disabled', 'Inventory is not switched on for your company.');
  }
  if (!holds(principal, 'inventory.consume')) {
    return rejected('forbidden', 'You may not record parts.');
  }
  return undefined;
}

async function purchase(
  tx: TenantTransaction,
  mutation: Extract<Mutation, { kind: 'work_order.purchase' }>,
  push: PushContext,
): Promise<Outcome> {
  const { context } = push;
  const refused = await purchasesAllowed(context.principal);
  if (refused !== undefined) {
    return refused;
  }
  const job = await jobFor(tx, context.principal, mutation.entityId);
  if (job === undefined) {
    return unavailable();
  }
  await requireWork(tx, context.principal, job);
  const result = await recordPurchase(tx, context, job, {
    ...mutation.payload,
    occurredAt: push.recordedAt(mutation).toISOString(),
  });
  return applied(null, result.outcome === 'already_recorded');
}

async function purchaseReceipt(
  tx: TenantTransaction,
  mutation: Extract<Mutation, { kind: 'work_order.purchase_receipt' }>,
  push: PushContext,
): Promise<Outcome> {
  const { context } = push;
  const refused = await purchasesAllowed(context.principal);
  if (refused !== undefined) {
    return refused;
  }
  const bought = await tx.workOrderPurchases.find(mutation.entityId);
  if (bought === undefined) {
    // The purchase is behind it in the queue, or was refused.
    return {
      outcome: 'retry',
      code: 'purchase_not_ready',
      message: 'The purchase this receipt belongs to has not arrived yet.',
      retryAfterSeconds: 30,
    };
  }
  if (bought.recordedBy !== context.principal.userId) {
    return rejected(
      'forbidden',
      'Only whoever recorded a purchase adds its receipt from the phone.',
    );
  }
  if ((await tx.files.find(mutation.payload.mediaId)) === undefined) {
    return mediaNotReady();
  }
  await addPurchaseReceipt(tx, context, bought, {
    attachmentId: mutation.payload.attachmentId,
    fileId: mutation.payload.mediaId,
    title: mutation.payload.title,
  });
  return applied(null);
}

async function endShift(
  tx: TenantTransaction,
  mutation: Extract<Mutation, { kind: 'shift.end' }>,
  { context, phoneTime }: PushContext,
): Promise<Outcome> {
  const result = await tx.shifts.clockOut({
    id: mutation.entityId,
    userId: context.principal.userId,
    endedAt: phoneTime(mutation.payload.endedAt),
    location: correctedLocation(mutation.payload.location, phoneTime),
  });
  switch (result.outcome) {
    case 'ended':
      return applied(null);
    case 'already':
      return applied(null, true);
    case 'not_found':
      return rejected('shift_unavailable', 'This shift is not yours, or was never started.');
    case 'before_start':
      return rejected('shift_ends_before_start', 'This clock-out is earlier than its clock-in.');
  }
}

// ---------------------------------------------------------------------------
// Assets (CRM/ERP plan, phase E3; ADR-0008)
// ---------------------------------------------------------------------------

async function assetsAllowed(principal: Principal): Promise<Outcome | undefined> {
  if (!(await isFeatureEnabled(principal.tenantId, 'assets'))) {
    return rejected('feature_disabled', 'Assets are not switched on for your company.');
  }
  if (!holds(principal, 'asset.record')) {
    return rejected('forbidden', 'You may not record assets.');
  }
  return undefined;
}

async function registerAsset(
  tx: TenantTransaction,
  mutation: Extract<Mutation, { kind: 'asset.register' }>,
  push: PushContext,
): Promise<Outcome> {
  const { principal } = push.context;
  const refused = await assetsAllowed(principal);
  if (refused !== undefined) {
    return refused;
  }
  if ((await tx.assets.find(mutation.entityId)) !== undefined) {
    return applied(null, true);
  }
  const job = await jobFor(tx, principal, mutation.payload.workOrderId);
  if (job === undefined) {
    return unavailable();
  }
  await requireWork(tx, principal, job);
  const { workOrderId: _job, ...details } = mutation.payload;
  if (
    details.serialNumber !== undefined &&
    details.serialNumber !== null &&
    details.serialNumber !== ''
  ) {
    const holder = await tx.assets.findBySerial(details.serialNumber);
    if (holder !== undefined) {
      return rejected('serial_taken', 'Another asset already has this serial number.', [
        {
          field: 'payload.serialNumber',
          code: 'serial_taken',
          message: `It is ${formatAssetReference(holder.reference)}; open that one instead.`,
        },
      ]);
    }
  }
  const result = await tx.assets.register(
    {
      ...details,
      id: mutation.entityId,
      customerId: job.customerId,
      siteId: job.siteId,
      tagCode: await freshTagCode(tx),
    },
    principal.userId,
    { workOrderId: job.id, occurredAt: push.recordedAt(mutation) },
  );
  if (result === 'serial_taken') {
    return { outcome: 'retry', code: 'serial_race', message: 'Checking the serial again.' };
  }
  await tx.assets.link(job.id, result.asset.id, principal.userId);
  await assetAudit(tx, push.context, 'asset.registered', 'asset', result.asset.id, {
    reference: formatAssetReference(result.asset.reference),
    siteId: job.siteId,
    workOrderId: job.id,
    via: 'phone',
  });
  return applied(null);
}

async function assetCondition(
  tx: TenantTransaction,
  mutation: Extract<Mutation, { kind: 'asset.condition' }>,
  push: PushContext,
): Promise<Outcome> {
  const { principal } = push.context;
  const refused = await assetsAllowed(principal);
  if (refused !== undefined) {
    return refused;
  }
  let asset;
  try {
    asset = await readableAsset(tx, principal, mutation.entityId);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      return rejected('asset_unavailable', 'This asset is no longer at one of your sites.');
    }
    throw error;
  }
  if (asset.status === 'retired') {
    return rejected('asset_retired', 'A retired asset takes no condition.');
  }
  const workOrderId = mutation.payload.workOrderId ?? undefined;
  if (workOrderId !== undefined && (await jobFor(tx, principal, workOrderId)) === undefined) {
    return unavailable();
  }
  const result = await tx.assets.recordCondition(
    asset.id,
    mutation.payload.condition,
    principal.userId,
    {
      note: mutation.payload.note,
      workOrderId,
      occurredAt: push.recordedAt(mutation),
      clientActionId: mutation.id,
    },
  );
  if (result === undefined) {
    return rejected('asset_unavailable', 'This asset no longer exists.');
  }
  if (result.created) {
    await assetAudit(tx, push.context, 'asset.condition_recorded', 'asset', asset.id, {
      condition: mutation.payload.condition,
      via: 'phone',
    });
  }
  return applied(null, !result.created);
}

async function linkAsset(
  tx: TenantTransaction,
  mutation: Extract<Mutation, { kind: 'asset.link' }>,
  push: PushContext,
): Promise<Outcome> {
  const { principal } = push.context;
  const refused = await assetsAllowed(principal);
  if (refused !== undefined) {
    return refused;
  }
  const job = await jobFor(tx, principal, mutation.entityId);
  if (job === undefined) {
    return unavailable();
  }
  await requireWork(tx, principal, job);
  const asset = await tx.assets.find(mutation.payload.assetId);
  if (asset?.siteId !== job.siteId) {
    return rejected('asset_not_at_site', 'This asset is not at the job’s site any more.');
  }
  if (asset.status === 'retired') {
    return rejected('asset_retired', 'A retired asset is not linked to new work.');
  }
  const linked = await tx.assets.link(job.id, asset.id, principal.userId);
  if (linked) {
    await assetAudit(tx, push.context, 'asset.linked', 'asset', asset.id, {
      workOrderId: job.id,
      via: 'phone',
    });
  }
  return applied(null, !linked);
}

// ---------------------------------------------------------------------------
// Sites
// ---------------------------------------------------------------------------

async function access(
  tx: TenantTransaction,
  mutation: Extract<Mutation, { kind: 'site.access' }>,
  { context }: PushContext,
): Promise<Outcome> {
  const site = await tx.sites.find(mutation.entityId);
  if (site === undefined) {
    return rejected('site_unavailable', 'This site no longer exists.');
  }
  // The same rule as the office's screen, asked before anything else: an
  // engineer whose job at the site closed while they were offline is told so,
  // not shown a conflict they would resolve only to be refused.
  await assertMayChangeAccess(tx, context.principal, site.id);
  const changed = ACCESS_FIELDS.filter((field) => mutation.payload.changes[field] !== undefined);
  const value = (text: string | null | undefined) => {
    const trimmed = text?.trim() ?? '';
    return trimmed === '' ? null : trimmed;
  };
  const theirs = (field: AccessField) => value(site.access[field]);

  const conflicts = changed.flatMap((field) => {
    const base = value(mutation.base.access[field]);
    const mine = value(mutation.payload.changes[field]);
    return theirs(field) !== base && theirs(field) !== mine
      ? [{ field, base, mine, theirs: theirs(field) }]
      : [];
  });
  if (conflicts.length > 0) {
    const people = await peopleOf(tx);
    return {
      outcome: 'conflict',
      code: 'access_changed',
      message: 'Someone else changed these access notes while you were offline.',
      conflict: {
        kind: 'access_changed',
        fields: conflicts,
        current: {
          gateCode: site.access.gateCode,
          parking: site.access.parking,
          askFor: site.access.askFor,
          hazards: site.access.hazards,
          notes: site.access.notes,
          updatedAt: site.access.updatedAt?.toISOString() ?? null,
          updatedBy:
            site.access.updatedBy === null
              ? null
              : { id: site.access.updatedBy, name: people.get(site.access.updatedBy) ?? '' },
        },
      },
    };
  }

  const toWrite = Object.fromEntries(
    changed
      .filter((field) => theirs(field) !== value(mutation.payload.changes[field]))
      .map((field) => [field, value(mutation.payload.changes[field])]),
  );
  if (Object.keys(toWrite).length === 0) {
    return applied(null, true);
  }
  await updateAccessNotes(tx, context, site, toWrite);
  return applied(null);
}

// ---------------------------------------------------------------------------
// Submissions
// ---------------------------------------------------------------------------

async function startSubmission(
  tx: TenantTransaction,
  mutation: Extract<Mutation, { kind: 'submission.start' }>,
  push: PushContext,
): Promise<Outcome> {
  const { context, recordedAt } = push;
  const { principal } = context;
  const { formId, formVersionId, workOrderId } = mutation.payload;
  const existing = await tx.submissions.findById(mutation.entityId);
  // A sheet started on another device has the same id (P49): it is this
  // person's, whatever version that device started it on.
  if (existing?.periodStart !== null && existing !== undefined) {
    return existing.submittedBy === principal.userId && existing.formId === formId
      ? applied(existing.revision, true, existing.answers)
      : rejected('submission_id_taken', 'This form id belongs to another submission.');
  }
  if (existing !== undefined) {
    return existing.submittedBy === principal.userId && existing.formVersionId === formVersionId
      ? applied(existing.revision, true, existing.answers)
      : rejected('submission_id_taken', 'This form id belongs to another submission.');
  }

  const [form, version] = await Promise.all([
    tx.forms.findForm(formId),
    tx.forms.findVersion(formVersionId),
  ]);
  if (form === undefined || version?.formId !== form.id || version.status !== 'published') {
    return rejected('form_version_unavailable', 'This version of the form is not available.');
  }
  if (!mayFill(principal, form)) {
    return rejected('forbidden', 'Your role is not one this form may be filled by.');
  }
  if (form.period === 'month') {
    return startSheet(tx, mutation, form, version, push);
  }
  if (workOrderId !== null) {
    const job = await jobFor(tx, principal, workOrderId);
    if (job === undefined) {
      return unavailable();
    }
    await requireWork(tx, principal, job);
    // A form the phone started on site before the job closed, arriving later for
    // want of signal, was started in time: it is kept, and its submit is marked
    // (0061). One started after the job closed is refused, as a screen is.
    const closed = closedAt(job);
    if (closed !== undefined && recordedAt(mutation) > closed) {
      return stateChanged(tx, principal, job, 'in_progress');
    }
    if (!(await tx.workOrders.listForms(job.id)).some((entry) => entry.formId === form.id)) {
      return rejected('form_not_on_work_order', 'This form is no longer one of the job’s forms.');
    }
  }
  // The asset is a label on the form, not a condition of it: if the asset was
  // retired, moved off the job or the module turned off while the phone was
  // offline, the form is still started — just not for the asset.
  let assetId: string | undefined;
  if (mutation.payload.assetId !== undefined && mutation.payload.assetId !== null) {
    try {
      assetId = (
        await assetToFillFor(tx, principal, mutation.payload.assetId, workOrderId ?? undefined)
      ).id;
    } catch (error) {
      if (!(error instanceof ApiError) || error.status >= 500) {
        throw error;
      }
    }
  }
  const carriedOver = mutation.payload.carriedOver;
  const draft = await tx.submissions.startDraft({
    id: mutation.entityId,
    formVersionId: version.id,
    submittedBy: principal.userId,
    ...(workOrderId === null ? {} : { workOrderId }),
    ...(assetId === undefined ? {} : { assetId }),
    ...(assetId === undefined || carriedOver === undefined || carriedOver === null
      ? {}
      : { carriedOver }),
  });
  return applied(draft.revision, false, draft.answers);
}

/**
 * A monthly form's sheet started on a phone (P49). Its id names the person's
 * sheet for the month, so two phones starting it offline name the same row; the
 * month is the one the phone was in when it started, or the server's now.
 */
async function startSheet(
  tx: TenantTransaction,
  mutation: Extract<Mutation, { kind: 'submission.start' }>,
  form: Form,
  version: FormVersion,
  { context, recordedAt }: PushContext,
): Promise<Outcome> {
  const { principal } = context;
  const { periodStart } = mutation.payload;
  if (mutation.payload.workOrderId !== null || periodStart === undefined) {
    return rejected('form_monthly', 'A monthly form is filled on its own, once a month.');
  }
  const settings = await tx.settings.get();
  const months = new Set([
    periodStartOf(recordedAt(mutation), settings.timezone),
    periodStartOf(new Date(), settings.timezone),
  ]);
  if (
    !months.has(periodStart) ||
    mutation.entityId !== sheetIdOf(principal.tenantId, form.id, principal.userId, periodStart)
  ) {
    return rejected('sheet_id_mismatch', 'This sheet’s id does not name this month’s sheet.');
  }
  const { sheet } = await tx.submissions.startSheet({
    id: mutation.entityId,
    formVersionId: version.id,
    submittedBy: principal.userId,
    periodStart,
  });
  return applied(sheet.revision, false, sheet.answers);
}

/**
 * Entries a phone recorded before the month's end closed its sheet, arriving
 * after (P49): merged onto the sheet, which is reopened and closed again.
 */
async function lateEntries(
  tx: TenantTransaction,
  submission: Submission,
  mutation: Extract<Mutation, { kind: 'submission.answers' | 'submission.submit' }>,
  push: PushContext,
): Promise<Outcome | undefined> {
  if (
    submission.submittedBy !== push.context.principal.userId ||
    !lateForClosedSheet(submission, push.recordedAt(mutation))
  ) {
    return undefined;
  }
  const plan = answersToWrite(submission, mutation.base, mutation.payload.answers);
  if ('outcome' in plan) {
    return plan;
  }
  if (!plan.changed) {
    return applied(submission.revision, true, submission.answers);
  }
  const written = await addLateEntries(
    tx,
    submission,
    plan.answers,
    push.context.principal.userId,
    push.recordedAt(mutation),
  );
  return written === undefined
    ? {
        outcome: 'retry',
        code: 'submission_changed',
        message: 'Changed while applying.',
        retryAfterSeconds: 1,
      }
    : applied(written.revision, false, written.answers);
}

async function ownSubmission(tx: TenantTransaction, principal: Principal, id: string) {
  const submission = await tx.submissions.findById(id);
  const amendable = submission?.status === 'reopened' && holds(principal, 'submission.amend');
  return submission?.submittedBy === principal.userId || amendable ? submission : undefined;
}

async function alreadySubmitted(tx: TenantTransaction, submission: Submission): Promise<Outcome> {
  const people = await peopleOf(tx);
  return {
    outcome: 'conflict',
    code: 'already_submitted',
    message: 'This form was submitted from somewhere else while you were offline.',
    conflict: {
      kind: 'already_submitted',
      current: {
        revision: submission.revision,
        status: submission.status,
        submittedAt: submission.submittedAt?.toISOString() ?? null,
        submittedBy: { id: submission.submittedBy, name: people.get(submission.submittedBy) ?? '' },
        answers: submission.answers,
      },
    },
  };
}

/** The answers to write: mine if the server has not moved on, or a merge if it has. */
function answersToWrite(
  submission: Submission,
  base: { revision: number; answers: Record<string, unknown> },
  mine: Record<string, unknown>,
): { answers: Record<string, unknown>; changed: boolean } | Outcome {
  if (submission.revision === base.revision) {
    return { answers: mine, changed: !sameValue(mine, submission.answers) };
  }
  const merged = mergeAnswers(base.answers, mine, submission.answers);
  if (merged.outcome === 'conflict') {
    return {
      outcome: 'conflict',
      code: 'answers_changed',
      message: 'These answers were changed on another device while you were offline.',
      conflict: {
        kind: 'answers_changed',
        questions: merged.conflicts.map((entry) => ({
          id: entry.key,
          base: entry.base,
          mine: entry.mine,
          theirs: entry.theirs,
        })),
        current: {
          revision: submission.revision,
          status: submission.status,
          answers: submission.answers,
        },
      },
    };
  }
  return { answers: merged.value, changed: merged.changed };
}

async function saveAnswers(
  tx: TenantTransaction,
  mutation: Extract<Mutation, { kind: 'submission.answers' }>,
  push: PushContext,
): Promise<Outcome> {
  const { principal } = push.context;
  const submission = await ownSubmission(tx, principal, mutation.entityId);
  if (submission === undefined) {
    return rejected('submission_unavailable', 'This form is not yours to change.');
  }
  if (submission.status === 'submitted') {
    const late = await lateEntries(tx, submission, mutation, push);
    if (late !== undefined) {
      return late;
    }
    return sameValue(submission.answers, mutation.payload.answers)
      ? applied(submission.revision, true, submission.answers)
      : alreadySubmitted(tx, submission);
  }
  if (!mayEdit(principal, submission, await tx.forms.findForm(submission.formId))) {
    return rejected('forbidden', 'You may not change this submission.');
  }
  const plan = answersToWrite(submission, mutation.base, mutation.payload.answers);
  if ('outcome' in plan) {
    return plan;
  }
  if (!plan.changed) {
    return applied(submission.revision, true, submission.answers);
  }
  const result = await tx.submissions.saveAnswers(
    submission.id,
    plan.answers,
    submission.revision,
    principal.userId,
  );
  if (result.outcome === 'written') {
    return applied(result.submission.revision, false, result.submission.answers);
  }
  return {
    outcome: 'retry',
    code: 'submission_changed',
    message: 'Changed while applying.',
    retryAfterSeconds: 1,
  };
}

async function submit(
  tx: TenantTransaction,
  mutation: Extract<Mutation, { kind: 'submission.submit' }>,
  push: PushContext,
): Promise<Outcome> {
  const { context, recordedAt, phoneTime } = push;
  const { principal } = context;
  const submission = await ownSubmission(tx, principal, mutation.entityId);
  if (submission === undefined) {
    return rejected('submission_unavailable', 'This form is not yours to submit.');
  }
  if (submission.status === 'submitted') {
    const late = await lateEntries(tx, submission, mutation, push);
    if (late !== undefined) {
      return late;
    }
    return submission.submittedBy === principal.userId &&
      sameValue(submission.answers, mutation.payload.answers)
      ? applied(submission.revision, true, submission.answers)
      : alreadySubmitted(tx, submission);
  }
  const form = await tx.forms.findForm(submission.formId);
  if (!mayEdit(principal, submission, form)) {
    return rejected('forbidden', 'You may not submit this.');
  }
  if (submission.status === 'reopened' && mutation.payload.reason === undefined) {
    return rejected('reason_required', 'Say why this submission is being corrected.');
  }
  const plan = answersToWrite(submission, mutation.base, mutation.payload.answers);
  if ('outcome' in plan) {
    return plan;
  }

  const version = await tx.forms.findVersion(submission.formVersionId);
  if (version === undefined) {
    return rejected('form_version_unavailable', 'The version this form was filled on is gone.');
  }
  // "Today" in the form's rules is the day it was filled — judged against when the
  // phone recorded it, on the server's clock, not against the day it synced.
  const today = resolveToday(mutation.payload.filledOn, recordedAt(mutation));
  let answers: Record<string, unknown>;
  try {
    answers = await revalidate(
      tx,
      compiledVersion(version),
      plan.answers,
      today,
      recordedAt(mutation),
    );
  } catch (error) {
    if (
      error instanceof ApiError &&
      (error.details ?? []).length > 0 &&
      (error.details ?? []).every((detail) => detail.code === 'media_not_found')
    ) {
      // A photo still on its way. The phone sends answers after their files, so
      // this is a race, not a mistake.
      return {
        outcome: 'retry',
        code: 'media_not_ready',
        message: 'A file this form names has not finished uploading.',
        retryAfterSeconds: 30,
      };
    }
    throw error;
  }

  // A draft only exists on a closed job if it was started before the job closed
  // (see startSubmission), so it is accepted — the engineer did the work in time —
  // and marked, which writes the job's history and shows the office a badge.
  // Correcting a reopened submission is not new work and is not marked.
  let afterClose = false;
  if (submission.status === 'draft' && submission.workOrderId !== null) {
    const job = await tx.workOrders.find(submission.workOrderId);
    afterClose = job !== undefined && closedAt(job) !== undefined;
  }

  const { location } = mutation.payload;
  const result = await tx.submissions.submit(
    submission.id,
    answers,
    submission.revision,
    principal.userId,
    submission.status === 'reopened' ? mutation.payload.reason : undefined,
    location === undefined
      ? null
      : location.status === 'captured'
        ? { ...location, capturedAt: phoneTime(location.capturedAt).toISOString() }
        : location,
    {
      afterClose,
      ...(mutation.payload.title === undefined ? {} : { title: mutation.payload.title }),
    },
  );
  if (result.outcome === 'written') {
    if (submission.status !== 'reopened') {
      // P40: claims and follow-up forms, in this transaction. A resent submit
      // never gets here (it is replayed, or found submitted above), and each
      // claim's id is derived from the submission and action, so they are made
      // once however the phone retries.
      await runFormActions(tx, result.submission, principal.userId, {
        today,
        now: recordedAt(mutation).toISOString(),
      });
    }
    return applied(result.submission.revision, false, result.submission.answers);
  }
  return {
    outcome: 'retry',
    code: 'submission_changed',
    message: 'Changed while applying.',
    retryAfterSeconds: 1,
  };
}

// ---------------------------------------------------------------------------
// Expense claims (ADR-0010)
// ---------------------------------------------------------------------------

async function expensesAllowed(principal: Principal): Promise<Outcome | undefined> {
  if (!(await isFeatureEnabled(principal.tenantId, 'hr'))) {
    return rejected('feature_disabled', 'Expense claims are not switched on for your company.');
  }
  if (!holds(principal, 'expense.submit')) {
    return rejected('forbidden', 'You may not claim expenses.');
  }
  return undefined;
}

async function submitExpense(
  tx: TenantTransaction,
  mutation: Extract<Mutation, { kind: 'expense.submit' }>,
  push: PushContext,
): Promise<Outcome> {
  const { principal } = push.context;
  const refused = await expensesAllowed(principal);
  if (refused !== undefined) {
    return refused;
  }
  try {
    const { claim, created } = await submitClaim(tx, principal, {
      ...mutation.payload,
      clientActionId: mutation.entityId,
    });
    if (created) {
      await assetAudit(tx, push.context, 'expense.submitted', 'expense_claim', claim.id, {
        amount: claim.amount,
        via: 'phone',
      });
    }
    return applied(null, !created);
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.status === 422)) {
      return rejected(error.code, error.message, error.details);
    }
    throw error;
  }
}

async function expenseReceipt(
  tx: TenantTransaction,
  mutation: Extract<Mutation, { kind: 'expense.receipt' }>,
  push: PushContext,
): Promise<Outcome> {
  const { principal } = push.context;
  const refused = await expensesAllowed(principal);
  if (refused !== undefined) {
    return refused;
  }
  const { attachmentId, mediaId, title } = mutation.payload;
  const claim = await tx.hrExpenses.findByClientAction(mutation.entityId);
  const existing = await tx.attachments.findAny(attachmentId);
  if (existing !== undefined) {
    return claim !== undefined &&
      'expenseClaimId' in existing.owner &&
      existing.owner.expenseClaimId === claim.id &&
      existing.fileId === mediaId
      ? applied(null, true)
      : rejected('attachment_id_taken', 'This receipt id belongs to another file.');
  }
  if (claim === undefined) {
    // The claim is behind it in the queue, or was refused.
    return {
      outcome: 'retry',
      code: 'claim_not_ready',
      message: 'The claim this receipt belongs to has not arrived yet.',
      retryAfterSeconds: 30,
    };
  }
  if (claim.claimantId !== principal.userId || !mayAttachReceipt(principal, claim)) {
    return rejected('claim_closed', 'This claim has been decided; the receipt was not added.');
  }
  const file = await tx.files.find(mediaId);
  if (file === undefined) {
    return mediaNotReady();
  }
  if (file.deletedAt !== null) {
    return rejected('media_unusable', 'This receipt was deleted.');
  }
  await tx.attachments.add(
    { expenseClaimId: claim.id },
    { id: attachmentId, fileId: mediaId, title, kind: 'photo' },
    principal.userId,
  );
  return applied(null);
}
