import { type Actor, day, type DemoContext, monthStart } from '../context.js';

/**
 * The daily expense form (0025): a form whose repeating section of expense
 * lines becomes one claim per line, then a month of lines from the engineers.
 * Last month's are all decided (most approved together, one rejected, one
 * approved at a corrected amount) and the month is closed, which keeps its
 * Excel file; this month's wait, one of them changed by its engineer.
 *
 * Runs after the HR section, whose categories the form's types match by name
 * ("Mileage" is new, and publishing makes it). The receipt is optional here,
 * as the seeder cannot upload photos; a real company's form would require it
 * for everything but mileage (see Forms for AI's `daily_expenses` example).
 *
 * Adds to refs:
 *   forms.dailyExpenses   the form's id
 */

const t = (en: string, ar: string) => ({ en, ar });
const isType = (value: string, operator: 'eq' | 'ne') => ({
  kind: 'compare',
  operator,
  left: { kind: 'answer', field: 'type' },
  right: { kind: 'text', value },
});

const DEFINITION = {
  schemaVersion: 2,
  title: t('Daily expenses', 'المصروفات اليومية'),
  pages: [
    {
      id: 'expenses',
      title: t('Expenses', 'المصروفات'),
      sections: [
        {
          id: 'lines',
          title: t('What did you spend?', 'ما الذي صرفته؟'),
          repeat: { minEntries: 1, maxEntries: 30, entryLabel: t('Expense', 'مصروف') },
          fields: [
            {
              id: 'type',
              type: 'dropdown',
              label: t('Type', 'النوع'),
              required: true,
              options: [
                { value: 'fuel', label: t('Fuel', 'وقود') },
                { value: 'meals', label: t('Meals', 'وجبات') },
                { value: 'parking', label: t('Parking & tolls', 'انتظار ورسوم طرق') },
                { value: 'parts', label: t('Tools & small parts', 'أدوات وقطع صغيرة') },
                { value: 'mileage', label: t('Mileage', 'بدل انتقال') },
              ],
            },
            { id: 'spent_on', type: 'date', label: t('Date', 'التاريخ'), required: true },
            {
              id: 'amount',
              type: 'decimal',
              label: t('Amount', 'المبلغ'),
              unit: 'EGP',
              decimalPlaces: 2,
              visibleWhen: isType('mileage', 'ne'),
              requiredWhen: isType('mileage', 'ne'),
            },
            {
              id: 'km',
              type: 'decimal',
              label: t('Kilometres', 'الكيلومترات'),
              unit: 'km',
              decimalPlaces: 1,
              visibleWhen: isType('mileage', 'eq'),
              requiredWhen: isType('mileage', 'eq'),
            },
            {
              id: 'mileage_amount',
              type: 'decimal',
              label: t('Mileage amount', 'مبلغ الانتقال'),
              unit: 'EGP',
              decimalPlaces: 2,
              visibleWhen: isType('mileage', 'eq'),
              calculation: {
                kind: 'arithmetic',
                operator: 'multiply',
                left: { kind: 'answer', field: 'km' },
                // The company's own rate, from Company settings.
                right: { kind: 'company_value', name: 'km_rate' },
              },
            },
            {
              id: 'receipt',
              type: 'photo',
              label: t('Receipt', 'الإيصال'),
              visibleWhen: isType('mileage', 'ne'),
            },
            { id: 'note', type: 'text', label: t('Note', 'ملاحظة') },
          ],
        },
      ],
    },
  ],
};

const ACTIONS = [
  {
    id: 'lines',
    kind: 'expense_lines',
    section: 'lines',
    type: { field: 'type' },
    amount: { fields: ['amount', 'mileage_amount'] },
    date: { field: 'spent_on' },
    receipts: { field: 'receipt' },
    note: { field: 'note' },
    description: t('{{line.type}}: {{line.note}}', '{{line.type}}: {{line.note}}'),
  },
];

interface Line {
  type: 'fuel' | 'meals' | 'parking' | 'parts' | 'mileage';
  /** The amount, or the kilometres for mileage. */
  value: string;
  note: string;
}

/** Each engineer's week, by the day of last month it was spent. */
const LAST_MONTH: readonly { who: Actor; days: readonly [number, Line][] }[] = [
  {
    who: 'engineer1',
    days: [
      [3, { type: 'fuel', value: '420.00', note: 'Heliopolis and Nasr City visits' }],
      [3, { type: 'parking', value: '40.00', note: 'City Stars car park' }],
      [5, { type: 'mileage', value: '86', note: 'Own car to the 6th of October site' }],
      [9, { type: 'meals', value: '120.00', note: 'Lunch on the long PPM day' }],
      [12, { type: 'fuel', value: '380.00', note: 'New Cairo visits' }],
    ],
  },
  {
    who: 'engineer2',
    days: [
      [4, { type: 'parts', value: '260.00', note: 'Capacitor bought on site' }],
      [6, { type: 'fuel', value: '350.00', note: 'Maadi and Zamalek' }],
      [10, { type: 'meals', value: '310.00', note: 'Dinner for the night call-out crew' }],
      [16, { type: 'mileage', value: '142', note: 'Own car to Ain Sokhna' }],
    ],
  },
  {
    who: 'engineer3',
    days: [
      [7, { type: 'parking', value: '25.00', note: 'Downtown parking' }],
      [11, { type: 'fuel', value: '300.00', note: 'Sheikh Zayed visits' }],
      [18, { type: 'parts', value: '95.00', note: 'Cable ties and tape' }],
    ],
  },
];

/** This month's, all spent today so they stay in this month whatever the date. */
const THIS_MONTH: readonly { who: Actor; lines: readonly Line[] }[] = [
  {
    who: 'engineer1',
    lines: [
      { type: 'fuel', value: '400.00', note: 'Heliopolis visits' },
      { type: 'parking', value: '30.00', note: 'Korba parking' },
    ],
  },
  {
    who: 'engineer2',
    lines: [
      { type: 'mileage', value: '64', note: 'Own car to Obour' },
      { type: 'meals', value: '95.00', note: 'Lunch with the client’s facilities team' },
    ],
  },
];

interface Submitted {
  formActions: {
    results: { actionId: string; lines: { entryId: string; claimId: string }[] }[];
  };
}
interface Claim {
  id: string;
  version: number;
  amount: string;
  description: string;
  spentOn: string;
  category: { id: string };
}

function values(line: Line, spentOn: string): Record<string, unknown> {
  return {
    type: line.type,
    spent_on: spentOn,
    note: line.note,
    ...(line.type === 'mileage' ? { km: line.value } : { amount: line.value }),
  };
}

export async function seedDailyExpenses(ctx: DemoContext): Promise<void> {
  // 0. The company pays 2.50 a kilometre; the form reads the rate from its settings.
  await ctx.call('owner', 'PATCH', '/v1/settings', { kmRate: '2.5' });

  // 1. The form, written by staff, with its expense lines; engineers fill it.
  const created = await ctx.call<{ form: { id: string } }>('staff', 'POST', '/v1/forms', {
    title: 'Daily expenses',
  });
  const formId = created.form.id;
  const opened = await ctx.call<{ draft: { revision: number } | null }>(
    'staff',
    'GET',
    `/v1/forms/${formId}`,
  );
  const saved = await ctx.call<{ revision: number }>('staff', 'PUT', `/v1/forms/${formId}/draft`, {
    definition: DEFINITION,
    expectedRevision: opened.draft?.revision ?? null,
  });
  const withActions = await ctx.call<{ revision: number }>(
    'staff',
    'PUT',
    `/v1/forms/${formId}/draft/actions`,
    { actions: ACTIONS, expectedRevision: saved.revision },
  );
  await ctx.call('staff', 'POST', `/v1/forms/${formId}/draft/publish`, {
    expectedRevision: withActions.revision,
    changeNote: 'First version',
  });
  await ctx.attempt('staff', 'PATCH', `/v1/forms/${formId}`, {
    fillRoles: ['owner', 'admin', 'dispatcher', 'engineer'],
  });
  ctx.refs.forms = {
    ...(ctx.refs.forms as Record<string, string> | undefined),
    dailyExpenses: formId,
  };

  const submit = async (who: Actor, entries: { values: Record<string, unknown> }[]) => {
    const draft = await ctx.call<{ submission: { id: string; revision: number } }>(
      who,
      'POST',
      '/v1/submissions',
      { formId },
    );
    const done = await ctx.call<Submitted>(
      who,
      'POST',
      `/v1/submissions/${draft.submission.id}/submit`,
      {
        answers: {
          lines: entries.map((entry, index) => ({ id: `line_${String(index + 1)}`, ...entry })),
        },
        expectedRevision: draft.submission.revision,
      },
    );
    return (
      done.formActions.results.find((result) => result.actionId === 'lines')?.lines ?? []
    ).map((line) => line.claimId);
  };
  const claim = (id: string) => ctx.call<Claim>('accounts', 'GET', `/v1/expenses/${id}`);

  // 2. Last month: one submission per engineer, a line per expense.
  const lastMonth = monthStart(-1).slice(0, 7);
  const lastMonthIds: string[] = [];
  for (const week of LAST_MONTH) {
    lastMonthIds.push(
      ...(await submit(
        week.who,
        week.days.map(([date, line]) => ({
          values: values(line, `${lastMonth}-${String(date).padStart(2, '0')}`),
        })),
      )),
    );
  }

  // The accountant decides them: one rejected, one approved at less than
  // claimed, the rest approved together.
  const decided = await Promise.all(lastMonthIds.map(claim));
  const dinner = decided.find((item) => item.description.includes('night call-out'));
  const capacitor = decided.find((item) => item.description.includes('Capacitor'));
  if (dinner !== undefined) {
    await ctx.call('accounts', 'POST', '/v1/expenses/reject', {
      claims: [{ claimId: dinner.id, expectedVersion: dinner.version }],
      reason: 'Night call-outs are covered by the call-out allowance.',
    });
  }
  if (capacitor !== undefined) {
    await ctx.call('accounts', 'POST', `/v1/expenses/${capacitor.id}/approve`, {
      expectedVersion: capacitor.version,
      settleVia: 'direct',
      approvedAmount: '210.00',
      amountNote: 'The receipt shows 210.00; 50.00 was the old part kept by the customer.',
    });
  }
  const rest = decided.filter((item) => item !== dinner && item !== capacitor);
  await ctx.call('accounts', 'POST', '/v1/expenses/approve', {
    claims: rest.map((item) => ({ claimId: item.id, expectedVersion: item.version })),
    settleVia: 'direct',
  });

  // Closed, which keeps the month's Excel file. Another section's claim still
  // waiting in that month (early in a month, the HR section's recent ones may
  // be) leaves it open rather than failing the seed.
  const closed = await ctx.attempt<{ closed: boolean }>(
    'accounts',
    'POST',
    `/v1/expenses/months/${lastMonth}/close`,
  );
  if (closed === undefined) {
    ctx.warn(
      `Expense month ${lastMonth} was left open: another claim in it still waits for a decision.`,
    );
  }

  // 3. This month: waiting lines, one changed by its engineer (a typo in the amount).
  const today = day(0);
  const waiting: string[] = [];
  for (const entry of THIS_MONTH) {
    waiting.push(
      ...(await submit(
        entry.who,
        entry.lines.map((line) => ({ values: values(line, today) })),
      )),
    );
  }
  const typo = (await Promise.all(waiting.map(claim))).find((item) =>
    item.description.includes('Korba'),
  );
  if (typo !== undefined) {
    await ctx.call('engineer1', 'POST', `/v1/expenses/${typo.id}/revise`, {
      expectedVersion: typo.version,
      categoryId: typo.category.id,
      spentOn: typo.spentOn,
      amount: '35.00',
      description: typo.description,
    });
  }

  ctx.log(
    `Daily expense form published; ${String(lastMonthIds.length)} lines last month (${closed === undefined ? 'left open' : 'closed'}), ${String(waiting.length)} waiting this month`,
  );
}
