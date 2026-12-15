import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { openStorageCredential, sealStorageCredential } from './company-accounts.js';
import { billsStorage, computeStatement } from './statements.js';

const rate = { storageUsdPerGbMonth: 0.015, classAUsdPerMillion: 4.5, classBUsdPerMillion: 0.36 };

describe('a storage statement (P48)', () => {
  it('charges the month’s average size as GB-months, and every operation, at cost', () => {
    // 10 GB every day of a 30-day month is 10 GB-months.
    const figures = computeStatement({
      month: '2026-11',
      usage: {
        plan: 'standard',
        daysSampled: 30,
        byteDays: 30 * 10_000_000_000,
        classAOperations: 2_000_000,
        classBOperations: 10_000_000,
        storageMarginPct: 0,
      },
      rate,
    });
    expect(figures.month).toBe('2026-11-01');
    expect(figures.gbMonths).toBe(10);
    expect(figures.storageUsd).toBeCloseTo(0.15, 6);
    expect(figures.operationsUsd).toBeCloseTo(2 * 4.5 + 10 * 0.36, 6);
    expect(figures.marginUsd).toBe(0);
    expect(figures.totalUsd).toBeCloseTo(0.15 + 9 + 3.6, 6);
  });

  it('adds the plan’s margin on top, and counts no operations when none were measured', () => {
    const figures = computeStatement({
      month: '2026-02',
      usage: {
        plan: 'starter',
        daysSampled: 28,
        byteDays: 28 * 2_000_000_000,
        classAOperations: null,
        classBOperations: null,
        storageMarginPct: 20,
      },
      rate,
    });
    expect(figures.gbMonths).toBe(2);
    expect(figures.operationsUsd).toBe(0);
    expect(figures.marginUsd).toBeCloseTo(0.006, 6);
    expect(figures.totalUsd).toBeCloseTo(0.036, 6);
  });

  it('is not made for a test company or one paying Cloudflare itself', () => {
    expect(billsStorage({ isTest: false, owner: 'integr8' })).toBe(true);
    expect(billsStorage({ isTest: true, owner: 'integr8' })).toBe(false);
    expect(billsStorage({ isTest: false, owner: 'company' })).toBe(false);
  });
});

describe('a company storage key at rest (P48)', () => {
  const key = randomBytes(32);

  it('opens only for the same company and field', () => {
    const sealed = sealStorageCredential('secret-value', key, 'company-a', 'secretAccessKey');
    expect(sealed.startsWith('stor1.')).toBe(true);
    expect(sealed).not.toContain('secret-value');
    expect(openStorageCredential(sealed, key, 'company-a', 'secretAccessKey')).toBe('secret-value');
    expect(() => openStorageCredential(sealed, key, 'company-b', 'secretAccessKey')).toThrow();
    expect(() => openStorageCredential(sealed, key, 'company-a', 'accessKeyId')).toThrow();
    expect(() =>
      openStorageCredential(sealed, randomBytes(32), 'company-a', 'secretAccessKey'),
    ).toThrow();
  });
});
