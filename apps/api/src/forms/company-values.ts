import type { CompanyValueName } from '@integr8/form-engine';

/**
 * The company's values a form's calculation may read (`company_value`), from
 * its settings. A value the company has not set is left out, so a calculation
 * reading it has no value rather than a made-up one.
 */
export function companyValuesOf(settings: {
  kmRate: string | null;
}): Partial<Record<CompanyValueName, string>> {
  return settings.kmRate === null ? {} : { km_rate: settings.kmRate };
}
