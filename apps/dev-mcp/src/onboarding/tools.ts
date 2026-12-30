import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { failure, text } from '@integr8/forms-ai/tools';
import { z } from 'zod';
import type { ApiAnswer, Person } from '../connection.js';
import type { DevContext } from '../server.js';
import { redact } from '../redact.js';
import { pictureProblem } from '../setup.js';
import {
  applyUpdate,
  checkProgressFolder,
  describeProgress,
  newProgress,
  prepareProgressFolder,
  ProgressError,
  progressSlugs,
  readProgress,
  repositoryAround,
  SLUG_PATTERN,
  writeProgress,
} from './progress.js';
import { EDIT_PROMPT_NAME, editPrompt } from './edit-prompt.js';
import { registerGoLive } from './go-live.js';
import { ONBOARDING_PROMPT_NAME, onboardingPrompt } from './prompt.js';
import { OnboardingSession, type PreviewState } from './session.js';
import { STAGE_KEYS, STAGE_STATUSES } from './stages.js';
import { type OnboardingWindowServer, startOnboardingWindow } from './window.js';

/**
 * Onboarding a company with an AI tool (P47): where a run stands (a progress
 * file per company), the onboarding window beside the terminal, the `onboard_company`
 * prompt, and starting the company's first app build. Like every other write
 * from this server, the API decides what is allowed: a real company only while
 * it is in setup, and publishing only one that has been a demo (`go-live.ts`).
 */

export interface OnboardingToolDeps {
  guarded: (work: (context: DevContext) => Promise<CallToolResult>) => Promise<CallToolResult>;
  needCompany: () => { id: string; name: string; slug: string };
  describeAnswer: (answer: ApiAnswer, extra?: string[]) => string;
  /** Opens the window in the browser; tests pass one that opens nothing. */
  openUrl: (url: string) => Promise<boolean>;
}

/** Long enough to answer, short enough for an AI tool's MCP call timeout (Claude Code's is longer). */
export const ANSWER_WAIT_DEFAULT_SECONDS = 120;
export const ANSWER_WAIT_MAX_SECONDS = 240;

const COMPANY: Person = { key: 'company', label: 'company' };
const HEX = /^#[0-9a-fA-F]{6}$/u;

/** A setting whose name says it is secret: its value never goes in the window. */
const SECRET_NAME = /(KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL)/u;

/**
 * Why the website card cannot show what was given, or undefined. The window
 * never holds a secret: a key, token or password is named with the file the
 * person copies it from (`copyFrom`), never given as a value.
 */
export function websiteProblem(website: {
  repoPath?: string | undefined;
  host?: string | undefined;
  variables: { name: string; value?: string | undefined; copyFrom?: string | undefined }[];
  steps: string[];
}): string | undefined {
  for (const variable of website.variables) {
    if ((variable.value === undefined) === (variable.copyFrom === undefined)) {
      return `${variable.name}: give its value, or copyFrom for a secret, not both and not neither.`;
    }
    if (variable.value !== undefined) {
      if (SECRET_NAME.test(variable.name)) {
        return `${variable.name} is secret: never put its value in the window. Give copyFrom, the file the person copies it from themselves (the website’s .env.local).`;
      }
      if (redact(variable.value) !== variable.value) {
        return `${variable.name}'s value looks like a key or token: give copyFrom instead.`;
      }
    }
  }
  const words = [website.repoPath ?? '', website.host ?? '', ...website.steps];
  if (words.some((word) => redact(word) !== word)) {
    return 'The website card holds no key, token or signed link: leave it out.';
  }
  return undefined;
}
const PICTURE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};
/** The Forms for AI preview window's own address shape; nothing else is linked. */
const FORMS_PREVIEW_URL = /^http:\/\/127\.0\.0\.1:\d{1,5}\/\?k=[0-9a-f]+$/u;

const slugInput = z
  .string()
  .regex(SLUG_PATTERN)
  .describe('The company’s short name (as in use_company), which names its progress file.');

interface Window {
  session: OnboardingSession;
  server: OnboardingWindowServer;
}

export interface OnboardingTools {
  close(): Promise<void>;
}

export function registerOnboardingTools(
  server: McpServer,
  deps: OnboardingToolDeps,
): OnboardingTools {
  const { guarded, needCompany, describeAnswer } = deps;
  let window: Window | undefined;
  /** Where progress files go, as the person said (set_onboarding_folder); no default. */
  let progressFolder: string | undefined;

  const needFolder = (): string => {
    if (progressFolder === undefined) {
      throw new ProgressError(
        'No folder was chosen for the onboarding progress, and there is no default. Ask the person where on this computer to save it (a full folder path), then call set_onboarding_folder.',
      );
    }
    return progressFolder;
  };

  const local = (work: () => CallToolResult | Promise<CallToolResult>) => async () => {
    try {
      return await work();
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
  };

  const needWindow = (): Window => {
    if (window === undefined) {
      throw new Error('The onboarding window is not open: call open_onboarding_window first.');
    }
    return window;
  };

  // ---------------------------------------------------------------------------
  // The prompt
  // ---------------------------------------------------------------------------

  server.registerPrompt(
    ONBOARDING_PROMPT_NAME,
    {
      title: 'Onboard a company, step by step',
      description:
        'Walks you through setting a company up for Integr8 in eleven stages, asking before every change, with an optional window beside the terminal. Give the company’s short name to carry on where you stopped.',
      argsSchema: {
        slug: z
          .string()
          .optional()
          .describe('The company’s short name; leave it out for a new company.'),
      },
    },
    ({ slug }) => ({
      messages: [{ role: 'user', content: { type: 'text', text: onboardingPrompt(slug?.trim()) } }],
    }),
  );

  server.registerPrompt(
    EDIT_PROMPT_NAME,
    {
      title: 'Change a company after onboarding',
      description:
        'Lists the companies this API lets you reach (test, in setup, reopened or live), reads the chosen one and opens the window, then changes it one area at a time, asking before every change. A live company is reached for its setup only, never its people or business.',
      argsSchema: {
        slug: z.string().optional().describe('The company’s short name; leave it out to choose.'),
      },
    },
    ({ slug }) => ({
      messages: [{ role: 'user', content: { type: 'text', text: editPrompt(slug?.trim()) } }],
    }),
  );

  // ---------------------------------------------------------------------------
  // Progress
  // ---------------------------------------------------------------------------

  server.registerTool(
    'set_onboarding_folder',
    {
      title: 'Choose where the onboarding progress is saved',
      description:
        'Sets the folder on this computer where the progress files go (one per company, <short name>.json), for this session. There is no default: ask the person for the folder first, every session, before get_onboarding, update_onboarding or open_onboarding_window. The folder is made if it is missing. The files hold real names, emails and decisions, so a folder inside a git repository is warned about. Lists the companies already saved there.',
      inputSchema: {
        folder: z
          .string()
          .min(1)
          .max(1024)
          .describe('The full folder path the person gave, on this computer.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (input) =>
      local(() => {
        const folder = checkProgressFolder(input.folder);
        prepareProgressFolder(folder);
        progressFolder = folder;
        const saved = progressSlugs(folder);
        const repository = repositoryAround(folder);
        return text(
          [
            `Onboarding progress is saved in ${folder} for this session.`,
            saved.length === 0
              ? 'No company has progress saved there yet.'
              : `Progress saved there: ${saved.join(', ')}.`,
            ...(repository === undefined
              ? []
              : [
                  `Warning: this folder is inside the git repository ${repository}. The files hold real names and emails: make sure git ignores them, or choose another folder.`,
                ]),
          ].join('\n'),
        );
      })(),
  );

  server.registerTool(
    'get_onboarding',
    {
      title: 'Where a company’s onboarding stands',
      description:
        'Reads the onboarding progress kept in the folder chosen with set_onboarding_folder for a company (stages, notes, decisions), so a run picks up where the last stopped. Says so when none was started; start at stage 1 then.',
      inputSchema: { slug: slugInput },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (input) =>
      local(() => {
        const progress = readProgress(input.slug, needFolder());
        return text(
          progress === undefined
            ? `No onboarding of ${input.slug} is saved in ${needFolder()}. Start at stage 1 (company); update_onboarding keeps the progress.`
            : describeProgress(progress),
        );
      })(),
  );

  server.registerTool(
    'update_onboarding',
    {
      title: 'Keep the onboarding’s progress',
      description:
        'Records progress for a company in the folder chosen with set_onboarding_folder: the stage being worked on, a stage’s status (todo, doing, done, skipped), a short note of what was done or decided, and short decisions by key (an empty value removes one). Never put a password, code or key in it: such a note is refused. Starts the file on first use. The window, if open for this company, follows it.',
      inputSchema: {
        slug: slugInput,
        stage: z.enum(STAGE_KEYS).optional().describe('Move to this stage.'),
        status: z.enum(STAGE_STATUSES).optional(),
        stageOf: z
          .enum(STAGE_KEYS)
          .optional()
          .describe('Which stage status and note are for; the current stage when left out.'),
        note: z.string().max(2000).optional(),
        decisions: z.record(z.string().max(64), z.string().max(2000)).optional(),
        companyId: z.string().uuid().optional(),
        name: z.string().max(200).optional(),
        language: z.enum(['en', 'ar']).optional(),
        edit: z
          .object({ area: z.enum(STAGE_KEYS), note: z.string().min(1).max(2000) })
          .optional()
          .describe(
            'With /edit-company: a change made after onboarding, logged with its area and a short note of what changed. The stages stay as onboarding left them.',
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (input) =>
      guarded((context) => {
        try {
          const folder = needFolder();
          const current = readProgress(input.slug, folder) ?? newProgress(input.slug);
          const next = applyUpdate(current, {
            ...(input.stage === undefined ? {} : { stage: input.stage }),
            ...(input.status === undefined ? {} : { status: input.status }),
            ...(input.stageOf === undefined ? {} : { stageOf: input.stageOf }),
            ...(input.note === undefined ? {} : { note: input.note }),
            ...(input.decisions === undefined ? {} : { decisions: input.decisions }),
            ...(input.companyId === undefined ? {} : { companyId: input.companyId }),
            ...(input.name === undefined ? {} : { name: input.name }),
            ...(input.language === undefined ? {} : { language: input.language }),
            ...(input.edit === undefined ? {} : { edit: input.edit }),
            api: context.connection.api,
          });
          writeProgress(next, folder);
          if (window?.session.slug === input.slug) {
            if (input.name !== undefined) {
              window.session.preview.companyName = next.name ?? input.slug;
            }
            window.session.followProgress(next);
          }
          return Promise.resolve(text(describeProgress(next)));
        } catch (error) {
          return error instanceof ProgressError
            ? Promise.resolve(failure(error.message))
            : Promise.reject(error instanceof Error ? error : new Error(String(error)));
        }
      }),
  );

  // ---------------------------------------------------------------------------
  // The window
  // ---------------------------------------------------------------------------

  server.registerTool(
    'open_onboarding_window',
    {
      title: 'Open the onboarding window',
      description:
        'Opens a page in the person’s browser, served by this program on their own computer (127.0.0.1, a secret address): the stages on one side, the question you are asking in the middle (answered there or in the terminal), and a preview of the company’s desktop app, forms, people and checklist. Offer it at the start; open it only if the person wants it. English or Arabic.',
      inputSchema: {
        slug: slugInput,
        language: z.enum(['en', 'ar']).optional(),
        mode: z
          .enum(['onboard', 'edit'])
          .optional()
          .describe(
            'edit for /edit-company: the areas to change instead of the stages, each open, closed or changed.',
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (input) =>
      local(async () => {
        const progress = readProgress(input.slug, needFolder()) ?? newProgress(input.slug);
        if (input.language !== undefined) {
          progress.language = input.language;
        }
        if (window !== undefined) {
          await window.server.close();
          window = undefined;
        }
        const session = new OnboardingSession(progress);
        if (input.mode === 'edit') {
          session.startEditing();
        }
        const started = await startOnboardingWindow(session);
        window = { session, server: started };
        const opened = await deps.openUrl(started.url);
        return text(
          opened
            ? `The onboarding window is open in the browser for ${input.slug}. Put each question there with update_onboarding_window, then wait_for_onboarding_answer.`
            : `Could not open a browser. Ask the person to open this address themselves (it works only on this computer): ${started.url}`,
        );
      })(),
  );

  const previewInput = {
    companyName: z.string().max(200).optional(),
    logoPath: z
      .string()
      .max(1024)
      .optional()
      .describe('Absolute path of the logo the person gave (PNG, JPEG or WebP).'),
    brandColour: z.string().regex(HEX).optional(),
    shellColour: z.string().regex(HEX).optional(),
    showCompanyName: z.boolean().optional(),
    shownTabs: z.array(z.string().max(64)).max(200).optional(),
    assistant: z.boolean().optional(),
    forms: z
      .array(
        z.object({
          title: z.string().max(200),
          status: z.string().max(100),
          monthly: z
            .boolean()
            .optional()
            .describe('Filled once per person per month (settings.period "month").'),
        }),
      )
      .max(200)
      .optional(),
    formsPreviewUrl: z
      .string()
      .regex(FORMS_PREVIEW_URL)
      .optional()
      .describe('The address open_preview gave, so the window links to the form preview.'),
    roles: z
      .array(z.object({ name: z.string().max(200), description: z.string().max(500).optional() }))
      .max(100)
      .optional(),
    people: z
      .array(
        z.object({
          name: z.string().max(200).optional(),
          email: z.string().max(320),
          role: z.string().max(100),
        }),
      )
      .max(500)
      .optional(),
    website: z
      .object({
        repoPath: z
          .string()
          .max(500)
          .optional()
          .describe('The website repository on this computer.'),
        host: z.string().max(100).optional().describe('Where the website runs, such as Vercel.'),
        variables: z
          .array(
            z.object({
              name: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/u),
              value: z.string().max(500).optional(),
              copyFrom: z
                .string()
                .max(500)
                .optional()
                .describe(
                  'For a secret (the website key): the file on this computer the person copies the value from themselves, such as the website’s .env.local. Never the value.',
                ),
            }),
          )
          .max(20)
          .default([]),
        steps: z.array(z.string().max(300)).max(12).default([]),
      })
      .optional()
      .describe(
        'The website stage: where the website is, and the settings its host needs (name and value, or copyFrom for a secret) with the steps to add them. Never a key, token or password: give copyFrom instead.',
      ),
    checklist: z
      .array(z.object({ text: z.string().max(300), done: z.boolean() }))
      .max(100)
      .optional(),
    settings: z
      .array(z.object({ label: z.string().max(100), value: z.string().max(300) }))
      .max(50)
      .optional(),
  };

  /** Reads the company back from the API into the preview. */
  const fillFromCompany = async (context: DevContext, preview: PreviewState) => {
    const chosen = needCompany();
    const detail = await context.connection.staff({
      method: 'GET',
      path: `/v1/platform/companies/${chosen.id}`,
    });
    if (detail.status !== 200) {
      throw new Error(`Reading the company failed:\n${describeAnswer(detail)}`);
    }
    const company = detail.body as {
      name: string;
      isTest: boolean;
      phase: 'setup' | 'demo' | 'published';
      setupOpenUntil: string | null;
      settings: { tabs: string[] };
      featureFlags: Record<string, boolean>;
      invitations: { email: string; role: string }[];
      roleCounts?: Record<string, number>;
    };
    preview.companyName = company.name;
    preview.phase = company.isTest
      ? 'test'
      : company.phase !== 'published'
        ? company.phase
        : company.setupOpenUntil !== null && Date.parse(company.setupOpenUntil) > Date.now()
          ? 'reopened'
          : 'live';
    if (company.roleCounts !== undefined) {
      preview.roleCounts = company.roleCounts;
    }
    preview.shownTabs = company.settings.tabs;
    preview.modules = company.featureFlags;
    preview.people = company.invitations.map((item) => ({ email: item.email, role: item.role }));
    const asCompany = (path: string) =>
      context.connection.as({
        tenantId: chosen.id,
        person: COMPANY,
        purpose: 'showing the company’s setup in the onboarding window',
        method: 'GET',
        path,
      });
    const settings = await asCompany('/v1/settings');
    if (settings.status === 200) {
      const body = settings.body as {
        brandColour: string | null;
        shellColour: string | null;
        showCompanyName: boolean;
        aiDesktopEnabled: boolean;
        timezone: string;
        currency: string;
        kmRate: number | string | null;
        websiteUrl: string | null;
      };
      if (body.brandColour !== null) {
        preview.brandColour = body.brandColour;
      }
      if (body.shellColour !== null) {
        preview.shellColour = body.shellColour;
      }
      preview.showCompanyName = body.showCompanyName;
      preview.assistant = body.aiDesktopEnabled;
      preview.settings = [
        { label: 'Time zone', value: body.timezone },
        { label: 'Currency', value: body.currency },
        { label: 'Rate per km', value: body.kmRate === null ? '—' : String(body.kmRate) },
        { label: 'Website', value: body.websiteUrl ?? '—' },
      ];
    }
    const forms = await asCompany('/v1/forms');
    if (forms.status === 200) {
      preview.forms = (
        forms.body as {
          items: {
            title: string;
            latestPublishedAt: string | null;
            hasDraft: boolean;
            period: string | null;
          }[];
        }
      ).items.map((form) => ({
        title: form.title,
        monthly: form.period === 'month',
        status:
          form.latestPublishedAt === null
            ? 'draft'
            : form.hasDraft
              ? 'published, draft'
              : 'published',
      }));
    }
    const roles = await asCompany('/v1/roles');
    if (roles.status === 200) {
      preview.roles = (
        roles.body as { items: { name: string; description: string | null; baseRole: string }[] }
      ).items.map((role) => ({
        name: role.name,
        description: role.description ?? `based on ${role.baseRole}`,
      }));
    }
  };

  server.registerTool(
    'update_onboarding_window',
    {
      title: 'Ask in the onboarding window, or change its preview',
      description:
        'Puts a question in the window (short text; choices when there are some, each with a description of what choosing it does; multiple for several; allowText for a free answer) or takes it away (clearQuestion, when the person answered in the terminal), and changes the preview. fromCompany: true reads the chosen company back from the API (name, tabs, modules, colours, settings, forms, roles, people waiting); give what the API does not hold yourself (logoPath, formsPreviewUrl, checklist). Nothing secret goes here.',
      inputSchema: {
        question: z
          .object({
            text: z.string().min(1).max(2000),
            choices: z
              .array(
                z.object({
                  value: z.string().max(200),
                  label: z.string().max(300),
                  description: z
                    .string()
                    .max(600)
                    .optional()
                    .describe(
                      'What choosing it does and what follows from it, in a sentence or two, shown under the label. Give one for every choice.',
                    ),
                  colour: z
                    .string()
                    .regex(HEX)
                    .optional()
                    .describe(
                      'In a colour question, this choice’s colour as #rrggbb: shown as a swatch and tried on the preview when picked.',
                    ),
                }),
              )
              .max(30)
              .optional(),
            multiple: z.boolean().optional(),
            allowText: z
              .boolean()
              .optional()
              .describe(
                'A free answer. A colour question allows one by default: the person may pick a colour of their own, sent as #rrggbb.',
              ),
            colour: z
              .enum(['brand', 'shell'])
              .optional()
              .describe(
                'Makes it a colour question for the brand colour (buttons, highlights) or the shell colour (the side menu): every choice gives its colour, and the person sees each one on the preview before sending.',
              ),
          })
          .optional(),
        clearQuestion: z.boolean().optional(),
        fromCompany: z.boolean().optional(),
        area: z
          .enum(STAGE_KEYS)
          .optional()
          .describe('Edit mode: the area being worked on now, marked in the window.'),
        ...previewInput,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (input) =>
      guarded(async (context) => {
        const open = needWindow();
        const session = open.session;
        const preview = session.preview;
        if (input.fromCompany === true) {
          await fillFromCompany(context, preview);
        }
        if (input.area !== undefined) {
          session.area = input.area;
        }
        if (input.logoPath !== undefined) {
          const problem = pictureProblem(input.logoPath);
          if (problem !== undefined) {
            return failure(problem);
          }
          session.logo = {
            bytes: readFileSync(input.logoPath),
            type: PICTURE_TYPES[extname(input.logoPath).toLowerCase()] ?? 'image/png',
          };
        }
        if (input.website !== undefined) {
          const problem = websiteProblem(input.website);
          if (problem !== undefined) {
            return failure(problem);
          }
        }
        const simple = [
          'companyName',
          'brandColour',
          'shellColour',
          'showCompanyName',
          'shownTabs',
          'assistant',
          'forms',
          'formsPreviewUrl',
          'roles',
          'people',
          'website',
          'checklist',
          'settings',
        ] as const;
        for (const key of simple) {
          if (input[key] !== undefined) {
            Object.assign(preview, { [key]: input[key] });
          }
        }
        let asked = '';
        if (input.clearQuestion === true) {
          session.clearQuestion();
          asked = ' The question was taken away.';
        } else if (input.question !== undefined) {
          const colour = input.question.colour;
          const choices = (input.question.choices ?? []).map(
            ({ value, label, description, colour: shade }) => ({
              value,
              label,
              ...(description === undefined ? {} : { description }),
              ...(colour === undefined || shade === undefined
                ? {}
                : { colour: shade.toLowerCase() }),
            }),
          );
          if (colour !== undefined && input.question.multiple === true) {
            return failure('A colour question takes one colour: leave multiple out.');
          }
          session.ask({
            text: input.question.text,
            choices,
            multiple: input.question.multiple === true,
            allowText: input.question.allowText ?? (colour !== undefined || choices.length === 0),
            ...(colour === undefined ? {} : { colour }),
          });
          asked = ' The question is in the window: call wait_for_onboarding_answer.';
        } else {
          session.changed();
        }
        return text(`The window was updated.${asked}`);
      }),
  );

  server.registerTool(
    'wait_for_onboarding_answer',
    {
      title: 'Wait for the person’s answer in the window',
      description: `Waits for the answer to the question in the onboarding window, up to ${String(ANSWER_WAIT_DEFAULT_SECONDS)} seconds by default (at most ${String(ANSWER_WAIT_MAX_SECONDS)}). Says "no answer yet" when the time runs out: if the person answered in the terminal instead, use that and call update_onboarding_window with clearQuestion; otherwise call this again.`,
      inputSchema: {
        seconds: z.number().int().min(1).max(ANSWER_WAIT_MAX_SECONDS).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (input) =>
      local(async () => {
        const open = needWindow();
        if (open.session.question === undefined) {
          return text('No question is in the window. Ask one with update_onboarding_window.');
        }
        const answer = await open.session.waitForAnswer(
          (input.seconds ?? ANSWER_WAIT_DEFAULT_SECONDS) * 1000,
        );
        if (answer === undefined) {
          return text(
            window === undefined
              ? 'The window was closed.'
              : 'No answer yet. If the person answered in the terminal, use that (and clear the question); otherwise wait again.',
          );
        }
        return text(
          [
            `Answered in the window: "${answer.question}"`,
            ...(answer.choices.length === 0 ? [] : [`Chosen: ${answer.choices.join(', ')}`]),
            ...(answer.text === '' ? [] : [`Written: ${answer.text}`]),
          ].join('\n'),
        );
      })(),
  );

  server.registerTool(
    'close_onboarding_window',
    {
      title: 'Close the onboarding window',
      description:
        'Stops the window’s page server; the browser tab shows it was closed. The progress stays in its folder.',
      inputSchema: {},
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    () =>
      local(async () => {
        if (window === undefined) {
          return text('The onboarding window is not open.');
        }
        await window.server.close();
        window = undefined;
        return text('The onboarding window is closed.');
      })(),
  );

  registerGoLive(server, {
    guarded,
    needCompany,
    describeAnswer,
    session: () => window?.session,
  });

  // ---------------------------------------------------------------------------
  // The company's apps (P47 D2)
  // ---------------------------------------------------------------------------

  server.registerTool(
    'start_app_build',
    {
      title: 'Switch the company’s apps on and start its build',
      description:
        'For a REAL company in setup only (the API refuses it once published, and test companies get no apps): switches its own desktop and phone apps on, which starts their first build, or, when they are on already, starts a new build. Builds take a while and use Integr8’s build minutes: ask the person first and call with confirmed: true only after their yes. The logo, app icon and colours should be final, since the build carries them.',
      inputSchema: {
        confirmed: z
          .literal(true)
          .describe('Only true, after the person agreed to start the build.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    () =>
      guarded(async (context) => {
        const chosen = needCompany();
        const detail = await context.connection.staff({
          method: 'GET',
          path: `/v1/platform/companies/${chosen.id}`,
        });
        if (detail.status !== 200) {
          return failure(`Reading the company failed:\n${describeAnswer(detail)}`);
        }
        const company = detail.body as {
          isTest: boolean;
          phase: string;
          settings: { appsEnabled: boolean };
        };
        if (company.isTest) {
          return failure('A test company gets no apps of its own.');
        }
        if (company.phase !== 'setup') {
          return failure(
            company.phase === 'demo'
              ? 'The company is in a demo: its apps are built from the staff app (company page, Apps) until the demo has ended.'
              : 'The company is published: its apps are built from the staff app (company page, Apps).',
          );
        }
        if (!company.settings.appsEnabled) {
          const answer = await context.connection.staff({
            method: 'PATCH',
            path: `/v1/platform/companies/${chosen.id}/settings`,
            body: { appsEnabled: true },
          });
          if (answer.status !== 200) {
            return failure(`The apps were not switched on:\n${describeAnswer(answer)}`);
          }
          return text(
            `${chosen.name}’s apps are switched on and their first build has started. Check later with get_app_release.\n${describeAnswer(answer)}`,
          );
        }
        const answer = await context.connection.staff({
          method: 'POST',
          path: `/v1/platform/companies/${chosen.id}/app-builds`,
        });
        if (answer.status !== 200) {
          return failure(`The build did not start:\n${describeAnswer(answer)}`);
        }
        const build = answer.body as {
          status: string;
          runUrl: string | null;
          message: string | null;
        };
        return text(
          build.status === 'started'
            ? `A new build of ${chosen.name}’s apps has started${build.runUrl === null ? '' : ` (${build.runUrl})`}. Check later with get_app_release.`
            : `The build did not start: ${build.status}${build.message === null ? '' : `, ${build.message}`}.`,
        );
      }),
  );

  server.registerTool(
    'get_app_release',
    {
      title: 'The company’s newest installers',
      description:
        'For the chosen company (a real company in setup): its newest released installers (desktop and phone), with download links, or that none is released yet. A build takes a while; ask again later.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    () =>
      guarded(async (context) => {
        const chosen = needCompany();
        const answer = await context.connection.staff({
          method: 'GET',
          path: `/v1/platform/companies/${chosen.id}/apps`,
        });
        if (answer.status !== 200) {
          return failure(`The installers could not be read:\n${describeAnswer(answer)}`);
        }
        const body = answer.body as
          | {
              status: 'found';
              release: {
                version: string;
                installers: { name: string; url: string; platform: string; kind: string }[];
              };
            }
          | { status: 'none' | 'unavailable' };
        if (body.status === 'found') {
          return text(
            [
              `${chosen.name}’s apps, version ${body.release.version}:`,
              ...body.release.installers.map(
                (item) => `- ${item.platform} ${item.kind}: ${item.name} (${item.url})`,
              ),
            ].join('\n'),
          );
        }
        if (body.status === 'none') {
          return text(
            `No release of ${chosen.name}’s apps yet. A build takes a while; ask again later.`,
          );
        }
        return text(
          'The releases cannot be read on this server (APP_RELEASES is off or GitHub did not answer).',
        );
      }),
  );

  return {
    close: async () => {
      if (window !== undefined) {
        await window.server.close();
        window = undefined;
      }
    },
  };
}
