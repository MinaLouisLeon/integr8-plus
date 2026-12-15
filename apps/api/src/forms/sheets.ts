import { monthlySheetId, periodStartOf, type UserId } from '@integr8/core';
import {
  type Form,
  type FormVersion,
  SheetIdTakenError,
  type Submission,
  type TenantTransaction,
} from '@integr8/db';
import { internal } from '../http/errors.js';

/** A person's sheet of a monthly form (P49): see `monthly.ts`. */

/** The month a sheet started now is for, in the company's time zone. */
export async function currentPeriod(tx: TenantTransaction, now: Date = new Date()) {
  const settings = await tx.settings.get();
  return periodStartOf(now, settings.timezone);
}

/** The id a person's sheet of this form has for that month, the same on every device. */
export function sheetIdOf(
  tenantId: string,
  formId: string,
  userId: string,
  periodStart: string,
): string {
  return monthlySheetId({ tenantId, formId, userId, periodStart });
}

/**
 * The person's sheet of a monthly form for this month, made if it is not there.
 * `created` is false for a sheet that was already started, wherever it was.
 */
export async function sheetFor(
  tx: TenantTransaction,
  tenantId: string,
  form: Form,
  version: FormVersion,
  userId: UserId | string,
  now: Date = new Date(),
): Promise<{ sheet: Submission; created: boolean }> {
  const periodStart = await currentPeriod(tx, now);
  try {
    return await tx.submissions.startSheet({
      id: sheetIdOf(tenantId, form.id, userId, periodStart),
      formVersionId: version.id,
      submittedBy: userId,
      periodStart,
    });
  } catch (error) {
    // A version-5 id that names another submission: never happens by chance.
    if (error instanceof SheetIdTakenError) {
      throw internal();
    }
    throw error;
  }
}
