import type { Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  allowedFrom,
  APPOINTMENT_TRANSITIONS,
  AppointmentStatus,
  DomainError,
  OUTBOX_TRANSITIONS,
  OutboxStatus,
  PARTICIPANT_TRANSITIONS,
  ParticipantStatus,
} from "./stateMachines";

/** A Prisma client or interactive-transaction client. */
export type Db = PrismaClient | Prisma.TransactionClient;

/**
 * Compare-and-set status transitions.
 *
 * Each helper performs ONE `UPDATE ... WHERE id = ? AND status IN (<allowed sources>)`
 * and reports whether it won. Because the check and the write are a single
 * statement, two concurrent writers can never both move a row out of the same
 * state, and a cancelled message can never be "resurrected" by a slow writer.
 */

export async function transitionOutbox(
  db: Db,
  id: number,
  to: OutboxStatus,
  data: Omit<Prisma.OutboxMessageUpdateManyMutationInput, "status"> = {},
  opts: { from?: readonly OutboxStatus[] } = {}
): Promise<boolean> {
  const from = opts.from ?? allowedFrom(OUTBOX_TRANSITIONS, to);
  const res = await db.outboxMessage.updateMany({
    where: { id, status: { in: [...from] } },
    data: { ...data, status: to },
  });
  return res.count === 1;
}

export async function transitionAppointment(
  db: Db,
  id: number,
  to: AppointmentStatus,
  data: Omit<Prisma.AppointmentUncheckedUpdateManyInput, "status"> = {}
): Promise<void> {
  const from = allowedFrom(APPOINTMENT_TRANSITIONS, to);
  const res = await db.appointment.updateMany({
    where: { id, status: { in: from } },
    data: { ...data, status: to },
  });
  if (res.count !== 1) {
    const current = await db.appointment.findUnique({ where: { id }, select: { status: true } });
    if (!current) throw new DomainError("Appointment not found.", 404);
    throw new DomainError(`Invalid appointment state transition: "${current.status}" -> "${to}".`, 409);
  }
}

export async function transitionParticipant(
  db: Db,
  id: number,
  to: ParticipantStatus,
  data: Omit<Prisma.ParticipantUncheckedUpdateManyInput, "status"> = {}
): Promise<void> {
  const from = allowedFrom(PARTICIPANT_TRANSITIONS, to);
  const res = await db.participant.updateMany({
    where: { id, status: { in: from } },
    data: { ...data, status: to },
  });
  if (res.count !== 1) {
    const current = await db.participant.findUnique({ where: { id }, select: { status: true } });
    if (!current) throw new DomainError("Participant not found.", 404);
    throw new DomainError(`Invalid participant state transition: "${current.status}" -> "${to}".`, 409);
  }
}

/** Bulk-cancel everything still open for a participant (used by every "halt" path). */
export async function closeOpenWork(db: Db, participantId: number, reason: string, opts: { appointmentKinds?: string[] } = {}) {
  await db.appointment.updateMany({
    where: {
      participantId,
      status: { in: allowedFrom(APPOINTMENT_TRANSITIONS, "cancelled") },
      ...(opts.appointmentKinds ? { kind: { in: opts.appointmentKinds } } : {}),
    },
    data: { status: "cancelled", notes: reason },
  });
  await db.outboxMessage.updateMany({
    where: { participantId, status: { in: allowedFrom(OUTBOX_TRANSITIONS, "cancelled") } },
    data: { status: "cancelled", failureReason: reason },
  });
}

export async function audit(
  db: Db,
  actor: string,
  action: string,
  entity: string,
  entityId: number | string,
  details?: Prisma.InputJsonValue
): Promise<void> {
  await db.auditEvent.create({
    data: { actor, action, entity, entityId: String(entityId), details },
  });
}

export { prisma };
