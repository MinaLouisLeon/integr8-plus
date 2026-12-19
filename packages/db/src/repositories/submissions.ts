import { toDayString } from './crm-leads.js';
import { type TenantId, type UserId, toTenantId, toUserId } from '@integr8/core';
import { type ExpressionBuilder, type Selectable, sql } from 'kysely';
import type {
  CarriedOver,
  Database,
  ReportableValueType,
  SubmissionEventKind,
  SubmissionEventsTable,
  SubmissionStatus,
  SubmissionsTable,
  SubmitLocation,
} from '../schema.js';
import { TenantScopedRepository, type TenantScope } from './tenant-scope.js';

export interface Submission {
  id: string;
  tenantId: TenantId;
  formId: string;
  formVersionId: string;
  status: SubmissionStatus;
  answers: Record<string, unknown>;
  /** The person filling it in. */
  submittedBy: UserId;
  /** When first submitted; null while a draft. */
  submittedAt: Date | null;
  amendedAt: Date | null;
  revision: number;
  /** The job this form was filled for, if any. */
  workOrderId: string | null;
  /** The asset it was filled for, if any (CRM/ERP plan, phase E3). */
  assetId: string | null;
  /** Answers taken from that asset's last submission of the form, if any. */
  carriedOver: CarriedOver | null;
  /** Where the device was when it was last submitted, if it recorded that (P13). */
  submitLocation: SubmitLocation | null;
  /** Submitted from a phone after its job had closed, from a draft started before (0061). */
  submittedAfterClose: boolean;
  /** The name given when it was submitted (0076); null means the form's title. */
  title: string | null;
  /** A monthly form's sheet (0029, P49): the first day of its month, `YYYY-MM-DD`. */
  periodStart: string | null;
  /** How many answers were missing when the month's end closed the sheet (0029, D3). */
  missingAtClose: number | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface SubmissionEvent {
  sequence: number;
  kind: SubmissionEventKind;
  answers: Record<string, unknown> | null;
  actorId: UserId;
  reason: string | null;
  location: SubmitLocation | null;
  occurredAt: Date;
}

export interface CreateSubmissionInput {
  formVersionId: string;
  /** Already revalidated by `validateSubmission` from @integr8/form-engine. */
  answers: Record<string, unknown>;
  submittedBy: UserId | string;
}

export interface StartDraftInput {
  /** Chosen by a phone that started the form offline (P12), so a resend finds it. */
  id?: string;
  formVersionId: string;
  submittedBy: UserId | string;
  answers?: Record<string, unknown>;
  /** The job it is filled for. The form must be one of the job's; the database refuses otherwise. */
  workOrderId?: string;
  /** The asset it is filled for (E3); the caller checks it may be. */
  assetId?: string;
  /** Answers in `answers` taken from the asset's last submission of the form. */
  carriedOver?: CarriedOver;
}

/** A person's sheet of a monthly form (0029, P49). */
export interface StartSheetInput {
  /** `monthlySheetId` from @integr8/core: the same on every device. */
  id: string;
  formVersionId: string;
  submittedBy: UserId | string;
  /** The first day of the month, in the company's time zone. */
  periodStart: string;
  answers?: Record<string, unknown>;
}

/** Why a write did not happen, so the API can say the right thing. */
export type WriteRefusal =
  /** No such submission in this company. */
  | 'not_found'
  /** Somebody changed it since `expectedRevision`. */
  | 'conflict'
  /** Its state does not allow this: saving a submitted one, reopening a draft. */
  | 'wrong_status';

export type WriteResult =
  | { outcome: 'written'; submission: Submission }
  | { outcome: WriteRefusal; current: Submission | undefined };

export type ValueOperator = 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte' | 'contains';

export interface ValueFilter {
  field: string;
  type: ReportableValueType;
  operator: ValueOperator;
  /** Text as the field's answer would be written: `12.5`, `2026-09-13`, `true`. */
  value: string;
}

export interface SubmissionQuery {
  formId?: string;
  statuses?: readonly SubmissionStatus[];
  submittedBy?: string;
  /** Inclusive lower bound on `submitted_at`. */
  submittedFrom?: Date;
  /** Exclusive upper bound on `submitted_at`. */
  submittedBefore?: Date;
  /** Full-text search over every written answer, and a part of the submission's name. */
  text?: string;
  /** Filled for this job. */
  workOrderId?: string;
  /** Filled for a job at this site. */
  siteId?: string;
  /** Filled for a job for this customer. */
  customerId?: string;
  /** All must match. A value filter needs `formId`: field ids mean something only within a form. */
  values?: readonly ValueFilter[];
  /**
   * Only sheets of monthly forms still open (0029, P49), whoever fills them.
   * The caller decides who may see others' (the API's D1 rule).
   */
  openSheets?: boolean;
  /** `submitted` sorts by first submission, `updated` by last change — what a drafts list wants. */
  order?: 'submitted' | 'updated';
  /** The last row of the previous page. */
  after?: { at: Date; id: string };
  limit?: number;
}

/** A page of results, and where the next one starts. */
export interface SubmissionPage {
  items: Submission[];
  next: { at: Date; id: string } | undefined;
}

/**
 * Submissions for one company, through their lifecycle.
 *
 *   draft --submit--> submitted --reopen--> reopened --submit--> submitted
 *
 * Every write names who is making it and, where the database requires one, why.
 * What this class does not do is decide whether answers are *valid*: that is
 * `validateSubmission` from @integr8/form-engine, which the API runs before
 * calling `submit`. And what it cannot do is change a submitted answer or write
 * history — migration 0008 refuses the first for every role and reserves the
 * second for its own trigger.
 */
export class SubmissionsRepository extends TenantScopedRepository {
  constructor(scope: TenantScope) {
    super(scope);
  }

  /** The one place a `submissions` read is scoped. */
  #scoped() {
    return this.db.selectFrom('submissions').where('submissions.tenant_id', '=', this.tenantId);
  }

  /** The form a version belongs to, as a subquery, so a caller cannot name a mismatched pair. */
  #formOf(formVersionId: string) {
    return sql<string>`(select form_id from form_versions where tenant_id = ${this.tenantId} and id = ${formVersionId})`;
  }

  /** Submits in one step. What a client that fills offline and syncs later sends (P12). */
  async create(input: CreateSubmissionInput): Promise<Submission> {
    const row = await this.db
      .insertInto('submissions')
      .values({
        tenant_id: this.tenantId,
        form_id: this.#formOf(input.formVersionId),
        form_version_id: input.formVersionId,
        status: 'submitted',
        answers: input.answers,
        submitted_by: toUserId(input.submittedBy),
        last_actor: toUserId(input.submittedBy),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return toDomain(row);
  }

  async startDraft(input: StartDraftInput): Promise<Submission> {
    const row = await this.db
      .insertInto('submissions')
      .values({
        ...(input.id === undefined ? {} : { id: input.id }),
        tenant_id: this.tenantId,
        form_id: this.#formOf(input.formVersionId),
        form_version_id: input.formVersionId,
        status: 'draft',
        answers: input.answers ?? {},
        submitted_by: toUserId(input.submittedBy),
        last_actor: toUserId(input.submittedBy),
        ...(input.workOrderId === undefined ? {} : { work_order_id: input.workOrderId }),
        ...(input.assetId === undefined ? {} : { asset_id: input.assetId }),
        ...(input.carriedOver === undefined ? {} : { carried_over: input.carriedOver }),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return toDomain(row);
  }

  /**
   * A person's sheet of a monthly form for a month, made if it is not there yet.
   * Two devices asking at once get the same row: the insert gives way to the
   * unique index, then the sheet is read back.
   */
  async startSheet(input: StartSheetInput): Promise<{ sheet: Submission; created: boolean }> {
    const inserted = await this.db
      .insertInto('submissions')
      .values({
        id: input.id,
        tenant_id: this.tenantId,
        form_id: this.#formOf(input.formVersionId),
        form_version_id: input.formVersionId,
        status: 'draft',
        answers: input.answers ?? {},
        submitted_by: toUserId(input.submittedBy),
        last_actor: toUserId(input.submittedBy),
        period_start: input.periodStart,
      })
      .onConflict((conflict) => conflict.doNothing())
      .returningAll()
      .executeTakeFirst();
    if (inserted !== undefined) {
      return { sheet: toDomain(inserted), created: true };
    }
    const formId = await this.db
      .selectFrom('form_versions')
      .select('form_id')
      .where('tenant_id', '=', this.tenantId)
      .where('id', '=', input.formVersionId)
      .executeTakeFirstOrThrow();
    const sheet = await this.findSheet(formId.form_id, input.submittedBy, input.periodStart);
    if (sheet === undefined) {
      // The id was taken by something that is not this person's sheet.
      throw new SheetIdTakenError(input.id);
    }
    return { sheet, created: false };
  }

  /** A person's sheet of a monthly form for a month, if it was started. */
  async findSheet(
    formId: string,
    userId: UserId | string,
    periodStart: string,
  ): Promise<Submission | undefined> {
    const row = await this.#scoped()
      .selectAll()
      .where('form_id', '=', formId)
      .where('submitted_by', '=', toUserId(userId))
      .where('period_start', '=', periodStart)
      .executeTakeFirst();
    return row === undefined ? undefined : toDomain(row);
  }

  /** This person's sheets from `sincePeriod` on, open or not: what the phone keeps. */
  async sheetsOf(userId: UserId | string, sincePeriod: string): Promise<Submission[]> {
    return (
      await this.#scoped()
        .selectAll()
        .where('submitted_by', '=', toUserId(userId))
        .where('period_start', '>=', sincePeriod)
        .orderBy('period_start', 'desc')
        .execute()
    ).map(toDomain);
  }

  /** This person's sheets still open, for the phone and the Fill list. */
  async openSheetsOf(userId: UserId | string): Promise<Submission[]> {
    return (
      await this.#scoped()
        .selectAll()
        .where('submitted_by', '=', toUserId(userId))
        .where('period_start', 'is not', null)
        .where('status', '=', 'draft')
        .orderBy('period_start', 'desc')
        .execute()
    ).map(toDomain);
  }

  /** Open sheets whose month started before `periodStart`: those the month's end closes. */
  async openSheetsBefore(periodStart: string, limit = 200): Promise<Submission[]> {
    return (
      await this.#scoped()
        .selectAll()
        .where('period_start', '<', periodStart)
        .where('status', '=', 'draft')
        .orderBy('period_start')
        .orderBy('id')
        .limit(limit)
        .execute()
    ).map(toDomain);
  }

  /**
   * Closes an open sheet at its month's end (0029, D3): submitted as its person,
   * with the answers the engine kept and how many it still needed. With a
   * reason, closes again a sheet reopened for entries a phone recorded before
   * the month closed and sent after.
   */
  async closeSheet(
    submissionId: string,
    answers: Record<string, unknown>,
    expectedRevision: number,
    actor: UserId | string,
    missing: number,
    reason?: string,
  ): Promise<WriteResult> {
    return this.#write(
      submissionId,
      expectedRevision,
      reason === undefined ? ['draft'] : ['reopened'],
      {
        answers,
        status: 'submitted',
        last_actor: toUserId(actor),
        last_reason: reason ?? null,
        submit_location: null,
        missing_at_close: missing,
      },
    );
  }

  async findById(submissionId: string): Promise<Submission | undefined> {
    const row = await this.#scoped().selectAll().where('id', '=', submissionId).executeTakeFirst();
    return row === undefined ? undefined : toDomain(row);
  }

  /** Autosave of a draft, or of a reopened submission being corrected. */
  async saveAnswers(
    submissionId: string,
    answers: Record<string, unknown>,
    expectedRevision: number,
    actor: UserId | string,
  ): Promise<WriteResult> {
    return this.#write(submissionId, expectedRevision, ['draft', 'reopened'], {
      answers,
      last_actor: toUserId(actor),
    });
  }

  /**
   * Submits a draft, or the correction of a reopened submission.
   *
   * `reason` is required by the database for a correction and ignored for a
   * first submission. `answers` must already be the server's revalidated
   * answers — calculated values its own, hidden answers removed.
   */
  async submit(
    submissionId: string,
    answers: Record<string, unknown>,
    expectedRevision: number,
    actor: UserId | string,
    reason?: string,
    /** Where the device was. A submit that says nothing clears an earlier one's. */
    location: SubmitLocation | null = null,
    /**
     * `afterClose`: a phone's draft arriving after its job closed (0061); only a
     * draft takes it. `title`: the name given at the submit step (0076); left
     * out, the name it already has stays.
     */
    options: { afterClose?: boolean; title?: string } = {},
  ): Promise<WriteResult> {
    return this.#write(
      submissionId,
      expectedRevision,
      options.afterClose === true ? ['draft'] : ['draft', 'reopened'],
      {
        answers,
        status: 'submitted',
        last_actor: toUserId(actor),
        last_reason: reason ?? null,
        submit_location: location,
        ...(options.afterClose === true ? { submitted_after_close: true } : {}),
        ...(options.title === undefined ? {} : { title: options.title }),
      },
    );
  }

  async reopen(
    submissionId: string,
    expectedRevision: number,
    actor: UserId | string,
    reason: string,
  ): Promise<WriteResult> {
    return this.#write(submissionId, expectedRevision, ['submitted'], {
      status: 'reopened',
      last_actor: toUserId(actor),
      last_reason: reason,
    });
  }

  async #write(
    submissionId: string,
    expectedRevision: number,
    from: readonly SubmissionStatus[],
    changes: {
      answers?: Record<string, unknown>;
      status?: SubmissionStatus;
      last_actor: string;
      last_reason?: string | null;
      submit_location?: SubmitLocation | null;
      submitted_after_close?: boolean;
      title?: string;
      missing_at_close?: number;
    },
  ): Promise<WriteResult> {
    const row = await this.db
      .updateTable('submissions')
      .set({
        ...changes,
        ...(changes.answers === undefined ? {} : { answers: changes.answers }),
        revision: sql<number>`revision + 1`,
      })
      .where('tenant_id', '=', this.tenantId)
      .where('id', '=', submissionId)
      .where('revision', '=', expectedRevision)
      .where('status', 'in', [...from])
      .returningAll()
      .executeTakeFirst();

    if (row !== undefined) {
      return { outcome: 'written', submission: toDomain(row) };
    }

    const current = await this.findById(submissionId);
    if (current === undefined) {
      return { outcome: 'not_found', current };
    }
    if (current.revision !== expectedRevision) {
      return { outcome: 'conflict', current };
    }
    return { outcome: 'wrong_status', current };
  }

  /** Every submit, reopening and amendment, oldest first. */
  async listEvents(submissionId: string): Promise<SubmissionEvent[]> {
    const rows = await this.db
      .selectFrom('submission_events')
      .selectAll()
      .where('tenant_id', '=', this.tenantId)
      .where('submission_id', '=', submissionId)
      .orderBy('sequence')
      .execute();
    return rows.map(toEvent);
  }

  async listForVersion(formVersionId: string, limit = 100): Promise<Submission[]> {
    return (
      await this.#scoped()
        .selectAll()
        .where('form_version_id', '=', formVersionId)
        .orderBy('created_at', 'desc')
        .limit(limit)
        .execute()
    ).map(toDomain);
  }

  /**
   * How many submissions this company has made since a moment (P17).
   *
   * Counted rather than kept as a running total, so a deleted submission gives
   * the allowance back and nobody has to keep a counter honest across a
   * restore. `submitted_at` rather than `created_at`: a draft started last
   * month and submitted this one is this month's.
   */
  async countSince(since: Date): Promise<number> {
    const row = await this.#scoped()
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('submitted_at', '>=', since)
      .executeTakeFirstOrThrow();

    return Number(row.count);
  }

  /**
   * Searches and filters, newest first, a page at a time.
   *
   * Pages are keyset, not offset: the ten-thousandth submission costs what the
   * first does, and a submission arriving while someone pages does not shift
   * every later page by one.
   */
  async list(query: SubmissionQuery = {}): Promise<SubmissionPage> {
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 500);
    const column = query.order === 'updated' ? 'updated_at' : 'submitted_at';

    let select = this.#scoped().selectAll('submissions');

    if (query.formId !== undefined) {
      select = select.where('submissions.form_id', '=', query.formId);
    }
    if (query.statuses !== undefined && query.statuses.length > 0) {
      select = select.where('submissions.status', 'in', [...query.statuses]);
    }
    if (query.submittedBy !== undefined) {
      select = select.where('submissions.submitted_by', '=', query.submittedBy);
    }
    if (query.submittedFrom !== undefined) {
      select = select.where('submissions.submitted_at', '>=', query.submittedFrom);
    }
    if (query.submittedBefore !== undefined) {
      select = select.where('submissions.submitted_at', '<', query.submittedBefore);
    }
    if (query.text !== undefined && query.text.trim() !== '') {
      select = select.where(
        sql<boolean>`(submissions.search @@ websearch_to_tsquery('simple', ${query.text.trim()})
          or strpos(lower(coalesce(submissions.title, '')), lower(${query.text.trim()})) > 0)`,
      );
    }
    if (query.workOrderId !== undefined) {
      select = select.where('submissions.work_order_id', '=', query.workOrderId);
    }
    if (query.openSheets === true) {
      select = select
        .where('submissions.period_start', 'is not', null)
        .where('submissions.status', '=', 'draft');
    }
    if (query.siteId !== undefined || query.customerId !== undefined) {
      const { siteId, customerId } = query;
      select = select.where((eb) => {
        let jobs = eb
          .selectFrom('work_orders')
          .select(sql`1`.as('one'))
          .where('work_orders.tenant_id', '=', this.tenantId)
          .whereRef('work_orders.id', '=', 'submissions.work_order_id');
        if (siteId !== undefined) {
          jobs = jobs.where('work_orders.site_id', '=', siteId);
        }
        if (customerId !== undefined) {
          jobs = jobs.where('work_orders.customer_id', '=', customerId);
        }
        return eb.exists(jobs);
      });
    }
    for (const filter of query.values ?? []) {
      if (query.formId === undefined) {
        throw new TypeError(
          'A value filter needs formId: a field id means something only within a form',
        );
      }
      const formId = query.formId;
      select = select.where((eb) => valueMatches(eb, this.tenantId, formId, filter));
    }
    if (column === 'submitted_at') {
      select = select.where('submissions.submitted_at', 'is not', null);
    }
    if (query.after !== undefined) {
      const { at, id } = query.after;
      select = select.where(
        sql<boolean>`(submissions.${sql.ref(column)}, submissions.id) < (${at}, ${id})`,
      );
    }

    const rows = await select
      .orderBy(`submissions.${column}`, 'desc')
      .orderBy('submissions.id', 'desc')
      .limit(limit + 1)
      .execute();

    const items = rows.slice(0, limit).map(toDomain);
    const last = items.at(-1);
    return {
      items,
      next:
        rows.length > limit && last !== undefined
          ? { at: (column === 'updated_at' ? last.updatedAt : last.submittedAt)!, id: last.id }
          : undefined,
    };
  }
}

const VALUE_COLUMN = {
  text: 'value_text',
  number: 'value_number',
  date: 'value_date',
  time: 'value_time',
  datetime: 'value_timestamp',
  boolean: 'value_boolean',
} as const;

const SQL_OPERATOR = { eq: '=', ne: '<>', lt: '<', lte: '<=', gt: '>', gte: '>=' } as const;

/** `exists` a reportable value of this submission matching the filter. Uses the per-type index. */
function valueMatches(
  eb: ExpressionBuilder<Database, 'submissions'>,
  tenantId: TenantId,
  formId: string,
  filter: ValueFilter,
) {
  const column = VALUE_COLUMN[filter.type];
  let values = eb
    .selectFrom('submission_values')
    .select(sql`1`.as('one'))
    .where('submission_values.tenant_id', '=', tenantId)
    .where('submission_values.form_id', '=', formId)
    .where('submission_values.field_id', '=', filter.field)
    .whereRef('submission_values.submission_id', '=', 'submissions.id');

  if (filter.operator === 'contains') {
    if (filter.type !== 'text') {
      throw new TypeError('"contains" applies to text values only');
    }
    values = values.where(
      sql<boolean>`submission_values.value_text ilike ${`%${escapeLike(filter.value)}%`}`,
    );
  } else {
    const cast = {
      text: sql`${filter.value}::text`,
      number: sql`${filter.value}::numeric`,
      date: sql`${filter.value}::date`,
      time: sql`${filter.value}::time`,
      datetime: sql`${filter.value}::timestamptz`,
      boolean: sql`${filter.value}::boolean`,
    }[filter.type];
    values = values.where(
      sql<boolean>`${sql.ref(`submission_values.${column}`)} ${sql.raw(SQL_OPERATOR[filter.operator])} ${cast}`,
    );
  }

  return eb.exists(values);
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/gu, (match) => `\\${match}`);
}

function toDomain(row: Selectable<SubmissionsTable>): Submission {
  return {
    id: row.id,
    tenantId: toTenantId(row.tenant_id),
    formId: row.form_id,
    formVersionId: row.form_version_id,
    status: row.status,
    answers: row.answers,
    submittedBy: toUserId(row.submitted_by),
    submittedAt: row.submitted_at,
    amendedAt: row.amended_at,
    revision: row.revision,
    workOrderId: row.work_order_id,
    assetId: row.asset_id,
    carriedOver: row.carried_over,
    submitLocation: row.submit_location,
    submittedAfterClose: row.submitted_after_close,
    title: row.title,
    periodStart: toDayString(row.period_start),
    missingAtClose: row.missing_at_close,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toEvent(row: Selectable<SubmissionEventsTable>): SubmissionEvent {
  return {
    sequence: row.sequence,
    kind: row.kind,
    answers: row.answers,
    actorId: toUserId(row.actor_id),
    reason: row.reason,
    location: row.location,
    occurredAt: row.occurred_at,
  };
}

/** A sheet's id belongs to some other submission (0029): never this person's sheet. */
export class SheetIdTakenError extends Error {
  constructor(readonly submissionId: string) {
    super(`The id ${submissionId} belongs to another submission`);
    this.name = 'SheetIdTakenError';
  }
}
