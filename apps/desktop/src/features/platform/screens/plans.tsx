import { ApiRequestError } from '@integr8/api-client';
import { aiLevelAtLeast } from '@integr8/core';
import {
  formatCurrency,
  formatList,
  formatNumber,
  formatPercent,
  type TFunction,
  useTranslation,
} from '@integr8/i18n';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import {
  AiPolicyEditor,
  AiPolicySummary,
  draftFromPolicy,
  draftIsValid,
  levelLabel,
  policyFromDraft,
  type AiPolicyDraft,
  type AiPolicyFields,
} from '~/features/platform/components/ai-policy-editor';
import { Badge, Panel } from '~/features/platform/components/platform-bits';
import { Button, ErrorState, Field, LoadingState } from '~/components/ui';
import { messageForError } from '~/lib/errors';
import { formatBytes } from '~/lib/platform-format';
import { planName, type PlanName } from '~/lib/plans';
import { plansQueryKey, usePlanList, usePlanNameOf } from '~/features/platform/plan-list';
import { platformClient } from '~/features/platform/session';

/**
 * Every plan: what it allows and costs, and what it allows of the assistant
 * (P16, P17; staff-made plans 0026).
 *
 * Editable here rather than in a deploy, because a limit that needs an engineer
 * to change it is a limit somebody works around by not setting one. Changing a
 * number takes effect for every company on that plan within the minute the
 * API's cache allows. Staff add plans and rename them; a plan is deleted only
 * while no company has ever been on it, so history never names a plan that is
 * gone.
 */
export function PlansRoute() {
  const { t } = useTranslation();
  const [adding, setAdding] = useState(false);

  const plans = usePlanList();

  // What each plan allows of the assistant (ADR-0001 D1): its own request,
  // because it is its own table and its own version number.
  const aiPlans = useQuery({
    queryKey: ['platform', 'ai', 'plans'],
    queryFn: async () => {
      const { data } = await platformClient().GET('/v1/platform/ai/plans');
      return data;
    },
  });

  if (plans.isPending || aiPlans.isPending) {
    return <LoadingState />;
  }

  if (plans.isError) {
    return (
      <ErrorState
        requestId={plans.error instanceof ApiRequestError ? plans.error.requestId : undefined}
        onRetry={() => void plans.refetch()}
      />
    );
  }

  if (aiPlans.isError || aiPlans.data === undefined) {
    return (
      <ErrorState
        requestId={aiPlans.error instanceof ApiRequestError ? aiPlans.error.requestId : undefined}
        onRetry={() => void aiPlans.refetch()}
      />
    );
  }

  const ai = aiPlans.data;

  return (
    <main className="flex flex-col gap-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h1 className="text-2xl font-semibold text-content">{t('platform.plans.title')}</h1>
          <p className="text-sm text-content-muted">{t('platform.plans.subtitle')}</p>
        </div>
        {adding ? null : <Button onClick={() => setAdding(true)}>{t('platform.plans.add')}</Button>}
      </header>

      {adding ? <NewPlanPanel onDone={() => setAdding(false)} /> : null}

      <div
        className={`flex flex-col gap-1 rounded-md px-3 py-2 text-sm ${
          ai.globalEnabled ? 'bg-surface-muted text-content' : 'bg-warning-subtle text-warning'
        }`}
      >
        <p>{ai.globalEnabled ? t('platform.ai.globalOn') : t('platform.ai.globalOff')}</p>
        <p>{t('platform.ai.maxLevelServed', { level: levelLabel(t, ai.maxLevelServed) })}</p>
      </div>

      <ProviderPanel />

      {plans.data.map((plan) => {
        const aiPolicy = ai.items.find((item) => item.plan === plan.plan);
        return (
          <div key={plan.plan} className="flex flex-col gap-3">
            <PlanRow plan={plan} />
            {aiPolicy === undefined ? null : (
              <AiPlanRow
                key={`${aiPolicy.plan}:${String(aiPolicy.version)}`}
                policy={aiPolicy}
                maxLevelServed={ai.maxLevelServed}
              />
            )}
          </div>
        );
      })}
    </main>
  );
}

interface Allowance {
  plan: string;
  name: PlanName;
  builtIn: boolean;
  firstUsedAt: string | null;
  companies: number;
  deletable: boolean;
  storageBytes: number | null;
  retentionDays: number | null;
  overage: 'block' | 'allow';
  warnAtPercent: number;
  /** What the plan allows and costs (P17). */
  seats: number | null;
  submissionsPerMonth: number | null;
  priceCents: number | null;
  currency: string | null;
  /** Percent on top of Cloudflare's cost in storage statements (P48). */
  storageMarginPct: number;
}

/** What the form sends, for adding a plan and for changing one. */
interface PlanBody {
  name: { en: string; ar: string | null };
  storageBytes: number | null;
  retentionDays: number | null;
  overage: 'block' | 'allow';
  warnAtPercent: number;
  seats: number | null;
  submissionsPerMonth: number | null;
  priceCents: number | null;
  currency: string | null;
  storageMarginPct: number;
}

const NEW_PLAN: Omit<Allowance, 'plan' | 'builtIn' | 'firstUsedAt' | 'companies' | 'deletable'> = {
  name: { en: '', ar: null },
  storageBytes: null,
  retentionDays: null,
  overage: 'block',
  warnAtPercent: 80,
  seats: null,
  submissionsPerMonth: null,
  priceCents: null,
  currency: null,
  storageMarginPct: 0,
};

function NewPlanPanel({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation();
  const queries = useQueryClient();
  const create = useMutation({
    mutationFn: async (body: PlanBody) => {
      await platformClient().POST('/v1/platform/plans', { body });
    },
    onSuccess: () => {
      onDone();
      void queries.invalidateQueries({ queryKey: plansQueryKey });
      void queries.invalidateQueries({ queryKey: ['platform', 'ai', 'plans'] });
    },
  });
  return (
    <Panel title={t('platform.plans.addTitle')}>
      <PlanForm
        initial={NEW_PLAN}
        submitLabel={t('platform.plans.create')}
        busy={create.isPending}
        error={create.isError ? messageForError(create.error, t) : undefined}
        onSubmit={(body) => create.mutate(body)}
        onCancel={onDone}
      />
    </Panel>
  );
}

function PlanRow({ plan }: { plan: Allowance }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const queries = useQueryClient();
  const [editing, setEditing] = useState(false);
  const title = planName(t, plan.plan, plan.name, locale);

  const save = useMutation({
    mutationFn: async (body: PlanBody) => {
      await platformClient().PATCH('/v1/platform/plans/{plan}', {
        params: { path: { plan: plan.plan } },
        body,
      });
    },
    onSuccess: () => {
      setEditing(false);
      void queries.invalidateQueries({ queryKey: plansQueryKey });
    },
  });

  const remove = useMutation({
    mutationFn: async () => {
      await platformClient().DELETE('/v1/platform/plans/{plan}', {
        params: { path: { plan: plan.plan } },
      });
    },
    onSuccess: () => {
      void queries.invalidateQueries({ queryKey: plansQueryKey });
      void queries.invalidateQueries({ queryKey: ['platform', 'ai', 'plans'] });
    },
  });

  if (editing) {
    return (
      <Panel title={title}>
        <PlanForm
          initial={plan}
          submitLabel={t('platform.plans.save')}
          busy={save.isPending}
          error={save.isError ? messageForError(save.error, t) : undefined}
          onSubmit={(body) => save.mutate(body)}
          onCancel={() => setEditing(false)}
        />
      </Panel>
    );
  }

  return (
    <Panel
      title={title}
      actions={
        <div className="flex gap-2">
          <Button variant="secondary" onClick={() => setEditing(true)}>
            {t('platform.plans.edit')}
          </Button>
          {plan.deletable ? (
            <Button
              variant="ghost"
              busy={remove.isPending}
              onClick={() => {
                if (window.confirm(t('platform.plans.deleteConfirm', { name: title }))) {
                  remove.mutate();
                }
              }}
            >
              {t('platform.plans.delete')}
            </Button>
          ) : null}
        </div>
      }
    >
      <div className="mb-3 flex flex-wrap items-center gap-2 text-sm text-content-muted">
        <span className="font-mono text-xs" title={t('platform.plans.keyHint')}>
          {t('platform.plans.key')}: {plan.plan}
        </span>
        {plan.builtIn ? <Badge tone="muted">{t('platform.plans.builtIn')}</Badge> : null}
        <span>{t('platform.plans.companies', { count: plan.companies })}</span>
      </div>
      {plan.deletable ? null : (
        <p className="mb-3 text-sm text-content-muted">
          {plan.builtIn ? t('platform.plans.builtInNote') : t('platform.plans.usedNote')}
        </p>
      )}
      {remove.isError ? (
        <p role="alert" className="mb-3 text-sm text-danger">
          {messageForError(remove.error, t)}
        </p>
      ) : null}
      <dl className="grid grid-cols-2 gap-4 text-sm sm:grid-cols-4">
        <Fact
          label={t('platform.plans.storage')}
          value={
            plan.storageBytes === null
              ? t('platform.plans.uncapped')
              : formatBytes(plan.storageBytes)
          }
        />
        <Fact
          label={t('platform.plans.retention')}
          value={
            plan.retentionDays === null
              ? t('platform.plans.retentionForever')
              : t('platform.plans.retentionDays', { count: plan.retentionDays })
          }
        />
        <div className="flex flex-col gap-0.5">
          <dt className="text-content-muted">{t('platform.plans.overage')}</dt>
          <dd>
            <Badge tone={plan.overage === 'block' ? 'warning' : 'muted'}>
              {plan.overage === 'block'
                ? t('platform.plans.overageBlock')
                : t('platform.plans.overageAllow')}
            </Badge>
          </dd>
        </div>
        <Fact
          label={t('platform.plans.warnAt')}
          value={formatPercent(plan.warnAtPercent / 100, { locale })}
        />
        <Fact
          label={t('platform.plans.seats')}
          value={plan.seats === null ? t('platform.plans.uncapped') : String(plan.seats)}
        />
        <Fact
          label={t('platform.plans.submissions')}
          value={
            plan.submissionsPerMonth === null
              ? t('platform.plans.uncapped')
              : String(plan.submissionsPerMonth)
          }
        />
        <Fact
          label={t('platform.plans.price')}
          value={
            plan.priceCents === null
              ? t('platform.plans.unpriced')
              : plan.currency === null
                ? String(plan.priceCents / 100)
                : formatCurrency(plan.priceCents / 100, plan.currency, { locale })
          }
        />
        <Fact
          label={t('platform.plans.storageMargin')}
          value={formatPercent(plan.storageMarginPct / 100, { locale })}
        />
      </dl>
    </Panel>
  );
}

/** The name, limits and price of a plan, for adding one and for changing one. */
function PlanForm({
  initial,
  submitLabel,
  busy,
  error,
  onSubmit,
  onCancel,
}: {
  initial: Omit<Allowance, 'plan' | 'builtIn' | 'firstUsedAt' | 'companies' | 'deletable'>;
  submitLabel: string;
  busy: boolean;
  error: string | undefined;
  onSubmit: (body: PlanBody) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [nameEn, setNameEn] = useState(initial.name.en);
  const [nameAr, setNameAr] = useState(initial.name.ar ?? '');
  // Gigabytes in the form, bytes on the wire: nobody types 107374182400.
  const [gigabytes, setGigabytes] = useState(
    initial.storageBytes === null ? '' : String(initial.storageBytes / 1_000_000_000),
  );
  const [retentionDays, setRetentionDays] = useState(
    initial.retentionDays === null ? '' : String(initial.retentionDays),
  );
  const [overage, setOverage] = useState<'block' | 'allow'>(initial.overage);
  const [warnAtPercent, setWarnAtPercent] = useState(String(initial.warnAtPercent));
  const [seats, setSeats] = useState(initial.seats === null ? '' : String(initial.seats));
  const [submissions, setSubmissions] = useState(
    initial.submissionsPerMonth === null ? '' : String(initial.submissionsPerMonth),
  );
  // Whole units in the form, minor units on the wire: nobody types 4900.
  const [price, setPrice] = useState(
    initial.priceCents === null ? '' : String(initial.priceCents / 100),
  );
  const [currency, setCurrency] = useState(initial.currency ?? '');
  const [margin, setMargin] = useState(String(initial.storageMarginPct));

  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSubmit({
      name: { en: nameEn.trim(), ar: nameAr.trim() === '' ? null : nameAr.trim() },
      storageBytes: gigabytes.trim() === '' ? null : Math.round(Number(gigabytes) * 1_000_000_000),
      retentionDays: retentionDays.trim() === '' ? null : Number(retentionDays),
      overage,
      warnAtPercent: Number(warnAtPercent),
      seats: seats.trim() === '' ? null : Number(seats),
      submissionsPerMonth: submissions.trim() === '' ? null : Number(submissions),
      // The two travel together — the database refuses one without the
      // other, because a price with no currency is a number nobody can
      // render.
      priceCents: price.trim() === '' ? null : Math.round(Number(price) * 100),
      currency: price.trim() === '' ? null : currency.trim().toUpperCase(),
      storageMarginPct: margin.trim() === '' ? 0 : Number(margin),
    });
  };

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label={t('platform.plans.nameEn')}
          required
          maxLength={60}
          value={nameEn}
          onChange={(event) => setNameEn(event.target.value)}
        />
        <Field
          label={t('platform.plans.nameAr')}
          hint={t('platform.plans.nameArHint')}
          dir="rtl"
          maxLength={60}
          value={nameAr}
          onChange={(event) => setNameAr(event.target.value)}
        />
        <Field
          label={t('platform.plans.storageGb')}
          hint={t('platform.plans.uncappedHint')}
          type="number"
          min={1}
          value={gigabytes}
          onChange={(event) => setGigabytes(event.target.value)}
        />
        <Field
          label={t('platform.plans.retention')}
          hint={t('platform.plans.retentionForever')}
          type="number"
          min={1}
          value={retentionDays}
          onChange={(event) => setRetentionDays(event.target.value)}
        />
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium text-content">{t('platform.plans.overage')}</span>
          <select
            value={overage}
            onChange={(event) => setOverage(event.target.value as 'block' | 'allow')}
            className="rounded-md border border-border-subtle bg-surface px-3 py-2 text-content"
          >
            <option value="block">{t('platform.plans.overageBlock')}</option>
            <option value="allow">{t('platform.plans.overageAllow')}</option>
          </select>
        </label>
        <Field
          label={t('platform.plans.warnAtPercent')}
          type="number"
          min={1}
          max={100}
          value={warnAtPercent}
          onChange={(event) => setWarnAtPercent(event.target.value)}
        />
        <Field
          label={t('platform.plans.seats')}
          hint={t('platform.plans.uncappedHint')}
          type="number"
          min={1}
          value={seats}
          onChange={(event) => setSeats(event.target.value)}
        />
        <Field
          label={t('platform.plans.submissions')}
          hint={t('platform.plans.uncappedHint')}
          type="number"
          min={1}
          value={submissions}
          onChange={(event) => setSubmissions(event.target.value)}
        />
        <Field
          label={t('platform.plans.price')}
          hint={t('platform.plans.priceHint')}
          type="number"
          min={0}
          step="0.01"
          value={price}
          onChange={(event) => setPrice(event.target.value)}
        />
        <Field
          label={t('platform.plans.currency')}
          maxLength={3}
          value={currency}
          onChange={(event) => setCurrency(event.target.value)}
        />
        <Field
          label={t('platform.plans.storageMarginPct')}
          hint={t('platform.plans.storageMarginHint')}
          type="number"
          min={0}
          max={1000}
          step="0.01"
          value={margin}
          onChange={(event) => setMargin(event.target.value)}
          {...(error === undefined ? {} : { error })}
        />
      </div>

      <div className="flex gap-2">
        <Button type="submit" busy={busy} disabled={nameEn.trim() === ''}>
          {submitLabel}
        </Button>
        <Button type="button" variant="secondary" onClick={onCancel}>
          {t('common.cancel')}
        </Button>
      </div>
    </form>
  );
}

interface AiPlanPolicy extends AiPolicyFields {
  plan: string;
  version: number;
  updatedAt: string;
}

/**
 * What a plan allows of the assistant (ADR-0001 D1).
 *
 * Saved whole with the version that was read: two people editing the same
 * plan get a 409 for the second, not a silent merge of half of each. The row
 * is keyed by version above, so a save that succeeds re-reads into a fresh
 * form rather than keeping stale state.
 */
function AiPlanRow({
  policy,
  maxLevelServed,
}: {
  policy: AiPlanPolicy;
  maxLevelServed: AiPolicyFields['level'];
}) {
  const { t } = useTranslation();
  const nameOf = usePlanNameOf();
  const queries = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<AiPolicyDraft>(() => draftFromPolicy(policy));
  const [reason, setReason] = useState('');

  const save = useMutation({
    mutationFn: async () => {
      await platformClient().PUT('/v1/platform/ai/plans/{plan}', {
        params: { path: { plan: policy.plan } },
        body: {
          policy: policyFromDraft(draft),
          expectedVersion: policy.version,
          reason: reason.trim() === '' ? null : reason.trim(),
        },
      });
    },
    onSuccess: () => {
      setEditing(false);
      setReason('');
      void queries.invalidateQueries({ queryKey: ['platform', 'ai', 'plans'] });
    },
  });

  const title = t('platform.ai.planTitle', { plan: nameOf(policy.plan) });
  const aboveServed =
    !aiLevelAtLeast(maxLevelServed, policy.level) && policy.level !== 'off' ? (
      <p className="rounded-md bg-warning-subtle px-3 py-2 text-sm text-warning">
        {t('platform.ai.levelAboveServed', {
          configured: levelLabel(t, policy.level),
          served: levelLabel(t, maxLevelServed),
        })}
      </p>
    ) : null;

  if (!editing) {
    return (
      <Panel
        title={title}
        description={t('platform.ai.planDescription')}
        actions={
          <Button
            variant="secondary"
            onClick={() => {
              setDraft(draftFromPolicy(policy));
              setEditing(true);
            }}
          >
            {t('platform.ai.change')}
          </Button>
        }
      >
        {aboveServed}
        <AiPolicySummary policy={policy} />
      </Panel>
    );
  }

  return (
    <Panel title={title} description={t('platform.ai.planDescription')}>
      <form
        noValidate
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate();
        }}
      >
        {aboveServed}
        <AiPolicyEditor draft={draft} onChange={setDraft} disabled={save.isPending} />
        <Field
          label={t('platform.ai.reason')}
          hint={t('platform.ai.reasonHint')}
          maxLength={500}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          {...(save.isError ? { error: messageForError(save.error, t) } : {})}
        />
        <div className="flex gap-2">
          <Button type="submit" busy={save.isPending} disabled={!draftIsValid(draft, t)}>
            {t('platform.ai.save')}
          </Button>
          <Button type="button" variant="secondary" onClick={() => setEditing(false)}>
            {t('common.cancel')}
          </Button>
        </div>
      </form>
    </Panel>
  );
}

type ModelLevel = 'help' | 'insights' | 'agent';

const MODEL_LEVELS: readonly ModelLevel[] = ['agent', 'insights', 'help'];

/**
 * Which AI provider answers, and whether it can (ADR-0002 D2, D3, D8).
 *
 * Here, beside the plans, because a plan that allows the assistant is worth
 * nothing while the provider is not ready, and this is where somebody looks
 * first when a company says it has gone. The problems are the server's own
 * sentences, written for whoever holds the deployment's settings, so they are
 * shown as they come. Provider and model names are for Integr8's eyes only;
 * no company screen ever shows them. `AI_PROVIDER=none` is no provider by
 * choice: every company is answered from the help library (ADR-0002 D12), so
 * the panel says so instead of listing models.
 */
function ProviderPanel() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const providers = useQuery({
    queryKey: ['platform', 'ai', 'providers'],
    queryFn: async () => {
      const { data } = await platformClient().GET('/v1/platform/ai/providers');
      return data;
    },
  });

  if (providers.isPending) {
    return (
      <Panel title={t('platform.ai.provider.title')}>
        <LoadingState />
      </Panel>
    );
  }
  if (providers.isError || providers.data === undefined) {
    return (
      <Panel title={t('platform.ai.provider.title')}>
        <ErrorState
          requestId={
            providers.error instanceof ApiRequestError ? providers.error.requestId : undefined
          }
          onRetry={() => void providers.refetch()}
        />
      </Panel>
    );
  }

  const data = providers.data;
  const yes = t('platform.ai.provider.yes');
  const no = t('platform.ai.provider.no');

  return (
    <Panel
      title={t('platform.ai.provider.title')}
      description={t('platform.ai.provider.description')}
    >
      {data.creditPauseSeconds === null ? null : (
        <p role="alert" className="rounded-md bg-danger-subtle px-3 py-2 text-sm text-danger">
          {t('platform.ai.provider.creditPaused', {
            seconds: formatNumber(data.creditPauseSeconds, { locale }),
          })}
        </p>
      )}
      {data.libraryOnly ? (
        <p className="text-sm text-content">{t('platform.ai.provider.libraryOnly')}</p>
      ) : null}
      <dl className="grid grid-cols-2 gap-4 text-sm sm:grid-cols-4">
        <Fact label={t('platform.ai.provider.active')} value={providerLabel(t, data.active)} />
        {data.libraryOnly ? null : (
          <div className="flex flex-col gap-0.5">
            <dt className="text-content-muted">{t('platform.ai.provider.state')}</dt>
            <dd>
              <Badge tone={data.ready ? 'ok' : 'danger'}>
                {data.ready ? t('platform.ai.provider.ready') : t('platform.ai.provider.notReady')}
              </Badge>
            </dd>
          </div>
        )}
        <Fact
          label={t('platform.ai.provider.served')}
          value={
            data.servedLevels.length === 0
              ? t('platform.ai.provider.servedNone')
              : formatList(
                  data.servedLevels.map((level) => levelLabel(t, level)),
                  { locale },
                )
          }
        />
      </dl>

      {data.problems.length === 0 ? null : (
        <div className="flex flex-col gap-1 text-sm">
          <h3 className="font-semibold text-content">{t('platform.ai.provider.problems')}</h3>
          <ul className="flex list-disc flex-col gap-0.5 ps-5 text-content">
            {data.problems.map((problem) => (
              // The server's own words, in English: marked so a reader set to Arabic hears them right.
              <li key={problem} lang="en" dir="ltr" className="text-start">
                {problem}
              </li>
            ))}
          </ul>
        </div>
      )}

      {data.libraryOnly ? null : (
        <>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="border-b border-border-subtle text-content-muted">
                  <th scope="col" className="py-1 text-start">
                    {t('platform.ai.level')}
                  </th>
                  <th scope="col" className="py-1 text-start">
                    {t('platform.ai.provider.model')}
                  </th>
                  <th scope="col" className="py-1 text-start">
                    {t('platform.ai.provider.priceListed')}
                  </th>
                  <th scope="col" className="py-1 text-start">
                    {t('platform.ai.provider.cachedPriced')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {MODEL_LEVELS.map((level) => {
                  const price = data.prices[level];
                  const model = data.models[level];
                  return (
                    <tr key={level} className="border-b border-border-subtle">
                      <td className="py-1">{levelLabel(t, level)}</td>
                      <td className="py-1" dir="ltr">
                        {model ?? t('platform.ai.provider.noModel')}
                      </td>
                      <td className="py-1">
                        <Badge tone={price.listed ? 'ok' : model === null ? 'muted' : 'warning'}>
                          {price.listed ? yes : no}
                        </Badge>
                      </td>
                      <td className="py-1">
                        <Badge tone={price.cachedInputPriced ? 'ok' : 'muted'}>
                          {price.cachedInputPriced ? yes : no}
                        </Badge>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-content-muted">{t('platform.ai.provider.pricesNote')}</p>
        </>
      )}
    </Panel>
  );
}

function providerLabel(
  t: TFunction,
  provider: 'none' | 'recording' | 'groq' | 'gemini' | 'anthropic' | 'openai',
): string {
  switch (provider) {
    case 'none':
      return t('platform.ai.provider.none');
    case 'recording':
      return t('platform.ai.provider.recording');
    case 'groq':
      return 'Groq';
    case 'gemini':
      return 'Gemini';
    case 'anthropic':
      return 'Anthropic';
    case 'openai':
      return 'OpenAI';
  }
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-content-muted">{label}</dt>
      <dd className="font-medium text-content">{value}</dd>
    </div>
  );
}
