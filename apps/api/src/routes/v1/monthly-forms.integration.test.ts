import { randomUUID } from 'node:crypto';
import { monthlySheetId, nextPeriodStart, periodStartOf } from '@integr8/core';
import { withTenant } from '@integr8/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCloseMonths } from '../../forms/monthly.js';
import { createLogger } from '../../http/logger.js';
import { type ApiHarness, type Member, startApi } from '../../testing/api-harness.js';

/**
 * Monthly forms over HTTP (P49): each person has one sheet a month, started on
 * the desktop or a phone, read by the office while the month runs (D1), closed
 * at the month's end with what is missing counted (D2, D3), its own actions run
 * then, and an `open_form` to it linking to the person's sheet (D4).
 */

let api: ApiHarness;
let owner: Member;
let admin: Member;
let engineer: Member;
let other: Member;
let builder: string;
const tokens = new Map<Member, string>();

let monthlyFormId: string;
let dailyFormId: string;
let jobTypeId: string;

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}
const code = (response: { body: string }) => json<{ error: { code: string } }>(response).error.code;

async function token(who: Member): Promise<string> {
  let value = tokens.get(who);
  if (value === undefined) {
    value = await api.signIn(who);
    tokens.set(who, value);
  }
  return value;
}

async function call(
  who: Member | string,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT',
  url: string,
  payload?: Record<string, unknown>,
) {
  return api.call(typeof who === 'string' ? who : await token(who), {
    method,
    url,
    ...(payload === undefined ? {} : { payload }),
    ...(method === 'POST' ? { headers: { 'idempotency-key': randomUUID() } } : {}),
  });
}

async function ok<T>(
  who: Member | string,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT',
  url: string,
  payload?: Record<string, unknown>,
  status = 200,
): Promise<T> {
  const response = await call(who, method, url, payload);
  expect(response.statusCode, response.body).toBe(status);
  return json<T>(response);
}

const sheetDefinition = {
  schemaVersion: 1,
  title: { en: 'Monthly expenses' },
  pages: [
    {
      id: 'page_1',
      sections: [
        {
          id: 'section_1',
          fields: [{ id: 'vehicle', type: 'text', label: { en: 'Vehicle' }, required: true }],
        },
        {
          id: 'days',
          repeat: { maxEntries: 31, entryLabel: { en: 'Day' } },
          fields: [
            { id: 'spent_on', type: 'date', label: { en: 'Day' } },
            { id: 'amount', type: 'decimal', decimalPlaces: 2, label: { en: 'Amount' } },
          ],
        },
      ],
    },
  ],
};

const dailyDefinition = {
  schemaVersion: 1,
  title: { en: 'Daily check' },
  pages: [
    {
      id: 'page_1',
      sections: [
        { id: 'section_1', fields: [{ id: 'note', type: 'text', label: { en: 'Note' } }] },
      ],
    },
  ],
};

interface Draft {
  revision: number;
}

async function publish(formId: string, definition: unknown, actions?: unknown[]) {
  const detail = await ok<{ draft: { revision: number } | null }>(
    builder,
    'GET',
    `/v1/forms/${formId}`,
  );
  let draft = await ok<Draft>(builder, 'PUT', `/v1/forms/${formId}/draft`, {
    definition,
    expectedRevision: detail.draft?.revision ?? null,
  });
  if (actions !== undefined) {
    draft = await ok<Draft>(builder, 'PUT', `/v1/forms/${formId}/draft/actions`, {
      actions,
      expectedRevision: draft.revision,
    });
  }
  await ok(builder, 'POST', `/v1/forms/${formId}/draft/publish`, {
    expectedRevision: draft.revision,
    acknowledgeBreakingChanges: true,
  });
}

async function newForm(title: string): Promise<string> {
  return (await ok<{ form: { id: string } }>(builder, 'POST', '/v1/forms', { title }, 201)).form.id;
}

interface SheetDetail {
  submission: {
    id: string;
    revision: number;
    status: string;
    periodStart: string | null;
    missingAtClose: number | null;
    answers: Record<string, unknown>;
  };
  formActions: { openedFrom: { submissionId: string } | null };
  nextForms: { submissionId: string; formId: string }[];
  can: { edit: boolean; submit: boolean };
}

function thisMonth(): string {
  return periodStartOf(new Date(), 'Africa/Cairo');
}

/** The instant next month starts in Cairo: midnight there, whatever its offset that day. */
function cairoMidnightOfNextMonth(): Date {
  const next = nextPeriodStart(thisMonth());
  const minute = 60_000;
  let at = new Date(`${next}T00:00:00Z`).getTime() - 14 * 60 * minute;
  while (periodStartOf(new Date(at), 'Africa/Cairo') !== next) {
    at += minute;
  }
  return new Date(at);
}

beforeAll(async () => {
  api = await startApi();
  // The harness puts companies on UTC; months here end at midnight Cairo time (D2).
  await withTenant(api.tenantId, (tx) => tx.settings.update({ timezone: 'Africa/Cairo' }));
  owner = await api.member('owner', 'mf-owner');
  admin = await api.member('admin', 'mf-admin');
  engineer = await api.member('engineer', 'mf-engineer');
  other = await api.member('engineer', 'mf-other');
  builder = await api.staff(owner);

  monthlyFormId = await newForm('Monthly expenses');
  await ok(builder, 'PATCH', `/v1/forms/${monthlyFormId}`, { period: 'month' });
  await publish(monthlyFormId, sheetDefinition);

  dailyFormId = await newForm('Daily check');
  await publish(dailyFormId, dailyDefinition, [
    { id: 'to_month', kind: 'open_form', form: monthlyFormId, required: false },
  ]);

  jobTypeId = (
    await ok<{ id: string }>(
      builder,
      'POST',
      '/v1/job-types',
      { name: 'Repair', code: 'repair', forms: [{ formId: dailyFormId, required: false }] },
      201,
    )
  ).id;
});

afterAll(async () => {
  await api.close();
});

describe('the setting', () => {
  it('says the form is monthly', async () => {
    const detail = await ok<{ form: { period: string | null } }>(
      builder,
      'GET',
      `/v1/forms/${monthlyFormId}`,
    );
    expect(detail.form.period).toBe('month');
  });

  it('keeps a monthly form off job types', async () => {
    const response = await call(builder, 'PATCH', `/v1/job-types/${jobTypeId}`, {
      forms: [{ formId: monthlyFormId, required: false }],
    });
    expect([409, 422]).toContain(response.statusCode);
  });
});

describe('the month’s sheet', () => {
  let sheet: SheetDetail;

  it('is made the first time and found after, with the same id everywhere', async () => {
    sheet = await ok<SheetDetail>(
      engineer,
      'POST',
      '/v1/submissions',
      { formId: monthlyFormId },
      201,
    );
    expect(sheet.submission.periodStart).toBe(thisMonth());
    expect(sheet.submission.status).toBe('draft');
    expect(sheet.submission.id).toBe(
      monthlySheetId({
        tenantId: api.tenantId,
        formId: monthlyFormId,
        userId: engineer.userId,
        periodStart: thisMonth(),
      }),
    );
    const again = await ok<SheetDetail>(engineer, 'POST', '/v1/submissions', {
      formId: monthlyFormId,
    });
    expect(again.submission.id).toBe(sheet.submission.id);
  });

  it('is never filled for a job', async () => {
    const response = await call(engineer, 'POST', '/v1/submissions', {
      formId: monthlyFormId,
      workOrderId: randomUUID(),
    });
    expect(response.statusCode).toBe(422);
    expect(code(response)).toBe('form_monthly');
  });

  it('grows as its person adds to it', async () => {
    const saved = await ok<{ revision: number }>(
      engineer,
      'PUT',
      `/v1/submissions/${sheet.submission.id}/answers`,
      {
        answers: { days: [{ id: 'd1', values: { spent_on: thisMonth(), amount: '40' } }] },
        expectedRevision: sheet.submission.revision,
      },
    );
    sheet.submission.revision = saved.revision;
  });

  it('is read by the office while the month runs, but not changed (D1)', async () => {
    const read = await ok<SheetDetail>(admin, 'GET', `/v1/submissions/${sheet.submission.id}`);
    expect(read.can.edit).toBe(false);
    const open = await ok<{ items: { id: string; periodStart: string | null }[] }>(
      admin,
      'GET',
      '/v1/submissions?openMonths=true',
    );
    expect(open.items.map((item) => item.id)).toContain(sheet.submission.id);

    const refused = await call(admin, 'PUT', `/v1/submissions/${sheet.submission.id}/answers`, {
      answers: {},
      expectedRevision: sheet.submission.revision,
    });
    expect(refused.statusCode).toBe(403);

    // Another engineer sees neither the sheet nor the list.
    expect((await call(other, 'GET', `/v1/submissions/${sheet.submission.id}`)).statusCode).toBe(
      404,
    );
    const theirs = await ok<{ items: unknown[] }>(other, 'GET', '/v1/submissions?openMonths=true');
    expect(theirs.items).toEqual([]);
  });

  it('is linked from another form’s open_form, not made twice (D4)', async () => {
    const daily = await ok<SheetDetail>(
      engineer,
      'POST',
      '/v1/submissions',
      { formId: dailyFormId },
      201,
    );
    const sent = await ok<SheetDetail>(
      engineer,
      'POST',
      `/v1/submissions/${daily.submission.id}/submit`,
      { answers: { note: 'ok' }, expectedRevision: daily.submission.revision },
    );
    expect(sent.nextForms.map((next) => next.submissionId)).toEqual([sheet.submission.id]);

    const second = await ok<SheetDetail>(
      engineer,
      'POST',
      '/v1/submissions',
      { formId: dailyFormId },
      201,
    );
    const sentAgain = await ok<SheetDetail>(
      engineer,
      'POST',
      `/v1/submissions/${second.submission.id}/submit`,
      { answers: { note: 'again' }, expectedRevision: second.submission.revision },
    );
    expect(sentAgain.nextForms.map((next) => next.submissionId)).toEqual([sheet.submission.id]);
  });
});

describe('a phone', () => {
  it('starts the same sheet offline, and merges its entries', async () => {
    const phone = await api.signIn(other, 'mobile');
    const periodStart = thisMonth();
    const id = monthlySheetId({
      tenantId: api.tenantId,
      formId: monthlyFormId,
      userId: other.userId,
      periodStart,
    });
    const version = await withTenant(api.tenantId, async (tx) =>
      tx.forms.findLatestPublished(monthlyFormId),
    );
    const push = (mutations: unknown[]) =>
      api.call(phone, {
        method: 'POST',
        url: '/v1/sync/push',
        payload: { sentAt: new Date().toISOString(), mutations },
      });
    const start = (entity: string) => ({
      id: randomUUID(),
      kind: 'submission.start',
      entityId: entity,
      recordedAt: new Date().toISOString(),
      payload: {
        formId: monthlyFormId,
        formVersionId: version?.id,
        workOrderId: null,
        periodStart,
      },
    });
    const first = await push([start(id)]);
    expect(json<{ results: { outcome: string }[] }>(first).results[0]?.outcome).toBe('applied');
    // A second phone, the same id: the same sheet.
    const second = await push([start(id)]);
    expect(json<{ results: { outcome: string }[] }>(second).results[0]?.outcome).toBe('applied');
    // Any other id for a monthly form is refused.
    const wrong = await push([start(randomUUID())]);
    expect(json<{ results: { code?: string }[] }>(wrong).results[0]?.code).toBe(
      'sheet_id_mismatch',
    );

    const answers = (entries: { id: string; values: { amount: string } }[], base: number) => ({
      id: randomUUID(),
      kind: 'submission.answers',
      entityId: id,
      recordedAt: new Date().toISOString(),
      payload: { answers: { days: entries } },
      base: { revision: base, answers: {} },
    });
    await push([answers([{ id: 'a', values: { amount: '10' } }], 1)]);
    // The other phone, still on revision 1, adds its own entry: merged.
    const merged = await push([answers([{ id: 'b', values: { amount: '20' } }], 1)]);
    expect(json<{ results: { outcome: string }[] }>(merged).results[0]?.outcome).toBe('applied');
    const stored = await withTenant(api.tenantId, (tx) => tx.submissions.findById(id));
    const days = (stored?.answers.days ?? []) as { id: string }[];
    expect(days.map((day) => day.id).sort()).toEqual(['a', 'b']);
  });
});

describe('the month’s end', () => {
  it('closes nothing a minute before midnight, company time (D2)', async () => {
    const report = await runCloseMonths({
      logger: createLogger({ level: 'error', write: () => undefined }),
      workerId: 'test',
      now: new Date(cairoMidnightOfNextMonth().getTime() - 60_000),
      force: true,
    });
    expect(report.failures).toEqual([]);
    expect(report.closed).toBe(0);
    const open = await withTenant(api.tenantId, (tx) =>
      tx.submissions.findSheet(monthlyFormId, engineer.userId, thisMonth()),
    );
    expect(open?.status).toBe('draft');
  });

  it('closes every open sheet as its person at midnight, counting what is missing (D2, D3)', async () => {
    const after = cairoMidnightOfNextMonth();
    const report = await runCloseMonths({
      logger: createLogger({ level: 'error', write: () => undefined }),
      workerId: 'test',
      now: after,
      force: true,
    });
    expect(report.failures).toEqual([]);
    expect(report.closed).toBeGreaterThanOrEqual(2);

    const closed = await withTenant(api.tenantId, (tx) =>
      tx.submissions.findSheet(monthlyFormId, engineer.userId, thisMonth()),
    );
    expect(closed?.status).toBe('submitted');
    // The vehicle was required and never answered.
    expect(closed?.missingAtClose).toBe(1);

    // Opening the form again this month: sent.
    const reopened = await call(engineer, 'POST', '/v1/submissions', { formId: monthlyFormId });
    expect(reopened.statusCode).toBe(409);
    expect(code(reopened)).toBe('monthly_sheet_sent');
  });

  it('takes entries a phone recorded before the close and sent after', async () => {
    const id = monthlySheetId({
      tenantId: api.tenantId,
      formId: monthlyFormId,
      userId: other.userId,
      periodStart: thisMonth(),
    });
    const before = await withTenant(api.tenantId, (tx) => tx.submissions.findById(id));
    expect(before?.status).toBe('submitted');
    const phone = await api.signIn(other, 'mobile');
    const response = await api.call(phone, {
      method: 'POST',
      url: '/v1/sync/push',
      payload: {
        sentAt: new Date().toISOString(),
        mutations: [
          {
            id: randomUUID(),
            kind: 'submission.answers',
            entityId: id,
            recordedAt: new Date(Date.now() - 60_000).toISOString(),
            payload: {
              answers: {
                days: [
                  ...((before?.answers.days ?? []) as unknown[]),
                  { id: 'c', values: { amount: '5' } },
                ],
              },
            },
            base: { revision: before?.revision, answers: before?.answers },
          },
        ],
      },
    });
    expect(json<{ results: { outcome: string }[] }>(response).results[0]?.outcome).toBe('applied');
    const after = await withTenant(api.tenantId, (tx) => tx.submissions.findById(id));
    expect(after?.status).toBe('submitted');
    expect(((after?.answers.days ?? []) as { id: string }[]).map((day) => day.id).sort()).toEqual([
      'a',
      'b',
      'c',
    ]);
  });
});
