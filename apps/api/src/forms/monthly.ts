import { periodLastDay, type UserId } from '@integr8/core';
import {
  getPlatformDataSource,
  type Submission,
  type TenantTransaction,
  withTenant,
} from '@integr8/db';
import { compileDefinition, validateSubmission } from '@integr8/form-engine';
import { internal } from '../http/errors.js';
import type { Logger } from '../http/logger.js';
import { runFormActions } from './actions.js';
import { companyValuesOf } from './company-values.js';
import { mediaProblems } from './media-check.js';
import { currentPeriod } from './sheets.js';

export { currentPeriod, sheetFor, sheetIdOf } from './sheets.js';

/**
 * Monthly forms (P49): a form filled once per person per month.
 *
 * Each person has one sheet a month, a submission dated by the first day of the
 * month in the company's time zone. It stays a draft while the month runs and
 * its person adds to it; the office reads it (D1); at the month's end the worker
 * submits it as its person, with whatever is missing counted (D2, D3), and its
 * actions run then (D4). The sheet's id is worked out from company, form, person
 * and month (`monthlySheetId`), so every device names the same row.
 */

export interface TolerantCheck {
  answers: Record<string, unknown>;
  /** Answers the form still needed: rule errors and answers it could not keep. */
  missing: number;
  /** Files the answers name that are not uploaded yet: the sheet waits for them. */
  filesPending: boolean;
}

/**
 * The month's end does not wait for a complete sheet (D3): it keeps what the
 * engine keeps and counts the rest. Only a file still on its way holds it back,
 * since a phone sends a photo before the answers that name it.
 */
export async function tolerantCheck(
  tx: TenantTransaction,
  sheet: Submission,
  now: Date,
): Promise<TolerantCheck> {
  const version = await tx.forms.findVersion(sheet.formVersionId);
  const compiled = version === undefined ? undefined : compileDefinition(version.definition);
  if (compiled?.ok !== true || sheet.periodStart === null) {
    throw internal();
  }
  const check = validateSubmission(compiled.form, sheet.answers, {
    today: periodLastDay(sheet.periodStart),
    now: `${now.toISOString().slice(0, 19)}Z`,
    companyValues: companyValuesOf(await tx.settings.get()),
  });
  const media = await mediaProblems(tx, compiled.form, check.answers);
  return {
    answers: { ...check.answers },
    missing: check.errors.length + check.issues.length,
    filesPending: media.length > 0,
  };
}

export type CloseOutcome = 'closed' | 'waiting' | 'changed';

/** Closes one sheet whose month has ended, in the caller's transaction. */
export async function closeSheet(
  tx: TenantTransaction,
  sheet: Submission,
  now: Date,
): Promise<CloseOutcome> {
  const checked = await tolerantCheck(tx, sheet, now);
  if (checked.filesPending) {
    return 'waiting';
  }
  const result = await tx.submissions.closeSheet(
    sheet.id,
    checked.answers,
    sheet.revision,
    sheet.submittedBy,
    checked.missing,
  );
  if (result.outcome !== 'written') {
    return 'changed';
  }
  // The sheet's own actions run once, now (D4). The plan's monthly count
  // includes it but never refuses it: a month of work is not thrown away.
  await runFormActions(tx, result.submission, sheet.submittedBy, {
    today: periodLastDay(result.submission.periodStart ?? sheet.periodStart ?? ''),
    now: `${now.toISOString().slice(0, 19)}Z`,
  });
  return 'closed';
}

/** Why a sheet was reopened and closed again for entries that came late. */
export const LATE_ENTRIES_REASON =
  'Entries recorded on a phone before the month closed, received after it closed.';

/**
 * Entries a phone recorded before the month's end closed the sheet, arriving
 * after: the sheet is reopened and closed again with them, both steps in its
 * history. Only for a sheet the month's end closed, not one its person sent.
 */
export async function addLateEntries(
  tx: TenantTransaction,
  sheet: Submission,
  answers: Record<string, unknown>,
  actor: UserId | string,
  now: Date,
): Promise<Submission | undefined> {
  const reopened = await tx.submissions.reopen(
    sheet.id,
    sheet.revision,
    actor,
    LATE_ENTRIES_REASON,
  );
  if (reopened.outcome !== 'written') {
    return undefined;
  }
  const checked = await tolerantCheck(tx, { ...reopened.submission, answers }, now);
  const closed = await tx.submissions.closeSheet(
    sheet.id,
    checked.answers,
    reopened.submission.revision,
    actor,
    checked.missing,
    LATE_ENTRIES_REASON,
  );
  return closed.outcome === 'written' ? closed.submission : undefined;
}

/** Whether entries recorded at `recordedAt` belong on a sheet the month's end closed. */
export function lateForClosedSheet(sheet: Submission, recordedAt: Date): boolean {
  return (
    sheet.status === 'submitted' &&
    sheet.periodStart !== null &&
    sheet.missingAtClose !== null &&
    sheet.submittedAt !== null &&
    recordedAt.getTime() <= sheet.submittedAt.getTime()
  );
}

// ---------------------------------------------------------------------------
// The worker's hourly turn
// ---------------------------------------------------------------------------

export const CLOSE_MONTHS_TASK = 'forms.close_months';

const HOURLY = { minutes: 55 } as const;

export interface CloseMonthsReport {
  closed: number;
  waiting: number;
  failures: { tenantId: string; message: string }[];
}

export interface CloseMonthsOptions {
  logger: Logger;
  workerId: string;
  now?: Date;
  /** Skips the turn-claiming, for tests. */
  force?: boolean;
}

/**
 * Every company's sheets whose month has ended in its own time zone, closed one
 * by one, each in its own transaction so one that fails leaves the rest closed.
 */
export async function runCloseMonths(options: CloseMonthsOptions): Promise<CloseMonthsReport> {
  const report: CloseMonthsReport = { closed: 0, waiting: 0, failures: [] };
  const platform = getPlatformDataSource();
  const claimed =
    options.force === true ||
    (await platform.metering.claimTask(CLOSE_MONTHS_TASK, HOURLY, options.workerId));
  if (!claimed) {
    return report;
  }
  const now = options.now ?? new Date();
  try {
    const tenants = (await platform.tenants.list()).filter(
      (tenant) => tenant.status === 'active' && tenant.deletedAt === null,
    );
    for (const tenant of tenants) {
      try {
        const open = await withTenant(tenant.id, async (tx) =>
          tx.submissions.openSheetsBefore(await currentPeriod(tx, now)),
        );
        for (const sheet of open) {
          const outcome = await withTenant(tenant.id, async (tx) => {
            const fresh = await tx.submissions.findById(sheet.id);
            return fresh?.status === 'draft' ? closeSheet(tx, fresh, now) : 'changed';
          });
          if (outcome === 'closed') {
            report.closed += 1;
          } else if (outcome === 'waiting') {
            report.waiting += 1;
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        report.failures.push({ tenantId: tenant.id, message });
        options.logger.error('Closing monthly sheets failed for a company', {
          tenantId: tenant.id,
          error: message,
        });
      }
    }
    await platform.metering.finishTask(CLOSE_MONTHS_TASK);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await platform.metering.finishTask(CLOSE_MONTHS_TASK, message);
    throw error;
  }
  return report;
}
