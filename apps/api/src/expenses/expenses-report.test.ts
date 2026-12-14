import { listZip, readEntry } from '@integr8/form-package';
import type { ExpenseClaim } from '@integr8/db';
import { describe, expect, it } from 'vitest';
import { currentLines } from '../routes/v1/submissions.js';
import { exportFileName, monthBounds, summarize } from './month-report.js';
import { columnName, escapeXml, excelDate, writeWorkbook } from './workbook.js';

function claim(overrides: Partial<ExpenseClaim>): ExpenseClaim {
  return {
    id: 'c1',
    reference: 1,
    claimantId: 'u1' as ExpenseClaim['claimantId'],
    categoryId: 'fuel',
    workOrderId: null,
    spentOn: '2026-12-03',
    amount: '100.00',
    currency: 'EGP',
    description: '',
    status: 'submitted',
    clientActionId: null,
    submittedAt: new Date('2026-12-03T10:00:00Z'),
    decidedBy: null,
    decidedAt: null,
    rejectReason: null,
    settleVia: null,
    paidVia: null,
    paidBy: null,
    paidAt: null,
    paymentReference: null,
    payrollRunId: null,
    submissionId: 's1',
    formActionId: 'lines',
    approvedAmount: null,
    amountNote: null,
    payableAmount: overrides.approvedAmount ?? overrides.amount ?? '100.00',
    formEntryId: 'e1',
    customerId: null,
    replacesClaimId: null,
    version: 1,
    ...overrides,
  };
}

const decoder = new TextDecoder();

describe('the workbook', () => {
  it('is a ZIP with the parts Excel opens, one sheet per sheet given', () => {
    const bytes = writeWorkbook(
      [
        {
          name: 'Lines',
          headingRow: true,
          rows: [
            [{ text: 'Date' }, { text: 'Amount' }],
            [{ date: '2026-12-03' }, { amount: '150.50' }],
            [null, { count: 2 }],
          ],
        },
        {
          name: 'Summary: a/b',
          rows: [[{ text: 'Tom & <Jerry>', bold: true }]],
          rightToLeft: true,
        },
      ],
      new Date('2026-12-14T00:00:00Z'),
    );
    const records = listZip(bytes, 50);
    const names = records.map((record) => record.name);
    expect(names).toEqual(
      expect.arrayContaining([
        '[Content_Types].xml',
        '_rels/.rels',
        'xl/workbook.xml',
        'xl/_rels/workbook.xml.rels',
        'xl/styles.xml',
        'xl/worksheets/sheet1.xml',
        'xl/worksheets/sheet2.xml',
      ]),
    );
    const read = (name: string) =>
      decoder.decode(
        readEntry(
          bytes,
          records.find((record) => record.name === name)!,
        ),
      );
    const lines = read('xl/worksheets/sheet1.xml');
    expect(lines).toContain('<v>46359</v>');
    expect(lines).toContain('<v>150.50</v>');
    expect(lines).toContain('state="frozen"');
    const summary = read('xl/worksheets/sheet2.xml');
    expect(summary).toContain('Tom &amp; &lt;Jerry&gt;');
    expect(summary).toContain('rightToLeft="1"');
    // A colon and a slash are not allowed in a sheet name.
    expect(read('xl/workbook.xml')).not.toContain('Summary: a/b');
  });

  it('names columns, dates and text as Excel expects', () => {
    expect([columnName(0), columnName(25), columnName(26), columnName(701)]).toEqual([
      'A',
      'Z',
      'AA',
      'ZZ',
    ]);
    expect(excelDate('1900-03-01')).toBe(61);
    expect(excelDate('not a date')).toBeUndefined();
    expect(escapeXml('a\u0001b"c')).toBe('ab&quot;c');
  });
});

describe('a month of claims', () => {
  it('has its first and last day', () => {
    expect(monthBounds('2026-02')).toEqual({ first: '2026-02-01', last: '2026-02-28' });
    expect(monthBounds('2028-02').last).toBe('2028-02-29');
    expect(exportFileName('2026-12', false)).toBe('expenses-2026-12-draft.xlsx');
    expect(exportFileName('2026-12', true)).toBe('expenses-2026-12.xlsx');
  });

  it('adds up by status, by person and by type, leaving withdrawn lines out', () => {
    const summary = summarize(
      [
        claim({ id: 'a', amount: '100.00' }),
        claim({ id: 'b', amount: '50.25', status: 'approved', approvedAmount: '40.00' }),
        claim({ id: 'c', amount: '20.00', status: 'paid', claimantId: 'u2' as never }),
        claim({ id: 'd', amount: '30.00', status: 'rejected', categoryId: 'meals' }),
        claim({ id: 'e', amount: '999.00', status: 'withdrawn' }),
      ],
      new Map([
        ['u1', 'Mona'],
        ['u2', 'Adel'],
      ]),
      new Map([
        ['fuel', 'Fuel'],
        ['meals', 'Meals'],
      ]),
    );
    expect(summary.totals).toEqual({
      lines: 4,
      claimed: '200.25',
      waiting: 1,
      waitingAmount: '100',
      approved: '60',
      paid: '20',
      rejected: '30',
    });
    expect(summary.byEmployee.map((row) => row.name)).toEqual(['Adel', 'Mona']);
    expect(summary.byType.map((row) => [row.name, row.totals.lines])).toEqual([
      ['Fuel', 3],
      ['Meals', 1],
    ]);
  });
});

describe('the lines of a submission', () => {
  it('shows the newest claim of each entry, in the order the entries were made', () => {
    const lines = currentLines(
      [
        claim({ id: 'a', formEntryId: 'e1' }),
        claim({ id: 'b', formEntryId: 'e2' }),
        claim({ id: 'a2', formEntryId: 'e1', replacesClaimId: 'a' }),
        claim({ id: 'other', formActionId: 'another' }),
      ],
      'lines',
    );
    expect(lines.map((line) => line.id)).toEqual(['a2', 'b']);
  });
});
