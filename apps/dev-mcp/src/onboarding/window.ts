import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  NAV_SECTIONS,
  permissionsFor,
  STAFF_ONLY_PERMISSIONS,
  tabChoice,
  visibleNavigation,
} from '@integr8/core';
import { ar, en } from '@integr8/i18n/core';
import { brandAccent, brandShell } from '@integr8/tokens';
import { PAGE_HTML, PAGE_SCRIPT, PAGE_STYLE } from './page.js';
import { areaClosed, EDIT_AREAS, type OnboardingSession } from './session.js';

/**
 * The onboarding window's page server (P47), on Node's own `http`, with the
 * same safety rules as Forms for AI's preview window
 * (`apps/forms-ai/src/window/server.ts`), each with a test (`window.test.ts`):
 *
 * - It listens on 127.0.0.1 only, on a port the system picks.
 * - Every request must carry the random token made at start (`?k=`); one
 *   without it gets 404, as if nothing were there.
 * - The `Host` header must be exactly `127.0.0.1:<port>` (no DNS rebinding),
 *   a request with another site's `Origin` is refused, and no CORS headers
 *   are ever sent.
 * - The page may load from this server only and connect nowhere else, and it
 *   draws what it is sent as text, never as markup.
 *
 * The page carries no secret: the preview holds names, colours and lists the
 * AI tool sends, and the logo picture.
 */

export interface OnboardingWindowServer {
  readonly url: string;
  readonly port: number;
  connections(): number;
  close(): Promise<void>;
}

export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const BASE_HEADERS: OutgoingHttpHeaders = {
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Cache-Control': 'no-store',
};

const JSON_LIMIT = 64 * 1024;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function send(
  response: ServerResponse,
  status: number,
  body: string | Uint8Array,
  type: string,
  headers: OutgoingHttpHeaders = {},
): void {
  response.writeHead(status, { ...BASE_HEADERS, 'Content-Type': type, ...headers });
  response.end(body);
}

const sendJson = (response: ServerResponse, status: number, value: unknown) => {
  send(response, status, JSON.stringify(value), 'application/json; charset=utf-8');
};

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (!(request.headers['content-type'] ?? '').startsWith('application/json')) {
    throw new HttpError(415, 'Send JSON.');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > JSON_LIMIT) {
      throw new HttpError(413, 'Too large.');
    }
    chunks.push(chunk);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Not JSON.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, 'Send a JSON object.');
  }
  return parsed as Record<string, unknown>;
}

const sameToken = (given: string | null, token: string): boolean => {
  if (given === null) {
    return false;
  }
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
};

/** Every module with a tab of its own, on: the preview before the company's are known. */
const ALL_MODULES: Record<string, boolean> = Object.fromEntries(
  NAV_SECTIONS.flatMap((section) =>
    section.feature === undefined ? [] : [[section.feature, true]],
  ),
);

/** The side menu the company's owner would see, with its words in the window's language. */
export function previewMenu(session: OnboardingSession): {
  group: string;
  label: string;
  sections: { key: string; label: string }[];
}[] {
  const messages = session.language === 'ar' ? ar : en;
  const groupLabels = messages.nav.group as Readonly<Record<string, string>>;
  const sectionLabels = messages.nav.section as Readonly<Record<string, string>>;
  const shown = session.preview.shownTabs;
  const choice = shown === undefined || shown.length === 0 ? undefined : tabChoice(shown);
  const features: Record<string, boolean> = {
    ...(session.preview.modules ?? ALL_MODULES),
    ...(choice?.modules ?? {}),
  };
  const permissions = permissionsFor('owner').filter(
    (permission) => !STAFF_ONLY_PERMISSIONS.has(permission),
  );
  return visibleNavigation(permissions, features, {
    assistant: session.preview.assistant === true,
    hidden: choice?.hidden ?? [],
  }).map((entry) => ({
    group: entry.group,
    label: groupLabels[entry.group] ?? entry.group,
    sections: entry.sections.map((section) => ({
      key: section.key,
      label: sectionLabels[section.key] ?? section.key,
    })),
  }));
}

/**
 * The colours the frame wears: the company's shell and accent, or the app's
 * own, worked out by the same rules as the desktop app (`@integr8/tokens`).
 */
export function previewColours(brandColour = '', shellColour = ''): Record<string, string> {
  const colours: Record<string, string> = {};
  const shell = brandShell(shellColour);
  if (shell !== null) {
    colours.shell = shell.shell;
    colours.shellText = shell.shellText;
    colours.shellMuted = shell.shellTextMuted;
    colours.shellActive = shell.shellActive;
  }
  const accent = brandAccent(brandColour, 'light');
  if (accent !== null) {
    colours.accent = accent.accent;
    colours.accentText = accent.onAccent;
  }
  return colours;
}

/**
 * The question as the page draws it: in a colour question each choice brings
 * the whole frame's colours with it, the company's other colour kept, so picking
 * one shows it at once without asking the server.
 */
function questionState(session: OnboardingSession): Record<string, unknown> | null {
  const question = session.question;
  if (question === undefined) {
    return null;
  }
  const kind = question.colour;
  if (kind === undefined) {
    return { ...question };
  }
  return {
    ...question,
    choices: question.choices.map((choice) => ({
      ...choice,
      ...(choice.colour === undefined
        ? {}
        : { palette: trialColours(session, kind, choice.colour) }),
    })),
  };
}

/** The frame's colours with one of the company's colours tried in place of its own. */
export function trialColours(
  session: OnboardingSession,
  kind: 'brand' | 'shell',
  colour: string,
): Record<string, string> {
  return kind === 'brand'
    ? previewColours(colour, session.preview.shellColour)
    : previewColours(session.preview.brandColour, colour);
}

/** What the page draws. */
export function windowState(session: OnboardingSession): Record<string, unknown> {
  const messages = session.language === 'ar' ? ar : en;
  return {
    version: session.version,
    language: session.language,
    direction: session.language === 'ar' ? 'rtl' : 'ltr',
    slug: session.slug,
    stage: session.stage,
    stages: session.stages,
    mode: session.mode,
    // In edit mode: each area open, closed to this server, changed, or the one now.
    areas:
      session.mode === 'edit'
        ? EDIT_AREAS.map((key) => ({
            key,
            status: areaClosed(key, session.preview.phase)
              ? 'closed'
              : key === session.area
                ? 'now'
                : session.edited.has(key)
                  ? 'changed'
                  : 'open',
          }))
        : null,
    question: questionState(session),
    answered: session.answered ?? null,
    goLive: session.goLive ?? null,
    preview: { ...session.preview, hasLogo: session.logo !== undefined },
    menu: previewMenu(session),
    colours: previewColours(session.preview.brandColour, session.preview.shellColour),
    strings: messages.onboardingWindow,
  };
}

export async function startOnboardingWindow(
  session: OnboardingSession,
): Promise<OnboardingWindowServer> {
  const token = randomBytes(24).toString('hex');
  const streams = new Set<ServerResponse>();
  let port = 0;

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    if (request.headers.host !== `127.0.0.1:${String(port)}`) {
      send(response, 403, 'Refused.', 'text/plain; charset=utf-8');
      return;
    }
    const url = new URL(request.url ?? '/', `http://127.0.0.1:${String(port)}`);
    if (!sameToken(url.searchParams.get('k'), token)) {
      send(response, 404, 'Not found.', 'text/plain; charset=utf-8');
      return;
    }
    const origin = request.headers.origin;
    if (origin !== undefined && origin !== `http://127.0.0.1:${String(port)}`) {
      send(response, 403, 'Refused.', 'text/plain; charset=utf-8');
      return;
    }
    const route = `${request.method ?? 'GET'} ${url.pathname}`;
    switch (route) {
      case 'GET /':
        send(response, 200, PAGE_HTML(token, session.language), 'text/html; charset=utf-8');
        return;
      case 'GET /page.js':
        send(response, 200, PAGE_SCRIPT, 'text/javascript; charset=utf-8');
        return;
      case 'GET /page.css':
        send(response, 200, PAGE_STYLE, 'text/css; charset=utf-8');
        return;
      case 'GET /state':
        sendJson(response, 200, windowState(session));
        return;
      case 'GET /colours': {
        // A colour of the person's own, from the page's colour picker: the
        // frame's colours with it tried, by the app's own rules. Nothing is kept.
        const kind = url.searchParams.get('for');
        const colour = url.searchParams.get('colour') ?? '';
        if ((kind !== 'brand' && kind !== 'shell') || !/^#[0-9a-f]{6}$/iu.test(colour)) {
          throw new HttpError(400, 'A colour as #rrggbb, for brand or shell.');
        }
        sendJson(response, 200, trialColours(session, kind, colour));
        return;
      }
      case 'GET /logo': {
        const logo = session.logo;
        if (logo === undefined) {
          send(response, 404, 'No logo.', 'text/plain; charset=utf-8');
          return;
        }
        send(response, 200, logo.bytes, logo.type);
        return;
      }
      case 'GET /events': {
        response.writeHead(200, {
          ...BASE_HEADERS,
          'Content-Type': 'text/event-stream; charset=utf-8',
          Connection: 'keep-alive',
        });
        response.write(
          `retry: 2000\n\nevent: state\ndata: {"version":${String(session.version)}}\n\n`,
        );
        streams.add(response);
        const stop = session.subscribe((event) => {
          response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        });
        const ping = setInterval(() => {
          response.write(': still here\n\n');
        }, 20_000);
        ping.unref();
        response.on('close', () => {
          clearInterval(ping);
          stop();
          streams.delete(response);
        });
        return;
      }
      case 'POST /answer': {
        const body = await readJson(request);
        const problem = session.answer({
          questionId: body.questionId,
          choices: body.choices,
          text: body.text,
        });
        if (problem !== undefined) {
          throw new HttpError(409, problem);
        }
        sendJson(response, 200, { ok: true });
        return;
      }
      case 'POST /go-live': {
        const body = await readJson(request);
        const problem = session.decideGoLive({
          id: body.id,
          slug: body.slug,
          cancel: body.cancel,
        });
        if (problem !== undefined) {
          throw new HttpError(409, problem);
        }
        sendJson(response, 200, { ok: true });
        return;
      }
      case 'POST /language': {
        const body = await readJson(request);
        if (body.language !== 'en' && body.language !== 'ar') {
          throw new HttpError(400, 'English or Arabic.');
        }
        session.language = body.language;
        session.changed();
        sendJson(response, 200, { ok: true });
        return;
      }
      default:
        send(response, 404, 'Not found.', 'text/plain; charset=utf-8');
    }
  };

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (response.headersSent) {
        response.end();
        return;
      }
      if (error instanceof HttpError) {
        sendJson(response, error.status, { error: error.message });
        return;
      }
      sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0 }, () => {
      server.off('error', reject);
      resolve();
    });
  });
  port = (server.address() as AddressInfo).port;
  // The window must never keep the program running after the AI tool has gone.
  server.unref();

  return {
    url: `http://127.0.0.1:${String(port)}/?k=${token}`,
    port,
    connections: () => streams.size,
    close: () =>
      new Promise<void>((resolve) => {
        session.close();
        for (const stream of streams) {
          stream.end();
        }
        streams.clear();
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
}
