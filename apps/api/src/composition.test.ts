import type * as Db from '@integr8/db';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildServices } from './composition.js';
import { apiConfigSchema } from './config.js';

const calls = vi.hoisted((): string[] => []);

vi.mock('@integr8/db', async (original) => ({
  ...(await original<typeof Db>()),
  loadDatabaseConfig: () => ({}),
  configureDatabase: () => {
    calls.push('configure');
  },
  assertPlatformRoleIsLimited: () => {
    calls.push('check role');
    return Promise.reject(new Error('the platform role is too broad'));
  },
}));

const start = (environment: string): Promise<unknown> =>
  buildServices({
    config: { ...apiConfigSchema.parse({}), APP_ENV: environment } as never,
    env: {},
  });

describe('buildServices', () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it('checks the platform role in production, once the database is configured', async () => {
    // The other order stopped every production start: the check opened the
    // connection, and configureDatabase() refuses a database already in use.
    await expect(start('production')).rejects.toThrow('the platform role is too broad');
    expect(calls).toEqual(['configure', 'check role']);
  });

  it('does not check it anywhere else', async () => {
    // Fails later, on the sign-in settings this test leaves out.
    await expect(start('staging')).rejects.not.toThrow('the platform role is too broad');
    expect(calls).toEqual(['configure']);
  });
});
