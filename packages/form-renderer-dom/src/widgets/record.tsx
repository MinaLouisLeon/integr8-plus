import { recordReferenceSchema, type RecordReference } from '@integr8/form-engine';
import { useTranslation } from '@integr8/i18n';
import { useEffect, useState } from 'react';
import { useRecordAdapter } from '../records.js';
import { buttonClass, inputClass, type WidgetProps } from './types.js';

/**
 * A job or a customer of the company (schema version 2): a search box and the
 * matches, then the one chosen with Change and Clear. The answer keeps the
 * record's name beside its id, so it reads the same later and on paper.
 */
export function RecordWidget(props: WidgetProps<'job' | 'customer'>) {
  const { field, value, id, describedBy, disabled, invalid, onAnswer, onClear, onBlur } = props;
  const { t } = useTranslation();
  const adapter = useRecordAdapter();
  const parsed = recordReferenceSchema.safeParse(value);
  const chosen = parsed.success ? parsed.data : undefined;
  const [searching, setSearching] = useState(chosen === undefined);
  const [text, setText] = useState('');
  const [found, setFound] = useState<
    { status: 'loading' } | { status: 'ready'; items: RecordReference[] } | { status: 'failed' }
  >({ status: 'loading' });
  const open = searching || chosen === undefined;

  useEffect(() => {
    if (!open || adapter === undefined) {
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setFound({ status: 'loading' });
      adapter
        .search(field.type, text.trim(), controller.signal)
        .then((items) => setFound({ status: 'ready', items }))
        .catch(() => {
          if (!controller.signal.aborted) {
            setFound({ status: 'failed' });
          }
        });
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [adapter, field.type, open, text]);

  if (!open) {
    return (
      <div className="flex flex-wrap items-center gap-2" id={id} tabIndex={-1}>
        <span className="text-sm text-content">{chosen.label}</span>
        {disabled ? null : (
          <>
            <button type="button" className={buttonClass.ghost} onClick={() => setSearching(true)}>
              {t('fill.record.change')}
            </button>
            <button
              type="button"
              className={buttonClass.ghost}
              onClick={() => {
                onClear();
                onBlur();
              }}
            >
              {t('fill.record.clear')}
            </button>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <input
        id={id}
        type="search"
        className={inputClass}
        value={text}
        disabled={disabled || adapter === undefined}
        aria-describedby={describedBy}
        aria-invalid={invalid}
        placeholder={t(
          field.type === 'job' ? 'fill.record.searchJob' : 'fill.record.searchCustomer',
        )}
        onChange={(event) => setText(event.target.value)}
        onBlur={onBlur}
      />
      {adapter === undefined || found.status === 'failed' ? (
        <p className="text-sm text-content-muted">{t('fill.record.unavailable')}</p>
      ) : found.status === 'loading' ? (
        <p className="text-sm text-content-muted">{t('common.loading')}</p>
      ) : found.items.length === 0 ? (
        <p className="text-sm text-content-muted">{t('fill.record.none')}</p>
      ) : (
        <ul className="flex flex-col gap-1" aria-label={props.label}>
          {found.items.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                className={`${buttonClass.secondary} w-full justify-start text-start`}
                aria-pressed={chosen?.id === item.id}
                disabled={disabled}
                onClick={() => {
                  onAnswer(item);
                  setSearching(false);
                  setText('');
                  onBlur();
                }}
              >
                {item.label}
              </button>
            </li>
          ))}
        </ul>
      )}
      {chosen === undefined ? null : (
        <button type="button" className={buttonClass.ghost} onClick={() => setSearching(false)}>
          {t('common.cancel')}
        </button>
      )}
    </div>
  );
}
