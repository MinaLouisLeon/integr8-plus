import { formatCalendarDate, formatCurrency, useTranslation } from '@integr8/i18n';
import { useState, type ReactNode } from 'react';
import { buttonClass } from '../widgets/types.js';
import { type SubmissionDetail, useScreens } from './api.js';
import { Failure } from './parts.js';

type Result = SubmissionDetail['formActions']['results'][number];

/**
 * What a submitted form's actions did (P40), under its answers.
 *
 * The claims it made, the next forms it opened, the actions that could not be
 * done with **Make it now** for those who may run them again, the form that
 * opened this one, and the next forms still waiting for this person. Nothing
 * at all when the form has no actions and was opened by none.
 */
export function SubmissionActions({
  detail,
  onChanged,
}: {
  detail: SubmissionDetail;
  onChanged: (next: SubmissionDetail) => void;
}) {
  const { t } = useTranslation();
  const { client, paths } = useScreens();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(undefined);
  const { results, openedFrom, canRetry } = detail.formActions;
  // A skipped action did nothing because its condition was not met: nothing to show.
  const shown = results.filter((result) => result.outcome !== 'skipped');
  const failed = shown.filter((result) => result.outcome === 'failed');

  if (shown.length === 0 && openedFrom === null && detail.nextForms.length === 0) {
    return null;
  }

  const retry = async () => {
    setBusy(true);
    setError(undefined);
    try {
      onChanged(
        (
          await client.POST('/v1/submissions/{submissionId}/actions/retry', {
            params: {
              path: { submissionId: detail.submission.id },
              header: { 'Idempotency-Key': crypto.randomUUID() },
            },
          })
        ).data!,
      );
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="form-actions-heading" className="flex flex-col gap-3">
      <h2 id="form-actions-heading" className="text-lg font-semibold text-content">
        {t('submissions.actions.title')}
      </h2>

      {openedFrom === null ? null : (
        <p className="text-sm text-content">
          {t('submissions.actions.openedFrom')}{' '}
          <InsideLink to={paths.submission(openedFrom.submissionId)}>
            {openedFrom.formTitle}
          </InsideLink>
        </p>
      )}

      {detail.nextForms.length === 0 ? null : (
        <div
          role="status"
          className="flex flex-col gap-2 rounded-md border border-accent bg-surface-muted px-4 py-3"
        >
          <p className="text-sm font-semibold text-content">
            {t('submissions.actions.waiting', { count: detail.nextForms.length })}
          </p>
          <ul className="flex flex-col gap-2">
            {detail.nextForms.map((next) => (
              <NextFormRow key={next.submissionId} next={next} />
            ))}
          </ul>
        </div>
      )}

      {shown.length === 0 ? null : (
        <ul className="flex flex-col gap-2">
          {shown.map((result) => (
            <ResultRow key={result.actionId} result={result} />
          ))}
        </ul>
      )}

      {failed.length > 0 && canRetry ? (
        <div className="flex flex-col gap-2">
          <div>
            <button
              type="button"
              className={buttonClass.primary}
              disabled={busy}
              aria-busy={busy}
              onClick={() => void retry()}
            >
              {t('submissions.actions.retry')}
            </button>
          </div>
          <p className="text-xs text-content-muted">{t('submissions.actions.retryHint')}</p>
        </div>
      ) : null}
      {error === undefined ? null : <Failure error={error} />}
    </section>
  );
}

function NextFormRow({ next }: { next: SubmissionDetail['nextForms'][number] }) {
  const { t } = useTranslation();
  const { navigate, paths } = useScreens();
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 text-sm text-content">
      <span>
        {next.formTitle}
        <span className="ms-2 text-xs text-content-muted">
          {next.required ? t('submissions.actions.required') : t('submissions.actions.optional')}
        </span>
      </span>
      <button
        type="button"
        className={buttonClass.secondary}
        aria-label={t('submissions.actions.openNamed', { form: next.formTitle })}
        onClick={() => navigate(paths.submission(next.submissionId))}
      >
        {t('submissions.actions.open')}
      </button>
    </li>
  );
}

function ResultRow({ result }: { result: Result }) {
  const { t } = useTranslation();
  const { paths } = useScreens();

  if (result.outcome === 'failed') {
    return (
      <li className="flex flex-col gap-1 rounded-md bg-danger-subtle px-4 py-3 text-sm text-content">
        <span className="font-medium">{t(`submissions.actions.failed.${result.kind}`)}</span>
        <span>{result.reason ?? t('submissions.actions.failedNoReason')}</span>
      </li>
    );
  }

  if (result.kind === 'open_form') {
    const followUp = result.followUp;
    return (
      <li className="flex flex-wrap items-center gap-x-2 text-sm text-content">
        <span>{t('submissions.actions.opened')}</span>
        {followUp === null ? (
          <span className="text-content-muted">{t('submissions.actions.notVisible')}</span>
        ) : (
          <>
            <InsideLink to={paths.submission(followUp.submissionId)}>
              {followUp.formTitle}
            </InsideLink>
            <span className="text-xs text-content-muted">
              {followUp.required
                ? t('submissions.actions.required')
                : t('submissions.actions.optional')}
              {' · '}
              {t(`submissions.status.${followUp.status}`)}
            </span>
          </>
        )}
      </li>
    );
  }

  const claims =
    result.kind === 'expense_lines'
      ? result.lines.map((line) => ({ ...line, id: line.claimId }))
      : result.claim === null
        ? []
        : [{ ...result.claim, spentOn: null }];

  return (
    <li className="flex flex-col gap-1 text-sm text-content">
      <span>
        {result.kind === 'expense_lines'
          ? t('submissions.actions.claimsMade', { count: claims.length })
          : t('submissions.actions.claimMade')}
      </span>
      {claims.length === 0 ? (
        <span className="text-content-muted">{t('submissions.actions.notVisible')}</span>
      ) : (
        <ClaimTable claims={claims} />
      )}
    </li>
  );
}

interface ClaimRow {
  id: string;
  reference: string;
  status: string;
  spentOn: string | null;
  amount: string;
  payableAmount: string;
  currency: string;
}

function ClaimTable({ claims }: { claims: ClaimRow[] }) {
  const { t } = useTranslation();
  const { locale, paths } = useScreens();
  const money = (value: string, currency: string) =>
    formatCurrency(Number(value), currency, { locale });
  const dated = claims.some((claim) => claim.spentOn !== null);
  // The approved amount only where an approver changed it.
  const corrected = claims.some((claim) => Number(claim.payableAmount) !== Number(claim.amount));

  return (
    <table className="w-full text-start text-sm">
      <thead className="text-xs text-content-muted">
        <tr>
          <th className="py-1 pe-3 text-start font-medium">{t('submissions.actions.claim')}</th>
          {dated ? (
            <th className="py-1 pe-3 text-start font-medium">{t('submissions.actions.date')}</th>
          ) : null}
          <th className="py-1 pe-3 text-end font-medium">{t('submissions.actions.amount')}</th>
          {corrected ? (
            <th className="py-1 pe-3 text-end font-medium">{t('submissions.actions.approved')}</th>
          ) : null}
          <th className="py-1 text-start font-medium">{t('submissions.actions.status')}</th>
        </tr>
      </thead>
      <tbody>
        {claims.map((claim) => (
          <tr key={claim.id} className="border-t border-border-subtle">
            <td className="py-1 pe-3">
              {paths.expenseClaim === undefined ? (
                claim.reference
              ) : (
                <InsideLink to={paths.expenseClaim(claim.id)}>{claim.reference}</InsideLink>
              )}
            </td>
            {dated ? (
              <td className="py-1 pe-3">
                {claim.spentOn === null ? '' : formatCalendarDate(claim.spentOn, { locale })}
              </td>
            ) : null}
            <td className="py-1 pe-3 text-end tabular-nums">
              {money(claim.amount, claim.currency)}
            </td>
            {corrected ? (
              <td className="py-1 pe-3 text-end tabular-nums">
                {Number(claim.payableAmount) === Number(claim.amount)
                  ? ''
                  : money(claim.payableAmount, claim.currency)}
              </td>
            ) : null}
            <td className="py-1">
              {t(`expenses.status.${claim.status}`, { defaultValue: claim.status })}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** A link inside the app: a real link, followed through the app's own `navigate`. */
function InsideLink({ to, children }: { to: string; children: ReactNode }) {
  const { navigate } = useScreens();
  return (
    <a
      href={to}
      className="text-accent underline-offset-4 hover:underline"
      onClick={(event) => {
        event.preventDefault();
        navigate(to);
      }}
    >
      {children}
    </a>
  );
}
