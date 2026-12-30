# Developer tools for AI coding tools

Two MCP servers, one program for staff and one for this repository.

| Program                      | Who uses it                   | Where                           | Reaches the server?            |
| ---------------------------- | ----------------------------- | ------------------------------- | ------------------------------ |
| **Integr8 Forms for AI**     | Integr8 staff building forms  | `apps/forms-ai`, a download     | Never: offline, no credentials |
| **The developer MCP server** | Developers in this repository | `apps/dev-mcp`, run from source | Yes, as test companies only    |

## Integr8 Forms for AI (23 tools)

An offline MCP server that AI coding tools use to build `.integr8form` files:
the format guide generated from the real schemas, checks with the app's own
rules, PDF previews through the computer's Chrome, Edge or Chromium
(`INTEGR8_FORMS_BROWSER` to name one), and a live preview window. It never makes a
network request (`offline.test.ts` proves it).

**For staff.** Download it from the staff desktop app's **Downloads** page (Windows,
macOS Apple silicon or Intel, Linux; one Node single-executable of about 130 MB,
unsigned: Windows "More info → Run anyway", macOS `chmod +x` then right-click →
Open, Linux `chmod +x`). Double-clicked it opens a terminal installer that copies
itself to a fixed place, connects the AI tools it finds (Claude Code, Codex,
Claude Desktop, Cursor, VS Code, Windsurf, Gemini CLI) under the name
`integr8-forms` with `serve`, runs a self-test, and later offers updates, installing one only when Integr8's
signed update list names its exact hash (SEC-004). Files
are saved in `Documents/Integr8 forms` (changeable) and imported from the
company's Forms page or the dashboard's Templates page.

| Tools                                                                                          | Do                                                                                                                                          |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_format_guide`, `get_interview_guide`, `summarize_form`                                    | The format; what to ask the person first; the plain summary to confirm                                                                      |
| `list_examples`, `get_example`, `new_picture_ids`                                              | Library and demo forms and templates as examples; ids for pictures                                                                          |
| `check_form`, `check_package`, `preview_pdf`                                                   | The publish check with JSON paths; PDF previews                                                                                             |
| `save_package`, `open_package`                                                                 | Write and read `.integr8form` files                                                                                                         |
| `open_preview`, `update_preview`, `get_preview_state`, `close_preview`                         | The preview window: a page on `127.0.0.1` with a token and strict CSP, with the web filler and the printed PDFs, refreshing as the AI edits |
| `record_change_request`, `list_change_requests`, `get_change_request`, `update_change_request` | Record what the platform cannot do yet (below)                                                                                              |
| `get_website_guide`, `get_website_api`, `get_website_example`, `check_website_integration`     | Help build a company website's document search (Next.js App Router), its contract held to `openapi.json` by `contract.test.ts`              |

The preview page is React with the web filler, bundled with Tailwind into
`dist/window/page.{js,css}` and carried as executable assets (`build-sea.mjs`
checks them with `--check-assets`); it needs `form-renderer-dom`, `i18n` and
`tokens` built first. Its strings are `formsAiWindow.*`. Release builds come from
`build-release-artifacts.yml`.

## The developer MCP server (60 tools)

Lets an AI tool in this repository try a feature on a running API as the people
of a **test company**: find a route, call it as an engineer or the owner, read
back the request, the answer, the audit lines and the mail the company would have
sent. It also carries every Forms for AI tool (`registerFormsTools` from
`@integr8/forms-ai/tools`; its installer comes from `@integr8/forms-ai/setup`:
the only app-to-app imports allowed), so a developer connects one server. It runs
from this repository or as an installed program (below); never offered to
companies.

Three rules, enforced by the API rather than the tool: **test companies, and
real companies in their setup phase, only** (a demo and a live company: their setup only) (a staff session with
`scope: "test_companies"`, [platform/](../platform/README.md#signing-in) and
[the setup phase](../platform/README.md#the-setup-phase-p46)); **no secrets reach the AI** (you
type the password and code in a terminal, the session lives in the keychain
through `@napi-rs/keyring`, the trace hides tokens, codes and signed links, and
its folder is `0700`); **everything is audited** under your staff account, every
impersonation reason starting `Developer MCP:`. Acting as a test company, it is refused every
route that reaches other companies (form copies, the template library), and
`call_api` sends a public route only for the chosen test company (its own
brand, or an invitation from its outbox), never a real company's.

```bash
pnpm dev-mcp login --api https://api.example.com   # email, password, code; 8 hours (--production for production)
pnpm dev-mcp status | logout
pnpm dev-mcp serve [--local]                       # what .mcp.json runs (pnpm --silent dev-mcp serve)
```

`--local` boots the API from this repository on 127.0.0.1 against your local
database (`APP_ENV` development or test) and signs in a tool account with a
limited session. Use a separate staff account for it on real servers; test
companies there are made by the seeder on the machine.

| Tools                                                                                                         | Do                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `status`, `list_test_companies`, `create_test_company`, `use_company`                                         | Which API and session; pick or make a test company (local mode)                                                                                                          |
| `find_route`, `get_route`, `call_api`, `get_trace`                                                            | Search the OpenAPI document (with who may call each route); call as a member, or as a visitor for the test company's public route; read the trace                        |
| `get_audit`, `read_outbox`                                                                                    | What a call changed; the mail and push the company would have sent                                                                                                       |
| `import_form_package`, `submit_form`                                                                          | Put a `.integr8form` into the company (publish optional; refuses anything but a `.integr8form` ZIP); fill and submit as a member                                         |
| `list_change_requests`, `get_change_request`, `hand_over_change_request`                                      | Read `plan/requests/`; copy a recorded request there and add its row                                                                                                     |
| `create_website_key`, `write_website_env`, `list_website_keys`, `revoke_website_key`                          | A test company's website key (P43): made, kept here, written into the website's `.env.local`, never shown                                                                |
| `set_website_access`, `call_website_api`, `seed_shared_documents`                                             | Switch website access on and point links at `http://localhost:<port>`; call `/v1/website` with the key; make shared documents to find                                    |
| `create_company`, `set_company_setup`, `set_branding`, `add_member`, `get_setup_checklist`                    | Make a REAL company in setup (P46); its tabs, modules, website and assistant; logo, app icon and colours; its people (held until published); what is missing             |
| `go_live`                                                                                                     | End a company's demo, add its real people and publish it, once the person confirms in the window                                                                         |
| `get_onboarding`, `update_onboarding`, `start_app_build`, `get_app_release`                                   | Where an onboarding stands on this computer (P47); switch a company in setup's apps on and start a build (after the person agrees); its newest installers                |
| `open_onboarding_window`, `update_onboarding_window`, `wait_for_onboarding_answer`, `close_onboarding_window` | The onboarding window: stages, the question with what each choice does (answered there or in the terminal) and a preview of the desktop app, forms, people and checklist |
| the 23 Forms for AI tools                                                                                     | As above; `list_draft_change_requests` and `get_draft_change_request` are Forms for AI's own two renamed                                                                 |

**Setting up a new real company (P46).** The whole procedure, step by step with
prompts to give the AI, is [`docs/mcp/company-setup.html`](../mcp/company-setup.html). A company the server creates with
`create_company`, or that staff onboard, is in its **setup phase** until a super
admin presses **Publish** on the staff app's company page: until then the server
may set it up fully (`set_company_setup`; `call_api` as "company" for branding
with `PATCH /v1/settings`, roles, job types and forms; `import_form_package`;
`add_member`), and its invitations are held. Publishing emails them, and from
then on the company is **live**: the server reaches only its setup (its settings
and look, modules and tabs, roles, job types, qualification types, deadline
rules, forms and PDF templates, claim categories, website address and switches),
never its people, website keys, app builds or business records, even
mid-session (the owner's decision of 2026-12-16, for `/edit-company`). Staff
may still reopen a published company for 1 to 24 hours with a reason; it reaches
the same setup routes. The server never publishes, except
with `go_live` after a demo (below), and the listing marks every real company
`REAL`, `DEMO` or `LIVE`.

**Onboarding a company step by step (P47).** In Claude Code, run
`/onboard-company [short name]` (`.claude/commands/onboard-company.md`), or the
server's own prompt `/mcp__integr8-dev__onboard_company`. The AI walks you through
eleven stages, one at a time: company, modules and tabs, look, settings (the rate per
kilometre included), roles, job types and forms (for each form it asks whether
it is filled each time or once per person per month, P49), expenses (a daily or a
monthly expense form), people, check, website, and hand-over; the window marks monthly
forms.

**A demo first.** The first stage asks whether the company sees a demo before
real people are invited. If so, no owner's email is asked and nobody is added; the
people stage records the roles to show and the last day, and hand-over ends with
staff pressing **Start demo** in the staff app, which shows the made-up sign-ins'
passwords (the server never sees them). See
[the setup phase](../platform/README.md#the-setup-phase-p46), "A demo first".

**Going live after a demo.** `/edit-company` on a company in a demo changes its
setup as for a live one, and offers **Go live**. The AI asks for each real person
(name, email, role; at least one owner) and calls `go_live`, which checks
everything first (the app is built, an owner, enough seats), then shows in the
window what is deleted and who is invited. **You type the company's short name in
the window to confirm**; the tool is told the outcome and cannot give it. Then the
demo's data, files and sign-ins are deleted, the people are added, the company is
published and the invitations are emailed. If a step fails, nobody has been
emailed and running it again finishes it. `apps/dev-mcp/src/onboarding/go-live.ts`.

**No defaults.** Nothing is chosen for the company: the AI asks about everything
and assumes nothing. `create_company` makes it with no job types and no switchable
menu tab shown (only the dashboard, forms and branding, which cannot be hidden),
and the plan is asked, never taken as trial. Field work is not fixed: each of its
tabs is asked like any other. The settings the API gives a new company because
the database needs a value (Africa/Cairo, EGP, Sunday to Thursday, 08:00 to
17:00, system theme) are not answers: each is asked and written. `/edit-company`
works the same way: a value the company holds now is shown as its current value,
never as the answer.

The **website** stage (skipped when the company shows no documents on a website)
asks where the company's website repository is on this computer, whether it
already has a search and a document page to connect or needs new ones, and builds
them in the website's own look (its theme, fonts and components, never Integr8
Plus's), asking before each file and never committing there. It tries them with a
test company on `localhost` first, then sets the real company's https address and
makes its website key only when you agree. The window's **Website** tab then lists
what the website's host needs (Vercel's Environment Variables, for example):
`INTEGR8_API_URL` with its value, and `INTEGR8_WEBSITE_KEY` with the file to copy
it from yourself, never the key itself (the window refuses a secret's value). It says what it will do and waits for your yes before every change,
never invents the company's data and never publishes. Where it stands is kept in
a folder **you choose**: the first question of `/onboard-company` and
`/edit-company` is where to save it (a full folder path; there is no default), and
`set_onboarding_folder` sets it for the session, warning when it is inside a git
repository. One file per company (`<folder>/<slug>.json`, `0600`, no password, code or key: a note that reads like one is refused, tokens
are hidden), so `/onboard-company <slug>` with the same folder carries on where
you stopped.

**Changing a company later.** `/edit-company [short name]`
(`.claude/commands/edit-company.md`, the server's prompt `edit_company`) says
which API it is connected to (sign in to another, the local stack or the cloud
server, with `pnpm dev-mcp login --api <address>`), lists every company it can
reach with its kind (test, in setup, reopened, or **LIVE**), reads the chosen
one and what onboarding kept on this computer, and opens the same window in
**edit mode**: the areas (modules, look, settings, roles, forms, expenses,
people, website, check) instead of the stages, each open, closed or changed,
and a badge with the company's kind. Each area follows its onboarding stage's
own words (`STAGE_TEXT` in `apps/dev-mcp/src/onboarding/prompt.ts`), so the two
commands cannot drift apart. On a live company every write starts with
**LIVE:** and what it changes for its people, forms are saved as drafts until
you say to publish, and people are closed: the window shows only how many hold
each role (`roleCounts`; the API gives this session no names or addresses of a
live company's people). Each change is logged in the company's file
(`edits`, its stages untouched) and in the company's audit log.

At the start it offers the **onboarding window**, a page in your browser served
by the program on `127.0.0.1` with a secret token, the same rules as the form
preview (exact `Host`, no other site's `Origin`, a strict CSP, no CORS): the
stages on one side, the question in the middle (answer there or in the terminal,
whichever you like), and a preview on the other side of the company's desktop app
(its logo, colours and the menu its owner will see, from `@integr8/core`'s
navigation and `@integr8/tokens`), its forms (with a link to the Forms for AI
preview), its roles and people, and the checklist. English or Arabic
(`onboardingWindow.*` in `@integr8/i18n`). The page is plain script in
`apps/dev-mcp/src/onboarding/page.ts`, so the installed program needs no build
for it.

The brand and shell colours are asked as **colour questions**: each choice
shows a swatch, and picking one recolours the preview at once, before anything
is sent. A colour picker tries a colour of your own the same way and sends it as
`#rrggbb`. The palette comes from the program (`GET /colours`), by the desktop
app's own rules, so a light colour gets dark writing just as in the app.

At hand-over the AI may switch the company's apps on and start their first
build (`start_app_build`, only after you agree), and read the installers later
(`get_app_release`). Both work only while the company is in setup: the API opens
`appsEnabled`, `POST …/app-builds` and `GET …/apps` to the limited session for a
real company in setup only (pinned in `session-scope.test.ts`). Publishing stays
the staff app's.

At hand-over the AI also asks where the company's files are kept (P48): by
default in its own bucket in Integr8's Cloudflare account, charged at cost plus
the plan's storage margin, or, if the company asks, in its own Cloudflare
account. The AI only records the answer: it never sets storage and never asks for
the account's keys, since those routes are for a full staff session only. If the
company wants its own account, staff set it up on the company page → File storage.

**Building for a published real company: use its test twin (P44).** The server
reaches a published company for its setup only, and changes there reach its
people at once. To build and try something new, use a twin instead: a super admin makes the company's twin in the
staff app (company page → **Test twin**,
[platform/](../platform/README.md#test-twins-p44)): a new test company,
`<slug>-twin`, with the real company's settings, branding, modules, roles, job
types, forms and PDF templates (its chart of accounts too, when chosen), one
made-up person per built-in and per company role, and no customers, people or
records. Pick it with `use_company`, build and test there, then the super admin
opens the twin in the staff app and uses **Send the setup back**: the whole
setup goes back to the real company, forms as drafts to check and publish.

A grant is reused only for the same purpose, so each call's purpose reaches the
audit log. From building to testing in one server: `save_package` →
`use_company` → `import_form_package` (`publish: true`) → `submit_form` →
`get_audit`, `read_outbox`. The preview page needs `pnpm --filter
@integr8/forms-ai build` once.

## A company's website, built in another repository (P43)

A company's website lives in its own repository and reaches Integr8 only through
`/v1/website`, with a website key, from its server
([documents/](../documents/README.md#the-companys-website)). The developer server
sets a test company up for it and calls those routes exactly as the website's
server will:

1. `use_company` (a test company), then `create_website_key` with `envFile`, the
   website's absolute `.env.local` path. The key and `INTEGR8_API_URL` are written
   there; the AI never sees the key (only `.env*.local` files are accepted).
2. `set_website_access` with `files: true`, `websiteUrl: "http://localhost:3000"` and
   `documentLinkPattern: "http://localhost:3000/documents/{code}"`. Only a test
   company may use localhost (migration 0021); its documents' QR codes and links
   then open the site running on your computer.
3. `seed_shared_documents`: uploaded documents with a reference and typed fields,
   or documents printed from a submission (`submit_form` first, needs the
   worker), shared or not. It answers each code and search value.
4. `call_website_api` to see what the website's server will get, then
   `get_website_guide`, `get_website_example` and `check_website_integration`
   (absolute paths of the website's folder) for the pages themselves.

The API lets a staff session limited to test companies make, disable, revoke and
delete keys, set `documents` and the `website_*` flags, and change `websiteUrl` and
`documentLinkPattern`, on test companies only; for a test company's keys any staff
member may, not only a staff manager (`test-company-websites.integration.test.ts`).

**From the website's repository, with a checkout of integr8-plus:**

```bash
claude mcp add integr8-dev --scope local -- pnpm --silent --dir "C:\path\to\integr8-plus" dev-mcp serve
```

### The installed program

`integr8-dev-mcp`, built like Forms for AI (`pnpm --filter @integr8/forms-ai build`,
then `pnpm --filter @integr8/dev-mcp sea`; the release job `dev-mcp` builds it for
Windows, macOS and Linux, unsigned). A single executable cannot load a native
module from inside itself, so `@napi-rs/keyring`'s file ships beside it as
`integr8-keyring.node`. Each release carries, per computer, a `.zip` with both (the
first download, on the staff app's Downloads screen) and each alone (what the
program updates itself with), plus `integr8-update-manifest.json` and its `.sig`:
every file's SHA-256, signed with Integr8's update key.

Unzip into one folder and double-click `integr8-dev-mcp`: Forms for AI's
installer, with this program's profile (`src/program.ts`), copies both files to
`%LOCALAPPDATA%\Integr8\dev-mcp` (macOS `~/Library/Application Support/Integr8/dev-mcp`,
Linux `~/.local/share/integr8/dev-mcp`), connects the AI tools it finds as
`integr8-dev`, runs a self-test, and offers **Sign in to an Integr8 API** and
**Remember my integr8-plus folder** (for change requests). `integr8-dev-mcp login
--api …`, `status`, `logout`, `serve`, `update`, `uninstall` and `--version` work
from a terminal too.

Without a checkout it carries the OpenAPI document of its own release: `status`
says when the API runs another release. It updates itself from
`GET /v1/platform/downloads` with your signed-in session (the repository is
private, so GitHub's public API finds nothing), checking each file against the
hash Integr8's signed update list gives it for that version (SEC-004,
`apps/forms-ai/src/setup/signature.ts`); a release without a signed list is not
offered. `--local` is only for a checkout.

## Change requests

Forms for AI records what the platform cannot do yet as folders under
`<output>/change-requests/CR-<n>-<slug>/` (`request.md` with a checked table
header, the example `.integr8form`, pictures made with `?blank=1` so no typed
answer is pictured). A check that refuses an unknown key, type or block ends by
offering to record one; the preview window has "Suggest a change to the
platform". A request is handed over by copying its folder into `plan/requests/`
(or `hand_over_change_request`), then planned with
[planning-a-change-request.md](./planning-a-change-request.md).
