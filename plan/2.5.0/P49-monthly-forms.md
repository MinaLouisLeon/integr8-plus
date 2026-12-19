# P49 — Monthly forms: one per person per month

**Status:** BUILT — 2026-12-16 (D1 (b), D2–D5 and D7 (a), D6 not needed, D8 phone in P49), branch `feat/p49-monthly-forms`; waiting for a desktop and phone click-through

## Goal

A form that is filled **once per person per month** instead of once per filling.
Each person who fills it has one sheet for the current month. Every time they
open the form they land on that sheet and add to it (a line a day, a receipt, a
note), from the phone or the desktop. When the month ends the sheet closes, and
the company has one record per person per month with everything in it.

The first use is a daily expense sheet for companies without HR or accounting:
a plain form, no claims, no approvals. Other monthly sheets (a vehicle log, a
fuel log, a monthly checklist) work the same way. It must also work with form
actions, so a monthly sheet can be linked to other forms.

## Scope

In:

- A form setting, **"Filled once per person per month"**, set by staff in the form
  builder, carried in `.integr8form` files and in Forms for AI.
- The person's sheet for the month: found or made when they open the form, kept
  open all month, added to from the phone (offline included) and the desktop.
- The office reads open sheets while the month runs (D1).
- Closing at the month's end (D2, D3), then the usual: the submission page, the
  PDF, reopening and amending by those who may.
- Form actions on a monthly form, and `open_form` pointing at one (D4).

Out:

- Totals across people or months on a report screen (the submissions list and
  its CSV export already list each sheet with its answers; P28 is reporting).
- A new action that copies answers from another form into the month's sheet (D5).
- Weekly or yearly periods. The setting is built so another period can be added
  later, but only `month` is offered.

## Where things stand

No test company was reached for this plan (the developer MCP server did not
connect in this session); this is from the code on `dev` (d9b1faa9).

| Area                          | Today                                                                                               | Where                                                        |
| ----------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| A form's settings             | Title, fill roles, signature required; no period                                                    | `forms` table (`0006_forms.up.sql`)                          |
| A filling                     | One `submissions` row: `draft` → `submitted` → `reopened`; `submitted_at` null only while a draft   | `0006_forms.up.sql`, `apps/api/src/routes/v1/submissions.ts` |
| Drafts                        | Saved on the server, continued on another device, **visible to their author only**                  | `submissions.ts:64`, list at `:779`                          |
| Two devices editing one draft | The phone sends its base revision; the server merges answers three ways when it has moved on        | `apps/api/src/sync/push.ts` `answersToWrite`                 |
| Form actions                  | Run once, in the submit's transaction, from both submit paths; `open_form` makes a new linked draft | `apps/api/src/forms/actions.ts`, `submission_links`          |
| Old phones and new forms      | The form's name is marked "Update the app" for apps too old for its format                          | `apps/api/src/sync/form-formats.ts`                          |
| Month boundaries              | The company's time zone (`tenant_settings.timezone`), as expense months use                         | `apps/api/src/forms/actions.ts` `dayIn`                      |
| Plan limit                    | Submissions per month counted at submit (`submission_limit_reached`)                                | `submissions.ts`                                             |

## Design

### The setting

`forms.period text null`, `null` (every filling is its own record, as today) or
`'month'`. On the form, not on a version, like `fill_roles`: it says how the form
is filled, not what it asks. Staff only (`form.manage`). Changing it is allowed
only while the form has no submissions; afterwards the builder says why not.

### The month's sheet

`submissions.period_start date null`: the first day of the month the sheet is
for, in the company's time zone. A unique index on
`(tenant_id, form_id, submitted_by, period_start)` where `period_start` is not
null makes one sheet per person per month certain, whatever two devices do.

The sheet **stays a `draft`** while the month runs: no new status, so nothing
that reads `status` (older desktops and phones, the list filters, the CHECK on
`submitted_at`) meets a value it does not know. What changes is who may read it
(D1) and how it is started:

- `POST /v1/submissions` for a monthly form returns the person's sheet for this
  month when it exists (200, the same body) instead of making a second one, and
  makes it otherwise (201). Additive: one more answer, same shape.
- Phone sync `submission.start` for a monthly form: when the person already has
  this month's sheet on the server (started on the desktop, or on another phone),
  the push answers `mapped` with the server's id and its answers; the phone moves
  its local entries onto that sheet and merges them with the same three-way merge
  answers use today. A phone that starts the month offline on two devices ends
  with one sheet and every entry.
- The answers are saved as they are today (`submission.answers`, the save route),
  so a repeating section with a line a day just grows.

### Closing

A worker job, `forms.close_months`, runs every hour. For each open sheet whose
month has ended in its company's time zone (plus the grace in D2), it submits the
sheet as its person, through the same code as the submit route, so the actions
run, the values are indexed and the plan limit counts it once. A sheet with
missing required answers is closed anyway and marked (D3). The person may also
**Send it now** before the month ends; the next opening of the form then starts
nothing until the next month ("This month's sheet is sent").

### Form actions

- A monthly form's own actions run **once, when its sheet closes** (or is sent):
  `expense_lines` makes the month's claims then, `open_form` opens its follow-ups
  then.
- `open_form` from another form **to** a monthly form links to the person's sheet
  for this month (made if needed) instead of making a new draft (D4). The link is
  kept in `submission_links` as today, so the sheet shows "Opened from" for each.

### Screens

- **Builder** (Settings): "How it is filled: each time / once per person per
  month", with a line saying what the second means.
- **Fill** (desktop) and the phone's form list: a monthly form shows "December:
  12 entries, open" and opens the sheet.
- **Submissions** (desktop, for those with `submission.read_all`): open sheets are
  listed with "Open until 31 December"; a filter "Open months". The page is
  read-only until it closes.
- **The phone**: the sheet opens like a draft; "Send it now" at the bottom.

### Older apps

A desktop app older than this release does not know monthly forms; it is
updated by its own updater (P42). No phone app has been released yet (D6), so
there is no older phone to handle: the first phone release carries monthly
forms. The unique index still refuses a second sheet for the month from any
client.

### Files and Forms for AI

`form.json` in a `.integr8form` carries `period` (package format stays 2; a file
without it is filled each time, as before). Forms for AI's guide explains the
setting and its example `monthly_expenses` is a repeating day section with a
total; `check_form` refuses `period` with an action it cannot run monthly (none
today).

### Database, permissions, rules

- Migration **0029_monthly_forms**: `forms.period` with a CHECK, `submissions.period_start`,
  the unique index, and a CHECK that a sheet with `period_start` belongs to a
  monthly form (trigger). No new table, so no new grant, RLS policy, export or
  purge entry; the export lists the two new columns with their tables.
- No new permission: filling needs `submission.fill` and the form's fill roles;
  reading open sheets needs `submission.read_all` (D1); setting the period needs
  `form.manage` (staff only).
- Strings in English and Arabic (`forms.period.*`, `submissions.month.*`), with
  Arabic plurals for "entries".

## Decisions for the owner

**D1. Who sees a sheet while the month runs?**
(a) Only the person filling it, as drafts today; the office sees it when it closes.
(b) Also everyone who reads all submissions (owners, admins, dispatchers, viewers),
read-only. **Recommended: (b)**: the point of a monthly sheet is that the office
can see the month build up, and those people already read every submission.
**Owner's answer (2026-12-16): (b).**

**D2. When does a sheet close?**
(a) At midnight at the end of the month, company time.
(b) A few days into the next month (for example 3), so late receipts still go in
the right month.
**Recommended: (a)**: simplest to explain, and the person can still send early.
A late receipt goes in the next month's sheet with its own date, and an owner or
admin can reopen a closed sheet to correct it (amend, with a reason).
**Owner's answer (2026-12-16): (a).**

**D3. A sheet that closes with required answers missing?**
(a) Close it anyway, marked "Closed at the month's end, N answers missing".
(b) Leave it open until it is complete.
**Recommended: (a)**: a sheet left open forever blocks the next month and hides
the data; the mark shows what is missing.
**Owner's answer (2026-12-16): (a).**

**D4. Form actions and monthly forms.**
(a) A monthly form's own actions run once when its sheet closes, and `open_form`
from another form to a monthly form links to the person's sheet for the month.
(b) Only the first; `open_form` to a monthly form is refused when the form is
published.
**Recommended: (a)**: it is what makes linking forms to a monthly sheet possible,
and it reuses `submission_links`.
**Owner's answer (2026-12-16): (a).**

**D5. Copying answers from another form into the sheet** (for example a job form
adding a line to the month's expense sheet).
(a) Not in this phase; the person adds the line to the sheet.
(b) A new action kind, `add_to_month`, mapping questions of one form onto an
entry of the monthly sheet.
**Recommended: (a)**: (b) needs its own builder screen and checks; plan it as a
follow-up once monthly sheets are in use.
**Owner's answer (2026-12-16): (a).**

**D6. Phones older than this release.**
(a) Mark monthly forms "Update the app" for them, and refuse a second sheet.
(b) Let them fill it as an ordinary form.
**Recommended: (a)**: (b) makes a separate record per filling, the opposite of
what the form is for.
**Owner's answer (2026-12-16): not needed. No phone version has been built yet, so there is no older phone; the first phone release carries monthly forms.**

**D7. Monthly forms on jobs.**
(a) A monthly form is never one of a job's forms (job types refuse it).
(b) Allowed, one sheet per person per month across all jobs.
**Recommended: (a)**: a job is one visit and a sheet is one month; mixing them
makes "which job is this for" meaningless. A sheet can still name jobs with the
`job` question type.
**Owner's answer (2026-12-16): (a).**

**D8. The phone's way in** (found while building: the phone opens forms only
from a job or an asset, and D7 keeps monthly forms off jobs).
(a) A Forms area on the phone in this phase: a home button listing the monthly
forms the person may fill, each opening their sheet for this month, offline
included.
(b) Monthly forms on the desktop first, the phone in a follow-up phase.
**Recommended: (a)**: engineers fill where they are.
**Owner's answer (2026-12-16): (a).**

### Changes to the design while building (2026-12-16)

- **One id per sheet, worked out the same everywhere.** A sheet's id is a UUID
  version 5 of the company, the form, the person and the month
  (`monthlySheetId` in `@integr8/core`), so the desktop, the server and every
  phone name the same sheet without asking. A phone that starts the month offline
  on two devices sends the same id twice; the second is the existing sheet, and
  the answers merge entry by entry as drafts already do (`apps/api/src/sync/merge.ts`).
  This replaces the `mapped` sync answer in the design above. The server refuses
  any other id for a monthly form, and the unique index stays the guarantee.
- **The phone needs the company's time zone and the form's period**, both added
  to the pull (additive), and a list of the monthly forms the person may fill,
  sent with the first page, since they are on no job.
- **Closing tolerates missing answers only.** The worker keeps the engine's
  cleaned answers, still refuses files that were never uploaded, and records
  how many answers were missing in `submissions.missing_at_close`.
- **The plan limit never refuses a close.** A sheet closing counts as one
  submission of the month it closes in, but is never refused; reopening an
  existing sheet counts nothing.

## Tasks

1. `feat(db)`: migration 0029 (column, index, trigger, CHECKs, comments), the
   submissions repository (find-or-make the month's sheet, open sheets to close),
   schema-invariant and down/up tests.
2. `feat(form-engine)` / `feat(form-package)`: `period` in the form settings type
   and in `form.json`, with its check.
3. `feat(api)`: the form setting (forms routes), find-or-make on start, readers of
   open sheets (D1), Send it now, the worker job `forms.close_months`, actions at
   close, `open_form` to a monthly form (D4), the sync `mapped` answer, job
   types refusing monthly forms (D7); OpenAPI and the
   client regenerated; integration suites.
4. `feat(desktop)`: the builder setting, Fill, the submissions list and page for
   open sheets, Send it now.
5. `feat(mobile)` + `feat(offline)`: the form list, opening the month's sheet,
   `mapped` handling and the merge, Send it now; phone schema migration if a
   column is needed.
6. `feat(forms-ai)`: the guide, the `monthly_expenses` example, the check.
7. `docs`: `docs/form-engine/README.md`, `docs/apps/`, the help article for
   people filling a monthly sheet, `plan/README.md`, the setup guide (migration
   0029, no new setting), `MEMORY.md`.

## Exit criteria

1. A form set to "once per person per month" gives each person exactly one sheet
   per month, whether started on the desktop, a phone, or two phones offline at
   once; every entry from every device is on it.
2. Opening the form again the same month opens the same sheet; the next month
   opens a new one.
3. Owners, admins, dispatchers and viewers read open sheets, read-only (if D1 is
   (b)); an engineer sees only their own.
4. The sheet closes at the time D2 sets, through the submit path: its actions run
   once, it counts once against the plan, it prints, it can be reopened and
   amended by an owner or admin.
5. A sheet with missing answers closes and is marked (if D3 is (a)).
6. `open_form` from another form to a monthly form links to the person's sheet
   for the month (if D4 is (a)).
7. No client, the phone included, can make a second sheet for the same person
   and month.
8. A `.integr8form` with `period: "month"` imports as a monthly form; Forms for
   AI checks and explains it.
9. The integration suites for submissions, sync, form actions and the worker
   pass on a disposable Postgres; migration 0029 rolls down and up.
