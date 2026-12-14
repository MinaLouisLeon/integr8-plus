import { z } from 'zod';
import { checkFormCondition, type CompiledForm } from './compile.js';
import { compareDecimal, formatDecimal, fromInteger, rescale, type Decimal } from './decimal.js';
import {
  evaluateExpression,
  evaluateForm,
  evaluationScope,
  toRuleValue,
  truth,
  type Answers,
  type EvaluationContext,
} from './evaluate.js';
import { expressionSchema, type Expression } from './expression.js';
import {
  describeFieldType,
  type Field,
  type MediaReference,
  type RecordReference,
  recordReferenceSchema,
} from './field-types.js';
import { elementIdSchema, localizedTextSchema, type ElementId, type LocalizedText } from './ids.js';

/**
 * Form actions (P40): what happens when a submission of a form version is
 * submitted. They sit beside the definition, not in it, so the definition's
 * format and its conformance corpus are unchanged; the server alone makes the
 * claims, and phones only learn which follow-up forms to open.
 *
 * This module is pure, like the rest of the engine: the schema, the checks that
 * need only the form, and the plan of what a submit would do. Checks that need
 * the company (a category exists, the follow-up form is published, the HR
 * module is on) are the API's.
 */

export const FORM_ACTION_KINDS = ['expense_claim', 'open_form', 'expense_lines'] as const;
export type FormActionKind = (typeof FORM_ACTION_KINDS)[number];

/** At most this many actions on one form version (the database agrees). */
export const MAX_FORM_ACTIONS = 10;

export const FORM_ACTION_ID = /^[a-z][a-z0-9_]{0,39}$/;

/** What a claim's description may name, filled at submit. */
export const FORM_ACTION_PLACEHOLDERS = [
  'job.reference',
  'job.title',
  'form.title',
  'submission.date',
] as const;
export type FormActionPlaceholder = (typeof FORM_ACTION_PLACEHOLDERS)[number];

/** What an expense line's description may name besides the above (`expense_lines` only). */
export const EXPENSE_LINE_PLACEHOLDERS = ['line.type', 'line.note'] as const;
export type ExpenseLinePlaceholder = (typeof EXPENSE_LINE_PLACEHOLDERS)[number];

/** The longest expense type name, as the company's expense categories allow. */
export const EXPENSE_TYPE_NAME_MAX = 100;

/** The most amount questions one expense line may read from. */
export const EXPENSE_LINE_AMOUNT_FIELDS_MAX = 5;

const PLACEHOLDER = /\{\{\s*([a-z.]+)\s*\}\}/g;

export const formActionIdSchema = z
  .string()
  .regex(FORM_ACTION_ID, 'Use lowercase letters, digits and underscores, starting with a letter');

export const expenseClaimActionSchema = z.strictObject({
  id: formActionIdSchema,
  kind: z.literal('expense_claim'),
  /** Made only when this holds on the submitted answers. Left out: always. */
  when: expressionSchema.optional(),
  /** The company's expense category, by name (matched ignoring case). */
  category: z.string().trim().min(1).max(200),
  /** A number question or calculation of the form, at its top level. */
  amount: z.strictObject({ field: elementIdSchema }),
  /** The claim's description, with placeholders such as `{{job.reference}}`. */
  description: localizedTextSchema,
});

export const openFormActionSchema = z.strictObject({
  id: formActionIdSchema,
  kind: z.literal('open_form'),
  when: expressionSchema.optional(),
  /** The form to open next, for the same job: its id in the company. */
  form: z.uuid(),
  /**
   * A required follow-up is shown as one to fill (a reminder). It never stops
   * the job from being completed (the owner's decision, 2026-12-14).
   */
  required: z.boolean(),
});

const fieldRefSchema = z.strictObject({ field: elementIdSchema });

/**
 * Expense lines (the daily expense form): every entry of a repeating section
 * is one expense, and becomes one claim for the person who submitted. The
 * entry's questions are ordinary ones, so every app that fills repeating
 * sections fills these, offline included:
 *
 * - `type`: a dropdown or radio question whose options are the expense types.
 *   An option's English label is the name of the company's expense category,
 *   which publishing creates when the company has none by that name.
 * - `amount`: number questions or calculations, the first with a value is the
 *   line's amount. A typed amount and a "km × rate" calculation, each shown only
 *   for its types, give a line either.
 * - `date`, `receipts` and `note` are optional: the day spent (else the day of
 *   the submit), photos or files kept with the claim as its receipts, and a
 *   note. Which types need a receipt is the receipts question's own
 *   `requiredWhen`, so every app enforces it while filling.
 */
export const expenseLinesActionSchema = z.strictObject({
  id: formActionIdSchema,
  kind: z.literal('expense_lines'),
  when: expressionSchema.optional(),
  /** The repeating section whose entries are the expense lines. */
  section: elementIdSchema,
  type: fieldRefSchema,
  amount: z.strictObject({
    fields: z.array(elementIdSchema).min(1).max(EXPENSE_LINE_AMOUNT_FIELDS_MAX),
  }),
  date: fieldRefSchema.optional(),
  receipts: fieldRefSchema.optional(),
  note: fieldRefSchema.optional(),
  /** A job question of the line: the claim is for that job (and its customer). Optional. */
  job: fieldRefSchema.optional(),
  /** A customer question of the line: the claim is for that customer. Optional. */
  customer: fieldRefSchema.optional(),
  /** Each claim's description; may also name `{{line.type}}` and `{{line.note}}`. */
  description: localizedTextSchema,
});

export const formActionSchema = z.discriminatedUnion('kind', [
  expenseClaimActionSchema,
  openFormActionSchema,
  expenseLinesActionSchema,
]);

export const formActionsSchema = z.array(formActionSchema).max(MAX_FORM_ACTIONS);

export type ExpenseClaimAction = z.infer<typeof expenseClaimActionSchema>;
export type OpenFormAction = z.infer<typeof openFormActionSchema>;
export type ExpenseLinesAction = z.infer<typeof expenseLinesActionSchema>;
export type FormAction = z.infer<typeof formActionSchema>;

export const FORM_ACTION_ISSUE_CODES = [
  'invalid_actions',
  'duplicate_action_id',
  'unknown_field',
  'not_a_number',
  'inside_repeat',
  'invalid_condition',
  'unknown_placeholder',
  'opens_itself',
  // Expense lines.
  'not_repeatable',
  'not_in_section',
  'wrong_field_type',
  'type_name_too_long',
  'duplicate_type_name',
] as const;
export type FormActionIssueCode = (typeof FORM_ACTION_ISSUE_CODES)[number];

export interface FormActionIssue {
  code: FormActionIssueCode;
  /** For the person publishing. The builder maps `code` to its own copy. */
  message: string;
  /** Where in the actions, e.g. `[1].amount.field`. */
  path: string;
  /** The action involved, when one is. */
  action?: string;
}

export type FormActionsCheck =
  { ok: true; actions: FormAction[] } | { ok: false; issues: FormActionIssue[] };

/**
 * Checks actions against the form they belong to. `formId` is that form's id,
 * so an action cannot open the form it is on.
 */
export function checkFormActions(
  input: unknown,
  form: CompiledForm,
  options: { formId?: string } = {},
): FormActionsCheck {
  const parsed = formActionsSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => ({
        code: 'invalid_actions',
        message: issue.message,
        path: issue.path
          .map((part) => (typeof part === 'number' ? `[${String(part)}]` : `.${String(part)}`))
          .join(''),
      })),
    };
  }

  const issues: FormActionIssue[] = [];
  const seen = new Set<string>();
  parsed.data.forEach((action, index) => {
    const at = `[${String(index)}]`;
    if (seen.has(action.id)) {
      issues.push({
        code: 'duplicate_action_id',
        message: `Two actions are called "${action.id}"`,
        path: `${at}.id`,
        action: action.id,
      });
    }
    seen.add(action.id);

    if (action.when !== undefined) {
      for (const issue of checkFormCondition(form, action.when, `${at}.when`, action.id)) {
        issues.push({
          code: issue.code === 'inside_repeat' ? 'inside_repeat' : 'invalid_condition',
          message: issue.message,
          path: issue.path,
          action: action.id,
        });
      }
    }

    if (action.kind === 'expense_claim') {
      const element = form.elements.get(action.amount.field);
      const field = element?.field;
      if (element === undefined || field === undefined) {
        issues.push({
          code: 'unknown_field',
          message: `The amount of "${action.id}" names "${action.amount.field}", which is not a question of this form`,
          path: `${at}.amount.field`,
          action: action.id,
        });
      } else if (describeFieldType(field.type).valueType !== 'number') {
        issues.push({
          code: 'not_a_number',
          message: `The amount of "${action.id}" must be a number question or calculation; "${action.amount.field}" is not`,
          path: `${at}.amount.field`,
          action: action.id,
        });
      } else if (element.entries !== undefined) {
        issues.push({
          code: 'inside_repeat',
          message: `The amount of "${action.id}" is inside a repeating section; use a total outside it`,
          path: `${at}.amount.field`,
          action: action.id,
        });
      }
      issues.push(...descriptionIssues(action, at, FORM_ACTION_PLACEHOLDERS));
    } else if (action.kind === 'expense_lines') {
      issues.push(...expenseLinesIssues(action, form, at));
      issues.push(
        ...descriptionIssues(action, at, [
          ...FORM_ACTION_PLACEHOLDERS,
          ...EXPENSE_LINE_PLACEHOLDERS,
        ]),
      );
    } else if (options.formId !== undefined && action.form === options.formId) {
      issues.push({
        code: 'opens_itself',
        message: `"${action.id}" opens the form it is on`,
        path: `${at}.form`,
        action: action.id,
      });
    }
  });

  return issues.length === 0 ? { ok: true, actions: parsed.data } : { ok: false, issues };
}

function placeholdersOf(text: string): string[] {
  return [...text.matchAll(PLACEHOLDER)].map((match) => match[1] ?? '');
}

function descriptionIssues(
  action: ExpenseClaimAction | ExpenseLinesAction,
  at: string,
  allowed: readonly string[],
): FormActionIssue[] {
  const issues: FormActionIssue[] = [];
  for (const [locale, text] of Object.entries(action.description)) {
    for (const name of placeholdersOf(text)) {
      if (!allowed.includes(name)) {
        issues.push({
          code: 'unknown_placeholder',
          message: `The description of "${action.id}" names {{${name}}}; use ${allowed.map((p) => `{{${p}}}`).join(', ')}`,
          path: `${at}.description.${locale}`,
          action: action.id,
        });
      }
    }
  }
  return issues;
}

/** What each part of an expense line may be, by the field types that hold it. */
const LINE_PART_TYPES: Readonly<
  Record<
    'type' | 'amount' | 'date' | 'receipts' | 'note' | 'job' | 'customer',
    readonly Field['type'][]
  >
> = {
  type: ['dropdown', 'radio'],
  amount: ['number', 'decimal'],
  date: ['date'],
  receipts: ['photo', 'file'],
  note: ['text', 'long_text'],
  job: ['job'],
  customer: ['customer'],
};

const LINE_PART_WORDS: Readonly<Record<keyof typeof LINE_PART_TYPES, string>> = {
  type: 'a dropdown or radio question',
  amount: 'a number question or calculation',
  date: 'a date question',
  receipts: 'a photo or file question',
  note: 'a text question',
  job: 'a job question',
  customer: 'a customer question',
};

function expenseLinesIssues(
  action: ExpenseLinesAction,
  form: CompiledForm,
  at: string,
): FormActionIssue[] {
  const issues: FormActionIssue[] = [];
  const section = form.elements.get(action.section);
  if (section?.kind !== 'section' || section.repeat === undefined) {
    issues.push({
      code: section === undefined ? 'unknown_field' : 'not_repeatable',
      message:
        section === undefined
          ? `"${action.id}" reads its lines from "${action.section}", which is not a section of this form`
          : `"${action.id}" reads its lines from "${action.section}", which is not a repeating section`,
      path: `${at}.section`,
      action: action.id,
    });
    return issues;
  }

  const parts: [keyof typeof LINE_PART_TYPES, ElementId, string][] = [
    ['type', action.type.field, `${at}.type.field`],
    ...action.amount.fields.map((id, index): [keyof typeof LINE_PART_TYPES, ElementId, string] => [
      'amount',
      id,
      `${at}.amount.fields[${String(index)}]`,
    ]),
    ...(action.date === undefined
      ? []
      : [
          ['date', action.date.field, `${at}.date.field`] as [
            keyof typeof LINE_PART_TYPES,
            ElementId,
            string,
          ],
        ]),
    ...(action.receipts === undefined
      ? []
      : [
          ['receipts', action.receipts.field, `${at}.receipts.field`] as [
            keyof typeof LINE_PART_TYPES,
            ElementId,
            string,
          ],
        ]),
    ...(['note', 'job', 'customer'] as const).flatMap((part) => {
      const ref = action[part];
      return ref === undefined
        ? []
        : [
            [part, ref.field, `${at}.${part}.field`] as [
              keyof typeof LINE_PART_TYPES,
              ElementId,
              string,
            ],
          ];
    }),
  ];
  for (const [part, id, path] of parts) {
    const element = form.elements.get(id);
    const field = element?.field;
    if (element === undefined || field === undefined) {
      issues.push({
        code: 'unknown_field',
        message: `The ${part} of "${action.id}" names "${id}", which is not a question of this form`,
        path,
        action: action.id,
      });
    } else if (element.entries !== action.section) {
      issues.push({
        code: 'not_in_section',
        message: `The ${part} of "${action.id}" must be a question of the section "${action.section}"; "${id}" is not`,
        path,
        action: action.id,
      });
    } else if (!LINE_PART_TYPES[part].includes(field.type)) {
      issues.push({
        code: part === 'amount' ? 'not_a_number' : 'wrong_field_type',
        message: `The ${part} of "${action.id}" must be ${LINE_PART_WORDS[part]}; "${id}" is not`,
        path,
        action: action.id,
      });
    }
  }

  const types = expenseTypesOf(form, action);
  const names = new Map<string, string>();
  for (const type of types) {
    if (type.name.length > EXPENSE_TYPE_NAME_MAX) {
      issues.push({
        code: 'type_name_too_long',
        message: `The expense type "${type.value}" is named in ${String(type.name.length)} characters; keep its English label to ${String(EXPENSE_TYPE_NAME_MAX)}`,
        path: `${at}.type.field`,
        action: action.id,
      });
    }
    const key = type.name.toLowerCase();
    const other = names.get(key);
    if (other !== undefined) {
      issues.push({
        code: 'duplicate_type_name',
        message: `The expense types "${other}" and "${type.value}" have the same English label, so they would be one category`,
        path: `${at}.type.field`,
        action: action.id,
      });
    }
    names.set(key, type.value);
  }
  return issues;
}

/** One expense type of an `expense_lines` action: an option of its type question. */
export interface ExpenseType {
  /** The option's value, as stored in answers. */
  value: string;
  /** The company's expense category this type is claimed under: the English label, trimmed. */
  name: string;
  label: LocalizedText;
}

/**
 * The expense types an `expense_lines` action offers, in the question's order.
 * None when its type question is missing or not a choice: the checks say so.
 */
export function expenseTypesOf(form: CompiledForm, action: ExpenseLinesAction): ExpenseType[] {
  const field = form.elements.get(action.type.field)?.field;
  if (field === undefined || (field.type !== 'dropdown' && field.type !== 'radio')) {
    return [];
  }
  return field.options.map((option) => ({
    value: option.value,
    name: (option.label.en ?? Object.values(option.label)[0] ?? option.value).trim(),
    label: option.label,
  }));
}

// ---------------------------------------------------------------------------
// What a submit would do
// ---------------------------------------------------------------------------

export type PlannedAction =
  | {
      action: ExpenseClaimAction;
      /** Its condition held and the amount is more than nothing. */
      due: true;
      /** The amount, rounded to `scale` places, as decimal text. */
      amount: string;
    }
  | {
      action: ExpenseClaimAction;
      due: false;
      /** Why not: the condition, or no amount (blank, hidden, zero or less). */
      because: 'condition' | 'no_amount';
    }
  | { action: OpenFormAction; due: boolean; because?: 'condition' }
  | {
      action: ExpenseLinesAction;
      /** Its condition held and at least one entry is a whole expense line. */
      due: true;
      lines: PlannedExpenseLine[];
      /** Entries left out: no type, or no amount (blank, hidden, zero or less). */
      skipped: { entryId: string; because: 'no_type' | 'no_amount' }[];
    }
  | {
      action: ExpenseLinesAction;
      due: false;
      because: 'condition' | 'no_lines';
      skipped: { entryId: string; because: 'no_type' | 'no_amount' }[];
    };

/** One entry of an `expense_lines` section, as the claim it becomes. */
export interface PlannedExpenseLine {
  /** The entry's own id, kept for the life of the submission. */
  entryId: string;
  type: ExpenseType;
  /** Rounded to `scale` places, as decimal text; more than zero. */
  amount: string;
  /** `YYYY-MM-DD` when the line has its own date. */
  date?: string;
  /** The receipts question's files, in order. */
  receipts: MediaReference[];
  note?: string;
  /** The job the line was for, when its job question was answered. */
  workOrderId?: string;
  /** The customer the line was for, when its customer question was answered. */
  customerId?: string;
}

/**
 * What each action would do for these submitted answers. A condition that is
 * unknown (it reads an unanswered question) does not hold, as a hidden field's
 * would not. Amounts are rounded half away from zero to `scale` places, which
 * is the company's money scale (2 for piastres).
 */
export function planFormActions(
  form: CompiledForm,
  actions: readonly FormAction[],
  answers: Answers,
  options: { context?: EvaluationContext; scale?: number } = {},
): PlannedAction[] {
  const context = options.context ?? {};
  const evaluation = evaluateForm(form, answers, context);
  const scope = evaluationScope(form, evaluation, context);
  const holds = (when: Expression | undefined): boolean =>
    when === undefined || truth(evaluateExpression(when, scope)) === true;

  return actions.map((action): PlannedAction => {
    if (action.kind === 'open_form') {
      return holds(action.when)
        ? { action, due: true }
        : { action, due: false, because: 'condition' };
    }
    if (action.kind === 'expense_lines') {
      if (!holds(action.when)) {
        return { action, due: false, because: 'condition', skipped: [] };
      }
      const { lines, skipped } = planExpenseLines(form, action, evaluation, options.scale ?? 2);
      return lines.length === 0
        ? { action, due: false, because: 'no_lines', skipped }
        : { action, due: true, lines, skipped };
    }
    if (!holds(action.when)) {
      return { action, due: false, because: 'condition' };
    }
    const field = form.elements.get(action.amount.field)?.field;
    const value =
      field === undefined ? undefined : toRuleValue(field, evaluation.values.get(field.id));
    if (value?.type !== 'number') {
      return { action, due: false, because: 'no_amount' };
    }
    const amount: Decimal = rescale(value.value, options.scale ?? 2);
    if (compareDecimal(amount, fromInteger(0)) <= 0) {
      return { action, due: false, because: 'no_amount' };
    }
    return { action, due: true, amount: formatDecimal(amount) };
  });
}

function planExpenseLines(
  form: CompiledForm,
  action: ExpenseLinesAction,
  evaluation: ReturnType<typeof evaluateForm>,
  scale: number,
): {
  lines: PlannedExpenseLine[];
  skipped: { entryId: string; because: 'no_type' | 'no_amount' }[];
} {
  const types = new Map(expenseTypesOf(form, action).map((type) => [type.value, type]));
  const fieldOf = (id: ElementId): Field | undefined => form.elements.get(id)?.field;
  const lines: PlannedExpenseLine[] = [];
  const skipped: { entryId: string; because: 'no_type' | 'no_amount' }[] = [];

  for (const entry of evaluation.entries.get(action.section) ?? []) {
    const chosen = entry.values.get(action.type.field);
    const type = typeof chosen === 'string' ? types.get(chosen) : undefined;
    if (type === undefined) {
      skipped.push({ entryId: entry.id, because: 'no_type' });
      continue;
    }
    let amount: Decimal | undefined;
    for (const id of action.amount.fields) {
      const field = fieldOf(id);
      const value = field === undefined ? undefined : toRuleValue(field, entry.values.get(id));
      if (value?.type === 'number') {
        amount = rescale(value.value, scale);
        break;
      }
    }
    if (amount === undefined || compareDecimal(amount, fromInteger(0)) <= 0) {
      skipped.push({ entryId: entry.id, because: 'no_amount' });
      continue;
    }

    const line: PlannedExpenseLine = {
      entryId: entry.id,
      type,
      amount: formatDecimal(amount),
      receipts: [],
    };
    const date = action.date === undefined ? undefined : entry.values.get(action.date.field);
    if (typeof date === 'string' && date !== '') {
      line.date = date;
    }
    const files =
      action.receipts === undefined ? undefined : entry.values.get(action.receipts.field);
    if (Array.isArray(files)) {
      line.receipts = files.filter(isMediaReference);
    }
    const note = action.note === undefined ? undefined : entry.values.get(action.note.field);
    if (typeof note === 'string' && note.trim() !== '') {
      line.note = note.trim();
    }
    const job = action.job === undefined ? undefined : entry.values.get(action.job.field);
    if (isRecordReference(job)) {
      line.workOrderId = job.id;
    }
    const customer =
      action.customer === undefined ? undefined : entry.values.get(action.customer.field);
    if (isRecordReference(customer)) {
      line.customerId = customer.id;
    }
    lines.push(line);
  }
  return { lines, skipped };
}

function isRecordReference(value: unknown): value is RecordReference {
  return recordReferenceSchema.safeParse(value).success;
}

function isMediaReference(value: unknown): value is MediaReference {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { mediaId?: unknown }).mediaId === 'string'
  );
}

/**
 * A claim's description in one language, placeholders filled. Falls back to
 * English, then to any language given; an unknown or empty placeholder reads
 * as nothing, and runs of spaces left behind are closed up.
 */
export function fillActionText(
  text: LocalizedText,
  locale: string,
  values: Readonly<Partial<Record<FormActionPlaceholder | ExpenseLinePlaceholder, string>>>,
): string {
  const chosen = text[locale] ?? text.en ?? Object.values(text)[0] ?? '';
  return chosen
    .replace(
      PLACEHOLDER,
      (_whole, name: string) =>
        values[name as FormActionPlaceholder | ExpenseLinePlaceholder] ?? '',
    )
    .replace(/\s{2,}/g, ' ')
    .trim();
}
