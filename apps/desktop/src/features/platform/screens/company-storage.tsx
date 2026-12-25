import { ApiRequestError } from '@integr8/api-client';
import { formatCurrency, formatNumber, useTranslation } from '@integr8/i18n';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Badge, Panel } from '~/features/platform/components/platform-bits';
import { Button, ErrorState, Field, LoadingState } from '~/components/ui';
import { messageForError } from '~/lib/errors';
import { formatBytes, formatWhen } from '~/lib/platform-format';
import { platformClient } from '~/features/platform/session';

/**
 * A company's file storage on its page in the staff app (P48).
 *
 * By default its files live in a bucket of its own in Integr8's Cloudflare
 * account, and it is charged that bucket's cost: this month so far and the
 * closed months' statements. A company that asks can keep its files in its
 * own Cloudflare account instead; staff enter its key here, the server checks
 * it before anything changes, and the worker copies the files across. The key
 * itself is never shown again, only its last characters.
 */

const JURISDICTIONS = ['default', 'eu', 'fedramp'] as const;
type Jurisdiction = (typeof JURISDICTIONS)[number];

const storageKey = (tenantId: string) => ['platform', 'company', tenantId, 'storage'] as const;
const accountKey = (tenantId: string) =>
  ['platform', 'company', tenantId, 'storage', 'account'] as const;

export function CompanyStoragePanel({ tenantId }: { tenantId: string }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const usd = (value: number) => formatCurrency(value, 'USD', { locale });

  const storage = useQuery({
    queryKey: storageKey(tenantId),
    queryFn: async () => {
      const { data } = await platformClient().GET('/v1/platform/companies/{tenantId}/storage', {
        params: { path: { tenantId } },
      });
      return data!;
    },
  });

  const account = useQuery({
    queryKey: accountKey(tenantId),
    queryFn: async () => {
      const { data } = await platformClient().GET(
        '/v1/platform/companies/{tenantId}/storage/account',
        { params: { path: { tenantId } } },
      );
      return data!;
    },
    // While files move, the progress is worth watching.
    refetchInterval: (query) => (query.state.data?.move?.status === 'running' ? 5_000 : false),
  });

  return (
    <Panel
      title={t('platform.companyStorage.title')}
      description={t('platform.companyStorage.description')}
    >
      {storage.isPending || account.isPending ? <LoadingState /> : null}
      {storage.isError ? <ErrorState onRetry={() => void storage.refetch()} /> : null}
      {account.isError ? <ErrorState onRetry={() => void account.refetch()} /> : null}
      {storage.data === undefined || account.data === undefined ? null : (
        <div className="flex flex-col gap-5">
          <dl className="grid grid-cols-2 gap-4 text-sm sm:grid-cols-4">
            <Fact
              label={t('platform.companyStorage.where')}
              value={
                account.data.owner === 'company'
                  ? t('platform.companyStorage.ownAccount')
                  : t('platform.companyStorage.integr8Account')
              }
            />
            <Fact
              label={t('platform.companyStorage.stored')}
              value={formatBytes(storage.data.usage.totalBytes)}
            />
            {storage.data.thisMonth === null ? null : (
              <>
                <Fact
                  label={t('platform.companyStorage.thisMonth')}
                  value={usd(storage.data.thisMonth.totalUsd)}
                />
                <Fact
                  label={t('platform.companyStorage.gbMonths')}
                  value={formatNumber(storage.data.thisMonth.gbMonths, {
                    locale,
                    maximumFractionDigits: 3,
                  })}
                />
              </>
            )}
          </dl>

          {account.data.owner === 'company' ? (
            <p className="text-sm text-content-muted">{t('platform.companyStorage.ownNoCharge')}</p>
          ) : null}

          {storage.data.statements.length === 0 ? null : (
            <div className="flex flex-col gap-2">
              <h3 className="text-sm font-semibold text-content">
                {t('platform.companyStorage.statements')}
              </h3>
              <table className="w-full border-collapse text-sm">
                <thead>
                  <tr className="border-b border-border-subtle text-content-muted">
                    <th scope="col" className="py-1 text-start">
                      {t('platform.storage.statements.month')}
                    </th>
                    <th scope="col" className="py-1 text-end">
                      {t('platform.storage.statements.gbMonths')}
                    </th>
                    <th scope="col" className="py-1 text-end">
                      {t('platform.storage.statements.margin')}
                    </th>
                    <th scope="col" className="py-1 text-end">
                      {t('platform.storage.statements.totalUsd')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {storage.data.statements.map((row) => (
                    <tr key={row.id} className="border-b border-border-subtle">
                      <td className="py-1">{row.month}</td>
                      <td className="py-1 text-end tabular-nums">
                        {formatNumber(row.gbMonths, { locale, maximumFractionDigits: 3 })}
                      </td>
                      <td className="py-1 text-end tabular-nums">{usd(row.marginUsd)}</td>
                      <td className="py-1 text-end font-medium tabular-nums">
                        {usd(row.totalUsd)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <AccountSection tenantId={tenantId} view={account.data} />
        </div>
      )}
    </Panel>
  );
}

interface AccountView {
  owner: 'integr8' | 'company';
  keyConfigured: boolean;
  account: {
    accountId: string;
    bucket: string;
    jurisdiction: Jurisdiction;
    keyHint: string;
    hasAnalyticsToken: boolean;
    status: 'active' | 'failing' | 'leaving';
    checkedAt: string;
    problem: string | null;
    problemSince: string | null;
  } | null;
  move: {
    status: 'running' | 'done' | 'abandoned';
    fromOwner: 'integr8' | 'company';
    toOwner: 'integr8' | 'company';
    filesTotal: number;
    filesMoved: number;
    bytesMoved: number;
    lastError: string | null;
    startedAt: string;
    finishedAt: string | null;
  } | null;
  instructions: { bucket: string; corsRules: string };
}

function AccountSection({ tenantId, view }: { tenantId: string; view: AccountView }) {
  const { t } = useTranslation();
  const queries = useQueryClient();
  const [mode, setMode] = useState<'idle' | 'set' | 'return'>('idle');
  const refresh = () => {
    void queries.invalidateQueries({ queryKey: storageKey(tenantId) });
  };

  const check = useMutation({
    mutationFn: async () => {
      await platformClient().POST('/v1/platform/companies/{tenantId}/storage/account/check', {
        params: { path: { tenantId } },
      });
    },
    onSuccess: refresh,
  });

  const running = view.move?.status === 'running';
  const account = view.account;

  return (
    <div className="flex flex-col gap-3 border-t border-border-subtle pt-4">
      <h3 className="text-sm font-semibold text-content">
        {t('platform.companyStorage.account.title')}
      </h3>

      {view.move === null || view.move.status === 'abandoned' ? null : (
        <MoveProgress move={view.move} />
      )}

      {account === null ? (
        <p className="text-sm text-content-muted">{t('platform.companyStorage.account.none')}</p>
      ) : (
        <dl className="grid grid-cols-2 gap-4 text-sm sm:grid-cols-3">
          <Fact label={t('platform.companyStorage.account.accountId')} value={account.accountId} />
          <Fact label={t('platform.companyStorage.account.bucket')} value={account.bucket} />
          <Fact
            label={t('platform.companyStorage.account.jurisdiction')}
            value={t(`platform.companyStorage.jurisdiction.${account.jurisdiction}`)}
          />
          <Fact
            label={t('platform.companyStorage.account.key')}
            value={t('platform.companyStorage.account.keyEnding', { hint: account.keyHint })}
          />
          <div className="flex flex-col gap-0.5">
            <dt className="text-content-muted">{t('platform.companyStorage.account.status')}</dt>
            <dd>
              <Badge
                tone={
                  account.status === 'active'
                    ? 'ok'
                    : account.status === 'failing'
                      ? 'danger'
                      : 'muted'
                }
              >
                {t(`platform.companyStorage.status.${account.status}`)}
              </Badge>
            </dd>
          </div>
          <Fact
            label={t('platform.companyStorage.account.checked')}
            value={formatWhen(account.checkedAt)}
          />
        </dl>
      )}

      {account?.problem === null || account?.problem === undefined ? null : (
        <p role="alert" className="rounded-md bg-danger-subtle px-3 py-2 text-sm text-danger">
          {t('platform.companyStorage.account.problem', { problem: account.problem })}
        </p>
      )}

      {view.keyConfigured ? null : (
        <p className="rounded-md bg-warning-subtle px-3 py-2 text-sm text-warning">
          {t('platform.companyStorage.account.keyMissing')}
        </p>
      )}

      {mode === 'idle' ? (
        <div className="flex flex-wrap gap-2">
          {view.owner === 'integr8' ? (
            <Button
              variant="secondary"
              disabled={!view.keyConfigured || running}
              onClick={() => setMode('set')}
            >
              {t('platform.companyStorage.account.useOwn')}
            </Button>
          ) : (
            <>
              <Button variant="secondary" busy={check.isPending} onClick={() => check.mutate()}>
                {t('platform.companyStorage.account.checkNow')}
              </Button>
              <Button
                variant="secondary"
                disabled={!view.keyConfigured || running}
                onClick={() => setMode('set')}
              >
                {t('platform.companyStorage.account.replaceKey')}
              </Button>
              <Button variant="ghost" disabled={running} onClick={() => setMode('return')}>
                {t('platform.companyStorage.account.goBack')}
              </Button>
            </>
          )}
        </div>
      ) : null}
      {check.isError ? (
        <p role="alert" className="text-sm text-danger">
          {messageForError(check.error, t)}
        </p>
      ) : null}

      {mode === 'set' ? (
        <AccountForm
          tenantId={tenantId}
          view={view}
          onDone={() => {
            setMode('idle');
            refresh();
          }}
          onCancel={() => setMode('idle')}
        />
      ) : null}
      {mode === 'return' ? (
        <ReturnForm
          tenantId={tenantId}
          onDone={() => {
            setMode('idle');
            refresh();
          }}
          onCancel={() => setMode('idle')}
        />
      ) : null}
    </div>
  );
}

function MoveProgress({ move }: { move: NonNullable<AccountView['move']> }) {
  const { t } = useTranslation();
  const where = (owner: 'integr8' | 'company') =>
    owner === 'company'
      ? t('platform.companyStorage.ownAccount')
      : t('platform.companyStorage.integr8Account');
  return (
    <div
      className={[
        'rounded-md px-3 py-2 text-sm',
        move.status === 'running'
          ? 'bg-warning-subtle text-warning'
          : 'bg-success-subtle text-success',
      ].join(' ')}
    >
      <p>
        {move.status === 'running'
          ? t('platform.companyStorage.move.running', {
              from: where(move.fromOwner),
              to: where(move.toOwner),
              moved: move.filesMoved,
              total: move.filesTotal,
              bytes: formatBytes(move.bytesMoved),
            })
          : t('platform.companyStorage.move.done', {
              to: where(move.toOwner),
              when: formatWhen(move.finishedAt ?? move.startedAt),
            })}
      </p>
      {move.lastError === null || move.status !== 'running' ? null : (
        <p className="mt-1 text-danger">
          {t('platform.companyStorage.move.lastError', { error: move.lastError })}
        </p>
      )}
    </div>
  );
}

/** The company's account and key; the server checks them before anything changes. */
function AccountForm({
  tenantId,
  view,
  onDone,
  onCancel,
}: {
  tenantId: string;
  view: AccountView;
  onDone: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const replacing = view.account !== null;
  const [accountId, setAccountId] = useState(view.account?.accountId ?? '');
  const [bucket, setBucket] = useState(view.account?.bucket ?? view.instructions.bucket);
  const [jurisdiction, setJurisdiction] = useState<Jurisdiction>(
    view.account?.jurisdiction ?? 'default',
  );
  const [accessKeyId, setAccessKeyId] = useState('');
  const [secretAccessKey, setSecretAccessKey] = useState('');
  const [analyticsToken, setAnalyticsToken] = useState('');
  const [reason, setReason] = useState('');
  const [copied, setCopied] = useState(false);

  const save = useMutation({
    mutationFn: async () => {
      await platformClient().PUT('/v1/platform/companies/{tenantId}/storage/account', {
        params: { path: { tenantId } },
        body: {
          accountId: accountId.trim(),
          bucket: bucket.trim(),
          jurisdiction,
          accessKeyId: accessKeyId.trim(),
          secretAccessKey: secretAccessKey.trim(),
          analyticsToken: analyticsToken.trim() === '' ? null : analyticsToken.trim(),
          reason: reason.trim(),
        },
      });
    },
    onSuccess: onDone,
  });

  // The check's own findings, in Cloudflare's terms: staff pass them on to
  // whoever set up the company's account.
  const problems =
    save.error instanceof ApiRequestError && save.error.code === 'storage_account_check_failed'
      ? save.error.details.map((detail) => detail.message)
      : [];

  const submit = (event: FormEvent) => {
    event.preventDefault();
    save.mutate();
  };

  const ready =
    /^[a-fA-F0-9]{32}$/u.test(accountId.trim()) &&
    bucket.trim().length >= 3 &&
    accessKeyId.trim().length >= 8 &&
    secretAccessKey.trim().length >= 8 &&
    reason.trim().length >= 5;

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-4">
      {replacing ? null : (
        <div className="flex flex-col gap-2 rounded-md border border-border-subtle p-3 text-sm">
          <p className="font-medium text-content">
            {t('platform.companyStorage.instructions.title')}
          </p>
          <ol className="list-decimal ps-5 text-content-muted">
            <li>
              {t('platform.companyStorage.instructions.bucket', {
                bucket: view.instructions.bucket,
              })}
            </li>
            <li>{t('platform.companyStorage.instructions.cors')}</li>
            <li>{t('platform.companyStorage.instructions.token')}</li>
            <li>{t('platform.companyStorage.instructions.analytics')}</li>
            <li>{t('platform.companyStorage.instructions.billing')}</li>
          </ol>
          <pre
            dir="ltr"
            className="max-h-48 overflow-auto rounded-md bg-surface-muted p-2 font-mono text-xs text-content"
          >
            {view.instructions.corsRules}
          </pre>
          <div>
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                void navigator.clipboard
                  .writeText(view.instructions.corsRules)
                  .then(() => setCopied(true));
              }}
            >
              {copied
                ? t('platform.companyStorage.instructions.copied')
                : t('platform.companyStorage.instructions.copyCors')}
            </Button>
          </div>
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field
          label={t('platform.companyStorage.account.accountId')}
          dir="ltr"
          maxLength={32}
          autoComplete="off"
          disabled={replacing}
          value={accountId}
          onChange={(event) => setAccountId(event.target.value)}
        />
        <Field
          label={t('platform.companyStorage.account.bucket')}
          dir="ltr"
          maxLength={63}
          autoComplete="off"
          disabled={replacing}
          value={bucket}
          onChange={(event) => setBucket(event.target.value)}
        />
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium text-content">
            {t('platform.companyStorage.account.jurisdiction')}
          </span>
          <select
            value={jurisdiction}
            disabled={replacing}
            onChange={(event) => setJurisdiction(event.target.value as Jurisdiction)}
            className="rounded-md border border-border-subtle bg-surface px-3 py-2 text-content"
          >
            {JURISDICTIONS.map((value) => (
              <option key={value} value={value}>
                {t(`platform.companyStorage.jurisdiction.${value}`)}
              </option>
            ))}
          </select>
        </label>
        <Field
          label={t('platform.companyStorage.account.accessKeyId')}
          dir="ltr"
          autoComplete="off"
          value={accessKeyId}
          onChange={(event) => setAccessKeyId(event.target.value)}
        />
        <Field
          label={t('platform.companyStorage.account.secretAccessKey')}
          type="password"
          dir="ltr"
          autoComplete="new-password"
          value={secretAccessKey}
          onChange={(event) => setSecretAccessKey(event.target.value)}
        />
        <Field
          label={t('platform.companyStorage.account.analyticsToken')}
          hint={t('platform.companyStorage.account.analyticsHint')}
          type="password"
          dir="ltr"
          autoComplete="new-password"
          value={analyticsToken}
          onChange={(event) => setAnalyticsToken(event.target.value)}
        />
        <Field
          label={t('platform.companyStorage.account.reason')}
          maxLength={500}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          {...(save.isError ? { error: messageForError(save.error, t) } : {})}
        />
      </div>
      {problems.length === 0 ? null : (
        <ul role="alert" className="list-disc ps-5 text-sm text-danger">
          {problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      )}
      <p className="text-sm text-content-muted">
        {replacing
          ? t('platform.companyStorage.account.replaceHint')
          : t('platform.companyStorage.account.moveHint')}
      </p>
      <div className="flex gap-2">
        <Button type="submit" busy={save.isPending} disabled={!ready}>
          {replacing
            ? t('platform.companyStorage.account.saveKey')
            : t('platform.companyStorage.account.checkAndMove')}
        </Button>
        <Button type="button" variant="secondary" onClick={onCancel}>
          {t('common.cancel')}
        </Button>
      </div>
    </form>
  );
}

/** Back to a new bucket in Integr8's account; the company's own bucket is emptied, not deleted. */
function ReturnForm({
  tenantId,
  onDone,
  onCancel,
}: {
  tenantId: string;
  onDone: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [reason, setReason] = useState('');
  const back = useMutation({
    mutationFn: async () => {
      await platformClient().POST('/v1/platform/companies/{tenantId}/storage/account/return', {
        params: { path: { tenantId } },
        body: { reason: reason.trim() },
      });
    },
    onSuccess: onDone,
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    back.mutate();
  };
  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-3">
      <p className="text-sm text-content-muted">
        {t('platform.companyStorage.account.goBackHint')}
      </p>
      <Field
        label={t('platform.companyStorage.account.reason')}
        maxLength={500}
        value={reason}
        onChange={(event) => setReason(event.target.value)}
        {...(back.isError ? { error: messageForError(back.error, t) } : {})}
      />
      <div className="flex gap-2">
        <Button type="submit" busy={back.isPending} disabled={reason.trim().length < 5}>
          {t('platform.companyStorage.account.goBack')}
        </Button>
        <Button type="button" variant="secondary" onClick={onCancel}>
          {t('common.cancel')}
        </Button>
      </div>
    </form>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-content-muted">{label}</dt>
      <dd className="font-medium break-all text-content">{value}</dd>
    </div>
  );
}
