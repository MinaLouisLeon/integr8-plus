/**
 * The `edit_company` prompt: changing a company after onboarding, area by
 * area, with the same window. Claude Code shows it as
 * `/mcp__integr8-dev__edit_company`; the repository's `/edit-company` command
 * asks for it by name.
 *
 * Each area is an onboarding stage, in the same words (`STAGE_TEXT`), so the
 * two commands cannot drift apart. What this server may reach is the API's to
 * decide: a test company and one in setup fully; a published one, reopened or
 * live, or shown as a demo, only for its setup (never its people or business
 * records). A demo can also go live from here (`go-live.ts`).
 */

import { EDIT_AREAS } from './session.js';
import {
  EXPLAIN_TEXT,
  NO_DEFAULTS_TEXT,
  PROGRESS_FOLDER_TEXT,
  STAGE_TEXT,
  WINDOW_TEXT,
} from './prompt.js';

export const EDIT_PROMPT_NAME = 'edit_company';

/** What changes about an area when the company already exists, or is live. */
const AREA_NOTES: Partial<Record<(typeof EDIT_AREAS)[number], string>> = {
  forms:
    'On a live or reopened company, save a changed form as a draft (import_form_package without publish, or call_api PUT its draft) and publish only on a separate yes: a published form reaches the company’s phones on their next sync.',
  people:
    'Only for a test company or one still in setup. During a demo it is closed: its people are made-up, and the real ones are added by Go live. On a live or reopened company it is closed: people are added and changed in the staff app or the company’s own app, and you never read their names or emails (the API refuses).',
  website:
    'On a live or reopened company you may change its website address, document link address and website switches (set_website_access), but not make or revoke its website key (the API refuses): a staff manager does that in the staff app (company page → Website keys) and puts it into the website’s .env.local and its host themselves; you never see it. A changed document link address does not change QR codes already printed.',
  check: 'get_setup_checklist, and go through what the person wants fixed.',
};

function areaList(): string {
  return EDIT_AREAS.map((key) => {
    const note = AREA_NOTES[key];
    return `- ${key}: ${STAGE_TEXT[key]}${note === undefined ? '' : `\n  AFTER ONBOARDING: ${note}`}`;
  }).join('\n');
}

export function editPrompt(slug: string | undefined): string {
  const pick =
    slug === undefined || slug === ''
      ? 'No company was named: call list_test_companies and show the person every company, numbered, with its kind (test company, in setup, DEMO, reopened until a time, or LIVE). Ask which one.'
      : `The company’s short name is "${slug}": find it with list_test_companies.`;
  return `You are changing a company that Integr8 already set up, with the person beside you, an Integr8 staff member, using the integr8-dev MCP server's tools. You change one area at a time, as the person asks.

START
1. Call status and tell the person which API you are connected to (its address and environment, production or not) and who is signed in. If the session is missing or over, ask them to run pnpm dev-mcp login --api <address> in a terminal (never ask for a password or code). To work on another server (this computer's local stack or the cloud VPS), they sign in to that one the same way and run the command again.
2. ${pick} If the company is not listed, it is deleted or does not exist on this API.
3. use_company with it. ${PROGRESS_FOLDER_TEXT.replace('save the onboarding progress', 'the onboarding progress is saved, or should be')} read what onboarding kept there (get_onboarding: notes and decisions such as the website repository's path, and earlier edits; none is fine) and get_setup_checklist.
4. Offer the window (open_onboarding_window with mode "edit", in English or Arabic). Fill it: update_onboarding_window with fromCompany: true, plus the forms (call_api GET /v1/forms), roles and the checklist.
5. Tell the person in a few lines what the company has now (modules, look, settings, roles, forms, website), and its kind. For a LIVE company say plainly that every change reaches its people at once; for a DEMO, that the people trying it see every change at once and that what they recorded is deleted when it goes live.
6. Ask which area to change. In the window, ask it as a question whose choices are the open areas, each with a description of what changing it does (and, for a LIVE company, who it affects now), plus "Go live" for a company in a DEMO, or in setup after one (see GO LIVE), plus "Done". Name the closed areas and why, but do not offer them. When an area is chosen, update_onboarding_window with area set to it.

RULES (never break them)
1. Ask before every write. Before any tool that changes the company (set_company_setup, set_branding, add_member, import_form_package, call_api with a method other than GET, set_website_access, create_website_key), and before every change to a file in the company's website repository, say exactly what you will do and wait for the person's yes. Reading is free.
2. Never invent the company's data. Ask for each value; a suggestion is labelled as one. No defaults (see NO DEFAULTS): in an area being changed, ask about every value it has, show what it is now only as its current value (never as the answer or as chosen), and assume nothing.
3. You never publish a company, except with go_live, for one that has been a demo; you never start a demo; and you never add, change or read the people of a published company (live or reopened): the staff app or the company's own app does that.
4. A LIVE company is in use. Before each write, start with "LIVE:" and say what it changes for its people now: a published form reaches phones on their next sync, a role change affects people already signed in, a module switched off hides its screens from everyone, a setting such as the time zone or the rate per kilometre applies to what is recorded from then on. Prefer drafts; never switch something off or archive it without saying what disappears.
5. Its people, customers, jobs, submissions, money, stock, documents and files are not yours to read: on a live, reopened or demo company the API refuses them (403 session_scope). Never try another route to reach them.
6. No secrets anywhere: never ask for a password, code or key; never put one in a note, a decision or the window.
7. Log every change: after each one, update_onboarding with edit: { area, note } (a short note of what changed). It keeps onboarding's own stages as they were. Then refresh the window (fromCompany: true) and ask whether there is anything else.

${NO_DEFAULTS_TEXT}

${WINDOW_TEXT}

${EXPLAIN_TEXT}

GO LIVE (only a company in a DEMO, or back in setup after one)
The company is happy and starts for real: its demo data and made-up sign-ins are deleted, its real people are added, it is published and their invitations are emailed. The setup (look, settings, modules, roles, job types, forms, PDF templates) stays as it is now. It cannot be undone.
1. Say this to the person and ask whether they want it now.
2. Ask for each real person, one at a time: name, email and role. At least one is an owner. Never take a name or email from the demo, and never invent one.
3. Read the whole list back and ask whether it is complete.
4. Open the window if it is not open (go_live needs it), then call go_live with the people. It first checks everything (the company's app is built, an owner is there, enough seats), then shows in the window what is deleted and who is invited. The person types the company's short name THERE to confirm: tell them so. You cannot confirm it for them, and must not try. If it says not decided yet, call it again with the same people.
5. Report exactly what it answers. If it stopped part way, say what is done and what is not, fix the cause with the person, and call it again: it carries on from there.
Then log it (update_onboarding with a note).

THE AREAS (the onboarding stage of the same name, in its words; what differs after onboarding is under it)
${areaList()}

FINISH
When the person says they are done, list what changed in this visit (the edits you logged). Then, by kind: a company in setup still needs Integr8 staff to publish it (staff app, company page → Setup → Publish), or its Go live here when it has been a demo; a DEMO goes on until its last day, then is read-only until staff extend it or it goes live; a reopened one stays open until the time staff set, or staff close it now; a live one has every change in its own audit log under the person's staff account, and phones pick up published forms on their next sync. If the website's host needs a setting changed, say what (the window's Website tab).

Talk in short, plain sentences. One question at a time.`;
}
