import { formatCurrency, formatNumber, useTranslation } from '@integr8/i18n';
import { utcMonthOf } from '@integr8/core';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { useState, type FormEvent } from 'react';
import { Badge, Panel } from '~/features/platform/components/platform-bits';
import { Button, EmptyState, ErrorState, Field, LoadingState } from '~/components/ui';
import { messageForError } from '~/lib/errors';
import { formatWhen } from '~/lib/platform-format';
import { platformClient } from '~/features/platform/session';

/**
 * What each company's files cost Integr8 in a month (P48).
 *
 * Every company's bucket is metered on its own, so its statement is its own
 * cost at Cloudflare's rates plus its plan's margin, in dollars. Staff invoice
 * from it in the company's currency, at the month's rate they enter here. A
 * closed month (from the 2nd of the next) shows the statements as written,
 * which never change; this month shows the figures so far.
 */

const statementsKey = (month: string) => ['platform', 'storage', 'statements', month] as const;
const ratesKey = ['platform', 'storage', 'rates'] as const;

interface StatementLine {
  tenantId: string;
  name: string;
  slug: string;
  currency: string;
  perUsd: number | null;
  totalLocal: number | null;
  statement: {
    gbMonths: number;
    classAOperations: number | null;
    classBOperations: number | null;
    storageUsd: number;
    operationsUsd: number;
    marginPct: number;
    marginUsd: number;
    totalUsd: number;
  };
}

/** Commas, quotes and line breaks are what CSV escapes; everything else passes. */
function csvCell(value: string | number | null): string {
  if (value === null) {
    return '';
  }
  const text = String(value);
  return /[",\n\r]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** The month's statements as a CSV file, in full precision, for the invoices. */
export function statementsCsv(month: string, items: readonly StatementLine[]): string {
  const header = [
    'month',
    'company',
    'short_name',
    'gb_months',
    'class_a_operations',
    'class_b_operations',
    'storage_usd',
    'operations_usd',
    'margin_pct',
    'margin_usd',
    'total_usd',
    'currency',
    'per_usd',
    'total_local',
  ];
  const rows = items.map((line) =>
    [
      month,
      line.name,
      line.slug,
      line.statement.gbMonths,
      line.statement.classAOperations,
      line.statement.classBOperations,
      line.statement.storageUsd,
      line.statement.operationsUsd,
      line.statement.marginPct,
      line.statement.marginUsd,
      line.statement.totalUsd,
      line.currency,
      line.perUsd,
      line.totalLocal,
    ]
      .map(csvCell)
      .join(','),
  );
  return `${[header.join(','), ...rows].join('\r\n')}\r\n`;
}

function saveFile(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export function StorageStatementsPanel() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const [month, setMonth] = useState(() => utcMonthOf(new Date()));
  const usd = (value: number) => formatCurrency(value, 'USD', { locale });

  const statements = useQuery({
    queryKey: statementsKey(month),
    queryFn: async () => {
      const { data } = await platformClient().GET('/v1/platform/storage/statements', {
        params: { query: { month } },
      });
      return data!;
    },
    placeholderData: keepPreviousData,
  });

  const data = statements.data;
  // Every currency a company on the list is invoiced in, with or without a rate yet.
  const currencies =
    data === undefined
      ? []
      : [...new Set(data.items.map((line) => line.currency))].filter((code) => code !== 'USD');

  return (
    <Panel
      title={t('platform.storage.statements.title')}
      description={t('platform.storage.statements.description')}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-sm">
            <span className="text-content-muted">{t('platform.storage.statements.month')}</span>
            <input
              type="month"
              value={month}
              onChange={(event) => {
                if (/^\d{4}-\d{2}$/u.test(event.target.value)) {
                  setMonth(event.target.value);
                }
              }}
              className="rounded-md border border-border-subtle bg-surface px-2 py-1 text-content"
            />
          </label>
          <Button
            variant="secondary"
            disabled={data === undefined || data.items.length === 0}
            onClick={() => {
              if (data !== undefined) {
                saveFile(
                  new Blob([statementsCsv(data.month, data.items)], { type: 'text/csv' }),
                  `storage-statements-${data.month}.csv`,
                );
              }
            }}
          >
            {t('platform.storage.statements.download')}
          </Button>
        </div>
      }
    >
      {statements.isPending ? <LoadingState /> : null}
      {statements.isError ? <ErrorState onRetry={() => void statements.refetch()} /> : null}
      {data === undefined ? null : (
        <div className="flex flex-col gap-4">
          <p className="text-sm">
            {data.closed ? (
              <Badge tone="ok">{t('platform.storage.statements.closed')}</Badge>
            ) : (
              <Badge tone="warning">{t('platform.storage.statements.soFar')}</Badge>
            )}{' '}
            <span className="text-content-muted">
              {t('platform.storage.statements.rateLine', {
                storage: formatNumber(data.rate.storageUsdPerGbMonth, {
                  locale,
                  maximumFractionDigits: 6,
                }),
                classA: formatNumber(data.rate.classAUsdPerMillion, { locale }),
                classB: formatNumber(data.rate.classBUsdPerMillion, { locale }),
              })}
            </span>
          </p>
          {data.items.length === 0 ? (
            <EmptyState title={t('platform.storage.statements.none')} />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-sm">
                <thead>
                  <tr className="border-b border-border-subtle text-content-muted">
                    <th scope="col" className="py-1 text-start">
                      {t('platform.storage.statements.company')}
                    </th>
                    <th scope="col" className="py-1 text-end">
                      {t('platform.storage.statements.gbMonths')}
                    </th>
                    <th scope="col" className="py-1 text-end">
                      {t('platform.storage.statements.storageUsd')}
                    </th>
                    <th scope="col" className="py-1 text-end">
                      {t('platform.storage.statements.operationsUsd')}
                    </th>
                    <th scope="col" className="py-1 text-end">
                      {t('platform.storage.statements.margin')}
                    </th>
                    <th scope="col" className="py-1 text-end">
                      {t('platform.storage.statements.totalUsd')}
                    </th>
                    <th scope="col" className="py-1 text-end">
                      {t('platform.storage.statements.totalLocal')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((line) => (
                    <tr key={line.tenantId} className="border-b border-border-subtle">
                      <td className="py-1">
                        <Link
                          to={`/platform/companies/${line.tenantId}`}
                          className="text-content underline-offset-2 hover:underline"
                        >
                          {line.name}
                        </Link>
                        <span className="ms-2 font-mono text-xs text-content-muted">
                          {line.slug}
                        </span>
                      </td>
                      <td className="py-1 text-end tabular-nums">
                        {formatNumber(line.statement.gbMonths, {
                          locale,
                          maximumFractionDigits: 3,
                        })}
                      </td>
                      <td className="py-1 text-end tabular-nums">
                        {usd(line.statement.storageUsd)}
                      </td>
                      <td className="py-1 text-end tabular-nums">
                        {usd(line.statement.operationsUsd)}
                      </td>
                      <td className="py-1 text-end tabular-nums">
                        {usd(line.statement.marginUsd)}{' '}
                        <span className="text-xs text-content-muted">
                          ({formatNumber(line.statement.marginPct, { locale })}%)
                        </span>
                      </td>
                      <td className="py-1 text-end font-medium tabular-nums">
                        {usd(line.statement.totalUsd)}
                      </td>
                      <td className="py-1 text-end tabular-nums">
                        {line.totalLocal === null ? (
                          <span className="text-content-muted">
                            {t('platform.storage.statements.noRate', { currency: line.currency })}
                          </span>
                        ) : (
                          formatCurrency(line.totalLocal, line.currency, { locale })
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <th scope="row" className="py-1 text-start">
                      {t('platform.storage.statements.total')}
                    </th>
                    <td colSpan={4} />
                    <td className="py-1 text-end font-semibold tabular-nums">
                      {usd(data.totalUsd)}
                    </td>
                    <td />
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
          {currencies.length === 0 ? null : (
            <div className="flex flex-col gap-2">
              <h3 className="text-sm font-semibold text-content">
                {t('platform.storage.statements.exchangeTitle', { month: data.month })}
              </h3>
              <p className="text-sm text-content-muted">
                {t('platform.storage.statements.exchangeHint')}
              </p>
              {currencies.map((currency) => (
                <ExchangeRateForm
                  key={`${data.month}:${currency}`}
                  month={data.month}
                  currency={currency}
                  current={
                    data.exchangeRates.find((rate) => rate.currency === currency)?.perUsd ?? null
                  }
                />
              ))}
            </div>
          )}
        </div>
      )}
    </Panel>
  );
}

function ExchangeRateForm({
  month,
  currency,
  current,
}: {
  month: string;
  currency: string;
  current: number | null;
}) {
  const { t } = useTranslation();
  const queries = useQueryClient();
  const [perUsd, setPerUsd] = useState(current === null ? '' : String(current));
  const save = useMutation({
    mutationFn: async () => {
      await platformClient().PUT('/v1/platform/storage/exchange-rates', {
        body: { month, currency, perUsd: Number(perUsd) },
      });
    },
    onSuccess: () => void queries.invalidateQueries({ queryKey: statementsKey(month) }),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    save.mutate();
  };
  const valid = Number(perUsd) > 0;
  return (
    <form onSubmit={submit} noValidate className="flex flex-wrap items-end gap-2">
      <Field
        label={t('platform.storage.statements.perUsd', { currency })}
        type="number"
        min={0}
        step="0.0001"
        value={perUsd}
        onChange={(event) => setPerUsd(event.target.value)}
        {...(save.isError ? { error: messageForError(save.error, t) } : {})}
      />
      <Button type="submit" variant="secondary" busy={save.isPending} disabled={!valid}>
        {t('platform.storage.statements.saveRate')}
      </Button>
    </form>
  );
}

/** Cloudflare's rates, from a month on: a change applies to this month or a later one only. */
export function StorageRatesPanel() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const queries = useQueryClient();
  const thisMonth = utcMonthOf(new Date());
  const [adding, setAdding] = useState(false);
  const [month, setMonth] = useState(thisMonth);
  const [storage, setStorage] = useState('');
  const [classA, setClassA] = useState('');
  const [classB, setClassB] = useState('');
  const [note, setNote] = useState('');

  const rates = useQuery({
    queryKey: ratesKey,
    queryFn: async () => {
      const { data } = await platformClient().GET('/v1/platform/storage/rates');
      return data!.items;
    },
  });

  const save = useMutation({
    mutationFn: async () => {
      await platformClient().PUT('/v1/platform/storage/rates/{month}', {
        params: { path: { month } },
        body: {
          storageUsdPerGbMonth: Number(storage),
          classAUsdPerMillion: Number(classA),
          classBUsdPerMillion: Number(classB),
          note: note.trim() === '' ? null : note.trim(),
        },
      });
    },
    onSuccess: () => {
      setAdding(false);
      void queries.invalidateQueries({ queryKey: ratesKey });
      void queries.invalidateQueries({ queryKey: ['platform', 'storage'] });
    },
  });

  const startAdding = () => {
    const latest = rates.data?.at(-1);
    setStorage(latest === undefined ? '' : String(latest.storageUsdPerGbMonth));
    setClassA(latest === undefined ? '' : String(latest.classAUsdPerMillion));
    setClassB(latest === undefined ? '' : String(latest.classBUsdPerMillion));
    setNote('');
    setMonth(thisMonth);
    setAdding(true);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    save.mutate();
  };

  return (
    <Panel
      title={t('platform.storage.rates.title')}
      description={t('platform.storage.rates.description')}
      actions={
        adding ? null : (
          <Button variant="secondary" onClick={startAdding}>
            {t('platform.storage.rates.change')}
          </Button>
        )
      }
    >
      {rates.isPending ? <LoadingState /> : null}
      {rates.isError ? <ErrorState onRetry={() => void rates.refetch()} /> : null}
      {rates.data === undefined ? null : (
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="border-b border-border-subtle text-content-muted">
              <th scope="col" className="py-1 text-start">
                {t('platform.storage.rates.from')}
              </th>
              <th scope="col" className="py-1 text-end">
                {t('platform.storage.rates.storage')}
              </th>
              <th scope="col" className="py-1 text-end">
                {t('platform.storage.rates.classA')}
              </th>
              <th scope="col" className="py-1 text-end">
                {t('platform.storage.rates.classB')}
              </th>
              <th scope="col" className="py-1 text-start ps-4">
                {t('platform.storage.rates.note')}
              </th>
            </tr>
          </thead>
          <tbody>
            {[...rates.data].reverse().map((rate) => (
              <tr key={rate.validFrom} className="border-b border-border-subtle">
                <td className="py-1">
                  {rate.validFrom.startsWith('2000-01')
                    ? t('platform.storage.rates.always')
                    : rate.validFrom.slice(0, 7)}
                </td>
                <td className="py-1 text-end tabular-nums">
                  {formatNumber(rate.storageUsdPerGbMonth, { locale, maximumFractionDigits: 6 })}
                </td>
                <td className="py-1 text-end tabular-nums">
                  {formatNumber(rate.classAUsdPerMillion, { locale, maximumFractionDigits: 6 })}
                </td>
                <td className="py-1 text-end tabular-nums">
                  {formatNumber(rate.classBUsdPerMillion, { locale, maximumFractionDigits: 6 })}
                </td>
                <td className="py-1 ps-4 text-content-muted">
                  {rate.note ?? ''} <span className="text-xs">{formatWhen(rate.createdAt)}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {adding ? (
        <form onSubmit={submit} noValidate className="mt-4 flex flex-col gap-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-sm">
              <span className="font-medium text-content">{t('platform.storage.rates.from')}</span>
              <input
                type="month"
                min={thisMonth}
                value={month}
                onChange={(event) => setMonth(event.target.value)}
                className="rounded-md border border-border-subtle bg-surface px-3 py-2 text-content"
              />
            </label>
            <Field
              label={t('platform.storage.rates.storage')}
              type="number"
              min={0}
              step="0.000001"
              value={storage}
              onChange={(event) => setStorage(event.target.value)}
            />
            <Field
              label={t('platform.storage.rates.classA')}
              type="number"
              min={0}
              step="0.000001"
              value={classA}
              onChange={(event) => setClassA(event.target.value)}
            />
            <Field
              label={t('platform.storage.rates.classB')}
              type="number"
              min={0}
              step="0.000001"
              value={classB}
              onChange={(event) => setClassB(event.target.value)}
            />
            <Field
              label={t('platform.storage.rates.note')}
              maxLength={200}
              value={note}
              onChange={(event) => setNote(event.target.value)}
              {...(save.isError ? { error: messageForError(save.error, t) } : {})}
            />
          </div>
          <div className="flex gap-2">
            <Button
              type="submit"
              busy={save.isPending}
              disabled={
                !/^\d{4}-\d{2}$/u.test(month) ||
                storage.trim() === '' ||
                classA.trim() === '' ||
                classB.trim() === ''
              }
            >
              {t('platform.storage.rates.save')}
            </Button>
            <Button type="button" variant="secondary" onClick={() => setAdding(false)}>
              {t('common.cancel')}
            </Button>
          </div>
        </form>
      ) : null}
    </Panel>
  );
}

/** Companies whose own Cloudflare key stopped working: their uploads are refused (P48 D6). */
export function FailingAccountsPanel({
  items,
}: {
  items: readonly {
    tenantId: string;
    name: string;
    slug: string;
    problem: string;
    problemSince: string | null;
  }[];
}) {
  const { t } = useTranslation();
  if (items.length === 0) {
    return null;
  }
  return (
    <Panel
      title={t('platform.storage.failing.title')}
      description={t('platform.storage.failing.description')}
    >
      <ul className="flex flex-col gap-2 text-sm">
        {items.map((row) => (
          <li
            key={row.tenantId}
            className="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle pb-2"
          >
            <Link
              to={`/platform/companies/${row.tenantId}`}
              className="text-content underline-offset-2 hover:underline"
            >
              {row.name} <span className="font-mono text-xs text-content-muted">{row.slug}</span>
            </Link>
            <span className="flex flex-wrap items-center gap-3">
              <Badge tone="danger">{t('platform.storage.failing.badge')}</Badge>
              <span className="text-danger">{row.problem}</span>
              {row.problemSince === null ? null : (
                <span className="text-content-muted">{formatWhen(row.problemSince)}</span>
              )}
            </span>
          </li>
        ))}
      </ul>
    </Panel>
  );
}
