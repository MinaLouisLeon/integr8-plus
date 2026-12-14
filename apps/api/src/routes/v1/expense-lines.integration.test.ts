import { randomBytes, randomUUID } from 'node:crypto';
import { listZip } from '@integr8/form-package';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, type Member, startApi } from '../../testing/api-harness.js';

/**
 * The daily expense form (Part 2 of the new plan): a form whose repeating
 * section is a person's expense lines. Each line becomes a claim of its own;
 * the form's types become the company's categories when it is published; a
 * line is changed while it waits; a reviewer approves several at once, then
 * closes the month, which keeps an Excel file and refuses new claims in it
 * until reopened.
 */

let api: ApiHarness;
let owner: Member;
let admin: Member;
let engineer: Member;
let accountant: Member;
let builder: string;
let staffToken: string;
let formId: string;
const tokens = new Map<Member, string>();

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
  method: 'GET' | 'POST' | 'PUT' | 'PATCH',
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
  method: 'GET' | 'POST' | 'PUT' | 'PATCH',
  url: string,
  payload?: Record<string, unknown>,
  status = 200,
): Promise<T> {
  const response = await call(who, method, url, payload);
  expect(response.statusCode, response.body).toBe(status);
  return json<T>(response);
}

async function upload(who: Member) {
  const created = await ok<{
    media: { id: string };
    upload: { url: string; headers: Record<string, string> };
  }>(who, 'POST', '/v1/media', { contentType: 'image/jpeg', byteSize: 1_000 }, 201);
  const target = new URL(created.upload.url);
  const put = await api.app.inject({
    remoteAddress: api.remoteAddress,
    method: 'PUT',
    url: target.pathname + target.search,
    headers: created.upload.headers,
    payload: randomBytes(1_000),
  });
  expect(put.statusCode, put.body).toBe(200);
  await ok(who, 'POST', `/v1/media/${created.media.id}/complete`);
  return { mediaId: created.media.id, contentType: 'image/jpeg', byteSize: 1_000 };
}

const isType = (value: string) => ({
  kind: 'compare',
  operator: 'eq',
  left: { kind: 'answer', field: 'type' },
  right: { kind: 'text', value },
});
const notType = (value: string) => ({ ...isType(value), operator: 'ne' });

const definition = {
  schemaVersion: 1,
  title: { en: 'Daily expenses' },
  pages: [
    {
      id: 'page_1',
      sections: [
        {
          id: 'expenses',
          repeat: { maxEntries: 20, entryLabel: { en: 'Expense' } },
          fields: [
            {
              id: 'type',
              type: 'dropdown',
              label: { en: 'Type' },
              required: true,
              options: [
                { value: 'fuel', label: { en: 'Fuel', ar: 'وقود' } },
                { value: 'meals', label: { en: 'Meals', ar: 'وجبات' } },
                { value: 'mileage', label: { en: 'Mileage', ar: 'انتقال' } },
              ],
            },
            {
              id: 'amount',
              type: 'decimal',
              label: { en: 'Amount' },
              decimalPlaces: 2,
              visibleWhen: notType('mileage'),
            },
            {
              id: 'km',
              type: 'decimal',
              label: { en: 'Kilometres' },
              decimalPlaces: 1,
              visibleWhen: isType('mileage'),
            },
            {
              id: 'mileage_amount',
              type: 'decimal',
              label: { en: 'Mileage amount' },
              decimalPlaces: 2,
              visibleWhen: isType('mileage'),
              calculation: {
                kind: 'arithmetic',
                operator: 'multiply',
                left: { kind: 'answer', field: 'km' },
                right: { kind: 'company_value', name: 'km_rate' },
              },
            },
            { id: 'spent_on', type: 'date', label: { en: 'Date' } },
            {
              id: 'receipt',
              type: 'photo',
              label: { en: 'Receipt' },
              requiredWhen: isType('fuel'),
            },
            { id: 'note', type: 'text', label: { en: 'Note' } },
            { id: 'for_job', type: 'job', label: { en: 'For the job' } },
            { id: 'for_customer', type: 'customer', label: { en: 'For the customer' } },
          ],
        },
      ],
    },
  ],
};

const linesAction = {
  id: 'lines',
  kind: 'expense_lines',
  section: 'expenses',
  type: { field: 'type' },
  amount: { fields: ['amount', 'mileage_amount'] },
  date: { field: 'spent_on' },
  receipts: { field: 'receipt' },
  note: { field: 'note' },
  job: { field: 'for_job' },
  customer: { field: 'for_customer' },
  description: { en: '{{line.type}}: {{line.note}}', ar: '{{line.type}}: {{line.note}}' },
};

interface Line {
  entryId: string;
  claimId: string;
  status: string;
  spentOn: string;
  amount: string;
}
interface SubmissionDetail {
  submission: { id: string; revision: number };
  formActions: {
    results: { actionId: string; outcome: string; reasonCode: string | null; lines?: Line[] }[];
  };
}
interface Claim {
  id: string;
  amount: string;
  description: string;
  status: string;
  version: number;
  spentOn: string;
  formEntryId: string | null;
  replacesClaimId: string | null;
  category: { id: string; name: string };
  workOrder: { id: string } | null;
  customer: { id: string; name: string } | null;
}
interface ClaimDetail extends Claim {
  receipts: unknown[];
  replacedBy: { id: string } | null;
}
interface MonthSummary {
  month: string;
  closed: boolean;
  version: number;
  totals: { lines: number; claimed: string; waiting: number; approved: string };
  exports: { id: string; fileName: string }[];
}

/** `YYYY-MM-DD` of a day `monthsBack` months before this one. */
function dayOf(monthsBack: number, day: number): string {
  const now = new Date();
  const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsBack, day));
  return at.toISOString().slice(0, 10);
}
const lastMonth = dayOf(1, 1).slice(0, 7);

async function submitLines(
  who: Member,
  entries: { id: string; values: Record<string, unknown> }[],
): Promise<SubmissionDetail> {
  const draft = await ok<SubmissionDetail>(who, 'POST', '/v1/submissions', { formId }, 201);
  return ok<SubmissionDetail>(who, 'POST', `/v1/submissions/${draft.submission.id}/submit`, {
    answers: { expenses: entries },
    expectedRevision: draft.submission.revision,
  });
}

function linesOf(detail: SubmissionDetail): Line[] {
  return detail.formActions.results.find((result) => result.actionId === 'lines')?.lines ?? [];
}

async function claim(id: string): Promise<ClaimDetail> {
  return ok<ClaimDetail>(admin, 'GET', `/v1/expenses/${id}`);
}

beforeAll(async () => {
  api = await startApi();
  owner = await api.member('owner', 'el-owner');
  admin = await api.member('admin', 'el-admin');
  engineer = await api.member('engineer', 'el-engineer');
  accountant = await api.member('accountant', 'el-accountant');
  builder = await api.staff(owner);
  staffToken = (await api.platformAdmin('el-staff')).accessToken;
  const flag = await api.call(staffToken, {
    method: 'PUT',
    url: `/v1/platform/companies/${api.tenantId}/flags/hr`,
    payload: { enabled: true },
  });
  expect(flag.statusCode, flag.body).toBe(200);
  // The company pays 2.5 a kilometre; the mileage calculation reads it.
  await ok(owner, 'PATCH', '/v1/settings', { kmRate: '2.5' });
  // One of the form's types is already a category, in another case.
  await ok(admin, 'POST', '/v1/expenses/categories', { name: 'meals' }, 201);

  formId = (
    await ok<{ form: { id: string } }>(builder, 'POST', '/v1/forms', { title: 'Daily' }, 201)
  ).form.id;
  const detail = await ok<{ draft: { revision: number } | null }>(
    builder,
    'GET',
    `/v1/forms/${formId}`,
  );
  const draft = await ok<{ revision: number }>(builder, 'PUT', `/v1/forms/${formId}/draft`, {
    definition,
    expectedRevision: detail.draft?.revision ?? null,
  });
  const withActions = await ok<{ revision: number }>(
    builder,
    'PUT',
    `/v1/forms/${formId}/draft/actions`,
    { actions: [linesAction], expectedRevision: draft.revision },
  );
  await ok(builder, 'POST', `/v1/forms/${formId}/draft/publish`, {
    expectedRevision: withActions.revision,
  });
});

afterAll(async () => {
  await api.close();
});

describe('publishing a form of expense lines', () => {
  it('makes its types the company’s categories, reusing one of the same name', async () => {
    const { items } = await ok<{ items: { name: string }[] }>(
      admin,
      'GET',
      '/v1/expenses/categories',
    );
    const names = items.map((item) => item.name.toLowerCase()).sort();
    expect(names).toEqual(['fuel', 'meals', 'mileage']);
  });
});

describe('submitting lines', () => {
  it('makes one claim per line, at the typed amount or kilometres times the rate', async () => {
    const receipt = await upload(engineer);
    const done = await submitLines(engineer, [
      {
        id: 'e1',
        values: {
          type: 'fuel',
          amount: '300',
          spent_on: dayOf(1, 3),
          receipt: [receipt],
          note: 'Car',
        },
      },
      { id: 'e2', values: { type: 'mileage', km: '40', spent_on: dayOf(1, 4) } },
      { id: 'e3', values: { type: 'meals', amount: '85.5', spent_on: dayOf(1, 4), note: 'Lunch' } },
    ]);
    const lines = linesOf(done);
    expect(lines.map((line) => [line.entryId, line.amount, line.status])).toEqual([
      ['e1', '300', 'submitted'],
      ['e2', '100', 'submitted'],
      ['e3', '85.5', 'submitted'],
    ]);
    const fuel = await ok<ClaimDetail>(admin, 'GET', `/v1/expenses/${lines[0]!.claimId}`);
    expect(fuel.description).toBe('Fuel: Car');
    expect(fuel.formEntryId).toBe('e1');
    expect(fuel.receipts).toHaveLength(1);
  });

  it('ties a line to the job or customer picked for it, when one is', async () => {
    const jobType = await ok<{ id: string }>(
      builder,
      'POST',
      '/v1/job-types',
      { name: 'Site visit', code: 'visit' },
      201,
    );
    const riverside = await ok<{ id: string }>(
      admin,
      'POST',
      '/v1/customers',
      { name: 'Riverside Housing', address: { line1: '1 River Road', countryCode: 'EG' } },
      201,
    );
    const nile = await ok<{ id: string }>(
      admin,
      'POST',
      '/v1/customers',
      { name: 'Nile Clinics', address: { line1: '2 Nile Street', countryCode: 'EG' } },
      201,
    );
    const site = await ok<{ id: string }>(
      admin,
      'POST',
      `/v1/customers/${riverside.id}/sites`,
      { name: 'Block A', address: { line1: '1 River Road' } },
      201,
    );
    const { workOrder } = await ok<{ workOrder: { id: string } }>(
      admin,
      'POST',
      '/v1/work-orders',
      {
        customerId: riverside.id,
        siteId: site.id,
        jobTypeId: jobType.id,
        crew: [{ userId: engineer.userId, lead: true }],
      },
      201,
    );

    const done = await submitLines(engineer, [
      {
        id: 'j1',
        values: {
          type: 'meals',
          amount: '40',
          for_job: { id: workOrder.id, label: 'WO-1 · Site visit' },
        },
      },
      {
        id: 'c1',
        values: {
          type: 'meals',
          amount: '50',
          for_customer: { id: nile.id, label: 'Nile Clinics' },
        },
      },
      { id: 'n1', values: { type: 'meals', amount: '60' } },
    ]);
    const [forJob, forCustomer, neither] = await Promise.all(
      linesOf(done).map((line) => claim(line.claimId)),
    );
    expect(forJob?.workOrder?.id).toBe(workOrder.id);
    expect(forJob?.customer?.id).toBe(riverside.id);
    expect(forCustomer?.workOrder).toBeNull();
    expect(forCustomer?.customer).toEqual({ id: nile.id, name: 'Nile Clinics' });
    expect(neither?.workOrder).toBeNull();
    expect(neither?.customer).toBeNull();
  });

  it('keeps the amount worked out at the submit when the rate changes later', async () => {
    const done = await submitLines(engineer, [
      { id: 'm1', values: { type: 'mileage', km: '10', spent_on: dayOf(0, 1) } },
    ]);
    const [line] = linesOf(done);
    expect(line?.amount).toBe('25');
    expect(
      (await ok<{ kmRate: string }>(owner, 'PATCH', '/v1/settings', { kmRate: '3' })).kmRate,
    ).toBe('3');
    const later = await submitLines(engineer, [
      { id: 'm1', values: { type: 'mileage', km: '10', spent_on: dayOf(0, 1) } },
    ]);
    expect(linesOf(later)[0]?.amount).toBe('30');
    // The earlier submission reads back with the amount it was made with.
    const again = await ok<{
      submission: { answers: { expenses: { values: Record<string, unknown> }[] } };
    }>(admin, 'GET', `/v1/submissions/${done.submission.id}`);
    expect(again.submission.answers.expenses[0]?.values.mileage_amount).toBe('25.00');
    expect((await claim(line!.claimId)).amount).toBe('25');
    await ok(owner, 'PATCH', '/v1/settings', { kmRate: '2.5' });
  });

  it('refuses a fuel line without its receipt while filling', async () => {
    const draft = await ok<SubmissionDetail>(engineer, 'POST', '/v1/submissions', { formId }, 201);
    const refused = await call(engineer, 'POST', `/v1/submissions/${draft.submission.id}/submit`, {
      answers: { expenses: [{ id: 'x', values: { type: 'fuel', amount: '10' } }] },
      expectedRevision: draft.submission.revision,
    });
    expect(refused.statusCode).toBe(422);
    expect(
      json<{ error: { details: { field: string; code: string }[] } }>(refused).error.details,
    ).toEqual([
      expect.objectContaining({ field: 'body.answers.expenses[x].receipt', code: 'required' }),
    ]);
  });
});

describe('a line waiting for a decision', () => {
  it('is changed by its claimant, keeping its place and its receipts', async () => {
    const receipt = await upload(engineer);
    const done = await submitLines(engineer, [
      {
        id: 'r1',
        values: { type: 'fuel', amount: '120', spent_on: dayOf(1, 6), receipt: [receipt] },
      },
    ]);
    const [line] = linesOf(done);
    const before = await claim(line!.claimId);
    const revised = await ok<ClaimDetail>(
      engineer,
      'POST',
      `/v1/expenses/${before.id}/revise`,
      {
        categoryId: before.category.id,
        spentOn: before.spentOn,
        amount: '150.00',
        description: 'Fuel: corrected',
        expectedVersion: before.version,
      },
      201,
    );
    expect(revised.replacesClaimId).toBe(before.id);
    expect(revised.formEntryId).toBe('r1');
    expect(revised.receipts).toHaveLength(1);
    const old = await claim(before.id);
    expect([old.status, old.replacedBy?.id]).toEqual(['withdrawn', revised.id]);

    const again = await ok<SubmissionDetail>(
      engineer,
      'GET',
      `/v1/submissions/${done.submission.id}`,
    );
    expect(linesOf(again).map((current) => [current.claimId, current.amount])).toEqual([
      [revised.id, '150'],
    ]);

    const other = await call(admin, 'POST', `/v1/expenses/${revised.id}/revise`, {
      categoryId: before.category.id,
      spentOn: before.spentOn,
      amount: '1.00',
      description: 'Not mine',
      expectedVersion: revised.version,
    });
    expect([other.statusCode, code(other)]).toEqual([409, 'not_own_claim']);
  });
});

describe('approving several lines and closing the month', () => {
  it('approves all or none', async () => {
    const page = await ok<{ items: Claim[] }>(
      accountant,
      'GET',
      `/v1/expenses?scope=all&status=submitted&limit=200`,
    );
    const waiting = page.items.filter((item) => item.spentOn.startsWith(lastMonth));
    expect(waiting.length).toBeGreaterThan(1);

    const stale = await call(accountant, 'POST', '/v1/expenses/approve', {
      claims: waiting.map((item, index) => ({
        claimId: item.id,
        expectedVersion: index === 0 ? item.version + 5 : item.version,
      })),
    });
    expect([stale.statusCode, code(stale)]).toEqual([409, 'claims_not_approved']);
    expect((await claim(waiting[1]!.id)).status).toBe('submitted');

    const twice = await call(accountant, 'POST', '/v1/expenses/approve', {
      claims: [waiting[0], waiting[0]].map((item) => ({
        claimId: item!.id,
        expectedVersion: item!.version,
      })),
    });
    expect([twice.statusCode, code(twice)]).toEqual([422, 'duplicate_claims']);

    const approved = await ok<{ items: Claim[] }>(accountant, 'POST', '/v1/expenses/approve', {
      claims: waiting.map((item) => ({ claimId: item.id, expectedVersion: item.version })),
    });
    expect(approved.items.map((item) => item.status)).toEqual(waiting.map(() => 'approved'));
  });

  it('rejects several for one reason', async () => {
    const done = await submitLines(engineer, [
      { id: 'j1', values: { type: 'meals', amount: '30', spent_on: dayOf(1, 8) } },
      { id: 'j2', values: { type: 'meals', amount: '40', spent_on: dayOf(1, 8) } },
    ]);
    const claims = await Promise.all(linesOf(done).map((line) => claim(line.claimId)));
    const rejected = await ok<{ items: Claim[] }>(accountant, 'POST', '/v1/expenses/reject', {
      claims: claims.map((item) => ({ claimId: item.id, expectedVersion: item.version })),
      reason: 'Meals are covered by the daily allowance',
    });
    expect(rejected.items.map((item) => item.status)).toEqual(['rejected', 'rejected']);

    const own = await submitLines(admin, [
      { id: 'o1', values: { type: 'meals', amount: '10', spent_on: dayOf(1, 9) } },
    ]);
    const mine = await claim(linesOf(own)[0]!.claimId);
    const refused = await call(admin, 'POST', '/v1/expenses/reject', {
      claims: [{ claimId: mine.id, expectedVersion: mine.version }],
      reason: 'Mine',
    });
    expect([refused.statusCode, code(refused)]).toEqual([409, 'claims_not_approved']);
    // Somebody else decides one's own line.
    await ok(accountant, 'POST', '/v1/expenses/approve', {
      claims: [{ claimId: mine.id, expectedVersion: mine.version }],
    });
  });

  it('closes a month with nothing waiting, keeps its file and refuses claims in it', async () => {
    const draft = await ok<{ fileName: string; base64: string }>(
      accountant,
      'GET',
      `/v1/expenses/months/${lastMonth}/export`,
    );
    expect(draft.fileName).toBe(`expenses-${lastMonth}-draft.xlsx`);
    const names = listZip(Buffer.from(draft.base64, 'base64'), 50).map((record) => record.name);
    expect(names).toContain('xl/worksheets/sheet2.xml');

    const closed = await ok<MonthSummary>(
      accountant,
      'POST',
      `/v1/expenses/months/${lastMonth}/close`,
    );
    expect(closed.closed).toBe(true);
    expect(closed.totals.waiting).toBe(0);
    expect(closed.exports.map((kept) => kept.fileName)).toEqual([`expenses-${lastMonth}.xlsx`]);
    const kept = await ok<{ fileName: string }>(
      accountant,
      'GET',
      `/v1/expenses/months/${lastMonth}/exports/${closed.exports[0]!.id}`,
    );
    expect(kept.fileName).toBe(`expenses-${lastMonth}.xlsx`);

    const again = await call(accountant, 'POST', `/v1/expenses/months/${lastMonth}/close`);
    expect([again.statusCode, code(again)]).toEqual([409, 'expense_month_already_closed']);

    // A line in the closed month leaves the submission saved, with the line's failure.
    const late = await submitLines(engineer, [
      { id: 'late', values: { type: 'meals', amount: '20', spent_on: dayOf(1, 20) } },
    ]);
    const result = late.formActions.results.find((item) => item.actionId === 'lines');
    expect(result?.reasonCode).toBe('expense_month_closed');

    const reopened = await ok<MonthSummary>(
      accountant,
      'POST',
      `/v1/expenses/months/${lastMonth}/reopen`,
      { expectedVersion: closed.version, reason: 'A late receipt' },
    );
    expect(reopened.closed).toBe(false);
    expect(reopened.exports).toHaveLength(1);
  });

  it('is only for reviewers', async () => {
    const response = await call(engineer, 'GET', `/v1/expenses/months/${lastMonth}`);
    expect(response.statusCode).toBe(403);
  });
});
