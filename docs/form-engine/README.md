# Forms

Integr8 staff build each company's forms in the desktop app; the company's
people fill them on the web, the desktop and the phone. One pure engine,
`@integr8/form-engine`, evaluates a form everywhere (browser, desktop, the
phone's Hermes and the server) and must decide exactly the same in each.

```
forms ──< form_versions (draft → published, then immutable) ──< submissions ──< submission_values
                │ actions                                          │ events, links, action results
```

## A definition

A form is pages of sections of fields, as JSON checked by zod
(`definitionSchema`). Format 2 (`schemaVersion: 2`) adds Information blocks
(text in a section, never an answer), page and section descriptions, and date,
time and number calculations with brackets.

| Type                         | Answer                                                    | Configuration                                           |
| ---------------------------- | --------------------------------------------------------- | ------------------------------------------------------- |
| `text`, `long_text`          | string                                                    | `minLength`, `maxLength`, `pattern`, `default`          |
| `barcode`                    | string                                                    | `maxLength`                                             |
| `number`                     | safe integer                                              | `min`, `max`, `unit`, `default`, `calculation`          |
| `decimal`                    | decimal **text**, e.g. `"12.50"`                          | `decimalPlaces`, `min`, `max`, `unit`, `calculation`    |
| `rating`                     | integer 1…`scale`                                         | `scale` (3–10)                                          |
| `date`, `time`, `datetime`   | `YYYY-MM-DD`, `HH:MM`, ISO with offset                    | `earliest`, `latest`, `default`, `calculation` (date)   |
| `dropdown`, `radio`          | option value                                              | `options`, `default`                                    |
| `multi_select`               | option values                                             | `options`, `minSelected`, `maxSelected`                 |
| `checkbox`                   | boolean (`required` means ticked)                         | `default`                                               |
| `yes_no`                     | `yes` · `no` · `not_applicable`                           | `allowNotApplicable`                                    |
| `signature`, `photo`, `file` | file references                                           | `minFiles`, `maxFiles`, `maxFileBytes`, `acceptedTypes` |
| `gps`                        | `{ latitude, longitude, accuracyMeters }` as decimal text | `maxAccuracyMeters`                                     |
| `job`, `customer`            | `{ id, label }`: one of the company's records (version 2) | —                                                       |

Every field also takes `label` and `help` (English and Arabic), `required`,
`readOnly`, `visibleWhen`, `requiredWhen` and `rules` (custom checks with the
builder's own message). Choices can depend on an earlier answer. A section can
**repeat** (entries, each with its own answers, rules inside and across entries,
minimum and maximum entries), and an answer can be prefilled from earlier
answers or carried over from an asset's last visit.

**Rules.** Expressions are three-valued: a rule that reads an unanswered
question is _unknown_, which neither shows a field nor fails a check. A hidden
field is absent: its answer is not kept and not checked. Everything is checked
again at publish (`prepareForPublish`), with errors worded for the builder.

**A phone older than a form's format** shows "Update the app" for that form
rather than filling it wrongly (`apps/api/src/sync/form-formats.ts`).

## Versions

Editing means a new draft and a new publish; one draft per form; versions are
numbered at publish. A published version is immutable **in the database** (a row
trigger refuses update and delete for every role with SQLSTATE `55000`, a
statement trigger refuses truncate, and the runtime role has no delete). A
submission binds to a published version at insert and never moves. A draft
started on an older version is carried forward with `migrateAnswers`, which
reports what did not fit (`field_removed`, `type_changed`, `option_removed`, …)
and keeps rejected values flagged rather than blanking them.

## The same everywhere

- **Lint.** The engine may not use `Date`, `Intl`, `Math.random`,
  `localeCompare`, `toLocale*`, `toFixed`, `eval`, Node built-ins, React or
  database clients, and has no ambient types.
- **The conformance corpus** (`src/conformance/cases.ts`): rounding at both
  signs, leap days and offsets, Arabic and emoji lengths, three-valued logic,
  every publish error. Node must reproduce `conformance/golden.jsonl`; CI runs the
  same corpus in Hermes, bundled with the phone's own Babel preset, on every
  pull request. `pnpm --filter @integr8/form-engine conformance:golden`
  regenerates it (read the diff).
- **A behaviour check** holds the web filler, the phone and the builder's
  preview to the same screens.

## The builder

Desktop app, staff only (`form.manage`, through impersonation), on the
`forms` section:

- Pages, sections and fields by drag and drop; conditions written as sentences
  and shown on the cards; required-only-when, dependent choices, formulas, answer
  keys.
- English and Arabic side by side, and a Translations tab; missing Arabic only
  warns at publish.
- Autosave names the revision it is based on (409 when another window saved
  first), with recovery.
- Preview, including the phone's look; "Check" lists what would stop a publish.
- **The template library.** Built-in templates (kept by `pnpm --filter
@integr8/db db:templates`) and staff-made ones (`form_templates.source =
'staff'`, managed on the dashboard's Templates page, pictures in a
  `platform-library` bucket). Staff only: staff acting as a company start a
  form from either; a company's own people never see the library.
- **Copying.** Staff copy a form to another company as a draft, optionally with
  its PDF templates and pictures, or save it to the library.
- **Files.** A form with its PDF templates and pictures travels as one
  `.integr8form` file ([package-format.md](./package-format.md)): exported from
  the published version or the draft, imported as a new draft (or as a library
  template; the library refuses a form that would not publish).
- PDF templates are designed beside the form ([documents/](../documents/README.md)).

## Submissions

```
draft ──submit──▶ submitted ──reopen (reason)──▶ reopened ──submit (reason)──▶ submitted
```

- Drafts live on the server, belong to their author, and autosave against a
  revision (409 `submission_changed` from a device that is behind). The phone
  keeps its own drafts and syncs them ([apps/mobile.md](../apps/mobile.md#sync)).
- Submitted answers cannot change; reopening and correcting need a reason; every
  submit, reopening and correction is kept with its answers in
  `submission_events`, which nobody can edit (triggers, select-only grants).
- **The server checks again** on submit with the same engine, against the
  version the submission is bound to. A submit can record where it happened
  (location with its accuracy and corrected time).
- **The name.** The submit step asks for a name, prefilled with the form's
  title, stored in `submissions.title` and shown in lists.
- On a job: a completed, reviewed or cancelled job refuses starting a form and
  submitting a draft (`submission_job_closed`); a phone's draft started before
  the job closed is accepted and marked `submittedAfterClose`. "Signature
  required before close" on a form makes the job's sign-off required.
- **Who sees what.** Filling needs `submission.fill` and the person's role in
  the form's fill roles; everyone sees their own; `submission.read_all` (owner,
  admin, dispatcher, viewer, and the roles the matrix gives it) sees everyone's;
  `submission.amend` reopens and corrects, and the author of a reopened
  submission may correct it. Drafts are their author's alone. Anything a caller
  may not see answers 404.
- **Reporting.** `submission_values` holds one row per answer (split by year),
  for lists, filters and CSV export; repeating entries report one row per entry.
  Files a submission names are indexed in `submission_file_uses`, so a file
  follows its submission's visibility. Photos open in a viewer.

### Monthly forms (P49)

A form whose settings say **filled once per person per month**
(`forms.period = 'month'`, `period` in `form.json` and in Forms for AI) has one
**sheet** per person per month instead of one submission per filling.

- **One sheet.** Starting the form opens the person's sheet for the current
  month (company time), or makes it. Its id is a UUID v5 of company, form,
  person and month (`monthlySheetId` in `@integr8/core`), so a desktop and two
  phones offline make the same sheet, and a unique index refuses a second one.
  A phone's entries merge into it per repeating entry.
- **Who reads it.** The author fills it all month. Roles with
  `submission.read_all` read open sheets, read-only, and the submissions list has
  an **Open months** filter.
- **The month's end.** The worker's hourly `forms.close_months` closes every
  sheet whose month has ended at midnight company time, through the submit path:
  its actions run once, it counts once, it prints. A sheet with empty required
  answers still closes and keeps the count (`missingAtClose`). **Send it now**
  closes it early. Entries a phone recorded before the close and sent after are
  kept. An owner or admin can reopen and correct a closed sheet as usual.
- **Links.** An `open_form` action pointing at a monthly form links to the
  person's sheet for that month instead of starting a new draft; several forms
  may link to the same sheet.
- **Never on jobs.** A monthly form cannot be one of a job type's or a work
  order's forms (`form_monthly`, `form_period_on_jobs`), and its period cannot
  change once a submission exists (`form_period_frozen`).

## Form actions

A form version may carry **actions** (`form_versions.actions`, beside the
definition, so phones never read them): **expense claims** made from answers,
**expense lines** made from the entries of a repeating section, and **another
form opened** for the same job.

```json
[
  {
    "id": "mileage",
    "kind": "expense_claim",
    "when": { "kind": "answered", "field": "km" },
    "category": "Mileage",
    "amount": { "field": "mileage_total" },
    "description": { "en": "Mileage, {{job.reference}}", "ar": "بدل انتقال، {{job.reference}}" }
  },
  {
    "id": "handover",
    "kind": "open_form",
    "form": "<form id>",
    "required": true,
    "when": {
      "kind": "compare",
      "operator": "eq",
      "left": { "kind": "answer", "field": "needs_handover" },
      "right": { "kind": "text", "value": "yes" }
    }
  }
]
```

- `when` is the engine's expression on the submitted answers; unknown does not
  hold. `amount` names a top-level number or calculation, rounded to piastres;
  nothing, zero or less makes no claim. `category` is matched by name, ignoring
  case, so a form travels between companies. When the company has no category
  of that name (a form imported or copied in), the builder's Changes tab and
  publish dialog list it under "What the form does on submit" with **Create**
  (adds the category) or **Use this one** (the claim names a category the
  company has): the owner's decision 4 (2026-12-14),
  `apps/desktop/src/features/forms/components/action-issues.tsx`. At most 10
  actions.
- Schema, form-only checks and the plan of a submit are in `@integr8/form-engine`
  (`actions.ts`); the company's checks (category exists, next form published, HR
  on) in `apps/api/src/forms/action-checks.ts`.
- The submit runs them in its own transaction, each in a savepoint; a claim that
  cannot be made never refuses the submission. A claim's `client_action_id` is a
  UUID v5 of submission + action, so it is made once. Outcomes are kept in
  `submission_action_results`; **Make it now** (`POST
/v1/submissions/{id}/actions/retry`) runs failed ones again.
- Claims wait for approval; the approver may set `approvedAmount` and a note.
  A follow-up form is a draft linked in `submission_links`, added to the job's
  forms as optional: a required one is listed as one to fill (a reminder) and
  never blocks completing the job (the owner's decision, 2026-12-14).
- Routes: `PUT /v1/forms/{id}/draft/actions` (staff), `POST
/v1/forms/{id}/draft/check` (`actionIssues`), publish (422 `invalid_actions`,
  `form_action_needs_module`), submit (answers `formActions` and `nextForms`),
  `GET /v1/expenses/{id}/submission` for claim deciders.

### Expense lines (the daily expense form)

An `expense_lines` action makes one claim for **each entry** of a repeating
section, so a person fills one form a day with as many expenses as they had.
The form decides the types of expense; nothing about them is built in.

```json
{
  "id": "lines",
  "kind": "expense_lines",
  "section": "expenses",
  "type": { "field": "type" },
  "amount": { "fields": ["amount", "mileage_amount"] },
  "date": { "field": "spent_on" },
  "receipts": { "field": "receipt" },
  "note": { "field": "note" },
  "description": { "en": "{{line.type}}: {{line.note}}" }
}
```

- `type` is a dropdown or radio question in the section; each option's English
  label is the **expense category**. Publishing the form makes any category the
  company lacks (matched by name, ignoring case), when HR is on.
- `amount` lists up to 5 number questions; the first one answered is the line's
  amount. A typed amount and a kilometres × rate calculation, each shown only
  for its type (`visibleWhen`), are both covered this way. The rate is the
  company's own, kept in Company settings (`km_rate`, 0027) and read by the
  calculation as `{ "kind": "company_value", "name": "km_rate" }` (`km_rate` in
  the builder's formula; schema version 2), never written into the form. Filling
  and submitting pass the company's current rate (the phone the one it last
  pulled); a submission read back later keeps the amount stored with it, so a
  new rate changes no earlier claim. Without a rate the amount has no value.
- `date` (else the day submitted), `receipts` (photo or file question; its
  files are attached to the claim) and `note` are optional. "Receipt required
  for this type" is the receipts question's own `requiredWhen`, so every app
  enforces it while filling. `{{line.type}}` and `{{line.note}}` fill the
  description. An entry without a type or a positive amount is skipped.
- `job` and `customer` (optional) name a `job` or `customer` question in the
  section: what the line was spent for. A job picked for a line wins over the
  job the form was filled on and brings its customer, unless a customer was
  picked too; a record that is not the company's is left off. The desktop
  searches the company's lists through the API; the phone, offline, offers only
  the jobs and customers it holds.
- Without them a line becomes a claim with the form's job and its customer, if any. Its
  `client_action_id` is a UUID v5 of submission + action + entry, so a resent
  submit makes it once. A line in a **closed month** fails with
  `expense_month_closed` and leaves the submission saved.
- The submission's `formActions.results[].lines` lists each entry's current
  claim. The claimant changes a waiting line with `POST
/v1/expenses/{id}/revise`: the old claim is withdrawn, the new one names it
  (`replacesClaimId`) and keeps its receipts.
- Reviewers (`expense.approve`) approve or reject several at once with `POST
/v1/expenses/approve` and `POST /v1/expenses/reject` (all or none, 409
  `claims_not_approved`); one claim is still corrected with the single approve.
  They close each
  month: `GET /v1/expenses/months?year=`, `GET /v1/expenses/months/{month}`,
  `POST …/close` (409 `expense_month_waiting` while any claim waits; keeps the
  Excel file), `POST …/reopen` (with a reason), `GET …/export` (a draft any
  time) and `GET …/exports/{id}` (a kept file). The workbook has a Summary sheet
  (by person and by type) and a Lines sheet, in the company's language.

**On the desktop:** the form builder's **Actions** tab (staff) edits all three
kinds — single expense claims (category by name, an amount outside repeating
sections, a description), next forms (another form of the company, and whether to
remind) and expense lines — checked with `checkFormActions` before it is saved
(`PUT /v1/forms/{id}/draft/actions`). A condition (`when`) is written with the AI
tools and kept as it is;
reviewers work month by month (HR → Claims → Months), and a claim's page offers
Change while it waits and Approve a different amount.

**In files and Forms for AI:** a `.integr8form` file carries the form's
`expense_claim` and `expense_lines` actions (package format 2,
[package-format.md](./package-format.md)); Forms for AI checks and saves them
(`actions` on `check_form`, `check_package`, `save_package`), explains them in
its guide's `actions` section and has the `daily_expenses` example.

**On the phone:** a form whose version opens next forms stays open once sent
and lists them under **Next forms** as soon as a sync brings them (the server
makes the drafts; the pull's submissions carry `openedFrom`, and the phone keeps
each version's next form ids, phone schema version 12). Tapping one opens it to
fill. With no signal it says the next form will appear after a sync.

**Help:** the expense reviewers' article `expense_review` (HR → Claims → Months).

**On the desktop:** a sent submission's page has **What this form did**
(`packages/form-renderer-dom/src/screens/submission-actions.tsx`), read from the
detail's `formActions` and `nextForms`: the claims each action made (reference,
date, amount, the approved amount where an approver changed it, status; each links
to the claim), the next forms it opened (required or optional, their status), the
actions that failed with the server's reason, the form that opened this one, and
the next forms waiting for the person who sent it. **Make it now** calls
`POST /v1/submissions/{id}/actions/retry` and shows only when `canRetry` and
something failed; skipped actions (their condition was not met) are not listed.

**Not built yet:** editing conditions in the builder, and the demo seeder's trip
form ([plan](../../plan/README.md)).

## Adding a field type

The type's zod schema and answer shape in the engine, its rules and publish
checks, conformance cases (regenerate the golden file), the web/desktop widget
in `form-renderer-dom` (through `form-input`), the phone's widget, the builder's
property panel, reporting in `submission_values`, and both languages.
