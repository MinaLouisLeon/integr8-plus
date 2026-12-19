// @vitest-environment jsdom
import { createI18n, I18nextProvider } from '@integr8/i18n';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionIssueList } from './action-issues';

/**
 * A claim for an expense category the company does not have (P40, decision
 * 4): staff create it, or have the claim use one the company has.
 */

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn() }));
vi.mock('~/lib/session', () => ({ session: () => ({ client: api }) }));

const FORM = '00000000-0000-4000-8000-000000000001';
const actions = [
  {
    id: 'trip',
    kind: 'expense_claim',
    category: 'Fuel',
    amount: { field: 'litres' },
  },
];
const issues = [
  {
    code: 'unknown_category',
    message: 'The company has no expense category called "Fuel" in use.',
    path: '[0].category',
    action: 'trip',
  },
];

beforeEach(() => {
  api.GET.mockResolvedValue({
    data: { items: [{ id: 'c1', name: 'Travel', accountId: null, archivedAt: null, version: 1 }] },
  });
  api.POST.mockResolvedValue({ data: {} });
  api.PUT.mockResolvedValue({ data: { revision: 8 } });
});

afterEach(() => {
  cleanup();
  api.GET.mockReset();
  api.POST.mockReset();
  api.PUT.mockReset();
});

function show(onSaved = vi.fn(), onFixed = vi.fn()) {
  render(
    <I18nextProvider i18n={createI18n({ locale: 'en' })}>
      <QueryClientProvider client={new QueryClient()}>
        <ActionIssueList
          formId={FORM}
          issues={issues}
          actions={actions}
          readOnly={false}
          flush={() => Promise.resolve(7)}
          onSaved={onSaved}
          onFixed={onFixed}
        />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  return { onSaved, onFixed };
}

describe('a claim for a category the company lacks', () => {
  it('names the category and creates it', async () => {
    const { onFixed } = show();
    expect(screen.getByText(/A claim it makes is for “Fuel”/u)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Create “Fuel”' }));
    await waitFor(() => expect(onFixed).toHaveBeenCalled());
    expect(api.POST).toHaveBeenCalledWith('/v1/expenses/categories', { body: { name: 'Fuel' } });
  });

  it('or has the claim use a category the company has', async () => {
    const { onSaved, onFixed } = show();
    const pick = screen.getByLabelText('An expense category the company has');
    await screen.findByRole('option', { name: 'Travel' });
    fireEvent.change(pick, { target: { value: 'Travel' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use this one' }));
    await waitFor(() => expect(onFixed).toHaveBeenCalled());
    const next = [{ ...actions[0], category: 'Travel' }];
    expect(api.PUT).toHaveBeenCalledWith('/v1/forms/{formId}/draft/actions', {
      params: { path: { formId: FORM } },
      body: { actions: next, expectedRevision: 7 },
    });
    expect(onSaved).toHaveBeenCalledWith(next, 8);
  });
});
