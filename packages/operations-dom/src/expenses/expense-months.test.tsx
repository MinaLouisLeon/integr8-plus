import { screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { ExpenseClaimDetail, ExpenseMonthSummary } from '../api.js';
import { accessibilityViolations, apiError, fakeApi, renderScreen } from '../testing/render.js';
import { ExpenseClaimScreen } from './claim-screen.js';
import { ExpenseMonthScreen, ExpenseMonthsScreen, monthDays } from './expense-months.js';

const USER = '00000000-0000-4000-8000-000000000401';
const TENANT = '00000000-0000-4000-8000-000000000301';
const KARIM = '00000000-0000-4000-8000-000000000402';
const MONA = '00000000-0000-4000-8000-000000000403';
const FUEL = '00000000-0000-4000-8000-00000000ca01';
const EXPORT = '00000000-0000-4000-8000-00000000e501';

const claimId = (n: number) => `00000000-0000-4000-8000-0000000ec${String(n).padStart(3, '0')}`;

const me =
  (permissions: string[], userId = USER) =>
  () => ({
    body: {
      userId,
      tenantId: TENANT,
      email: 'h@x.example',
      displayName: 'Hala',
      role: 'accountant',
      grants: [],
      permissions,
      features: { hr: true, payroll: true },
      company: { name: 'Riverside Services', slug: 'riverside' },
    },
  });
const APPROVER = ['expense.submit', 'expense.approve'];

const claim = (overrides: Partial<ExpenseClaimDetail> = {}): ExpenseClaimDetail => ({
  id: claimId(1),
  reference: 'EX-000001',
  claimant: { id: KARIM, name: 'Karim Adel' },
  category: { id: FUEL, name: 'Fuel' },
  workOrder: null,
  customer: null,
  formEntryId: 'e1',
  replacesClaimId: null,
  spentOn: '2026-11-03',
  amount: '300',
  currency: 'EGP',
  description: 'Fuel: Car',
  status: 'submitted',
  submittedAt: '2026-11-03T09:00:00.000Z',
  decidedBy: null,
  decidedAt: null,
  rejectReason: null,
  settleVia: null,
  paidVia: null,
  paidBy: null,
  paidAt: null,
  paymentReference: null,
  approvedAmount: null,
  amountNote: null,
  payableAmount: overrides.amount ?? '300',
  submission: null,
  version: 1,
  receipts: [],
  replacedBy: null,
  can: { attach: true, withdraw: false, revise: false, decide: true, pay: false },
  ...overrides,
});

const row = ({ receipts: _r, can: _c, replacedBy: _b, ...rest }: ExpenseClaimDetail) => rest;

const totals = (overrides: Partial<ExpenseMonthSummary['totals']> = {}) => ({
  lines: 3,
  claimed: '385.5',
  waiting: 3,
  waitingAmount: '385.5',
  approved: '0',
  paid: '0',
  rejected: '0',
  ...overrides,
});

const summary = (overrides: Partial<ExpenseMonthSummary> = {}): ExpenseMonthSummary => ({
  month: '2026-11',
  closed: false,
  closedAt: null,
  closedBy: null,
  reopenedAt: null,
  reopenedBy: null,
  reopenReason: null,
  version: 0,
  currency: 'EGP',
  totals: totals(),
  byEmployee: [
    { person: { id: KARIM, name: 'Karim Adel' }, totals: totals({ lines: 2, claimed: '300' }) },
  ],
  byType: [{ category: { id: FUEL, name: 'Fuel' }, totals: totals() }],
  exports: [],
  ...overrides,
});

const waiting = [
  claim(),
  claim({ id: claimId(2), reference: 'EX-000002', amount: '85.5', version: 3 }),
  claim({
    id: claimId(3),
    reference: 'EX-000003',
    claimant: { id: USER, name: 'Hala' },
    amount: '20',
  }),
].map(row);

const settings = () => ({ body: { currency: 'EGP' } });

describe('a month of expense claims', { timeout: 20_000 }, () => {
  it('knows the days of a month', () => {
    expect(monthDays('2026-02')).toEqual({ from: '2026-02-01', to: '2026-02-28' });
    expect(monthDays('2028-02').to).toBe('2028-02-29');
  });

  it('lists a year of months with their state and totals', async () => {
    const { client, calls } = fakeApi({
      'GET /v1/me': me(APPROVER),
      'GET /v1/settings': settings,
      'GET /v1/expenses/months': () => ({
        body: {
          items: [
            { ...summary({ month: '2026-12', totals: totals({ lines: 0, waiting: 0 }) }) },
            { ...summary({ closed: true, closedAt: '2026-12-02T10:00:00.000Z', version: 1 }) },
          ].map(
            ({
              month,
              closed,
              closedAt,
              closedBy,
              reopenedAt,
              reopenedBy,
              reopenReason,
              version,
              totals: sums,
            }) => ({
              month,
              closed,
              closedAt,
              closedBy,
              reopenedAt,
              reopenedBy,
              reopenReason,
              version,
              totals: sums,
            }),
          ),
        },
      }),
    });
    const rendered = renderScreen(<ExpenseMonthsScreen />, client);

    const november = await screen.findByRole('link', { name: 'November 2026' });
    expect(november).toHaveAttribute('href', '/hr/claims/months/2026-11');
    const rows = screen.getAllByRole('row');
    expect(within(rows[1]!).getByText('No claims')).toBeInTheDocument();
    expect(within(rows[2]!).getByText('Closed')).toBeInTheDocument();
    expect(calls.find((call) => call.path === '/v1/expenses/months')?.query.get('year')).toBe(
      String(new Date().getFullYear()),
    );
    expect(await accessibilityViolations(rendered.container)).toEqual([]);
  });

  it('approves several lines at once, never one’s own, and keeps closing until none waits', async () => {
    const user = userEvent.setup();
    const { client, calls } = fakeApi({
      'GET /v1/me': me(APPROVER),
      'GET /v1/settings': settings,
      'GET /v1/expenses/months/:month': () => ({ body: summary() }),
      'GET /v1/expenses': () => ({ body: { items: waiting, nextCursor: null, waiting: 3 } }),
      'POST /v1/expenses/approve': () => ({ body: { items: [] } }),
    });
    const rendered = renderScreen(<ExpenseMonthScreen month="2026-11" />, client);

    expect(await screen.findByRole('heading', { name: /November 2026/u })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close the month' })).toBeDisabled();
    expect(screen.getByText('Decide every waiting line before closing the month.')).toBeVisible();

    await screen.findByRole('checkbox', { name: 'Select EX-000001' });
    const listed = calls.find((call) => call.path === '/v1/expenses')!;
    expect(Object.fromEntries(listed.query)).toEqual({
      scope: 'all',
      status: 'submitted',
      from: '2026-11-01',
      to: '2026-11-30',
      limit: '200',
    });
    // One's own line cannot be ticked.
    expect(screen.getByRole('checkbox', { name: 'Select EX-000003' })).toBeDisabled();
    expect(screen.getByText('Your own line: somebody else decides it.')).toBeInTheDocument();

    await user.click(screen.getByRole('checkbox', { name: 'Select all of Karim Adel’s lines' }));
    expect(screen.getByText('2 lines selected')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Approve selected' }));
    const dialog = await screen.findByRole('dialog', { name: 'Approve 2 lines' });
    expect(within(dialog).getByText(/385\.50/u)).toBeInTheDocument();
    await user.click(
      within(dialog).getByRole('radio', { name: 'Paid back with the next pay run' }),
    );
    await user.click(within(dialog).getByRole('button', { name: 'Approve' }));

    await waitFor(() =>
      expect(calls.find((call) => call.path === '/v1/expenses/approve')?.body).toEqual({
        claims: [
          { claimId: claimId(1), expectedVersion: 1 },
          { claimId: claimId(2), expectedVersion: 3 },
        ],
        settleVia: 'payroll',
      }),
    );
    expect(await accessibilityViolations(rendered.container)).toEqual([]);
  });

  it('rejects several for one reason, and says when somebody moved one first', async () => {
    const user = userEvent.setup();
    const { client, calls } = fakeApi({
      'GET /v1/me': me(APPROVER),
      'GET /v1/settings': settings,
      'GET /v1/expenses/months/:month': () => ({ body: summary() }),
      'GET /v1/expenses': () => ({ body: { items: waiting, nextCursor: null, waiting: 3 } }),
      'POST /v1/expenses/reject': () =>
        apiError(409, 'claims_not_approved', '1 of 1 claims cannot be rejected, so none were.'),
    });
    renderScreen(<ExpenseMonthScreen month="2026-11" />, client);

    await user.click(await screen.findByRole('checkbox', { name: 'Select EX-000002' }));
    await user.click(screen.getByRole('button', { name: 'Reject selected' }));
    const dialog = await screen.findByRole('dialog', { name: 'Reject 1 line' });
    await user.click(within(dialog).getByRole('button', { name: 'Reject' }));
    expect(within(dialog).getByText('Say why the claim is rejected.')).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText('Reason'), 'Not a company expense');
    await user.click(within(dialog).getByRole('button', { name: 'Reject' }));

    expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Reload' })).toBeInTheDocument();
    expect(calls.find((call) => call.path === '/v1/expenses/reject')?.body).toEqual({
      claims: [{ claimId: claimId(2), expectedVersion: 3 }],
      reason: 'Not a company expense',
    });
  });

  it('closes a month with nothing waiting and downloads its kept file', async () => {
    const user = userEvent.setup();
    const closed = summary({
      closed: true,
      closedAt: '2026-12-02T10:00:00.000Z',
      closedBy: { id: USER, name: 'Hala' },
      version: 1,
      totals: totals({ waiting: 0, waitingAmount: '0', approved: '385.5' }),
      exports: [
        {
          id: EXPORT,
          fileName: 'expenses-2026-11.xlsx',
          byteSize: 4000,
          madeAt: '2026-12-02T10:00:00.000Z',
          madeBy: { id: USER, name: 'Hala' },
        },
      ],
    });
    let state = summary({ totals: totals({ waiting: 0, waitingAmount: '0' }) });
    const { client, calls } = fakeApi({
      'GET /v1/me': me(APPROVER),
      'GET /v1/settings': settings,
      'GET /v1/expenses/months/:month/exports/:exportId': () => ({
        body: {
          fileName: 'expenses-2026-11.xlsx',
          contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          base64: btoa('PK'),
        },
      }),
      'GET /v1/expenses/months/:month': () => ({ body: state }),
      'GET /v1/expenses': () => ({ body: { items: [], nextCursor: null, waiting: 0 } }),
      'POST /v1/expenses/months/:month/close': () => {
        state = closed;
        return { body: closed };
      },
    });
    const download = vi.fn();
    renderScreen(<ExpenseMonthScreen month="2026-11" />, client, { download });

    expect(await screen.findByText('Nothing is waiting for a decision.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Close the month' }));
    const dialog = await screen.findByRole('dialog', { name: 'Close November 2026' });
    await user.click(within(dialog).getByRole('button', { name: 'Close the month' }));

    expect(await screen.findByRole('button', { name: 'Reopen' })).toBeInTheDocument();
    expect(calls.some((call) => call.path === '/v1/expenses/months/2026-11/close')).toBe(true);
    await user.click(screen.getByRole('button', { name: 'expenses-2026-11.xlsx' }));
    await waitFor(() =>
      expect(download).toHaveBeenCalledWith(expect.any(Blob), 'expenses-2026-11.xlsx'),
    );
  });

  it('reopens a closed month with a reason', async () => {
    const user = userEvent.setup();
    const { client, calls } = fakeApi({
      'GET /v1/me': me(APPROVER),
      'GET /v1/settings': settings,
      'GET /v1/expenses/months/:month': () => ({
        body: summary({ closed: true, closedAt: '2026-12-02T10:00:00.000Z', version: 2 }),
      }),
      'GET /v1/expenses': () => ({ body: { items: [], nextCursor: null, waiting: 0 } }),
      'POST /v1/expenses/months/:month/reopen': () => ({ body: summary({ version: 3 }) }),
    });
    renderScreen(<ExpenseMonthScreen month="2026-11" />, client);

    await user.click(await screen.findByRole('button', { name: 'Reopen' }));
    const dialog = await screen.findByRole('dialog', { name: 'Reopen November 2026' });
    await user.type(within(dialog).getByLabelText('Reason'), 'A late receipt');
    await user.click(within(dialog).getByRole('button', { name: 'Reopen' }));
    await waitFor(() =>
      expect(calls.find((call) => call.path.endsWith('/reopen'))?.body).toEqual({
        expectedVersion: 2,
        reason: 'A late receipt',
      }),
    );
  });

  it('is only for those who approve claims', async () => {
    const { client } = fakeApi({ 'GET /v1/me': me(['expense.submit']) });
    renderScreen(<ExpenseMonthsScreen />, client);
    expect(
      await screen.findByText('Only the owner, admins and HR managers see everybody’s claims.'),
    ).toBeInTheDocument();
  });
});

describe('changing and correcting a claim', { timeout: 20_000 }, () => {
  it('lets the claimant change a waiting claim, which replaces it', async () => {
    const user = userEvent.setup();
    const mine = claim({
      claimant: { id: USER, name: 'Hala' },
      can: { attach: true, withdraw: true, revise: true, decide: false, pay: false },
    });
    const replacement = claim({ id: claimId(9), reference: 'EX-000009', replacesClaimId: mine.id });
    const { client, calls } = fakeApi({
      'GET /v1/me': me(['expense.submit']),
      'GET /v1/expenses/categories': () => ({
        body: { items: [{ id: FUEL, name: 'Fuel', accountId: null, archived: false, version: 1 }] },
      }),
      'GET /v1/expenses/:claimId': () => ({ body: mine }),
      'POST /v1/expenses/:claimId/revise': () => ({ status: 201, body: replacement }),
    });
    const rendered = renderScreen(<ExpenseClaimScreen claimId={mine.id} />, client);

    await user.click(await screen.findByRole('button', { name: 'Change' }));
    const dialog = await screen.findByRole('dialog', { name: 'Change EX-000001' });
    const amount = within(dialog).getByLabelText('Amount (EGP)');
    await user.clear(amount);
    await user.type(amount, '250');
    await user.click(within(dialog).getByRole('button', { name: 'Save the change' }));

    await waitFor(() =>
      expect(rendered.navigate).toHaveBeenCalledWith(`/hr/expenses/${claimId(9)}`),
    );
    const sent = calls.find((call) => call.path.endsWith('/revise'))!;
    expect(sent.body).toEqual({
      expectedVersion: 1,
      categoryId: FUEL,
      spentOn: '2026-11-03',
      amount: '250',
      description: 'Fuel: Car',
      workOrderId: null,
      customerId: null,
      keepReceipts: true,
    });
    expect(sent.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/u);
  });

  it('shows the claim that replaced this one', async () => {
    const { client } = fakeApi({
      'GET /v1/me': me(['expense.submit']),
      'GET /v1/expenses/:claimId': () => ({
        body: claim({
          status: 'withdrawn',
          replacedBy: { id: claimId(9), reference: 'EX-000009' },
          customer: { id: MONA, name: 'Nile Towers' },
          can: { attach: false, withdraw: false, revise: false, decide: false, pay: false },
        }),
      }),
    });
    renderScreen(<ExpenseClaimScreen claimId={claimId(1)} />, client);
    expect(await screen.findByRole('link', { name: 'Open EX-000009' })).toHaveAttribute(
      'href',
      `/hr/expenses/${claimId(9)}`,
    );
    expect(screen.getByText('Nile Towers')).toBeInTheDocument();
  });

  it('approves a different amount, saying why', async () => {
    const user = userEvent.setup();
    const { client, calls } = fakeApi({
      'GET /v1/me': me(APPROVER),
      'GET /v1/expenses/:claimId': () => ({ body: claim() }),
      'POST /v1/expenses/:claimId/approve': () => ({
        body: claim({ status: 'approved', approvedAmount: '250', amountNote: 'Receipt shows 250' }),
      }),
    });
    renderScreen(<ExpenseClaimScreen claimId={claimId(1)} />, client);

    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('dialog', { name: 'Approve EX-000001' });
    await user.click(within(dialog).getByRole('checkbox', { name: 'Approve a different amount' }));
    const amount = within(dialog).getByLabelText('Approved amount (EGP)');
    await user.clear(amount);
    await user.type(amount, '250');
    await user.click(within(dialog).getByRole('button', { name: 'Approve' }));
    expect(within(dialog).getByText('Say why the approved amount differs.')).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText('Why it differs'), 'Receipt shows 250');
    await user.click(within(dialog).getByRole('button', { name: 'Approve' }));

    await waitFor(() =>
      expect(calls.find((call) => call.path.endsWith('/approve'))?.body).toEqual({
        expectedVersion: 1,
        settleVia: 'direct',
        approvedAmount: '250',
        amountNote: 'Receipt shows 250',
      }),
    );
    expect(await screen.findByText('Receipt shows 250')).toBeInTheDocument();
  });
});
