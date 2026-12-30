import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPlatformDataSource } from '../connection.js';
import { generateVolume } from '../volume/generate.js';
import {
  connectAsApp,
  connectAsOwner,
  createTenant,
  releaseTestDatabase,
  requireDisposableDatabase,
  truncateAll,
  useTestDatabase,
} from './harness.js';

/**
 * A company's demo (0031): ending it leaves the company's records exactly as
 * they were when it started, keeps the setup as staff left it, and touches
 * nobody else's rows.
 */

const USER = '00000000-0000-4000-8000-0000000de001';
const inOneWeek = () => new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

let owner: pg.Client;
let company: string;
let neighbour: string;

beforeAll(async () => {
  useTestDatabase();
  await truncateAll();
  owner = await connectAsOwner();
  // Two companies with rows in most tables, made real by hand: the generator
  // only makes test companies, and a test company has no demo.
  await generateVolume(requireDisposableDatabase().adminUrl, {
    companies: 2,
    years: 1,
    scale: 0.004,
  });
  await owner.query('set session_replication_role = replica');
  await owner.query('update tenants set is_test = false');
  await owner.query('set session_replication_role = origin');
  const ids = await owner.query<{ id: string }>('select id from tenants order by slug');
  company = ids.rows[0]!.id;
  neighbour = ids.rows[1]!.id;
}, 120_000);

afterAll(async () => {
  await owner.end();
  await releaseTestDatabase();
});

async function tablesWith(...rules: string[]): Promise<string[]> {
  const result = await owner.query<{ name: string }>(
    'select table_name as name from demo_table_rules where rule = any ($1) order by 1',
    [rules],
  );
  return result.rows.map((row) => row.name);
}

/** A fingerprint of every row a company has in these tables. */
async function fingerprint(
  tenantId: string,
  tables: readonly string[],
): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const table of tables) {
    const result = await owner.query<{ print: string }>(
      `select count(*)::text || ':' || coalesce(md5(string_agg(t::text, '|' order by t::text)), '') as print
         from public.${table} t where t.tenant_id = $1`,
      [tenantId],
    );
    found[table] = result.rows[0]!.print;
  }
  return found;
}

async function addFile(tenantId: string): Promise<string> {
  const id = randomUUID();
  await owner.query(
    `insert into files (id, tenant_id, bucket, storage_key, byte_size, content_type, category, uploaded_by)
     values ($1, $2, 'bucket', $3, 100, 'image/png', 'image', $4)`,
    [id, tenantId, `k/${id}`, USER],
  );
  return id;
}

const fileState = async (id: string) =>
  (
    await owner.query<{ deleted: boolean; due: boolean | null }>(
      'select deleted_at is not null as deleted, purge_after <= now() as due from files where id = $1',
      [id],
    )
  ).rows[0];

describe('the rules', () => {
  it('names every company table once, and no table that is not one', async () => {
    const companyTables = await owner.query<{ name: string }>(
      `select distinct child.relname::text as name
         from pg_constraint con
         join pg_class child on child.oid = con.conrelid
         join pg_class parent on parent.oid = con.confrelid
         join pg_attribute att on att.attrelid = child.oid and att.attnum = any (con.conkey)
        where con.contype = 'f' and parent.relname = 'tenants'
          and parent.relnamespace = 'public'::regnamespace
          and child.relnamespace = 'public'::regnamespace
          and not child.relispartition and att.attname = 'tenant_id'
        order by 1`,
    );
    expect((await tablesWith('keep', 'restore', 'clear', 'files')).sort()).toEqual(
      companyTables.rows.map((row) => row.name).sort(),
    );
  });

  it('lets no kept table point at a table that is put back or emptied', async () => {
    const pointing = await owner.query<{ key: string }>(
      `select c.relname || ' -> ' || p.relname as key
         from pg_constraint con
         join pg_class c on c.oid = con.conrelid
         join pg_class p on p.oid = con.confrelid
         join demo_table_rules child on child.table_name = c.relname and child.rule = 'keep'
         join demo_table_rules parent on parent.table_name = p.relname
        where con.contype = 'f' and not c.relispartition and parent.rule in ('restore', 'clear')`,
    );
    expect(pointing.rows).toEqual([]);
  });
});

describe('a demo', () => {
  it('puts every record back as it was, keeps the setup, and leaves a neighbour alone', async () => {
    const platform = getPlatformDataSource();
    const restored = await tablesWith('restore');
    const everything = await tablesWith('keep', 'restore', 'clear', 'files');
    const before = await fingerprint(company, restored);
    expect(Object.values(before).filter((print) => !print.startsWith('0:')).length).toBeGreaterThan(
      20,
    );
    const neighbourBefore = await fingerprint(neighbour, everything);
    const setupFile = await addFile(company);

    const started = await platform.tenants.startDemo(company, inOneWeek());
    expect(started?.phase).toBe('demo');
    expect(started?.demoEndsAt).not.toBeNull();

    // The demo: records changed, deleted and added in every table that is put back.
    await owner.query('set session_replication_role = replica');
    for (const table of restored) {
      await owner.query(
        `delete from public.${table} where ctid in
           (select ctid from public.${table} where tenant_id = $1 limit 5) and tenant_id = $1`,
        [company],
      );
    }
    await owner.query(`update customers set name = 'Changed in the demo' where tenant_id = $1`, [
      company,
    ]);
    await owner.query(`update files set deleted_at = now(), purge_after = now() where id = $1`, [
      setupFile,
    ]);
    await owner.query('set session_replication_role = origin');
    await owner.query(
      `insert into customers (tenant_id, name, created_by) values ($1, 'Demo customer', $2)`,
      [company, USER],
    );
    await owner.query(
      `insert into tenant_users (tenant_id, user_id, email, display_name, role, status, demo_account)
       values ($1, $2, 'owner@demo.example.com', 'Demo owner', 'owner', 'active', true)`,
      [company, randomUUID()],
    );
    const demoFile = await addFile(company);
    const demoLogo = await addFile(company);
    const demoPicture = await addFile(company);
    await owner.query(
      `insert into tenant_settings (tenant_id, logo_media_id) values ($1, $2)
       on conflict (tenant_id) do update set logo_media_id = excluded.logo_media_id`,
      [company, demoLogo],
    );
    const form = await owner.query<{ id: string }>(
      `insert into forms (tenant_id, title, created_by) values ($1, 'Made during the demo', $2) returning id`,
      [company, USER],
    );
    await owner.query(
      `insert into form_versions (tenant_id, form_id, status, definition, definition_schema_version, created_by)
       values ($1, $2, 'draft', $3, 1, $4)`,
      [company, form.rows[0]!.id, JSON.stringify({ picture: demoPicture }), USER],
    );

    const additions = await platform.tenants.demoAdditions(company);
    expect(additions.records.customers).toBe(1);
    expect(additions.files).toBe(1);
    expect(additions.fileBytes).toBe(100);

    const ended = await platform.tenants.endDemo(company);
    expect(ended?.phase).toBe('setup');
    expect(ended?.demoEndsAt).toBeNull();
    expect(ended?.demoEndedAt).not.toBeNull();

    expect(await fingerprint(company, restored)).toEqual(before);
    for (const [table, print] of Object.entries(
      await fingerprint(company, await tablesWith('clear')),
    )) {
      expect(print, table).toBe('0:');
    }
    expect(await fileState(demoFile)).toEqual({ deleted: true, due: true });
    expect((await fileState(setupFile))?.deleted).toBe(false);
    expect((await fileState(demoLogo))?.deleted).toBe(false);
    expect((await fileState(demoPicture))?.deleted).toBe(false);
    const kept = await owner.query('select 1 from forms where id = $1', [form.rows[0]!.id]);
    expect(kept.rowCount).toBe(1);
    const snapshot = await owner.query('select 1 from demo_snapshots where tenant_id = $1', [
      company,
    ]);
    expect(snapshot.rowCount).toBe(0);
    expect(await fingerprint(neighbour, everything)).toEqual(neighbourBefore);
  });

  it('changes nothing when it cannot be ended whole', async () => {
    const platform = getPlatformDataSource();
    const tenant = await createTenant('demo-broken');
    await owner.query(`update tenants set phase = 'setup' where id = $1`, [tenant.id]);
    await owner.query(`insert into customers (tenant_id, name, created_by) values ($1, 'A', $2)`, [
      tenant.id,
      USER,
    ]);
    await platform.tenants.startDemo(tenant.id, inOneWeek());
    // A record to put back whose customer is not there.
    await owner.query(
      `insert into demo_snapshots (tenant_id, table_name, position, record)
       select tenant_id, 'customer_contacts', 1,
              jsonb_build_object('id', gen_random_uuid(), 'tenant_id', tenant_id, 'customer_id',
                                 gen_random_uuid(), 'name', 'Orphan', 'created_at', now(), 'updated_at', now())
         from customers where tenant_id = $1`,
      [tenant.id],
    );
    await owner.query(
      `insert into customers (tenant_id, name, created_by) values ($1, 'In the demo', $2)`,
      [tenant.id, USER],
    );

    await expect(platform.tenants.endDemo(tenant.id)).rejects.toThrow(/customer_contacts/u);

    expect((await platform.tenants.findById(tenant.id))?.phase).toBe('demo');
    const customers = await owner.query('select 1 from customers where tenant_id = $1', [
      tenant.id,
    ]);
    expect(customers.rowCount).toBe(2);
  });

  it('starts only from setup, never for a test company, and ends only once', async () => {
    const platform = getPlatformDataSource();
    const published = await createTenant('demo-published');
    await expect(platform.tenants.startDemo(published.id, inOneWeek())).rejects.toThrow(
      /not in setup/u,
    );
    const test = await platform.tenants.create({
      slug: `demo-test-${randomUUID().slice(0, 8)}`,
      name: 'Test company',
      isTest: true,
    });
    await expect(platform.tenants.startDemo(test.id, inOneWeek())).rejects.toThrow(/not in setup/u);
    await expect(platform.tenants.endDemo(company)).rejects.toThrow(/not in a demo/u);
  });

  it('is out of the runtime role’s reach', async () => {
    const app = await connectAsApp();
    try {
      await expect(app.query('select end_company_demo($1)', [company])).rejects.toThrow(
        /permission denied/u,
      );
      await expect(app.query('select 1 from demo_snapshots')).rejects.toThrow(/permission denied/u);
    } finally {
      await app.end();
    }
  });
});
