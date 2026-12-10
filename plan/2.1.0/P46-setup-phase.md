# P46 — Setup phase: the developer MCP server sets up a real company until it is published

**Status:** IN PROGRESS — approved by the owner 2026-12-10 (D1–D7 as written); built 2026-12-10 on branch `feat/setup-phase` (from `main`), the integration run and a click-through are still to do

## Goal

Let the developer MCP server (`apps/dev-mcp`) do a real company's **onboarding**
with the person: create the company, its brand, its company data, modules and
tabs, roles, job types and forms with their PDF templates, and its members. It
does that only while the company is **in setup**. When staff **publish** the
company from the staff app, the server loses access, and the members are invited.

This lifts the rule of P38/P44 that the server never reaches a real company, but
only for companies with no live business yet (or, after a reopen, only for setup
routes, see D3). Everything an AI tool reads still goes to its model provider, so
business records stay out of reach at all times.

## Decisions

- **D1 (owner, 2026-12-10): access follows the company's phase.** A company is
  `setup` or `published`. The limited staff session (`scope: test_companies`,
  renamed in code to `setup_and_test`, see Build) may act on test companies, as
  today, and on real companies **in setup**. Publishing is a staff-app action
  (full session only, reason optional, audited); from that moment the limited
  session gets 403 `session_scope` on that company like any other real company.
- **D2 (owner, 2026-12-10): members are invited on publish.** During setup the
  server adds members (name, email, role, branch, phone) with **no sign-in
  account and no email**. Publishing sends every pending member their invitation
  at once (the existing invitation flow, P42 D6: the company's desktop app must be
  built, so publish refuses with 409 `company_app_not_built` until it is, unless
  `APP_RELEASES=off`). People choose their own passwords; the server never sees,
  sets or sends one.
- **D3 (owner, 2026-12-10): staff can reopen setup with a reason.** From the
  staff app, full session only, a reason required, audited in the platform log
  and the company's own log, for a limited time (proposed **8 hours**, the same
  as a limited session; ends early with **Close setup**). A reopened company has
  business data, so during a reopen the limited session may use only the
  **setup routes** (list below) and never routes that read customers, sites,
  jobs, submissions, money, stock, assets, HR, payroll, documents or the audit
  log. Members already invited stay as they are; members added during a reopen
  are invited when it closes.

## Built (2026-12-10)

Where the build differs from the plan below, this list is right:

- Migration **0024_setup_phase**: `tenants.phase` (default `published`; test
  companies `setup`), `published_at`, `setup_open_until`, with checks that a
  test company is never published and only a published company is reopened. No
  `pending_invite` column and no `impersonation_grants.setup_only`: held members
  are ordinary invitations, and the reach is checked on every request from the
  company's phase (`apps/api/src/platform/setup-phase.ts`, `setupReach`), so
  publishing ends a grant already held.
- The limited session keeps its name `test_companies` (renaming it would sign
  out every installed developer program); its reach grew instead.
- Members are invitations: the company's own invite and resend routes hold them
  (`held: true`) while the company is in setup, the staff resend is refused (409
  `company_in_setup`), and publishing reissues and emails each. No separate
  pending-member routes. During a reopen members are not a setup route (the
  plan's "invited when it closes" was dropped: a reopen ends by time with no
  event to send from); staff invite from the company page as usual.
- During a reopen the open company routes are an explicit list
  (`REOPEN_ROUTES`), not a rule on permissions: `form.read` also opens
  submissions and `qualification.read` people's certificates.
- Developer server tools: `create_company`, `set_company_setup` (tabs, modules,
  website, assistant), `add_member`, `get_setup_checklist`; `list_test_companies`
  and `use_company` now list and choose companies in setup too, marked REAL.
  Branding, roles, job types and forms go through `call_api` as "company" and
  `import_form_package`.
- Staff app: a **Setup** panel on the company page (Publish with a note; Reopen
  setup with a reason and hours; Close setup now). Strings `platform.setup.*`.

## Decisions D4–D7 (approved by the owner as proposed, 2026-12-10)

- **D4 Existing real companies** start `published` (the migration sets every
  current non-test company to `published`), so nothing that exists today
  becomes reachable.
- **D5 New companies from the staff app** start `setup` too, so staff can hand
  any new company to the developer server; publishing is then the last step of
  onboarding for every company. (Alternative: only companies the server
  creates start in setup.)
- **D6 Creating a company** from the server needs a stated reason and, on
  production, the person's confirmation in chat before the call (server
  instructions), like every other production write.
- **D7 Test companies** keep working as today and are never "published".

## Setup routes (what the limited session may do on a real company in setup)

Platform routes (staff, already exist unless marked new):

- `POST /v1/platform/companies` (create; the new company starts in setup).
- `GET /v1/platform/companies`, `GET …/:tenantId` (only test companies and
  companies in setup are listed to the limited session).
- `PATCH …/:tenantId/settings`, `PUT …/:tenantId/tabs`, `PATCH …/plan`
  (modules and limits), branding and its pictures, document design,
  `website_*` access (P43 routes).
- Forms: create, edit, publish, import a `.integr8form`, PDF templates.
- **new** `POST …/:tenantId/setup/members` (add / edit / remove a pending
  member, no sign-in, no email).

Company routes, through an impersonation grant marked `setup` (the grant
carries the phase; the API refuses a company route that is not on the setup list
for such a grant): company settings, roles, job types, qualification types,
deadline rules, expense categories, branches, forms. Pinned in
`session-scope.test.ts` like the P43 list.

Never open to the limited session: suspend, reactivate, delete or purge,
transfer, test twin, publish and reopen, app builds, store reviewer,
impersonating a named person to act as them, and any business data route.

## Build

1. **`feat(db)`**, migration **0024_setup_phase**: `tenants.phase`
   (`setup` | `published`, not null, existing non-test companies `published`,
   test companies `setup` and fixed), `tenants.setup_reopened_until`,
   `tenants.published_at`; `tenant_users.pending_invite` (a member with no
   account yet); `impersonation_grants.setup_only`. Down migration drops them.
2. **`feat(core)`**: the phase type, `SETUP_ROUTES`, and the scope name.
3. **`feat(api)`**: `assertWithinSessionScope` allows a test company **or**
   a company whose phase is `setup` or whose `setup_reopened_until` is in the
   future; a reopen-time grant is `setup_only`. New routes:
   `POST …/:tenantId/publish` (checks: an owner member exists, the company app
   is built; sends the pending invitations; audited), `POST …/setup/reopen`
   (reason, hours) and `POST …/setup/close`, and the pending-member routes.
   OpenAPI and the api-client regenerated.
4. **`feat(desktop)`** (staff app, company page): a **Setup** panel: phase,
   pending members, **Publish** (with what will be sent), **Reopen setup**
   (reason, hours), **Close setup**. Strings `platform.setup.*` in English and
   Arabic.
5. **`feat(dev-mcp)`**: tools `create_company`, `list_setup_companies`
   (replaces "test companies only" wording in `list_test_companies` and
   `use_company`), `set_company_data`, `set_branding` (with picture upload),
   `set_modules_and_tabs`, `add_member` / `update_member` / `remove_member`
   (pending), `get_setup_checklist` (what is still missing before publish).
   Forms already work through `import_form_package`. The server instructions
   say a company in setup is **real**: confirm production writes in chat.
6. **`docs`**: `docs/platform/README.md` (setup phase), `docs/contributing/developer-tools.md`,
   the setup guide's onboarding step (MD and HTML, `pnpm guide:check`), MEMORY.md,
   `plan/README.md`.

## Exit criteria

- [x] Owner approves D1–D3 as written and decides D4–D7 (2026-12-10).
- [ ] Migration 0024 up and down on a disposable database.
- [ ] Integration: the limited session creates a company, sets it up, adds
      members; after publish every route answers 403 `session_scope` and the
      members have invitations; a reopen allows setup routes only and refuses a
      customer list; the reopen ends on time.
- [ ] Staff app: publish, reopen, close clicked through.
- [ ] The developer MCP server onboards a company end to end on a local API.
