import { useTranslation } from '@integr8/i18n';
import { type MonthlyForm, monthlyForms, recordSheetStarted } from '@integr8/offline';
import { router } from 'expo-router';
import { useState } from 'react';
import { Alert } from 'react-native';
import { LocalGate } from '~/components/local-gate';
import {
  BackButton,
  Body,
  EmptyState,
  Heading,
  NotReadyScreen,
  Row,
  ScrollScreen,
} from '~/components/ui';
import { liveNeedsNewerApp } from '~/forms/session';
import { refusalMessage } from '~/lib/refusals';
import { localData } from '~/local/local-data';
import { useLocalQuery } from '~/local/react';

/**
 * Monthly forms (P49): forms filled once a month, on no job. Each opens this
 * person's sheet for the month, started on the phone if it is not yet, with no
 * signal needed: the sheet's id is the same on every device, so the server
 * puts entries from the phone and the desktop on one sheet.
 */
function monthName(periodStart: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${periodStart}T00:00:00Z`));
}

function MonthlyForms() {
  const { t, i18n } = useTranslation();
  const state = useLocalQuery('monthly-forms', ['meta', 'forms', 'submissions'], (sql) =>
    monthlyForms(sql, new Date()),
  );
  const [opening, setOpening] = useState<string | undefined>(undefined);

  if (state.status !== 'ready') {
    return <NotReadyScreen failed={state.status === 'error'} />;
  }

  const open = async (form: MonthlyForm) => {
    if (form.sheet !== null) {
      router.push({ pathname: '/forms/[id]', params: { id: form.sheet.id } });
      return;
    }
    const context = localData.changeContext();
    if (form.liveVersionId === null || context === undefined) {
      Alert.alert(form.title, t('mobile.fill.noLiveVersion'));
      return;
    }
    setOpening(form.formId);
    try {
      if (await liveNeedsNewerApp(context, { ...form, required: false, submission: null })) {
        Alert.alert(t('fill.updateApp.title'), t('fill.updateApp.body'));
        return;
      }
      const { submissionId } = await recordSheetStarted(context, {
        formId: form.formId,
        formVersionId: form.liveVersionId,
      });
      router.push({ pathname: '/forms/[id]', params: { id: submissionId } });
    } catch (error) {
      Alert.alert(form.title, refusalMessage(t, error, t('mobile.fill.noLiveVersion')));
    } finally {
      setOpening(undefined);
    }
  };

  return (
    <ScrollScreen>
      <BackButton />
      <Heading>{t('mobile.monthly.title')}</Heading>
      <Body muted>{t('mobile.monthly.intro')}</Body>
      {state.data.length === 0 ? (
        <EmptyState title={t('mobile.monthly.empty')} body="" />
      ) : (
        state.data.map((form) => {
          const month = monthName(form.periodStart, i18n.language);
          const line =
            form.sheet === null
              ? t('mobile.monthly.notStarted')
              : form.sheet.status === 'submitted'
                ? t('mobile.monthly.sent', { month })
                : t('mobile.monthly.open', { month, count: form.sheet.entries });
          return (
            <Row
              key={form.formId}
              title={form.title}
              lines={[line]}
              onPress={
                opening === undefined && form.sheet?.status !== 'submitted'
                  ? () => void open(form)
                  : undefined
              }
            />
          );
        })
      )}
    </ScrollScreen>
  );
}

export default function MonthlyFormsScreen() {
  return (
    <LocalGate>
      <MonthlyForms />
    </LocalGate>
  );
}
