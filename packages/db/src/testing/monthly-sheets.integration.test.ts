import { monthlySheetId } from '@integr8/core';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenant } from '../connection.js';
import {
  connectAsOwner,
  createTenant,
  releaseTestDatabase,
  type TenantFixture,
  truncateAll,
  useTestDatabase,
} from './harness.js';

/**
 * Monthly forms (0029, P49): one sheet per person per month, held by the
 * database whatever a client sends.
 */

const ENGINEER = '00000000-0000-4000-8000-00000000e291';
const OTHER = '00000000-0000-4000-8000-00000000e292';
const ADMIN = '00000000-0000-4000-8000-00000000a291';

const definition = {
  schemaVersion: 1,
  title: { en: 'Expenses' },
  pages: [
    {
      id: 'page_1',
      sections: [
        { id: 'section_1', fields: [{ id: 'note', type: 'text', label: { en: 'Note' } }] },
      ],
    },
  ],
};

let northwind: TenantFixture;
let owner: pg.Client;
let monthly: { formId: string; versionId: string };
let plain: { formId: string; versionId: string };

async function publish(period: 'month' | null, title: string) {
  return withTenant(northwind.id, async (tx) => {
    const form = await tx.forms.createForm({ title, createdBy: ADMIN, period });
    const draft = await tx.forms.createDraft({ formId: form.id, definition, createdBy: ADMIN });
    const version = await tx.forms.publishDraft(draft.id, ADMIN);
    if (version === undefined) {
      throw new Error('setup: the draft did not publish');
    }
    return { formId: form.id, versionId: version.id };
  });
}

function sheetId(userId: string, periodStart: string, formId = monthly.formId) {
  return monthlySheetId({ tenantId: northwind.id, formId, userId, periodStart });
}

beforeAll(async () => {
  useTestDatabase();
  await truncateAll();
  northwind = await createTenant('northwind');
  owner = await connectAsOwner();
  monthly = await publish('month', 'Monthly expenses');
  plain = await publish(null, 'Inspection');
});

afterAll(async () => {
  await owner.end();
  await releaseTestDatabase();
});

describe('a monthly form', () => {
  it('reads back its period', async () => {
    const form = await withTenant(northwind.id, (tx) => tx.forms.findForm(monthly.formId));
    expect(form?.period).toBe('month');
  });

  it('gives a person one sheet a month, however often it is started', async () => {
    const input = {
      id: sheetId(ENGINEER, '2026-12-01'),
      formVersionId: monthly.versionId,
      submittedBy: ENGINEER,
      periodStart: '2026-12-01',
    };
    const first = await withTenant(northwind.id, (tx) => tx.submissions.startSheet(input));
    const again = await withTenant(northwind.id, (tx) => tx.submissions.startSheet(input));
    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(again.sheet.id).toBe(first.sheet.id);
    expect(first.sheet.periodStart).toBe('2026-12-01');
    expect(first.sheet.status).toBe('draft');
  });

  it('refuses a second sheet for the same month under another id', async () => {
    await expect(
      owner.query(
        `insert into submissions (id, tenant_id, form_id, form_version_id, status, answers, submitted_by, last_actor, period_start)
         values (gen_random_uuid(), $1, $2, $3, 'draft', '{}', $4, $4, '2026-12-01')`,
        [northwind.id, monthly.formId, monthly.versionId, ENGINEER],
      ),
    ).rejects.toThrow(/submissions_monthly_sheet_unique/u);
  });

  it('refuses a sheet whose month does not start on the 1st', async () => {
    await expect(
      withTenant(northwind.id, (tx) =>
        tx.submissions.startSheet({
          id: sheetId(OTHER, '2026-12-02'),
          formVersionId: monthly.versionId,
          submittedBy: OTHER,
          periodStart: '2026-12-02',
        }),
      ),
    ).rejects.toThrow(/submissions_period_start_first_day/u);
  });

  it('refuses a filling of a monthly form without its month', async () => {
    await expect(
      withTenant(northwind.id, (tx) =>
        tx.submissions.startDraft({ formVersionId: monthly.versionId, submittedBy: OTHER }),
      ),
    ).rejects.toThrow(/sheet of a monthly form/u);
  });

  it('refuses a month on a form filled each time', async () => {
    await expect(
      withTenant(northwind.id, (tx) =>
        tx.submissions.startSheet({
          id: sheetId(OTHER, '2026-12-01', plain.formId),
          formVersionId: plain.versionId,
          submittedBy: OTHER,
          periodStart: '2026-12-01',
        }),
      ),
    ).rejects.toThrow(/sheet of a monthly form/u);
  });

  it('keeps the period while the form has submissions', async () => {
    await expect(
      withTenant(northwind.id, (tx) => tx.forms.updateForm(monthly.formId, { period: null })),
    ).rejects.toThrow(/cannot change once it has been filled/u);
  });

  it('lists the open sheets a month end closes, and closes one with what was missing', async () => {
    const before = await withTenant(northwind.id, (tx) =>
      tx.submissions.openSheetsBefore('2027-01-01'),
    );
    expect(before.map((sheet) => sheet.id)).toContain(sheetId(ENGINEER, '2026-12-01'));
    expect(
      await withTenant(northwind.id, (tx) => tx.submissions.openSheetsBefore('2026-12-01')),
    ).toHaveLength(0);

    const sheet = before[0];
    if (sheet === undefined) {
      throw new Error('no sheet');
    }
    const closed = await withTenant(northwind.id, (tx) =>
      tx.submissions.closeSheet(sheet.id, { note: 'fuel' }, sheet.revision, ENGINEER, 2),
    );
    expect(closed.outcome).toBe('written');
    if (closed.outcome === 'written') {
      expect(closed.submission.status).toBe('submitted');
      expect(closed.submission.missingAtClose).toBe(2);
      expect(closed.submission.submittedAt).not.toBeNull();
    }
  });

  it('lets several forms open the same sheet, and nothing else', async () => {
    const opener = async () =>
      withTenant(northwind.id, async (tx) => {
        const from = await tx.submissions.startDraft({
          formVersionId: plain.versionId,
          submittedBy: ENGINEER,
        });
        return from.id;
      });
    const [a, b] = [await opener(), await opener()];
    const target = sheetId(ENGINEER, '2026-12-01');
    await withTenant(northwind.id, async (tx) => {
      await tx.formActions.createLink({
        fromSubmissionId: a,
        toSubmissionId: target,
        formActionId: 'open_month',
        required: false,
      });
      await tx.formActions.createLink({
        fromSubmissionId: b,
        toSubmissionId: target,
        formActionId: 'open_month',
        required: false,
      });
    });

    const plainTarget = await opener();
    await withTenant(northwind.id, (tx) =>
      tx.formActions.createLink({
        fromSubmissionId: a,
        toSubmissionId: plainTarget,
        formActionId: 'next',
        required: false,
      }),
    );
    await expect(
      withTenant(northwind.id, (tx) =>
        tx.formActions.createLink({
          fromSubmissionId: b,
          toSubmissionId: plainTarget,
          formActionId: 'next',
          required: false,
        }),
      ),
    ).rejects.toThrow(/already opened by another form/u);
  });

  it('is never one of a job type’s forms', async () => {
    const jobType = await owner.query<{ id: string }>(
      `insert into job_types (tenant_id, code, name, created_by) values ($1, 'MAINT', 'Maintenance', $2) returning id`,
      [northwind.id, ADMIN],
    );
    await expect(
      owner.query(
        `insert into job_type_forms (tenant_id, job_type_id, form_id, required) values ($1, $2, $3, false)`,
        [northwind.id, jobType.rows[0]?.id, monthly.formId],
      ),
    ).rejects.toThrow(/never one of a job/u);
  });
});
