// @vitest-environment jsdom
import { compileDefinition, type FormDefinition } from '@integr8/form-engine';
import { createI18n, I18nextProvider } from '@integr8/i18n';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActionsPanel } from './actions-panel';

/**
 * The builder's Actions tab (the daily expense form): expense lines made from
 * a repeating section, checked with the engine's rules, saved on the draft's
 * revision, and every other action kept as it was.
 */

const api = vi.hoisted(() => ({ PUT: vi.fn(), GET: vi.fn() }));
vi.mock('~/lib/session', () => ({ session: () => ({ client: api }) }));

afterEach(() => {
  cleanup();
  api.PUT.mockReset();
  api.GET.mockReset();
});

const NEXT_FORM_ID = '0b8f8f7e-3c1a-4d2b-9e6f-1a2b3c4d5e6f';

/** What the panel reads: the company's forms and expense categories. */
function answerReads() {
  api.GET.mockImplementation((path: string) =>
    Promise.resolve({
      data:
        path === '/v1/forms'
          ? {
              items: [
                { id: FORM_ID, title: 'Daily expenses', latestVersionNumber: 1 },
                { id: NEXT_FORM_ID, title: 'Site survey', latestVersionNumber: 2 },
                {
                  id: 'c1d2e3f4-0000-4000-8000-000000000001',
                  title: 'Draft only',
                  latestVersionNumber: null,
                },
              ],
            }
          : { items: [{ id: 'cat-1', name: 'Travel' }] },
    }),
  );
}

const FORM_ID = '0b5f3c2e-8f4d-4a1b-9c3e-2d7f6a5b4c3d';

const definition: FormDefinition = {
  schemaVersion: 1,
  title: { en: 'Daily expenses' },
  pages: [
    {
      id: 'page_1',
      title: { en: 'Expenses' },
      sections: [
        {
          id: 'expenses',
          title: { en: 'Expenses' },
          repeat: { maxEntries: 20, entryLabel: { en: 'Expense' } },
          fields: [
            {
              id: 'type',
              type: 'dropdown',
              label: { en: 'Type' },
              required: true,
              options: [
                { value: 'fuel', label: { en: 'Fuel', ar: 'وقود' } },
                { value: 'meals', label: { en: 'Meals' } },
              ],
            },
            { id: 'amount', type: 'decimal', label: { en: 'Amount' }, decimalPlaces: 2 },
            { id: 'spent_on', type: 'date', label: { en: 'Date' } },
            { id: 'receipt', type: 'photo', label: { en: 'Receipt' } },
            { id: 'note', type: 'text', label: { en: 'Note' } },
          ],
        },
      ],
    },
  ],
};

const compiled = compileDefinition(definition);
if (!compiled.ok) {
  throw new Error(JSON.stringify(compiled.issues));
}
const form = compiled.form;

const other = {
  id: 'follow',
  kind: 'open_form',
  form: NEXT_FORM_ID,
  required: false,
};

function panel(props: Partial<Parameters<typeof ActionsPanel>[0]> = {}) {
  answerReads();
  const onSaved = vi.fn();
  const flush = vi.fn(() => Promise.resolve<number | null>(7));
  render(
    <I18nextProvider i18n={createI18n({ locale: 'en' })}>
      <QueryClientProvider client={new QueryClient()}>
        <ActionsPanel
          formId={FORM_ID}
          definition={definition}
          form={form}
          actions={[]}
          locale="en"
          readOnly={false}
          flush={flush}
          onSaved={onSaved}
          {...props}
        />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  return { onSaved, flush };
}

describe('ActionsPanel', () => {
  it('adds expense lines from the repeating section and saves them on the draft revision', async () => {
    const { onSaved, flush } = panel({ actions: [other] });
    // The follow-up is shown in its own editor, not counted as an "other" action.
    expect(screen.queryByText(/other action/i)).toBeNull();
    expect(await screen.findByRole('option', { name: 'Site survey' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Add expense lines' }));
    // The first guess: the dropdown as the type, the one amount, the date, receipt and note.
    expect(screen.getByRole('checkbox', { name: 'Amount' })).toHaveProperty('checked', true);
    expect(screen.getByText('Fuel')).toBeTruthy();
    expect(screen.getByText('Meals')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();

    api.PUT.mockResolvedValueOnce({ data: { revision: 8 } });
    fireEvent.click(screen.getByRole('button', { name: 'Save actions' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(flush).toHaveBeenCalled();
    const [path, request] = api.PUT.mock.calls[0] as [
      string,
      { body: { actions: unknown[]; expectedRevision: number } },
    ];
    expect(path).toBe('/v1/forms/{formId}/draft/actions');
    expect(request.body.expectedRevision).toBe(7);
    expect(request.body.actions).toEqual([
      other,
      {
        id: 'lines',
        kind: 'expense_lines',
        section: 'expenses',
        type: { field: 'type' },
        amount: { fields: ['amount'] },
        date: { field: 'spent_on' },
        receipts: { field: 'receipt' },
        note: { field: 'note' },
        description: { en: '{{line.type}}: {{line.note}}', ar: '{{line.type}}: {{line.note}}' },
      },
    ]);
    expect(onSaved).toHaveBeenCalledWith(request.body.actions, 8);
  });

  it('shows the engine’s issues and will not save lines with no amount', () => {
    panel();
    fireEvent.click(screen.getByRole('button', { name: 'Add expense lines' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Amount' }));
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Save actions' })).toHaveProperty('disabled', true);
  });

  it('says a repeating section is needed when the form has none', () => {
    panel({ definition: { ...definition, pages: [] }, form: null });
    expect(screen.getByRole('button', { name: 'Add expense lines' })).toHaveProperty(
      'disabled',
      true,
    );
  });

  it('only reads in a version that cannot be edited', () => {
    panel({ readOnly: true });
    expect(screen.queryByRole('button', { name: 'Add expense lines' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save actions' })).toBeNull();
  });

  it('adds a single expense claim from an amount outside the repeating section', async () => {
    const withTotal: FormDefinition = {
      ...definition,
      pages: [
        {
          ...definition.pages[0]!,
          sections: [
            ...definition.pages[0]!.sections,
            {
              id: 'trip',
              title: { en: 'Trip' },
              fields: [
                { id: 'total', type: 'decimal', label: { en: 'Trip total' }, decimalPlaces: 2 },
              ],
            },
          ],
        },
      ],
    };
    const compiledTotal = compileDefinition(withTotal);
    if (!compiledTotal.ok) {
      throw new Error(JSON.stringify(compiledTotal.issues));
    }
    const { onSaved } = panel({ definition: withTotal, form: compiledTotal.form });

    fireEvent.click(screen.getByRole('button', { name: 'Add an expense claim' }));
    // A claim needs a category before it can be saved.
    expect(screen.getByRole('button', { name: 'Save actions' })).toHaveProperty('disabled', true);
    fireEvent.change(screen.getByLabelText('Expense category'), { target: { value: 'Travel' } });
    expect(screen.queryByRole('alert')).toBeNull();

    api.PUT.mockResolvedValueOnce({ data: { revision: 8 } });
    fireEvent.click(screen.getByRole('button', { name: 'Save actions' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const [, request] = api.PUT.mock.calls[0] as [string, { body: { actions: unknown[] } }];
    expect(request.body.actions).toEqual([
      {
        id: 'claim',
        kind: 'expense_claim',
        category: 'Travel',
        amount: { field: 'total' },
        description: { en: '{{form.title}} {{job.reference}}' },
      },
    ]);
  });

  it('adds a next form, never this one, and keeps a condition made with the AI tools', async () => {
    const when = { kind: 'boolean', value: true };
    const { onSaved } = panel({ actions: [{ ...other, when }] });
    expect(screen.getByText(/condition holds/)).toBeTruthy();
    await screen.findByRole('option', { name: 'Site survey' });
    // The form being built is not offered, and a draft-only form says so.
    expect(screen.queryByRole('option', { name: 'Daily expenses' })).toBeNull();
    expect(screen.getAllByRole('option', { name: 'Draft only (not published yet)' }).length).toBe(
      1,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Add a next form' }));
    fireEvent.click(screen.getAllByRole('checkbox', { name: /Remind them to fill it/ })[1]!);

    api.PUT.mockResolvedValueOnce({ data: { revision: 8 } });
    fireEvent.click(screen.getByRole('button', { name: 'Save actions' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const [, request] = api.PUT.mock.calls[0] as [string, { body: { actions: unknown[] } }];
    expect(request.body.actions).toEqual([
      { ...other, when },
      { id: 'next_form', kind: 'open_form', form: NEXT_FORM_ID, required: true },
    ]);
  });
});
