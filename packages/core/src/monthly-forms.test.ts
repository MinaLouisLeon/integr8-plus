import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  previousPeriodStart,
  isPeriodStart,
  monthlySheetId,
  nextPeriodStart,
  periodEnded,
  periodLastDay,
  periodStartOf,
  sha1,
  uuidV5,
} from './monthly-forms.js';

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

describe('the hash a sheet id is made with', () => {
  it('is SHA-1, at every length around a block boundary', () => {
    for (const length of [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 1000]) {
      const message = new Uint8Array(length).map((_, index) => (index * 31 + 7) & 0xff);
      expect(hex(sha1(message)), String(length)).toBe(
        createHash('sha1').update(message).digest('hex'),
      );
    }
  });
});

describe('a UUID version 5', () => {
  it('matches RFC 9562’s example (the DNS namespace, "www.example.com")', () => {
    expect(uuidV5('6ba7b810-9dad-11d1-80b4-00c04fd430c8', 'www.example.com')).toBe(
      '2ed6657d-e927-568b-95e1-2665a8aea6a2',
    );
  });
});

describe('a monthly sheet', () => {
  const sheet = {
    tenantId: '11111111-1111-4111-8111-111111111111',
    formId: '22222222-2222-4222-8222-222222222222',
    userId: '33333333-3333-4333-8333-333333333333',
    periodStart: '2026-12-01',
  };

  it('has one id everywhere, which the month, the form or the person changes', () => {
    // Pinned: a phone and the server must agree byte for byte, release after release.
    expect(monthlySheetId(sheet)).toBe(monthlySheetId({ ...sheet }));
    expect(monthlySheetId(sheet)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
    expect(monthlySheetId({ ...sheet, tenantId: sheet.tenantId.toUpperCase() })).toBe(
      monthlySheetId(sheet),
    );
    expect(monthlySheetId({ ...sheet, periodStart: '2027-01-01' })).not.toBe(monthlySheetId(sheet));
    expect(monthlySheetId({ ...sheet, userId: sheet.formId })).not.toBe(monthlySheetId(sheet));
  });

  it('falls in the month of the company’s time zone, not the server’s', () => {
    // 23:30 UTC on 31 December is already 1 January in Cairo (UTC+2).
    const lateEvening = new Date('2026-12-31T23:30:00Z');
    expect(periodStartOf(lateEvening, 'UTC')).toBe('2026-12-01');
    expect(periodStartOf(lateEvening, 'Africa/Cairo')).toBe('2027-01-01');
    expect(periodEnded('2026-12-01', lateEvening, 'UTC')).toBe(false);
    expect(periodEnded('2026-12-01', lateEvening, 'Africa/Cairo')).toBe(true);
  });

  it('knows its next month and its last day', () => {
    expect(nextPeriodStart('2026-12-01')).toBe('2027-01-01');
    expect(nextPeriodStart('2027-01-01')).toBe('2027-02-01');
    expect(periodLastDay('2028-02-01')).toBe('2028-02-29');
    expect(periodLastDay('2027-02-01')).toBe('2027-02-28');
    expect(periodLastDay('2026-12-01')).toBe('2026-12-31');
    expect(isPeriodStart('2026-12-01')).toBe(true);
    expect(isPeriodStart('2026-12-02')).toBe(false);
    expect(isPeriodStart('2026-13-01')).toBe(false);
  });
});

describe('previousPeriodStart', () => {
  it('steps back a month, across a year', () => {
    expect(previousPeriodStart('2026-03-01')).toBe('2026-02-01');
    expect(previousPeriodStart('2027-01-01')).toBe('2026-12-01');
  });
});
