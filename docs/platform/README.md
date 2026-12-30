# The staff dashboard (the staff desktop app)

Everything Integr8 staff do (onboard, support, suspend, close a company; plans,
flags, templates, releases) is a route under `/v1/platform` and a screen in the
**staff desktop app**, which wears the Integr8 Media look (P42: there is no web
dashboard any more). Staff also work **inside** a company from it, through an
audited impersonation grant, mainly to build forms and set branding; **Back to
the dashboard** on the banner ends the grant. See
[apps/](../apps/README.md#the-desktop-app-the-office-and-the-staff-app-p42).

```
apps/api/src/routes/v1/platform      auth, companies, lifecycle, impersonation, audit, settings,
                                     templates, template-packages, support, staff, storage,
                                     health, ai, website-keys, downloads
apps/api/src/platform                onboarding, app builds, app releases, the invitation gate,
                                     export, purge, admin-cli
apps/desktop/src/features/platform   the staff session (memory only), frame, sign-in and screens:
                                     companies, company, storage, plans, audit, flags,
                                     announcements, templates, releases, health, staff, downloads
```

## Signing in

A platform session is not a company session: its own table
(`platform_sessions`), token type (`platform`) and limits. Staff accounts live in
`platform_users` (scrypt password and an always-required six-digit authenticator
code, its secret sealed with `PLATFORM_SECRET_KEY`; rotating that key makes every
second factor unreadable). Access tokens last 5 minutes, sessions at most 8
hours; lockout after 5 failures. A wrong password, a wrong code and an unknown
address get the same answer. A platform token cannot reach a company route at
all. The staff app keeps the session in memory only (the owner's decision D2):
staff sign in each time it starts, and closing it ends the session.

**A session limited to test companies.** `POST /v1/platform/auth/sign-in` with
`scope: "test_companies"` (the developer MCP server's terminal login; the
dashboard never asks for it) ends 8 hours after sign-in whatever happens, may
call only routes listing `test_companies` in `platformScopes` (me, sign-out, the
companies list of test companies, one company's page, impersonation, a test
company's outbox and audit lines, the staff downloads list, and for a company's
website (P43) its website keys, the `documents` and `website_*` flags only, and
only `websiteUrl` and `documentLinkPattern` in its settings; pinned by
`session-scope.test.ts`), is refused
for any company that is not a test company, starts impersonation only with a
reason beginning `Developer MCP:`, and gets 403 `session_scope` elsewhere,
audited as `platform.session_scope_refused`. New platform routes are closed to it
unless they list the scope. **Acting as a test company it stays there**: its
grant is marked `from_limited_session` (and its tokens carry `imp.lim`), and
the company routes that reach other companies, marked `crossTenant` (the form
copy targets, copying a form to another company, saving a library template;
pinned in `session-scope.test.ts`), refuse it with the same 403 `session_scope`
and audit line. The grant itself is read on every request, so the limit holds
whatever the token says.

## Staff

The **Staff** page lists everyone who can sign in; only a **staff manager** (an
account made with the terminal command) changes it: add somebody (a generated
password and authenticator secret shown once), give new credentials, remove
(deactivated, not deleted; sessions and impersonations end). Terminal accounts
are never changed from the dashboard.

```bash
docker compose -f deploy/compose.yml --env-file deploy/.env run --rm api \
  node dist/platform/admin-cli.js create|remove|list|user-password|hr-reseal …
```

Only staff managers manage website keys. Reserve the company slug `staff`.

## Onboarding a company

`POST /v1/platform/companies` makes a usable company in one action: the company
(plan, optional seat count that replaces the plan's, modules, tabs, which apps
— desktop, phone — show the assistant, test or not), the
owner's invitation and its R2 bucket. The first parts are one transaction; the
bucket comes last and, if it fails, the media maintenance provisions it later.
New companies start active on their plan, on `Africa/Cairo`, Sunday to Thursday,
with **no job types** (2026-12-19): they are made while the company is set up (the
staff app's Job types, or `/onboard-company`), unless the request's `jobTypes` names
some. The demo seeder passes its own five.

**An invitation waits for the company's own desktop app** (P42, D6): the office
works in it and nowhere else. Until the company's apps are switched on and a
desktop release exists for its slug, the owner's invitation is not emailed, no
link is handed back, and resending it (from the company page, or from inside the
company's People screen) is refused with 409 `company_app_not_built` (503
`releases_unavailable` when GitHub cannot be asked). The company page says which
it is (`companyApp`). A test company is never held, and neither is a deployment
with `APP_RELEASES=off` (development only). So the order is: onboard, build the
forms and the look, **Build apps**, wait for the release, then **Publish** (P46,
below), which sends the invitations held while the company was in setup. Resending
makes a fresh link and the old one stops working.

### The setup phase (P46)

Every company onboarded from the staff app (or by the developer MCP server)
starts **in setup** (`tenants.phase = 'setup'`, migration 0024); every company
that existed before 0024 started **published**. While a company is in setup:

- the developer MCP server's limited staff session may reach it like a test
  company: create it (`POST /v1/platform/companies` is open to that session),
  choose its tabs and modules, its website and assistant switches, act as the
  company for branding, roles, job types and forms, and add its people;
- its invitations are **held**: made, but neither emailed nor linked (the
  invite and resend answers say `held: true`), and the staff resend is refused
  with 409 `company_in_setup`, so nobody signs in to an unfinished company; the
  company's desktop app is not needed yet.

**Publish** (company page → Setup, `POST /v1/platform/companies/{id}/publish`,
full staff session only, an optional note) needs the company's own desktop app
(409 `company_app_not_built`), issues every held invitation again with a fresh
seven-day link and emails it, and ends the developer server's access at once,
including a grant it already holds (the API checks the company's phase on every
request). It is written to the platform audit log and the company's own
(`tenant.published`). A test company is never published (409
`test_company_never_published`).

**Reopen setup** (`POST …/setup/reopen`, a reason of at least 10 characters, 1
to 24 hours, 8 by default) lets the developer server back into a published
company until `setup_open_until`, but only on the setup routes pinned in
`REOPEN_ROUTES` (`apps/api/src/platform/setup-phase.ts`): company settings and
branding (with picture uploads), roles, job types, qualification types,
deadline rules, forms and PDF templates; on the staff side
`REOPEN_PLATFORM_ROUTES`: reading the company, acting as it, its modules, tabs
and assistant switches (not its website keys). Never customers, jobs, submissions, members, documents, money, stock,
assets, HR or the audit log (403 `session_scope`). **Close setup now**
(`POST …/setup/close`) ends it early. Both are audited in both logs
(`tenant.setup_reopened`, `tenant.setup_closed`). The company directory shows
`phase`, `publishedAt` and `setupOpenUntil`.

**A demo first** (0031, 2026-12-30, the owner's decision): a company in setup may
be shown to its people before anybody real is invited.
`setup → demo → setup → published`. `apps/api/src/platform/demo.ts`.

- **Start** (company page → Demo, full staff session only): the last day (at most
  180 days away) and the roles to show, built-in ones and the company's own; an
  owner is always made. It needs the company's own desktop app (409
  `company_app_not_built`), since the demo runs in the company's real apps. Each
  made-up person gets an address such as `engineer@<short name>.example.com` and a
  password shown once; **New password** makes another. The owner's email may be
  left out when onboarding; `ownerInvitation` is then null.
- **While it runs:** no email leaves (kept as a test company's is); inviting
  people and sending to the Tax Authority are refused (409 `company_in_demo`); no
  seat is used, its days are not in the storage statements and it is left out of
  the totals; both apps carry a banner that cannot be closed (one of the
  `announcements` of `GET /v1/me`, so apps already built show it). The developer
  server reaches its setup only, as for a live company. After the last day the
  company is read-only (402 `demo_over`) until staff extend it; nothing is
  deleted by itself.
- **End** (`POST …/demo/end` with the short name typed, `confirmSlug`): in one
  transaction the company's records go back exactly to what they were when the
  demo started, number counters included, and the setup stays as it is **now**
  (settings, look, modules, roles, job types, forms, PDF templates, and what the
  demo's owner changed there). Then the made-up accounts and the demo's files are
  deleted, and every device is signed out; the worker finishes what could not be
  deleted at once. `GET …/demo` counts what would go. It cannot be undone.
- **Publish** afterwards needs an owner (409 `no_owner_added`). This is the one
  case where the developer server may publish, and end a demo: `/edit-company`'s
  **Go live** (`go_live`), confirmed by the person in the window.

Platform audit lines: `tenant.demo_started`, `demo_extended`,
`demo_password_set`, `demo_ended`.

**Live** (2026-12-16, the owner's decision, for `/edit-company`): a published
company that is not reopened is still reached by the developer server, on the
same setup routes as a reopen and with no time limit (`setupReach` answers
`live`), plus its claim categories and website-access switches. Never its
people: the company page answers that session with no invitations, owners or
store reviewer, only `roleCounts` (active people per role). Never its website
keys, app builds or business records. A deleted company is out of reach.

Also on the company page: modules and tabs, branding is set from the desktop app
(staff, acting as the company), the document link pattern, "Show the company name
beside the logo", website keys, the AI policy and members' shares, seats,
plan, suspension, export and closing, and **Build apps for this company**
([deployment/](../deployment/README.md#company-apps)).

## Test companies

A company is a test company from creation or never: `tenants.is_test` is written
by the insert and a trigger refuses any change. The demo seeder and `db:volume`
always make test companies; the onboarding form has a **Test company** switch.

| Area            | For a test company                                                                           |
| --------------- | -------------------------------------------------------------------------------------------- |
| Dashboard       | A **Test** badge; the list filters all, real or test (`?test=`)                              |
| Billing         | Left out of billing, lapsed trials, dunning and storage overage                              |
| Totals          | Left out of the platform totals (still in the storage cost projection: Cloudflare bills it)  |
| Email and push  | Never sent: kept in `test_outbox` for 7 days (`GET /v1/platform/companies/{id}/test-outbox`) |
| Company apps    | Refused (409 `test_company_no_apps`)                                                         |
| Everything else | Unchanged: limits, modules, export, close and purge work as for any company                  |

`GET /v1/platform/companies/{id}/test-audit` reads a test company's audit log, so
the developer tool can read back what a call changed.

### Test twins (P44)

To build for a real company with the developer MCP server, staff make its **test
twin** from the company page (**Test twin**, a reason required):
`POST /v1/platform/companies/{id}/test-twin` creates a new test company,
`<slug>-twin` (then `-twin-2`, …), with the real company's **setup** and none of
its business. A full staff session only: a session limited to test companies is
refused (403 `session_scope`), because the twin is read from a real company.
Everything an AI tool reads goes to its model provider, which is why the tool
never reaches the real company itself.

| Copied                                                                                                                                                                                                 | Never copied                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Settings and branding (logo and app icon copied), modules, hidden tabs, company roles, qualification types, job types with their forms and required qualifications, deadline rules, expense categories | People, customers, sites, jobs, submissions, documents, stock, money, journals, HR, payroll, contracts, website keys, the website address and link pattern, e-invoicing settings, sign-in accounts |
| When staff tick **Copy the chart of accounts too** (`chartOfAccounts`): the ledger's accounts (archived ones archived), its start date, fiscal year and switches, and each expense category's account  | Without the tick: the ledger (expense categories arrive without accounts)                                                                                                                          |
| Every form not archived: its last published version published again (version 1 in the twin), its draft kept as a draft, form actions pointed at the twin's forms; its PDF templates and pictures       | An `open_form` action whose form is archived (left out, counted in `droppedActions`)                                                                                                               |

The twin gets one made-up active member per built-in role
(`<role>@<slug>.test-twin.example.com`) and one per company role, holding it
(`<role name>-<n>@<slug>.test-twin.example.com`, `companyRole` in the answer),
none with a sign-in account, so the developer MCP server can act as each; its apps are off and the assistant is off. The platform
audit log (`tenant.test_twin_made`, with the reason) and the real company's own
audit log both record it.

What is built in the twin goes back in one step (the owner's decision D5): open
the twin's page in the staff app, **Send the setup back**. It first shows what
would change in the real company (`GET
/v1/platform/companies/{twinId}/test-twin/send-back`), then sends it with a
reason (`POST`, full staff session only, audited in the platform log and both
companies' logs as `tenant.test_twin_sent_back`). The real company is found from
the twin's own audit log (`tenant.test_twin_filled`); any other company answers
409 `not_a_twin`. It **adds and updates, never removes**:

- settings and branding (a changed logo or icon copied), never the currency,
  website settings or e-invoicing; modules as they are in the twin;
- company roles by name (one whose base role differs is left, `skipped`);
  qualification types and expense categories by name, added; job types by code,
  added or updated; deadline rules replaced when they differ; ledger accounts by
  code, added, only when both companies have a ledger;
- forms by title, **as drafts, never published**: a form the company has gets a
  new draft (replacing its draft), a new one is created; "open the next form"
  steps point at the company's forms of the same titles; PDF templates whose name
  the form lacks are added with their pictures.

A single form can still go back on its own with **Copy to another company**. A
twin is closed like any company (suspend, export, close). If storage could not
take the pictures, the twin is made without its logo, app icon and PDF templates,
and the answer's `storageProblem` says why.

## Plans and billing

`plan_allowances` (dashboard → Plans): one row per plan with its name in English
and Arabic, storage, seats, submissions a month, overage policy, warning
threshold, retention, price and the assistant policy. Four plans came with the
product (trial, starter, standard, enterprise). Since migration 0026 staff
**add** plans (`POST /v1/platform/plans`; the key is made from the English name,
or given to match another server, and never changes; the assistant policy starts
off), **rename** any plan (`PATCH /v1/platform/plans/{plan}` with `name`), and
**delete** one only while no company has ever been on it
(`DELETE /v1/platform/plans/{plan}`: 409 `plan_built_in` for the four, 409
`plan_used` once any company or subscription has taken it, even after moving
off). Each is in the staff audit log (`plan.created`, `plan.renamed`,
`plan.deleted`). Onboarding and the company page list every plan; an unknown key
is 422 `unknown_plan`. A company moved with `transfer` keeps its plan's key, so
the target server needs a plan with that key first. Three limits are enforced
by the API at the moment something is taken:

| Limit       | Refused when                                             | Error                          |
| ----------- | -------------------------------------------------------- | ------------------------------ |
| Seats       | inviting, accepting an invitation, re-activating someone | 409 `seat_limit_reached`       |
| Submissions | starting and submitting (a correction never counts)      | 409 `submission_limit_reached` |
| Storage     | requesting an upload, on a `block` plan                  | 409 `storage_quota_exceeded`   |

Integr8 invoices every company directly (P42: self-serve sign-up, Stripe,
checkout, the card portal, webhooks and dunning were removed, with their tables,
in migration 0020). Staff set the plan on the company page; the company's
Billing screen in its desktop app shows the plan, its limits and usage, and how
to reach Integr8. A Paymob adapter, if it comes, would be new work.

**File storage (P48).** Each company is charged its own bucket's cost: the
staff app's Storage page has the month's statements for every company (with the
exchange rate per currency and a CSV download), Cloudflare's rates from a month
on, and any company whose own storage account stopped working. Each plan has a
**storage margin** (percent on top of the cost, 0 by default, from the next
statement on). The company page's **File storage** panel shows the company's
month so far and its statements, and moves it to its own Cloudflare account when
it asks (instruction sheet with the bucket name and CORS policy, the key checked
first, progress while files move), replaces its key, checks it, or moves it back.
Details: `docs/media/README.md`.

## Support

Impersonation (full access as a chosen person, a reason of at least ten
characters, audited in the company's and the platform's logs before the grant
exists, re-checked on every request, a banner in every app); recent failures;
unlocking accounts; unsticking a phone's sync; releases in the field (which app
versions are in use); announcements (banners in every app, including the phone);
health (scheduled task runs, the heartbeat).

## Suspending

Every request from the company is refused, reads included: 423 with the reason
shown to its people. Checked after authentication and cached 30 seconds per
process.

## Closing a company

```
export ──▶ schedule (suspends now) ──▶ 7 days, cancel any time ──▶ purge
```

- **Export first, enforced by the database** (`tenant_deletions.export_id` not
  null): the same export a company asking for its data gets, one gzipped JSON
  file kept in a platform bucket. `EXPORTED_TABLES` and `NOT_EXPORTED_TABLES`
  (`packages/db/src/repositories/tenant-data-export.ts`) decide every company
  table, with a reason for each left out; `WITHHELD_COLUMNS` keeps sealed values
  and secrets out. A new table in neither list fails to compile.
- **`purge_tenant()`** (security definer) refuses anything not scheduled and due,
  then empties every table whose `tenant_id` references `tenants` with triggers
  and foreign keys suspended. Safe only while no other table points into that
  set; `tenant-purge.integration.test.ts` checks it. The bucket is emptied
  first, then the rows; Auth accounts belonging to no other company go too. The
  platform audit log, exports and deletions keep their rows.
- One company that cannot be purged does not hold up the others.

Moving a company to another server is a separate staff command
([database/](../database/README.md#moving-a-company-between-servers)).

## The audit logs

`audit_log` (each company's, readable by its owners and admins) and
`platform_audit_log` (Integr8's, outliving companies) are append-only for every
role, the schema owner included, and both are split by year.

## The template library

Built-in form templates are code (`pnpm --filter @integr8/db db:templates`
syncs them); staff-made ones are saved from a company's form or imported from a
`.integr8form` file on the **Templates** page, with their PDF templates and
pictures. The library is for Integr8 staff only: a company's own
people never see it (`GET /v1/form-templates` needs the staff-only `form.manage`,
so only staff acting as a company list, preview or start from a template). See [form-engine/](../form-engine/README.md#the-builder).

## Downloads

**Downloads** in the staff app lists the staff desktop app and Integr8 Forms for
AI from `GET /v1/platform/downloads`, which reads the GitHub releases
(`APP_RELEASES=github`, `GITHUB_RELEASES_REPOSITORY`, and `GITHUB_RELEASES_TOKEN`
since the repository is private) through `@integr8/releases`, the same lookup the
public site's update feed uses. A company's own installers are listed only to
somebody who has just accepted an invitation to it (the invitation page, from
`POST /v1/invitations/accept`'s `apps`), and to staff on the company's page;
there is no public download page.

## A company's apps (P45)

On a company's page (not for test companies, which have no apps):

- **Installers** (`GET /v1/platform/companies/{id}/apps`): the company's newest
  desktop installers and phone APK, each with **Download** and **Copy link**, for
  sending to the company. Full staff sessions only.
- **Phone app distribution** (`PATCH …/settings`: `phoneDistribution`,
  `playTrack`, `appStoreId`; migration 0023): an **APK sent by Integr8** (the
  default), or **the company's own Google Play and App Store accounts**, which
  the release pipeline then submits to (`build-company-apps.yml` reads it from
  the public brand answer's `storeLinks` and `/v1/build/companies`). A store
  company's phone app opens its store page on Update. The steps for a company's
  stores are the setup guide's Stage 8 and [deployment](../deployment/README.md#the-app-stores-0023).
- **Store reviewer account** (`POST` and `DELETE …/store-reviewer`): an engineer
  `store-reviewer+<slug>@integr8-media.com` with one made-up customer, site and
  job, for the stores' "App access" forms. The password is shown once; making it
  again gives a new password and signs the account out. It holds no seat
  (`tenant_users.store_reviewer`, left out of `countActive` and the directory's
  counts), only one per company, and its role cannot be changed (409
  `store_reviewer_role_fixed`); the company's People screen labels it. Removing
  it keeps the sample customer and job as the company's records. Recorded in the
  platform audit log and the company's own.
