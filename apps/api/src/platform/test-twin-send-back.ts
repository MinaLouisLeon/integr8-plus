import { type PlatformUserId, toTenantId, toUserId } from '@integr8/core';
import {
  type FormVersion,
  getPlatformDataSource,
  type Tenant,
  type TenantSettings,
  type TenantTransaction,
  withTenant,
} from '@integr8/db';
import {
  assertPicturesFit,
  bringTemplatesIn,
  companyStore,
  copyPictures,
  discardPictures,
  type PictureCopy,
  type PictureSource,
} from '../documents/template-copies.js';
import { conflict, notFound } from '../http/errors.js';
import { categoryOf, mediaKey, type MediaStorage } from '../media/storage.js';
import { readSetup, remapActions, type SourceSetup } from './test-twin.js';

/**
 * Sending a test twin's setup back to the real company it was made from
 * (P44, the owner's decision D5, 2026-12-14): the whole setup goes back in
 * one step, from the twin's page in the staff app, by a person in a full
 * staff session, with a reason.
 *
 * It adds and updates, and never removes: something the real company has and
 * the twin does not is left alone, because a twin may be days old and the
 * company's own office may have added it since.
 *
 * - **Settings:** branding (the logo and app icon copied when they differ),
 *   colours and theme, time zone and language, working hours and days, the
 *   qualification warning, the menu tabs and the rate per kilometre. Never the
 *   currency (it locks once money is recorded), the website address, link
 *   pattern and website switches, or e-invoicing.
 * - **Modules:** each switched as it is in the twin.
 * - **Company roles** by name: added, or their permissions and description
 *   updated; one whose base role differs is skipped (people hold it on that
 *   base).
 * - **Qualification types** and **expense categories** by name, added.
 * - **Job types** by code: added or updated, their forms and qualifications
 *   pointed at the real company's own.
 * - **Deadline rules:** replaced when they differ.
 * - **Ledger accounts** by code, added, when both have a ledger; a ledger is
 *   never set up here (its start date is the company's own choice).
 * - **Forms** by title: each arrives as a **draft**, never published, so a
 *   person looks at it before engineers fill it. A form the company has gets a
 *   new draft (its draft replaced); a new one is created with its draft. "Open
 *   the next form" steps are pointed at the company's forms with the same
 *   titles, or left out. PDF templates whose name the form does not have yet
 *   are added with their pictures; one with the same name is left as it is.
 *
 * The same reading answers the preview (`dryRun`), so the staff app shows what
 * will change before anything does.
 */

const SETTING_KEYS = [
  'brandColour',
  'shellColour',
  'defaultTheme',
  'timezone',
  'locale',
  'workDayStarts',
  'workDayEnds',
  'workingDays',
  'qualificationWarningDays',
  'showCompanyName',
  'hiddenNavSections',
  'kmRate',
] as const satisfies readonly (keyof TenantSettings)[];

export interface SendBackPlan {
  /** The settings that change; `logo` and `appIcon` when their pictures do. */
  settings: string[];
  modules: { key: string; enabled: boolean }[];
  roles: { added: string[]; updated: string[]; skipped: string[] };
  qualificationTypes: string[];
  jobTypes: { added: string[]; updated: string[] };
  deadlineRules: boolean;
  expenseCategories: string[];
  ledgerAccounts: string[];
  forms: { added: string[]; drafted: string[] };
  /** `<form> — <template>`, added. */
  documentTemplates: string[];
  /** "Open the next form" steps left out: no form of that title in the company. */
  droppedActions: number;
}

export interface SentBack {
  twin: Tenant;
  source: Tenant;
  plan: SendBackPlan;
  applied: boolean;
  /** Set when the pictures could not be copied and were left out. */
  storageProblem: string | null;
}

/** The company the twin was made from, as its own audit log says. */
export async function twinSourceOf(twinId: string): Promise<Tenant> {
  const platform = getPlatformDataSource();
  const twin = await platform.tenants.findById(twinId);
  if (twin?.deletedAt !== null) {
    throw notFound('This company does not exist.');
  }
  const lines = twin.isTest
    ? await withTenant(toTenantId(twin.id), (tx) =>
        tx.auditLog.list({ resourceType: 'tenant', resourceId: twin.id, limit: 50 }),
      )
    : [];
  const filled = lines.find((line) => line.action === 'tenant.test_twin_filled');
  const sourceId = (filled?.metadata as { sourceTenantId?: unknown } | null)?.sourceTenantId;
  if (typeof sourceId !== 'string') {
    throw conflict('not_a_twin', 'This company is not a test twin.');
  }
  const source = await platform.tenants.findById(sourceId);
  if (source?.deletedAt !== null || source.id === twin.id) {
    throw conflict('twin_source_gone', 'The company this twin was made from no longer exists.');
  }
  if (source.status === 'cancelled') {
    throw conflict('company_closed', 'The company this twin was made from is closed.');
  }
  return source;
}

interface TargetForm {
  id: string;
  title: string;
  draft: FormVersion | undefined;
  templateNames: Set<string>;
}

interface Target {
  settings: TenantSettings;
  flags: Record<string, boolean>;
  brandFiles: Map<string, { byteSize: number; contentType: string; etag: string | null }>;
  roles: Awaited<ReturnType<TenantTransaction['tenantRoles']['list']>>;
  qualificationTypes: Awaited<ReturnType<TenantTransaction['qualifications']['listTypes']>>;
  jobTypes: Awaited<ReturnType<TenantTransaction['jobTypes']['list']>>;
  deadlineRules: SourceSetup['deadlineRules'];
  expenseCategories: string[];
  ledgerCodes: Set<string> | null;
  forms: TargetForm[];
}

async function readTarget(tenantId: string): Promise<Target> {
  const flags = await getPlatformDataSource().settings.flagsFor(tenantId);
  return withTenant(toTenantId(tenantId), async (tx) => {
    const settings = await tx.settings.get();
    const brandIds = [settings.logoMediaId, settings.appIconMediaId].filter(
      (id): id is string => id !== null,
    );
    const forms: TargetForm[] = [];
    for (const form of await tx.forms.listForms()) {
      if (form.archivedAt !== null) {
        continue;
      }
      const templates = await tx.documentTemplates.list({ formId: form.id });
      forms.push({
        id: form.id,
        title: form.title,
        draft: await tx.forms.findDraft(form.id),
        templateNames: new Set(templates.map((template) => key(template.name))),
      });
    }
    const ledger = await tx.ledger.settings();
    return {
      settings,
      flags,
      brandFiles: new Map(
        (await tx.files.findMany(brandIds)).map((file) => [
          file.id,
          { byteSize: file.byteSize, contentType: file.contentType, etag: file.etag },
        ]),
      ),
      roles: await tx.tenantRoles.list(),
      qualificationTypes: await tx.qualifications.listTypes(),
      jobTypes: await tx.jobTypes.list(),
      deadlineRules: (await tx.deadlines.listRules()).map((rule) => ({
        priority: rule.priority,
        responseMinutes: rule.responseMinutes,
        completionMinutes: rule.completionMinutes,
        clock: rule.clock,
        warnMinutes: rule.warnMinutes,
      })),
      expenseCategories: (await tx.hrExpenses.categories()).map((category) => category.name),
      ledgerCodes:
        ledger === undefined
          ? null
          : new Set(
              (await tx.ledger.accounts({ includeArchived: true })).map((account) => account.code),
            ),
      forms,
    };
  });
}

/** Names are matched the way people read them: case and outer spaces aside. */
function key(name: string): string {
  return name.trim().toLowerCase();
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function sortedRules(rules: SourceSetup['deadlineRules']) {
  return [...rules].sort((a, b) => a.priority.localeCompare(b.priority));
}

function samePicture(
  twin: PictureSource | undefined,
  target: { byteSize: number; contentType: string } | undefined,
): boolean {
  if (twin === undefined) {
    return true;
  }
  return target?.byteSize === twin.byteSize && target.contentType === twin.contentType;
}

/** The twin's form content that goes back: its draft, or its last published version. */
function contentOf(form: SourceSetup['forms'][number]) {
  return form.draft ?? form.published;
}

function planOf(twin: SourceSetup, target: Target): SendBackPlan {
  const settings: string[] = SETTING_KEYS.filter(
    (name) => !same(twin.settings[name], target.settings[name]),
  );
  const brandOf = (id: string | null) =>
    id === null ? undefined : twin.brandPictures.find((picture) => picture.id === id);
  const logo = brandOf(twin.settings.logoMediaId);
  const icon = brandOf(twin.settings.appIconMediaId);
  if (
    !samePicture(
      logo,
      target.settings.logoMediaId === null
        ? undefined
        : target.brandFiles.get(target.settings.logoMediaId),
    )
  ) {
    settings.push('logo');
  }
  if (
    !samePicture(
      icon,
      target.settings.appIconMediaId === null
        ? undefined
        : target.brandFiles.get(target.settings.appIconMediaId),
    )
  ) {
    settings.push('appIcon');
  }

  const modules = Object.entries(twin.flags)
    .filter(([name, enabled]) => (target.flags[name] ?? false) !== enabled)
    .map(([name, enabled]) => ({ key: name, enabled }));

  const roles: SendBackPlan['roles'] = { added: [], updated: [], skipped: [] };
  for (const role of twin.roles) {
    const existing = target.roles.find((candidate) => key(candidate.name) === key(role.name));
    if (existing === undefined) {
      roles.added.push(role.name);
    } else if (existing.baseRole !== role.baseRole) {
      roles.skipped.push(role.name);
    } else if (
      !same(existing.description, role.description) ||
      !same([...existing.added].sort(), [...role.added].sort()) ||
      !same([...existing.removed].sort(), [...role.removed].sort())
    ) {
      roles.updated.push(role.name);
    }
  }

  const qualificationNames = new Set(target.qualificationTypes.map((type) => key(type.name)));
  const categoryNames = new Set(target.expenseCategories.map(key));
  const targetTitles = new Map(target.forms.map((form) => [key(form.title), form]));

  const forms: SendBackPlan['forms'] = { added: [], drafted: [] };
  const documentTemplates: string[] = [];
  let droppedActions = 0;
  const knownTitles = new Set([...targetTitles.keys(), ...twin.forms.map((f) => key(f.title))]);
  for (const form of twin.forms) {
    const content = contentOf(form);
    if (content === null) {
      continue;
    }
    const existing = targetTitles.get(key(form.title));
    (existing === undefined ? forms.added : forms.drafted).push(form.title);
    for (const template of form.templates) {
      if (existing?.templateNames.has(key(template.name)) !== true) {
        documentTemplates.push(`${form.title} — ${template.name}`);
      }
    }
    // A step whose form has no title the company will have after this is dropped.
    const twinTitle = new Map(twin.forms.map((f) => [f.id, key(f.title)]));
    for (const action of content.actions) {
      const target = (action as { kind?: unknown; form?: unknown }).form;
      if ((action as { kind?: unknown }).kind === 'open_form') {
        const title = twinTitle.get(String(target));
        if (title === undefined || !knownTitles.has(title)) {
          droppedActions += 1;
        }
      }
    }
  }

  const jobTypes: SendBackPlan['jobTypes'] = { added: [], updated: [] };
  for (const type of twin.jobTypes) {
    const existing = target.jobTypes.find((candidate) => candidate.code === type.code);
    (existing === undefined ? jobTypes.added : jobTypes.updated).push(type.name);
  }

  return {
    settings,
    modules,
    roles,
    qualificationTypes: twin.qualificationTypes
      .filter((type) => !qualificationNames.has(key(type.name)))
      .map((type) => type.name),
    jobTypes,
    deadlineRules:
      twin.deadlineRules.length > 0 &&
      !same(sortedRules(twin.deadlineRules), sortedRules(target.deadlineRules)),
    expenseCategories: twin.expenseCategories
      .filter((category) => !categoryNames.has(key(category.name)))
      .map((category) => category.name),
    ledgerAccounts:
      twin.ledger === null || target.ledgerCodes === null
        ? []
        : twin.ledger.accounts
            .filter((account) => !target.ledgerCodes!.has(account.code))
            .map((account) => account.code),
    forms,
    documentTemplates,
    droppedActions,
  };
}

export async function sendSetupBack(input: {
  twinId: string;
  by: PlatformUserId;
  media: MediaStorage;
  dryRun: boolean;
}): Promise<SentBack> {
  const platform = getPlatformDataSource();
  const source = await twinSourceOf(input.twinId);
  const twinTenant = (await platform.tenants.findById(input.twinId))!;
  const twin = await readSetup(input.twinId);
  const target = await readTarget(source.id);
  const plan = planOf(twin, target);
  if (input.dryRun) {
    return { twin: twinTenant, source, plan, applied: false, storageProblem: null };
  }

  // Which pictures travel: a changed logo or icon, and those of the templates
  // that are added.
  const logo = plan.settings.includes('logo')
    ? twin.brandPictures.find((picture) => picture.id === twin.settings.logoMediaId)
    : undefined;
  const icon = plan.settings.includes('appIcon')
    ? twin.brandPictures.find((picture) => picture.id === twin.settings.appIconMediaId)
    : undefined;
  const titles = new Map(target.forms.map((form) => [key(form.title), form]));
  const templatesOf = (form: SourceSetup['forms'][number]) => {
    const existing = titles.get(key(form.title));
    return form.templates.filter(
      (template) => existing?.templateNames.has(key(template.name)) !== true,
    );
  };
  const pictures: PictureSource[] = [
    ...[logo, icon].filter((picture): picture is PictureSource => picture !== undefined),
    ...twin.forms.flatMap((form) => (templatesOf(form).length > 0 ? form.pictures : [])),
  ];

  let copies: PictureCopy[] = [];
  let storageProblem: string | null = null;
  let store: Awaited<ReturnType<typeof companyStore>> | null = null;
  if (pictures.length > 0) {
    try {
      await assertPicturesFit(source.id, pictures);
      store = await companyStore(input.media, source.id);
      copies = await copyPictures(
        await companyStore(input.media, input.twinId),
        store,
        pictures,
        mediaKey,
      );
    } catch (error) {
      storageProblem = error instanceof Error ? error.message : String(error);
      copies = [];
    }
  }
  const copyOf = new Map(copies.map((copy) => [copy.from, copy]));

  for (const module of plan.modules) {
    await platform.settings.setFlag({
      tenantId: source.id,
      key: module.key,
      enabled: module.enabled,
      updatedBy: input.by,
    });
  }

  const actor = toUserId(input.by);
  try {
    await withTenant(toTenantId(source.id), (tx) =>
      apply(tx, { twin, target, plan, copyOf, actor, templatesOf }),
    );
  } catch (error) {
    if (store !== null) {
      await discardPictures(store, copies);
    }
    throw error;
  }
  return { twin: twinTenant, source, plan, applied: true, storageProblem };
}

async function apply(
  tx: TenantTransaction,
  input: {
    twin: SourceSetup;
    target: Target;
    plan: SendBackPlan;
    copyOf: Map<string, PictureCopy>;
    actor: ReturnType<typeof toUserId>;
    templatesOf: (form: SourceSetup['forms'][number]) => SourceSetup['forms'][number]['templates'];
  },
): Promise<void> {
  const { twin, target, plan, copyOf, actor } = input;

  const brand: { logoMediaId?: string; appIconMediaId?: string } = {};
  for (const [name, id] of [
    ['logoMediaId', twin.settings.logoMediaId],
    ['appIconMediaId', twin.settings.appIconMediaId],
  ] as const) {
    const copy = id === null ? undefined : copyOf.get(id);
    if (copy !== undefined) {
      await tx.files.recordGenerated({
        id: copy.id,
        bucket: copy.bucket,
        storageKey: copy.storageKey,
        stored: copy.stored,
        category: categoryOf(copy.contentType),
        uploadedBy: actor,
        linkedEntity: null,
      });
      brand[name] = copy.id;
    }
  }
  const s = twin.settings;
  await tx.settings.update({
    ...brand,
    brandColour: s.brandColour,
    shellColour: s.shellColour,
    defaultTheme: s.defaultTheme,
    timezone: s.timezone,
    locale: s.locale,
    workDayStarts: s.workDayStarts,
    workDayEnds: s.workDayEnds,
    workingDays: s.workingDays,
    qualificationWarningDays: s.qualificationWarningDays,
    showCompanyName: s.showCompanyName,
    hiddenNavSections: s.hiddenNavSections,
    kmRate: s.kmRate,
  });

  for (const role of twin.roles) {
    const existing = target.roles.find((candidate) => key(candidate.name) === key(role.name));
    if (existing === undefined) {
      await tx.tenantRoles.create(
        {
          name: role.name,
          description: role.description,
          baseRole: role.baseRole,
          added: role.added,
          removed: role.removed,
        },
        actor,
      );
    } else if (plan.roles.updated.includes(role.name)) {
      await tx.tenantRoles.update(existing.id, existing.version, {
        name: existing.name,
        description: role.description,
        added: role.added,
        removed: role.removed,
      });
    }
  }

  const qualificationIds = new Map(
    target.qualificationTypes.map((type) => [key(type.name), type.id]),
  );
  for (const type of twin.qualificationTypes) {
    if (!qualificationIds.has(key(type.name))) {
      const written = await tx.qualifications.createType(
        { name: type.name, kind: type.kind, description: type.description },
        actor,
      );
      if (written.outcome === 'written') {
        qualificationIds.set(key(type.name), written.type.id);
      }
    }
  }

  // Accounts before categories, so a category keeps its account by code.
  const accountIdOf = new Map<string, string>();
  if (twin.ledger !== null && target.ledgerCodes !== null) {
    for (const account of twin.ledger.accounts) {
      if (!target.ledgerCodes.has(account.code)) {
        await tx.ledger.createAccount(
          { code: account.code, name: account.name, type: account.type },
          actor,
        );
      }
      const made = await tx.ledger.accountByCode(account.code);
      if (made !== undefined) {
        accountIdOf.set(account.id, made.id);
      }
    }
  }
  for (const category of twin.expenseCategories) {
    if (plan.expenseCategories.includes(category.name)) {
      await tx.hrExpenses.createCategory(
        {
          name: category.name,
          accountId:
            category.accountId === null ? null : (accountIdOf.get(category.accountId) ?? null),
        },
        actor,
      );
    }
  }

  // Forms: first every one the company will have, so steps can point at them.
  const formIds = new Map<string, string>(); // twin form id → company form id
  const titles = new Map(target.forms.map((form) => [key(form.title), form]));
  for (const form of twin.forms) {
    if (contentOf(form) === null) {
      continue;
    }
    const existing = titles.get(key(form.title));
    if (existing !== undefined) {
      formIds.set(form.id, existing.id);
      continue;
    }
    const created = await tx.forms.createForm({
      title: form.title,
      createdBy: actor,
      fillRoles: form.fillRoles,
      signatureRequired: form.signatureRequired,
      period: form.period,
    });
    formIds.set(form.id, created.id);
  }
  // A step to a form that only the company has, by title, still finds it.
  for (const form of twin.forms) {
    if (!formIds.has(form.id)) {
      const existing = titles.get(key(form.title));
      if (existing !== undefined) {
        formIds.set(form.id, existing.id);
      }
    }
  }
  for (const form of twin.forms) {
    const content = contentOf(form);
    const formId = formIds.get(form.id);
    if (content === null || formId === undefined) {
      continue;
    }
    const actions = remapActions(content.actions, formIds).actions;
    const existing = titles.get(key(form.title));
    if (existing?.draft !== undefined) {
      await tx.forms.updateDraft(existing.draft.id, content.definition);
      const draft = await tx.forms.findDraft(formId);
      if (draft !== undefined) {
        await tx.forms.saveDraftActions(formId, actions, draft.revision);
      }
    } else {
      await tx.forms.createDraft({
        formId,
        definition: content.definition,
        actions,
        createdBy: actor,
      });
    }
    const templates = input.templatesOf(form);
    const formCopies = form.pictures.map((picture) => copyOf.get(picture.id));
    if (templates.length > 0 && formCopies.every((copy) => copy !== undefined)) {
      await bringTemplatesIn({ tx, formId, templates, copies: formCopies, by: actor });
    }
  }

  const twinQualificationName = new Map(
    twin.qualificationTypes.map((type) => [type.id, key(type.name)]),
  );
  for (const type of twin.jobTypes) {
    const fields = {
      name: type.name,
      code: type.code,
      description: type.description,
      expectedDurationMinutes: type.expectedDurationMinutes,
      defaultPriority: type.defaultPriority,
      instructions: type.instructions,
      checklist: type.checklist,
      beforePhotos: type.beforePhotos,
      afterPhotos: type.afterPhotos,
      signatureRequired: type.signatureRequired,
      forms: type.forms
        .filter((link) => formIds.has(link.formId))
        .sort((a, b) => a.position - b.position)
        .map((link) => ({ formId: formIds.get(link.formId)!, required: link.required })),
    };
    // By code, archived ones included: a code is the company's for good.
    const existing = await tx.jobTypes.findByCode(type.code);
    const jobTypeId =
      existing === undefined
        ? (await tx.jobTypes.create(fields, actor)).id
        : ((await tx.jobTypes.update(existing.id, fields))?.id ?? existing.id);
    const required = (twin.jobTypeQualifications.get(type.id) ?? [])
      .map((id) => qualificationIds.get(twinQualificationName.get(id) ?? ''))
      .filter((id): id is string => id !== undefined);
    await tx.qualifications.setJobTypeRequirements(jobTypeId, required, actor);
  }

  if (plan.deadlineRules) {
    await tx.deadlines.replaceRules(twin.deadlineRules, actor);
  }
}
