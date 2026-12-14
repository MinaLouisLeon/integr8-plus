import { toTenantId } from '@integr8/core';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  connectAsOwner,
  createTenant,
  releaseTestDatabase,
  type TenantFixture,
  truncateAll,
  useTestDatabase,
  withUnprotectedRepositories,
} from './harness.js';

/**
 * Migration 0025: claims made per expense line and replaced when changed, and
 * months of claims that close. The database refuses a claim dated in a closed
 * month and any status change there but paying back, so a closed month's
 * figures hold whatever path wrote them.
 */

const CLAIMANT = '00000000-0000-4000-8000-00000000e901';
const APPROVER = '00000000-0000-4000-8000-00000000e902';

let owner: pg.Client;
let company: TenantFixture;
let categoryId: string;

const repos = <T>(fn: Parameters<typeof withUnprotectedRepositories<T>>[1]) =>
  withUnprotectedRepositories(toTenantId(company.id), fn);

async function claim(spentOn: string, extra: Record<string, string | null> = {}) {
  const { claim: made } = await repos((tx) =>
    tx.hrExpenses.submit({
      claimantId: CLAIMANT,
      categoryId,
      spentOn,
      amount: '50',
      currency: 'EGP',
      description: 'Taxi',
      ...extra,
    }),
  );
  return made;
}

beforeAll(async () => {
  useTestDatabase();
  await truncateAll();
  owner = await connectAsOwner();
  company = await createTenant('expense-months');
  await repos(async (tx) => {
    await tx.tenantUsers.create({
      userId: CLAIMANT,
      email: 'claimant@expense-months.example',
      displayName: 'Ed Engineer',
      role: 'engineer',
    });
    await tx.tenantUsers.create({
      userId: APPROVER,
      email: 'approver@expense-months.example',
      displayName: 'Ada Accountant',
      role: 'accountant',
    });
    const made = await tx.hrExpenses.createCategory({ name: 'Taxi', accountId: null }, APPROVER);
    if (made === 'name_taken') {
      throw new Error(made);
    }
    categoryId = made.id;
  });
});

afterAll(async () => {
  await owner.end();
  await releaseTestDatabase();
});

describe('closed months', () => {
  it('refuses a new claim and a decision in a closed month, and allows paying back', async () => {
    const waiting = await claim('2026-09-10');
    const approved = await repos((tx) =>
      tx.hrExpenses.approve(waiting.id, waiting.version, APPROVER, 'direct'),
    );
    const other = await claim('2026-09-20');
    await repos((tx) => tx.hrExpenses.reject(other.id, other.version, APPROVER, 'No receipt'));

    const closed = await repos(async (tx) => {
      await tx.expenseMonths.lock('2026-09-01');
      expect(await tx.hrExpenses.waitingInPeriod('2026-09-01', '2026-09-30')).toBe(0);
      return tx.expenseMonths.close('2026-09-01', APPROVER);
    });
    expect(closed?.closedAt).toBeInstanceOf(Date);
    expect(await repos((tx) => tx.expenseMonths.close('2026-09-01', APPROVER))).toBeUndefined();

    await expect(claim('2026-09-30')).rejects.toMatchObject({
      constraint: 'expense_month_closed',
    });
    // October is open.
    await expect(claim('2026-10-01')).resolves.toMatchObject({ status: 'submitted' });

    const paid = await repos((tx) =>
      tx.hrExpenses.pay(approved?.id ?? '', approved?.version ?? 0, APPROVER, 'cash', null),
    );
    expect(paid?.status).toBe('paid');
  });

  it('takes claims again once reopened, with the reason kept', async () => {
    const month = await repos((tx) => tx.expenseMonths.find('2026-09-01'));
    const reopened = await repos((tx) =>
      tx.expenseMonths.reopen('2026-09-01', month?.version ?? 0, APPROVER, 'A late receipt'),
    );
    expect(reopened).toMatchObject({ closedAt: null, reopenReason: 'A late receipt' });
    await expect(claim('2026-09-15')).resolves.toMatchObject({ status: 'submitted' });
  });

  it('refuses withdrawing a waiting claim once its month is closed', async () => {
    const waiting = await claim('2026-08-03');
    await owner.query(
      `insert into expense_months (tenant_id, month, closed_at, closed_by) values ($1, '2026-08-01', now(), $2)`,
      [company.id, APPROVER],
    );
    await expect(
      repos((tx) => tx.hrExpenses.withdraw(waiting.id, waiting.version)),
    ).rejects.toMatchObject({ constraint: 'expense_month_closed' });
  });

  it('keeps every export of a month, unchanged', async () => {
    const kept = await repos((tx) =>
      tx.expenseMonths.saveExport({
        month: '2026-09-01',
        madeBy: APPROVER,
        fileName: 'expenses-2026-09.xlsx',
        content: Buffer.from('not really a workbook'),
      }),
    );
    const file = await repos((tx) => tx.expenseMonths.exportFile(kept.id));
    expect(file?.content.toString()).toBe('not really a workbook');
    expect(file?.byteSize).toBe(21);
    await expect(
      owner.query(`update expense_month_exports set file_name = 'x.xlsx' where id = $1`, [kept.id]),
    ).rejects.toMatchObject({ constraint: 'expense_month_exports_frozen' });
  });
});

describe('claims made per line and replaced', () => {
  it('makes one claim per entry, and replaces a claim once', async () => {
    const submissionId = await repos(async (tx) => {
      const form = await tx.forms.createForm({ title: 'Daily expenses', createdBy: APPROVER });
      const draft = await tx.forms.createDraft({
        formId: form.id,
        definition: {
          schemaVersion: 1,
          title: { en: 'Daily expenses' },
          pages: [
            {
              id: 'page_1',
              sections: [
                { id: 'section_1', fields: [{ id: 'note', type: 'text', label: { en: 'Note' } }] },
              ],
            },
          ],
        },
        createdBy: APPROVER,
      });
      const published = await tx.forms.publishDraft(draft.id, APPROVER);
      if (published === undefined) {
        throw new Error('not published');
      }
      return (
        await tx.submissions.startDraft({ formVersionId: published.id, submittedBy: CLAIMANT })
      ).id;
    });

    // An entry names a submission's action.
    await expect(
      claim('2026-10-02', { formEntryId: 'e1', submissionId: null, formActionId: null }),
    ).rejects.toMatchObject({ constraint: 'hr_expense_claims_form_entry_shape' });

    const first = await claim('2026-10-02', {
      submissionId,
      formActionId: 'lines',
      formEntryId: 'e1',
    });
    await claim('2026-10-02', { submissionId, formActionId: 'lines', formEntryId: 'e2' });
    await expect(
      claim('2026-10-02', { submissionId, formActionId: 'lines', formEntryId: 'e1' }),
    ).rejects.toMatchObject({ constraint: 'hr_expense_claims_form_action_unique' });

    await repos((tx) => tx.hrExpenses.withdraw(first.id, first.version));
    const second = await claim('2026-10-03', {
      submissionId,
      formActionId: 'lines',
      formEntryId: 'e1',
      replacesClaimId: first.id,
    });
    expect(second.replacesClaimId).toBe(first.id);
    expect((await repos((tx) => tx.hrExpenses.replacementOf(first.id)))?.id).toBe(second.id);
    await expect(
      claim('2026-10-04', {
        submissionId,
        formActionId: 'lines',
        formEntryId: 'e1',
        replacesClaimId: first.id,
      }),
    ).rejects.toMatchObject({ constraint: 'hr_expense_claims_replaced_once' });
  });

  it('lists a period by claimant, day and number', async () => {
    const listed = await repos((tx) => tx.hrExpenses.forPeriod('2026-10-01', '2026-10-31'));
    expect(listed.map((item) => item.spentOn)).toEqual(
      [...listed.map((item) => item.spentOn)].sort(),
    );
    const page = await repos((tx) =>
      tx.hrExpenses.list({ from: '2026-10-03', to: '2026-10-03', limit: 50 }),
    );
    expect(page.items.every((item) => item.spentOn === '2026-10-03')).toBe(true);
  });
});
