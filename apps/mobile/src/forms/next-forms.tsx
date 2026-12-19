import { nextFormsOf } from '@integr8/offline';
import { useTranslation } from '@integr8/i18n';
import { router } from 'expo-router';
import { Body, Row, Section } from '~/components/ui';
import { useLocalQuery } from '~/local/react';

/**
 * The forms to fill next (P40 form actions), under a form that was just sent.
 * The server opens them when the form arrives, so they appear here after the
 * phone syncs; with no signal, it says they will. Only drafts open; one
 * already sent is listed as done. A next form is a reminder: the job can be
 * completed without it.
 */
export function NextForms({
  submissionId,
  opensNext,
}: {
  submissionId: string;
  /** Whether the form's version opens next forms, so it is worth waiting for them. */
  opensNext: boolean;
}) {
  const { t } = useTranslation();
  const state = useLocalQuery(`next-forms:${submissionId}`, ['submissions', 'forms'], (sql) =>
    nextFormsOf(sql, submissionId),
  );
  const entries = state.status === 'ready' ? (state.data ?? []) : [];
  if (entries.length === 0 && !opensNext) {
    return null;
  }

  return (
    <Section title={t('mobile.fill.next.title')}>
      {entries.length === 0 ? <Body muted>{t('mobile.fill.next.waiting')}</Body> : null}
      {entries.map((entry) =>
        entry.status === 'submitted' ? (
          <Row
            key={entry.submissionId}
            title={entry.formTitle}
            tag={{ label: t('mobile.fill.next.sent'), tone: 'muted' }}
          />
        ) : (
          <Row
            key={entry.submissionId}
            title={entry.formTitle}
            lines={[t('mobile.fill.next.fill')]}
            onPress={() => router.replace(`/forms/${entry.submissionId}`)}
          />
        ),
      )}
    </Section>
  );
}
