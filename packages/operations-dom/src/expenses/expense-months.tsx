import { sumAmounts } from '@integr8/core';
import { formatCalendarDate, formatDateTime, useTranslation } from '@integr8/i18n';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useMemo, useState } from 'react';
import {
  type ExpenseClaimRow,
  type ExpenseMonthSummary,
  type ExpenseTotals,
  keys,
  useOperations,
} from '../api.js';
import { Amount, AppLink } from '../ledger/ledger-parts.js';
import {
  BackLink,
  buttonClass,
  cardClass,
  DashboardBackLink,
  Dialog,
  Field,
  inputClass,
  Loading,
} from '../ui.js';
import {
  errorCode,
  ExpenseFailure,
  Notice,
  useCompanyCurrency,
  useExpenseAccess,
} from './expense-parts.js';

/**
 * Expense months (the daily expense form, 0025): a year of months with what
 * each holds, and one month to review. A reviewer decides the lines waiting —
 * several at once, all or none — closes the month, which keeps its Excel file
 * and refuses claims in it, and reopens it with a reason when a receipt comes
 * late. The draft file can be downloaded at any time.
 */

/** The most waiting lines shown at once: what one request decides. */
const WAITING_PAGE = 200;

/** `2026-11` as `November 2026`, in the reader's language. */
export function monthName(month: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${month}-01T12:00:00Z`));
}

/** The first and last day of a `YYYY-MM` month. */
export function monthDays(month: string): { from: string; to: string } {
  const [year = 2000, number = 1] = month.split('-').map(Number);
  const last = new Date(Date.UTC(year, number, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` };
}

function saveBase64(
  download: (blob: Blob, filename: string) => void,
  file: { base64: string; contentType: string; fileName: string },
) {
  const bytes = Uint8Array.from(atob(file.base64), (char) => char.charCodeAt(0));
  download(new Blob([bytes], { type: file.contentType }), file.fileName);
}

/** Only those who approve claims review months; everybody else is told why. */
function NotForThisSeat({ title }: { title: string }) {
  const { t } = useTranslation();
  const access = useExpenseAccess();
  return (
    <div className="flex flex-col gap-6 text-start">
      <DashboardBackLink />
      <h1 className="text-2xl font-semibold text-content">{title}</h1>
      <Notice>
        <p>{access.enabled ? t('expenses.all.notApprover') : t('errors.featureDisabled')}</p>
      </Notice>
    </div>
  );
}

export function ExpenseMonthsScreen() {
  const { t } = useTranslation();
  const { client, paths, locale } = useOperations();
  const access = useExpenseAccess();
  const currency = useCompanyCurrency();
  const [year, setYear] = useState(() => new Date().getFullYear());
  const months = useQuery({
    queryKey: keys.expenseMonths(year),
    queryFn: async () =>
      (await client.GET('/v1/expenses/months', { params: { query: { year } } })).data!.items,
    enabled: access.approve,
  });

  if (access.loaded && !access.approve) {
    return <NotForThisSeat title={t('expenses.months.title')} />;
  }

  return (
    <div className="flex flex-col gap-6 text-start">
      <BackLink to={paths.expenseClaims} label={t('expenses.claim.backToAll')} />
      <header className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold text-content">{t('expenses.months.title')}</h1>
        <p className="text-sm text-content-muted">{t('expenses.months.intro')}</p>
      </header>

      <nav
        className="flex items-center gap-3"
        aria-label={t('expenses.months.yearLabel', { year })}
      >
        <button type="button" className={buttonClass.secondary} onClick={() => setYear(year - 1)}>
          {t('expenses.months.previousYear')}
        </button>
        <span className="text-lg font-semibold text-content tabular-nums">{year}</span>
        <button
          type="button"
          className={buttonClass.secondary}
          disabled={year >= new Date().getFullYear()}
          onClick={() => setYear(year + 1)}
        >
          {t('expenses.months.nextYear')}
        </button>
      </nav>

      {months.isPending ? (
        <Loading />
      ) : months.isError ? (
        <ExpenseFailure error={months.error} onRetry={() => void months.refetch()} />
      ) : (
        <div className="overflow-x-auto rounded-lg border border-border-subtle bg-surface">
          <table className="w-full text-sm">
            <thead className="bg-surface-muted text-content-muted">
              <tr>
                <th scope="col" className="px-4 py-2 text-start font-medium">
                  {t('expenses.months.monthColumn')}
                </th>
                <th scope="col" className="px-4 py-2 text-start font-medium">
                  {t('expenses.months.stateColumn')}
                </th>
                <th scope="col" className="px-4 py-2 text-end font-medium">
                  {t('expenses.months.linesColumn')}
                </th>
                <th scope="col" className="px-4 py-2 text-end font-medium">
                  {t('expenses.months.claimedColumn')}
                </th>
                <th scope="col" className="px-4 py-2 text-end font-medium">
                  {t('expenses.months.waitingColumn')}
                </th>
                <th scope="col" className="px-4 py-2 text-end font-medium">
                  {t('expenses.months.approvedColumn')}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {months.data.map((row) => (
                <tr key={row.month}>
                  <th scope="row" className="px-4 py-2 text-start font-medium">
                    <AppLink to={paths.expenseMonth(row.month)}>
                      {monthName(row.month, locale)}
                    </AppLink>
                  </th>
                  <td className="px-4 py-2">
                    <MonthState closed={row.closed} />
                  </td>
                  {row.totals.lines === 0 ? (
                    <td colSpan={4} className="px-4 py-2 text-end text-content-muted">
                      {t('expenses.months.empty')}
                    </td>
                  ) : (
                    <>
                      <td className="px-4 py-2 text-end tabular-nums">{row.totals.lines}</td>
                      <td className="px-4 py-2 text-end">
                        <Amount value={row.totals.claimed} currency={currency} />
                      </td>
                      <td className="px-4 py-2 text-end tabular-nums">{row.totals.waiting}</td>
                      <td className="px-4 py-2 text-end">
                        <Amount value={row.totals.approved} currency={currency} />
                      </td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function MonthState({ closed }: { closed: boolean }) {
  const { t } = useTranslation();
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${
        closed
          ? 'border-success bg-success-subtle text-content'
          : 'border-border-subtle bg-surface-muted text-content'
      }`}
    >
      {closed ? t('expenses.months.closed') : t('expenses.months.openState')}
    </span>
  );
}

type MonthDialog = 'approve' | 'reject' | 'close' | 'reopen';

export function ExpenseMonthScreen({ month }: { month: string }) {
  const { t } = useTranslation();
  const { client, paths, locale, download } = useOperations();
  const queries = useQueryClient();
  const access = useExpenseAccess();
  const [dialog, setDialog] = useState<MonthDialog | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());

  const summary = useQuery({
    queryKey: keys.expenseMonth(month),
    queryFn: async () =>
      (await client.GET('/v1/expenses/months/{month}', { params: { path: { month } } })).data!,
    enabled: access.approve,
  });
  const days = monthDays(month);
  const waitingQuery = {
    scope: 'all' as const,
    status: 'submitted' as const,
    from: days.from,
    to: days.to,
    limit: WAITING_PAGE,
  };
  const waiting = useQuery({
    queryKey: keys.expenseClaims(waitingQuery),
    queryFn: async () =>
      (await client.GET('/v1/expenses', { params: { query: waitingQuery } })).data!,
    enabled: access.approve,
  });

  const exportFile = useMutation({
    mutationFn: async () =>
      (await client.GET('/v1/expenses/months/{month}/export', { params: { path: { month } } }))
        .data!,
    onSuccess: (file) => saveBase64(download, file),
  });
  const keptFile = useMutation({
    mutationFn: async (exportId: string) =>
      (
        await client.GET('/v1/expenses/months/{month}/exports/{exportId}', {
          params: { path: { month, exportId } },
        })
      ).data!,
    onSuccess: (file) => saveBase64(download, file),
  });

  const refresh = async () => {
    setDialog(null);
    setSelected(new Set());
    await queries.invalidateQueries({ queryKey: ['expenses'] });
  };

  const name = monthName(month, locale);
  const back = <BackLink to={paths.expenseMonths} label={t('expenses.months.back')} />;
  if (access.loaded && !access.approve) {
    return <NotForThisSeat title={name} />;
  }
  if (summary.isPending) {
    return <Loading />;
  }
  if (summary.isError) {
    return (
      <div className="flex flex-col gap-4 text-start">
        {back}
        <ExpenseFailure error={summary.error} onRetry={() => void summary.refetch()} />
      </div>
    );
  }

  const data = summary.data;
  const lines = waiting.data?.items ?? [];
  const chosen = lines.filter((line) => selected.has(line.id));
  const when = (value: string) => formatDateTime(value, { locale });

  return (
    <div className="flex flex-col gap-6 text-start">
      {back}
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-col gap-2">
          <h1 className="flex flex-wrap items-center gap-3 text-2xl font-semibold text-content">
            {name}
            <MonthState closed={data.closed} />
          </h1>
          {data.closed && data.closedAt !== null ? (
            <p className="text-sm text-content-muted">
              {t('expenses.months.closedBy', {
                name: data.closedBy?.name ?? '',
                date: when(data.closedAt),
              })}
            </p>
          ) : null}
          {!data.closed && data.reopenedAt !== null ? (
            <p className="text-sm text-content-muted" dir="auto">
              {t('expenses.months.reopenedBy', {
                name: data.reopenedBy?.name ?? '',
                date: when(data.reopenedAt),
                reason: data.reopenReason ?? '',
              })}
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-2">
          {data.closed ? null : (
            <button
              type="button"
              className={buttonClass.secondary}
              disabled={exportFile.isPending}
              onClick={() => exportFile.mutate()}
            >
              {exportFile.isPending
                ? t('expenses.months.downloading')
                : t('expenses.months.downloadDraft')}
            </button>
          )}
          {data.closed ? (
            <button
              type="button"
              className={buttonClass.secondary}
              onClick={() => setDialog('reopen')}
            >
              {t('expenses.months.reopen')}
            </button>
          ) : (
            <button
              type="button"
              className={buttonClass.primary}
              disabled={data.totals.waiting > 0}
              aria-describedby={data.totals.waiting > 0 ? 'month-close-blocked' : undefined}
              onClick={() => setDialog('close')}
            >
              {t('expenses.months.close')}
            </button>
          )}
        </div>
      </header>
      {!data.closed && data.totals.waiting > 0 ? (
        <p id="month-close-blocked" className="text-sm text-content-muted">
          {t('expenses.months.closeBlocked')}
        </p>
      ) : null}
      {exportFile.isError ? <ExpenseFailure error={exportFile.error} /> : null}

      <Totals summary={data} />

      {data.closed ? null : (
        <section aria-labelledby="month-waiting" className={cardClass}>
          <h2 id="month-waiting" className="text-base font-semibold text-content">
            {t('expenses.months.waitingTitle')}
          </h2>
          {waiting.isPending ? (
            <Loading />
          ) : waiting.isError ? (
            <ExpenseFailure error={waiting.error} onRetry={() => void waiting.refetch()} />
          ) : lines.length === 0 ? (
            <p className="text-sm text-content-muted">{t('expenses.months.noneWaiting')}</p>
          ) : (
            <>
              <p className="text-sm text-content-muted">{t('expenses.months.waitingIntro')}</p>
              <WaitingLines
                lines={lines}
                ownId={access.userId}
                selected={selected}
                onChange={setSelected}
              />
              {waiting.data.nextCursor ? (
                <p className="text-sm text-content-muted">
                  {t('expenses.months.moreWaiting', { count: lines.length })}
                </p>
              ) : null}
              <div
                className="sticky bottom-0 flex flex-wrap items-center gap-3 border-t border-border-subtle bg-surface pt-3"
                role="group"
                aria-label={t('expenses.months.selected', { count: chosen.length })}
              >
                <span className="text-sm text-content" role="status">
                  {t('expenses.months.selected', { count: chosen.length })}
                </span>
                <button
                  type="button"
                  className={buttonClass.primary}
                  disabled={chosen.length === 0}
                  onClick={() => setDialog('approve')}
                >
                  {t('expenses.months.approveSelected')}
                </button>
                <button
                  type="button"
                  className={buttonClass.danger}
                  disabled={chosen.length === 0}
                  onClick={() => setDialog('reject')}
                >
                  {t('expenses.months.rejectSelected')}
                </button>
                {chosen.length > 0 ? (
                  <button
                    type="button"
                    className={buttonClass.ghost}
                    onClick={() => setSelected(new Set())}
                  >
                    {t('expenses.months.clearSelection')}
                  </button>
                ) : null}
              </div>
            </>
          )}
        </section>
      )}

      <section aria-labelledby="month-files" className={cardClass}>
        <h2 id="month-files" className="text-base font-semibold text-content">
          {t('expenses.months.files')}
        </h2>
        {data.exports.length === 0 ? (
          <p className="text-sm text-content-muted">{t('expenses.months.noFiles')}</p>
        ) : (
          <ul className="flex flex-col gap-2 text-sm">
            {data.exports.map((kept) => (
              <li key={kept.id} className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  dir="ltr"
                  className="text-accent underline-offset-4 hover:underline"
                  disabled={keptFile.isPending}
                  onClick={() => keptFile.mutate(kept.id)}
                >
                  {kept.fileName}
                </button>
                <span className="text-content-muted">
                  {t('expenses.months.fileMade', {
                    name: kept.madeBy.name,
                    date: when(kept.madeAt),
                  })}
                </span>
              </li>
            ))}
          </ul>
        )}
        {keptFile.isError ? <ExpenseFailure error={keptFile.error} /> : null}
      </section>

      {dialog === 'approve' ? (
        <DecideManyDialog
          kind="approve"
          lines={chosen}
          payroll={access.payroll}
          onClose={() => setDialog(null)}
          onDone={refresh}
        />
      ) : null}
      {dialog === 'reject' ? (
        <DecideManyDialog
          kind="reject"
          lines={chosen}
          payroll={false}
          onClose={() => setDialog(null)}
          onDone={refresh}
        />
      ) : null}
      {dialog === 'close' ? (
        <CloseDialog month={month} onClose={() => setDialog(null)} onDone={refresh} />
      ) : null}
      {dialog === 'reopen' ? (
        <ReopenDialog
          month={month}
          version={data.version}
          onClose={() => setDialog(null)}
          onDone={refresh}
        />
      ) : null}
    </div>
  );
}

/** The month's totals, then the same by person and by type. */
function Totals({ summary }: { summary: ExpenseMonthSummary }) {
  const { t } = useTranslation();
  const { currency, totals } = summary;
  const money = (label: string, value: string) => (
    <div className="flex flex-col gap-0.5">
      <dt className="text-content-muted">{label}</dt>
      <dd>
        <Amount value={value} currency={currency} />
      </dd>
    </div>
  );
  return (
    <section aria-labelledby="month-totals" className={cardClass}>
      <h2 id="month-totals" className="text-base font-semibold text-content">
        {t('expenses.months.totals')}
      </h2>
      <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-3 lg:grid-cols-6">
        <div className="flex flex-col gap-0.5">
          <dt className="text-content-muted">{t('expenses.months.linesColumn')}</dt>
          <dd className="tabular-nums">{totals.lines}</dd>
        </div>
        {money(t('expenses.months.claimedColumn'), totals.claimed)}
        <div className="flex flex-col gap-0.5">
          <dt className="text-content-muted">{t('expenses.months.waitingColumn')}</dt>
          <dd className="flex flex-col">
            <span>{t('expenses.months.waitingCount', { count: totals.waiting })}</span>
            {totals.waiting === 0 ? null : (
              <Amount value={totals.waitingAmount} currency={currency} />
            )}
          </dd>
        </div>
        {money(t('expenses.months.approvedColumn'), totals.approved)}
        {money(t('expenses.months.paidColumn'), totals.paid)}
        {money(t('expenses.months.rejectedColumn'), totals.rejected)}
      </dl>
      {summary.byEmployee.length === 0 ? null : (
        <BreakdownTable
          caption={t('expenses.months.byEmployee')}
          heading={t('expenses.months.person')}
          currency={currency}
          rows={summary.byEmployee.map((row) => ({
            key: row.person.id,
            name: row.person.name,
            totals: row.totals,
          }))}
        />
      )}
      {summary.byType.length === 0 ? null : (
        <BreakdownTable
          caption={t('expenses.months.byType')}
          heading={t('expenses.months.type')}
          currency={currency}
          rows={summary.byType.map((row) => ({
            key: row.category.id,
            name: row.category.name,
            totals: row.totals,
          }))}
        />
      )}
    </section>
  );
}

function BreakdownTable({
  caption,
  heading,
  currency,
  rows,
}: {
  caption: string;
  heading: string;
  currency: string;
  rows: { key: string; name: string; totals: ExpenseTotals }[];
}) {
  const { t } = useTranslation();
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <caption className="pb-2 text-start font-semibold text-content">{caption}</caption>
        <thead className="text-content-muted">
          <tr>
            <th scope="col" className="py-1 pe-4 text-start font-medium">
              {heading}
            </th>
            <th scope="col" className="py-1 pe-4 text-end font-medium">
              {t('expenses.months.linesColumn')}
            </th>
            <th scope="col" className="py-1 pe-4 text-end font-medium">
              {t('expenses.months.claimedColumn')}
            </th>
            <th scope="col" className="py-1 pe-4 text-end font-medium">
              {t('expenses.months.waitingColumn')}
            </th>
            <th scope="col" className="py-1 text-end font-medium">
              {t('expenses.months.approvedColumn')}
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border-subtle">
          {rows.map((row) => (
            <tr key={row.key}>
              <th scope="row" className="py-1 pe-4 text-start font-normal" dir="auto">
                {row.name}
              </th>
              <td className="py-1 pe-4 text-end tabular-nums">{row.totals.lines}</td>
              <td className="py-1 pe-4 text-end">
                <Amount value={row.totals.claimed} currency={currency} />
              </td>
              <td className="py-1 pe-4 text-end tabular-nums">{row.totals.waiting}</td>
              <td className="py-1 text-end">
                <Amount value={row.totals.approved} currency={currency} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * The lines waiting, by person, each with a tick box; a person's own lines
 * cannot be ticked, as somebody else decides them.
 */
function WaitingLines({
  lines,
  ownId,
  selected,
  onChange,
}: {
  lines: readonly ExpenseClaimRow[];
  ownId: string | null;
  selected: ReadonlySet<string>;
  onChange: (next: ReadonlySet<string>) => void;
}) {
  const { t } = useTranslation();
  const { paths, locale } = useOperations();
  const people = useMemo(() => {
    const byPerson = new Map<string, { name: string; lines: ExpenseClaimRow[] }>();
    for (const line of lines) {
      const entry = byPerson.get(line.claimant.id) ?? { name: line.claimant.name, lines: [] };
      entry.lines.push(line);
      byPerson.set(line.claimant.id, entry);
    }
    return [...byPerson].sort(([, a], [, b]) => a.name.localeCompare(b.name, locale));
  }, [lines, locale]);
  const toggle = (ids: readonly string[], on: boolean) => {
    const next = new Set(selected);
    for (const id of ids) {
      if (on) {
        next.add(id);
      } else {
        next.delete(id);
      }
    }
    onChange(next);
  };

  return (
    <div className="flex flex-col gap-4">
      {people.map(([personId, person]) => {
        const own = personId === ownId;
        const ids = person.lines.map((line) => line.id);
        const all = ids.every((id) => selected.has(id));
        return (
          <fieldset
            key={personId}
            className="flex flex-col gap-1 rounded-lg border border-border-subtle p-3"
          >
            <legend className="px-1 text-sm font-semibold text-content">
              {own ? (
                <span dir="auto">{person.name}</span>
              ) : (
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={all}
                    aria-label={t('expenses.months.selectPerson', { name: person.name })}
                    onChange={(event) => toggle(ids, event.target.checked)}
                  />
                  <span dir="auto">{person.name}</span>
                </label>
              )}
            </legend>
            {own ? (
              <p className="text-xs text-content-muted">{t('expenses.months.ownLine')}</p>
            ) : null}
            <ul className="flex flex-col divide-y divide-border-subtle">
              {person.lines.map((line) => (
                <li key={line.id} className="flex flex-wrap items-center gap-3 py-2 text-sm">
                  <input
                    type="checkbox"
                    disabled={own}
                    checked={selected.has(line.id)}
                    aria-label={t('expenses.months.selectLine', { reference: line.reference })}
                    onChange={(event) => toggle([line.id], event.target.checked)}
                  />
                  <AppLink to={paths.expenseClaim(line.id)} ltr>
                    {line.reference}
                  </AppLink>
                  <span className="text-content-muted">
                    {formatCalendarDate(line.spentOn, { locale })}
                  </span>
                  <span dir="auto">{line.category.name}</span>
                  <span className="min-w-0 flex-1 truncate text-content-muted" dir="auto">
                    {line.description}
                  </span>
                  <Amount value={line.amount} currency={line.currency} strong />
                </li>
              ))}
            </ul>
          </fieldset>
        );
      })}
    </div>
  );
}

/** A refusal, with a way to reload when the lines or the month moved first. */
function MonthFailure({ error, onReload }: { error: unknown; onReload: () => void }) {
  const { t } = useTranslation();
  const code = errorCode(error);
  const reload =
    code === 'claims_not_approved' || code === 'version_conflict' ? (
      <button type="button" className={buttonClass.secondary} onClick={onReload}>
        {t('expenses.months.reload')}
      </button>
    ) : undefined;
  return <ExpenseFailure error={error} actions={reload} />;
}

function DecideManyDialog({
  kind,
  lines,
  payroll,
  onClose,
  onDone,
}: {
  kind: 'approve' | 'reject';
  lines: readonly ExpenseClaimRow[];
  payroll: boolean;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const { client } = useOperations();
  const queries = useQueryClient();
  const idPrefix = useId();
  const [settleVia, setSettleVia] = useState<'direct' | 'payroll'>('direct');
  const [reason, setReason] = useState('');
  const [tried, setTried] = useState(false);
  const problem =
    kind === 'reject' && reason.trim() === '' ? t('expenses.reject.reasonRequired') : null;
  const claims = lines.map((line) => ({ claimId: line.id, expectedVersion: line.version }));
  const decide = useMutation({
    mutationFn: async () => {
      if (kind === 'approve') {
        await client.POST('/v1/expenses/approve', { body: { claims, settleVia } });
      } else {
        await client.POST('/v1/expenses/reject', { body: { claims, reason: reason.trim() } });
      }
    },
    onSuccess: onDone,
  });
  const reload = () => {
    onClose();
    void queries.invalidateQueries({ queryKey: ['expenses'] });
  };
  const currency = lines[0]?.currency ?? null;
  const total = sumAmounts(lines.map((line) => line.amount));
  const formId = `${idPrefix}-decide`;

  return (
    <Dialog
      title={t(
        kind === 'approve' ? 'expenses.months.approveTitle' : 'expenses.months.rejectTitle',
        { count: lines.length },
      )}
      onClose={onClose}
      footer={
        <>
          <button type="button" className={buttonClass.secondary} onClick={onClose}>
            {t('expenses.cancel')}
          </button>
          <button
            type="submit"
            form={formId}
            className={kind === 'approve' ? buttonClass.primary : buttonClass.danger}
            disabled={decide.isPending}
          >
            {kind === 'approve'
              ? decide.isPending
                ? t('expenses.approve.pending')
                : t('expenses.approve.action')
              : decide.isPending
                ? t('expenses.reject.pending')
                : t('expenses.reject.action')}
          </button>
        </>
      }
    >
      <form
        id={formId}
        className="flex flex-col gap-3"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          setTried(true);
          if (problem === null) {
            decide.mutate();
          }
        }}
      >
        {kind === 'approve' ? (
          <>
            <p>
              {t('expenses.months.approveIntro')}{' '}
              <Amount value={total} currency={currency} strong />
            </p>
            {payroll ? (
              <fieldset className="flex flex-col gap-2">
                <legend className="mb-1 text-sm font-medium text-content">
                  {t('expenses.approve.settleVia')}
                </legend>
                {(['direct', 'payroll'] as const).map((option) => (
                  <label key={option} className="flex items-center gap-2 text-sm text-content">
                    <input
                      type="radio"
                      name="settleVia"
                      value={option}
                      checked={settleVia === option}
                      onChange={() => setSettleVia(option)}
                    />
                    {t(`expenses.settleVia.${option}`)}
                  </label>
                ))}
              </fieldset>
            ) : (
              <p className="text-sm text-content-muted">{t('expenses.approve.directOnly')}</p>
            )}
          </>
        ) : (
          <>
            <p>{t('expenses.months.rejectIntro')}</p>
            <Field
              label={t('expenses.reject.reason')}
              hint={tried && problem !== null ? problem : t('expenses.reject.reasonHint')}
            >
              {(id, describedBy) => (
                <textarea
                  id={id}
                  rows={3}
                  dir="auto"
                  required
                  maxLength={1000}
                  aria-describedby={describedBy}
                  aria-invalid={tried && problem !== null}
                  className={inputClass}
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                />
              )}
            </Field>
          </>
        )}
        {decide.isError ? <MonthFailure error={decide.error} onReload={reload} /> : null}
      </form>
    </Dialog>
  );
}

function CloseDialog({
  month,
  onClose,
  onDone,
}: {
  month: string;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const { client, locale } = useOperations();
  const close = useMutation({
    mutationFn: async () =>
      (await client.POST('/v1/expenses/months/{month}/close', { params: { path: { month } } }))
        .data!,
    onSuccess: onDone,
  });
  return (
    <Dialog
      title={t('expenses.months.closeTitle', { month: monthName(month, locale) })}
      onClose={onClose}
      footer={
        <>
          <button type="button" className={buttonClass.secondary} onClick={onClose}>
            {t('expenses.cancel')}
          </button>
          <button
            type="button"
            className={buttonClass.primary}
            disabled={close.isPending}
            onClick={() => close.mutate()}
          >
            {close.isPending ? t('expenses.months.closing') : t('expenses.months.close')}
          </button>
        </>
      }
    >
      <p>{t('expenses.months.closeIntro')}</p>
      {close.isError ? <ExpenseFailure error={close.error} /> : null}
    </Dialog>
  );
}

function ReopenDialog({
  month,
  version,
  onClose,
  onDone,
}: {
  month: string;
  version: number;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const { client, locale } = useOperations();
  const [reason, setReason] = useState('');
  const [tried, setTried] = useState(false);
  const problem = reason.trim() === '' ? t('expenses.months.reopenReasonRequired') : null;
  const reopen = useMutation({
    mutationFn: async () =>
      (
        await client.POST('/v1/expenses/months/{month}/reopen', {
          params: { path: { month } },
          body: { expectedVersion: version, reason: reason.trim() },
        })
      ).data!,
    onSuccess: onDone,
  });
  return (
    <Dialog
      title={t('expenses.months.reopenTitle', { month: monthName(month, locale) })}
      onClose={onClose}
      footer={
        <>
          <button type="button" className={buttonClass.secondary} onClick={onClose}>
            {t('expenses.cancel')}
          </button>
          <button
            type="submit"
            form="expense-month-reopen"
            className={buttonClass.primary}
            disabled={reopen.isPending}
          >
            {reopen.isPending ? t('expenses.months.reopening') : t('expenses.months.reopen')}
          </button>
        </>
      }
    >
      <form
        id="expense-month-reopen"
        className="flex flex-col gap-3"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          setTried(true);
          if (problem === null) {
            reopen.mutate();
          }
        }}
      >
        <p>{t('expenses.months.reopenIntro')}</p>
        <Field
          label={t('expenses.months.reopenReason')}
          hint={tried && problem !== null ? problem : t('expenses.months.reopenReasonHint')}
        >
          {(id, describedBy) => (
            <textarea
              id={id}
              rows={3}
              dir="auto"
              required
              maxLength={1000}
              aria-describedby={describedBy}
              aria-invalid={tried && problem !== null}
              className={inputClass}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          )}
        </Field>
        {reopen.isError ? <ExpenseFailure error={reopen.error} /> : null}
      </form>
    </Dialog>
  );
}
