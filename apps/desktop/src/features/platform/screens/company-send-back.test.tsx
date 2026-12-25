// @vitest-environment jsdom
import { ApiRequestError } from '@integr8/api-client';
import { createI18n, I18nextProvider } from '@integr8/i18n';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SendBackPanel } from './company-send-back';

/**
 * Sending a test twin's setup back (P44, D5): the panel shows what would
 * change in the real company before anything does, and stays away on a
 * company that is not a twin.
 */

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn() }));
vi.mock('~/features/platform/session', () => ({ platformClient: () => api }));

const TWIN = '00000000-0000-4000-8000-000000000001';
interface Changes {
  settings: string[];
  modules: { key: string; enabled: boolean }[];
  roles: { added: string[]; updated: string[]; skipped: string[] };
  qualificationTypes: string[];
  jobTypes: { added: string[]; updated: string[] };
  deadlineRules: boolean;
  expenseCategories: string[];
  ledgerAccounts: string[];
  forms: { added: string[]; drafted: string[] };
  documentTemplates: string[];
  droppedActions: number;
}
const none: Changes = {
  settings: [],
  modules: [],
  roles: { added: [], updated: [], skipped: [] },
  qualificationTypes: [],
  jobTypes: { added: [], updated: [] },
  deadlineRules: false,
  expenseCategories: [],
  ledgerAccounts: [],
  forms: { added: [], drafted: [] },
  documentTemplates: [],
  droppedActions: 0,
};
const answer = (changes: Partial<Changes>, applied = false) => ({
  data: {
    twin: { id: TWIN, slug: 'acme-twin', name: 'Acme (test twin)' },
    source: { id: '00000000-0000-4000-8000-000000000002', slug: 'acme', name: 'Acme' },
    applied,
    changes: { ...none, ...changes },
    storageProblem: null,
  },
});

afterEach(() => {
  cleanup();
  api.GET.mockReset();
  api.POST.mockReset();
});

function show() {
  render(
    <I18nextProvider i18n={createI18n({ locale: 'en' })}>
      <QueryClientProvider client={new QueryClient()}>
        <SendBackPanel tenantId={TWIN} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
}

describe('Send the setup back', () => {
  it('lists what would change, then sends it with a reason', async () => {
    api.GET.mockResolvedValue(
      answer({
        settings: ['brandColour'],
        modules: [{ key: 'hr', enabled: true }],
        roles: { added: ['Night dispatcher'], updated: [], skipped: [] },
        forms: { added: ['Roof check'], drafted: ['Site survey'] },
      }),
    );
    api.POST.mockResolvedValue(answer({}, true));
    show();

    expect(await screen.findByText('To Acme (acme):')).toBeTruthy();
    expect(screen.getByText('Settings: brandColour')).toBeTruthy();
    expect(screen.getByText('Modules: hr on')).toBeTruthy();
    expect(screen.getByText('New company roles: Night dispatcher')).toBeTruthy();
    expect(screen.getByText('New forms, as drafts: Roof check')).toBeTruthy();
    expect(screen.getByText('New drafts of forms it has: Site survey')).toBeTruthy();

    const send = screen.getByRole('button', { name: 'Send the setup back' });
    expect((send as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Reason (what is being sent back)', { exact: false }), {
      target: { value: 'Forms ready' },
    });
    fireEvent.click(send);
    await waitFor(() => expect(api.POST).toHaveBeenCalled());
    expect(api.POST.mock.calls[0]).toEqual([
      '/v1/platform/companies/{tenantId}/test-twin/send-back',
      { params: { path: { tenantId: TWIN } }, body: { reason: 'Forms ready' } },
    ]);
    expect(await screen.findByText('Sent to Acme.')).toBeTruthy();
  });

  it('says there is nothing to send when the real company has it all', async () => {
    api.GET.mockResolvedValue(answer({}));
    show();
    expect(
      await screen.findByText('Nothing to send: the real company already has this setup.'),
    ).toBeTruthy();
  });

  it('stays away on a company that is not a twin', async () => {
    api.GET.mockRejectedValue(new ApiRequestError(409, 'not_a_twin', 'Not a twin', 'req'));
    show();
    await waitFor(() => expect(api.GET).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText('Send the setup back')).toBeNull());
  });
});
