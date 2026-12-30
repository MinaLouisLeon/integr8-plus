// @vitest-environment jsdom
import { createI18n, I18nextProvider } from '@integr8/i18n';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DemoPanel } from './company-demo';

/**
 * A company's demo on its staff page (0031): passwords stay on screen when the
 * company turns from setup to demo, and ending it names what goes and needs
 * the short name typed.
 */

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PATCH: vi.fn() }));
vi.mock('~/features/platform/session', () => ({ platformClient: () => api }));

const tenantId = '11111111-1111-4111-8111-111111111111';
const owner = {
  userId: '22222222-2222-4222-8222-222222222222',
  email: 'owner@acme.example.com',
  displayName: 'Demo Owner',
  role: 'owner',
  companyRole: null,
};
const facts = {
  tenantId,
  phase: 'demo',
  endsAt: '2027-01-15T21:59:59.000Z',
  over: false,
  endedAt: null,
  accounts: [owner],
  companyRoles: [{ id: '33333333-3333-4333-8333-333333333333', name: 'Night shift' }],
  deletes: { records: { customers: 3 }, files: 2, fileBytes: 2_000_000 },
  companyApp: 'ready',
  seats: null,
};

function panel(phase: 'setup' | 'demo', queries: QueryClient) {
  return (
    <I18nextProvider i18n={createI18n({ locale: 'en' })}>
      <QueryClientProvider client={queries}>
        <DemoPanel tenantId={tenantId} slug="acme" phase={phase} />
      </QueryClientProvider>
    </I18nextProvider>
  );
}
const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('DemoPanel', () => {
  it('starts a demo for the roles chosen and keeps the passwords on screen', async () => {
    api.GET.mockResolvedValue({ data: facts });
    api.POST.mockResolvedValue({
      data: { endsAt: facts.endsAt, accounts: [{ ...owner, password: 'shown-once' }] },
    });
    const queries = client();
    const view = render(panel('setup', queries));
    fireEvent.click(await screen.findByLabelText('Night shift'));
    fireEvent.click(screen.getByLabelText('Engineer'));
    fireEvent.change(screen.getByLabelText(/Last day of the demo/u), {
      target: { value: '2027-01-15' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Start demo' }));
    await waitFor(() => expect(api.POST).toHaveBeenCalled());
    const [path, options] = api.POST.mock.calls[0] as [string, { body: Record<string, unknown> }];
    expect(path).toBe('/v1/platform/companies/{tenantId}/demo/start');
    expect(options.body).toMatchObject({
      roles: ['engineer'],
      companyRoleIds: [facts.companyRoles[0]!.id],
    });
    view.rerender(panel('demo', queries));
    expect(await screen.findByText('shown-once')).toBeTruthy();
  });

  it('names what ending it deletes, and needs the short name', async () => {
    api.GET.mockResolvedValue({ data: facts });
    api.POST.mockResolvedValue({ data: {} });
    render(panel('demo', client()));
    expect(await screen.findByText('Customers: 3')).toBeTruthy();
    expect(screen.getByText(/Files: 2/u)).toBeTruthy();
    const button = screen.getByRole<HTMLButtonElement>('button', { name: /End the demo/u });
    expect(button.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Type acme to confirm'), { target: { value: 'acme' } });
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    await waitFor(() =>
      expect(api.POST).toHaveBeenCalledWith(
        '/v1/platform/companies/{tenantId}/demo/end',
        expect.objectContaining({ body: { confirmSlug: 'acme' } }),
      ),
    );
  });
});
