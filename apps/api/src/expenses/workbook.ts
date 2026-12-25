import { writeZip, type ZipEntryInput } from '@integr8/form-package';

/**
 * A small Excel workbook writer (Office Open XML, `.xlsx`): sheets of rows of
 * text, numbers, amounts and dates, a bold heading row frozen at the top, and
 * right-to-left sheets for Arabic. Enough for an export; no formulas, so no
 * cell a person typed can ever run as one.
 *
 * Written here rather than taken from a library: the format needed is a handful
 * of XML files in a ZIP, and the repository already has a ZIP writer.
 */

export type WorkbookCell =
  | null
  | { text: string; bold?: boolean }
  /** Decimal text, as money is kept: `"150.50"`. Shown with two places. */
  | { amount: string; bold?: boolean }
  | { count: number; bold?: boolean }
  /** `YYYY-MM-DD`, shown as a date. */
  | { date: string };

export interface WorkbookSheet {
  /** Up to 31 characters; characters Excel refuses in a sheet name are replaced. */
  name: string;
  rows: readonly (readonly WorkbookCell[])[];
  /** Widths in characters, by column. */
  columnWidths?: readonly number[];
  /** The first row is a heading: bold and frozen. */
  headingRow?: boolean;
  rightToLeft?: boolean;
}

export const XLSX_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

// Styles, by their index in styles.xml's cellXfs.
const STYLE_TEXT = 0;
const STYLE_BOLD = 1;
const STYLE_DATE = 2;
const STYLE_AMOUNT = 3;
const STYLE_AMOUNT_BOLD = 4;

const encoder = new TextEncoder();

export function writeWorkbook(sheets: readonly WorkbookSheet[], modified: Date): Uint8Array {
  if (sheets.length === 0) {
    throw new Error('A workbook needs a sheet');
  }
  const names = uniqueSheetNames(sheets.map((sheet) => sheet.name));
  const xml = (name: string, body: string): ZipEntryInput => ({
    name,
    data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${body}`),
    compress: true,
  });

  return writeZip(
    [
      xml(
        '[Content_Types].xml',
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
          `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
          `<Default Extension="xml" ContentType="application/xml"/>` +
          `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
          `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
          sheets
            .map(
              (_sheet, index) =>
                `<Override PartName="/xl/worksheets/sheet${String(index + 1)}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
            )
            .join('') +
          `</Types>`,
      ),
      xml(
        '_rels/.rels',
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
          `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
          `</Relationships>`,
      ),
      xml(
        'xl/workbook.xml',
        `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
          `<sheets>` +
          names
            .map(
              (name, index) =>
                `<sheet name="${escapeXml(name)}" sheetId="${String(index + 1)}" r:id="rId${String(index + 1)}"/>`,
            )
            .join('') +
          `</sheets></workbook>`,
      ),
      xml(
        'xl/_rels/workbook.xml.rels',
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
          sheets
            .map(
              (_sheet, index) =>
                `<Relationship Id="rId${String(index + 1)}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${String(index + 1)}.xml"/>`,
            )
            .join('') +
          `<Relationship Id="rId${String(sheets.length + 1)}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
          `</Relationships>`,
      ),
      xml(
        'xl/styles.xml',
        `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
          `<numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.00"/></numFmts>` +
          `<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>` +
          `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>` +
          `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
          `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
          `<cellXfs count="5">` +
          `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
          `<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>` +
          `<xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
          `<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
          `<xf numFmtId="164" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>` +
          `</cellXfs></styleSheet>`,
      ),
      ...sheets.map((sheet, index) =>
        xml(`xl/worksheets/sheet${String(index + 1)}.xml`, worksheet(sheet)),
      ),
    ],
    modified,
  );
}

function worksheet(sheet: WorkbookSheet): string {
  const view =
    `<sheetViews><sheetView workbookViewId="0"${sheet.rightToLeft === true ? ' rightToLeft="1"' : ''}>` +
    (sheet.headingRow === true
      ? `<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>`
      : '') +
    `</sheetView></sheetViews>`;
  const columns =
    sheet.columnWidths === undefined || sheet.columnWidths.length === 0
      ? ''
      : `<cols>${sheet.columnWidths
          .map(
            (width, index) =>
              `<col min="${String(index + 1)}" max="${String(index + 1)}" width="${String(width)}" customWidth="1"/>`,
          )
          .join('')}</cols>`;
  const rows = sheet.rows
    .map((row, rowIndex) => {
      const number = rowIndex + 1;
      const heading = sheet.headingRow === true && rowIndex === 0;
      const cells = row
        .map((cell, columnIndex) =>
          cellXml(cell, `${columnName(columnIndex)}${String(number)}`, heading),
        )
        .join('');
      return `<row r="${String(number)}">${cells}</row>`;
    })
    .join('');
  return (
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    view +
    columns +
    `<sheetData>${rows}</sheetData></worksheet>`
  );
}

function cellXml(cell: WorkbookCell, ref: string, heading: boolean): string {
  if (cell === null) {
    return '';
  }
  if ('text' in cell) {
    const style = heading || cell.bold === true ? STYLE_BOLD : STYLE_TEXT;
    return `<c r="${ref}" t="inlineStr"${style === STYLE_TEXT ? '' : ` s="${String(style)}"`}><is><t xml:space="preserve">${escapeXml(cell.text)}</t></is></c>`;
  }
  if ('amount' in cell) {
    if (!/^-?\d+(\.\d+)?$/.test(cell.amount)) {
      return '';
    }
    return `<c r="${ref}" s="${String(cell.bold === true ? STYLE_AMOUNT_BOLD : STYLE_AMOUNT)}"><v>${cell.amount}</v></c>`;
  }
  if ('count' in cell) {
    return `<c r="${ref}"${cell.bold === true ? ` s="${String(STYLE_BOLD)}"` : ''}><v>${String(cell.count)}</v></c>`;
  }
  const serial = excelDate(cell.date);
  return serial === undefined
    ? ''
    : `<c r="${ref}" s="${String(STYLE_DATE)}"><v>${String(serial)}</v></c>`;
}

/** `A`, `B`, … `Z`, `AA`, … for a zero-based column. */
export function columnName(index: number): string {
  let name = '';
  let rest = index + 1;
  while (rest > 0) {
    const digit = (rest - 1) % 26;
    name = String.fromCharCode(65 + digit) + name;
    rest = Math.floor((rest - 1) / 26);
  }
  return name;
}

/** Days since Excel's epoch (30 December 1899) for a `YYYY-MM-DD` day. */
export function excelDate(day: string): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (match === null) {
    return undefined;
  }
  const at = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Math.round((at - Date.UTC(1899, 11, 30)) / 86_400_000);
}

/** XML text, without the control characters XML 1.0 cannot carry. */
export function escapeXml(value: string): string {
  let kept = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    const allowed =
      code === 0x9 ||
      code === 0xa ||
      code === 0xd ||
      (code >= 0x20 && code !== 0xfffe && code !== 0xffff);
    if (allowed) kept += char;
  }
  return kept
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function uniqueSheetNames(names: readonly string[]): string[] {
  const used = new Set<string>();
  return names.map((name, index) => {
    let clean = name
      .replace(/[[\]:*?/\\]/g, ' ')
      .trim()
      .slice(0, 31);
    if (clean === '' || used.has(clean.toLowerCase())) {
      clean = `${clean.slice(0, 27)} ${String(index + 1)}`.trim();
    }
    used.add(clean.toLowerCase());
    return clean;
  });
}
