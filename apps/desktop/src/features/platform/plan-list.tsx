import { useTranslation } from '@integr8/i18n';
import { useQuery } from '@tanstack/react-query';
import { useId } from 'react';
import { planName } from '~/lib/plans';
import { platformClient } from '~/features/platform/session';

/**
 * Every plan, as staff made them (0026): the one list the Plans page, the
 * company page and onboarding read, so a plan added on one shows on the others.
 */

export const plansQueryKey = ['platform', 'plans'] as const;

export function usePlanList() {
  return useQuery({
    queryKey: plansQueryKey,
    queryFn: async () => {
      const { data } = await platformClient().GET('/v1/platform/plans');
      return data?.items ?? [];
    },
  });
}

/** A plan key → its name in the reader's language, from the list when it has loaded. */
export function usePlanNameOf(): (plan: string) => string {
  const { t, i18n } = useTranslation();
  const plans = usePlanList();
  return (plan) =>
    planName(t, plan, plans.data?.find((item) => item.plan === plan)?.name, i18n.language);
}

/** Chooses a company's plan from every plan there is. */
export function PlanSelect({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (plan: string) => void;
}) {
  const id = useId();
  const plans = usePlanList();
  const nameOf = usePlanNameOf();
  const keys = (plans.data ?? []).map((plan) => plan.plan);
  // The plan already chosen stays choosable while the list loads, or fails.
  const options = keys.includes(value) ? keys : [value, ...keys];
  return (
    <div className="flex flex-col gap-1 text-sm">
      <label htmlFor={id} className="font-medium text-content">
        {label}
      </label>
      <select
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="rounded-md border border-border-subtle bg-surface px-3 py-2 text-content"
      >
        {options.map((plan) => (
          <option key={plan} value={plan}>
            {nameOf(plan)}
          </option>
        ))}
      </select>
    </div>
  );
}
