import { recordReferenceSchema } from '@integr8/form-engine';
import { useTranslation } from '@integr8/i18n';
import { pickableRecords } from '@integr8/offline';
import { useMemo, useState } from 'react';
import { View } from 'react-native';
import { useLocalQuery } from '~/local/react';
import { ActionButton, ChoiceRow, Muted, styles as kit, TextBox, type WidgetProps } from './kit';

/** How many matches are listed at once: enough to pick from, few enough to scroll past. */
const SHOWN = 8;

/**
 * A job or customer question: one of the company's records, chosen from the
 * ones this phone holds. The phone works offline and holds only the work it was
 * given and its customers, so that is what it offers; the answer keeps the
 * record's id and the name it had, so it reads the same wherever it is shown.
 */
export function RecordWidget(props: WidgetProps<'job' | 'customer'>) {
  const { field, value, label, invalid, disabled, onAnswer, onClear, onBlur } = props;
  const { t } = useTranslation();
  const kind = field.type;
  const parsed = recordReferenceSchema.safeParse(value);
  const chosen = parsed.success ? parsed.data : undefined;
  const [picking, setPicking] = useState(false);
  const [text, setText] = useState('');

  const state = useLocalQuery(
    `form-records:${kind}`,
    kind === 'job' ? ['work_orders'] : ['customers'],
    (sql) => pickableRecords(sql, kind),
  );
  const matches = useMemo(() => {
    if (state.status !== 'ready') {
      return [];
    }
    const words = text.trim().toLocaleLowerCase();
    const found =
      words === ''
        ? state.data
        : state.data.filter((record) => record.label.toLocaleLowerCase().includes(words));
    return found.slice(0, SHOWN);
  }, [state, text]);

  if (chosen !== undefined && !picking) {
    return (
      <View style={kit.stack}>
        <Muted>{chosen.label}</Muted>
        {disabled ? null : (
          <View style={kit.row}>
            <ActionButton
              tone="quiet"
              label={t('fill.record.change')}
              onPress={() => setPicking(true)}
            />
            <ActionButton
              tone="quiet"
              label={t('fill.record.clear')}
              onPress={() => {
                onClear();
                onBlur();
              }}
            />
          </View>
        )}
      </View>
    );
  }

  return (
    <View style={kit.stack}>
      <TextBox
        invalid={invalid}
        editable={!disabled}
        value={text}
        onChangeText={setText}
        accessibilityLabel={label}
        placeholder={kind === 'job' ? t('fill.record.searchJob') : t('fill.record.searchCustomer')}
      />
      {state.status === 'ready' && matches.length === 0 ? (
        <Muted>{t('fill.record.none')}</Muted>
      ) : null}
      {matches.map((record) => (
        <ChoiceRow
          key={record.id}
          label={record.label}
          role="radio"
          selected={chosen?.id === record.id}
          disabled={disabled}
          onPress={() => {
            onAnswer({ id: record.id, label: record.label });
            onBlur();
            setPicking(false);
            setText('');
          }}
        />
      ))}
      <Muted>{t('fill.record.notOnPhone')}</Muted>
      {picking ? (
        <View style={kit.row}>
          <ActionButton tone="quiet" label={t('common.cancel')} onPress={() => setPicking(false)} />
        </View>
      ) : null}
    </View>
  );
}
