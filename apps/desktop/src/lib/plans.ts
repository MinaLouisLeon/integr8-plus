/**
 * A plan's name, in the reader's language.
 *
 * Plans are rows staff make and name (0026), so the name comes with the plan
 * where the API sends one. Without it — an older API, or a list not loaded yet —
 * the four built-in plans have their own words here, and any other key is
 * shown as sent, which is wrong in a way somebody will notice and fix, rather
 * than hidden.
 */
type Translate = (
  key:
    'common.plan.trial' | 'common.plan.starter' | 'common.plan.standard' | 'common.plan.enterprise',
) => string;

export interface PlanName {
  en: string;
  ar: string | null;
}

export function planLabel(t: Translate, plan: string): string {
  switch (plan) {
    case 'trial':
      return t('common.plan.trial');
    case 'starter':
      return t('common.plan.starter');
    case 'standard':
      return t('common.plan.standard');
    case 'enterprise':
      return t('common.plan.enterprise');
    default:
      return plan;
  }
}

/** The plan's own name when there is one; Arabic falls back to English. */
export function planName(
  t: Translate,
  plan: string,
  name: PlanName | null | undefined,
  locale: string,
): string {
  if (name === null || name === undefined) {
    return planLabel(t, plan);
  }
  return locale.startsWith('ar') ? (name.ar ?? name.en) : name.en;
}
