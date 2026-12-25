import { useTranslation } from '@integr8/i18n';
import { deviceToday, expenseCategories } from '@integr8/offline';
import { radii, spacing } from '@integr8/tokens';
import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import { DateField } from '~/components/date-field';
import { LocalGate } from '~/components/local-gate';
import { onlineFailureMessage, OnlineStatus } from '~/components/online';
import { ScreenGate } from '~/components/screen-gate';
import {
  BackButton,
  Body,
  Button,
  Field,
  Heading,
  LocalReadError,
  ScrollScreen,
  Section,
  useTheme,
} from '~/components/ui';
import { formatMoney } from '~/lib/format';
import { type ClaimDetail, fetchClaim, reviseClaim } from '~/local/online';
import { useLocalQuery } from '~/local/react';
import { useOnlineRequest } from '~/local/use-online';

const AMOUNT = /^\d{1,16}(\.\d{1,4})?$/u;

/**
 * Changing one's own expense while it waits for a decision (0025), most often
 * a line of the daily expense form typed wrong. Online only: the server
 * withdraws the claim and makes a new one that names it, and refuses when the
 * office has decided it meanwhile. Receipts stay with the new claim.
 */
function ChangeExpenseBody() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { t } = useTranslation();
  const claim = useOnlineRequest(`expense-${id}`, () => fetchClaim(id));
  return (
    <LocalGate>
      {claim.state.status === 'ready' ? (
        <ChangeExpense claim={claim.state.data} onChanged={() => router.replace('/expenses')} />
      ) : (
        <ScrollScreen>
          <BackButton />
          <Heading>{t('mobile.expenses.change.title')}</Heading>
          <OnlineStatus state={claim.state} onRetry={claim.reload} />
        </ScrollScreen>
      )}
    </LocalGate>
  );
}

function ChangeExpense({ claim, onChanged }: { claim: ClaimDetail; onChanged: () => void }) {
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const local = useLocalQuery('expense-change', ['meta'], async (sql) => ({
    categories: await expenseCategories(sql),
  }));
  const [today] = useState(() => deviceToday(new Date()));
  const [categoryId, setCategoryId] = useState(claim.category.id);
  const [spentOn, setSpentOn] = useState(claim.spentOn);
  const [amount, setAmount] = useState(claim.amount);
  const [description, setDescription] = useState(claim.description);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);

  if (local.status === 'error') {
    return (
      <ScrollScreen>
        <BackButton />
        <LocalReadError />
      </ScrollScreen>
    );
  }
  if (local.status !== 'ready') {
    return (
      <ScrollScreen>
        <BackButton />
      </ScrollScreen>
    );
  }

  const header = (
    <>
      <BackButton />
      <Heading>{t('mobile.expenses.change.title')}</Heading>
      <Body muted>
        {`${claim.reference} · ${formatMoney(claim.amount, claim.currency, i18n.language)} · ${claim.category.name}`}
      </Body>
      {claim.submission === null ? null : (
        <Body muted>{t('mobile.expenses.fromForm', { title: claim.submission.title })}</Body>
      )}
    </>
  );

  if (!claim.can.revise) {
    return (
      <ScrollScreen>
        {header}
        <Body>{t('mobile.expenses.change.decided')}</Body>
      </ScrollScreen>
    );
  }

  // The claim's own category stays offered even when the phone's list no longer has it.
  const categories = local.data.categories.some((category) => category.id === claim.category.id)
    ? local.data.categories
    : [claim.category, ...local.data.categories];

  const problems = {
    spentOn: !/^\d{4}-\d{2}-\d{2}$/u.test(spentOn)
      ? t('mobile.expenses.dateFormat')
      : spentOn > today
        ? t('apiErrors.spent_in_future')
        : undefined,
    amount:
      AMOUNT.test(amount.trim()) && /[1-9]/u.test(amount)
        ? undefined
        : t('expenses.form.amountInvalid'),
    description: description.trim() === '' ? t('expenses.form.descriptionRequired') : undefined,
  };
  const ready = Object.values(problems).every((problem) => problem === undefined);
  const shown = (problem: string | undefined) => (tried ? problem : undefined);
  const unchanged =
    categoryId === claim.category.id &&
    spentOn === claim.spentOn &&
    amount.trim() === claim.amount &&
    description.trim() === claim.description;

  const save = () => {
    setTried(true);
    if (!ready || unchanged) {
      return;
    }
    setBusy(true);
    reviseClaim({
      claimId: claim.id,
      expectedVersion: claim.version,
      categoryId,
      spentOn,
      amount: amount.trim(),
      description: description.trim(),
    })
      .then(onChanged)
      .catch((error: unknown) =>
        Alert.alert(t('mobile.expenses.change.failed'), onlineFailureMessage(t, error)),
      )
      .finally(() => setBusy(false));
  };

  return (
    <ScrollScreen>
      {header}
      <Body muted>{t('mobile.expenses.change.intro')}</Body>

      <Section title={t('expenses.field.category')}>
        <View style={styles.choices} accessibilityRole="radiogroup">
          {categories.map((category) => {
            const chosen = categoryId === category.id;
            return (
              <Pressable
                key={category.id}
                accessibilityRole="radio"
                accessibilityState={{ checked: chosen }}
                onPress={() => setCategoryId(category.id)}
                style={[
                  styles.choice,
                  {
                    borderColor: chosen ? theme.accent : theme.border,
                    backgroundColor: chosen ? theme.accent : theme.surface,
                  },
                ]}
              >
                <Text style={{ color: chosen ? theme.onAccent : theme.text, fontWeight: '600' }}>
                  {category.name}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </Section>

      <DateField
        label={t('expenses.field.spentOn')}
        value={spentOn}
        onChange={setSpentOn}
        maximum={today}
        error={shown(problems.spentOn)}
      />
      <Field
        label={t('expenses.field.amount')}
        value={amount}
        onChangeText={setAmount}
        keyboardType="decimal-pad"
        error={shown(problems.amount)}
      />
      <Field
        label={t('expenses.field.description')}
        value={description}
        onChangeText={setDescription}
        multiline
        maxLength={1000}
        error={shown(problems.description)}
      />

      <Button
        label={busy ? t('mobile.expenses.change.saving') : t('mobile.expenses.change.save')}
        busy={busy}
        disabled={unchanged}
        onPress={save}
      />
      <Body muted>{t('mobile.expenses.change.kept')}</Body>
    </ScrollScreen>
  );
}

const styles = StyleSheet.create({
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing[2] },
  choice: {
    borderWidth: 1,
    borderRadius: radii.lg,
    paddingHorizontal: spacing[3],
    paddingVertical: spacing[2],
  },
});

/** Shown only while the company keeps its tab (0075). */
export default function ChangeExpenseScreen() {
  return (
    <ScreenGate screen="expenses">
      <ChangeExpenseBody />
    </ScreenGate>
  );
}
