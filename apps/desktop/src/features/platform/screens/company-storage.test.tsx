// @vitest-environment jsdom
import { ApiRequestError } from '@integr8/api-client';
import { createI18n, I18nextProvider } from '@integr8/i18n';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CompanyStoragePanel } from './company-storage';
import { statementsCsv } from './storage-statements';

/**
 * A company's file storage on its staff page (P48): what it costs on
 * Integr8's account, and moving it to the company's own Cloudflare account,
 * where the server's check findings are shown and the key never is.
 */

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn() }));
vi.mock('~/features/platform/session', () => ({ platformClient: () => api }));

const tenantId = '11111111-1111-4111-8111-111111111111';

const figures = {
  tenantId,
  month: '2026-11',
  plan: 'starter',
  daysSampled: 30,
  byteDays: 0,
  gbMonths: 3,
  classAOperations: 1_000_000,
  classBOperations: 0,
  storageUsdPerGbMonth: 0.015,
  classAUsdPerMillion: 4.5,
  classBUsdPerMillion: 0.36,
  marginPct: 10,
  storageUsd: 0.045,
  operationsUsd: 4.5,
  marginUsd: 0.4545,
  totalUsd: 4.9995,
};

function renderPanel() {
  const i18n = createI18n({ locale: 'en' });
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={queries}>
        <CompanyStoragePanel tenantId={tenantId} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
}

beforeEach(() => {
  api.GET.mockImplementation((path: string) => {
    if (path === '/v1/platform/companies/{tenantId}/storage') {
      return Promise.resolve({
        data: {
          usage: { categories: [], totalBytes: 2_000_000_000, totalObjects: 10 },
          allowanceBytes: null,
          trend: [],
          reconciliations: [],
          thisMonth: { ...figures, month: '2026-12' },
          statements: [{ ...figures, id: 'a', closedAt: '2026-12-02T03:00:00.000Z' }],
        },
      });
    }
    return Promise.resolve({
      data: {
        owner: 'integr8',
        keyConfigured: true,
        account: null,
        move: null,
        instructions: { bucket: 'integr8-files-acme', corsRules: '[{"AllowedMethods":["PUT"]}]' },
      },
    });
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('CompanyStoragePanel', () => {
  it('shows the month so far and the closed statements', async () => {
    renderPanel();
    expect(await screen.findByText('2026-11')).toBeTruthy();
    expect(screen.getAllByText('$5.00').length).toBeGreaterThan(0);
    expect(screen.getByText('Integr8’s account')).toBeTruthy();
  });

  it('sends the key once and lists what the check found', async () => {
    api.PUT.mockRejectedValue(
      new ApiRequestError(422, 'storage_account_check_failed', 'failed', 'req', [
        {
          field: 'body',
          code: 'storage_account_check_failed',
          message: 'The key cannot write to the bucket.',
        },
      ]),
    );
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Use the company’s own account' }));
    expect(screen.getByText('integr8-files-acme', { exact: false })).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Cloudflare account ID'), {
      target: { value: 'a'.repeat(32) },
    });
    fireEvent.change(screen.getByLabelText('Access key ID'), { target: { value: 'access-key' } });
    fireEvent.change(screen.getByLabelText('Secret access key'), {
      target: { value: 'secret-key-1' },
    });
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'They asked for it' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check and move the files' }));

    expect(await screen.findByText('The key cannot write to the bucket.')).toBeTruthy();
    expect(api.PUT).toHaveBeenCalledWith('/v1/platform/companies/{tenantId}/storage/account', {
      params: { path: { tenantId } },
      body: {
        accountId: 'a'.repeat(32),
        bucket: 'integr8-files-acme',
        jurisdiction: 'default',
        accessKeyId: 'access-key',
        secretAccessKey: 'secret-key-1',
        analyticsToken: null,
        reason: 'They asked for it',
      },
    });
  });

  it('shows a moving company’s progress and its own account', async () => {
    api.GET.mockImplementation((path: string) => {
      if (path === '/v1/platform/companies/{tenantId}/storage') {
        return Promise.resolve({
          data: {
            usage: { categories: [], totalBytes: 0, totalObjects: 0 },
            allowanceBytes: null,
            trend: [],
            reconciliations: [],
            thisMonth: null,
            statements: [],
          },
        });
      }
      return Promise.resolve({
        data: {
          owner: 'company',
          keyConfigured: true,
          account: {
            accountId: 'b'.repeat(32),
            bucket: 'acme-files',
            jurisdiction: 'eu',
            keyHint: 'x7Qz',
            hasAnalyticsToken: false,
            status: 'active',
            checkedAt: '2026-12-15T10:00:00.000Z',
            problem: null,
            problemSince: null,
          },
          move: {
            status: 'running',
            fromOwner: 'integr8',
            toOwner: 'company',
            filesTotal: 40,
            filesMoved: 12,
            bytesMoved: 5_000_000,
            lastError: null,
            reason: 'They asked for it',
            startedAt: '2026-12-15T09:00:00.000Z',
            finishedAt: null,
          },
          instructions: { bucket: 'integr8-files-acme', corsRules: '[]' },
        },
      });
    });
    renderPanel();
    expect(await screen.findByText('Ending x7Qz')).toBeTruthy();
    expect(screen.getByText(/12 of 40 so far/u)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Replace the key' })).toHaveProperty(
      'disabled',
      true,
    );
  });
});

describe('statementsCsv', () => {
  it('writes every figure in full and quotes what needs it', () => {
    const csv = statementsCsv('2026-11', [
      {
        tenantId,
        name: 'Acme, Ltd',
        slug: 'acme',
        currency: 'EGP',
        perUsd: 50,
        totalLocal: 249.98,
        statement: figures,
      },
    ]);
    const [header, row] = csv.trim().split('\r\n');
    expect(header?.startsWith('month,company,short_name,gb_months')).toBe(true);
    expect(row).toBe(
      '2026-11,"Acme, Ltd",acme,3,1000000,0,0.045,4.5,10,0.4545,4.9995,EGP,50,249.98',
    );
  });
});
