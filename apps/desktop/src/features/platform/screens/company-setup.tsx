import { useTranslation } from '@integr8/i18n';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Badge, Panel } from '~/features/platform/components/platform-bits';
import { Button, Field } from '~/components/ui';
import { messageForError } from '~/lib/errors';
import { formatWhen } from '~/lib/platform-format';
import { platformClient } from '~/features/platform/session';

interface SetupFacts {
  phase: 'setup' | 'demo' | 'published';
  publishedAt: string | null;
  setupOpenUntil: string | null;
  /** Invitations not yet accepted; in setup, all of them are held. */
  heldInvitations: number;
}

/**
 * A company's setup phase (P46).
 *
 * While a company is in setup the developer MCP server may set it up and the
 * people added to it are not invited; **Publish** sends the invitations and
 * ends that access for good. A published company can be reopened for a few
 * hours, with a reason, for setup routes only. Not shown for a test company,
 * which is never published, nor during a demo, which has a panel of its own
 * (`company-demo.tsx`).
 */
export function SetupPanel({ tenantId, facts }: { tenantId: string; facts: SetupFacts }) {
  const { t } = useTranslation();
  const queries = useQueryClient();
  const refresh = () => {
    void queries.invalidateQueries({ queryKey: ['platform', 'company', tenantId] });
    void queries.invalidateQueries({ queryKey: ['platform', 'companies'] });
  };

  const [note, setNote] = useState('');
  const [reason, setReason] = useState('');
  const [hours, setHours] = useState('8');
  // When the page was opened; the panel refreshes after each change anyway.
  const [openedAt] = useState(() => Date.now());

  const publish = useMutation({
    mutationFn: async () => {
      const { data } = await platformClient().POST('/v1/platform/companies/{tenantId}/publish', {
        params: { path: { tenantId } },
        body: note.trim() === '' ? {} : { note: note.trim() },
      });
      return data;
    },
    onSuccess: refresh,
  });

  const reopen = useMutation({
    mutationFn: async () => {
      await platformClient().POST('/v1/platform/companies/{tenantId}/setup/reopen', {
        params: { path: { tenantId } },
        body: { reason: reason.trim(), hours: Number(hours) },
      });
    },
    onSuccess: () => {
      setReason('');
      refresh();
    },
  });

  const close = useMutation({
    mutationFn: async () => {
      await platformClient().POST('/v1/platform/companies/{tenantId}/setup/close', {
        params: { path: { tenantId } },
      });
    },
    onSuccess: refresh,
  });

  const sent = publish.data;
  const openUntil =
    facts.setupOpenUntil !== null && new Date(facts.setupOpenUntil).getTime() > openedAt
      ? facts.setupOpenUntil
      : null;
  const hoursValid = /^\d+$/u.test(hours) && Number(hours) >= 1 && Number(hours) <= 24;

  return (
    <Panel title={t('platform.setup.title')}>
      {facts.phase === 'setup' ? (
        <div className="flex flex-col gap-3 text-sm">
          <p className="text-content">{t('platform.setup.inSetup')}</p>
          <p>
            <Badge tone="warning">
              {t('platform.setup.held', { count: facts.heldInvitations })}
            </Badge>
          </p>
          <p className="text-content-muted">{t('platform.setup.publishHint')}</p>
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              publish.mutate();
            }}
          >
            <div className="min-w-64 flex-1">
              <Field
                label={t('platform.setup.note')}
                maxLength={500}
                value={note}
                onChange={(event) => setNote(event.target.value)}
                {...(publish.isError ? { error: messageForError(publish.error, t) } : {})}
              />
            </div>
            <Button type="submit" busy={publish.isPending}>
              {publish.isPending ? t('platform.setup.publishing') : t('platform.setup.publish')}
            </Button>
          </form>
        </div>
      ) : (
        <div className="flex flex-col gap-3 text-sm">
          <p className="text-content">
            {t('platform.setup.published', { when: formatWhen(facts.publishedAt) })}
          </p>
          {sent === undefined ? null : (
            <div className="flex flex-col gap-1">
              <p className="text-success">
                {t('platform.setup.sent', {
                  sent: sent.invitations.filter((item) => item.emailed).length,
                  count: sent.invitations.length,
                })}
              </p>
              {sent.invitations
                .filter((item) => !item.emailed)
                .map((item) => (
                  <p key={item.id} className="text-warning">
                    {t('platform.setup.notSent', {
                      email: item.email,
                      problem: item.emailProblem ?? '',
                    })}
                  </p>
                ))}
            </div>
          )}
          {openUntil === null ? (
            <form
              className="flex flex-wrap items-end gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                reopen.mutate();
              }}
            >
              <div className="min-w-64 flex-1">
                <Field
                  label={t('platform.setup.reason')}
                  required
                  minLength={10}
                  maxLength={500}
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                  {...(reopen.isError ? { error: messageForError(reopen.error, t) } : {})}
                />
              </div>
              <div className="w-24">
                <Field
                  label={t('platform.setup.hours')}
                  inputMode="numeric"
                  value={hours}
                  onChange={(event) => setHours(event.target.value)}
                />
              </div>
              <Button
                type="submit"
                variant="secondary"
                busy={reopen.isPending}
                disabled={reason.trim().length < 10 || !hoursValid}
              >
                {reopen.isPending ? t('platform.setup.reopening') : t('platform.setup.reopen')}
              </Button>
            </form>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              <p className="text-warning">
                {t('platform.setup.openUntil', { when: formatWhen(openUntil) })}
              </p>
              <Button
                type="button"
                variant="secondary"
                busy={close.isPending}
                onClick={() => close.mutate()}
              >
                {close.isPending ? t('platform.setup.closing') : t('platform.setup.close')}
              </Button>
              {close.isError ? (
                <p className="text-danger">{messageForError(close.error, t)}</p>
              ) : null}
            </div>
          )}
        </div>
      )}
    </Panel>
  );
}
