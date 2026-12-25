import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { redact } from '../redact.js';
import { STAGE_KEYS, type StageKey, type StageStatus } from './stages.js';

/**
 * Where an onboarding stands, one file per company (P47):
 * `<folder>/<slug>.json` in the folder the person chose for the session
 * (`set_onboarding_folder`; there is no default), so `/onboard-company <slug>`
 * picks up where the last run stopped.
 *
 * The file holds what was decided and what was done, never a secret: every
 * note and decision goes through `redact` (tokens, website keys and signed
 * links become `[hidden]`), and a note that reads like a password is refused
 * outright. The folder is `0700` and the file `0600`, like the trace.
 */

export const PROGRESS_FORMAT = 1;

/** A company's short name, as the API takes it; also the file's name, so nothing else. */
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/u;

const NOTE_LIMIT = 2000;
const NOTES_PER_STAGE = 50;
const DECISION_KEY = /^[a-zA-Z][\w.-]{0,63}$/u;
const DECISION_LIMIT = 100;

/** Text that gives a password, code or key away; such a note is refused, not hidden. */
const SECRET_TEXT =
  /\b(password|passcode|passwd|one[- ]time code|otp|totp|secret|api[ _-]?key|private key)\b\s*(is|was|:|=)/iu;

export interface StageProgress {
  status: StageStatus;
  notes: string[];
  /** When it was marked done or skipped. */
  finishedAt?: string;
}

/** One change made to a company after onboarding, with `/edit-company`. */
export interface EditEntry {
  at: string;
  area: StageKey;
  note: string;
}

/** The most edits a file keeps; the oldest go first. */
const EDITS_KEPT = 200;

export interface OnboardingProgress {
  format: typeof PROGRESS_FORMAT;
  slug: string;
  companyId?: string;
  name?: string;
  /** The API it was set up on, so a run against another one is noticed. */
  api?: string;
  language: 'en' | 'ar';
  /** The stage being worked on. */
  stage: StageKey;
  stages: Record<StageKey, StageProgress>;
  /** Short answers the person gave, by key (e.g. "modules.crm": "yes"). */
  decisions: Record<string, string>;
  /** What was changed later, with `/edit-company`, oldest first; the stages are left as onboarding left them. */
  edits?: EditEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface ProgressUpdate {
  companyId?: string;
  name?: string;
  api?: string;
  language?: 'en' | 'ar';
  /** The stage to move to. */
  stage?: StageKey;
  /** A stage's new status; `stageOf` names it, the current stage otherwise. */
  status?: StageStatus;
  stageOf?: StageKey;
  /** Added to that stage's notes. */
  note?: string;
  /** Merged into the decisions; an empty value removes one. */
  decisions?: Record<string, string>;
  /** A change made with `/edit-company`: logged, the stages untouched. */
  edit?: { area: StageKey; note: string };
}

export class ProgressError extends Error {}

/**
 * The folder progress files go in, as the person gave it. There is no default
 * (2026-12-19, the owner's choice): the AI asks where to keep them, because
 * they hold real companies' names, emails and decisions.
 */
export function checkProgressFolder(folder: string): string {
  if (folder.trim() === '' || !isAbsolute(folder)) {
    throw new ProgressError(
      `"${folder}" is not a full folder path on this computer (for example C:\\Users\\you\\Documents\\Integr8 onboarding).`,
    );
  }
  const resolved = resolve(folder);
  if (existsSync(resolved) && !statSync(resolved).isDirectory()) {
    throw new ProgressError(`${resolved} is a file, not a folder.`);
  }
  return resolved;
}

/** Makes the folder (private to the user where the system allows it). */
export function prepareProgressFolder(folder: string): void {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  try {
    chmodSync(folder, 0o700);
  } catch {
    // Windows keeps its own rights.
  }
}

/** The git repository a folder is inside, or undefined. */
export function repositoryAround(folder: string): string | undefined {
  let current = folder;
  for (;;) {
    if (existsSync(join(current, '.git'))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

/** The short names with a progress file in the folder. */
export function progressSlugs(folder: string): string[] {
  if (!existsSync(folder)) {
    return [];
  }
  return readdirSync(folder)
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.slice(0, -'.json'.length))
    .filter((slug) => SLUG_PATTERN.test(slug))
    .sort();
}

export function progressFile(slug: string, folder: string): string {
  if (!SLUG_PATTERN.test(slug)) {
    throw new ProgressError(
      `"${slug}" is not a company short name (lower case letters, digits and hyphens).`,
    );
  }
  return join(folder, `${slug}.json`);
}

export function newProgress(slug: string, now: Date = new Date()): OnboardingProgress {
  const at = now.toISOString();
  return {
    format: PROGRESS_FORMAT,
    slug,
    language: 'en',
    stage: 'company',
    stages: Object.fromEntries(
      STAGE_KEYS.map((key) => [key, { status: 'todo', notes: [] }]),
    ) as unknown as Record<StageKey, StageProgress>,
    decisions: {},
    createdAt: at,
    updatedAt: at,
  };
}

/** The company's progress, or undefined when none was started on this computer. */
export function readProgress(slug: string, folder: string): OnboardingProgress | undefined {
  let raw: string;
  try {
    raw = readFileSync(progressFile(slug, folder), 'utf8');
  } catch (error) {
    if (error instanceof ProgressError) {
      throw error;
    }
    return undefined;
  }
  const parsed = JSON.parse(raw) as OnboardingProgress;
  if (parsed.format !== PROGRESS_FORMAT || parsed.slug !== slug) {
    throw new ProgressError(`The progress file for ${slug} is not one this server can read.`);
  }
  // A stage added in a later version starts as not done.
  const fresh = newProgress(slug);
  parsed.stages = { ...fresh.stages, ...parsed.stages };
  return parsed;
}

/** Hides anything secret in a note or decision, and refuses one that gives a password away. */
export function cleanText(value: string, what: string): string {
  if (SECRET_TEXT.test(value)) {
    throw new ProgressError(
      `The ${what} looks like it holds a password, code or key. Progress files never keep one: leave it out.`,
    );
  }
  return redact(value) as string;
}

/** The progress with the update applied; nothing is written. */
export function applyUpdate(
  progress: OnboardingProgress,
  update: ProgressUpdate,
  now: Date = new Date(),
): OnboardingProgress {
  const next: OnboardingProgress = structuredClone(progress);
  if (update.companyId !== undefined) {
    next.companyId = update.companyId;
  }
  if (update.name !== undefined) {
    next.name = cleanText(update.name, 'name');
  }
  if (update.api !== undefined) {
    next.api = update.api;
  }
  if (update.language !== undefined) {
    next.language = update.language;
  }
  if (update.stage !== undefined) {
    next.stage = update.stage;
    if (next.stages[update.stage].status === 'todo') {
      next.stages[update.stage].status = 'doing';
    }
  }
  const target = update.stageOf ?? next.stage;
  if (update.status !== undefined) {
    const stage = next.stages[target];
    stage.status = update.status;
    if (update.status === 'done' || update.status === 'skipped') {
      stage.finishedAt = now.toISOString();
    } else {
      delete stage.finishedAt;
    }
  }
  if (update.note !== undefined && update.note.trim() !== '') {
    const note = cleanText(update.note.trim(), 'note');
    if (note.length > NOTE_LIMIT) {
      throw new ProgressError(`A note is at most ${String(NOTE_LIMIT)} characters.`);
    }
    const notes = next.stages[target].notes;
    notes.push(note);
    if (notes.length > NOTES_PER_STAGE) {
      notes.splice(0, notes.length - NOTES_PER_STAGE);
    }
  }
  for (const [key, value] of Object.entries(update.decisions ?? {})) {
    if (!DECISION_KEY.test(key)) {
      throw new ProgressError(`"${key}" is not a decision key (letters, digits, . _ -).`);
    }
    if (value === '') {
      delete next.decisions[key];
    } else {
      next.decisions[key] = cleanText(value, `decision "${key}"`).slice(0, NOTE_LIMIT);
    }
  }
  if (update.edit !== undefined) {
    const note = cleanText(update.edit.note.trim(), 'note');
    if (note === '' || note.length > NOTE_LIMIT) {
      throw new ProgressError(`An edit needs a note of at most ${String(NOTE_LIMIT)} characters.`);
    }
    const edits = next.edits ?? [];
    edits.push({ at: now.toISOString(), area: update.edit.area, note });
    if (edits.length > EDITS_KEPT) {
      edits.splice(0, edits.length - EDITS_KEPT);
    }
    next.edits = edits;
  }
  if (Object.keys(next.decisions).length > DECISION_LIMIT) {
    throw new ProgressError(`At most ${String(DECISION_LIMIT)} decisions are kept.`);
  }
  next.updatedAt = now.toISOString();
  return next;
}

/** Writes the file: the folder `0700`, the file `0600`, replaced whole. */
export function writeProgress(progress: OnboardingProgress, folder: string): string {
  const file = progressFile(progress.slug, folder);
  prepareProgressFolder(folder);
  const temporary = `${file}.${String(process.pid)}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(progress, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
  return file;
}

/** A short text of the progress, for a tool's answer. */
export function describeProgress(progress: OnboardingProgress): string {
  const lines = [
    `Onboarding ${progress.name ?? progress.slug} (${progress.slug})${progress.companyId === undefined ? '' : `, company ${progress.companyId}`}`,
    `Language: ${progress.language === 'ar' ? 'Arabic' : 'English'}. API: ${progress.api ?? 'not yet'}. Last change: ${progress.updatedAt}.`,
    `Current stage: ${progress.stage}`,
    '',
    'Stages:',
  ];
  STAGE_KEYS.forEach((key, index) => {
    const stage = progress.stages[key];
    lines.push(
      `${String(index + 1)}. ${key}: ${stage.status}${key === progress.stage ? ' ←' : ''}`,
    );
    for (const note of stage.notes) {
      lines.push(`   - ${note}`);
    }
  });
  const edits = progress.edits ?? [];
  if (edits.length > 0) {
    lines.push('', 'Changed later (newest last):');
    for (const edit of edits.slice(-20)) {
      lines.push(`- ${edit.at.slice(0, 16).replace('T', ' ')} ${edit.area}: ${edit.note}`);
    }
  }
  const decisions = Object.entries(progress.decisions);
  if (decisions.length > 0) {
    lines.push('', 'Decisions:');
    for (const [key, value] of decisions) {
      lines.push(`- ${key}: ${value}`);
    }
  }
  return lines.join('\n');
}
