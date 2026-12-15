import { randomBytes } from 'node:crypto';
import { monthlySheetId } from '@integr8/core';
import { describe, expect, it } from 'vitest';
import { monthlyForms, saveMonthlyForms } from './monthly.js';
import { applySnapshot } from './snapshot.js';
import { formDetail, me } from './testing/fixtures.js';
import { openTestDatabase } from './testing/node-driver.js';
import {
  applyPushResults,
  type ChangeContext,
  LocalChangeError,
  recordAnswers,
  recordSheetStarted,
  selectBatch,
  takeTheirs,
} from './sync/outbox.js';

const NOW = new Date('2026-12-31T21:30:00.000Z'); // 23:30 on the 31st in Cairo
const random = (length: number) => new Uint8Array(randomBytes(length));

/** A phone holding one monthly form, in Cairo time. */
async function phone() {
  const { db } = await openTestDatabase();
  const form = formDetail();
  form.form.period = 'month';
  const who = me();
  await db.write(['work_orders', 'forms', 'form_versions', 'meta'], async (sql) => {
    await applySnapshot(sql, { me: who, workOrders: [], customers: [], forms: [form] }, NOW);
    await saveMonthlyForms(sql, 'Africa/Cairo', [form.form.id]);
  });
  const clock = { current: NOW, now: () => clock.current };
  const context: ChangeContext = { db, clock, random };
  return { db, clock, context, form, who };
}

describe('a monthly sheet on the phone', () => {
  it('is started under the id every device works out, for the company’s month', async () => {
    const { db, context, form, who } = await phone();
    const listed = await db.read((sql) => monthlyForms(sql, NOW));
    expect(listed).toEqual([
      expect.objectContaining({ formId: form.form.id, periodStart: '2026-12-01', sheet: null }),
    ]);

    const started = await recordSheetStarted(context, {
      formId: form.form.id,
      formVersionId: form.live!.id,
    });
    expect(started.submissionId).toBe(
      monthlySheetId({
        tenantId: who.tenantId,
        formId: form.form.id,
        userId: who.userId,
        periodStart: '2026-12-01',
      }),
    );
    const batch = await db.read((sql) => selectBatch(sql, NOW));
    expect(batch.mutations[0]).toMatchObject({
      kind: 'submission.start',
      payload: { workOrderId: null, periodStart: '2026-12-01' },
    });

    // Opened again: the same sheet, nothing new queued.
    const again = await recordSheetStarted(context, {
      formId: form.form.id,
      formVersionId: form.live!.id,
    });
    expect(again).toEqual({ mutationId: null, submissionId: started.submissionId });

    await recordAnswers(context, {
      submissionId: started.submissionId,
      answers: { days: [{ id: 'a', values: { amount: '5' } }] },
    });
    const after = await db.read((sql) => monthlyForms(sql, NOW));
    expect(after[0]?.sheet).toMatchObject({ status: 'draft', entries: 1 });
  });

  it('takes in the entries the server already had when it is started', async () => {
    const { db, context, form } = await phone();
    const { submissionId } = await recordSheetStarted(context, {
      formId: form.form.id,
      formVersionId: form.live!.id,
    });
    await db.write(['submissions'], (sql) =>
      sql.run('update submissions set answers = ? where id = ?', [
        JSON.stringify({ days: [{ id: 'mine', values: { amount: '1' } }] }),
        submissionId,
      ]),
    );
    await db.write(['outbox', 'submissions', 'meta', 'work_orders'], async (sql) => {
      const { rows } = await selectBatch(sql, NOW);
      await applyPushResults(
        sql,
        rows.slice(0, 1),
        [
          {
            id: rows[0]!.id,
            outcome: 'applied',
            replayed: false,
            alreadyApplied: true,
            revision: 3,
            answers: { days: [{ id: 'desktop', values: { amount: '2' } }] },
          },
        ],
        NOW,
      );
    });
    const stored = await db.read((sql) =>
      sql.get<{ answers: string }>('select answers from submissions where id = ?', [submissionId]),
    );
    const ids = (JSON.parse(stored!.answers) as { days: { id: string }[] }).days.map(
      (day) => day.id,
    );
    expect(ids.sort()).toEqual(['desktop', 'mine']);
  });

  it('is refused once this month’s sheet is sent', async () => {
    const { db, context, form } = await phone();
    const { submissionId } = await recordSheetStarted(context, {
      formId: form.form.id,
      formVersionId: form.live!.id,
    });
    await db.write(['submissions'], (sql) =>
      sql.run(`update submissions set status = 'submitted' where id = ?`, [submissionId]),
    );
    await expect(
      recordSheetStarted(context, { formId: form.form.id, formVersionId: form.live!.id }),
    ).rejects.toBeInstanceOf(LocalChangeError);
  });
});

describe('merging a repeating section changed on two devices', () => {
  const entry = (id: string, amount: string) => ({ id, values: { amount } });

  it('keeps entries added on each side and drops one removed on one side', () => {
    const base = { days: [entry('a', '1'), entry('b', '2')] };
    const mine = { days: [entry('a', '1'), entry('c', '3')] };
    const theirs = { days: [entry('a', '9'), entry('b', '2'), entry('d', '4')] };
    expect(takeTheirs(base, mine, theirs)).toEqual({
      days: [entry('a', '9'), entry('d', '4'), entry('c', '3')],
    });
  });
});
