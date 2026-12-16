import { z } from 'zod';
import { calendarDay } from './qualifications.js';

/**
 * Monthly forms (P49): a form filled once per person per month.
 *
 * Each person who fills such a form has one sheet a month, a submission that
 * stays open while the month runs and closes when it ends. Everything that has
 * to agree about a sheet without asking the server lives here, because the
 * desktop, the server and a phone with no signal must all name the same sheet:
 *
 * - which month a moment falls in, in the company's time zone;
 * - the sheet's id, a UUID version 5 of the company, the form, the person and
 *   the month, so two phones that start the same month offline send the same
 *   id and the server merges their entries into one sheet.
 */

/** How often each person fills a form: `month`, or (as `null`) each time. */
export const FORM_PERIODS = ['month'] as const;
export type FormPeriod = (typeof FORM_PERIODS)[number];
export const formPeriodSchema = z.enum(FORM_PERIODS);

/** The namespace of monthly sheet ids (a fixed, random UUID). Never change it. */
export const MONTHLY_SHEET_NAMESPACE = '8c6f2d4e-1b7a-4f3c-9e85-3d2a6b0c7f14';

const PERIOD_START = /^(\d{4})-(\d{2})-01$/u;

/** The first day of the month `at` falls in, in `timeZone`: `YYYY-MM-01`. */
export function periodStartOf(at: Date, timeZone: string): string {
  return `${calendarDay(at, timeZone).slice(0, 7)}-01`;
}

/** Whether a string is the first day of a month, as `period_start` holds. */
export function isPeriodStart(value: string): boolean {
  const match = PERIOD_START.exec(value);
  return match !== null && Number(match[2]) >= 1 && Number(match[2]) <= 12;
}

/** The first day of the next month. */
export function nextPeriodStart(periodStart: string): string {
  const match = PERIOD_START.exec(periodStart);
  if (match === null) {
    throw new RangeError(`Not the first day of a month: ${periodStart}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  return month === 12
    ? `${String(year + 1).padStart(4, '0')}-01-01`
    : `${String(year).padStart(4, '0')}-${String(month + 1).padStart(2, '0')}-01`;
}

/** The first day of the month before. */
export function previousPeriodStart(periodStart: string): string {
  const match = PERIOD_START.exec(periodStart);
  if (match === null) {
    throw new RangeError(`Not the first day of a month: ${periodStart}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  return month === 1
    ? `${String(year - 1).padStart(4, '0')}-12-01`
    : `${String(year).padStart(4, '0')}-${String(month - 1).padStart(2, '0')}-01`;
}

/** The last day of the month a sheet is for, `YYYY-MM-DD`. */
export function periodLastDay(periodStart: string): string {
  const match = PERIOD_START.exec(periodStart);
  if (match === null) {
    throw new RangeError(`Not the first day of a month: ${periodStart}`);
  }
  // Day 0 of the next month is the last day of this one.
  const last = new Date(Date.UTC(Number(match[1]), Number(match[2]), 0)).getUTCDate();
  return `${periodStart.slice(0, 8)}${String(last).padStart(2, '0')}`;
}

/**
 * Whether a sheet's month is over at `at` in the company's time zone: the
 * month `at` falls in starts after it. Strings compare as dates here.
 */
export function periodEnded(periodStart: string, at: Date, timeZone: string): boolean {
  return periodStartOf(at, timeZone) > periodStart;
}

/** The id of a person's sheet of a monthly form for a month. The same everywhere. */
export function monthlySheetId(input: {
  tenantId: string;
  formId: string;
  userId: string;
  periodStart: string;
}): string {
  return uuidV5(
    MONTHLY_SHEET_NAMESPACE,
    `${input.tenantId.toLowerCase()}:${input.formId.toLowerCase()}:${input.userId.toLowerCase()}:${input.periodStart}`,
  );
}

/** A UUID version 5 (RFC 9562): the same name always gives the same id. */
export function uuidV5(namespace: string, name: string): string {
  const space = hexBytes(namespace.replaceAll('-', ''));
  const text = new TextEncoder().encode(name);
  const message = new Uint8Array(space.length + text.length);
  message.set(space, 0);
  message.set(text, space.length);
  const bytes = sha1(message).subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function hexBytes(hex: string): Uint8Array {
  if (!/^[0-9a-f]{32}$/iu.test(hex)) {
    throw new RangeError('A UUID namespace is 32 hex digits');
  }
  const bytes = new Uint8Array(16);
  for (let index = 0; index < 16; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

/**
 * SHA-1, written out because the phone (Hermes) has no WebCrypto and this file
 * runs there too. It names ids, it guards no secret: SHA-1's weakness against a
 * chosen collision does not matter for an id whose inputs are all known.
 */
export function sha1(message: Uint8Array): Uint8Array {
  const bitLength = message.length * 8;
  const padded = new Uint8Array((((message.length + 8) >> 6) + 1) * 64);
  padded.set(message);
  padded[message.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLength / 0x1_0000_0000));
  view.setUint32(padded.length - 4, bitLength >>> 0);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);
  for (let block = 0; block < padded.length; block += 64) {
    for (let t = 0; t < 16; t += 1) {
      w[t] = view.getUint32(block + t * 4);
    }
    for (let t = 16; t < 80; t += 1) {
      const x = (w[t - 3] ?? 0) ^ (w[t - 8] ?? 0) ^ (w[t - 14] ?? 0) ^ (w[t - 16] ?? 0);
      w[t] = (x << 1) | (x >>> 31);
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let t = 0; t < 80; t += 1) {
      let f: number;
      let k: number;
      if (t < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (t < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (t < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = (((a << 5) | (a >>> 27)) + f + e + k + (w[t] ?? 0)) >>> 0;
      e = d;
      d = c;
      c = (b << 30) | (b >>> 2);
      b = a;
      a = temp;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }
  const digest = new Uint8Array(20);
  const out = new DataView(digest.buffer);
  [h0, h1, h2, h3, h4].forEach((word, index) => out.setUint32(index * 4, word));
  return digest;
}
