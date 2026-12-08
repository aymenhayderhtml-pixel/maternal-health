/**
 * Care-continuum definitions shared by enrolment, the scheduler, the UI and reports.
 * Previously these were copy-pasted (and disagreed) across five files.
 */

/**
 * WHO 2016 ANC model: 8 contacts. Contact 1 is "up to 12 weeks"; the rest are at
 * fixed gestational weeks. (The app previously used 16 and 42 for contacts 1 and 8.)
 */
export const ANC_CONTACT_WEEKS = [12, 20, 26, 30, 34, 36, 38, 40] as const;

/** WHO postnatal contacts, in days after birth: 24h, day 3, day 7-14, 6 weeks. */
export const PNC_CONTACTS = [
  { number: 1, day: 1, label: "24h" },
  { number: 2, day: 3, label: "Day 3" },
  { number: 3, day: 10, label: "Day 7-14" },
  { number: 4, day: 42, label: "6 weeks" },
] as const;

/** Postnatal follow-up ends after the 6-week contact window closes. */
export const PNC_FOLLOW_UP_DAYS = 49;

/** Days after a scheduled visit before it counts as missed. */
export const MISSED_GRACE_DAYS = 1;

/** A visit attended within this many days of its scheduled date counts as on time. */
export const ON_TIME_WINDOW_DAYS = 7;

/** A pregnancy past EDD + this many days with no outcome is post-term/overdue. */
export const OVERDUE_DAYS_AFTER_EDD = 14;

export function ancContactLabel(contactNumber: number): string {
  const week = ANC_CONTACT_WEEKS[contactNumber - 1];
  return week ? `ANC ${contactNumber} (${contactNumber === 1 ? "≤12" : week}w)` : `ANC ${contactNumber}`;
}

export function pncContactLabel(contactNumber: number): string {
  const c = PNC_CONTACTS[contactNumber - 1];
  return c ? `PNC ${contactNumber} (${c.label})` : `PNC ${contactNumber}`;
}

/**
 * Parses UI contact identifiers such as "anc_3" / "pnc_2".
 */
export function parseContactType(raw: unknown): { kind: "anc" | "pnc"; number: number } | null {
  if (typeof raw !== "string") return null;
  const m = /^(anc|pnc)_(\d{1,2})$/.exec(raw.trim().toLowerCase());
  if (!m) return null;
  const kind = m[1] as "anc" | "pnc";
  const number = Number(m[2]);
  const max = kind === "anc" ? ANC_CONTACT_WEEKS.length : PNC_CONTACTS.length;
  if (number < 1 || number > max) return null;
  return { kind, number };
}

/**
 * Fallback for legacy appointments created before contactNumber existed: maps a
 * scheduled date to the nearest ANC contact by gestational age at that date.
 */
export function inferAncContactNumber(scheduledFor: Date, edd: Date | null | undefined): number {
  if (!edd) return 1;
  const gaAtVisit = 40 - (edd.getTime() - scheduledFor.getTime()) / (7 * 24 * 3600 * 1000);
  if (gaAtVisit <= 12) return 1;
  let best = 0;
  let bestDiff = Infinity;
  ANC_CONTACT_WEEKS.forEach((wk, i) => {
    const diff = Math.abs(wk - gaAtVisit);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = i;
    }
  });
  return best + 1;
}

/** Date on which the ANC contact falls for a pregnancy with the given EDD. */
export function ancContactDate(edd: Date, contactNumber: number): Date {
  const week = ANC_CONTACT_WEEKS[contactNumber - 1];
  return new Date(edd.getTime() - (40 - week) * 7 * 24 * 3600 * 1000);
}
