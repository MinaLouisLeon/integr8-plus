/**
 * The eleven stages of onboarding a company with the developer MCP server (P47),
 * in order. The `onboard_company` prompt walks them one by one; the progress
 * file and the window name them by key. What each stage does, and which tools
 * it uses, is the prompt's (`prompt.ts`); the window's names for them are in
 * `@integr8/i18n` (`onboardingWindow.stages`).
 */
export const STAGE_KEYS = [
  'company',
  'modules',
  'look',
  'settings',
  'roles',
  'forms',
  'expenses',
  'people',
  'check',
  'website',
  'handover',
] as const;

export type StageKey = (typeof STAGE_KEYS)[number];

export const STAGE_STATUSES = ['todo', 'doing', 'done', 'skipped'] as const;

export type StageStatus = (typeof STAGE_STATUSES)[number];

export const isStageKey = (value: string): value is StageKey =>
  (STAGE_KEYS as readonly string[]).includes(value);
