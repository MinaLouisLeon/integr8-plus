import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { failure, text } from '@integr8/forms-ai/tools';
import { z } from 'zod';
import type { ApiAnswer, Person } from '../connection.js';
import type { DevContext } from '../server.js';
import { ROLES } from '../setup.js';
import type { OnboardingSession } from './session.js';

/**
 * Go live (0031): a company that was shown as a demo starts for real. Its
 * demo data goes, its real people are added, and it is published.
 *
 * The one place this server deletes or publishes anything, so:
 *
 * - everything that could stop it is checked before anything is deleted;
 * - the person confirms in the window, by typing the company's short name;
 *   the AI tool is told the outcome and has no way to give it;
 * - the API allows it only for a company in a demo, or in setup after one;
 * - each step leaves the company in setup with nobody emailed until the last,
 *   so a run that stopped part way is finished by running it again.
 */

/** Below what AI tools wait for one call. */
const DECISION_WAIT_SECONDS = 100;

const COMPANY: Person = { key: 'company', label: 'company' };

interface DemoAnswer {
  phase: 'setup' | 'demo' | 'published';
  endedAt: string | null;
  held: { email: string; role: string }[];
  deletes: { records: Record<string, number>; files: number } | null;
  companyApp: 'ready' | 'apps_off' | 'not_built' | 'unavailable';
  seats: number | null;
}

const APP_PROBLEMS: Record<Exclude<DemoAnswer['companyApp'], 'ready'>, string> = {
  apps_off: 'The company’s apps are switched off (staff app, company page, Apps).',
  not_built:
    'The company’s own desktop app is not built yet, so its people would have nothing to sign in to.',
  unavailable: 'Whether the company’s app is built could not be read just now. Try again later.',
};

export interface GoLivePerson {
  name?: string;
  email: string;
  role: string;
}

/** Everyone who will be invited, and why it cannot go ahead, if it cannot. */
export function goLivePlan(
  demo: DemoAnswer,
  people: readonly GoLivePerson[],
): { invited: GoLivePerson[]; toAdd: GoLivePerson[]; problems: string[] } {
  const problems: string[] = [];
  const held = new Map(demo.held.map((item) => [item.email.toLowerCase(), item.role]));
  const seen = new Set<string>();
  const toAdd: GoLivePerson[] = [];
  const names = new Map<string, string>();
  for (const person of people) {
    const email = person.email.toLowerCase();
    if (seen.has(email)) {
      problems.push(`${email} is in the list twice.`);
      continue;
    }
    seen.add(email);
    if (person.name !== undefined) {
      names.set(email, person.name);
    }
    const already = held.get(email);
    if (already === undefined) {
      toAdd.push({ ...person, email });
    } else if (already !== person.role) {
      problems.push(
        `${email} was already added as ${already}, not ${person.role}. Give that role, or have staff remove the invitation in the staff app first.`,
      );
    }
  }
  const invited = [
    ...demo.held.map((item) => {
      const name = names.get(item.email.toLowerCase());
      return { ...(name === undefined ? {} : { name }), email: item.email, role: item.role };
    }),
    ...toAdd,
  ];
  if (!invited.some((person) => person.role === 'owner')) {
    problems.push('Nobody is an owner: a company needs at least one.');
  }
  if (demo.seats !== null && invited.length > demo.seats) {
    problems.push(
      `${String(invited.length)} people, and the company has ${String(demo.seats)} seats. Staff can change the seats in the staff app.`,
    );
  }
  if (demo.companyApp !== 'ready') {
    problems.push(APP_PROBLEMS[demo.companyApp]);
  }
  return { invited, toAdd, problems };
}

export function registerGoLive(
  server: McpServer,
  deps: {
    guarded: (work: (context: DevContext) => Promise<CallToolResult>) => Promise<CallToolResult>;
    needCompany: () => { id: string; name: string; slug: string };
    describeAnswer: (answer: ApiAnswer, extra?: string[]) => string;
    /** The open window's session, or undefined when it is closed. */
    session: () => OnboardingSession | undefined;
  },
): void {
  const { guarded, needCompany, describeAnswer } = deps;

  server.registerTool(
    'go_live',
    {
      title: 'End a company’s demo and publish it with its real people',
      description:
        'For the chosen REAL company in a DEMO, or back in setup after one (the API refuses any other): deletes what was recorded in the demo, its files and its made-up sign-ins, keeps the setup, adds the real people given, publishes the company and emails their invitations. It cannot be undone. Ask the person for every name, email and role first, at least one owner, and never invent one. It checks everything before deleting, then shows the person what goes and who is invited in the onboarding window (which must be open) and waits for THEM to type the company’s short name there; you cannot confirm it. If they have not decided yet, call it again with the same people. If it stops part way, nobody was emailed: call it again to finish.',
      inputSchema: {
        people: z
          .array(
            z.object({
              name: z.string().trim().min(1).max(200).optional(),
              email: z.email().max(320),
              role: z.enum(ROLES),
            }),
          )
          .max(500)
          .describe(
            'The company’s real people, as the person gave them. Those added during setup are invited as well and need not be repeated.',
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    (input) =>
      guarded(async (context) => {
        const chosen = needCompany();
        const base = `/v1/platform/companies/${chosen.id}`;
        const read = async () => context.connection.staff({ method: 'GET', path: `${base}/demo` });

        const answer = await read();
        if (answer.status !== 200) {
          return failure(`The demo could not be read:\n${describeAnswer(answer)}`);
        }
        const demo = answer.body as DemoAnswer;
        if (demo.phase === 'published') {
          return failure(`${chosen.name} is published already.`);
        }
        if (demo.phase === 'setup' && demo.endedAt === null) {
          return failure(
            `${chosen.name} has not been a demo, so Integr8 staff publish it in the staff app (company page, Setup).`,
          );
        }
        const plan = goLivePlan(
          demo,
          input.people.map(({ name, email, role }) => ({
            ...(name === undefined ? {} : { name }),
            email,
            role,
          })),
        );
        if (plan.problems.length > 0) {
          return failure(
            `Nothing was changed. Before going live:\n${plan.problems.map((item) => `- ${item}`).join('\n')}`,
          );
        }

        const session = deps.session();
        if (session?.slug !== chosen.slug) {
          return failure(
            `Nothing was changed. Open the window for ${chosen.slug} first (open_onboarding_window with mode "edit"): the person confirms there.`,
          );
        }
        const decision = await session.confirmGoLive(
          {
            ending: demo.phase === 'demo',
            records: demo.deletes?.records ?? {},
            files: demo.deletes?.files ?? 0,
            people: plan.invited,
          },
          DECISION_WAIT_SECONDS * 1000,
        );
        if (decision === undefined) {
          return text(
            'Not decided yet; nothing was changed. The person confirms in the window by typing the company’s short name. Call go_live again with the same people.',
          );
        }
        if (decision === 'cancelled') {
          return text('The person cancelled in the window. Nothing was changed.');
        }

        const done: string[] = [];
        const stopped = (what: string, because: ApiAnswer) =>
          failure(
            [
              `${what}:\n${describeAnswer(because)}`,
              done.length === 0
                ? 'Nothing was changed.'
                : `Done so far: ${done.join('; ')}. The company is in setup and nobody was emailed: call go_live again to finish.`,
            ].join('\n'),
          );

        if (demo.phase === 'demo') {
          const ended = await context.connection.staff({
            method: 'POST',
            path: `${base}/demo/end`,
            body: { confirmSlug: chosen.slug },
          });
          if (ended.status !== 200) {
            return stopped('The demo was not ended', ended);
          }
          done.push('the demo’s data and sign-ins are deleted');
        }
        for (const person of plan.toAdd) {
          const added = await context.connection.as({
            tenantId: chosen.id,
            person: COMPANY,
            purpose: 'adding the company’s real people after its demo',
            method: 'POST',
            path: '/v1/members/invitations',
            body: { email: person.email, role: person.role },
            idempotent: true,
          });
          if (added.status !== 201) {
            return stopped(`${person.email} was not added`, added);
          }
          done.push(`${person.email} is added`);
        }
        const published = await context.connection.staff({
          method: 'POST',
          path: `${base}/publish`,
          body: { note: 'Go live after a demo, with the developer MCP server' },
        });
        if (published.status !== 200) {
          return stopped('The company was not published', published);
        }
        const { invitations } = published.body as {
          invitations: {
            email: string;
            role: string;
            emailed: boolean;
            emailProblem: string | null;
          }[];
        };
        const left = invitations.filter((item) => !item.emailed);
        return text(
          [
            `${chosen.name} is LIVE. ${demo.phase === 'demo' ? 'Its demo data and made-up sign-ins are deleted. ' : ''}Invitations emailed: ${String(invitations.length - left.length)} of ${String(invitations.length)}.`,
            ...left.map(
              (item) =>
                `- NOT emailed to ${item.email}: ${item.emailProblem ?? 'no reason given'}. Staff can send it again from the staff app (company page, Invitations).`,
            ),
          ].join('\n'),
        );
      }),
  );
}
