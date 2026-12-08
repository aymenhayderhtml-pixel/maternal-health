/**
 * Every lifecycle in the app, as explicit transition tables.
 *
 * Rule: no code outside lib/domain writes a status column directly. Writes go
 * through lib/domain/transitions.ts, which applies these tables atomically
 * (compare-and-set on the current status).
 */

export class DomainError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = "DomainError";
    this.statusCode = statusCode;
  }
}

export const PARTICIPANT_STATUSES = [
  "active_pregnant",
  "postnatal",
  "completed",
  "opted_out",
  "loss",
  "withdrawn",
] as const;
export const APPOINTMENT_STATUSES = ["scheduled", "missed", "attended", "rescheduled", "cancelled"] as const;
export const OUTBOX_STATUSES = [
  "pending",
  "queued",
  "sending",
  "submitted",
  "sent",
  "delivered",
  "failed",
  "cancelled",
] as const;
export const TEMPLATE_STATUSES = ["draft", "in_review", "approved", "retired"] as const;
export const PREGNANCY_OUTCOMES = ["ongoing", "live_birth", "stillbirth", "miscarriage", "other_loss"] as const;
export const BABY_STATUSES = ["alive", "deceased"] as const;

export type ParticipantStatus = (typeof PARTICIPANT_STATUSES)[number];
export type AppointmentStatus = (typeof APPOINTMENT_STATUSES)[number];
export type OutboxStatus = (typeof OUTBOX_STATUSES)[number];
export type TemplateApprovalStatus = (typeof TEMPLATE_STATUSES)[number];
export type PregnancyOutcome = (typeof PREGNANCY_OUTCOMES)[number];
export type BabyStatus = (typeof BABY_STATUSES)[number];
export type LossOutcome = Exclude<PregnancyOutcome, "ongoing" | "live_birth">;

/** Participant statuses in which automated and manual messaging must stop. */
export const HALTED_PARTICIPANT_STATUSES: readonly ParticipantStatus[] = ["opted_out", "loss", "withdrawn", "completed"];
/** Participant statuses in which clinical encounters may be recorded. */
export const ACTIVE_PARTICIPANT_STATUSES: readonly ParticipantStatus[] = ["active_pregnant", "postnatal"];

export const PARTICIPANT_TRANSITIONS: Record<ParticipantStatus, readonly ParticipantStatus[]> = {
  // active_pregnant -> completed is not allowed: a pregnancy ends through delivery or loss.
  active_pregnant: ["postnatal", "opted_out", "loss", "withdrawn"],
  // postnatal -> loss covers neonatal death.
  postnatal: ["completed", "opted_out", "loss", "withdrawn"],
  completed: ["withdrawn"],
  opted_out: ["withdrawn"],
  loss: ["withdrawn"],
  withdrawn: [],
};

export const APPOINTMENT_TRANSITIONS: Record<AppointmentStatus, readonly AppointmentStatus[]> = {
  scheduled: ["attended", "missed", "rescheduled", "cancelled"],
  // A late attendance can still be recorded after the visit was flagged missed.
  missed: ["attended", "rescheduled", "cancelled"],
  attended: [],
  rescheduled: [],
  cancelled: [],
};

export const OUTBOX_TRANSITIONS: Record<OutboxStatus, readonly OutboxStatus[]> = {
  pending: ["sending", "cancelled", "failed"],
  // queued = waiting for a retry after a gateway failure.
  queued: ["sending", "cancelled", "failed"],
  // sending = claimed by exactly one dispatcher run; the HTTP call is in flight.
  // -> cancelled when the participant was halted between claim and send.
  sending: ["submitted", "queued", "failed", "cancelled"],
  submitted: ["sent", "delivered", "failed"],
  sent: ["delivered", "failed"],
  delivered: [],
  failed: [],
  cancelled: [],
};

export const TEMPLATE_TRANSITIONS: Record<TemplateApprovalStatus, readonly TemplateApprovalStatus[]> = {
  draft: ["in_review", "retired"],
  in_review: ["approved", "draft", "retired"],
  approved: ["retired"],
  retired: [],
};

export const PREGNANCY_TRANSITIONS: Record<PregnancyOutcome, readonly PregnancyOutcome[]> = {
  ongoing: ["live_birth", "stillbirth", "miscarriage", "other_loss"],
  live_birth: [],
  stillbirth: [],
  miscarriage: [],
  other_loss: [],
};

export const BABY_TRANSITIONS: Record<BabyStatus, readonly BabyStatus[]> = {
  alive: ["deceased"],
  deceased: [],
};

export function allowedFrom<T extends string>(table: Record<T, readonly T[]>, to: T): T[] {
  return (Object.keys(table) as T[]).filter((from) => table[from].includes(to));
}

export function canTransition<T extends string>(table: Record<T, readonly T[]>, from: string, to: T): boolean {
  const allowed = table[from as T];
  return Boolean(allowed && allowed.includes(to));
}

function assertTransition<T extends string>(
  entity: string,
  from: string,
  to: T,
  table: Record<T, readonly T[]>
): void {
  if (!canTransition(table, from, to)) {
    throw new DomainError(`Invalid ${entity} state transition: "${from}" -> "${to}".`, 409);
  }
}

export function assertParticipantTransition(from: string, to: ParticipantStatus): void {
  assertTransition("participant", from, to, PARTICIPANT_TRANSITIONS);
}

export function assertAppointmentTransition(from: string, to: AppointmentStatus): void {
  assertTransition("appointment", from, to, APPOINTMENT_TRANSITIONS);
}

/** Non-throwing: webhooks use it to ignore out-of-order delivery reports. */
export function assertOutboxTransition(from: string, to: OutboxStatus): boolean {
  return canTransition(OUTBOX_TRANSITIONS, from, to);
}

export function assertTemplateTransition(from: string, to: TemplateApprovalStatus): void {
  assertTransition("template", from, to, TEMPLATE_TRANSITIONS);
}

export function assertPregnancyTransition(from: string, to: PregnancyOutcome): void {
  assertTransition("pregnancy", from, to, PREGNANCY_TRANSITIONS);
}

export function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}
