import { readFileSync, statSync } from 'node:fs';
import { extname, isAbsolute } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { failure, text } from '@integr8/forms-ai/tools';
import { z } from 'zod';
import type { ApiAnswer, Person } from './connection.js';
import type { DevContext } from './server.js';

/**
 * Setting up a real company (P46).
 *
 * A real company starts in its setup phase. Until Integr8 staff publish it
 * from the staff app, this server may make it, set its look, data, modules and
 * tabs, roles, job types and forms, and add its people, whose invitations are
 * held until it is published. Publishing is never done from here: it is the
 * staff app's, and it ends this server's access. The API enforces all of it;
 * these tools only make the usual steps one call each.
 */

export interface SetupToolDeps {
  guarded: (work: (context: DevContext) => Promise<CallToolResult>) => Promise<CallToolResult>;
  needCompany: () => { id: string; name: string; slug: string };
  describeAnswer: (answer: ApiAnswer, extra?: string[]) => string;
}

const COMPANY: Person = { key: 'company', label: 'company' };

export const ROLES = [
  'owner',
  'admin',
  'dispatcher',
  'engineer',
  'hr_manager',
  'inventory_manager',
  'accountant',
  'viewer',
] as const;

/** The pictures a company's look takes, by file extension. */
const PICTURE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};
const MAX_PICTURE_BYTES = 5 * 1024 * 1024;

/** Why a path is not sent as a logo or icon, or undefined when it may be. */
export function pictureProblem(path: string): string | undefined {
  if (!isAbsolute(path)) {
    return `Give the absolute path of the picture (${path}).`;
  }
  if (PICTURE_TYPES[extname(path).toLowerCase()] === undefined) {
    return `${path}: only PNG, JPEG or WebP pictures are used for a logo or icon.`;
  }
  try {
    const size = statSync(path);
    if (!size.isFile()) {
      return `${path} is not a file.`;
    }
    if (size.size > MAX_PICTURE_BYTES) {
      return `${path} is larger than 5 MB.`;
    }
  } catch {
    return `There is no file at ${path}.`;
  }
  return undefined;
}

interface CompanyDetail {
  id: string;
  name: string;
  slug: string;
  isTest: boolean;
  phase: 'setup' | 'demo' | 'published';
  setupOpenUntil: string | null;
  settings: { websiteUrl: string | null; tabs: string[]; appsEnabled: boolean };
  invitations: { email: string; role: string }[];
  featureFlags: Record<string, boolean>;
}

export function registerSetupTools(server: McpServer, deps: SetupToolDeps): void {
  const { guarded, needCompany, describeAnswer } = deps;

  const detail = async (context: DevContext, tenantId: string): Promise<CompanyDetail> => {
    const answer = await context.connection.staff({
      method: 'GET',
      path: `/v1/platform/companies/${tenantId}`,
    });
    if (answer.status !== 200) {
      throw new Error(`Reading the company failed:\n${describeAnswer(answer)}`);
    }
    return answer.body as CompanyDetail;
  };

  server.registerTool(
    'create_company',
    {
      title: 'Create a real company, in setup',
      description:
        'Creates a REAL company (not a test company) for Integr8 to set up: it starts in its setup phase, so this server may set it up (set_company_setup, add_member, call_api as "company" for branding, roles, job types and forms) and its owner’s invitation is held. Nobody is emailed and nobody can sign in until Integr8 staff press Publish in the staff app (company page, Setup), which sends the invitations and ends this server’s access. It starts with no job types and no switchable menu tab shown (unless tabs are given), so nothing is there that the person did not choose; ask for them. Before calling: confirm the name, slug, owner email, website and plan with the person, and on production say what you are about to do and wait for their yes. Then call use_company with the slug.',
      inputSchema: {
        name: z.string().min(1).max(200).describe('The company’s name, as its people will see it.'),
        slug: z
          .string()
          .min(2)
          .max(63)
          .regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/u)
          .describe('Short name: lower case letters, digits and hyphens. Fixed for good.'),
        ownerEmail: z
          .string()
          .max(320)
          .optional()
          .describe(
            'The owner’s email; invited when published. Leave it out only when the person chose to show the company a demo first: its real people, the owner included, are then added after the demo.',
          ),
        websiteUrl: z.string().max(2048).optional().describe('The company’s website, https.'),
        plan: z
          .string()
          .regex(/^[a-z][a-z0-9_]{1,39}$/u)
          .describe(
            'The plan key the person chose, from the staff app’s Plans page. Required: there is no default plan.',
          ),
        tabs: z
          .array(z.string().max(64))
          .max(200)
          .optional()
          .describe(
            'Menu tabs to show, by navigation key, only as the person chose them; absent shows none (the modules stage asks).',
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (input) =>
      guarded(async (context) => {
        const answer = await context.connection.staff({
          method: 'POST',
          path: '/v1/platform/companies',
          body: {
            name: input.name,
            slug: input.slug,
            ...(input.ownerEmail === undefined ? {} : { ownerEmail: input.ownerEmail }),
            isTest: false,
            sendInvitation: false,
            ...(input.websiteUrl === undefined ? {} : { websiteUrl: input.websiteUrl }),
            plan: input.plan,
            // Nothing the person did not choose: the API would otherwise seed
            // five starter job types and show every tab. The modules and forms
            // stages ask for both.
            tabs: input.tabs ?? [],
            jobTypes: [],
          },
        });
        if (answer.status !== 201) {
          return failure(`The company was not created:\n${describeAnswer(answer)}`);
        }
        const made = answer.body as { company: { id: string; name: string; slug: string } };
        return text(
          [
            `Created ${made.company.name} (${made.company.slug}, ${made.company.id}), in setup.`,
            input.ownerEmail === undefined
              ? 'It has no owner yet: one is added after its demo, before it is published.'
              : `Its owner (${input.ownerEmail}) is invited when Integr8 staff publish it.`,
            '',
            `Next: use_company ${made.company.slug}, then get_setup_checklist.`,
          ].join('\n'),
        );
      }),
  );

  server.registerTool(
    'set_company_setup',
    {
      title: 'Set a company’s modules, tabs, website and assistant',
      description:
        'For the chosen company (a test company, or a real one in setup): the menu tabs it shows (which also switch their modules), single modules by flag key (e.g. "crm": true), its website address and whether its desktop and phone apps show the assistant. Its apps are switched on and built with start_app_build (after the person agrees); how its phone app is published stays the staff app’s. Branding (logo, colours, theme, name) is set as the company: call_api PATCH /v1/settings as "company".',
      inputSchema: {
        tabs: z.array(z.string().max(64)).max(200).optional(),
        modules: z.record(z.string().max(64), z.boolean()).optional(),
        websiteUrl: z.string().max(2048).nullable().optional(),
        assistantOnDesktop: z.boolean().optional(),
        assistantOnPhone: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (input) =>
      guarded(async (context) => {
        const chosen = needCompany();
        const done: string[] = [];
        if (input.tabs !== undefined) {
          const answer = await context.connection.staff({
            method: 'PUT',
            path: `/v1/platform/companies/${chosen.id}/tabs`,
            body: { tabs: input.tabs },
          });
          if (answer.status !== 200) {
            return failure(`The tabs were not set:\n${describeAnswer(answer)}`);
          }
          done.push(`tabs: ${input.tabs.length === 0 ? 'none' : input.tabs.join(', ')}`);
        }
        for (const [key, enabled] of Object.entries(input.modules ?? {})) {
          const answer = await context.connection.staff({
            method: 'PUT',
            path: `/v1/platform/companies/${chosen.id}/flags/${key}`,
            body: { enabled },
          });
          if (answer.status !== 200) {
            return failure(
              `${done.length === 0 ? '' : `Done so far: ${done.join('; ')}.\n`}The module ${key} was not set:\n${describeAnswer(answer)}`,
            );
          }
          done.push(`${key} ${enabled ? 'on' : 'off'}`);
        }
        const settings = {
          ...(input.websiteUrl === undefined ? {} : { websiteUrl: input.websiteUrl }),
          ...(input.assistantOnDesktop === undefined
            ? {}
            : { aiDesktopEnabled: input.assistantOnDesktop }),
          ...(input.assistantOnPhone === undefined
            ? {}
            : { aiMobileEnabled: input.assistantOnPhone }),
        };
        if (Object.keys(settings).length > 0) {
          const answer = await context.connection.staff({
            method: 'PATCH',
            path: `/v1/platform/companies/${chosen.id}/settings`,
            body: settings,
          });
          if (answer.status !== 200) {
            return failure(
              `${done.length === 0 ? '' : `Done so far: ${done.join('; ')}.\n`}The settings were not changed:\n${describeAnswer(answer)}`,
            );
          }
          done.push(`settings: ${Object.keys(settings).join(', ')}`);
        }
        return text(
          done.length === 0 ? 'Nothing to change.' : `${chosen.name}: ${done.join('; ')}.`,
        );
      }),
  );

  server.registerTool(
    'set_branding',
    {
      title: 'Give the company its look: logo, app icon, colours, theme',
      description:
        'For the chosen company (a test company, or a real one in setup or reopened): uploads a logo and a square app icon (PNG, JPEG or WebP from this computer, absolute paths; the icon at least 512 × 512) and sets the brand colour, the shell colour (#RRGGBB), the default theme and whether the name shows beside the logo. The company’s own apps wear them; its next app build picks up the icon. Ask the person for the files and colours; never invent a logo.',
      inputSchema: {
        logoPath: z.string().max(1024).optional(),
        appIconPath: z.string().max(1024).optional(),
        brandColour: z
          .string()
          .regex(/^#[0-9a-fA-F]{6}$/u)
          .optional()
          .describe('The accent colour, #RRGGBB.'),
        shellColour: z
          .string()
          .regex(/^#[0-9a-fA-F]{6}$/u)
          .optional()
          .describe('The colour of the app frame, #RRGGBB.'),
        defaultTheme: z.enum(['light', 'dark', 'system']).optional(),
        showCompanyName: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (input) =>
      guarded(async (context) => {
        const chosen = needCompany();
        for (const path of [input.logoPath, input.appIconPath]) {
          const problem = path === undefined ? undefined : pictureProblem(path);
          if (problem !== undefined) {
            return failure(problem);
          }
        }
        const as = (request: {
          method: string;
          path: string;
          body?: unknown;
          idempotent?: boolean;
        }) =>
          context.connection.as({
            tenantId: chosen.id,
            person: COMPANY,
            purpose: 'giving the company its look while it is set up',
            ...request,
          });
        const upload = async (path: string): Promise<string> => {
          const bytes = new Uint8Array(readFileSync(path));
          const started = await as({
            method: 'POST',
            path: '/v1/media',
            idempotent: true,
            body: {
              contentType: PICTURE_TYPES[extname(path).toLowerCase()],
              byteSize: bytes.length,
            },
          });
          if (started.status !== 201) {
            throw new Error(`Starting the upload of ${path} failed:
${describeAnswer(started)}`);
          }
          const { media, upload: link } = started.body as {
            media: { id: string };
            upload: { url: string; headers: Record<string, string> };
          };
          const sent = await context.connection.upload({
            as: 'upload link',
            url: link.url,
            headers: link.headers,
            bytes,
          });
          if (sent.status < 200 || sent.status >= 300) {
            throw new Error(`Sending ${path}: the upload link answered ${String(sent.status)}.`);
          }
          const completed = await as({ method: 'POST', path: `/v1/media/${media.id}/complete` });
          if (completed.status !== 200) {
            throw new Error(`Confirming the upload of ${path} failed:
${describeAnswer(completed)}`);
          }
          return media.id;
        };

        const body: Record<string, unknown> = {
          ...(input.brandColour === undefined ? {} : { brandColour: input.brandColour }),
          ...(input.shellColour === undefined ? {} : { shellColour: input.shellColour }),
          ...(input.defaultTheme === undefined ? {} : { defaultTheme: input.defaultTheme }),
          ...(input.showCompanyName === undefined
            ? {}
            : { showCompanyName: input.showCompanyName }),
        };
        if (input.logoPath !== undefined) {
          body.logoMediaId = await upload(input.logoPath);
        }
        if (input.appIconPath !== undefined) {
          body.appIconMediaId = await upload(input.appIconPath);
        }
        if (Object.keys(body).length === 0) {
          return text('Nothing to change.');
        }
        const saved = await as({ method: 'PATCH', path: '/v1/settings', body });
        if (saved.status !== 200) {
          return failure(`The look was not saved:
${describeAnswer(saved)}`);
        }
        return text(`${chosen.name}: ${Object.keys(body).join(', ')} saved.`);
      }),
  );

  server.registerTool(
    'add_member',
    {
      title: 'Add a person to the company',
      description:
        'Invites a person to the chosen company with a built-in role. In a real company in setup the invitation is held: nobody is emailed until Integr8 staff publish the company. In a test company the email goes to its outbox (read_outbox). Confirm each person’s email and role with the person first; you never see or set a password.',
      inputSchema: {
        email: z.string().min(3).max(320),
        role: z.enum(ROLES),
        purpose: z.string().min(3).max(300).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (input) =>
      guarded(async (context) => {
        const chosen = needCompany();
        const answer = await context.connection.as({
          tenantId: chosen.id,
          person: COMPANY,
          purpose: input.purpose ?? 'adding the company’s people while it is set up',
          method: 'POST',
          path: '/v1/members/invitations',
          body: { email: input.email, role: input.role },
          idempotent: true,
        });
        if (answer.status !== 201) {
          return failure(`${input.email} was not added:\n${describeAnswer(answer)}`);
        }
        const made = answer.body as { held?: boolean; emailed: boolean | null };
        return text(
          made.held === true
            ? `Added ${input.email} as ${input.role}; invited when the company is published.`
            : `Invited ${input.email} as ${input.role}${made.emailed === true ? ' (emailed)' : ''}.`,
        );
      }),
  );

  server.registerTool(
    'get_setup_checklist',
    {
      title: 'What the company still needs before it is published',
      description:
        'For the chosen company: its phase (setup, published, reopened), website, tabs and modules, the people waiting for their invitations, its forms and job types, and what is still missing. Publishing itself is Integr8 staff’s, from the staff app; tell the person when the list is done.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    () =>
      guarded(async (context) => {
        const chosen = needCompany();
        const company = await detail(context, chosen.id);
        const asCompany = (path: string) =>
          context.connection.as({
            tenantId: chosen.id,
            person: COMPANY,
            purpose: 'reading what the company’s setup still needs',
            method: 'GET',
            path,
          });
        const forms = await asCompany('/v1/forms');
        const jobTypes = await asCompany('/v1/job-types');
        const count = (answer: ApiAnswer) =>
          answer.status === 200 ? (answer.body as { items: unknown[] }).items.length : undefined;
        const formCount = count(forms);
        const jobTypeCount = count(jobTypes);

        const phase = company.isTest
          ? 'test company (never published)'
          : company.phase === 'setup'
            ? 'in setup'
            : company.phase === 'demo'
              ? 'in a DEMO (its setup only; made-up people are trying it, so changes reach them at once)'
              : company.setupOpenUntil !== null
                ? `published, reopened for setup until ${company.setupOpenUntil} (setup routes only)`
                : 'published and LIVE (its setup only; its people are the staff app’s)';
        const modulesOn = Object.entries(company.featureFlags)
          .filter(([, on]) => on)
          .map(([key]) => key);
        const owner = company.invitations.find((item) => item.role === 'owner');
        const missing = [
          ...(company.settings.websiteUrl === null ? ['a website address (optional)'] : []),
          ...(owner === undefined && company.phase !== 'demo'
            ? [
                'an owner waiting for an invitation, or already in (not needed before a demo: it is added after it)',
              ]
            : []),
          ...(company.settings.tabs.length === 0 ? ['the menu tabs it shows'] : []),
          ...(formCount === 0 ? ['at least one published form'] : []),
          ...(jobTypeCount === 0 ? ['job types'] : []),
          ...(company.isTest || company.settings.appsEnabled
            ? []
            : [
                'its own apps switched on and built (start_app_build, after the person agrees): publishing needs them',
              ]),
        ];
        return text(
          [
            `${company.name} (${company.slug}): ${phase}.`,
            `Website: ${company.settings.websiteUrl ?? 'none'}`,
            `Tabs: ${company.settings.tabs.length === 0 ? 'none chosen yet (only the dashboard, forms and branding show)' : company.settings.tabs.join(', ')}`,
            `Modules on: ${modulesOn.length === 0 ? 'none' : modulesOn.join(', ')}`,
            `Forms: ${formCount === undefined ? `not readable (${String(forms.status)})` : String(formCount)}`,
            `Job types: ${jobTypeCount === undefined ? `not readable (${String(jobTypes.status)})` : String(jobTypeCount)}`,
            `Waiting for invitations: ${company.invitations.length === 0 ? 'nobody' : company.invitations.map((item) => `${item.email} (${item.role})`).join(', ')}`,
            '',
            missing.length === 0
              ? 'Nothing obvious is missing. When the person is happy, Integr8 staff publish it in the staff app (company page, Setup).'
              : `Still to do:\n${missing.map((item) => `- ${item}`).join('\n')}`,
          ].join('\n'),
        );
      }),
  );
}
