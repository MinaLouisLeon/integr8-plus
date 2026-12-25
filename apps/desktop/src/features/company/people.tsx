import { ApiRequestError } from '@integr8/api-client';
import type { Grant, Role } from '@integr8/core';
import { formatPercent, type TFunction, useTranslation } from '@integr8/i18n';
import { MemberRolePicker } from '@integr8/operations-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { useState, type FormEvent } from 'react';
import { OperationsScreens } from '~/features/operations/screens';
import { Button, ErrorState, Field, LoadingState } from '~/components/ui';
import { parseSharePercent, unassignedFromRefusal } from '~/lib/assistant-shares';
import { messageForError } from '~/lib/errors';
import {
  invitableRoles,
  manageableGrants,
  mayChangeRole,
  mayGiveGrant,
  roleOptions,
} from '~/lib/people';
import { session } from '~/lib/session';

/**
 * Who is in this company, and what they may do (P18).
 *
 * The screen for the four routes P18 added. Two things it does that a simpler
 * version would not:
 *
 * - **It says whether the invitation actually left.** The API reports
 *   `emailed`, and an invitation whose message failed is shown as such with a
 *   resend button, rather than a cheerful "sent" that is not true.
 * - **It states the fifteen-minute window.** Suspending or removing somebody
 *   stops them signing in at once, but a session already open can last a
 *   quarter of an hour longer. Somebody dismissing an employee needs to know
 *   that, and the place to tell them is here, not in a document.
 *
 * Since ADR-0010 it also shows and changes grants: HR or inventory work given
 * on top of a role. Only the owner makes somebody an HR manager, by role,
 * invitation or grant, so nobody else is offered it.
 *
 * Since ADR-0013 a member may hold one of the company's own roles instead of
 * a built-in one: the role picker offers both, and the company roles screen
 * is reached from here.
 *
 * Since ADR-0002 (D6) those who assign roles also divide the company's
 * assistant allowance: each person a whole percentage of it, in percentages
 * only, never the counts or money behind them.
 */

type Status = 'invited' | 'active' | 'suspended';

interface Member {
  userId: string;
  email: string;
  displayName: string;
  role: Role;
  grants: Grant[];
  /** The company's own role, whose base is `role` (ADR-0013). */
  customRole?: { id: string; name: string } | null;
  status: Status;
  /** Whether this member may use the assistant (docs/ai; ADR-0001). */
  aiEnabled: boolean;
  /** The app stores' reviewer account Integr8 made (0023): no seat, and its role stays. */
  storeReviewer?: boolean;
}

/** Who is looking at the screen: their role and what they may do. */
interface Viewer {
  role: Role | undefined;
  permissions: readonly string[];
}

/**
 * A refusal from the member routes in words: the catalogue's message for its
 * code (ADR-0012), except that a plain 403 on a change touching the HR
 * manager role or grant is the owner-only rule, which says more here.
 */
function peopleError(failure: unknown, t: TFunction, touchesHr: boolean): string {
  if (failure instanceof ApiRequestError && failure.code === 'forbidden' && touchesHr) {
    return t('workspace.members.hrOwnerOnly');
  }
  return messageForError(failure, t);
}

interface Invitation {
  id: string;
  email: string;
  role: Role;
  expiresAt: string;
  emailed: boolean | null;
}

export function PeopleRoute() {
  const { t } = useTranslation();
  const queries = useQueryClient();
  const [notice, setNotice] = useState<string | null>(null);

  const me = useQuery({
    queryKey: ['me'],
    queryFn: async () => {
      const { data } = await session().client.GET('/v1/me');
      return data;
    },
  });
  const viewer: Viewer = { role: me.data?.role, permissions: me.data?.permissions ?? [] };

  // Not ['members'] itself: the shared screens keep only the list's items there
  // (the crew picker, timesheets, leads), and this keeps the whole page. Under
  // the same key, opening People first made a new work order crash. Still under
  // ['members'], so invalidating that refreshes both.
  const members = useQuery({
    queryKey: ['members', 'page'],
    queryFn: async () => {
      const { data } = await session().client.GET('/v1/members');
      return data;
    },
  });

  const invitations = useQuery({
    queryKey: ['members', 'invitations'],
    queryFn: async () => {
      const { data } = await session().client.GET('/v1/members/invitations');
      return data;
    },
  });

  const refresh = () => {
    void queries.invalidateQueries({ queryKey: ['members'] });
  };

  if (members.isPending) {
    return <LoadingState />;
  }

  if (members.isError || members.data === undefined) {
    return (
      <ErrorState
        requestId={members.error instanceof ApiRequestError ? members.error.requestId : undefined}
        onRetry={() => void members.refetch()}
      />
    );
  }

  return (
    <OperationsScreens>
      <main className="flex flex-col gap-8">
        <header className="flex flex-col gap-1">
          <h1 className="text-2xl font-semibold text-content">{t('workspace.members.manage')}</h1>
          <p className="text-sm text-content-muted">{t('workspace.members.manageSubtitle')}</p>
        </header>

        {/* The company's own roles (ADR-0013), kept beside the people who hold them. */}
        <Link
          to="/settings/roles"
          className="flex flex-col gap-1 self-start rounded-lg border border-border-subtle bg-surface px-4 py-3 text-start hover:bg-surface-muted"
        >
          <span className="text-sm font-semibold text-content">{t('roles.open')}</span>
          <span className="text-xs text-content-muted">{t('roles.openHint')}</span>
        </Link>

        {notice === null || notice === '' ? null : (
          <p role="status" className="rounded-md bg-surface-muted px-3 py-2 text-sm text-content">
            {notice}
          </p>
        )}

        <InviteForm
          viewer={viewer}
          onDone={(message) => {
            setNotice(message);
            refresh();
          }}
        />

        <section className="flex flex-col gap-3">
          <h2 className="text-base font-semibold text-content">{t('workspace.members.title')}</h2>
          <ul className="flex flex-col gap-2">
            {members.data.items.map((member) => (
              <MemberRow
                key={member.userId}
                member={member}
                viewer={viewer}
                onDone={(message) => {
                  setNotice(message);
                  refresh();
                }}
              />
            ))}
          </ul>
          <p className="text-xs text-content-muted">{t('roles.picker.note')}</p>
          {/*
            Said here because this is where somebody acts on it, and a person
            removing a dismissed employee deserves to know it is not instant.
          */}
          <p className="text-xs text-content-muted">{t('workspace.members.accessNote')}</p>
          <p className="text-xs text-content-muted">{t('workspace.members.grantsNote')}</p>
        </section>

        {viewer.permissions.includes('member.update_role') ? <AssistantShares /> : null}

        {invitations.data === undefined || invitations.data.items.length === 0 ? null : (
          <section className="flex flex-col gap-3">
            <h2 className="text-base font-semibold text-content">
              {t('workspace.members.pending')}
            </h2>
            <ul className="flex flex-col gap-2">
              {invitations.data.items.map((invitation) => (
                <InvitationRow
                  key={invitation.id}
                  invitation={invitation as Invitation}
                  onDone={(message) => {
                    setNotice(message);
                    refresh();
                  }}
                />
              ))}
            </ul>
          </section>
        )}
      </main>
    </OperationsScreens>
  );
}

function InviteForm({ viewer, onDone }: { viewer: Viewer; onDone: (message: string) => void }) {
  const { t } = useTranslation();
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('engineer');
  const roles = invitableRoles(viewer.role);
  const [error, setError] = useState<string | undefined>(undefined);

  const invite = useMutation({
    mutationFn: async () => {
      const { data } = await session().client.POST('/v1/members/invitations', {
        body: { email, role },
      });
      return data;
    },
    onSuccess: (data) => {
      setEmail('');
      // The honest two-outcome case: the invitation exists either way, but
      // only one of them means somebody received anything.
      onDone(
        data?.emailed === false
          ? t('workspace.members.invitedNoEmail')
          : t('workspace.members.invited', { email }),
      );
    },
    onError: (failure) => {
      setError(peopleError(failure, t, role === 'hr_manager'));
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setError(undefined);
    invite.mutate();
  };

  return (
    <form onSubmit={submit} className="flex flex-wrap items-end gap-3" noValidate>
      <div className="min-w-64 flex-1">
        <Field
          label={t('workspace.members.inviteEmail')}
          type="email"
          required
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          {...(error === undefined ? {} : { error })}
        />
      </div>
      <label className="flex flex-col gap-1 text-sm">
        <span className="font-medium text-content">{t('workspace.members.inviteRole')}</span>
        <select
          value={role}
          onChange={(event) => setRole(event.target.value as Role)}
          className="rounded-md border border-border-subtle bg-surface px-3 py-2 text-content"
        >
          {roles.map((option) => (
            <option key={option} value={option}>
              {t(`workspace.role.${option}`)}
            </option>
          ))}
        </select>
      </label>
      <Button type="submit" busy={invite.isPending}>
        {t('workspace.members.inviteSend')}
      </Button>
    </form>
  );
}

type MemberAction =
  | { kind: 'grant'; grant: Grant; give: boolean }
  | { kind: 'status'; status: 'active' | 'suspended' }
  | { kind: 'ai'; enabled: boolean }
  | { kind: 'remove' };

function MemberRow({
  member,
  viewer,
  onDone,
}: {
  member: Member;
  viewer: Viewer;
  onDone: (message: string) => void;
}) {
  const { t } = useTranslation();
  const queries = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const grants = manageableGrants(viewer.role, viewer.permissions);
  const roleLocked = member.storeReviewer === true || !mayChangeRole(viewer.role, member.role);
  const mayToggleAi = viewer.permissions.includes('member.update_role');

  const act = useMutation({
    mutationFn: async (action: MemberAction) => {
      if (action.kind === 'grant') {
        const params = { path: { userId: member.userId, capability: action.grant } };
        await (action.give
          ? session().client.PUT('/v1/members/{userId}/grants/{capability}', { params })
          : session().client.DELETE('/v1/members/{userId}/grants/{capability}', { params }));
        return;
      }
      if (action.kind === 'status') {
        await session().client.PATCH('/v1/members/{userId}/status', {
          params: { path: { userId: member.userId } },
          body: { status: action.status },
        });
        return;
      }
      if (action.kind === 'ai') {
        await session().client.PATCH('/v1/members/{userId}/ai', {
          params: { path: { userId: member.userId } },
          body: { aiEnabled: action.enabled },
        });
        // The member's own menu follows this switch.
        void queries.invalidateQueries({ queryKey: ['ai', 'capabilities'] });
        return;
      }
      await session().client.DELETE('/v1/members/{userId}', {
        params: { path: { userId: member.userId } },
      });
    },
    onSuccess: (_result, action) => {
      setError(null);
      if (action.kind === 'grant') {
        const words = { name: member.displayName, grant: t(`workspace.grant.${action.grant}`) };
        onDone(
          action.give
            ? t('workspace.members.grantGiven', words)
            : t('workspace.members.grantRemoved', words),
        );
        return;
      }
      onDone('');
    },
    onError: (failure, action) => {
      const touchesHr = action.kind === 'grant' && action.grant === 'hr_manager';
      setError(peopleError(failure, t, touchesHr));
    },
  });

  return (
    <li className="flex flex-col gap-1 rounded-md border border-border-subtle bg-surface px-3 py-2">
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <span className="font-medium text-content">{member.displayName}</span>
        <span className="text-content-muted">{member.email}</span>

        {/*
          Built-in roles and the company's own (ADR-0013); a refusal is said
          under the picker, in words.
        */}
        <MemberRolePicker
          member={member}
          roles={roleOptions(viewer.role, member.role)}
          disabled={act.isPending || roleLocked}
          disabledHint={
            member.storeReviewer === true
              ? t('workspace.members.storeReviewerHint')
              : t('workspace.members.hrOwnerOnly')
          }
          onChanged={onDone}
        />

        {member.storeReviewer === true ? (
          <span
            className="rounded-full bg-surface-muted px-2 py-0.5 text-xs text-content-muted"
            title={t('workspace.members.storeReviewerHint')}
          >
            {t('workspace.members.storeReviewer')}
          </span>
        ) : null}

        <span className="text-xs text-content-muted">
          {t(`workspace.members.status.${member.status}`)}
        </span>

        {mayToggleAi ? (
          <label className="flex items-center gap-1.5 text-xs text-content">
            <input
              type="checkbox"
              checked={member.aiEnabled}
              disabled={act.isPending}
              aria-label={t('workspace.members.ai.toggle', { name: member.displayName })}
              onChange={(event) => act.mutate({ kind: 'ai', enabled: event.target.checked })}
            />
            {t('workspace.members.ai.label')}
          </label>
        ) : (
          <span className="text-xs text-content-muted">
            {member.aiEnabled ? t('workspace.members.ai.on') : t('workspace.members.ai.off')}
          </span>
        )}

        {member.grants.length === 0 ? null : (
          <span className="flex flex-wrap items-center gap-1 text-xs text-content-muted">
            <span>{t('workspace.members.grants')}</span>
            {member.grants.map((grant) => (
              <span
                key={grant}
                className="rounded-full border border-accent px-2 py-0.5 font-medium text-content"
              >
                {t(`workspace.grant.${grant}`)}
              </span>
            ))}
          </span>
        )}

        <div className="ms-auto flex gap-2">
          {member.status === 'suspended' ? (
            <Button
              variant="secondary"
              busy={act.isPending}
              onClick={() => act.mutate({ kind: 'status', status: 'active' })}
            >
              {t('workspace.members.reactivate')}
            </Button>
          ) : (
            <Button
              variant="secondary"
              busy={act.isPending}
              onClick={() => {
                if (confirm(t('workspace.members.suspendConfirm', { name: member.displayName }))) {
                  act.mutate({ kind: 'status', status: 'suspended' });
                }
              }}
            >
              {t('workspace.members.suspend')}
            </Button>
          )}
          <Button
            variant="danger"
            busy={act.isPending}
            onClick={() => {
              if (confirm(t('workspace.members.removeConfirm', { name: member.displayName }))) {
                act.mutate({ kind: 'remove' });
              }
            }}
          >
            {t('workspace.members.remove')}
          </Button>
        </div>
      </div>
      {grants.length === 0 ? null : (
        <div className="flex flex-wrap gap-2">
          {grants.map((grant) => {
            const name = t(`workspace.grant.${grant}`);
            if (member.grants.includes(grant)) {
              return (
                <Button
                  key={grant}
                  variant="ghost"
                  busy={act.isPending}
                  onClick={() => act.mutate({ kind: 'grant', grant, give: false })}
                >
                  {t('workspace.members.grantRemove', { grant: name })}
                </Button>
              );
            }
            return mayGiveGrant(member, grant) ? (
              <Button
                key={grant}
                variant="ghost"
                busy={act.isPending}
                onClick={() => act.mutate({ kind: 'grant', grant, give: true })}
              >
                {t('workspace.members.grantGive', { grant: name })}
              </Button>
            ) : null;
          })}
        </div>
      )}
      {error === null ? null : (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
    </li>
  );
}

interface Allowance {
  remainingPercent: number | null;
  resetsAt: string | null;
  exhausted: boolean;
}

interface ShareRow {
  userId: string;
  displayName: string;
  aiEnabled: boolean;
  sharePercent: number | null;
  version: number | null;
  allowance: Allowance;
}

/**
 * How the company's assistant allowance is divided (ADR-0002 D6).
 *
 * Shares are reserved slices that add up to 100% or less, so the section
 * leads with what is assigned and what is not: the number somebody needs
 * before giving a new person a share. A person needs both their switch above
 * and a share here; the line saying so is the one place that rule is said.
 */
function AssistantShares() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const shares = useQuery({
    queryKey: ['ai', 'shares'],
    queryFn: async () => {
      const { data } = await session().client.GET('/v1/ai/shares');
      return data;
    },
  });

  if (shares.isPending) {
    return <LoadingState />;
  }
  if (shares.isError || shares.data === undefined) {
    return (
      <ErrorState
        requestId={shares.error instanceof ApiRequestError ? shares.error.requestId : undefined}
        onRetry={() => void shares.refetch()}
      />
    );
  }

  const { company, items } = shares.data;
  const assigned = Math.min(100, Math.max(0, company.assignedPercent));
  const percent = (value: number) => formatPercent(value / 100, { locale });

  return (
    <section className="flex flex-col gap-3" aria-labelledby="ai-shares-title">
      <h2 id="ai-shares-title" className="text-base font-semibold text-content">
        {t('workspace.members.ai.shares.title')}
      </h2>
      <p className="text-sm text-content-muted">{t('workspace.members.ai.shares.rule')}</p>
      {company.answerSource === 'library' ? (
        // Answers from the help guide need no share (ADR-0002 D10): say so,
        // rather than let an owner hand out percentages that decide nothing.
        <p className="rounded-md bg-surface-muted px-3 py-2 text-sm text-content">
          {t('workspace.members.ai.shares.libraryNote')}
        </p>
      ) : null}
      <dl className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
        <div className="flex gap-1.5">
          <dt className="text-content-muted">{t('workspace.members.ai.shares.companyLeft')}</dt>
          <dd className="font-medium text-content">
            {company.allowance.remainingPercent === null
              ? t('workspace.members.ai.shares.unlimited')
              : percent(company.allowance.remainingPercent)}
          </dd>
        </div>
        <div className="flex gap-1.5">
          <dt className="text-content-muted">{t('workspace.members.ai.shares.division')}</dt>
          <dd className="font-medium text-content">
            {t('workspace.members.ai.shares.assigned', {
              assigned: percent(assigned),
              unassigned: percent(100 - assigned),
            })}
          </dd>
        </div>
      </dl>
      <ul className="flex flex-col gap-2">
        {items.map((row) => (
          // Keyed by version, so a saved share starts a fresh input from what was stored.
          <ShareRowItem key={`${row.userId}:${String(row.version ?? 0)}`} row={row} />
        ))}
      </ul>
    </section>
  );
}

function ShareRowItem({ row }: { row: ShareRow }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const queries = useQueryClient();
  const [value, setValue] = useState(row.sharePercent === null ? '' : String(row.sharePercent));
  const parsed = parseSharePercent(value);
  const unchanged = parsed === row.sharePercent;

  const save = useMutation({
    mutationFn: async (sharePercent: number | null) => {
      await session().client.PUT('/v1/ai/shares/{userId}', {
        params: { path: { userId: row.userId } },
        body: { sharePercent, expectedVersion: row.version },
      });
    },
    onSuccess: () => {
      void queries.invalidateQueries({ queryKey: ['ai', 'shares'] });
      // The viewer's own menu and meter follow their share.
      void queries.invalidateQueries({ queryKey: ['ai', 'capabilities'] });
    },
  });

  const unassigned = save.isError ? unassignedFromRefusal(save.error) : null;
  const problem =
    parsed === 'invalid'
      ? t('workspace.members.ai.shares.invalid')
      : save.isError
        ? [
            messageForError(save.error, t),
            unassigned === null
              ? null
              : t('workspace.members.ai.shares.unassignedNow', {
                  percent: formatPercent(unassigned / 100, { locale }),
                }),
          ]
            .filter((part): part is string => part !== null)
            .join(' ')
        : undefined;

  const left =
    row.sharePercent === null
      ? t('workspace.members.ai.shares.none')
      : row.allowance.remainingPercent === null
        ? t('workspace.members.ai.shares.memberUnlimited')
        : row.allowance.exhausted
          ? t('workspace.members.ai.shares.memberUsedUp')
          : t('workspace.members.ai.shares.memberLeft', {
              percent: formatPercent(row.allowance.remainingPercent / 100, { locale }),
            });

  return (
    <li className="flex flex-col gap-1 rounded-md border border-border-subtle bg-surface px-3 py-2">
      <form
        noValidate
        className="flex flex-wrap items-end gap-3 text-sm"
        onSubmit={(event) => {
          event.preventDefault();
          if (parsed !== 'invalid' && !unchanged) {
            save.mutate(parsed);
          }
        }}
      >
        <div className="flex min-w-48 flex-1 flex-col gap-0.5">
          <span className="font-medium text-content">{row.displayName}</span>
          <span
            className={
              row.allowance.exhausted ? 'text-xs text-danger' : 'text-xs text-content-muted'
            }
          >
            {left}
            {row.aiEnabled ? '' : ` · ${t('workspace.members.ai.off')}`}
          </span>
        </div>
        <div className="w-36">
          <Field
            label={t('workspace.members.ai.shares.input', { name: row.displayName })}
            hint={t('workspace.members.ai.shares.inputHint')}
            type="number"
            inputMode="numeric"
            min={1}
            max={100}
            step={1}
            value={value}
            disabled={save.isPending}
            onChange={(event) => {
              setValue(event.target.value);
              save.reset();
            }}
            {...(problem === undefined ? {} : { error: problem })}
          />
        </div>
        <Button
          type="submit"
          variant="secondary"
          busy={save.isPending}
          disabled={parsed === 'invalid' || unchanged}
        >
          {t('workspace.members.ai.shares.save')}
        </Button>
      </form>
    </li>
  );
}

function InvitationRow({
  invitation,
  onDone,
}: {
  invitation: Invitation;
  onDone: (message: string) => void;
}) {
  const { t } = useTranslation();

  const resend = useMutation({
    mutationFn: async () => {
      await session().client.POST('/v1/members/invitations/{invitationId}/resend', {
        params: { path: { invitationId: invitation.id } },
      });
    },
    onSuccess: () => onDone(t('workspace.members.resent')),
  });

  const withdraw = useMutation({
    mutationFn: async () => {
      await session().client.DELETE('/v1/members/invitations/{invitationId}', {
        params: { path: { invitationId: invitation.id } },
      });
    },
    onSuccess: () => onDone(''),
  });

  return (
    <li className="flex flex-wrap items-center gap-3 rounded-md border border-border-subtle bg-surface px-3 py-2 text-sm">
      <span className="text-content">{invitation.email}</span>
      <span className="text-content-muted">{t(`workspace.role.${invitation.role}`)}</span>
      {invitation.emailed === false ? (
        <span className="text-warning">{t('workspace.members.invitedNoEmail')}</span>
      ) : null}
      <div className="ms-auto flex gap-2">
        <Button variant="secondary" busy={resend.isPending} onClick={() => resend.mutate()}>
          {t('workspace.members.resend')}
        </Button>
        <Button variant="ghost" busy={withdraw.isPending} onClick={() => withdraw.mutate()}>
          {t('workspace.members.withdraw')}
        </Button>
      </div>
    </li>
  );
}
