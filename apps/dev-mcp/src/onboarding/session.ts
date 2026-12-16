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

export interface PreviewState {
  companyName?: string;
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
  checklist: { text: string; done: boolean }[];
  settings: { label: string; value: string }[];
}

export interface Logo {
  bytes: Uint8Array;
  type: string;
}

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

  close(): void {
    for (const waiter of this.waiters) {
      waiter(undefined);
    }
    this.waiters.clear();
    for (const listener of this.listeners) {
      listener({ type: 'closed' });
    }
  }
}
