// @vitest-environment jsdom
import { createI18n, I18nextProvider } from '@integr8/i18n';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlansRoute } from './plans';

/**
 * Plans staff make (0026): the Plans page adds a plan, renames one, and offers
 * Delete only for a plan no company has ever been on.
 */

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));
vi.mock('~/features/platform/session', () => ({ platformClient: () => api }));

const plan = (overrides: Record<string, unknown>) => ({
  plan: 'starter',
  name: { en: 'Starter', ar: 'المبتدئة' },
  builtIn: true,
  firstUsedAt: '2026-11-20T10:00:00.000Z',
  companies: 3,
  deletable: false,
  storageBytes: null,
  retentionDays: null,
  overage: 'block',
  warnAtPercent: 80,
  seats: 10,
  submissionsPerMonth: null,
  priceCents: null,
  currency: null,
  storageMarginPct: 0,
  updatedAt: '2026-12-01T10:00:00.000Z',
  ...overrides,
});

beforeEach(() => {
  api.GET.mockImplementation((path: string) => {
    switch (path) {
      case '/v1/platform/plans':
        return Promise.resolve({
          data: {
            items: [
              plan({}),
              plan({
                plan: 'field_crews',
                name: { en: 'Field crews', ar: null },
                builtIn: false,
                firstUsedAt: null,
                companies: 0,
                deletable: true,
              }),
            ],
          },
        });
      case '/v1/platform/ai/plans':
        return Promise.resolve({
          data: { globalEnabled: false, maxLevelServed: 'off', items: [] },
        });
      default:
        // The assistant's provider panel is not what these tests are about: it stays loading.
        return new Promise(() => undefined);
    }
  });
  api.POST.mockResolvedValue({ data: {} });
  api.PATCH.mockResolvedValue({ data: {} });
  api.DELETE.mockResolvedValue({ data: {} });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  api.GET.mockReset();
  api.POST.mockReset();
  api.PATCH.mockReset();
  api.DELETE.mockReset();
});

function show(locale: 'en' | 'ar' = 'en') {
  render(
    <I18nextProvider i18n={createI18n({ locale })}>
      <QueryClientProvider client={new QueryClient()}>
        <PlansRoute />
      </QueryClientProvider>
    </I18nextProvider>,
  );
}

describe('the Plans page', () => {
  it('names each plan and offers Delete only for one never used', async () => {
    show();
    expect(await screen.findByRole('heading', { name: 'Field crews' })).toBeTruthy();
    expect(screen.getByText('Came with Integr8')).toBeTruthy();
    expect(screen.getByText('3 companies on it')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Delete' })).toHaveLength(1);

    vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(api.DELETE).toHaveBeenCalled());
    expect(api.DELETE.mock.calls[0]).toEqual([
      '/v1/platform/plans/{plan}',
      { params: { path: { plan: 'field_crews' } } },
    ]);
  });

  it('adds a plan with its names, limits and price', async () => {
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Add a plan' }));
    fireEvent.change(screen.getByLabelText('Name (English)'), { target: { value: ' Gold ' } });
    fireEvent.change(screen.getByLabelText('People', { exact: false }), {
      target: { value: '25' },
    });
    fireEvent.change(screen.getByLabelText('List price', { exact: false }), {
      target: { value: '1500' },
    });
    fireEvent.change(screen.getByLabelText('Currency'), { target: { value: 'egp' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add the plan' }));

    await waitFor(() => expect(api.POST).toHaveBeenCalled());
    expect(api.POST.mock.calls[0]?.[0]).toBe('/v1/platform/plans');
    expect(api.POST.mock.calls[0]?.[1]).toMatchObject({
      body: {
        name: { en: 'Gold', ar: null },
        seats: 25,
        priceCents: 150_000,
        currency: 'EGP',
        overage: 'block',
        warnAtPercent: 80,
      },
    });
  });

  it('renames a plan through its Change form', async () => {
    show();
    const change = await screen.findAllByRole('button', { name: 'Change' });
    fireEvent.click(change[0]!);
    fireEvent.change(screen.getByLabelText('Name (English)'), {
      target: { value: 'Starter Plus' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.PATCH).toHaveBeenCalled());
    expect(api.PATCH.mock.calls[0]?.[1]).toMatchObject({
      params: { path: { plan: 'starter' } },
      body: { name: { en: 'Starter Plus', ar: 'المبتدئة' }, seats: 10 },
    });
  });

  it('shows the Arabic name in Arabic, and the English one where there is none', async () => {
    show('ar');
    expect(await screen.findByRole('heading', { name: 'المبتدئة' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Field crews' })).toBeTruthy();
  });
});
