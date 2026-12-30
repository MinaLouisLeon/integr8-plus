import { randomUUID } from 'node:crypto';
import type { OnboardingProgress } from './progress.js';
import { STAGE_KEYS, type StageKey, type StageStatus } from './stages.js';

/**
 * What the onboarding window shows (P47), kept by the developer MCP server:
 * the stages, the question the AI tool is asking, and the preview. The page
 * reads it whole after every change (`version`); answers given on the page
 * wait here until `wait_for_onboarding_answer` takes them.
 */

export interface QuestionChoice {
  value: string;
  label: string;
  /**
   * What choosing it does, in a sentence or two, shown under the label: a
   * title alone ("Stores", "Production track") does not tell the person what
   * they are agreeing to.
   */
  description?: string;
  /** In a colour question, the colour this choice is (`#rrggbb`), tried on the preview when picked. */
  colour?: string;
}

/** Which of the company's colours a colour question chooses. */
export type ColourQuestion = 'brand' | 'shell';

export interface WindowQuestion {
  id: string;
  text: string;
  choices: QuestionChoice[];
  multiple: boolean;
  allowText: boolean;
  /**
   * A colour question: its choices carry colours, and picking one (or a colour
   * of the person's own, when allowText) shows it on the preview before it is
   * sent.
   */
  colour?: ColourQuestion;
}

export interface WindowAnswer {
  questionId: string;
  question: string;
  choices: string[];
  text: string;
  at: string;
}

export interface PreviewPerson {
  name?: string;
  email: string;
  role: string;
}

/**
 * One setting the company's website host needs (Vercel's Environment
 * Variables, for example). A secret's value is never here: `copyFrom` names the
 * file on this computer the person copies it from themselves.
 */
export interface WebsiteVariable {
  name: string;
  value?: string;
  copyFrom?: string;
}

/** The company website's part of the preview: where it is, and what its host needs. */
export interface WebsitePreview {
  repoPath?: string;
  host?: string;
  variables: WebsiteVariable[];
  steps: string[];
}

/**
 * How far this server reaches the company (the API's own answer, read back):
 * a test company, a real one in setup, one shown as a demo (its setup only),
 * one reopened for setup, or a live one
 * (published: its setup only, never its people or business).
 */
export type CompanyPhase = 'test' | 'setup' | 'demo' | 'reopened' | 'live';

/** The areas `/edit-company` offers, in order; the onboarding stages they reuse. */
export const EDIT_AREAS = [
  'modules',
  'look',
  'settings',
  'roles',
  'forms',
  'expenses',
  'people',
  'website',
  'check',
] as const satisfies readonly StageKey[];

export type EditArea = (typeof EDIT_AREAS)[number];

/** Closed to this server for a company in this phase: its people, once it is a demo or published. */
export function areaClosed(area: StageKey, phase: CompanyPhase | undefined): boolean {
  return area === 'people' && (phase === 'demo' || phase === 'live' || phase === 'reopened');
}

export interface PreviewState {
  companyName?: string;
  phase?: CompanyPhase;
  /** Active people per role, without names: what is shown of a live company's people. */
  roleCounts?: Record<string, number>;
  brandColour?: string;
  shellColour?: string;
  showCompanyName?: boolean;
  /** The tabs the company shows; absent shows every tab. */
  shownTabs?: string[];
  /** The company's modules, when read from the API. */
  modules?: Record<string, boolean>;
  assistant?: boolean;
  /** `monthly`: filled once per person per month (P49). */
  forms: { title: string; status: string; monthly?: boolean }[];
  formsPreviewUrl?: string;
  roles: { name: string; description?: string }[];
  people: PreviewPerson[];
  website?: WebsitePreview;
  checklist: { text: string; done: boolean }[];
  settings: { label: string; value: string }[];
}

export interface Logo {
  bytes: Uint8Array;
  type: string;
}

/**
 * What Go live asks the person to confirm (0031): the records and files that
 * go, and who is invited. Answered only by typing the company's short name on
 * the page; the AI tool gets the outcome, never a way to give it.
 */
export interface GoLiveRequest {
  /** False when the demo's data is already deleted and only publishing is left. */
  ending: boolean;
  records: Record<string, number>;
  files: number;
  people: PreviewPerson[];
}

export type GoLiveDecision = 'confirmed' | 'cancelled';

/** How long a confirmation nobody was waiting for stays good. */
const DECISION_MS = 5 * 60_000;

export type SessionEvent = { type: 'state'; version: number } | { type: 'closed' };

const ANSWER_LIMIT = 4000;

export class OnboardingSession {
  version = 1;
  language: 'en' | 'ar';
  readonly slug: string;
  stage: StageKey;
  stages: Record<StageKey, StageStatus>;
  question: WindowQuestion | undefined;
  /** The question last answered on the page, until the AI asks another. */
  answered: string | undefined;
  preview: PreviewState = {
    forms: [],
    roles: [],
    people: [],
    checklist: [],
    settings: [],
  };
  logo: Logo | undefined;
  /** `edit`: `/edit-company` changing a company after onboarding, by area. */
  mode: 'onboard' | 'edit' = 'onboard';
  /** In edit mode, the area being worked on. */
  area: StageKey | undefined;
  /** In edit mode, the areas changed since the window opened. */
  readonly edited = new Set<StageKey>();
  private editsSeen = 0;
  /** The Go live confirmation on the page, until it is decided. */
  goLive: (GoLiveRequest & { id: string }) | undefined;
  private goLiveKey: string | undefined;
  private decision: { value: GoLiveDecision; at: number } | undefined;
  private readonly deciders = new Set<(decision: GoLiveDecision | undefined) => void>();
  private readonly answers: WindowAnswer[] = [];
  private readonly waiters = new Set<(answer: WindowAnswer | undefined) => void>();
  private readonly listeners = new Set<(event: SessionEvent) => void>();

  constructor(progress: OnboardingProgress) {
    this.slug = progress.slug;
    this.language = progress.language;
    this.stage = progress.stage;
    this.stages = Object.fromEntries(
      STAGE_KEYS.map((key) => [key, progress.stages[key].status]),
    ) as Record<StageKey, StageStatus>;
    if (progress.name !== undefined) {
      this.preview.companyName = progress.name;
    }
    this.editsSeen = progress.edits?.length ?? 0;
  }

  /** Edit mode: areas instead of stages, and the edits logged from now on marked. */
  startEditing(): void {
    this.mode = 'edit';
    this.changed();
  }

  subscribe(listener: (event: SessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Tells every open page to read the state again. */
  changed(): void {
    this.version += 1;
    for (const listener of this.listeners) {
      listener({ type: 'state', version: this.version });
    }
  }

  followProgress(progress: OnboardingProgress): void {
    if (this.mode === 'edit') {
      // The onboarding's own stages stay as they were; only this visit's edits show.
      const edits = progress.edits ?? [];
      for (const edit of edits.slice(this.editsSeen)) {
        this.edited.add(edit.area);
        this.area = edit.area;
      }
      this.editsSeen = edits.length;
      this.changed();
      return;
    }
    this.stage = progress.stage;
    for (const key of STAGE_KEYS) {
      this.stages[key] = progress.stages[key].status;
    }
    this.changed();
  }

  ask(question: Omit<WindowQuestion, 'id'>): WindowQuestion {
    const asked = { ...question, id: randomUUID() };
    this.question = asked;
    this.answered = undefined;
    // An answer to an earlier question is not an answer to this one.
    this.answers.length = 0;
    this.changed();
    return asked;
  }

  clearQuestion(): void {
    this.question = undefined;
    this.answers.length = 0;
    this.changed();
  }

  /** An answer from the page; refused unless it answers the question being asked. */
  answer(input: { questionId: unknown; choices: unknown; text: unknown }): string | undefined {
    const question = this.question;
    if (question === undefined || input.questionId !== question.id) {
      return 'That question is no longer being asked.';
    }
    const choices = Array.isArray(input.choices)
      ? input.choices.filter((value): value is string => typeof value === 'string')
      : [];
    const known = new Set(question.choices.map((choice) => choice.value));
    if (choices.some((value) => !known.has(value))) {
      return 'That is not one of the choices.';
    }
    if (!question.multiple && choices.length > 1) {
      return 'Choose one.';
    }
    const text = typeof input.text === 'string' ? input.text.trim().slice(0, ANSWER_LIMIT) : '';
    if (!question.allowText && text !== '') {
      return 'This question takes a choice only.';
    }
    if (choices.length === 0 && text === '') {
      return 'Choose or write an answer.';
    }
    const answer: WindowAnswer = {
      questionId: question.id,
      question: question.text,
      choices,
      text,
      at: new Date().toISOString(),
    };
    this.question = undefined;
    this.answered = question.text;
    const waiter = this.waiters.values().next().value;
    if (waiter === undefined) {
      this.answers.push(answer);
    } else {
      this.waiters.delete(waiter);
      waiter(answer);
    }
    this.changed();
    return undefined;
  }

  /** The next answer from the page, or undefined after `ms` with none. */
  waitForAnswer(ms: number): Promise<WindowAnswer | undefined> {
    const ready = this.answers.shift();
    if (ready !== undefined) {
      return Promise.resolve(ready);
    }
    return new Promise((resolve) => {
      const done = (answer: WindowAnswer | undefined) => {
        clearTimeout(timer);
        resolve(answer);
      };
      const timer = setTimeout(() => {
        this.waiters.delete(done);
        resolve(undefined);
      }, ms);
      timer.unref();
      this.waiters.add(done);
    });
  }

  /**
   * Shows the confirmation and waits for the person, up to `ms`. Undefined
   * when they have not decided: asking again for the same people keeps it on
   * the page, and for other people starts it over, so what was confirmed is
   * always exactly what is done.
   */
  confirmGoLive(request: GoLiveRequest, ms: number): Promise<GoLiveDecision | undefined> {
    const key = JSON.stringify([request.ending, request.people]);
    if (this.goLiveKey === key && this.decision !== undefined) {
      const { value, at } = this.decision;
      this.forgetGoLive();
      if (Date.now() - at < DECISION_MS) {
        return Promise.resolve(value);
      }
    }
    if (this.goLiveKey !== key || this.goLive === undefined) {
      this.forgetGoLive();
      this.goLiveKey = key;
      this.goLive = { ...request, id: randomUUID() };
      this.changed();
    }
    return new Promise((resolve) => {
      const done = (decision: GoLiveDecision | undefined) => {
        clearTimeout(timer);
        this.deciders.delete(done);
        resolve(decision);
      };
      const timer = setTimeout(() => {
        done(undefined);
      }, ms);
      timer.unref();
      this.deciders.add(done);
    });
  }

  private forgetGoLive(): void {
    this.goLive = undefined;
    this.goLiveKey = undefined;
    this.decision = undefined;
  }

  /** The person's decision, from the page; refused unless the short name is typed exactly. */
  decideGoLive(input: { id: unknown; slug: unknown; cancel: unknown }): string | undefined {
    if (this.goLive === undefined || input.id !== this.goLive.id) {
      return 'This is no longer being asked.';
    }
    const cancelled = input.cancel === true;
    if (!cancelled && (typeof input.slug !== 'string' || input.slug.trim() !== this.slug)) {
      return `Type ${this.slug} exactly.`;
    }
    const value: GoLiveDecision = cancelled ? 'cancelled' : 'confirmed';
    const waiting = [...this.deciders];
    if (waiting.length === 0) {
      this.goLive = undefined;
      this.decision = { value, at: Date.now() };
    } else {
      this.forgetGoLive();
      // One confirmation, one use.
      waiting.forEach((done, index) => {
        done(index === 0 ? value : undefined);
      });
    }
    this.changed();
    return undefined;
  }

  close(): void {
    for (const decider of [...this.deciders]) {
      decider(undefined);
    }
    this.forgetGoLive();
    for (const waiter of this.waiters) {
      waiter(undefined);
    }
    this.waiters.clear();
    for (const listener of this.listeners) {
      listener({ type: 'closed' });
    }
  }
}
