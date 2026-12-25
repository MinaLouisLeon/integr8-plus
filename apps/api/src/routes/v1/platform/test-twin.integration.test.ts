import { randomUUID } from 'node:crypto';
import { DEFAULT_CHART, toTenantId } from '@integr8/core';
import { getPlatformDataSource, withTenant } from '@integr8/db';
import { FORM_TEMPLATES } from '@integr8/form-engine/templates';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, type PlatformAdmin, startApi } from '../../../testing/api-harness.js';

/**
 * A test twin (P44, option A): a new test company with a real company's setup
 * and none of its business, made by a full staff session only; its chart of
 * accounts only when asked (D1), and a made-up person per company role (D2).
 */

let api: ApiHarness;
let full: PlatformAdmin;
let limited: PlatformAdmin;

const STAFF = '00000000-0000-4000-8000-0000000000f1';
const errorCode = (body: string) => (JSON.parse(body) as { error?: { code?: string } }).error?.code;

interface TwinBody {
  source: { id: string };
  twin: { id: string; slug: string; name: string };
  people: { role: string; companyRole: string | null; email: string; userId: string }[];
  copied: Record<string, number>;
  storageProblem: string | null;
}

let first: string;
let second: string;
let firstTwin: string;

beforeAll(async () => {
  api = await startApi();
  full = await api.platformAdmin('full');
  limited = await api.platformAdmin('developer', { scope: 'test_companies' });

  // The source's setup, and some business that must stay behind.
  const definition = FORM_TEMPLATES[0]!.definition as unknown as Record<string, unknown>;
  await getPlatformDataSource().settings.setFlag({
    tenantId: api.tenantId,
    key: 'hr',
    enabled: true,
    updatedBy: null,
  });
  await withTenant(toTenantId(api.tenantId), async (tx) => {
    const a = await tx.forms.createForm({ title: 'Site survey', createdBy: STAFF });
    const b = await tx.forms.createForm({ title: 'Follow-up', createdBy: STAFF });
    first = a.id;
    second = b.id;
    const draftB = await tx.forms.createDraft({ formId: b.id, definition, createdBy: STAFF });
    await tx.forms.publishDraft(draftB.id, STAFF);
    const draftA = await tx.forms.createDraft({
      formId: a.id,
      definition,
      createdBy: STAFF,
      actions: [{ id: 'next', kind: 'open_form', form: b.id, required: true }],
    });
    await tx.forms.publishDraft(draftA.id, STAFF);
    // A draft after the published version stays a draft in the twin.
    await tx.forms.createDraft({ formId: a.id, definition, createdBy: STAFF });

    const skill = await tx.qualifications.createType(
      { name: 'Gas safe', kind: 'certificate', description: null },
      STAFF,
    );
    const jobType = await tx.jobTypes.create(
      { name: 'Boiler service', code: 'BOILER', forms: [{ formId: a.id, required: true }] },
      STAFF,
    );
    if (skill.outcome === 'written') {
      await tx.qualifications.setJobTypeRequirements(jobType.id, [skill.type.id], STAFF);
    }
    await tx.tenantRoles.create(
      { name: 'Senior engineer', description: null, baseRole: 'engineer', added: [], removed: [] },
      STAFF,
    );
    const ledger = await tx.ledger.setUp(
      {
        startDate: '2026-01-01',
        fiscalStartMonth: 1,
        chart: DEFAULT_CHART.map((account) => ({
          code: account.code,
          name: account.name.en,
          type: account.type,
          ...(account.role === undefined ? {} : { role: account.role }),
        })),
      },
      STAFF,
    );
    if (ledger === 'already_set_up') {
      throw new Error('The test company already has a ledger');
    }
    const fuelAccount = (await tx.ledger.accounts()).find((account) => account.type === 'expense');
    await tx.hrExpenses.createCategory({ name: 'Fuel', accountId: fuelAccount!.id }, STAFF);
    await tx.settings.update({ brandColour: '#123456', workingDays: [7, 1, 2, 3, 4] });
    await tx.customers.create({ name: 'A real customer' }, STAFF);
  });
});

afterAll(async () => {
  await api.close();
});

describe('making a test twin', () => {
  it('is refused to a session limited to test companies', async () => {
    const refused = await api.call(limited.accessToken, {
      method: 'POST',
      url: `/v1/platform/companies/${api.tenantId}/test-twin`,
      payload: { reason: 'Developer MCP trying to read a real company' },
    });
    expect(refused.statusCode).toBe(403);
    expect(errorCode(refused.body)).toBe('session_scope');
  });

  it('needs a reason', async () => {
    const refused = await api.call(full.accessToken, {
      method: 'POST',
      url: `/v1/platform/companies/${api.tenantId}/test-twin`,
      payload: {},
    });
    // A body that fails its schema is a validation error (422), as everywhere.
    expect(refused.statusCode).toBe(422);
  });

  it('copies the setup and none of the business', async () => {
    const response = await api.call(full.accessToken, {
      method: 'POST',
      url: `/v1/platform/companies/${api.tenantId}/test-twin`,
      payload: { reason: 'Building the new inspection forms' },
    });
    expect(response.statusCode).toBe(201);
    const body = JSON.parse(response.body) as TwinBody;
    firstTwin = body.twin.id;
    expect(body.twin.slug.endsWith('-twin')).toBe(true);
    expect(body.copied).toMatchObject({
      forms: 2,
      publishedForms: 2,
      jobTypes: 1,
      qualificationTypes: 1,
      roles: 1,
      expenseCategories: 1,
      ledgerAccounts: 0,
      people: 9,
      droppedActions: 0,
    });
    expect(body.people.every((person) => person.email.endsWith('.test-twin.example.com'))).toBe(
      true,
    );

    const twin = await getPlatformDataSource().tenants.findById(body.twin.id);
    expect(twin?.isTest).toBe(true);
    expect((await getPlatformDataSource().settings.flagsFor(body.twin.id)).hr).toBe(true);

    await withTenant(toTenantId(body.twin.id), async (tx) => {
      expect((await tx.customers.list()).items).toEqual([]);
      const members = await tx.tenantUsers.list();
      expect(members).toHaveLength(9);
      expect(members.every((member) => member.status === 'active')).toBe(true);
      // The company role's made-up person holds it.
      const senior = body.people.find((person) => person.companyRole === 'Senior engineer');
      expect(senior?.email).toMatch(/^senior-engineer-1@.*\.test-twin\.example\.com$/u);
      expect(senior?.role).toBe('engineer');
      const [seniorRole] = await tx.tenantRoles.list();
      expect(members.find((member) => member.userId === senior?.userId)?.customRoleId).toBe(
        seniorRole?.id,
      );
      // No chart unless asked, so the category has no account.
      expect(await tx.ledger.settings()).toBeUndefined();
      expect((await tx.hrExpenses.categories())[0]?.accountId).toBeNull();

      const settings = await tx.settings.get();
      expect(settings.brandColour).toBe('#123456');
      expect(settings.workingDays).toEqual([7, 1, 2, 3, 4]);
      expect(settings.websiteUrl).toBeNull();

      const forms = await tx.forms.listForms();
      const survey = forms.find((form) => form.title === 'Site survey')!;
      const followUp = forms.find((form) => form.title === 'Follow-up')!;
      expect([survey.id, followUp.id]).not.toContain(first);
      expect([survey.id, followUp.id]).not.toContain(second);
      const published = await tx.forms.findLatestPublished(survey.id);
      expect(published?.actions).toEqual([
        { id: 'next', kind: 'open_form', form: followUp.id, required: true },
      ]);
      expect(await tx.forms.findDraft(survey.id)).toBeDefined();
      expect(await tx.forms.findDraft(followUp.id)).toBeUndefined();

      const [jobType] = await tx.jobTypes.list();
      expect(jobType?.code).toBe('BOILER');
      expect(jobType?.forms.map((link) => link.formId)).toEqual([survey.id]);
      const required = await tx.qualifications.jobTypeRequirements([jobType!.id]);
      expect(required.get(jobType!.id)).toHaveLength(1);
      expect((await tx.tenantRoles.list()).map((role) => role.name)).toEqual(['Senior engineer']);
      expect((await tx.hrExpenses.categories()).map((category) => category.name)).toEqual(['Fuel']);
    });

    // The real company's own log says a twin was made of it.
    const lines = await withTenant(toTenantId(api.tenantId), (tx) =>
      tx.auditLog.list({ limit: 20 }),
    );
    const line = lines.find((entry) => entry.action === 'tenant.test_twin_made');
    expect(line?.metadata).toMatchObject({
      twinTenantId: body.twin.id,
      reason: 'Building the new inspection forms',
    });
  });

  it('takes the next free slug for a second twin, with the chart when asked', async () => {
    const again = await api.call(full.accessToken, {
      method: 'POST',
      url: `/v1/platform/companies/${api.tenantId}/test-twin`,
      payload: { reason: 'A second try', chartOfAccounts: true },
    });
    expect(again.statusCode).toBe(201);
    const body = JSON.parse(again.body) as TwinBody;
    expect(body.twin.slug.endsWith('-twin-2')).toBe(true);
    expect(body.copied.ledgerAccounts).toBe(DEFAULT_CHART.length);

    await withTenant(toTenantId(body.twin.id), async (tx) => {
      const settings = await tx.ledger.settings();
      expect(settings?.startDate).toBe('2026-01-01');
      const accounts = await tx.ledger.accounts();
      expect(accounts).toHaveLength(DEFAULT_CHART.length);
      const [fuel] = await tx.hrExpenses.categories();
      const account = accounts.find((candidate) => candidate.id === fuel?.accountId);
      expect(account?.type).toBe('expense');
      expect(await tx.ledger.anyPosted()).toBe(false);
    });

    const taken = await api.call(full.accessToken, {
      method: 'POST',
      url: `/v1/platform/companies/${api.tenantId}/test-twin`,
      payload: { reason: 'A taken slug', slug: body.twin.slug },
    });
    expect(taken.statusCode).toBe(409);
    expect(errorCode(taken.body)).toBe('slug_taken');
  });

  it('answers 404 for a company that does not exist', async () => {
    const missing = await api.call(full.accessToken, {
      method: 'POST',
      url: `/v1/platform/companies/${randomUUID()}/test-twin`,
      payload: { reason: 'Nobody' },
    });
    expect(missing.statusCode).toBe(404);
  });
});

interface SendBackBody {
  source: { id: string };
  applied: boolean;
  changes: {
    settings: string[];
    roles: { added: string[]; updated: string[]; skipped: string[] };
    expenseCategories: string[];
    forms: { added: string[]; drafted: string[] };
    jobTypes: { added: string[]; updated: string[] };
    droppedActions: number;
  };
}

describe('sending a twin’s setup back', () => {
  it('is refused for a company that is not a twin, and to a limited session', async () => {
    const real = await api.call(full.accessToken, {
      method: 'GET',
      url: `/v1/platform/companies/${api.tenantId}/test-twin/send-back`,
    });
    expect(real.statusCode).toBe(409);
    expect(errorCode(real.body)).toBe('not_a_twin');

    const limitedCall = await api.call(limited.accessToken, {
      method: 'POST',
      url: `/v1/platform/companies/${firstTwin}/test-twin/send-back`,
      payload: { reason: 'Trying from the developer server' },
    });
    expect(limitedCall.statusCode).toBe(403);
  });

  it('previews, then sends the whole setup back as drafts, removing nothing', async () => {
    const definition = FORM_TEMPLATES[1]!.definition as unknown as Record<string, unknown>;
    await withTenant(toTenantId(firstTwin), async (tx) => {
      await tx.settings.update({ brandColour: '#654321' });
      await tx.tenantRoles.create(
        {
          name: 'Night dispatcher',
          description: null,
          baseRole: 'dispatcher',
          added: [],
          removed: [],
        },
        STAFF,
      );
      await tx.hrExpenses.createCategory({ name: 'Parking', accountId: null }, STAFF);
      const made = await tx.forms.createForm({ title: 'Roof check', createdBy: STAFF });
      await tx.forms.createDraft({ formId: made.id, definition, createdBy: STAFF });
      const survey = (await tx.forms.listForms()).find((form) => form.title === 'Site survey')!;
      const draft = await tx.forms.findDraft(survey.id);
      await tx.forms.updateDraft(draft!.id, definition);
    });
    // The real company has something the twin does not: it stays.
    await withTenant(toTenantId(api.tenantId), (tx) =>
      tx.hrExpenses.createCategory({ name: 'Tolls', accountId: null }, STAFF),
    );

    const preview = await api.call(full.accessToken, {
      method: 'GET',
      url: `/v1/platform/companies/${firstTwin}/test-twin/send-back`,
    });
    expect(preview.statusCode, preview.body).toBe(200);
    const planned = JSON.parse(preview.body) as SendBackBody;
    expect(planned.applied).toBe(false);
    expect(planned.source.id).toBe(api.tenantId);
    expect(planned.changes.settings).toEqual(['brandColour']);
    expect(planned.changes.roles.added).toEqual(['Night dispatcher']);
    expect(planned.changes.expenseCategories).toEqual(['Parking']);
    expect(planned.changes.forms.added).toEqual(['Roof check']);
    expect([...planned.changes.forms.drafted].sort()).toEqual(['Follow-up', 'Site survey']);
    expect(planned.changes.jobTypes.updated).toEqual(['Boiler service']);
    // Nothing changed yet.
    expect(
      (await withTenant(toTenantId(api.tenantId), (tx) => tx.settings.get())).brandColour,
    ).toBe('#123456');

    const sent = await api.call(full.accessToken, {
      method: 'POST',
      url: `/v1/platform/companies/${firstTwin}/test-twin/send-back`,
      payload: { reason: 'The new forms are ready' },
    });
    expect(sent.statusCode, sent.body).toBe(200);
    expect((JSON.parse(sent.body) as SendBackBody).applied).toBe(true);

    await withTenant(toTenantId(api.tenantId), async (tx) => {
      expect((await tx.settings.get()).brandColour).toBe('#654321');
      expect((await tx.tenantRoles.list()).map((role) => role.name).sort()).toEqual([
        'Night dispatcher',
        'Senior engineer',
      ]);
      expect((await tx.hrExpenses.categories()).map((category) => category.name).sort()).toEqual([
        'Fuel',
        'Parking',
        'Tolls',
      ]);
      const forms = await tx.forms.listForms();
      const roof = forms.find((form) => form.title === 'Roof check')!;
      // Drafts only: nothing new is published.
      expect(await tx.forms.findLatestPublished(roof.id)).toBeUndefined();
      expect(await tx.forms.findDraft(roof.id)).toBeDefined();
      const survey = await tx.forms.findDraft(first);
      expect(survey?.definition).toEqual(definition);
      // Its step still opens the company's own Follow-up.
      expect(survey?.actions).toEqual([
        { id: 'next', kind: 'open_form', form: second, required: true },
      ]);
      const [jobType] = await tx.jobTypes.list();
      expect(jobType?.forms.map((link) => link.formId)).toEqual([first]);
      expect(await tx.customers.list()).toMatchObject({ items: [{ name: 'A real customer' }] });
      const lines = await tx.auditLog.list({ limit: 20 });
      expect(
        lines.find((line) => line.action === 'tenant.test_twin_sent_back')?.metadata,
      ).toMatchObject({ twinTenantId: firstTwin, reason: 'The new forms are ready' });
    });

    // Sent again, nothing is left to add.
    const again = JSON.parse(
      (
        await api.call(full.accessToken, {
          method: 'GET',
          url: `/v1/platform/companies/${firstTwin}/test-twin/send-back`,
        })
      ).body,
    ) as SendBackBody;
    expect(again.changes.settings).toEqual([]);
    expect(again.changes.roles.added).toEqual([]);
    expect(again.changes.forms.added).toEqual([]);
  });
});
