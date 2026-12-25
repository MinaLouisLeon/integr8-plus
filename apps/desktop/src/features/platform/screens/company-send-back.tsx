import { ApiRequestError } from '@integr8/api-client';
import { type TFunction, useTranslation } from '@integr8/i18n';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Panel } from '~/features/platform/components/platform-bits';
import { platformClient } from '~/features/platform/session';
import { Button, Field, LoadingState } from '~/components/ui';
import { messageForError } from '~/lib/errors';

/**
 * Sending a test twin's setup back to the real company it was made from (P44,
 * D5). Shown on a test company's page; a company that is not a twin answers
 * `not_a_twin` and the panel stays away. It shows what would change first,
 * and the API only adds and updates: forms arrive as drafts somebody
 * publishes in the real company.
 */
export function SendBackPanel({ tenantId }: { tenantId: string }) {
  const { t } = useTranslation();
  const queries = useQueryClient();
  const [reason, setReason] = useState('');
  const queryKey = ['platform', 'companies', tenantId, 'send-back'];
  const preview = useQuery({
    queryKey,
    queryFn: async () => {
      const { data } = await platformClient().GET(
        '/v1/platform/companies/{tenantId}/test-twin/send-back',
        { params: { path: { tenantId } } },
      );
      return data;
    },
    retry: false,
  });
  const send = useMutation({
    mutationFn: async () => {
      const { data } = await platformClient().POST(
        '/v1/platform/companies/{tenantId}/test-twin/send-back',
        { params: { path: { tenantId } }, body: { reason: reason.trim() } },
      );
      return data;
    },
    onSuccess: () => {
      setReason('');
      void queries.invalidateQueries({ queryKey });
    },
  });

  if (preview.error instanceof ApiRequestError && preview.error.code === 'not_a_twin') {
    return null;
  }
  const plan = preview.data;
  const lines = plan === undefined ? [] : sendBackLines(plan.changes, t);
  return (
    <Panel
      title={t('platform.testTwin.sendBack.title')}
      description={t('platform.testTwin.sendBack.description')}
    >
      {preview.isPending ? <LoadingState label={t('platform.testTwin.sendBack.loading')} /> : null}
      {preview.isError ? (
        <p className="text-sm text-danger">{messageForError(preview.error, t)}</p>
      ) : null}
      {plan === undefined ? null : (
        <div className="flex flex-col gap-3 text-sm">
          <p className="text-content">
            {t('platform.testTwin.sendBack.to', { name: plan.source.name, slug: plan.source.slug })}
          </p>
          {lines.length === 0 ? (
            <p className="text-content-muted">{t('platform.testTwin.sendBack.nothing')}</p>
          ) : (
            <ul className="list-disc ps-5 text-content-muted">
              {lines.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          )}
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              send.mutate();
            }}
          >
            <div className="min-w-64 flex-1">
              <Field
                label={t('platform.testTwin.sendBack.reason')}
                required
                minLength={3}
                maxLength={500}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                {...(send.isError ? { error: messageForError(send.error, t) } : {})}
              />
            </div>
            <Button
              type="submit"
              variant="secondary"
              busy={send.isPending}
              disabled={reason.trim().length < 3 || lines.length === 0}
            >
              {send.isPending
                ? t('platform.testTwin.sendBack.sending')
                : t('platform.testTwin.sendBack.send')}
            </Button>
          </form>
          {send.data === undefined ? null : (
            <p className="text-success">
              {t('platform.testTwin.sendBack.sent', { name: send.data.source.name })}
            </p>
          )}
          {send.data?.storageProblem == null ? null : (
            <p className="text-warning">
              {t('platform.testTwin.storageProblem', { problem: send.data.storageProblem })}
            </p>
          )}
        </div>
      )}
    </Panel>
  );
}

interface SendBackChanges {
  settings: string[];
  modules: { key: string; enabled: boolean }[];
  roles: { added: string[]; updated: string[]; skipped: string[] };
  qualificationTypes: string[];
  jobTypes: { added: string[]; updated: string[] };
  deadlineRules: boolean;
  expenseCategories: string[];
  ledgerAccounts: string[];
  forms: { added: string[]; drafted: string[] };
  documentTemplates: string[];
  droppedActions: number;
}

type SendBackListKey =
  | 'settings'
  | 'modules'
  | 'rolesAdded'
  | 'rolesUpdated'
  | 'rolesSkipped'
  | 'qualificationTypes'
  | 'jobTypesAdded'
  | 'jobTypesUpdated'
  | 'expenseCategories'
  | 'ledgerAccounts'
  | 'formsAdded'
  | 'formsDrafted'
  | 'documentTemplates';

/** One plain line per kind of change, leaving out the kinds with none. */
function sendBackLines(changes: SendBackChanges, t: TFunction): string[] {
  const list = (values: readonly string[]) => values.join(', ');
  const lines: string[] = [];
  const add = (key: SendBackListKey, values: readonly string[]) => {
    if (values.length > 0) {
      lines.push(t(`platform.testTwin.sendBack.${key}`, { list: list(values) }));
    }
  };
  add('settings', changes.settings);
  add(
    'modules',
    changes.modules.map((module) =>
      t(module.enabled ? 'platform.testTwin.sendBack.on' : 'platform.testTwin.sendBack.off', {
        key: module.key,
      }),
    ),
  );
  add('rolesAdded', changes.roles.added);
  add('rolesUpdated', changes.roles.updated);
  add('rolesSkipped', changes.roles.skipped);
  add('qualificationTypes', changes.qualificationTypes);
  add('jobTypesAdded', changes.jobTypes.added);
  add('jobTypesUpdated', changes.jobTypes.updated);
  if (changes.deadlineRules) {
    lines.push(t('platform.testTwin.sendBack.deadlineRules'));
  }
  add('expenseCategories', changes.expenseCategories);
  add('ledgerAccounts', changes.ledgerAccounts);
  add('formsAdded', changes.forms.added);
  add('formsDrafted', changes.forms.drafted);
  add('documentTemplates', changes.documentTemplates);
  if (changes.droppedActions > 0) {
    lines.push(t('platform.testTwin.droppedActions', { steps: changes.droppedActions }));
  }
  return lines;
}
