/**
 * East Africa Time (Africa/Addis_Ababa, UTC+3, no DST) helpers.
 *
 * The app is hosted on Vercel, where the server clock is UTC, while every clinical
 * date the staff enter or read is local Ethiopian time. All "what day is it" and
 * "parse this date + time the clinician typed" logic must go through this module so
 * the server and the browser agree regardless of the runtime time zone.
 */

export const EAT_OFFSET_MINUTES = 180;
const EAT_OFFSET_MS = EAT_OFFSET_MINUTES * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Returns the UTC instant of 00:00 EAT on the EAT calendar day containing `at`. */
export function startOfDayEAT(at: Date = new Date()): Date {
  const shifted = at.getTime() + EAT_OFFSET_MS;
  const dayStartShifted = Math.floor(shifted / DAY_MS) * DAY_MS;
  return new Date(dayStartShifted - EAT_OFFSET_MS);
}

/** Returns the UTC instant of 23:59:59.999 EAT on the EAT day containing `at`. */
export function endOfDayEAT(at: Date = new Date()): Date {
  return new Date(startOfDayEAT(at).getTime() + DAY_MS - 1);
}

/** Hour of day (0-23) in EAT. */
export function hourEAT(at: Date): number {
  return new Date(at.getTime() + EAT_OFFSET_MS).getUTCHours();
}

/** "YYYY-MM-DD" of the EAT calendar day containing `at`. */
export function isoDateEAT(at: Date = new Date()): string {
  return new Date(at.getTime() + EAT_OFFSET_MS).toISOString().slice(0, 10);
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^(\d{2}):(\d{2})$/;

/**
 * Parses a clinician-entered local date ("YYYY-MM-DD") and optional time ("HH:MM")
 * as EAT wall-clock time. Returns null on malformed input instead of an Invalid Date.
 */
export function parseLocalEAT(date: string, time = "00:00"): Date | null {
  const dm = DATE_RE.exec(date?.trim() ?? "");
  const tm = TIME_RE.exec(time?.trim() ?? "");
  if (!dm || !tm) return null;
  const [y, mo, d] = [Number(dm[1]), Number(dm[2]), Number(dm[3])];
  const [h, mi] = [Number(tm[1]), Number(tm[2])];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  const utc = Date.UTC(y, mo - 1, d, h, mi) - EAT_OFFSET_MS;
  const result = new Date(utc);
  // Reject roll-overs such as 2025-02-31.
  if (isoDateEAT(result) !== date.trim()) return null;
  return result;
}

/**
 * Parses either a full ISO timestamp (with zone) or a bare local date/datetime
 * ("YYYY-MM-DD" or "YYYY-MM-DDTHH:MM") interpreted as EAT.
 */
export function parseClinicalDate(raw: unknown): Date | null {
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
  if (typeof raw !== "string" || !raw.trim()) return null;
  const s = raw.trim();
  if (DATE_RE.test(s)) return parseLocalEAT(s, "12:00");
  const local = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(:\d{2}(\.\d+)?)?$/.exec(s);
  if (local) return parseLocalEAT(local[1], local[2]);
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function addDays(at: Date, days: number): Date {
  return new Date(at.getTime() + days * DAY_MS);
}

export function diffDays(later: Date, earlier: Date): number {
  return Math.floor((later.getTime() - earlier.getTime()) / DAY_MS);
}
