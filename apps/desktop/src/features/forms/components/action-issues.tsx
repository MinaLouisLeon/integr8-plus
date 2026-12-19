import { FORM_ACTION_ISSUE_CODES, type FormActionIssueCode } from '@integr8/form-engine';
import { apiErrorMessage, type TFunction, useTranslation } from '@integr8/i18n';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '~/components/ui';
import { session } from '~/lib/session';
import { type DraftCheck, saveDraftActions } from '../api';

/**
 * What stands between the draft's actions and publishing, with a way out of
 * the commonest one.
 *
 * A single expense claim names the company's expense category by name, so a
 * form imported from a file, or copied from another company, can name one this
 * company does not have. The owner's decision (P40, decision 4): staff then
 * choose, here, to **create** that category or to **use** one the company has
 * instead (the action is changed to name it). Staff work inside the company
 * as its owner, so both go through the company's own routes.
 */

export const categoriesKey = ['expenses', 'categories'] as const;

export interface Category {
  id: string;
  name: string;
}

export function ActionIssueList({
  formId,
  issues,
  actions,
  readOnly,
  flush,
  onSaved,
  onFixed,
}: {
  formId: string;
  issues: DraftCheck['actionIssues'];
  actions: readonly unknown[];
  readOnly: boolean;
  flush: () => Promise<number | null>;
  /** The draft's actions changed here: the builder adopts them and the new revision. */
  onSaved: (actions: unknown[], revision: number) => void;
  /** Something was fixed: check again. */
  onFixed: () => void;
}) {
  const { t } = useTranslation();
  if (issues.length === 0) {
    return null;
  }
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-base font-semibold text-content">{t('forms.actionIssues.title')}</h3>
      <ul className="flex flex-col gap-3">
        {issues.map((issue) => (
          <li
            key={`${issue.code}:${issue.path}`}
            className="flex flex-col gap-2 rounded-md border border-border-subtle px-3 py-2 text-sm"
          >
            <span className="text-content">{describe(issue, actions, t)}</span>
            {issue.code === 'unknown_category' && !readOnly ? (
              <CategoryChoice
                formId={formId}
                actionId={issue.action}
                name={categoryOf(actions, issue.action) ?? ''}
                actions={actions}
                flush={flush}
                onSaved={onSaved}
                onFixed={onFixed}
              />
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

function categoryOf(actions: readonly unknown[], actionId: string | null): string | undefined {
  const action = actions.find(
    (candidate) => (candidate as { id?: unknown } | null)?.id === actionId,
  ) as { category?: unknown } | undefined;
  return typeof action?.category === 'string' ? action.category : undefined;
}

function describe(
  issue: DraftCheck['actionIssues'][number],
  actions: readonly unknown[],
  t: TFunction,
): string {
  switch (issue.code) {
    case 'unknown_category':
      return t('forms.actionIssues.unknownCategory', {
        name: categoryOf(actions, issue.action) ?? '',
      });
    case 'form_unavailable':
      return t('forms.actionIssues.formUnavailable');
    case 'needs_module':
      return t('forms.actionIssues.needsModule');
    default:
      // The engine's own checks, said as the Actions tab says them.
      return (FORM_ACTION_ISSUE_CODES as readonly string[]).includes(issue.code)
        ? t(`forms.actions.issues.${issue.code as FormActionIssueCode}`)
        : issue.message;
  }
}

function CategoryChoice({
  formId,
  actionId,
  name,
  actions,
  flush,
  onSaved,
  onFixed,
}: {
  formId: string;
  actionId: string | null;
  name: string;
  actions: readonly unknown[];
  flush: () => Promise<number | null>;
  onSaved: (actions: unknown[], revision: number) => void;
  onFixed: () => void;
}) {
  const { t } = useTranslation();
  const queries = useQueryClient();
  const [chosen, setChosen] = useState('');
  const [busy, setBusy] = useState<'create' | 'use' | null>(null);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const categories = useQuery({
    queryKey: categoriesKey,
    queryFn: async (): Promise<Category[]> =>
      (await session().client.GET('/v1/expenses/categories', { params: { query: {} } })).data!
        .items,
  });

  const create = async () => {
    setBusy('create');
    setProblem(undefined);
    try {
      await session().client.POST('/v1/expenses/categories', { body: { name: name.trim() } });
      await queries.invalidateQueries({ queryKey: categoriesKey });
      onFixed();
    } catch (error) {
      setProblem(apiErrorMessage(error, t));
    } finally {
      setBusy(null);
    }
  };

  const use = async () => {
    setBusy('use');
    setProblem(undefined);
    try {
      const revision = await flush();
      if (revision === null) {
        return;
      }
      const next = actions.map((action) =>
        (action as { id?: unknown }).id === actionId
          ? { ...(action as Record<string, unknown>), category: chosen }
          : action,
      );
      const saved = await saveDraftActions(formId, next, revision);
      onSaved(next, saved.revision);
      onFixed();
    } catch (error) {
      setProblem(apiErrorMessage(error, t));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        variant="secondary"
        busy={busy === 'create'}
        disabled={busy !== null || name.trim() === ''}
        onClick={() => void create()}
      >
        {t('forms.actionIssues.create', { name })}
      </Button>
      <span className="text-content-muted">{t('forms.actionIssues.or')}</span>
      <select
        aria-label={t('forms.actionIssues.useLabel')}
        className="rounded-md border border-border bg-surface px-2 py-1 text-content"
        value={chosen}
        disabled={busy !== null || categories.data === undefined}
        onChange={(event) => setChosen(event.target.value)}
      >
        <option value="">{t('forms.actionIssues.choose')}</option>
        {(categories.data ?? []).map((category) => (
          <option key={category.id} value={category.name}>
            {category.name}
          </option>
        ))}
      </select>
      <Button
        variant="secondary"
        busy={busy === 'use'}
        disabled={busy !== null || chosen === ''}
        onClick={() => void use()}
      >
        {t('forms.actionIssues.use')}
      </Button>
      {problem === undefined ? null : (
        <p role="alert" className="w-full text-danger">
          {problem}
        </p>
      )}
    </div>
  );
}
