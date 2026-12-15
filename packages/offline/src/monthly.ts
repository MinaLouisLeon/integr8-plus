import { periodStartOf } from '@integr8/core';
import type { LocalSubmissionStatus } from './forms.js';
import { identity } from './queries.js';
import type { SqlConnection } from './sql.js';

/**
 * Monthly forms on the phone (P49): forms filled once per person per month.
 * They are on no job, so the phone keeps those the person may fill, and works
 * out this month's sheet itself from the company's time zone, offline. The
 * sheet's id is the same on every device (`monthlySheetId`), so two phones
 * starting it with no signal name the same sheet, and the server merges them.
 */

const FALLBACK_TIMEZONE = 'Africa/Cairo';

/** What the first page of a pull says: the company's time zone and the monthly forms. */
export async function saveMonthlyForms(
  sql: SqlConnection,
  timezone: string,
  formIds: readonly string[],
): Promise<void> {
  await sql.run(
    `insert into meta (key, value) values ('timezone', ?)
     on conflict (key) do update set value = excluded.value`,
    [timezone],
  );
  await sql.run(
    `insert into meta (key, value) values ('monthly_form_ids', ?)
     on conflict (key) do update set value = excluded.value`,
    [JSON.stringify(formIds)],
  );
}

export async function companyTimezone(sql: SqlConnection): Promise<string> {
  const row = await sql.get<{ value: string }>(`select value from meta where key = 'timezone'`);
  return row?.value ?? FALLBACK_TIMEZONE;
}

/** The month a sheet started now is for, as the server would say it. */
export async function currentPeriodStart(sql: SqlConnection, now: Date): Promise<string> {
  return periodStartOf(now, await companyTimezone(sql));
}

export interface MonthlyForm {
  formId: string;
  title: string;
  /** The version a new sheet is filled on; null when the form has none live. */
  liveVersionId: string | null;
  /** The first day of this month, in the company's time zone. */
  periodStart: string;
  /** This person's sheet for this month, as the phone has it. */
  sheet: {
    id: string;
    status: LocalSubmissionStatus;
    updatedAt: string;
    /** Entries in its repeating sections, for "12 entries". */
    entries: number;
  } | null;
}

/** The monthly forms this person may fill, each with this month's sheet if it was started. */
export async function monthlyForms(sql: SqlConnection, now: Date): Promise<MonthlyForm[]> {
  const listed = await sql.get<{ value: string }>(
    `select value from meta where key = 'monthly_form_ids'`,
  );
  const ids = JSON.parse(listed?.value ?? '[]') as string[];
  if (ids.length === 0) {
    return [];
  }
  const periodStart = await currentPeriodStart(sql, now);
  const me = await identity(sql);
  const rows = await sql.all<{
    id: string;
    title: string;
    live_version_id: string | null;
    sheet_id: string | null;
    status: LocalSubmissionStatus | null;
    updated_at: string | null;
    answers: string | null;
  }>(
    `select f.id, f.title, f.live_version_id,
            s.id as sheet_id, s.status, s.updated_at, s.answers
       from forms f
       left join submissions s
         on s.form_id = f.id and s.period_start = ?
        and (s.submitted_by is null or s.submitted_by = ?)
      where f.id in (select value from json_each(?))
      order by f.title`,
    [periodStart, me?.userId ?? '', JSON.stringify(ids)],
  );
  return rows.map((row) => ({
    formId: row.id,
    title: row.title,
    liveVersionId: row.live_version_id,
    periodStart,
    sheet:
      row.sheet_id === null || row.status === null || row.updated_at === null
        ? null
        : {
            id: row.sheet_id,
            status: row.status,
            updatedAt: row.updated_at,
            entries: entriesIn(row.answers),
          },
  }));
}

/** How many entries the answers' repeating sections hold. */
function entriesIn(answers: string | null): number {
  const parsed = JSON.parse(answers ?? '{}') as Record<string, unknown>;
  return Object.values(parsed).reduce<number>(
    (total, value) => total + (Array.isArray(value) ? value.length : 0),
    0,
  );
}
