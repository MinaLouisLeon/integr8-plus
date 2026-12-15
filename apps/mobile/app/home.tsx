import { useTranslation } from '@integr8/i18n';
import {
  access,
  allows,
  assetsEnabled,
  expensesEnabled,
  identity,
  monthlyForms,
  myVisits,
  openJobs,
  recentlyClosedJobs,
  screenShown,
  searchLocal,
  sectionJobs,
  van,
} from '@integr8/offline';
import { spacing } from '@integr8/tokens';
import { router } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { Announcements } from '~/components/announcements';
import { useBrand } from '~/components/brand';
import { JobRow } from '~/components/job-row';
import { LocalGate } from '~/components/local-gate';
import { SyncBanner } from '~/components/sync-banner';
import { Today } from '~/components/today';
import { VisitTimeline } from '~/components/visit-timeline';
import {
  Body,
  Button,
  EmptyState,
  Field,
  Heading,
  LocalReadError,
  Row,
  ScrollScreen,
  Section,
} from '~/components/ui';
import { fetchAiCapabilities, refreshAccess } from '~/local/online';
import { useLocalQuery } from '~/local/react';
import { useOnlineRequest } from '~/local/use-online';

const SECTION_ORDER = ['overdue', 'today', 'upcoming', 'unscheduled'] as const;

/**
 * The engineer's day and jobs, from the phone.
 *
 * What Integr8 has announced comes first (P15), above how current the phone is.
 * Then the day (P14): clocked in or not, and the job to do next with its one
 * step forward. Then open jobs by when they are due, then what was closed in the last 30 days, and
 * a search over both and their customers. Every line of it is read from SQLite;
 * the banner says how current it is and never stands in front of it.
 */
export default function HomeScreen() {
  return (
    <LocalGate>
      <Jobs />
    </LocalGate>
  );
}

function Jobs() {
  const { t } = useTranslation();
  const { websiteUrl } = useBrand();
  const [text, setText] = useState('');
  const searching = text.trim() !== '';

  const me = useLocalQuery('identity', ['meta'], identity);
  const open = useLocalQuery('open', ['work_orders', 'sites'], openJobs);
  const closed = useLocalQuery('closed', ['work_orders', 'sites'], (sql) =>
    recentlyClosedJobs(sql),
  );
  const results = useLocalQuery(`search:${text}`, ['work_orders', 'customers', 'sites'], (sql) =>
    searchLocal(sql, text),
  );

  const assets = useLocalQuery('assets-enabled', ['meta'], assetsEnabled);
  const expenses = useLocalQuery('expenses-enabled', ['meta'], expensesEnabled);
  // Monthly forms (P49) are on no job: offered when there are any to fill.
  const monthly = useLocalQuery(
    'monthly-forms-any',
    ['meta', 'forms'],
    async (sql) => (await monthlyForms(sql, new Date())).length > 0,
  );
  // The van, the store's receiving and payslips (ADR-0012), offered to those they are for,
  // and none whose tab Integr8 switched off for the company (0075).
  const more = useLocalQuery('more', ['meta', 'van_stock'], async (sql) => {
    const granted = await access(sql);
    const myVan = await van(sql);
    const stocked = await sql.get<{ n: number }>('select count(*) as n from van_stock');
    return {
      van:
        screenShown(granted, 'van') &&
        myVan !== null &&
        (myVan !== undefined || (stocked?.n ?? 0) > 0),
      receive:
        screenShown(granted, 'receive') && allows(granted, 'purchasing.manage', 'purchasing'),
      payslips: screenShown(granted, 'payslips') && granted.features.payroll === true,
      documents: screenShown(granted, 'documents') && allows(granted, 'document.read', 'documents'),
      assets: screenShown(granted, 'assets'),
      expenses: screenShown(granted, 'expenses'),
      qualifications: screenShown(granted, 'qualifications'),
      assistant: screenShown(granted, 'assistant'),
    };
  });
  // What the person may do, asked once a launch when there is signal.
  useEffect(() => {
    refreshAccess().catch(() => undefined);
  }, []);
  // The assistant is online only (docs/ai §10.4), so it is offered only when the
  // server says it is on — and not at all while that is unknown or there is no signal.
  const { state: assistant } = useOnlineRequest('assistant-capabilities', fetchAiCapabilities);

  const person = me.status === 'ready' ? me.data : undefined;
  // This person's visits today (P25), from the jobs on the phone.
  const visits = useLocalQuery(
    `visits:${person?.userId ?? ''}:${new Date().toDateString()}`,
    ['work_orders', 'sites'],
    (sql) => {
      if (person === undefined) {
        return Promise.resolve([]);
      }
      const from = new Date();
      from.setHours(0, 0, 0, 0);
      const to = new Date(from);
      to.setDate(to.getDate() + 1);
      return myVisits(sql, { userId: person.userId, from, to });
    },
  );
  const todaysVisits = visits.status === 'ready' ? visits.data : [];
  const sections = sectionJobs(open.status === 'ready' ? open.data : [], new Date());
  const failed = [me, open, closed, results, visits].some((query) => query.status === 'error');

  return (
    <ScrollScreen>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing[3] }}>
        <View style={{ flex: 1, gap: spacing[1] }}>
          {person === undefined || person.company.name === '' ? null : (
            <Body muted>{person.company.name}</Body>
          )}
          <Heading>{t('mobile.jobs.title')}</Heading>
          {person === undefined ? null : <Body muted>{person.displayName}</Body>}
        </View>
        {websiteUrl === null ? null : (
          <Button
            label={t('mobile.jobs.website')}
            variant="secondary"
            onPress={() => void WebBrowser.openBrowserAsync(websiteUrl)}
          />
        )}
        <Button
          label={t('mobile.jobs.settings')}
          variant="secondary"
          onPress={() => router.push('/settings')}
        />
      </View>

      <Announcements />

      <SyncBanner />

      {assets.status === 'ready' && assets.data && more.status === 'ready' && more.data.assets ? (
        <Button
          label={t('mobile.assets.scan')}
          variant="secondary"
          onPress={() => router.push('/assets/scan')}
        />
      ) : null}

      {expenses.status === 'ready' &&
      expenses.data &&
      more.status === 'ready' &&
      more.data.expenses ? (
        <Button
          label={t('mobile.expenses.title')}
          variant="secondary"
          onPress={() => router.push('/expenses')}
        />
      ) : null}

      {monthly.status === 'ready' && monthly.data ? (
        <Button
          label={t('mobile.monthly.title')}
          variant="secondary"
          onPress={() => router.push('/monthly')}
        />
      ) : null}

      {more.status === 'ready' && more.data.van ? (
        <Button
          label={t('mobile.van.title')}
          variant="secondary"
          onPress={() => router.push('/van')}
        />
      ) : null}

      {more.status === 'ready' && more.data.receive ? (
        <Button
          label={t('mobile.receive.title')}
          variant="secondary"
          onPress={() => router.push('/receive')}
        />
      ) : null}

      {more.status === 'ready' && more.data.documents ? (
        <Button
          label={t('mobile.documents.title')}
          variant="secondary"
          onPress={() => router.push('/documents')}
        />
      ) : null}

      {more.status === 'ready' && more.data.payslips ? (
        <Button
          label={t('mobile.payslips.title')}
          variant="secondary"
          onPress={() => router.push('/payslips')}
        />
      ) : null}

      {more.status === 'ready' && more.data.qualifications ? (
        <Button
          label={t('mobile.qualifications.title')}
          variant="secondary"
          onPress={() => router.push('/qualifications')}
        />
      ) : null}

      {assistant.status === 'ready' &&
      assistant.data.level !== 'off' &&
      more.status === 'ready' &&
      more.data.assistant ? (
        <Button
          label={t('mobile.ai.title')}
          variant="secondary"
          onPress={() => router.push('/assistant')}
        />
      ) : null}

      {failed ? <LocalReadError /> : null}

      {searching || open.status !== 'ready' ? null : (
        <>
          <Today open={open.data} visits={todaysVisits} />
          <VisitTimeline visits={todaysVisits} />
        </>
      )}

      <Field
        label={t('mobile.jobs.searchLabel')}
        placeholder={t('mobile.jobs.searchPlaceholder')}
        value={text}
        onChangeText={setText}
        autoCorrect={false}
        returnKeyType="search"
        clearButtonMode="while-editing"
      />

      {searching ? (
        results.status !== 'ready' ? null : results.data.workOrders.length === 0 &&
          results.data.customers.length === 0 ? (
          <Body muted>{t('mobile.jobs.noResults', { text: text.trim() })}</Body>
        ) : (
          <>
            {results.data.workOrders.length === 0 ? null : (
              <Section title={t('mobile.jobs.jobs')}>
                {results.data.workOrders.map((job) => (
                  <JobRow key={job.id} job={job} />
                ))}
              </Section>
            )}
            {results.data.customers.length === 0 ? null : (
              <Section title={t('mobile.jobs.customers')}>
                {results.data.customers.map((customer) => (
                  <Row
                    key={customer.id}
                    title={customer.name}
                    lines={[customer.accountNumber ?? '', customer.addressText]}
                    onPress={() =>
                      router.push({ pathname: '/customers/[id]', params: { id: customer.id } })
                    }
                  />
                ))}
              </Section>
            )}
          </>
        )
      ) : open.status !== 'ready' || closed.status !== 'ready' ? null : open.data.length === 0 &&
        closed.data.length === 0 ? (
        <EmptyState title={t('mobile.jobs.empty')} body="" />
      ) : (
        <>
          {SECTION_ORDER.map((section) =>
            sections[section].length === 0 ? null : (
              <Section key={section} title={t(`mobile.jobs.${section}`)}>
                {sections[section].map((job) => (
                  <JobRow key={job.id} job={job} />
                ))}
              </Section>
            ),
          )}
          {closed.data.length === 0 ? null : (
            <Section title={t('mobile.jobs.recentlyClosed')}>
              {closed.data.map((job) => (
                <JobRow key={job.id} job={job} />
              ))}
            </Section>
          )}
        </>
      )}
    </ScrollScreen>
  );
}
