import { describe, expect, it } from 'vitest';
import { checkFormActions, fillActionText, planFormActions, type FormAction } from './actions.js';
import {
  answer,
  answered,
  compiled,
  definition,
  eq,
  field,
  fields,
  num,
  options,
  ne,
  page,
  section,
  text,
  times,
} from './test-support/builders.js';

const FOLLOW_UP = '0b8f8f7e-3c1a-4d2b-9e6f-1a2b3c4d5e6f';
const SELF = 'a1b2c3d4-e5f6-4a1b-8c2d-3e4f5a6b7c8d';

const trip = compiled(
  fields(
    field('decimal', 'km', { decimalPlaces: 1 }),
    field('decimal', 'mileage_total', {
      decimalPlaces: 3,
      calculation: times(answer('km'), num('2.125')),
    }),
    field('decimal', 'allowance_total', { decimalPlaces: 2 }),
    field('text', 'note'),
    field('radio', 'needs_handover', { options: options('yes', 'no') }),
  ),
);

const mileage: FormAction = {
  id: 'mileage',
  kind: 'expense_claim',
  when: answered('km'),
  category: 'Mileage',
  amount: { field: 'mileage_total' },
  description: { en: 'Mileage, {{job.reference}}', ar: 'بدل انتقال، {{job.reference}}' },
};
const allowance: FormAction = {
  id: 'allowance',
  kind: 'expense_claim',
  category: 'Allowance',
  amount: { field: 'allowance_total' },
  description: { en: 'Daily allowance' },
};
const handover: FormAction = {
  id: 'handover',
  kind: 'open_form',
  form: FOLLOW_UP,
  when: eq(answer('needs_handover'), text('yes')),
  required: false,
};

describe('checkFormActions', () => {
  it('accepts claims and a follow-up that read the form', () => {
    const result = checkFormActions([mileage, allowance, handover], trip, { formId: SELF });
    expect(result.ok).toBe(true);
  });

  it('accepts no actions', () => {
    expect(checkFormActions([], trip).ok).toBe(true);
  });

  it('refuses an unknown kind or key', () => {
    const result = checkFormActions([{ ...allowance, kind: 'webhook' }], trip);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.issues[0]?.code).toBe('invalid_actions');
    const extra = checkFormActions([{ ...allowance, rate: 3 }], trip);
    expect(!extra.ok && extra.issues[0]?.code).toBe('invalid_actions');
  });

  it('refuses more than ten actions', () => {
    const many = Array.from({ length: 11 }, (_, n) => ({ ...allowance, id: `a${String(n)}` }));
    expect(checkFormActions(many, trip).ok).toBe(false);
  });

  it('names each problem with its action', () => {
    const result = checkFormActions(
      [
        allowance,
        { ...allowance, amount: { field: 'note' } },
        { ...mileage, id: 'ghost', amount: { field: 'nowhere' } },
        { ...mileage, id: 'bad_text', description: { en: 'For {{customer.name}}' } },
        { ...handover, id: 'loop', form: SELF },
        { ...handover, id: 'bad_when', when: answer('km') },
      ],
      trip,
      { formId: SELF },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.map((issue) => [issue.code, issue.action])).toEqual([
      ['duplicate_action_id', 'allowance'],
      ['not_a_number', 'allowance'],
      ['unknown_field', 'ghost'],
      ['unknown_placeholder', 'bad_text'],
      ['opens_itself', 'loop'],
      ['invalid_condition', 'bad_when'],
    ]);
  });

  it('refuses an amount inside a repeating section', () => {
    const repeating = compiled(
      definition([
        page('p', [
          section('days', [field('decimal', 'day_amount', { decimalPlaces: 2 })], {
            repeat: { maxEntries: 5, entryLabel: { en: 'Day' } },
          }),
        ]),
      ]),
    );
    const result = checkFormActions([{ ...allowance, amount: { field: 'day_amount' } }], repeating);
    expect(!result.ok && result.issues[0]?.code).toBe('inside_repeat');
  });
});

describe('planFormActions', () => {
  const actions = [mileage, allowance, handover];

  it('works out each amount from the answers, calculations included, to piastres', () => {
    const plan = planFormActions(trip, actions, {
      km: '57.5',
      allowance_total: '150',
      needs_handover: 'yes',
    });
    expect(
      plan.map((step) => ({
        id: step.action.id,
        due: step.due,
        amount: 'amount' in step ? step.amount : undefined,
      })),
    ).toEqual([
      // 57.5 × 2.125 = 122.1875, rounded half away from zero.
      { id: 'mileage', due: true, amount: '122.19' },
      { id: 'allowance', due: true, amount: '150.00' },
      { id: 'handover', due: true, amount: undefined },
    ]);
  });

  it('skips a claim whose condition does not hold, or that has no amount', () => {
    const plan = planFormActions(trip, actions, { allowance_total: '0', needs_handover: 'no' });
    expect(plan).toEqual([
      { action: mileage, due: false, because: 'condition' },
      { action: allowance, due: false, because: 'no_amount' },
      { action: handover, due: false, because: 'condition' },
    ]);
  });

  it('treats an unknown condition as not holding', () => {
    const plan = planFormActions(trip, [handover], {});
    expect(plan[0]?.due).toBe(false);
  });

  it('rounds to the scale it is given', () => {
    const plan = planFormActions(trip, [mileage], { km: '1' }, { scale: 3 });
    expect(plan[0]).toMatchObject({ due: true, amount: '2.125' });
  });
});

describe('fillActionText', () => {
  it('fills placeholders in the chosen language, falling back to English', () => {
    const description = { en: 'Mileage, {{job.reference}}', ar: 'بدل انتقال، {{job.reference}}' };
    expect(fillActionText(description, 'ar', { 'job.reference': 'WO-000042' })).toBe(
      'بدل انتقال، WO-000042',
    );
    expect(fillActionText(description, 'fr', { 'job.reference': 'WO-000042' })).toBe(
      'Mileage, WO-000042',
    );
  });

  it('reads a missing value as nothing and closes the gap', () => {
    expect(fillActionText({ en: 'Trip {{job.reference}} done' }, 'en', {})).toBe('Trip done');
  });
});

// ---------------------------------------------------------------------------
// Expense lines
// ---------------------------------------------------------------------------

const RECEIPT = {
  mediaId: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b',
  contentType: 'image/jpeg',
  byteSize: 1200,
};

const daily = compiled(
  definition([
    page('page_1', [
      section('day', [field('date', 'day_date')]),
      section(
        'expenses',
        [
          field('dropdown', 'type', {
            options: [
              { value: 'fuel', label: { en: 'Fuel', ar: 'وقود' } },
              { value: 'meals', label: { en: 'Meals' } },
              { value: 'mileage', label: { en: ' Mileage ' } },
            ],
          }),
          field('decimal', 'amount', {
            decimalPlaces: 2,
            visibleWhen: ne(answer('type'), text('mileage')),
          }),
          field('decimal', 'km', {
            decimalPlaces: 1,
            visibleWhen: eq(answer('type'), text('mileage')),
          }),
          field('decimal', 'mileage_amount', {
            decimalPlaces: 3,
            visibleWhen: eq(answer('type'), text('mileage')),
            calculation: times(answer('km'), num('2.125')),
          }),
          field('date', 'spent_on'),
          field('photo', 'receipt'),
          field('text', 'note'),
          field('number', 'outside_count'),
        ],
        { repeat: { maxEntries: 20, entryLabel: { en: 'Expense' } } },
      ),
    ]),
  ]),
);

const lines: FormAction = {
  id: 'lines',
  kind: 'expense_lines',
  section: 'expenses',
  type: { field: 'type' },
  amount: { fields: ['amount', 'mileage_amount'] },
  date: { field: 'spent_on' },
  receipts: { field: 'receipt' },
  note: { field: 'note' },
  description: { en: '{{line.type}}: {{line.note}}' },
};

describe('expense lines', () => {
  it('accepts a section of lines', () => {
    expect(checkFormActions([lines], daily)).toEqual({ ok: true, actions: [lines] });
  });

  it('refuses a section that does not repeat, and questions outside the section', () => {
    const result = checkFormActions(
      [
        { ...lines, section: 'day' },
        { ...lines, id: 'other', date: { field: 'day_date' }, note: { field: 'missing' } },
      ],
      daily,
    );
    expect(result.ok).toBe(false);
    const codes = result.ok ? [] : result.issues.map((issue) => [issue.code, issue.path]);
    expect(codes).toEqual([
      ['not_repeatable', '[0].section'],
      ['not_in_section', '[1].date.field'],
      ['unknown_field', '[1].note.field'],
    ]);
  });

  it('refuses parts of the wrong kind and unknown placeholders', () => {
    const result = checkFormActions(
      [
        {
          ...lines,
          type: { field: 'note' },
          amount: { fields: ['note'] },
          receipts: { field: 'amount' },
          description: { en: '{{line.amount}}' },
        },
      ],
      daily,
    );
    const codes = result.ok ? [] : result.issues.map((issue) => issue.code);
    expect(codes).toEqual([
      'wrong_field_type',
      'not_a_number',
      'wrong_field_type',
      'unknown_placeholder',
    ]);
  });

  it('refuses two types with the same English label', () => {
    const form = compiled(
      definition([
        page('p', [
          section(
            'expenses',
            [
              field('radio', 'type', {
                options: [
                  { value: 'a', label: { en: 'Taxi' } },
                  { value: 'b', label: { en: 'taxi' } },
                ],
              }),
              field('decimal', 'amount', { decimalPlaces: 2 }),
            ],
            { repeat: { maxEntries: 5, entryLabel: { en: 'Line' } } },
          ),
        ]),
      ]),
    );
    const result = checkFormActions(
      [
        {
          ...lines,
          receipts: undefined,
          note: undefined,
          date: undefined,
          amount: { fields: ['amount'] },
        } as FormAction,
      ],
      form,
    );
    expect(result.ok ? [] : result.issues.map((issue) => issue.code)).toEqual([
      'duplicate_type_name',
    ]);
  });

  it('plans one line per whole entry', () => {
    const [step] = planFormActions(daily, [lines], {
      expenses: [
        {
          id: 'e1',
          values: {
            type: 'fuel',
            amount: '150.5',
            spent_on: '2026-12-01',
            receipt: [RECEIPT],
            note: ' tank ',
          },
        },
        { id: 'e2', values: { type: 'mileage', km: '10.5', amount: '999' } },
        { id: 'e3', values: { type: 'meals' } },
        { id: 'e4', values: { amount: '20' } },
        { id: 'e5', values: { type: 'meals', amount: '0' } },
      ],
    });
    expect(step).toMatchObject({
      due: true,
      lines: [
        {
          entryId: 'e1',
          type: { value: 'fuel', name: 'Fuel' },
          amount: '150.50',
          date: '2026-12-01',
          receipts: [RECEIPT],
          note: 'tank',
        },
        // The typed amount is hidden for mileage, so km × rate is the amount.
        {
          entryId: 'e2',
          type: { value: 'mileage', name: 'Mileage' },
          amount: '22.31',
          receipts: [],
        },
      ],
      skipped: [
        { entryId: 'e3', because: 'no_amount' },
        { entryId: 'e4', because: 'no_type' },
        { entryId: 'e5', because: 'no_amount' },
      ],
    });
  });

  it('ties a line to the job or customer picked for it, when one is (optional)', () => {
    const JOB = {
      id: '2b6f8c1d-3e4a-4b5c-9d6e-7f8091a2b3c4',
      label: 'WO-000123 · Chiller service',
    };
    const CUSTOMER = { id: '5c7d9e1f-2a3b-4c4d-8e5f-6a7b8c9d0e1f', label: 'Nile Towers' };
    const form = compiled(
      definition([
        page('p', [
          section(
            'expenses',
            [
              field('dropdown', 'type', {
                options: [{ value: 'fuel', label: { en: 'Fuel' } }],
              }),
              field('decimal', 'amount', { decimalPlaces: 2 }),
              field('job', 'for_job'),
              field('customer', 'for_customer'),
            ],
            { repeat: { maxEntries: 5, entryLabel: { en: 'Line' } } },
          ),
        ]),
      ]),
    );
    const action: FormAction = {
      id: 'lines',
      kind: 'expense_lines',
      section: 'expenses',
      type: { field: 'type' },
      amount: { fields: ['amount'] },
      job: { field: 'for_job' },
      customer: { field: 'for_customer' },
      description: { en: '{{line.type}}' },
    };
    expect(checkFormActions([action], form).ok).toBe(true);
    const wrong = checkFormActions([{ ...action, job: { field: 'for_customer' } }], form);
    expect(wrong.ok ? [] : wrong.issues.map((issue) => [issue.code, issue.path])).toEqual([
      ['wrong_field_type', '[0].job.field'],
    ]);

    const [step] = planFormActions(form, [action], {
      expenses: [
        { id: 'a', values: { type: 'fuel', amount: '10', for_job: JOB } },
        { id: 'b', values: { type: 'fuel', amount: '20', for_customer: CUSTOMER } },
        { id: 'c', values: { type: 'fuel', amount: '30' } },
      ],
    });
    const planned = step?.due === true && 'lines' in step ? step.lines : [];
    expect(planned.map((line) => [line.workOrderId, line.customerId])).toEqual([
      [JOB.id, undefined],
      [undefined, CUSTOMER.id],
      [undefined, undefined],
    ]);
  });

  it('is not due without lines or when its condition does not hold', () => {
    expect(planFormActions(daily, [lines], {})[0]).toMatchObject({
      due: false,
      because: 'no_lines',
    });
    expect(
      planFormActions(daily, [{ ...lines, when: answered('day_date') }], {
        expenses: [{ id: 'e1', values: { type: 'fuel', amount: '5' } }],
      })[0],
    ).toMatchObject({ due: false, because: 'condition' });
  });

  it('fills line placeholders', () => {
    expect(
      fillActionText({ en: '{{line.type}} — {{line.note}}' }, 'en', { 'line.type': 'Fuel' }),
    ).toBe('Fuel —');
  });
});
