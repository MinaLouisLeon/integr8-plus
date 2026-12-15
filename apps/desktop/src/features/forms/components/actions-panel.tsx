import {
  checkFormActions,
  type CompiledForm,
  type ExpenseClaimAction,
  type ExpenseLinesAction,
  expenseTypesOf,
  type FormDefinition,
  type OpenFormAction,
} from '@integr8/form-engine';
import { apiErrorMessage, useTranslation } from '@integr8/i18n';
import { useMutation } from '@tanstack/react-query';
import { useId, useMemo, useState } from 'react';
import { Button } from '~/components/ui';
import { saveDraft, saveDraftActions } from '../api';
import { nameOf } from './canvas';
import { ClaimActions, FollowUpActions, freshActionId } from './claim-actions';

/**
 * The form's actions (P40 and the daily expense form): what happens when it is
 * sent. This screen edits the three kinds: expense lines (each entry of a
 * repeating section becomes an expense claim), single expense claims, and
 * follow-up forms. Anything else, and conditions made with the AI tools, is
 * kept as it is. It checks with the engine's own rules before saving, so what
 * it saves is what publishing accepts.
 */

/** The parts of an expense line, and the kinds of question each may name. */
const PART_TYPES = {
  type: ['dropdown', 'radio'],
  amount: ['number', 'decimal'],
  date: ['date'],
  receipts: ['photo', 'file'],
  note: ['text', 'long_text'],
  job: ['job'],
  customer: ['customer'],
} as const satisfies Record<string, readonly string[]>;

type Part = keyof typeof PART_TYPES;

interface SectionChoice {
  id: string;
  /** Question ids in the section, by the kind they are. */
  fields: { id: string; type: string }[];
}

function repeatingSections(definition: FormDefinition): SectionChoice[] {
  return definition.pages.flatMap((page) =>
    page.sections
      .filter((section) => section.repeat !== undefined)
      .map((section) => ({
        id: section.id,
        fields: section.fields.flatMap((item) =>
          'type' in item && typeof item.type === 'string' ? [{ id: item.id, type: item.type }] : [],
        ),
      })),
  );
}

function ofPart(section: SectionChoice | undefined, part: Part): string[] {
  const kinds: readonly string[] = PART_TYPES[part];
  return (section?.fields ?? []).filter((field) => kinds.includes(field.type)).map((f) => f.id);
}

/** A first guess from the section's questions, for "Add expense lines". */
function starter(section: SectionChoice): ExpenseLinesAction {
  const first = (part: Part) => ofPart(section, part)[0];
  const date = first('date');
  const receipts = first('receipts');
  const note = first('note');
  const job = first('job');
  const customer = first('customer');
  return {
    id: 'lines',
    kind: 'expense_lines',
    section: section.id,
    type: { field: first('type') ?? '' },
    amount: { fields: ofPart(section, 'amount').slice(0, 5) },
    ...(date === undefined ? {} : { date: { field: date } }),
    ...(receipts === undefined ? {} : { receipts: { field: receipts } }),
    ...(note === undefined ? {} : { note: { field: note } }),
    ...(job === undefined ? {} : { job: { field: job } }),
    ...(customer === undefined ? {} : { customer: { field: customer } }),
    description: {
      en: note === undefined ? '{{line.type}}' : '{{line.type}}: {{line.note}}',
      ar: note === undefined ? '{{line.type}}' : '{{line.type}}: {{line.note}}',
    },
  };
}

function kindOf(action: unknown): unknown {
  return typeof action === 'object' && action !== null
    ? (action as { kind?: unknown }).kind
    : undefined;
}

function isLines(action: unknown): action is ExpenseLinesAction {
  return kindOf(action) === 'expense_lines';
}

function isClaim(action: unknown): action is ExpenseClaimAction {
  return kindOf(action) === 'expense_claim';
}

function isFollowUp(action: unknown): action is OpenFormAction {
  return kindOf(action) === 'open_form';
}

function isOther(action: unknown): boolean {
  return !isLines(action) && !isClaim(action) && !isFollowUp(action);
}

/**
 * The actions in the order this screen keeps them: claims, follow-ups, any
 * other kind, then the expense lines. Saved actions are compared in this order
 * too, so opening the tab never reads as a change.
 */
function grouped(actions: readonly unknown[]): unknown[] {
  return [
    ...actions.filter(isClaim),
    ...actions.filter(isFollowUp),
    ...actions.filter(isOther),
    ...actions.filter(isLines).slice(0, 1),
  ];
}

export function ActionsPanel({
  formId,
  definition,
  form,
  actions,
  locale,
  readOnly,
  flush,
  onSaved,
}: {
  formId: string;
  definition: FormDefinition;
  /** The draft compiled, or null while it has problems of its own. */
  form: CompiledForm | null;
  /** What the draft holds now. */
  actions: readonly unknown[];
  locale: string;
  readOnly: boolean;
  /** Saves pending edits to the definition; the draft's revision, or null with no draft. */
  flush: () => Promise<number | null>;
  onSaved: (actions: unknown[], revision: number) => void;
}) {
  const { t } = useTranslation();
  const idPrefix = useId();
  const others = useMemo(() => actions.filter(isOther), [actions]);
  const [claims, setClaims] = useState<ExpenseClaimAction[]>(() => actions.filter(isClaim));
  const [follows, setFollows] = useState<OpenFormAction[]>(() => actions.filter(isFollowUp));
  const [lines, setLines] = useState<ExpenseLinesAction | null>(
    () => actions.find(isLines) ?? null,
  );
  const [savedNote, setSavedNote] = useState(false);
  const sections = useMemo(() => repeatingSections(definition), [definition]);
  const section = sections.find((choice) => choice.id === lines?.section);
  const next = useMemo(
    () => [...claims, ...follows, ...others, ...(lines === null ? [] : [lines])],
    [claims, follows, others, lines],
  );
  const changed = JSON.stringify(next) !== JSON.stringify(grouped(actions));
  const takenIds = next.flatMap((action) => {
    const id = (action as { id?: unknown }).id;
    return typeof id === 'string' ? [id] : [];
  });
  const check = useMemo(
    () => (form === null ? null : checkFormActions(next, form, { formId })),
    [form, next, formId],
  );
  const types = useMemo(
    () => (form === null || lines === null || !check?.ok ? [] : expenseTypesOf(form, lines)),
    [form, lines, check],
  );
  const name = (id: string) => nameOf(definition, id, locale, t);

  const save = useMutation({
    mutationFn: async () => {
      // No draft yet: the actions belong to one, so make it from what is on screen.
      const revision = (await flush()) ?? (await saveDraft(formId, definition, null)).revision;
      return saveDraftActions(formId, next, revision);
    },
    onSuccess: (version) => {
      setSavedNote(true);
      onSaved(next, version.revision);
    },
  });

  const edit = (change: Partial<ExpenseLinesAction>) => {
    if (lines !== null) {
      setSavedNote(false);
      setLines({ ...lines, ...change });
    }
  };
  const optional = (part: 'date' | 'receipts' | 'note' | 'job' | 'customer', field: string) => {
    if (lines === null) {
      return;
    }
    const { [part]: _dropped, ...rest } = lines;
    setSavedNote(false);
    setLines(field === '' ? rest : { ...rest, [part]: { field } });
  };
  const toggleAmount = (field: string, on: boolean) => {
    if (lines === null) {
      return;
    }
    const current = lines.amount.fields.filter((id) => id !== field);
    // Kept in the order the questions come, so "the first one answered" reads as the form does.
    const order = ofPart(section, 'amount');
    const fields = (on ? [...current, field] : current).sort(
      (a, b) => order.indexOf(a) - order.indexOf(b),
    );
    edit({ amount: { fields: fields.slice(0, 5) } });
  };

  const select = (
    part: 'type' | 'date' | 'receipts' | 'note' | 'job' | 'customer',
    label: string,
    hint: string,
  ) => {
    const value = part === 'type' ? (lines?.type.field ?? '') : (lines?.[part]?.field ?? '');
    const id = `${idPrefix}-${part}`;
    return (
      <div className="flex flex-col gap-1">
        <label htmlFor={id} className="text-sm font-medium text-content">
          {label}
        </label>
        <select
          id={id}
          disabled={readOnly}
          aria-describedby={`${id}-hint`}
          className="rounded-md border border-border-subtle bg-surface px-3 py-2 text-sm text-content"
          value={value}
          onChange={(event) =>
            part === 'type'
              ? edit({ type: { field: event.target.value } })
              : optional(part, event.target.value)
          }
        >
          <option value="">
            {part === 'type' ? t('forms.actions.choose') : t('forms.actions.none')}
          </option>
          {ofPart(section, part).map((field) => (
            <option key={field} value={field}>
              {name(field)}
            </option>
          ))}
        </select>
        <p id={`${id}-hint`} className="text-xs text-content-muted">
          {hint}
        </p>
      </div>
    );
  };

  const description = (language: 'en' | 'ar') => {
    const id = `${idPrefix}-description-${language}`;
    return (
      <div className="flex flex-col gap-1">
        <label htmlFor={id} className="text-sm font-medium text-content">
          {language === 'en' ? t('forms.actions.descriptionEn') : t('forms.actions.descriptionAr')}
        </label>
        <input
          id={id}
          dir={language === 'ar' ? 'rtl' : 'ltr'}
          disabled={readOnly}
          maxLength={500}
          className="rounded-md border border-border-subtle bg-surface px-3 py-2 text-sm text-content"
          value={lines?.description[language] ?? ''}
          onChange={(event) => {
            if (lines === null) {
              return;
            }
            const { ar: _ar, ...rest } = lines.description;
            const text = event.target.value;
            edit({
              description:
                language === 'en'
                  ? { ...lines.description, en: text }
                  : text === ''
                    ? rest
                    : { ...rest, ar: text },
            });
          }}
        />
      </div>
    );
  };

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 overflow-y-auto p-6 text-start">
      <div className="flex flex-col gap-1">
        <p className="text-sm text-content">{t('forms.actions.intro')}</p>
        <p className="text-sm text-content-muted">{t('forms.actions.draftNote')}</p>
        {readOnly ? (
          <p className="text-sm text-content-muted">{t('forms.actions.readOnly')}</p>
        ) : null}
        {others.length > 0 ? (
          <p className="text-sm text-content-muted">
            {t('forms.actions.others', { count: others.length })}
          </p>
        ) : null}
      </div>

      <ClaimActions
        claims={claims}
        onChange={(change) => {
          setSavedNote(false);
          setClaims(change);
        }}
        takenIds={takenIds}
        definition={definition}
        form={form}
        locale={locale}
        readOnly={readOnly}
      />

      <FollowUpActions
        follows={follows}
        onChange={(change) => {
          setSavedNote(false);
          setFollows(change);
        }}
        takenIds={takenIds}
        formId={formId}
        readOnly={readOnly}
      />

      <section className="flex flex-col gap-4 rounded-lg border border-border-subtle bg-surface p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-base font-semibold text-content">{t('forms.actions.linesTitle')}</h2>
          {readOnly ? null : lines === null ? (
            <Button
              variant="secondary"
              disabled={sections.length === 0}
              onClick={() => {
                setSavedNote(false);
                const first = starter(sections[0]!);
                setLines({ ...first, id: freshActionId(first.id, takenIds) });
              }}
            >
              {t('forms.actions.add')}
            </Button>
          ) : (
            <Button
              variant="ghost"
              onClick={() => {
                setSavedNote(false);
                setLines(null);
              }}
            >
              {t('forms.actions.remove')}
            </Button>
          )}
        </div>
        {lines === null && sections.length === 0 ? (
          <p className="text-sm text-content-muted">{t('forms.actions.needsRepeat')}</p>
        ) : null}

        {lines === null ? null : (
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1 sm:col-span-2">
              <label htmlFor={`${idPrefix}-section`} className="text-sm font-medium text-content">
                {t('forms.actions.section')}
              </label>
              <select
                id={`${idPrefix}-section`}
                disabled={readOnly}
                aria-describedby={`${idPrefix}-section-hint`}
                className="rounded-md border border-border-subtle bg-surface px-3 py-2 text-sm text-content"
                value={lines.section}
                onChange={(event) => {
                  const chosen = sections.find((choice) => choice.id === event.target.value);
                  if (chosen !== undefined) {
                    setSavedNote(false);
                    setLines({ ...starter(chosen), id: lines.id, description: lines.description });
                  }
                }}
              >
                {sections.map((choice) => (
                  <option key={choice.id} value={choice.id}>
                    {name(choice.id)}
                  </option>
                ))}
              </select>
              <p id={`${idPrefix}-section-hint`} className="text-xs text-content-muted">
                {t('forms.actions.sectionHint')}
              </p>
            </div>

            {select('type', t('forms.actions.type'), t('forms.actions.typeHint'))}

            <fieldset className="flex flex-col gap-1">
              <legend className="text-sm font-medium text-content">
                {t('forms.actions.amount')}
              </legend>
              {ofPart(section, 'amount').map((field) => (
                <label key={field} className="flex items-center gap-2 text-sm text-content">
                  <input
                    type="checkbox"
                    disabled={readOnly}
                    checked={lines.amount.fields.includes(field)}
                    onChange={(event) => toggleAmount(field, event.target.checked)}
                  />
                  {name(field)}
                </label>
              ))}
              <p className="text-xs text-content-muted">{t('forms.actions.amountHint')}</p>
            </fieldset>

            {select('date', t('forms.actions.date'), t('forms.actions.dateHint'))}
            {select('receipts', t('forms.actions.receipts'), t('forms.actions.receiptsHint'))}
            {select('note', t('forms.actions.note'), t('forms.actions.noteHint'))}
            {select('job', t('forms.actions.job'), t('forms.actions.jobHint'))}
            {select('customer', t('forms.actions.customer'), t('forms.actions.customerHint'))}

            <div className="flex flex-col gap-3 sm:col-span-2">
              {description('en')}
              {description('ar')}
              <p className="text-xs text-content-muted">
                {t('forms.actions.descriptionHint', {
                  type: '{{line.type}}',
                  note: '{{line.note}}',
                  interpolation: { escapeValue: false },
                })}
              </p>
            </div>

            <div className="flex flex-col gap-1 sm:col-span-2">
              <h3 className="text-sm font-medium text-content">{t('forms.actions.types')}</h3>
              {types.length === 0 ? (
                <p className="text-sm text-content-muted">{t('forms.actions.noTypes')}</p>
              ) : (
                <ul className="flex flex-wrap gap-2">
                  {types.map((type) => (
                    <li
                      key={type.value}
                      dir="auto"
                      className="rounded-full border border-border-subtle bg-surface-muted px-2 py-0.5 text-xs text-content"
                    >
                      {type.name}
                    </li>
                  ))}
                </ul>
              )}
              <p className="text-xs text-content-muted">{t('forms.actions.typesHint')}</p>
            </div>
          </div>
        )}
      </section>

      {check !== null && !check.ok ? (
        <div
          role="alert"
          className="flex flex-col gap-2 rounded-md border border-danger bg-danger-subtle p-3 text-sm"
        >
          <p className="font-medium text-content">{t('forms.actions.issuesTitle')}</p>
          <ul className="list-disc ps-5">
            {check.issues.map((issue) => (
              <li key={`${issue.path}-${issue.code}`}>
                {issue.action === undefined
                  ? t(`forms.actions.issues.${issue.code}`)
                  : t('forms.actions.issueOf', {
                      action: issue.action,
                      issue: t(`forms.actions.issues.${issue.code}`),
                    })}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {readOnly ? null : (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            disabled={!changed || check === null || !check.ok || save.isPending}
            busy={save.isPending}
            onClick={() => save.mutate()}
          >
            {save.isPending ? t('forms.actions.saving') : t('forms.actions.save')}
          </Button>
          <span role="status" className="text-sm text-content-muted">
            {changed ? t('forms.actions.unsaved') : savedNote ? t('forms.actions.saved') : ''}
          </span>
        </div>
      )}
      {save.isError ? (
        <p role="alert" className="text-sm text-danger">
          {apiErrorMessage(save.error, t)}
        </p>
      ) : null}
    </div>
  );
}
