import { needsNewerApp, say } from '@integr8/form-input';
import { fillSession, type FillSession, recordAnswers } from '@integr8/offline';
import { useTranslation } from '@integr8/i18n';
import * as Crypto from 'expo-crypto';
import { spacing } from '@integr8/tokens';
import { router, useLocalSearchParams } from 'expo-router';
import { type ReactNode, useEffect, useState } from 'react';
import { Modal, StyleSheet, Text, View } from 'react-native';
import { LocalGate } from '~/components/local-gate';
import {
  Body,
  Button,
  EmptyState,
  Heading,
  NotReadyScreen,
  ScrollScreen,
  useTheme,
} from '~/components/ui';
import { AnswerList } from '~/forms/answer-list';
import { submitLocation } from '~/forms/capture';
import { FillModel } from '~/forms/fill-model';
import { FormFiller } from '~/forms/form-filler';
import { FormMediaProvider } from '~/forms/media';
import { NextForms } from '~/forms/next-forms';
import { compiledVersion, localToday, submitForm } from '~/forms/session';
import { ActionButton } from '~/forms/widgets/kit';
import { localData } from '~/local/local-data';
import { useLocalQuery } from '~/local/react';

/**
 * Filling one form, from the phone alone (P13). Everything it needs was
 * downloaded with the job; every change is saved on the phone as it is made;
 * submitting puts the form in the outbox, and the sync engine sends it when it
 * can — after the photos and signatures it names.
 */
export default function FillScreen() {
  return (
    <LocalGate>
      <Fill />
    </LocalGate>
  );
}

function Fill() {
  const { t, i18n } = useTranslation();
  const { id, prefilled, from, carried, asset } = useLocalSearchParams<{
    id: string;
    prefilled?: string;
    from?: string;
    /** Questions carried over from an asset's last visit (E3), comma-separated. */
    carried?: string;
    asset?: string;
  }>();
  const state = useLocalQuery(
    `fill:${id}`,
    ['submissions', 'form_versions', 'forms', 'work_orders'],
    (sql) => fillSession(sql, id),
  );
  // The form is opened once, from what the phone held at that moment. Autosaves
  // write to the same rows this query watches; they must not reset what is on
  // screen. What the query reports afterwards is handed to the model, which
  // tells its own saves from answers a sync merged in from another device.
  const [opened, setOpened] = useState<FillSession | undefined>(undefined);
  if (opened === undefined && state.status === 'ready' && state.data !== undefined) {
    setOpened(state.data);
  }

  if (state.status !== 'ready') {
    return <NotReadyScreen failed={state.status === 'error'} />;
  }
  if (opened?.definition === undefined) {
    return (
      <ScrollScreen>
        <View style={styles.back}>
          <Button label={t('mobile.back')} variant="secondary" onPress={() => router.back()} />
        </View>
        <EmptyState title={t('mobile.fill.notOnPhone')} body="" />
      </ScrollScreen>
    );
  }
  if (needsNewerApp(opened.definition)) {
    // Written for a newer app (schema version 2 and on): not broken, too new.
    return (
      <ScrollScreen>
        <View style={styles.back}>
          <Button label={t('mobile.back')} variant="secondary" onPress={() => router.back()} />
        </View>
        <EmptyState title={t('fill.updateApp.title')} body={t('fill.updateApp.body')} />
      </ScrollScreen>
    );
  }

  const form = compiledVersion(opened.submission.formVersionId, opened.definition);
  const notice =
    carried !== undefined && asset !== undefined && carried !== ''
      ? t('mobile.fill.start.carried', {
          asset,
          questions: carried
            .split(',')
            .map((field) => say(form?.elements.get(field)?.field?.label, i18n.language) || field)
            .join(', '),
        })
      : prefilled === undefined || from === undefined
        ? undefined
        : t('mobile.fill.start.prefilled', { count: Number(prefilled), job: from });
  return <Session session={opened} live={state.data} notice={notice} />;
}

function Session({
  session,
  live,
  notice,
}: {
  /** The form as it was opened. */
  session: FillSession;
  /** The form as the phone holds it now; undefined once it has left the phone. */
  live: FillSession | undefined;
  notice: string | undefined;
}) {
  const { t, i18n } = useTranslation();
  const form = compiledVersion(session.submission.formVersionId, session.definition);
  // Whether the form may be edited follows the phone's row, not the moment it was
  // opened: a submit the server refused makes it a draft again (P12).
  const submission = live?.submission ?? session.submission;
  const [today] = useState(localToday);
  const subtitle =
    session.job === null
      ? undefined
      : t('mobile.fill.jobLine', { job: session.job.referenceLabel, title: session.job.title });

  const { page, entry } = useLocalSearchParams<{ page?: string; entry?: string }>();
  const [model] = useState(() => {
    if (form === undefined) {
      return undefined;
    }
    const opened = new FillModel({
      form,
      answers: session.submission.answers,
      context: { today, companyValues: session.companyValues },
      newEntryId: () => Crypto.randomUUID(),
      save: async (answers) => {
        const context = localData.changeContext();
        if (context === undefined) {
          throw new Error('The phone’s database is not open.');
        }
        await recordAnswers(context, { submissionId: session.submission.id, answers });
      },
    });
    // Reopened after the app was closed: the page the engineer was on (P14).
    const resumed = Number(page);
    if (Number.isInteger(resumed) && resumed > 0) {
      opened.goToPage(Math.min(resumed, opened.snapshot().pages.length - 1));
    }
    // And the entry of a repeatable section that was open (P13b): "section/entry".
    const [section, entryId] = (entry ?? '').split('/');
    if (section !== undefined && entryId !== undefined && section !== '') {
      opened.openEntry({ section, entry: entryId });
    }
    return opened;
  });
  // Answers the sync engine wrote while the form is open: another device's,
  // merged by the server. The model keeps the engineer's own edits on top.
  const storedAnswers = live?.submission.answers;
  useEffect(() => {
    if (model !== undefined && storedAnswers !== undefined) {
      model.absorbStoredAnswers(storedAnswers);
    }
  }, [model, storedAnswers]);
  // The page and open entry in the route, so the screen remembered for a force
  // close includes them.
  useEffect(
    () =>
      model?.subscribe(() => {
        const snapshot = model.snapshot();
        const index = String(snapshot.pageIndex);
        const open =
          snapshot.openEntry === undefined
            ? ''
            : `${snapshot.openEntry.section}/${snapshot.openEntry.entry}`;
        if (index !== page || open !== (entry ?? '')) {
          router.setParams({ page: index, entry: open });
        }
      }),
    [model, page, entry],
  );

  if (form === undefined || model === undefined) {
    return (
      <ScrollScreen>
        <View style={styles.back}>
          <Button label={t('mobile.back')} variant="secondary" onPress={() => router.back()} />
        </View>
        <EmptyState title={t('mobile.fill.cannotOpen')} body="" />
      </ScrollScreen>
    );
  }

  if (submission.status === 'submitted') {
    return (
      <ScrollScreen>
        <View style={styles.back}>
          <Button label={t('mobile.back')} variant="secondary" onPress={() => router.back()} />
        </View>
        <Heading>{session.formTitle}</Heading>
        {subtitle === undefined ? null : <Body muted>{subtitle}</Body>}
        <Body>{t('mobile.fill.submittedBody')}</Body>
        <FormMediaProvider
          workOrderId={submission.workOrderId}
          answers={submission.answers}
          settled={() => Promise.resolve()}
        >
          <AnswerList
            form={form}
            answers={submission.answers}
            locale={i18n.language}
            today={today}
          />
        </FormMediaProvider>
        <NextForms submissionId={submission.id} opensNext={session.opensNext} />
      </ScrollScreen>
    );
  }

  return (
    <Submitting>
      {(locateThen) => (
        <FormFiller
          model={model}
          title={session.formTitle}
          subtitle={subtitle}
          workOrderId={session.submission.workOrderId}
          locale={i18n.language}
          today={today}
          correction={submission.status === 'reopened'}
          notice={notice}
          onClose={() => {
            void model.flush().finally(() => router.back());
          }}
          onSubmit={async ({ reason, title }) => {
            await model.flush();
            const location = await locateThen();
            const context = localData.changeContext();
            if (context === undefined) {
              throw new Error('The phone’s database is not open.');
            }
            await submitForm(context, {
              submissionId: session.submission.id,
              answers: model.submission(),
              today,
              reason,
              title,
              location,
            });
            void localData.sync('change');
            // A form that opens next forms stays open, sent, to offer them as
            // soon as the sync brings them; any other goes back.
            if (!session.opensNext) {
              router.back();
            }
          }}
        />
      )}
    </Submitting>
  );
}

/**
 * Where the phone is, taken as the form is submitted, with a sheet saying so —
 * and a way to submit without it. A plant room may never give a fix, and the
 * form matters more than the location.
 */
function Submitting({
  children,
}: {
  children: (locate: () => ReturnType<typeof submitLocation>) => ReactNode;
}) {
  const { t } = useTranslation();
  const theme = useTheme();
  const [locating, setLocating] = useState(false);
  const [skip] = useState(() => new Skip());

  const locate = async () => {
    setLocating(true);
    try {
      return await submitLocation(skip.signal());
    } finally {
      setLocating(false);
    }
  };

  return (
    <>
      {children(locate)}
      <Modal
        visible={locating}
        transparent
        animationType="fade"
        // Android's back button submits without the location, as Skip does.
        onRequestClose={() => skip.now()}
      >
        <View style={styles.backdrop}>
          <View style={[styles.sheet, { backgroundColor: theme.surface }]}>
            <Text accessibilityRole="header" style={[styles.title, { color: theme.text }]}>
              {t('mobile.fill.location.title')}
            </Text>
            <Body>{t('mobile.fill.location.body')}</Body>
            <ActionButton label={t('mobile.fill.location.skip')} onPress={() => skip.now()} />
          </View>
        </View>
      </Modal>
    </>
  );
}

/** Lets "submit without it" stop waiting for a fix. */
class Skip {
  #controller = new AbortController();

  signal(): AbortSignal {
    this.#controller = new AbortController();
    return this.#controller.signal;
  }

  now(): void {
    this.#controller.abort();
  }
}

const styles = StyleSheet.create({
  back: { alignItems: 'flex-start' },
  backdrop: {
    flex: 1,
    justifyContent: 'center',
    padding: spacing[6],
    backgroundColor: 'rgba(15, 23, 42, 0.5)',
  },
  sheet: { gap: spacing[3], borderRadius: 12, padding: spacing[6] },
  title: { fontSize: 20, fontWeight: '700', textAlign: 'auto' },
});
