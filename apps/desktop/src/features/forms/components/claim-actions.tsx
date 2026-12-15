import {
  type CompiledForm,
  describeFieldType,
  type ExpenseClaimAction,
  type FormDefinition,
  type OpenFormAction,
} from '@integr8/form-engine';
import { useTranslation } from '@integr8/i18n';
import { useQuery } from '@tanstack/react-query';
import { useId } from 'react';
import { Button } from '~/components/ui';
import { session } from '~/lib/session';
import { useForms } from '../api';
import { type Category, categoriesKey } from './action-issues';
import { nameOf } from './canvas';

/**
 * The builder's editors for the two single actions of P40: an expense claim
 * made from one amount of the form, and a follow-up form opened for the same
 * job. A condition (`when`) made with the AI tools is kept as it is; this
 * screen does not edit conditions.
 */

/** A name for a new action not used by any other. */
export function freshActionId(base: string, taken: readonly string[]): string {
  if (!taken.includes(base)) {
    return base;
  }
  let n = 2;
  while (taken.includes(`${base}_${String(n)}`)) {
    n += 1;
  }
  return `${base}_${String(n)}`;
}

/** Number questions and calculations outside repeating sections: what a single claim may read. */
export function claimAmountFields(form: CompiledForm | null): string[] {
  if (form === null) {
    return [];
  }
  return [...form.elements.values()]
    .filter(
      (element) =>
        element.field !== undefined &&
        element.entries === undefined &&
        describeFieldType(element.field.type).valueType === 'number',
    )
    .sort((a, b) => a.index - b.index)
    .map((element) => element.id);
}

const inputClass =
  'rounded-md border border-border-subtle bg-surface px-3 py-2 text-sm text-content';

export function ClaimActions({
  claims,
  onChange,
  takenIds,
  definition,
  form,
  locale,
  readOnly,
}: {
  claims: ExpenseClaimAction[];
  onChange: (claims: ExpenseClaimAction[]) => void;
  /** Every action's name, so a new one gets its own. */
  takenIds: readonly string[];
  definition: FormDefinition;
  form: CompiledForm | null;
  locale: string;
  readOnly: boolean;
}) {
  const { t } = useTranslation();
  const idPrefix = useId();
  const amounts = claimAmountFields(form);
  const categories = useQuery({
    queryKey: categoriesKey,
    queryFn: async (): Promise<Category[]> =>
      (await session().client.GET('/v1/expenses/categories', { params: { query: {} } })).data!
        .items,
    enabled: !readOnly,
  });
  const listId = `${idPrefix}-categories`;

  const edit = (index: number, change: Partial<ExpenseClaimAction>) =>
    onChange(claims.map((claim, at) => (at === index ? { ...claim, ...change } : claim)));

  return (
    <section className="flex flex-col gap-4 rounded-lg border border-border-subtle bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h2 className="text-base font-semibold text-content">{t('forms.actions.claimsTitle')}</h2>
          <p className="text-sm text-content-muted">{t('forms.actions.claimsIntro')}</p>
        </div>
        {readOnly ? null : (
          <Button
            variant="secondary"
            disabled={amounts.length === 0}
            onClick={() =>
              onChange([
                ...claims,
                {
                  id: freshActionId('claim', takenIds),
                  kind: 'expense_claim',
                  category: '',
                  amount: { field: amounts[0] ?? '' },
                  description: { en: '{{form.title}} {{job.reference}}' },
                },
              ])
            }
          >
            {t('forms.actions.addClaim')}
          </Button>
        )}
      </div>
      {amounts.length === 0 && claims.length === 0 ? (
        <p className="text-sm text-content-muted">{t('forms.actions.claimNeedsNumber')}</p>
      ) : null}
      <datalist id={listId}>
        {(categories.data ?? []).map((category) => (
          <option key={category.id} value={category.name} />
        ))}
      </datalist>

      {claims.map((claim, index) => {
        const at = `${idPrefix}-${String(index)}`;
        const options = amounts.includes(claim.amount.field)
          ? amounts
          : [claim.amount.field, ...amounts];
        return (
          <fieldset
            key={claim.id}
            className="grid gap-4 rounded-md border border-border-subtle p-3 sm:grid-cols-2"
          >
            <legend className="px-1 text-sm font-medium text-content">
              {t('forms.actions.claimLabel', { number: index + 1 })}
            </legend>
            <div className="flex flex-col gap-1">
              <label htmlFor={`${at}-category`} className="text-sm font-medium text-content">
                {t('forms.actions.category')}
              </label>
              <input
                id={`${at}-category`}
                list={listId}
                disabled={readOnly}
                maxLength={200}
                aria-describedby={`${at}-category-hint`}
                className={inputClass}
                value={claim.category}
                onChange={(event) => edit(index, { category: event.target.value })}
              />
              <p id={`${at}-category-hint`} className="text-xs text-content-muted">
                {t('forms.actions.categoryHint')}
              </p>
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor={`${at}-amount`} className="text-sm font-medium text-content">
                {t('forms.actions.claimAmount')}
              </label>
              <select
                id={`${at}-amount`}
                disabled={readOnly}
                aria-describedby={`${at}-amount-hint`}
                className={inputClass}
                value={claim.amount.field}
                onChange={(event) => edit(index, { amount: { field: event.target.value } })}
              >
                {options.map((field) => (
                  <option key={field} value={field}>
                    {field === ''
                      ? t('forms.actions.choose')
                      : nameOf(definition, field, locale, t)}
                  </option>
                ))}
              </select>
              <p id={`${at}-amount-hint`} className="text-xs text-content-muted">
                {t('forms.actions.claimAmountHint')}
              </p>
            </div>
            {(['en', 'ar'] as const).map((language) => (
              <div key={language} className="flex flex-col gap-1 sm:col-span-2">
                <label
                  htmlFor={`${at}-description-${language}`}
                  className="text-sm font-medium text-content"
                >
                  {language === 'en'
                    ? t('forms.actions.descriptionEn')
                    : t('forms.actions.descriptionAr')}
                </label>
                <input
                  id={`${at}-description-${language}`}
                  dir={language === 'ar' ? 'rtl' : 'ltr'}
                  disabled={readOnly}
                  maxLength={500}
                  className={inputClass}
                  value={claim.description[language] ?? ''}
                  onChange={(event) => {
                    const { ar: _ar, ...rest } = claim.description;
                    const text = event.target.value;
                    edit(index, {
                      description:
                        language === 'en'
                          ? { ...claim.description, en: text }
                          : text === ''
                            ? rest
                            : { ...rest, ar: text },
                    });
                  }}
                />
              </div>
            ))}
            <p className="text-xs text-content-muted sm:col-span-2">
              {t('forms.actions.claimDescriptionHint', {
                job: '{{job.reference}}',
                title: '{{job.title}}',
                form: '{{form.title}}',
                date: '{{submission.date}}',
                interpolation: { escapeValue: false },
              })}
            </p>
            {claim.when === undefined ? null : (
              <p className="text-xs text-content-muted sm:col-span-2">
                {t('forms.actions.conditionKept')}
              </p>
            )}
            {readOnly ? null : (
              <div className="sm:col-span-2">
                <Button
                  variant="ghost"
                  onClick={() => onChange(claims.filter((_, at2) => at2 !== index))}
                >
                  {t('forms.actions.removeClaim', { number: index + 1 })}
                </Button>
              </div>
            )}
          </fieldset>
        );
      })}
    </section>
  );
}

export function FollowUpActions({
  follows,
  onChange,
  takenIds,
  formId,
  readOnly,
}: {
  follows: OpenFormAction[];
  onChange: (follows: OpenFormAction[]) => void;
  takenIds: readonly string[];
  /** The form being built: it cannot open itself. */
  formId: string;
  readOnly: boolean;
}) {
  const { t } = useTranslation();
  const idPrefix = useId();
  const forms = useForms();
  const choices = (forms.data ?? []).filter((item) => item.id !== formId);
  const titleOf = (id: string) => choices.find((item) => item.id === id)?.title;

  const edit = (index: number, change: Partial<OpenFormAction>) =>
    onChange(follows.map((follow, at) => (at === index ? { ...follow, ...change } : follow)));

  return (
    <section className="flex flex-col gap-4 rounded-lg border border-border-subtle bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h2 className="text-base font-semibold text-content">{t('forms.actions.followTitle')}</h2>
          <p className="text-sm text-content-muted">{t('forms.actions.followIntro')}</p>
        </div>
        {readOnly ? null : (
          <Button
            variant="secondary"
            disabled={choices.length === 0}
            onClick={() =>
              onChange([
                ...follows,
                {
                  id: freshActionId('next_form', takenIds),
                  kind: 'open_form',
                  form: choices[0]!.id,
                  required: false,
                },
              ])
            }
          >
            {t('forms.actions.addFollow')}
          </Button>
        )}
      </div>
      {forms.isSuccess && choices.length === 0 && follows.length === 0 ? (
        <p className="text-sm text-content-muted">{t('forms.actions.noForms')}</p>
      ) : null}

      {follows.map((follow, index) => {
        const at = `${idPrefix}-${String(index)}`;
        const chosen = choices.find((item) => item.id === follow.form);
        return (
          <fieldset
            key={follow.id}
            className="flex flex-col gap-3 rounded-md border border-border-subtle p-3"
          >
            <legend className="px-1 text-sm font-medium text-content">
              {t('forms.actions.followLabel', { number: index + 1 })}
            </legend>
            <div className="flex flex-col gap-1">
              <label htmlFor={`${at}-form`} className="text-sm font-medium text-content">
                {t('forms.actions.followForm')}
              </label>
              <select
                id={`${at}-form`}
                disabled={readOnly}
                aria-describedby={`${at}-form-hint`}
                className={inputClass}
                value={follow.form}
                onChange={(event) => edit(index, { form: event.target.value })}
              >
                {titleOf(follow.form) === undefined ? (
                  <option value={follow.form}>{t('forms.actions.followMissing')}</option>
                ) : null}
                {choices.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.latestVersionNumber === null
                      ? t('forms.actions.notPublished', { title: item.title })
                      : item.title}
                  </option>
                ))}
              </select>
              <p id={`${at}-form-hint`} className="text-xs text-content-muted">
                {chosen?.latestVersionNumber === null
                  ? t('forms.actions.followUnpublishedHint')
                  : t('forms.actions.followFormHint')}
              </p>
            </div>
            <label className="flex items-start gap-2 text-sm text-content">
              <input
                type="checkbox"
                className="mt-1"
                disabled={readOnly}
                checked={follow.required}
                onChange={(event) => edit(index, { required: event.target.checked })}
              />
              <span className="flex flex-col">
                {t('forms.actions.followRequired')}
                <span className="text-xs text-content-muted">
                  {t('forms.actions.followRequiredHint')}
                </span>
              </span>
            </label>
            {follow.when === undefined ? null : (
              <p className="text-xs text-content-muted">{t('forms.actions.conditionKept')}</p>
            )}
            {readOnly ? null : (
              <div>
                <Button
                  variant="ghost"
                  onClick={() => onChange(follows.filter((_, at2) => at2 !== index))}
                >
                  {t('forms.actions.removeFollow', { number: index + 1 })}
                </Button>
              </div>
            )}
          </fieldset>
        );
      })}
    </section>
  );
}
