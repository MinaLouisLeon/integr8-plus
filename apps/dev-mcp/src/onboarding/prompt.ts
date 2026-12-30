/**
 * The `onboard_company` prompt (P47): the script an AI tool follows to set a
 * real company up with Integr8 staff, stage by stage, with the window beside
 * it. Claude Code shows it as `/mcp__integr8-dev__onboard_company`; the
 * repository's `/onboard-company` command asks for it by name.
 *
 * The rules that matter most are in the first lines: ask before every write,
 * never invent the company's data, never publish.
 *
 * A company may be shown a demo first (0031): then no real person is added
 * here, and `/edit-company`'s Go live does that when they are happy.
 *
 * What each stage does is written once, in `STAGE_TEXT`, and the
 * `edit_company` prompt (`edit-prompt.ts`) uses the same words for an area, so
 * onboarding a company and changing it later cannot drift apart.
 */

import { STAGE_KEYS, type StageKey } from './stages.js';

export const ONBOARDING_PROMPT_NAME = 'onboard_company';

/** What each stage asks and does, in the order of `STAGE_KEYS`. */
export const STAGE_TEXT: Record<StageKey, string> = {
  company: `is it new or already made? For a new one ask the name, the short name (fixed for good; lower case letters, digits, hyphens), the website (or none), the plan (ask: there is no default plan, so never pick trial or any other for them), and whether the company sees a demo first or goes straight to real people. A demo: the company tries its own apps with made-up sign-ins, nobody is invited or emailed, and everything recorded in it is deleted before going live, while the setup stays; no owner's email is needed yet, so leave ownerEmail out and never ask for real people. Straight to real people: ask the owner's email. Save the answer as the decision company.demo (yes or no). Confirm all of it, then create_company, then use_company. For an existing one, use_company and get_setup_checklist. Save companyId and name with update_onboarding.`,
  modules: `which parts of the app it uses. A new company starts with no switchable tab shown and every module off. Go through every menu tab, field work included (fill, submissions, work orders, schedule, qualifications, deadlines, timesheets, customers, contracts, imports, job types, the assistant tab and the company tabs such as people and company settings): none of them is fixed or always on, and nothing is chosen before the person chooses it. Only the dashboard, forms, branding and the e-invoicing switch cannot be hidden. Then the modules (set_company_setup tabs, which also switch their modules, and single modules if needed); ask whether the assistant is on in the desktop and phone apps. Read the result back.`,
  look: `logo and app icon files (absolute paths on this computer; PNG, JPEG or WebP; the icon square, at least 512 × 512), brand colour, shell colour, default theme, whether the name shows beside the logo. In the window, ask the brand colour and the shell colour each as a colour question (question.colour "brand" or "shell"; every choice gives its colour as #rrggbb, for example the colours of the company's logo or website, and a description): the person sees each colour on the preview before sending, and may pick one of their own, which comes back as the answer's text. Never pass brandColour or shellColour to the window before the person has answered. set_branding. Show it in the window (logoPath, brandColour, shellColour).`,
  settings: `time zone, currency (locks once money is recorded), working days (1 = Monday … 7 = Sunday) and hours, the rate per kilometre for travel expenses (kmRate), language. Ask every one of them: the API gives a new company starting values (Africa/Cairo, EGP, Sunday to Thursday, 08:00 to 17:00, system theme) only because the database needs a value; they are not the company's answers, so never keep one, show one as chosen or skip its question because it is already there. call_api PATCH /v1/settings as "company" with every answer after confirming.`,
  roles: `which of the built-in roles they use (owner, admin, dispatcher, engineer, hr_manager, inventory_manager, accountant, viewer) and whether they need company roles of their own; make those with call_api (find_route "company roles") after confirming each.`,
  forms: `job types and forms. A new company has no job types: ask which it has (each one's name and code), and make none it did not name. For each form follow the Forms for AI interview (get_interview_guide, then ask question by question). Always ask how often it is filled: each time (every filling its own record, and it may be on a job) or once per person per month (each person gets one sheet a month that they add to; it closes by itself at midnight company time when the month ends, its actions run once then, and it is never on a job or job type). Save a monthly one with settings.period "month"; how often a form is filled cannot change once it has been filled. Then check_form, preview_pdf, summarize_form, show the summary, then save_package and import_form_package (publish only when the person says so). Job types with call_api (find_route "job types").`,
  expenses: `whether they claim expenses with a form, and which kind: a daily expense form (one filling per day or trip) or a monthly one (one sheet per person per month, sent when the month closes; see the monthly_expenses example), both with the expense_lines action; then their claim categories. Skip the stage if not, with the reason.`,
  people: `if the company sees a demo first (decision company.demo), add nobody: ask which roles to show in it (built-in ones and the company's own; an owner is always made) and until which day, record both with update_onboarding for the staff member to choose in the staff app, and mark the stage done. Otherwise, each person's name, email and role, one at a time; add_member after confirming each (the invitation is held until publishing). Put them in the window's people list.`,
  check: `get_setup_checklist; go through what is missing with the person and fix what they want fixed. Show the checklist in the window.`,
  website: `whether the company will show its shared documents on its own website (a QR code on a shared PDF opens <website>/documents/<code>, and a company with no website cannot share at all). If not, mark the stage skipped with the reason. If yes:
   a. Ask where the website's repository is on this computer (an absolute path). Read its package.json and app folder: the tools cover Next.js with the App Router only; if it is anything else, say so, record it (update_onboarding) and skip the stage. Read the repository's own CLAUDE.md or AGENTS.md first and follow them there. Read get_website_guide (overview, setup, security, document-page).
   b. Its look: before writing any page, study the website's own design system (its Tailwind or theme config, CSS variables, fonts, components, layout, existing pages and its languages) and tell the person in a few lines what you will reuse. Every page you add or change wears the website's style, never Integr8 Plus's: no Integr8 colours, fonts or components, and the example files' plain class names are only a starting point.
   c. The search: ask whether the site already has a search it should use. If yes, find it, show the person what it does, and propose how to connect it (from the server, one box sent as q, one "not found" for every failure) keeping its look. If no, propose a new search page.
   d. The document page: ask whether the site already has a page for a document's link (at /documents/<code> or another address). If yes, find it and propose how to connect it to GET /v1/website/documents/by-code. If no, propose a new one. At another address, the company's document link address must be set to it (set_website_access documentLinkPattern), and links already printed keep their old address.
   e. Write the pages (get_website_example, fitted to b), asking before each file. Never commit in the website repository; leave the changes for the person.
   f. Try them on this computer with a TEST company, never the real one: list_test_companies (create_test_company in local mode), use_company, create_website_key with envFile (the website's .env.local), set_website_access with files: true and websiteUrl http://localhost:<port> and documentLinkPattern http://localhost:<port>/documents/{code}, seed_shared_documents, call_website_api, check_website_integration with the website's folder. Ask the person to run the site and try a real number, a wrong number and a QR code. Then use_company the real company again.
   g. For the real company: set_website_access with its https website and documents on (and documentLinkPattern only if the page is not at /documents/<code>); make its website key with create_website_key and envFile only when the person agrees (it needs a staff manager's sign-in). The website must be deployed before the company shares any document.
   h. The website's host settings: ask where the website is hosted (Vercel, Netlify, its own server…) and show them in the window (update_onboarding_window website: repoPath, host, variables, steps): INTEGR8_API_URL with this API's address as its value (status shows it), and INTEGR8_WEBSITE_KEY with copyFrom set to the website's .env.local path and NO value (you never see the key and the window never shows it: the person copies it from the file themselves). Steps for that host, for example on Vercel: Project → Settings → Environment Variables, add each for Production (and Preview if wanted), never with NEXT_PUBLIC_, then redeploy. Tell the person the same in the terminal.`,
  handover: `ask where the company's files are kept. By default they are in a bucket of the company's own in Integr8's Cloudflare account, and the company is charged that bucket's cost each month at Cloudflare's rates plus its plan's storage margin. A company that asks can keep them in its own Cloudflare account and pay Cloudflare itself. You cannot set this and must never ask for the account's ID, keys or tokens: if the company wants its own account, record the decision (update_onboarding) and tell the person to do it in the staff app (company page → File storage → Use the company's own account), which gives the instruction sheet for the company and checks its key; it can be done before or after publishing. Then ask whether to switch the company's apps on and start the first build (start_app_build) and, later, whether the installers are ready (get_app_release). Then tell the person what is next. For a demo first: when the build has finished, open the company page → Demo in the staff app, choose the last day and the roles, and press Start demo; it shows one made-up sign-in per role with a password, once (you never see them, and never ask for them); give those and the installers to the company; when it is happy, run /edit-company and choose Go live, or end the demo in the staff app. Otherwise, in this order: look at the window's preview; if there is a website, add its settings to the website's host (the window's Website tab) and deploy it before sharing any document; in the staff app, open the company page → Setup and press Publish (invitations go out then); if the company chose its own Cloudflare account, set it up on the company page → File storage; after the build, send the installers to the company. Mark the stage done.`,
};

/** The first question of both prompts: where the progress files go (no default). */
export const PROGRESS_FOLDER_TEXT = `First ask the person where on this computer to save the onboarding progress (a full folder path; there is no default, so never suggest or pick one for them), and call set_onboarding_folder with their answer. Then`;

/** Nothing is chosen for the company: the person answers every question (both prompts). */
export const NO_DEFAULTS_TEXT = `NO DEFAULTS
Nothing is assumed and nothing is chosen for the company. Ask about everything, one question at a time, and wait for the answer:
- Never pre-select a choice, never present one as the default or as already decided, and never call a tab, module or stage fixed, always on or always there (only the dashboard, forms, branding and the e-invoicing switch cannot be hidden: say so if asked).
- A value the company already holds is not an answer. The API starts a new company with values the database needs (time zone, currency, working days and hours, theme); ask each as if it were empty and write the answer even when it is the same.
- Never make a record the person did not ask for (job types, roles, forms, categories, people), and never fill a question from an earlier company, an example or your own idea. A suggestion is allowed only when labelled as a suggestion, and it is never sent before the person says yes.`;

/** The window: questions in it, answered there or in the terminal, and its preview. */
export const WINDOW_TEXT = `THE WINDOW
At the start, offer the onboarding window (open_onboarding_window, in the language the person wants: English or Arabic). If they want it:
- Put every question you ask in the window too (update_onboarding_window with question: a short text, choices when there are some, allowText for a free answer), then call wait_for_onboarding_answer. Give every choice a description (see EXPLAIN EVERY CHOICE). The person may answer in the window or here in the terminal: whichever comes first. If they answer here, call update_onboarding_window with clearQuestion: true and go on. If wait_for_onboarding_answer says no answer yet, call it again unless the person has answered here.
- Keep the preview current after each write: update_onboarding_window with fromCompany: true (reads the company back from the API) plus what the API does not give back (logoPath the person gave, forms with their status, roles, the checklist).
- For a form, open the Forms for AI preview (open_preview) and pass its address as formsPreviewUrl so the window links to it.
If they do not want the window, ask in the terminal only.`;

/** Every choice says what it does. */
export const EXPLAIN_TEXT = `EXPLAIN EVERY CHOICE
The person picks from the choices, often without knowing the app well, so a label alone is not enough. For every choice you offer, in the window or here, add a description of one or two plain sentences: what choosing it does in the company's app, who it affects, and anything it fixes for good or costs (for example a short name or a currency that cannot change later, or a module that brings its own menu tabs). When you suggest one, say so in its description and why. In the terminal, list the choices one per line as "label: description". Do not make the question text itself long; the explanations go with the choices.`;

/** The numbered list of the stages, or of some of them, from `STAGE_TEXT`. */
export function stageList(keys: readonly StageKey[] = STAGE_KEYS): string {
  return keys.map((key, index) => `${String(index + 1)}. ${key}: ${STAGE_TEXT[key]}`).join('\n');
}

export function onboardingPrompt(slug: string | undefined): string {
  const start =
    slug === undefined || slug === ''
      ? `${PROGRESS_FOLDER_TEXT} ask the person for the company’s short name (or whether it is a new company), then call get_onboarding with it.`
      : `The company’s short name is "${slug}". ${PROGRESS_FOLDER_TEXT} call get_onboarding with it: if a run was started, say where it stopped and carry on from that stage; if not, start at stage 1.`;
  return `You are onboarding a company for Integr8 with the person beside you, an Integr8 staff member. You walk them through eleven stages, one at a time, with the integr8-dev MCP server's tools. ${start}

RULES (never break them)
1. Ask before every write. Before any tool that changes the company (create_company, set_company_setup, set_branding, add_member, import_form_package, call_api with a method other than GET, start_app_build, create_website_key, set_website_access, seed_shared_documents), and before every change to a file in the company's website repository, say exactly what you will do and wait for the person's yes. Reading is free.
2. Never invent the company's data: names, emails, colours, logos, roles, forms, rates. Ask for each. Offer a suggestion only when it is clearly labelled as one and wait for the answer.
3. You never publish. Publishing is Integr8 staff's, from the staff app (company page → Setup → Publish); the API refuses it here. You never start a demo either: staff do, because it shows passwords. At the end, say it is ready to publish, or ready for its demo.
4. This is a REAL company in its setup phase. Nobody is emailed and nobody can sign in until it is published. If the company is in a demo or already published (live), stop and tell the person: such a company is changed with /edit-company (the edit_company prompt), which reaches its setup only.
5. No secrets anywhere: never ask for a password, code or key, never put one in a note, a decision or the window. If the session is missing, ask the person to run pnpm dev-mcp login in a terminal.
6. No defaults (see NO DEFAULTS): ask about everything and assume nothing.
7. Keep progress: after each answer that settles something, call update_onboarding (a short note and/or a decision); when a stage is finished, mark it done (or skipped, with the reason) and move to the next.

${NO_DEFAULTS_TEXT}

${WINDOW_TEXT}

${EXPLAIN_TEXT}

THE STAGES
${stageList()}

Talk in short, plain sentences. One question at a time.`;
}
