# New plan: subscription plans and the daily expense form

**Date:** 2026-12-14 · **Status:** waiting for the owner's approval

This plan covers only what was discussed on 2026-12-14. It stands on its own:
you don't need the older plan files to read it.

There are two parts. They don't depend on each other and can be built in either
order.

---

## Part 1: Subscription plans that staff can create, rename and delete

### Today

- The staff app's **Plans** page already changes each plan's storage, file
  retention, overage, warning level, seats, submissions per month and price.
- There are always exactly four plans (`trial`, `starter`, `standard`,
  `enterprise`), fixed in the code and in the database.

### What changes

1. **Create a plan.** On the Plans page, staff add a plan with a name and its
   limits and price.
2. **Rename a plan.** Only the display name changes. The plan keeps its internal
   key, so old invoices and history still point to it.
3. **Delete a plan, only if no company has ever used it.** Otherwise the delete
   is refused with a message saying why.
4. Choosing a company's plan (company page, onboarding) lists every plan,
   including the new ones.

### Progress

**Built (2026-12-14), commit 63f7776.** Migration `0026_plans`. How it is done:

- The plans are the rows of `plan_allowances`, each with a name in English and
  (optionally) Arabic. The fixed four-plan checks became foreign keys, so a
  company can only be on a plan that exists.
- "Ever used" is `first_used_at`, set by the database the first time a company
  or subscription takes the plan and never cleared. Moving every company off a
  plan does not make it deletable.
- The four original plans are marked built in: they can be renamed but never
  deleted.
- A new plan's key is made from its English name (`Field crews` → `field_crews`)
  and never changes. Staff may type a key instead, to match a plan on another
  server when a company is moved with `transfer`.
- A new plan's assistant policy starts off, as the others did; staff set it on
  the same page.
- The company's Billing screen and the public plan list show the plan's name.

Run: API, desktop (Plans page), dev-mcp and i18n unit tests; the db (511) and
API (all suites; one older test that listed exactly four plans now checks the
four are present) integration suites on a local Postgres 16; migration 0026
down and up. Not checked: a click-through in a real Tauri build.

### Done when

- [x] Staff can create, rename and delete (unused only) plans in the staff app.
- [x] A plan a company has ever used can't be deleted.
- [x] Every change is in the staff audit log.
- [x] The four current plans keep working unchanged.

---

## Part 2: The daily expense form, reviewed during the month and closed monthly

### The idea in one paragraph

Each employee fills an **expense form** whenever they spend money for the
company, on the phone (offline too) or the desktop. One form can hold **several
expense lines**. Each line becomes a claim on that employee's record straight
away. Anyone with the HR or accounting permission can **approve lines on any day
of the month**. At the end of the month a reviewer **closes the month** and gets
**one Excel file** for the whole company.

### Today

- Submitting a form **does not make a PDF**. Answers are saved as data. A PDF is
  made only when someone asks for one from a PDF template, and files (photos,
  receipts) are uploaded as files.
- The **Expenses** section (HR) already has claims, approval with a corrected
  amount, payment on the payslip or directly, and accounting entries.
- Nothing in the app links a form's lines to claims, and nothing works by month.

### Decisions (as chosen)

| Topic               | Decision                                                                                                                                                                                                                                                                      |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Job                 | The form is filled on its own; a job is optional                                                                                                                                                                                                                              |
| Lines               | Several lines per form; one claim per line                                                                                                                                                                                                                                    |
| Expense types       | Written in the form. When the form is published, any type the company doesn't have yet is added to its expense categories automatically                                                                                                                                       |
| A line holds        | Type, amount, receipt photos, a note; optionally a job or a customer                                                                                                                                                                                                          |
| Mileage             | A type can be "km × rate": the employee enters km, and the form works out the amount from its own rate                                                                                                                                                                        |
| Receipts            | The form can say which types must have a receipt photo                                                                                                                                                                                                                        |
| Who approves        | Anyone with the `expense.approve` permission (today: HR manager, accountant, owner, admin, or any company role given it). Nobody approves their own lines                                                                                                                     |
| How they approve    | One line, or several or all of an employee's waiting lines at once; they can correct an amount (with a note) or reject                                                                                                                                                        |
| Editing             | The employee can edit or delete a line while it is waiting. Once approved or rejected it is final. Every version is kept                                                                                                                                                      |
| Payment             | The reviewer chooses payslip or direct payment at approval, as today                                                                                                                                                                                                          |
| Month close         | A reviewer closes the month. Lines still waiting must be decided first. A closed month accepts no new or changed lines. Reopening needs a reason and is recorded                                                                                                              |
| Months              | Follow the company's time zone (Cairo by default)                                                                                                                                                                                                                             |
| Export              | One Excel file: a sheet with every line (employee, date, type, amount, approved amount, status, payment, job or customer) and a summary sheet with totals per employee and per type. It can be downloaded any time as a draft, and closing the month saves it with that month |
| Who builds the form | The AI through the developer MCP server and Forms for AI, and staff in the desktop form builder, with full editing in both                                                                                                                                                    |
| Apps                | Phone (works offline) and desktop. Both get a **My expenses** screen showing each line and its status                                                                                                                                                                         |

### What gets built

**Form builder and form engine**

- An **expense lines** section type: the list of types, each type's amount kind
  (typed amount, or km × rate), whether a receipt is required, and whether a job
  or customer can be picked.
- Checks at publish: the types are named in English and Arabic, rates are
  positive, and receipt rules name real types.
- The same section works on the phone, the desktop and the form preview.

**Server**

- On submit, each line becomes a claim in the Expenses section, created only
  once even if the phone sends the form again.
- Editing a waiting line withdraws its claim and makes a new one. The old one
  stays in the history (the database already forbids changing a claim).
- Claims may name a customer (a new optional field; the job is already
  supported).
- Approving and rejecting several claims at once.
- **Months**: close, reopen (with a reason), and refusing new or changed lines in
  a closed month.
- The **Excel export**: a draft download, and a file saved when the month is
  closed.
- Publishing the form adds its missing expense types to the company's
  categories.

**Desktop app**

- Form builder: build and edit an expense lines section.
- **Expense review** screen: pick a month and see every employee's lines with
  their totals. Approve, correct or reject one line or many. Close or reopen the
  month. Download the Excel file.
- **My expenses** screen.

**Phone app**

- Filling the expense lines section offline, with receipt photos.
- **My expenses**: each line's status, and editing while it is waiting.
- A new phone release is needed. Older phones show "Update the app" for these
  forms and never fill them wrongly.

**AI tools (developer MCP server and Forms for AI)**

- The format guide, checks, preview and a worked example for an expense form,
  so an AI can build one from a conversation.

**Demo company and docs**

- The demo company gets an expense form and a month of lines.
- Docs: forms, expenses, and a short page for reviewers.
  (The reviewers' page is the help article `expense_review`, 2026-12-14.)

### Progress

**Step 1, server and form engine: built (2026-12-14), commit 15d55bf.** Migration
`0025_expense_lines`. How it differs from "What gets built" above:

- The lines are not a new section type. They are an ordinary **repeating
  section** plus a form action, `expense_lines`, that names its questions: the
  type (a dropdown, whose English labels are the categories), up to five amount
  questions (the first answered counts, so a typed amount and a km × rate
  calculation shown only for mileage both work), and optional date, receipts
  and note. "Receipt required for a type" is the receipts question's own
  "required when". So the phone, the desktop and the preview already fill it,
  and the form builder, the AI tools and older phones need nothing new to read
  it. Repeating sections and "required when" are already part of form format 1,
  so phones in use today can fill the form; only the phone's **My expenses**
  screen needs a new release. The "older phone shows Update the app" item below
  may therefore not be needed: to decide.
- A job or customer, optional per line (owner, 2026-12-14): two new question
  types, `job` and `customer` (schema version 2), that any company's form may
  include, and the action's optional `job` and `customer` settings name them. A
  picked job wins over the form's job and brings its customer unless a customer
  was picked too; nothing picked, the line takes the form's job and its
  customer. The desktop searches the company's lists; the phone offers the jobs
  and customers it holds (offline).
- Editing a waiting line is `POST /v1/expenses/{id}/revise` (withdraws the old
  claim, the new one names it and keeps its receipts). Deleting is the existing
  withdraw.
- Approve several and reject several: all or none, so a reviewer never wonders
  which went through.

Run: form engine, db, i18n and API unit tests; the db (511) and API (all,
including the new `expense-lines` suite) integration suites on a local
Postgres 16; migration 0025 down and up. Not checked: the Excel file opened in
real Excel (its parts are checked in the tests).

**Step 2, desktop: built (2026-12-14), commit a5b4b7f.**

- **Review by month** (HR → Claims → Months, for `expense.approve`): a year's
  months with what is waiting, approved and claimed; a month's page with totals
  by person and by type, the waiting lines grouped by person with tick boxes
  (one's own lines cannot be ticked), Approve selected (paid back directly or
  with the next pay run) and Reject selected (one reason), Download draft,
  Close the month (refused while anything waits), Reopen with a reason, and the
  Excel files kept at each close.
- **A claim's page:** the approver can approve a different amount, with a
  reason; the claimant can **Change** a waiting line (type, date, amount,
  description; the receipts stay), which opens the new version; both versions
  link to each other; the customer and the form it came from are shown.
- **My expenses** is the existing Claims list, scope "mine": each line's status
  shows there, and a line opens to Change it.
- **Form builder:** an **Actions** tab (staff) edits expense lines: the
  repeating section, the type question, up to five amount questions, date,
  receipts, note and the description in both languages, with a first guess
  from the section's questions, the expense types it will make, and the
  engine's own checks before saving. Other actions (made by the AI tools) are
  kept as they are.

Run: operations-dom (expenses), desktop (441) and i18n unit tests,
typechecks, lint. Not checked: a click-through in a real Tauri build, and the
Excel file in real Excel.

**Step 3, AI tools, phone and demo: built (2026-12-14), not committed.**

- **Form files carry actions:** `.integr8form` package format 2 puts the
  form's `expense_claim` and `expense_lines` actions in `form.json` (a file
  without actions is still written as format 1). Export takes them out, import
  keeps them on the new draft; `open_form` never travels (it names another
  form of the company). The shared library refuses a form with actions
  (`library_template_has_actions`).
- **Forms for AI and the developer server:** `check_form`, `check_package` and
  `save_package` take `actions` and check them as publishing does;
  `open_package` gives them back; the guide has an `actions` section, the
  interview asks whether the form makes expense claims, and `daily_expenses`
  is a worked example (the preview shows the form; actions are not previewed).
- **Phone, My expenses:** the recent claims show the form a line came from and
  an approved amount that differs; a waiting one opens **Change this expense**
  (category, date, amount, description; online only, through `revise`), and a
  changed claim's old version is left out of the list. Filling the form needed
  nothing new (a repeating section).
- **Demo company:** section `daily-expenses` (after HR) publishes the form,
  submits last month's lines for three engineers (the accountant approves most
  together, rejects one, corrects one amount, and closes the month) and this
  month's waiting lines, one changed by its engineer. Receipts are optional in
  the demo form, as the seeder cannot upload photos.

Run: form-package (84), forms-ai (201), dev-mcp (61), i18n (59), mobile (225)
unit tests; the API's form-package integration suite (23) on a local Postgres;
typechecks and lint of the changed packages; the demo seeder (`--only
hr,daily-expenses`) against a local database with a check of what it made. Not
checked: the phone screen on a real phone.

### Done when

- [ ] An AI builds an expense form through the developer MCP server, and staff
      can open and change it in the desktop builder. (Built: the tools, the
      example and the file format; to try with a real AI tool.)
- [ ] An employee fills several lines on the phone with no signal; they arrive
      as claims once it syncs.
- [x] The employee edits a waiting line; the claim is replaced and the old one
      kept in history. (Server, desktop and phone.)
- [ ] An accountant approves several lines at once, corrects one amount and
      rejects one; the employee sees each status. (Built on the desktop and the
      phone; to click through in real builds. The demo company has it.)
- [x] Nobody can approve their own lines.
- [x] Closing a month is refused while lines are waiting. Once closed, the month
      accepts no new or changed lines. Reopening asks for a reason. (Server and
      desktop.)
- [ ] The Excel file opens in Excel with correct totals, in English and Arabic
      names.
- [ ] Payslip payment and accounting entries work as they do for any claim.
- [ ] An older phone shows "Update the app" for the form.

---

## Order of work (suggested)

1. Part 2, server and form engine (the base for everything else): built
2. Part 2, desktop: builder, review screen, Excel export: built
3. Part 2, AI tools: built
4. Part 2, phone: built (My expenses; the demo company too)
5. Part 1, subscription plans (small, can be done any time): built
