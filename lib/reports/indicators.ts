import type { Appointment, OutboxMessage, Participant, Pregnancy } from "@prisma/client";
import { ANC_CONTACT_WEEKS, MISSED_GRACE_DAYS, ON_TIME_WINDOW_DAYS, PNC_CONTACTS } from "@/lib/clinical/schedule";

/**
 * Indicator definitions shared by the Reports page and the export endpoint, so
 * the two can never disagree. Each indicator has an explicit numerator and a
 * denominator of events that were actually DUE (future and cancelled visits are
 * excluded).
 */

export type ReportParticipant = Participant & {
  pregnancies: Pregnancy[];
  appointments: Appointment[];
  outboxMessages: Pick<OutboxMessage, "status" | "gatewayMsgId">[];
};

const DAY_MS = 24 * 3600 * 1000;
const NON_FACILITY_PLACES = ["home delivery", "home", "in transit"];

export interface Ratio {
  numerator: number;
  denominator: number;
  ratePct: number;
}

export function ratio(numerator: number, denominator: number): Ratio {
  return {
    numerator,
    denominator,
    ratePct: denominator > 0 ? Math.round((numerator / denominator) * 1000) / 10 : 0,
  };
}

function isFacilityBirth(place: string | null): boolean | null {
  if (!place) return null; // unknown: excluded from the denominator
  return !NON_FACILITY_PLACES.includes(place.trim().toLowerCase());
}

export function computeIndicators(participants: ReportParticipant[], now: Date = new Date()) {
  const allApts = participants.flatMap((p) => p.appointments);
  const due = (a: Appointment) =>
    a.status !== "cancelled" && a.status !== "rescheduled" && a.scheduledFor.getTime() <= now.getTime() - MISSED_GRACE_DAYS * DAY_MS;

  // ANC contacts attended on time (within ON_TIME_WINDOW_DAYS of the scheduled date).
  const dueAnc = allApts.filter((a) => a.kind === "anc" && due(a));
  const ancOnTime = dueAnc.filter(
    (a) =>
      a.status === "attended" &&
      a.attendedAt &&
      Math.abs(a.attendedAt.getTime() - a.scheduledFor.getTime()) <= ON_TIME_WINDOW_DAYS * DAY_MS
  );

  // Missed visits and follow-up: a visit counts as missed if it is still missed,
  // was attended after the grace period, or was rescheduled after its date.
  const successorOf = new Map<number, Appointment>();
  for (const a of allApts) if (a.rescheduledFromId) successorOf.set(a.rescheduledFromId, a);
  const graceMs = MISSED_GRACE_DAYS * DAY_MS;
  let missedTotal = 0;
  let followedUp = 0;
  for (const a of allApts) {
    const deadline = a.scheduledFor.getTime() + graceMs;
    if (a.status === "missed") {
      missedTotal++;
    } else if (a.status === "attended" && a.attendedAt && a.attendedAt.getTime() > deadline) {
      missedTotal++;
      if (a.attendedAt.getTime() - a.scheduledFor.getTime() <= (ON_TIME_WINDOW_DAYS + MISSED_GRACE_DAYS) * DAY_MS) followedUp++;
    } else if (a.status === "rescheduled") {
      const next = successorOf.get(a.id);
      if (next && next.createdAt.getTime() > deadline) {
        missedTotal++;
        if (next.createdAt.getTime() - a.scheduledFor.getTime() <= (ON_TIME_WINDOW_DAYS + MISSED_GRACE_DAYS) * DAY_MS) followedUp++;
      }
    }
  }

  const deliveries = participants.flatMap((p) =>
    p.pregnancies.filter((pr) => pr.outcome === "live_birth" && pr.deliveredAt).map((pr) => ({ p, pr }))
  );
  const knownPlace = deliveries.filter(({ pr }) => isFacilityBirth(pr.deliveryPlace) !== null);
  const facilityBirths = knownPlace.filter(({ pr }) => isFacilityBirth(pr.deliveryPlace));

  const attendedAncFor = (p: ReportParticipant, pregnancyId: number) =>
    p.appointments.filter(
      (a) => a.kind === "anc" && a.status === "attended" && (a.pregnancyId == null || a.pregnancyId === pregnancyId)
    ).length;
  const anc4 = deliveries.filter(({ p, pr }) => attendedAncFor(p, pr.id) >= 4);
  const anc8 = deliveries.filter(({ p, pr }) => attendedAncFor(p, pr.id) >= 8);

  // PNC within 7 days, among deliveries at least 7 days ago.
  const pncEligible = deliveries.filter(({ pr }) => now.getTime() - pr.deliveredAt!.getTime() >= 7 * DAY_MS);
  const pncWithin7 = pncEligible.filter(({ p, pr }) =>
    p.appointments.some(
      (a) =>
        a.kind === "pnc" &&
        a.status === "attended" &&
        a.attendedAt &&
        a.attendedAt.getTime() - pr.deliveredAt!.getTime() <= 7 * DAY_MS
    )
  );

  // SMS: only real gateway submissions (sandbox fakes excluded).
  const realSms = participants
    .flatMap((p) => p.outboxMessages)
    .filter((m) => ["submitted", "sent", "delivered", "failed"].includes(m.status) && !m.gatewayMsgId?.startsWith("sandbox_"));
  const deliveredSms = realSms.filter((m) => m.status === "delivered");

  const enrolled = participants.filter((p) => p.status !== "withdrawn");

  return {
    activeWomen: participants.filter((p) => p.status === "active_pregnant" || p.status === "postnatal").length,
    ancOnTime: ratio(ancOnTime.length, dueAnc.length),
    ancAttended: dueAnc.filter((a) => a.status === "attended").length,
    anc4: ratio(anc4.length, deliveries.length),
    anc8: ratio(anc8.length, deliveries.length),
    missedFollowedUp: ratio(followedUp, missedTotal),
    facilityBirths: ratio(facilityBirths.length, knownPlace.length),
    totalDeliveries: deliveries.length,
    pncWithin7: ratio(pncWithin7.length, pncEligible.length),
    smsDelivery: ratio(deliveredSms.length, realSms.length),
    optOut: ratio(enrolled.filter((p) => p.status === "opted_out").length, enrolled.length),
  };
}

export interface CascadeRow {
  label: string;
  scheduled: number;
  attended: number;
  pending: number;
  missed: number;
  retentionPct: number;
}

/** Care-continuum cascade by WHO contact number (not by list position). */
export function computeCascade(participants: ReportParticipant[], now: Date = new Date()): CascadeRow[] {
  const rows: CascadeRow[] = [];
  const contacts = [
    ...ANC_CONTACT_WEEKS.map((w, i) => ({ kind: "anc", number: i + 1, label: `ANC ${i + 1} (${i === 0 ? "≤12" : w}w)` })),
    ...PNC_CONTACTS.map((c) => ({ kind: "pnc", number: c.number, label: `PNC ${c.number} (${c.label})` })),
  ];
  for (const c of contacts) {
    let scheduled = 0;
    let attended = 0;
    let pending = 0;
    let missed = 0;
    for (const p of participants) {
      const apt = p.appointments.find(
        (a) => a.kind === c.kind && a.contactNumber === c.number && a.status !== "rescheduled" && a.status !== "cancelled"
      );
      if (!apt) continue;
      scheduled++;
      if (apt.status === "attended") attended++;
      else if (apt.status === "missed" || (apt.status === "scheduled" && apt.scheduledFor.getTime() < now.getTime() - MISSED_GRACE_DAYS * DAY_MS)) missed++;
      else pending++;
    }
    rows.push({ label: c.label, scheduled, attended, pending, missed, retentionPct: ratio(attended, scheduled).ratePct });
  }
  return rows;
}
