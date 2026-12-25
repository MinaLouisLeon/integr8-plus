import { getPlatformDataSource, withTenant } from '@integr8/db';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RecordingEmailSender } from '../email/sender.js';
import { createLogger } from '../http/logger.js';
import { type ApiHarness, type PlatformAdmin, startApi } from '../testing/api-harness.js';
import { checkCompanyAccounts, runMoves } from './company-moves.js';
import { closeStatements } from './statements.js';
import { purgeTenantStorage } from './tenant-storage.js';

/**
 * P48's exit criteria, as tests: the monthly storage statement (part A) and a
 * company's own Cloudflare account (part B), on local storage, where the
 * company's "account" is a bucket on the same disk that must already exist.
 */

let api: ApiHarness;
let admin: PlatformAdmin;
const silent = createLogger({ level: 'error', write: () => undefined });

const SECRET = 'company-secret-access-key-value';
const KEY_ID = 'companykeyid1234';
const ACCOUNT = 'a'.repeat(32);

beforeAll(async () => {
  api = await startApi({ env: { STORAGE_CREDENTIALS_KEY: randomBytes(32).toString('base64') } });
  admin = await api.platformAdmin();
});

afterAll(async () => {
  await api.close();
});

async function storeFile(token: string, bytes: Uint8Array): Promise<string> {
  const created = await api.call(token, {
    method: 'POST',
    url: '/v1/media',
    payload: { contentType: 'image/jpeg', byteSize: bytes.byteLength },
  });
  expect(created.statusCode).toBe(201);
  const body = JSON.parse(created.body) as {
    media: { id: string };
    upload: { url: string; headers: Record<string, string> };
  };
  const target = new URL(body.upload.url);
  const sent = await api.app.inject({
    remoteAddress: api.remoteAddress,
    method: 'PUT',
    url: target.pathname + target.search,
    headers: body.upload.headers,
    payload: Buffer.from(bytes),
  });
  expect(sent.statusCode).toBe(200);
  const confirmed = await api.call(token, {
    method: 'POST',
    url: `/v1/media/${body.media.id}/complete`,
  });
  expect(confirmed.statusCode).toBe(200);
  return body.media.id;
}

/** The bytes a file's download link answers with. */
async function readFile(token: string, mediaId: string): Promise<Buffer> {
  const link = await api.call(token, { method: 'GET', url: `/v1/media/${mediaId}` });
  expect(link.statusCode).toBe(200);
  const url = new URL((JSON.parse(link.body) as { url: string }).url);
  const read = await api.app.inject({
    remoteAddress: api.remoteAddress,
    method: 'GET',
    url: url.pathname + url.search,
  });
  expect(read.statusCode).toBe(200);
  return read.rawPayload;
}

describe('the monthly storage statement (part A)', () => {
  it('closes last month at its rates plus the margin, once, and never changes it', async () => {
    const metering = getPlatformDataSource().metering;
    const tenant = (await getPlatformDataSource().tenants.findById(api.tenantId))!;
    await metering.setAllowance(tenant.plan, { storageMarginPct: 10, updatedBy: null });
    // Three days of 30 GB in a 30-day month: 3 GB-months.
    for (const day of ['2026-11-01', '2026-11-02', '2026-11-03']) {
      await metering.recordSample({
        tenantId: api.tenantId,
        sampledOn: day,
        bytes: 30_000_000_000,
        objects: 3,
        byCategory: {},
        allowanceBytes: null,
        classAOperations: 1_000_000,
        classBOperations: 0,
      });
    }

    const early = await closeStatements(new Date('2026-12-01T12:00:00Z'));
    expect(early.written).toBe(0);
    const closed = await closeStatements(new Date('2026-12-02T03:00:00Z'));
    expect(closed.month).toBe('2026-11');
    expect(closed.written).toBeGreaterThan(0);
    expect((await closeStatements(new Date('2026-12-03T03:00:00Z'))).written).toBe(0);

    const [statement] = await metering.companyStatements(api.tenantId);
    expect(statement?.gbMonths).toBe(3);
    expect(statement?.storageUsd).toBeCloseTo(0.045, 6);
    expect(statement?.operationsUsd).toBeCloseTo(13.5, 6);
    expect(statement?.marginUsd).toBeCloseTo(1.3545, 6);
    expect(statement?.totalUsd).toBeCloseTo(14.8995, 6);

    // The rates of a closed month cannot be changed afterwards.
    const late = await api.call(admin.accessToken, {
      method: 'PUT',
      url: '/v1/platform/storage/rates/2026-11',
      payload: { storageUsdPerGbMonth: 1, classAUsdPerMillion: 1, classBUsdPerMillion: 1 },
    });
    expect(late.statusCode).toBe(422);

    await metering.setAllowance(tenant.plan, { storageMarginPct: 0, updatedBy: null });
  });

  it('lists the month for staff with the company’s own currency, and on the company’s billing', async () => {
    const rate = await api.call(admin.accessToken, {
      method: 'PUT',
      url: '/v1/platform/storage/exchange-rates',
      payload: { month: '2026-11', currency: 'EGP', perUsd: 50 },
    });
    expect(rate.statusCode).toBe(204);

    const listed = await api.call(admin.accessToken, {
      method: 'GET',
      url: '/v1/platform/storage/statements?month=2026-11',
    });
    expect(listed.statusCode).toBe(200);
    const body = JSON.parse(listed.body) as {
      closed: boolean;
      items: { tenantId: string; currency: string; totalLocal: number | null }[];
    };
    expect(body.closed).toBe(true);
    const mine = body.items.find((item) => item.tenantId === api.tenantId);
    expect(mine?.currency).toBe('EGP');
    expect(mine?.totalLocal).toBeCloseTo(14.8995 * 50, 1);

    const owner = await api.signIn(await api.member('owner', 'billing-storage'));
    const billing = await api.call(owner, { method: 'GET', url: '/v1/billing/subscription' });
    expect(billing.statusCode).toBe(200);
    const storage = (
      JSON.parse(billing.body) as {
        storage: { owner: string; lastClosed: { month: string; totalUsd: number } | null };
      }
    ).storage;
    expect(storage.owner).toBe('integr8');
    expect(storage.lastClosed?.month).toBe('2026-11');
  });
});

describe('the company’s own Cloudflare account (part B)', () => {
  const bucket = `company-own-${randomBytes(4).toString('hex')}`;
  let token: string;
  let before: string;
  let bytes: Uint8Array;

  const account = (overrides: Record<string, unknown> = {}) => ({
    accountId: ACCOUNT,
    bucket,
    accessKeyId: KEY_ID,
    secretAccessKey: SECRET,
    reason: 'The company asked to pay Cloudflare itself',
    ...overrides,
  });

  it('changes nothing and says why when the bucket does not exist', async () => {
    token = await api.signIn(await api.member('owner', 'own-account'));
    bytes = new Uint8Array(randomBytes(2048));
    before = await storeFile(token, bytes);

    const refused = await api.call(admin.accessToken, {
      method: 'PUT',
      url: `/v1/platform/companies/${api.tenantId}/storage/account`,
      payload: account(),
    });
    expect(refused.statusCode).toBe(422);
    expect(refused.body).toContain('does not exist');
    expect(refused.body).not.toContain(SECRET);
    const location = await getPlatformDataSource().storage.find(api.tenantId);
    expect(location?.owner).toBe('integr8');
  });

  it('moves uploads at once and copies old files while they still open', async () => {
    await api.services.media.provision(bucket);
    const saved = await api.call(admin.accessToken, {
      method: 'PUT',
      url: `/v1/platform/companies/${api.tenantId}/storage/account`,
      payload: account(),
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.body).not.toContain(SECRET);
    expect(saved.body).not.toContain(KEY_ID);
    const view = JSON.parse(saved.body) as {
      owner: string;
      account: { keyHint: string; status: string };
      move: { status: string };
    };
    expect(view).toMatchObject({
      owner: 'company',
      account: { keyHint: '1234', status: 'active' },
      move: { status: 'running' },
    });

    // The key is sealed in the database, never in the audit log.
    const row = await getPlatformDataSource().storage.account(api.tenantId);
    expect(row?.secretAccessKeySealed).not.toContain(SECRET);
    const audit = await getPlatformDataSource().platformAudit.list();
    expect(JSON.stringify(audit)).not.toContain(SECRET);

    // The old file still opens before it is copied; a new one lands in the company's bucket.
    expect(Buffer.compare(await readFile(token, before), Buffer.from(bytes))).toBe(0);
    const after = await storeFile(token, new Uint8Array(randomBytes(1024)));
    expect(await api.services.media.open(bucket).head(`media/${after}`)).toBeDefined();

    // No size allowance on the company's own account (D3).
    const large = await api.call(token, {
      method: 'POST',
      url: '/v1/media',
      payload: { contentType: 'image/jpeg', byteSize: 4096 },
    });
    expect(large.statusCode).toBe(201);
    // Never sent: dropped, so it does not hold a later move open.
    const intent = (JSON.parse(large.body) as { media: { id: string } }).media.id;
    await withTenant(api.tenantId, (tx) => tx.files.deleteIntent(intent));
  });

  it('finishes the move: every file across, Integr8’s bucket gone', async () => {
    const oldBucket = api.services.media.bucketFor(api.tenantId);
    for (let turn = 0; turn < 3; turn += 1) {
      await runMoves({ media: api.services.media, logger: silent, workerId: 't', force: true });
    }
    const move = await getPlatformDataSource().storage.currentMove(api.tenantId);
    expect(move?.status).toBe('done');
    expect(move?.filesMoved).toBeGreaterThan(0);
    expect(await api.services.media.exists(oldBucket)).toBe(false);
    expect(Buffer.compare(await readFile(token, before), Buffer.from(bytes))).toBe(0);
  });

  it('refuses uploads with 503 and tells the owners when the key stops working', async () => {
    // The company deletes its bucket: the nightly check fails.
    await api.services.media.destroy(bucket);
    const email = new RecordingEmailSender();
    const report = await checkCompanyAccounts({
      media: api.services.media,
      email,
      logger: silent,
      workerId: 't',
      force: true,
    });
    expect(report.failing.map((row) => row.tenantId)).toContain(api.tenantId);
    expect(email.sent.length).toBeGreaterThan(0);

    const refused = await api.call(token, {
      method: 'POST',
      url: '/v1/media',
      payload: { contentType: 'image/jpeg', byteSize: 100 },
    });
    expect(refused.statusCode).toBe(503);
    expect(refused.body).toContain('storage_unavailable');

    // Fixed: the check passes again and uploads go through.
    await api.services.media.provision(bucket);
    const checked = await api.call(admin.accessToken, {
      method: 'POST',
      url: `/v1/platform/companies/${api.tenantId}/storage/account/check`,
    });
    expect((JSON.parse(checked.body) as { account: { status: string } }).account.status).toBe(
      'active',
    );
  });

  it('goes back to Integr8: files copied home, the company’s key deleted', async () => {
    const kept = await storeFile(token, new Uint8Array(randomBytes(512)));
    const back = await api.call(admin.accessToken, {
      method: 'POST',
      url: `/v1/platform/companies/${api.tenantId}/storage/account/return`,
      payload: { reason: 'The company asked to come back' },
    });
    expect(back.statusCode).toBe(200);
    for (let turn = 0; turn < 3; turn += 1) {
      await runMoves({ media: api.services.media, logger: silent, workerId: 't', force: true });
    }
    const registry = getPlatformDataSource().storage;
    expect((await registry.currentMove(api.tenantId))?.status).toBe('done');
    expect((await registry.find(api.tenantId))?.owner).toBe('integr8');
    expect(await registry.account(api.tenantId)).toBeUndefined();
    // The company's bucket is emptied, not removed: it is the company's.
    expect(await api.services.media.exists(bucket)).toBe(true);
    expect(
      await api.services.media
        .open(api.services.media.bucketFor(api.tenantId))
        .head(`media/${kept}`),
    ).toBeDefined();
  });

  it('closing a company on its own account empties its bucket and leaves the bucket', async () => {
    const saved = await api.call(admin.accessToken, {
      method: 'PUT',
      url: `/v1/platform/companies/${api.tenantId}/storage/account`,
      payload: account({ reason: 'The company moved to its own account again' }),
    });
    expect(saved.statusCode).toBe(200);
    for (let turn = 0; turn < 3; turn += 1) {
      await runMoves({ media: api.services.media, logger: silent, workerId: 't', force: true });
    }
    const store = api.services.media.open(bucket);
    const before: string[] = [];
    for await (const object of store.list()) {
      before.push(object.key);
    }
    expect(before.length).toBeGreaterThan(0);

    await purgeTenantStorage(api.services.media, api.tenantId);
    const after: string[] = [];
    for await (const object of store.list()) {
      after.push(object.key);
    }
    expect(after).toEqual([]);
    expect(await api.services.media.exists(bucket)).toBe(true);
    expect(await getPlatformDataSource().storage.account(api.tenantId)).toBeUndefined();
  });
});
