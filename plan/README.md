# The plan

Where Integr8 Plus stands at **2.0.0** (2026-11-15) and what comes next. It
replaces the phase files written before 2.0.0 (P01–P41, in git history before
the 2.0.0 docs commit). What is built is described in [`docs/`](../docs/README.md);
this file holds only what is **not finished**: work in progress, the owner's
open decisions and steps, and the phases not started. Phase numbers carry on
from the old plan; P49 is the last used, so the next new phase is **P50**.

## What 2.0.0 is

Every module in [`docs/modules/`](../docs/modules/README.md) is built and runs
on one shared Postgres with every company separated by `tenant_id` and row-level
security. 2.0.0 restarted the database: 19 module migrations replace the 79 of
1.x, the tables that grow forever are split by year, query plans can be checked
at real sizes (`db:volume`, `db:plans`), and a company can be moved between
servers (`transfer`). All data before 2.0.0 was test data, so a 1.x database is
created again rather than upgraded.

## In progress

### A company's demo before publishing

Built 2026-12-30 on branch `feat/demo-mode` (migration 0031), as the owner approved
it: [docs/platform](../docs/platform/README.md#the-setup-phase-p46), "A demo
first", and `/edit-company`'s Go live. Left:

- [ ] The owner starts a demo in the staff app, signs in with the made-up accounts
      in the company's real desktop and phone apps, and ends it.
- [ ] A real `/edit-company` session through Go live, to the emailed invitations.

### P49 Monthly forms: one per person per month

[P49](./2.5.0/P49-monthly-forms.md): **built** 2026-12-16 on branch
`feat/p49-monthly-forms` with the owner's answers to D1–D8 (the phone included,
offline too). Left: the owner clicks through a monthly form in the desktop app and
on a phone, across a month's end. A form setting, "filled once per person per month": each
person has one sheet a month that they add to from the phone or the desktop, the
office reads it while the month runs, and it closes at the month's end through the
submit path, so form actions run once and `open_form` can point at it. Migration 0029. First use: a daily expense sheet for companies without HR or accounting.

### P42 Desktop only

[P42](./2.1.0/P42-desktop-only.md): companies and staff work only in the desktop
apps; `apps/web` is the public site. Built 2026-11-15 with the owner's six
decisions (D1–D6), migration 0020 and setup guide Stage 11 part AL. Left:

- [ ] The owner clicks through the staff app and a company's app in real Tauri
      builds on Windows (and macOS), and signs a new person in through an
      invitation.
- [ ] On the machine (was the old guide's Stage 11 part AL): delete the
      `PUBLIC_SIGNUP`, `BILLING_*` and `STRIPE_*` lines from `deploy/.env`, set
      `APP_RELEASES=github` with the releases token, update (setup guide Stage 10),
      install the new staff app, build each company's app before inviting.

### P43 Developer MCP server: company websites, and an installable program

[P43](./2.1.0/P43-dev-mcp-website-and-installer.md): built 2026-11-16 (decisions
D1–D4, migration 0021). The developer MCP server sets a test company up for its
website (key written to `.env.local`, switches, localhost link pattern), calls
`/v1/website` with the key (`call_website_api`), seeds shared documents, and ships
as an installable program (`integr8-dev-mcp`, unsigned). Left:

- [ ] The first release run builds it on every runner (only Linux x64 was built).
- [ ] Seeding a document printed from a submission, with the worker running.
- [ ] The owner, on Windows: download from the staff app, install, connect Claude
      Code, sign in, and run the website workflow from the website's repository.

### P47 The onboarding tool

[P47](./2.4.0/P47-onboarding-tool.md): **approved** 2026-12-15 (D1–D5 as
recommended), **built** the same day; waiting for a real run with Claude Code against a
running API. One command in Claude Code, `/onboard-company`, walks through
onboarding a company stage by stage with the developer MCP server, asking before
each step; a window in the browser shows the stages, takes the answers and
previews the company. It ends with the hand-over (apps, then Publish in the staff
app, which the tool never does).

### P48 Each company pays for its own storage

[P48](./2.4.0/P48-company-storage-costs.md): **approved and built** 2026-12-15 (D1–D6
as recommended; migration 0028; branch `claude/busy-pascal-zwjt7k`). Not yet tried on
real R2. By default a company's files stay in Integr8's Cloudflare
account (its own bucket, as today) and Integr8 charges each company what its bucket
costs, from a monthly statement. On request, staff switch one company to its own
Cloudflare account: its key sealed on the server, files copied across in the
background, checked every night, and switched back the same way.

### P46 Setup phase

[P46](./2.1.0/P46-setup-phase.md): approved and built 2026-12-10 (migration 0024, branch `feat/setup-phase`). The developer MCP
server sets up a **real** company (create, brand, company data, modules, roles,
forms, pending members) while it is **in setup**; staff **publish** it from the
staff app, which invites the members and ends the server's access; staff can
reopen setup for a limited time with a reason (setup routes only). Left:

- [ ] Run migration 0024 down and up, and the db and API integration suites, on a disposable Postgres.
- [ ] Staff app: onboard, publish, reopen and close clicked through.
- [ ] The developer MCP server onboards a company end to end on a local API.

### P44 Test twins

[P44](./2.1.0/P44-test-twin.md): built 2026-11-20 (option A). Staff make a
real company's **test twin** from the staff app: a new test company with its
setup (settings, branding, modules, roles, job types, forms, PDF templates) and
none of its business, so the developer MCP server can build for a real company
without reaching it. Left:

- [ ] Run its integration suite against a disposable Postgres.
- [ ] Make a twin in the staff app, build in it with the developer MCP server,
      copy a form back.
- [x] The owner's decisions D1–D5 (answered 2026-12-14, in the phase file), built
      the same day: **Copy the chart of accounts too** at copy time (D1), a
      made-up person per company role (D2), and **Send the setup back** on the
      twin's page (D5, adds and updates, forms as drafts).

### P45 Company installers and phone apps in the company's own stores

Built 2026-11-26 (branch `feat/remove-marketing-pages`, migration 0023), as the
owner chose it after the public download page was removed: staff see a company's
installers on its page (**Installers**, download or copy a link); each company's
phone app is either an **APK sent by Integr8** or published in **the company's
own Google Play and App Store accounts** (decisions: the store keys live in Expo
per app; package names stay `com.integr8.plus.<slug>`; Expo stays Integr8's; a
per-company Play track starting on internal testing; a staff button makes the
**store reviewer account**, an engineer with one sample job that holds no seat).
How it works: [platform](../docs/platform/README.md#a-companys-apps-p45),
[deployment](../docs/deployment/README.md#the-app-stores-0023). Left:

- [ ] A real store company end to end: its accounts and listings, its keys in
      Expo (`eas credentials`), a build that submits, Google's and Apple's review
      with the reviewer account (setup guide Stage 8). Not run here: a real
      submission, the workflow itself, a real phone build.
- [ ] Look at the two new panels in the real staff app.
- [x] The reviewer's address is `store-reviewer+<slug>@integr8-media.com`: no
      mailbox is needed (owner, 2026-12-14).

### P40 Form actions

From change request [CR-0001](./requests/CR-0001-form-actions.md): a form makes
expense claims from its answers and opens a follow-up form; the accountant
corrects amounts. How it works: [form actions](../docs/form-engine/README.md#form-actions).

**Built (server):** actions on form versions, checks, running them on submit from
both submit paths, results and **Make it now**, follow-ups as linked drafts listed on
the job (a reminder, never a block), `approvedAmount` with a note on every claim, the
claim's submission for deciders.

**Not built:**

- [x] The builder's Actions tab for a single expense claim and for a follow-up
      form (2026-12-14; expense lines earlier the same day). Conditions (`when`)
      are still written with the AI tools and kept by the tab.
- [x] The screens that show a submission's actions and next forms (desktop,
      2026-12-15, branch `claude/submission-actions`): **What this form did** on
      a sent submission's page, with **Make it now**.
- [x] The phone's next forms (2026-12-14): a sent form that opens next forms
      stays open and lists them once a sync brings them. No "Update the app" gate
      is needed: an older phone still sees the next form on the job's list.
- [x] Forms for AI: the format guide, checks and examples for actions
      (2026-12-14, commit d7b9f75).
- [x] Actions in `.integr8form` files, export and import (2026-12-14), and the
      category choice when a form names one the company lacks (decision 4,
      built 2026-12-14 in the builder's Changes tab and publish dialog).
- [ ] The demo seeder's trip form (left for later: no demo company for now, the owner's
      choice of 2026-12-14).
- [ ] The test-company evidence run with the developer MCP server.

**The owner's decisions (answered 2026-12-14).**

| #   | Question                                                                  | Owner's answer                                                   | To build                                                               |
| --- | ------------------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------- |
| 1   | Do claims made by a form wait for approval?                               | Always wait; the accountant corrects the amount at approval      | Nothing (built so)                                                     |
| 2   | Where does the rate per kilometre live?                                   | **In the company's settings**, one rate every form uses          | Built 2026-12-14: Company settings' rate, read as `km_rate` (0027)     |
| 3   | Must a required follow-up form be submitted before the job can complete?  | **No, a reminder only**                                          | Built 2026-12-14: it joins the job's forms as optional, listed to fill |
| 4   | How is a claim category matched when a form file goes to another company? | By name; when missing, staff choose to create it or pick another | Built 2026-12-14: Create or Use this one, in Changes and publishing    |
| 5   | Does the approved-amount correction apply to every claim?                 | Yes, every claim                                                 | Nothing (built so)                                                     |
| 6   | Should a submission be refused when a claim cannot be made?               | No: the office is told and can make it with one button           | Nothing (built so)                                                     |

### Tooling runs still to do

- [ ] **Forms for AI preview window**: a run from a real AI tool; the PDF frame in
      Edge, Firefox and Safari; the macOS and Linux builds' asset check (next
      release run).
- [ ] **Developer MCP server and test companies**: run the new integration suites
      against Postgres, and a run against a real API.
- [ ] **Database restructure**: the owner's run on the Proxmox test machine (below).

### Sign-in

- [ ] The test-box run of the self-hosted Auth container end to end.
- [ ] The demo seeder against the real Auth container (only the test fake so far).
- [ ] Accepting an invitation inside the desktop or phone app (the email link
      opens the public site's page, which then sends the person to the apps).

## Owner steps

For 2.0.0, on each machine (setup guide Stage 11, "Start fresh on the machine"):

- [ ] `down -v`, `up -d --build`, create the super admins again, onboard or seed
      the companies again, delete the old companies' R2 buckets.
- [ ] On the Proxmox test machine (setup guide Stage 12): `db:volume` at scale 1, click through the app,
      `db:plans`, and one `transfer export`/`import` between two machines (checks
      the real Auth import of password hashes).

Still open from earlier releases:

- [ ] The guide on GitHub Pages: Settings → Pages → Source "GitHub Actions"; the
      `GUIDE_USERNAME` and `GUIDE_PASSWORD` secrets; once this reaches `main`, run
      "Setup guide on Pages" ([deployment](../docs/deployment/README.md)).
- [ ] Run `sh deploy/vps/check-env.sh` and replace every value it names.
- [ ] `INTEGR8_PLATFORM_PASSWORD` and `DATABASE_URL_PLATFORM` in `deploy/.env`; the
      Caddyfile blocks; the heartbeat monitor and `HEALTH_PING_URL`, then delete
      the public uptime monitor; `CLOUDFLARE_API_TOKEN`; `HR_DATA_KEY`.
- [ ] Watch Sentry's CSP reports for about two weeks, then enforce the policy.
- [ ] The Tauri updater key secrets (does anyone hold the key for
      `updater.key.pub`?) and `GITHUB_RELEASES_REPOSITORY`; reinstall every desktop
      app once.
- [ ] The off-machine backup (R2 bucket, rclone remotes, `BACKUP_REMOTE`) and a
      `restore-drill.sh` run.
- [ ] The `R2_TEST_*` repository secrets (a separate Cloudflare account), so CI
      proves R2.
- [ ] Firebase and the EAS variables `GOOGLE_SERVICES_JSON`,
      `EXPO_PUBLIC_SENTRY_DSN`, `EXPO_PUBLIC_AUTH_VERIFICATION_KEYS` per
      environment.
- [ ] A new `GITHUB_BUILD_TOKEN` (Actions: read and write) for the private
      repository, and `GITHUB_RELEASES_TOKEN` for `/download` and desktop updates.
- [ ] Check "Preview as PDF" and pdf.js in the real Tauri app on Windows and
      macOS; the desktop shell's file links in a real build.
- [ ] Forms for AI on a real machine: the installer's set-up for Claude Desktop,
      Cursor, VS Code and Windsurf; the first Windows and macOS executables from a
      release run (the `macos-15-intel` runner label is unverified).
- [ ] The real Resend path with PDF attachments.
- [ ] A lawyer reviews `/legal/*` and fills `LEGAL_OPERATOR`
      ([docs/legal/](../docs/legal/README.md)).
- [ ] An accountant signs off the payroll figures and year rule, the invoice
      rounding rule, and the e-invoicing set-up.
- [x] Review the accountant role's permissions (`permissions.table.md`): keep
      them, and **add `ledger.unlock`** (owner, 2026-12-14; built the same day).
- [ ] Code signing, only if certificates are bought (Windows: a token or cloud
      signing; Azure may not accept Egypt).
- [ ] Reserve the company slug `staff`; check each company's Seats field.

## Not started

| Phase | What                                              | Parts that already exist                                      |
| ----- | ------------------------------------------------- | ------------------------------------------------------------- |
| P20   | Packaging, signing and release                    | Release workflows; unsigned installers; desktop self-update   |
| P21   | First customer onboarding                         | The onboarding flow and the demo seeder                       |
| P28   | Reporting and dashboards                          | CSV exports, CRM and ledger reports, the deadline report      |
| P29   | Customer notifications                            | Branded business PDFs, emailing documents                     |
| P30   | AI form generation in the product                 | Forms for AI does it outside the product                      |
| P31   | Meetings and calendar sync                        | —                                                             |
| P33   | Public API, webhooks and integrations             | Website keys and `/v1/website`                                |
| P34   | Enterprise access and security review             | Company roles, audit logs, per-company export                 |
| P35   | A dedicated database per company (a premium tier) | `getTenantDataSource` is the seam; `transfer` moves a company |

Also known and not built: ETA production use (a hardware signer, live PreProd
validation), a job-report button on the phone, a Paymob billing adapter, Forms
for AI's own update check in a private repository, and removing the 1.x
idempotency fingerprint. Candidate features not yet approved are listed in
[`new-idea.md`](../new-idea.md).

## Writing a phase

A phase is a file `plan/<version>/P<nn>-<slug>.md` with: **Goal**; **Scope** (in
and out); **Where things stand** (with evidence); **Design** by area;
**Decisions for the owner** (each a question with options and one
recommendation); **Tasks** in commit order (`feat(db)` → `feat(api)` →
`feat(desktop)` (`feat(web)` only for the public site) → `feat(mobile)` → `feat(forms-ai)` → `docs`);
**Exit criteria**, each testable; and a status: `PROPOSED — waiting for the
owner`, `IN PROGRESS`, `BLOCKED` (with the reason) or `COMPLETED — YYYY-MM-DD`.
Add it to this file. A phase is complete when every exit criterion is verifiably
true; then tick them, set the status, update this file and commit as
`docs(plan): complete P<nn> — …`. Change requests are planned the same way
([planning-a-change-request.md](../docs/contributing/planning-a-change-request.md)).
