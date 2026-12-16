import { createClient } from '@integr8/api-client';
import { createI18n, I18nextProvider } from '@integr8/i18n';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { type ScreensConfig, ScreensContext, type SubmissionDetail } from './api.js';
import { SubmissionScreen } from './submission-screen.js';

const SUBMISSION = '00000000-0000-4000-8000-000000000901';
const PARENT = '00000000-0000-4000-8000-000000000902';
const NEXT = '00000000-0000-4000-8000-000000000903';
const CLAIM = '00000000-0000-4000-8000-000000000701';
const LINE_CLAIM = '00000000-0000-4000-8000-000000000702';
const FORM = '00000000-0000-4000-8000-000000000501';
const PERSON = { id: '00000000-0000-4000-8000-000000000401', name: 'Sam Carter' };

type FormActions = SubmissionDetail['formActions'];

function detail(formActions: FormActions, nextForms: SubmissionDetail['nextForms'] = []) {
  return {
    submission: {
      id: SUBMISSION,
      workOrder: null,
      formId: FORM,
      formTitle: 'Site visit',
      title: null,
      formVersionId: '00000000-0000-4000-8000-000000000511',
      versionNumber: 1,
      status: 'submitted',
      revision: 2,
      submittedBy: PERSON,
      submittedAt: '2026-12-01T12:00:00.000Z',
      amendedAt: null,
      periodStart: null,
      missingAtClose: null,
      createdAt: '2026-12-01T11:00:00.000Z',
      updatedAt: '2026-12-01T12:00:00.000Z',
      answers: {},
    },
    version: {
      id: '00000000-0000-4000-8000-000000000511',
      versionNumber: 1,
      definition: {
        schemaVersion: 1,
        title: { en: 'Site visit' },
        pages: [
          {
            id: 'page_1',
            sections: [
              { id: 'section_1', fields: [{ id: 'note', type: 'text', label: { en: 'Note' } }] },
            ],
          },
        ],
      },
    },
    events: [],
    can: { edit: false, submit: false, reopen: false },
    asset: null,
    carriedOver: null,
    formActions,
    nextForms,
  };
}

const claim = {
  id: CLAIM,
  reference: 'EXP-000012',
  status: 'approved',
  amount: '150.00',
  payableAmount: '120.00',
  currency: 'EGP',
};

function setUp(routes: Record<string, () => { status?: number; body: unknown }>) {
  const calls: { method: string; path: string; idempotencyKey: string | null }[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const path = new URL(request.url).pathname;
    calls.push({
      method: request.method,
      path,
      idempotencyKey: request.headers.get('Idempotency-Key'),
    });
    const { status = 200, body } = routes[`${request.method} ${path}`]?.() ?? {
      status: 404,
      body: { error: { code: 'not_found', message: 'Not found', requestId: 'req-test' } },
    };
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  };
  const navigate = vi.fn();
  const config: ScreensConfig = {
    client: createClient({
      baseUrl: 'https://api.test',
      clientApp: 'desktop',
      clientVersion: '1.0.0',
      getAccessToken: () => 'token',
      fetch: fetchImpl,
    }),
    locale: 'en',
    navigate,
    download: vi.fn(),
    paths: {
      fill: '/fill',
      submissions: '/submissions',
      submission: (id) => `/submissions/${id}`,
      expenseClaim: (id) => `/hr/expenses/${id}`,
    },
  };
  render(
    <I18nextProvider i18n={createI18n({ locale: 'en' })}>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <ScreensContext.Provider value={config}>
          <SubmissionScreen submissionId={SUBMISSION} />
        </ScreensContext.Provider>
      </QueryClientProvider>
    </I18nextProvider>,
  );
  return { navigate, calls };
}

describe('what a submitted form’s actions did', () => {
  it('shows nothing for a form with no actions', async () => {
    setUp({
      [`GET /v1/submissions/${SUBMISSION}`]: () => ({
        body: detail({ results: [], openedFrom: null, canRetry: false }),
      }),
    });
    expect(await screen.findByRole('heading', { name: 'Site visit' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'What this form did' })).not.toBeInTheDocument();
  });

  it('lists the claims and next forms it made, and where it was opened from', async () => {
    const { navigate } = setUp({
      [`GET /v1/submissions/${SUBMISSION}`]: () => ({
        body: detail({
          results: [
            {
              actionId: 'fuel',
              kind: 'expense_claim',
              outcome: 'made',
              reasonCode: null,
              reason: null,
              claim,
              lines: [],
              followUp: null,
            },
            {
              actionId: 'lines',
              kind: 'expense_lines',
              outcome: 'made',
              reasonCode: null,
              reason: null,
              claim: null,
              lines: [
                {
                  entryId: 'entry_1',
                  claimId: LINE_CLAIM,
                  reference: 'EXP-000013',
                  status: 'submitted',
                  spentOn: '2026-12-01',
                  amount: '40.00',
                  payableAmount: '40.00',
                  currency: 'EGP',
                },
              ],
              followUp: null,
            },
            {
              actionId: 'report',
              kind: 'open_form',
              outcome: 'made',
              reasonCode: null,
              reason: null,
              claim: null,
              lines: [],
              followUp: {
                submissionId: NEXT,
                formId: FORM,
                formTitle: 'Trip report',
                status: 'draft',
                required: true,
              },
            },
            {
              actionId: 'skipped',
              kind: 'expense_claim',
              outcome: 'skipped',
              reasonCode: null,
              reason: null,
              claim: null,
              lines: [],
              followUp: null,
            },
          ],
          openedFrom: { submissionId: PARENT, formTitle: 'Daily log' },
          canRetry: true,
        }),
      }),
    });
    expect(await screen.findByRole('heading', { name: 'What this form did' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Daily log' })).toHaveAttribute(
      'href',
      `/submissions/${PARENT}`,
    );
    expect(screen.getByText('Made an expense claim')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'EXP-000012' })).toHaveAttribute(
      'href',
      `/hr/expenses/${CLAIM}`,
    );
    // The approver changed it: the amount paid back is shown beside the one claimed.
    const row = screen.getByRole('link', { name: 'EXP-000012' }).closest('tr')!;
    expect(within(row).getByText(/150\.00/)).toBeInTheDocument();
    expect(within(row).getByText(/120\.00/)).toBeInTheDocument();
    expect(within(row).getByText('Approved')).toBeInTheDocument();
    expect(screen.getByText('Made 1 expense claim')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'EXP-000013' })).toBeInTheDocument();
    expect(screen.getByText('Waiting')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: 'Trip report' }));
    expect(navigate).toHaveBeenCalledWith(`/submissions/${NEXT}`);
    // Nothing failed, so there is nothing to make now.
    expect(screen.queryByRole('button', { name: 'Make it now' })).not.toBeInTheDocument();
  });

  it('offers the next forms waiting for the person who sent it', async () => {
    const { navigate } = setUp({
      [`GET /v1/submissions/${SUBMISSION}`]: () => ({
        body: detail({ results: [], openedFrom: null, canRetry: false }, [
          { submissionId: NEXT, formId: FORM, formTitle: 'Trip report', required: false },
        ]),
      }),
    });
    expect(await screen.findByText('A next form is waiting for you')).toBeInTheDocument();
    expect(screen.getByText('Optional')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open Trip report' }));
    expect(navigate).toHaveBeenCalledWith(`/submissions/${NEXT}`);
  });

  it('says what failed and makes it now for those who may', async () => {
    const failed: FormActions = {
      results: [
        {
          actionId: 'fuel',
          kind: 'expense_claim',
          outcome: 'failed',
          reasonCode: 'category_missing',
          reason: 'The category Fuel does not exist.',
          claim: null,
          lines: [],
          followUp: null,
        },
      ],
      openedFrom: null,
      canRetry: true,
    };
    const { calls } = setUp({
      [`GET /v1/submissions/${SUBMISSION}`]: () => ({ body: detail(failed) }),
      [`POST /v1/submissions/${SUBMISSION}/actions/retry`]: () => ({
        body: detail({
          results: [
            { ...failed.results[0]!, outcome: 'made', reasonCode: null, reason: null, claim },
          ],
          openedFrom: null,
          canRetry: false,
        }),
      }),
    });
    expect(await screen.findByText('The expense claim could not be made')).toBeInTheDocument();
    expect(screen.getByText('The category Fuel does not exist.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Make it now' }));
    expect(await screen.findByRole('link', { name: 'EXP-000012' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Make it now' })).not.toBeInTheDocument();
    const retry = calls.find((call) => call.method === 'POST');
    expect(retry?.idempotencyKey).toBeTruthy();
  });

  it('does not offer Make it now to someone who may not run it', async () => {
    setUp({
      [`GET /v1/submissions/${SUBMISSION}`]: () => ({
        body: detail({
          results: [
            {
              actionId: 'report',
              kind: 'open_form',
              outcome: 'failed',
              reasonCode: 'action_error',
              reason: null,
              claim: null,
              lines: [],
              followUp: null,
            },
          ],
          openedFrom: null,
          canRetry: false,
        }),
      }),
    });
    expect(await screen.findByText('The next form could not be opened')).toBeInTheDocument();
    expect(screen.getByText('Something went wrong.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Make it now' })).not.toBeInTheDocument();
  });
});
