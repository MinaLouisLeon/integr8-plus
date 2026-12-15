import { describe, expect, it } from 'vitest';
import { dayName, lastDayOf, monthName } from './month.js';

describe('a monthly sheet’s month', () => {
  it('ends on the month’s last day, leap years included', () => {
    expect(lastDayOf('2026-12-01')).toBe('2026-12-31');
    expect(lastDayOf('2028-02-01')).toBe('2028-02-29');
    expect(lastDayOf('2026-04-01')).toBe('2026-04-30');
  });

  it('is named as written, whatever the machine’s time zone', () => {
    expect(monthName('2026-12-01', 'en')).toBe('December 2026');
    expect(dayName('2026-12-31', 'en')).toBe('December 31');
  });
});
