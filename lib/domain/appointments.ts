import type { Prisma } from "@prisma/client";
import { MISSED_GRACE_DAYS } from "@/lib/clinical/schedule";
import { addDays, startOfDayEAT } from "@/lib/time/eat";
import { ACTIVE_PARTICIPANT_STATUSES } from "./stateMachines";

/**
 * The ONE definition of a missed appointment, used by the scheduler (which
 * persists it), the API, and every page. Previously four screens used four
 * different cut-offs.
 *
 * A scheduled visit is missed once the whole EAT day after its date has passed
 * (MISSED_GRACE_DAYS) without attendance being recorded.
 */
export function missedCutoff(now: Date = new Date()): Date {
  return addDays(startOfDayEAT(now), -MISSED_GRACE_DAYS);
}

export function isEffectivelyMissed(apt: { status: string; scheduledFor: Date }, now: Date = new Date()): boolean {
  if (apt.status === "missed") return true;
  return apt.status === "scheduled" && apt.scheduledFor < missedCutoff(now);
}

export function effectiveAppointmentStatus(apt: { status: string; scheduledFor: Date }, now: Date = new Date()): string {
  return isEffectivelyMissed(apt, now) ? "missed" : apt.status;
}

/** Prisma filter matching isEffectivelyMissed for participants still in follow-up. */
export function missedAppointmentWhere(now: Date = new Date()): Prisma.AppointmentWhereInput {
  return {
    participant: { status: { in: [...ACTIVE_PARTICIPANT_STATUSES] } },
    OR: [{ status: "missed" }, { status: "scheduled", scheduledFor: { lt: missedCutoff(now) } }],
  };
}
