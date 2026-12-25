import { useTranslation } from '@integr8/i18n';

/**
 * A monthly form's sheet (P49): which month it is for, and whether it is still
 * open. The dates are calendar days, so they are shown as written, in UTC.
 */

function calendarDate(day: string): Date {
  return new Date(`${day}T00:00:00Z`);
}

/** The month's last day, `YYYY-MM-DD`: day 0 of the next month. */
export function lastDayOf(periodStart: string): string {
  const start = calendarDate(periodStart);
  return new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0))
    .toISOString()
    .slice(0, 10);
}

export function monthName(periodStart: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(calendarDate(periodStart));
}

export function dayName(day: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  }).format(calendarDate(day));
}

export function MonthNote({
  submission,
  locale,
  canEdit,
}: {
  submission: { periodStart: string | null; status: string; missingAtClose: number | null };
  locale: string;
  canEdit: boolean;
}) {
  const { t } = useTranslation();
  if (submission.periodStart === null) {
    return null;
  }
  const open = submission.status === 'draft';
  return (
    <div
      role="note"
      className="flex flex-col gap-1 rounded-md bg-surface-muted px-4 py-3 text-sm text-content"
    >
      <p className="font-medium">
        {t('submissions.month.sheet', { month: monthName(submission.periodStart, locale) })}
      </p>
      {open ? (
        <p>
          {t('submissions.month.openUntil', {
            day: dayName(lastDayOf(submission.periodStart), locale),
          })}{' '}
          {canEdit ? t('submissions.month.sendNow') : t('submissions.month.readOnly')}
        </p>
      ) : submission.missingAtClose === null ? null : submission.missingAtClose === 0 ? (
        <p>{t('submissions.month.closed')}</p>
      ) : (
        <p>{t('submissions.month.missing', { count: submission.missingAtClose })}</p>
      )}
    </div>
  );
}
