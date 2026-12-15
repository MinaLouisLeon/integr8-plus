# P47 — The onboarding tool: onboard a company step by step with an AI tool and a window

**Status:** IN PROGRESS — approved by the owner 2026-12-15 (D1–D5 as recommended); built 2026-12-15, waiting for a real run with Claude Code against a running API (exit criteria 1, 2 and the last part of 8)

## Goal

Onboarding a company from start to finish with Claude Code as one guided
conversation. The person types one command in Claude Code. Claude then walks
through the onboarding a stage at a time: it asks what the person wants at each
stage, does it with the developer MCP server, and shows the result. A window in
the browser shows where the person is, takes the answers, and previews the
company as it is built. The last stage hands over what only staff do: building
the company's apps and publishing it.

The command and the window are **one tool**, not two options. The command is
the engine (Claude does the work). The window is the screen (progress, answers,
preview). The command also works with no window, in the terminal alone.

## Scope

In:

- A command that runs the onboarding in fixed stages, asks at each one, and does
  the work with the developer MCP server's existing tools.
- An **onboarding window**: a local page the developer MCP server serves, like
  Forms for AI's preview window. It shows the stages, the current questions, and
  a preview of the company.
- **Progress saved** per company, so an onboarding can stop and continue another
  day.
- The hand-over stage: a checklist of what staff do in the staff app, on GitHub,
  in Firebase and on Expo, with links; and, if the owner chooses it (D2),
  starting the app build and watching for its release.

Out:

- **Publishing.** It stays a staff-app action with a full staff sign-in (P46).
  The tool never publishes.
- The Firebase and Expo steps. They are done by hand on those sites; the tool
  only lists them with links.
- Anything after publishing (customers, jobs, a company's daily work). The
  developer MCP server cannot reach a published company, and this phase does not
  change that.
- Per-company Cloudflare accounts (discussed 2026-12-15, not chosen for now).

## Where things stand

- **The developer MCP server already does every setup step** (P46,
  `apps/dev-mcp/src/setup.ts`): `create_company`, `set_company_setup` (tabs,
  modules, website, assistant), `set_branding` (logo, icon, colours), `add_member`
  (held until publish), `get_setup_checklist`. Roles, job types, settings and
  forms go through `call_api` as "company", and forms through Forms for AI's tools
  with `import_form_package`. The step-by-step guide for a person doing this by
  hand is `docs/mcp/company-setup.html`.
- **A local window exists to copy from.** Forms for AI serves a page on
  `127.0.0.1` with a token, a strict content policy and Host/Origin checks
  (`apps/forms-ai/src/window/`). It shows the web filler and the printed PDFs,
  refreshes as the AI edits (an event stream), and tells the AI what the person
  did (`get_preview_state`). The developer MCP server already carries Forms for
  AI's tools, this window included.
- **Claude Code commands exist in the repository**: `.claude/commands/plan-change-request.md`.
  A repository command works only in this repository's checkout. The developer
  MCP server is also an installed program (`integr8-dev-mcp`, P43), and it offers
  no MCP prompts today.
- **Building apps:** `POST /v1/platform/companies/{id}/app-builds` starts
  `build-company-apps.yml` for one company (needs `APP_BUILDS=github`), and is
  refused while the company's apps are switched off (409 `apps_not_enabled`). A
  company's installers are listed at `GET /v1/platform/companies/{id}/apps`.
  Today both are for a full staff session only. The limited session the
  developer server uses (`test_companies`) is refused there (403
  `session_scope`).
- **Publishing** (`POST …/publish`) is a full staff session only, and refused
  until the company's desktop app exists (409 `company_app_not_built`).

## Design

### The command

`/onboard-company [short name]`. With no short name it starts a new company;
with one it continues the saved onboarding of that company.

It runs these stages in order. At each stage Claude asks its questions (as
clickable choices in Claude Code where there are a few options, and in the
window), repeats back what it will do, does it, and shows the result. It moves
to the next stage only when the person says so. The person may go back to an
earlier stage at any time.

| #   | Stage                    | Claude asks                                                                      | Claude does                                                                  |
| --- | ------------------------ | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 1   | The company              | name, short name, plan, seats, owner's email, website                            | `create_company` (in setup)                                                  |
| 2   | What it bought           | modules, menu tabs, assistant in each app                                        | `set_company_setup`                                                          |
| 3   | Its look                 | logo and icon files, colours, theme, name beside the logo                        | `set_branding`                                                               |
| 4   | Company settings         | time zone, working days and hours, currency, rate per kilometre                  | `PATCH /v1/settings` as the company                                          |
| 5   | Roles                    | extra roles and what each may do                                                 | the company-roles routes                                                     |
| 6   | Job types and forms      | job types; for each form: a template, a file, or a new one built with the person | Forms for AI (interview, check, preview), `import_form_package`, publish     |
| 7   | Expenses (when HR is on) | the daily expense form, its types and amounts                                    | the form with its expense-lines action; categories created at publish        |
| 8   | People                   | each person's name, email, role                                                  | `add_member` (invitations held until publish)                                |
| 9   | Check                    | —                                                                                | `get_setup_checklist`; lists what is missing and offers to go back to it     |
| 10  | Hand-over                | —                                                                                | the staff checklist below; with D2, starts the build and watches the release |

Rules it follows (written into the command):

- The company is real. Claude confirms names, emails and every write with the
  person, and never invents data.
- Each call carries a purpose naming the stage, so the company's audit log reads
  as the onboarding did.
- Stage 6 uses Forms for AI's interview: every question of a form is asked, not
  guessed, and every QR code's kind is asked.

### The onboarding window

Served by the developer MCP server on `127.0.0.1` with the same protections as
Forms for AI's window (a token in the link, a strict content policy, Host and
Origin checks). The command opens it at the start. Three parts:

- **Left: the stages**, each marked not started, in progress, done or needs
  attention, from the saved progress and `get_setup_checklist`.
- **Middle: the current step.** Claude puts the stage's questions here as a
  form: text boxes, choices, file pickers for the logo and icon. The person
  answers here or in the terminal; both stay in step.
- **Right: the preview**, refreshed after each change:
  - the company's **desktop frame**: its logo, colours and theme, and the menu
    with exactly the tabs it has, drawn from the same navigation model and
    design tokens the desktop app uses (`@integr8/core`, `@integr8/tokens`);
  - each **form** in the web filler, as the office and engineers will fill it,
    and its **PDFs** (Forms for AI's preview);
  - the **people** and their roles, and what each role may do.

How the window and Claude talk:

- Claude writes to the window with a tool (`update_onboarding_window`): the
  stage, its questions, and what to preview.
- The person's answers reach Claude through a tool that **waits** for them
  (`wait_for_onboarding_answer`): it returns as soon as the person presses
  Continue in the window, or after a few minutes with "no answer yet", and
  Claude then asks again or waits again. So the person can do a whole stage in
  the window without typing in the terminal. Claude Code's time limit for one MCP
  call must be longer than the wait (`MCP_TOOL_TIMEOUT`); the wait stays below
  its default.
- The window never calls the API itself. Every change goes through Claude and
  the developer MCP server, so every change is in the trace and the audit log.

### Progress

One file per company in the developer server's own folder
(`<data folder>/onboarding/<short name>.json`, file mode `0600`): the company's
id, each stage's state and answers, and the time of each step. No password,
token or key is ever in it. `get_onboarding` reads it; each stage's tool calls
write it. Continuing an onboarding reads the company back from the API first, so
the file never overrides what the company really has.

### The hand-over stage

A checklist in the window and the terminal, each with a link or a button:

1. Switch the company's apps on (the company's page → Website and apps → Build
   apps for this company).
2. Firebase: add the company's Android app (`com.integr8.plus.<short name>`),
   then replace `GOOGLE_SERVICES_JSON` on Expo.
3. Build the apps: GitHub → Actions → Build company apps, or Rebuild apps on the
   company's page; with D2 Claude starts it.
4. After the first build: the FCM key and the Android keystore backup on Expo.
5. Phone app distribution: APK or the company's own stores (and the store
   steps if stores).
6. Check the preview one last time, then **Publish** in the staff app.

The window ticks steps 3 and 6 by itself where it can see them (the release
exists; the company is published). The others are ticked by the person.

## Decisions for the owner

**Answered 2026-12-15: all five as recommended.** D1 (b) an MCP prompt from the
developer MCP server plus a short repository command; D2 (b) the tool may start
the app build after asking, only for a company in setup; D3 (a) no test twin
first; D4 (b) English and Arabic; D5 (a) a frame of the desktop app's look and
menu.

- **D1: Where does the command live?**
  - (a) A Claude Code command in this repository (`.claude/commands/onboard-company.md`).
    Works only when Claude Code runs in this repository's checkout.
  - (b) An MCP prompt offered by the developer MCP server itself. Claude Code
    shows it as `/mcp__integr8-dev__onboard_company` wherever the installed
    developer program is connected, in any folder.
  - **Recommendation: (b), plus a short repository command that runs it**, so it
    works the same from the repository and from the installed program.

- **D2: May the tool start the company's app build?**
  - (a) No: the hand-over is a checklist, and staff build from the staff app or
    GitHub.
  - (b) Yes, after asking the person each time: the limited session may switch
    the company's apps on, start `…/app-builds`, and read `…/apps` to see the
    release, **only for a real company in setup**. Audited like every call.
  - **Recommendation: (b).** Publishing stays a staff-app action either way.

- **D3: Onboard on a test twin first?**
  - (a) No: set up the real company directly while it is in setup (P46 already
    keeps it closed to everyone until it is published).
  - (b) Yes: build everything on a test company, then send it to the real
    company with Send the setup back (P44).
  - **Recommendation: (a)** for a new company. A twin is for changing a
    company that is already published.

- **D4: The window's language?**
  - (a) English only (it is a staff tool).
  - (b) English and Arabic, chosen in the window, like the staff app.
  - **Recommendation: (b)**: its strings go through `@integr8/i18n` either way,
    and the preview should show the company's forms in Arabic too.

- **D5: How real is the preview of the desktop app?**
  - (a) A frame drawn from the desktop app's own navigation model and design
    tokens: its look and menu, not its screens.
  - (b) The real desktop app's screens with sample data.
  - **Recommendation: (a)** now. The real app is checked once after publishing,
    with the first job end to end (setup guide Stage 8).

## Tasks (in commit order)

1. `feat(api)` (only with D2 (b)): the limited session may use the build-apps
   setting, `POST …/app-builds` and `GET …/apps` for a real company in setup,
   refused once it is published. Pinned in `session-scope.test.ts`, with
   integration tests.
2. `feat(dev-mcp)`: progress files and the tools `get_onboarding`,
   `update_onboarding`; the MCP prompt `onboard_company` (D1).
3. `feat(dev-mcp)`: the onboarding window (served, protected and tested like
   Forms for AI's), `open_onboarding_window`, `update_onboarding_window`,
   `wait_for_onboarding_answer`, `close_onboarding_window`; the desktop frame and
   people previews; forms and PDFs through the existing Forms for AI preview.
   Strings in `@integr8/i18n` (D4).
4. `feat(dev-mcp)` (only with D2 (b)): `start_app_build` and `get_app_release`.
5. `feat(repo)`: `.claude/commands/onboard-company.md`, which runs the prompt.
6. `docs`: `docs/contributing/developer-tools.md`, `docs/mcp/company-setup.html`
   (the guided way first, the manual steps kept), setup guide Stage 7 (Markdown
   and HTML, `pnpm guide:check`), `MEMORY.md`, and this file.

## Exit criteria

- [ ] `/onboard-company` with no short name, run against a local API, creates a
      company in setup and goes through stages 1–9, asking before every write.
- [ ] Stopping after any stage and running `/onboard-company <short name>`
      continues at the next stage, with the earlier answers read back from the API.
- [x] The window opens with the command, shows the stages and the current
      questions, and an answer given in the window reaches Claude without typing
      in the terminal.
- [x] The preview shows the company's logo, colours and exactly its menu tabs,
      and each of its forms and PDFs, and refreshes after each change.
- [x] The window refuses a request without its token or from another origin
      (tests, as for Forms for AI's window).
- [x] No progress file contains a password, token or key (a test checks it).
- [x] The tool cannot publish a company (no tool for it; `POST …/publish` with the
      limited session answers 403).
- [ ] With D2 (b): the tool starts a build only after the person agrees, is
      refused for a published company, and ticks the hand-over step when the
      release appears.
- [x] The docs and the setup guide describe the guided way, and `pnpm guide:check`
      passes.

## Implementation notes (2026-12-15)

- **API** (`feat(api)`): the limited session may set `appsEnabled` (only that, beside the
  setup settings) and use `POST …/app-builds` and `GET …/apps` for a real company in setup;
  published (even reopened) and test companies are refused. Pinned in
  `session-scope.test.ts`; `setup-phase.integration.test.ts` covers in setup, published and
  reopened (run on a local Postgres 16 with the app-builds and phone-apps suites: 23 passed).
- **Developer server** (`apps/dev-mcp/src/onboarding/`): `stages.ts` (the ten keys),
  `progress.ts` (one `0600` file per company under the data folder's `onboarding/`, every
  note and decision through `redact`, a note that reads like a password refused),
  `prompt.ts` (the `onboard_company` MCP prompt), `session.ts` and `window.ts` (the window:
  token, exact `Host`, no foreign `Origin`, CSP, no CORS, an event stream, answers waiting
  for `wait_for_onboarding_answer`, default 120 s, at most 240 s), `page.ts` (plain script,
  `textContent` only, `dir="auto"` on what the AI sends, so no build step), `tools.ts`
  (eight tools, 58 in all). The desktop frame is the owner's menu from
  `visibleNavigation`/`tabChoice` (staff-only screens left out) in the company's shell and
  accent colours (`brandShell`, `brandAccent`). `fromCompany: true` reads the company, its
  settings, forms and roles back from the API; the logo comes from the file the person
  gave. Forms and PDFs are a link to the Forms for AI preview window (`formsPreviewUrl`),
  not drawn in this window.
- **Not automatic:** the hand-over stage is ticked by the AI (`update_onboarding`) when
  `get_app_release` shows the installers; the window does not watch for the release.
- **Run here:** dev-mcp unit tests (71, 10 new), the window driven in Chromium in English
  and Arabic (an answer clicked on the page reached `waitForAnswer`), API unit and the three
  integration suites, i18n parity, `guide:check`. **Not run:** a real Claude Code session
  through the ten stages against a running API, and the installed program's build.
