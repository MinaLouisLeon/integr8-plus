import { ROLES, type Role } from '@integr8/core';
import { useTranslation } from '@integr8/i18n';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Panel } from '~/features/platform/components/platform-bits';
import { platformClient } from '~/features/platform/session';
import { Button, Field, LoadingState } from '~/components/ui';
import { messageForError } from '~/lib/errors';
import { formatBytes, formatDate } from '~/lib/platform-format';

/**
 * A company's demo (0031): between setup and publishing, its people try its
 * own apps with made-up sign-ins.
 *
 * Shown while the company is in setup, to start one, and while one runs: the
 * sign-ins (each password once, on this screen only), moving its last day,
 * and ending it, which names what is deleted and asks for the short name.
 * The panel stays mounted from one phase to the next, so the passwords made
 * by Start are still on screen when the page has read the company again.
 */
export function DemoPanel({
  tenantId,
  slug,
  phase,
}: {
  tenantId: string;
  slug: string;
  phase: 'setup' | 'demo';
}) {
  const { t } = useTranslation();
  const queries = useQueryClient();
  const queryKey = ['platform', 'company', tenantId, 'demo'];
  const [endsOn, setEndsOn] = useState('');
  const [roles, setRoles] = useState<Role[]>([]);
  const [companyRoleIds, setCompanyRoleIds] = useState<string[]>([]);
  const [passwords, setPasswords] = useState<Readonly<Record<string, string>>>({});
  const [copied, setCopied] = useState(false);
  const [confirm, setConfirm] = useState('');

  const refresh = () => {
    // The company's own key is the start of the demo's, so both are read again.
    void queries.invalidateQueries({ queryKey: ['platform', 'company', tenantId] });
    void queries.invalidateQueries({ queryKey: ['platform', 'companies'] });
  };
  const path = { tenantId };

  const demo = useQuery({
    queryKey,
    queryFn: async () => {
      const { data } = await platformClient().GET('/v1/platform/companies/{tenantId}/demo', {
        params: { path },
      });
      return data;
    },
  });

  const start = useMutation({
    mutationFn: async () => {
      const { data } = await platformClient().POST('/v1/platform/companies/{tenantId}/demo/start', {
        params: { path },
        body: { endsAt: endOfDay(endsOn), roles, companyRoleIds },
      });
      return data;
    },
    onSuccess: (data) => {
      setPasswords(
        Object.fromEntries((data?.accounts ?? []).map((item) => [item.userId, item.password])),
      );
      setEndsOn('');
      refresh();
    },
  });

  const extend = useMutation({
    mutationFn: async () => {
      await platformClient().PATCH('/v1/platform/companies/{tenantId}/demo', {
        params: { path },
        body: { endsAt: endOfDay(endsOn) },
      });
    },
    onSuccess: () => {
      setEndsOn('');
      refresh();
    },
  });

  const reset = useMutation({
    mutationFn: async (userId: string) => {
      const { data } = await platformClient().POST(
        '/v1/platform/companies/{tenantId}/demo/accounts/{userId}/password',
        { params: { path: { tenantId, userId } } },
      );
      return data;
    },
    onSuccess: (data) => {
      if (data !== undefined) {
        setCopied(false);
        setPasswords((known) => ({ ...known, [data.userId]: data.password }));
      }
    },
  });

  const end = useMutation({
    mutationFn: async () => {
      await platformClient().POST('/v1/platform/companies/{tenantId}/demo/end', {
        params: { path },
        body: { confirmSlug: confirm.trim() },
      });
    },
    onSuccess: () => {
      setPasswords({});
      setConfirm('');
      refresh();
    },
  });

  if (phase === 'setup') {
    return (
      <Panel title={t('platform.demo.title')} description={t('platform.demo.intro')}>
        <form
          className="flex flex-col gap-3 text-sm"
          onSubmit={(event) => {
            event.preventDefault();
            end.reset();
            start.mutate();
          }}
        >
          {end.isSuccess ? <p className="text-success">{t('platform.demo.ended')}</p> : null}
          <div className="max-w-xs">
            <Field
              label={t('platform.demo.endsOn')}
              hint={t('platform.demo.endsHint')}
              type="date"
              required
              value={endsOn}
              onChange={(event) => setEndsOn(event.target.value)}
              {...(start.isError ? { error: messageForError(start.error, t) } : {})}
            />
          </div>
          <fieldset className="flex flex-col gap-2">
            <legend className="font-medium text-content">{t('platform.demo.rolesLabel')}</legend>
            <p className="text-content-muted">{t('platform.demo.ownerAlways')}</p>
            <div className="flex flex-wrap gap-4">
              {ROLES.filter((role) => role !== 'owner').map((role) => (
                <Choice
                  key={role}
                  label={t(`workspace.role.${role}`)}
                  checked={roles.includes(role)}
                  onChange={() => setRoles((chosen) => toggled(chosen, role))}
                />
              ))}
              {(demo.data?.companyRoles ?? []).map((role) => (
                <Choice
                  key={role.id}
                  label={role.name}
                  checked={companyRoleIds.includes(role.id)}
                  onChange={() => setCompanyRoleIds((chosen) => toggled(chosen, role.id))}
                />
              ))}
            </div>
          </fieldset>
          <div>
            <Button type="submit" busy={start.isPending} disabled={endsOn === ''}>
              {start.isPending ? t('platform.demo.starting') : t('platform.demo.start')}
            </Button>
          </div>
        </form>
      </Panel>
    );
  }

  const facts = demo.data;
  const withPassword = (facts?.accounts ?? []).filter(
    (account) => passwords[account.userId] !== undefined,
  );
  return (
    <Panel title={t('platform.demo.title')}>
      {demo.isPending ? <LoadingState /> : null}
      {demo.isError ? (
        <p className="text-sm text-danger">{messageForError(demo.error, t)}</p>
      ) : null}
      {facts === undefined ? null : (
        <div className="flex flex-col gap-5 text-sm">
          <p className={facts.over ? 'text-warning' : 'text-content'}>
            {t(facts.over ? 'platform.demo.over' : 'platform.demo.running', {
              when: formatDate(facts.endsAt),
            })}
          </p>

          <section className="flex flex-col gap-2">
            <h3 className="font-medium text-content">{t('platform.demo.accounts')}</h3>
            <p className="text-content-muted">{t('platform.demo.shortName', { slug })}</p>
            <ul className="flex flex-col gap-2">
              {facts.accounts.map((account) => (
                <li key={account.userId} className="flex flex-wrap items-center gap-3">
                  <span className="text-content">
                    {account.companyRole ?? t(`workspace.role.${account.role}`)}
                  </span>
                  <span className="font-mono text-xs text-content-muted">{account.email}</span>
                  {passwords[account.userId] === undefined ? null : (
                    <code className="rounded bg-surface-muted px-2 py-0.5 text-content">
                      {passwords[account.userId]}
                    </code>
                  )}
                  <Button
                    type="button"
                    variant="secondary"
                    aria-label={t('platform.demo.newPasswordFor', { email: account.email })}
                    disabled={reset.isPending}
                    onClick={() => reset.mutate(account.userId)}
                  >
                    {t('platform.demo.newPassword')}
                  </Button>
                </li>
              ))}
            </ul>
            {reset.isError ? (
              <p className="text-danger">{messageForError(reset.error, t)}</p>
            ) : null}
            {withPassword.length === 0 ? null : (
              <div className="flex flex-wrap items-center gap-3">
                <p className="text-warning">{t('platform.demo.passwordOnce')}</p>
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => {
                    void navigator.clipboard
                      .writeText(
                        withPassword
                          .map((account) => `${account.email}  ${passwords[account.userId] ?? ''}`)
                          .join('\n'),
                      )
                      .then(() => setCopied(true));
                  }}
                >
                  {copied ? t('platform.demo.copied') : t('platform.demo.copy')}
                </Button>
              </div>
            )}
          </section>

          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              extend.mutate();
            }}
          >
            <Field
              label={t('platform.demo.endsOn')}
              type="date"
              value={endsOn}
              onChange={(event) => setEndsOn(event.target.value)}
              {...(extend.isError ? { error: messageForError(extend.error, t) } : {})}
            />
            <Button
              type="submit"
              variant="secondary"
              busy={extend.isPending}
              disabled={endsOn === ''}
            >
              {extend.isPending ? t('platform.demo.extending') : t('platform.demo.extend')}
            </Button>
          </form>

          <form
            className="flex flex-col gap-3 border-t border-border-subtle pt-4"
            onSubmit={(event) => {
              event.preventDefault();
              end.mutate();
            }}
          >
            <h3 className="font-medium text-content">{t('platform.demo.endTitle')}</h3>
            <p className="text-content-muted">{t('platform.demo.endHint')}</p>
            <Deletes deletes={facts.deletes} />
            <div className="flex flex-wrap items-end gap-3">
              <Field
                label={t('platform.demo.confirm', { slug })}
                autoComplete="off"
                value={confirm}
                onChange={(event) => setConfirm(event.target.value)}
                {...(end.isError ? { error: messageForError(end.error, t) } : {})}
              />
              <Button type="submit" busy={end.isPending} disabled={confirm.trim() !== slug}>
                {end.isPending ? t('platform.demo.ending') : t('platform.demo.end')}
              </Button>
            </div>
          </form>
        </div>
      )}
    </Panel>
  );
}

type RecordKind =
  | 'customers'
  | 'sites'
  | 'work_orders'
  | 'submissions'
  | 'documents'
  | 'crm_leads'
  | 'crm_opportunities'
  | 'crm_quotes'
  | 'erp_sales_orders'
  | 'erp_invoices'
  | 'erp_items'
  | 'erp_purchase_orders'
  | 'erp_assets'
  | 'hr_employees'
  | 'hr_expense_claims';

/** What ending the demo deletes: the counts, and that they are not everything. */
function Deletes({
  deletes,
}: {
  deletes: {
    records: Partial<Record<RecordKind, number>>;
    files: number;
    fileBytes: number;
  } | null;
}) {
  const { t } = useTranslation();
  const records = Object.entries(deletes?.records ?? {}) as [RecordKind, number][];
  const files = deletes?.files ?? 0;
  if (records.length === 0 && files === 0) {
    return <p className="text-content">{t('platform.demo.nothing')}</p>;
  }
  return (
    <div className="text-content">
      <p>{t('platform.demo.deletes')}</p>
      <ul className="list-disc ps-5">
        {records.map(([kind, number]) => (
          <li key={kind}>
            {t('platform.demo.line', { kind: t(`platform.demo.records.${kind}`), number })}
          </li>
        ))}
        {files === 0 ? null : (
          <li>
            {t('platform.demo.files', {
              number: files,
              size: formatBytes(deletes?.fileBytes ?? 0),
            })}
          </li>
        )}
        <li>{t('platform.demo.more')}</li>
      </ul>
    </div>
  );
}

function Choice({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: () => void;
}) {
  return (
    <label className="flex items-center gap-2 text-content">
      <input type="checkbox" checked={checked} onChange={onChange} />
      {label}
    </label>
  );
}

function toggled<T>(chosen: readonly T[], value: T): T[] {
  return chosen.includes(value) ? chosen.filter((item) => item !== value) : [...chosen, value];
}

/** The end of the day chosen, where the staff member is. */
function endOfDay(day: string): string {
  return new Date(`${day}T23:59:59`).toISOString();
}
