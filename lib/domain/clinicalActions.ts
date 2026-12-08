import crypto from "crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { calculateEddFromLmp, calculateGestationalAge } from "@/lib/clinical/gestational-age";
import {
  ancContactDate,
  ANC_CONTACT_WEEKS,
  inferAncContactNumber,
  parseContactType,
  PNC_CONTACTS,
} from "@/lib/clinical/schedule";
import { ethiopianToGregorian } from "@/lib/calendar/ethiopian";
import { addDays, parseClinicalDate, parseLocalEAT } from "@/lib/time/eat";
import { calculateSmsSegments } from "@/lib/sms/ucs2-segment-counter";
import { allocateArm } from "@/lib/study/randomization";
import { hashPhone, normalizeEthiopianPhone } from "./phone";
import {
  ACTIVE_PARTICIPANT_STATUSES,
  assertAppointmentTransition,
  assertPregnancyTransition,
  DomainError,
  HALTED_PARTICIPANT_STATUSES,
  LossOutcome,
} from "./stateMachines";
import { audit, closeOpenWork, transitionAppointment, transitionParticipant } from "./transitions";

// The scheduler imports this module too; import lazily to keep the cycle harmless.
async function planFor(participantId: number) {
  const { planSchedules } = await import("@/lib/scheduler/dispatcher");
  try {
    await planSchedules({ participantId });
  } catch (error) {
    console.warn(`Planning messages for participant ${participantId} failed:`, error);
  }
}

const DAY_MS = 24 * 3600 * 1000;

// ---------------------------------------------------------------------------
// Enrolment
// ---------------------------------------------------------------------------

export interface EnrollInput {
  fullName: string;
  phone: string;
  phoneOwner?: string;
  language?: string;
  kebele?: string;
  dateOfBirth?: string;
  calendarType: "gregorian" | "ethiopian";
  ethYear?: number;
  ethMonth?: number;
  ethDay?: number;
  lmpDate?: string;
  eddDate?: string;
  datingMethod?: string;
  riskStatus?: string;
  consentMethod: string;
  consentConfirmed: boolean;
  studyCode?: string;
  initialAncDate?: string;
  facilityId?: number;
}

const OWNER_TYPES: Record<string, string> = {
  self: "self",
  spouse: "spouse",
  husband: "spouse",
  relative: "relative",
  family: "relative",
  other: "other",
};
const RISK_LEVELS = ["low", "elevated", "high"];
const DATING_METHODS = ["lmp", "ultrasound", "edd", "fundal_height", "ethiopian_calendar"];

function resolveDating(input: EnrollInput, now: Date): { lmp: Date | null; edd: Date; datingMethod: string } {
  let lmp: Date | null = null;
  let datingMethod = input.datingMethod && DATING_METHODS.includes(input.datingMethod) ? input.datingMethod : "lmp";

  if (input.calendarType === "ethiopian") {
    const { ethYear, ethMonth, ethDay } = input;
    if (!ethYear || !ethMonth || !ethDay) {
      throw new DomainError("Ethiopian-calendar LMP (year, month and day) is required.", 400);
    }
    try {
      lmp = ethiopianToGregorian(ethYear, ethMonth, ethDay);
    } catch (error) {
      throw new DomainError((error as Error).message, 400);
    }
    datingMethod = datingMethod === "lmp" ? "ethiopian_calendar" : datingMethod;
  } else if (input.lmpDate) {
    lmp = parseClinicalDate(input.lmpDate);
    if (!lmp) throw new DomainError("LMP date is not a valid date.", 400);
  }

  let edd: Date | null = null;
  // An explicit EDD wins only when the dating method is not LMP-based.
  if (input.eddDate && (datingMethod === "ultrasound" || datingMethod === "edd" || datingMethod === "fundal_height" || !lmp)) {
    edd = parseClinicalDate(input.eddDate);
    if (!edd) throw new DomainError("EDD is not a valid date.", 400);
    if (!lmp && datingMethod === "lmp") datingMethod = "edd";
  } else if (lmp) {
    edd = calculateEddFromLmp(lmp);
  }
  if (!edd) throw new DomainError("Either the LMP or the EDD is required.", 400);

  if (lmp && lmp > now) throw new DomainError("LMP cannot be in the future.", 400);
  const ga = calculateGestationalAge(edd, now);
  const gaDays = ga.totalDays;
  if (edd.getTime() - now.getTime() > 280 * DAY_MS || gaDays < 28) {
    throw new DomainError("Gestational age at enrolment must be at least 4 weeks. Check the dates.", 400);
  }
  if (now.getTime() - edd.getTime() > 14 * DAY_MS) {
    throw new DomainError("EDD is more than 2 weeks in the past. Record the birth outcome instead of enrolling.", 400);
  }
  return { lmp, edd, datingMethod };
}

async function resolveFacilityId(input: EnrollInput, canChooseFacility: boolean): Promise<number> {
  if (canChooseFacility && input.facilityId) {
    const f = await prisma.facility.findUnique({ where: { id: input.facilityId } });
    if (!f) throw new DomainError("Facility not found.", 400);
    return f.id;
  }
  const code = process.env.DEFAULT_FACILITY_CODE || "WUSH-001";
  const facility = await prisma.facility.findUnique({ where: { code } });
  if (!facility) {
    throw new DomainError(`Facility ${code} is not registered. Run the seed script or set DEFAULT_FACILITY_CODE.`, 500);
  }
  return facility.id;
}

async function generatePublicCode(tx: Prisma.TransactionClient): Promise<string> {
  for (let i = 0; i < 5; i++) {
    const code = `MOM-${crypto.randomBytes(4).toString("hex").slice(0, 6).toUpperCase()}`;
    if (!(await tx.participant.findUnique({ where: { publicCode: code }, select: { id: true } }))) return code;
  }
  throw new Error("Could not generate a unique participant code.");
}

export async function enrollParticipant(input: EnrollInput, actor: { label: string; isAdmin: boolean }) {
  const now = new Date();
  const fullName = input.fullName?.trim();
  if (!fullName) throw new DomainError("Mother full name is required.", 400);
  if (!input.consentConfirmed) throw new DomainError("Participant consent must be confirmed before enrolment.", 400);
  if (!input.consentMethod?.trim()) throw new DomainError("Consent method is required.", 400);

  const numberE164 = normalizeEthiopianPhone(input.phone);
  const { lmp, edd, datingMethod } = resolveDating(input, now);
  const riskStatus = RISK_LEVELS.includes(input.riskStatus ?? "") ? input.riskStatus! : "low";
  const language = input.language === "en" ? "en" : "am";
  const ownerType = OWNER_TYPES[input.phoneOwner ?? "self"] ?? "other";
  const dateOfBirth = input.dateOfBirth ? parseClinicalDate(input.dateOfBirth) : null;
  if (input.dateOfBirth && (!dateOfBirth || dateOfBirth > now)) {
    throw new DomainError("Date of birth is not valid.", 400);
  }
  const facilityId = await resolveFacilityId(input, actor.isAdmin);

  let initialAnc: Date | null = null;
  if (input.initialAncDate) {
    initialAnc = parseClinicalDate(input.initialAncDate);
    if (!initialAnc || initialAnc < addDays(now, -1)) {
      throw new DomainError("The first ANC appointment must be today or later.", 400);
    }
  }

  const studyCode = input.studyCode?.trim().toUpperCase();
  if (studyCode && !/^[A-Z0-9-]{3,32}$/.test(studyCode)) {
    throw new DomainError("Study code may only contain letters, digits and dashes.", 400);
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      const participant = await tx.participant.create({
        data: {
          facilityId,
          publicCode: studyCode || (await generatePublicCode(tx)),
          fullName,
          dateOfBirth,
          kebele: input.kebele?.trim() || "",
          // Placeholder until allocateArm runs a few lines below in this transaction.
          studyArm: "control",
          preferredLanguage: language,
          status: "active_pregnant",
          consentRecordedBy: actor.label,
          consentMethod: input.consentMethod.trim(),
          consentedAt: now,
        },
      });

      const studyArm = await allocateArm(tx, {
        participantId: participant.id,
        facilityId,
        riskStatus,
        actor: actor.label,
      });
      await tx.participant.update({ where: { id: participant.id }, data: { studyArm } });

      await tx.participantPhone.create({
        data: {
          participantId: participant.id,
          numberE164,
          phoneHash: hashPhone(numberE164),
          ownerType,
          isPrimary: true,
        },
      });

      const pregnancy = await tx.pregnancy.create({
        data: {
          participantId: participant.id,
          lmpDate: lmp,
          eddDate: edd,
          datingMethod,
          riskStatus,
          outcome: "ongoing",
        },
      });

      // Remaining WHO ANC contacts. A contact whose date has already passed is not
      // created (that produced "you missed your visit" SMS for brand-new mothers).
      const contacts = ANC_CONTACT_WEEKS.map((_, i) => ({ number: i + 1, date: ancContactDate(edd, i + 1) }));
      const future = contacts.filter((c) => c.date >= now);
      if (initialAnc) {
        const firstNumber = future[0]?.number ?? ANC_CONTACT_WEEKS.length;
        await tx.appointment.create({
          data: {
            participantId: participant.id,
            pregnancyId: pregnancy.id,
            kind: "anc",
            contactNumber: firstNumber,
            scheduledFor: initialAnc,
            status: "scheduled",
            recordedBy: actor.label,
            notes: "Initial ANC appointment",
          },
        });
        future.splice(0, 1);
      }
      if (future.length > 0) {
        await tx.appointment.createMany({
          data: future.map((c) => ({
            participantId: participant.id,
            pregnancyId: pregnancy.id,
            kind: "anc",
            contactNumber: c.number,
            scheduledFor: c.date,
            status: "scheduled",
            recordedBy: "system:who-schedule",
            notes: `WHO ANC contact ${c.number} (${c.number === 1 ? "≤12" : ANC_CONTACT_WEEKS[c.number - 1]} weeks)`,
          })),
        });
      }

      await audit(tx, actor.label, "participant.enrolled", "Participant", participant.id, {
        studyArm,
        datingMethod,
        riskStatus,
      });
      return { participant, studyArm };
    });

    await planFor(result.participant.id);
    return { participantId: result.participant.id, publicCode: result.participant.publicCode };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new DomainError("A participant with this study code already exists.", 409);
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Visits
// ---------------------------------------------------------------------------

export async function recordVisit(params: {
  participantId: number;
  appointmentId?: number | null;
  contactType?: string;
  visitKind?: string;
  visitDate?: string;
  visitTime?: string;
  attendedDate?: string;
  attendedTime?: string;
  attendanceStatus?: string;
  notes?: string;
  actor: string;
}) {
  const now = new Date();
  const targetStatus =
    params.attendanceStatus === "scheduled" || params.attendanceStatus === "missed" ? params.attendanceStatus : "attended";
  const contact = parseContactType(params.contactType);

  const scheduledFor = parseLocalEAT(params.visitDate || "", params.visitTime || "09:00");
  if (params.visitDate && !scheduledFor) throw new DomainError("Invalid appointment date or time.", 400);

  let attendedAt: Date | null = null;
  if (targetStatus === "attended") {
    attendedAt = params.attendedDate
      ? parseLocalEAT(params.attendedDate, params.attendedTime || "09:00")
      : now;
    if (!attendedAt) throw new DomainError("Invalid attended date or time.", 400);
    if (attendedAt.getTime() > now.getTime() + 5 * 60 * 1000) {
      throw new DomainError("A visit cannot be recorded as attended in the future.", 400);
    }
  }

  return prisma.$transaction(async (tx) => {
    const participant = await tx.participant.findUnique({
      where: { id: params.participantId },
      include: { pregnancies: { orderBy: { id: "desc" }, take: 1 } },
    });
    if (!participant) throw new DomainError("Participant not found.", 404);
    if (!(ACTIVE_PARTICIPANT_STATUSES as readonly string[]).includes(participant.status)) {
      throw new DomainError(`Cannot record a clinical visit while participant status is "${participant.status}".`, 409);
    }
    const pregnancy = participant.pregnancies[0] ?? null;
    const expectedKind = participant.status === "postnatal" ? "pnc" : "anc";

    if (params.appointmentId) {
      const existing = await tx.appointment.findUnique({ where: { id: params.appointmentId } });
      if (!existing || existing.participantId !== params.participantId) {
        throw new DomainError("Appointment not found for this participant.", 404);
      }
      if (targetStatus === existing.status) {
        throw new DomainError(`Appointment is already "${existing.status}".`, 409);
      }
      if (targetStatus === "scheduled") {
        throw new DomainError("Use reschedule to move an appointment to a new date.", 409);
      }
      assertAppointmentTransition(existing.status, targetStatus);
      await transitionAppointment(tx, existing.id, targetStatus, {
        attendedAt,
        recordedBy: params.actor,
        notes: params.notes?.trim() || existing.notes,
        contactNumber: existing.contactNumber ?? contact?.number ?? null,
      });
      await audit(tx, params.actor, `appointment.${targetStatus}`, "Appointment", existing.id);
      return tx.appointment.findUniqueOrThrow({ where: { id: existing.id } });
    }

    const kind = contact?.kind ?? (params.visitKind === "pnc" ? "pnc" : "anc");
    if (kind !== expectedKind) {
      throw new DomainError(
        kind === "pnc"
          ? "PNC contacts can only be recorded after the delivery has been recorded."
          : "ANC contacts cannot be recorded after delivery.",
        409
      );
    }
    const when = targetStatus === "attended" ? scheduledFor ?? attendedAt! : scheduledFor;
    if (!when) throw new DomainError("Visit date is required.", 400);
    if (targetStatus === "scheduled" && when < addDays(now, -1)) {
      throw new DomainError("A newly scheduled visit must be today or later.", 400);
    }

    const created = await tx.appointment.create({
      data: {
        participantId: params.participantId,
        pregnancyId: pregnancy?.id ?? null,
        kind,
        contactNumber: contact?.number ?? (kind === "anc" ? inferAncContactNumber(when, pregnancy?.eddDate) : null),
        scheduledFor: when,
        status: targetStatus,
        attendedAt,
        recordedBy: params.actor,
        notes: params.notes?.trim() || (params.contactType ? `${params.contactType.toUpperCase()} recorded` : null),
      },
    });
    await audit(tx, params.actor, `appointment.created_${targetStatus}`, "Appointment", created.id);
    return created;
  });
}

export async function markAttended(appointmentId: number, actor: string, attendedAt: Date = new Date()) {
  return prisma.$transaction(async (tx) => {
    const apt = await tx.appointment.findUnique({ where: { id: appointmentId }, include: { participant: true } });
    if (!apt) throw new DomainError("Appointment not found.", 404);
    if (!(ACTIVE_PARTICIPANT_STATUSES as readonly string[]).includes(apt.participant.status)) {
      throw new DomainError(`Participant status is "${apt.participant.status}".`, 409);
    }
    await transitionAppointment(tx, appointmentId, "attended", { attendedAt, recordedBy: actor });
    await audit(tx, actor, "appointment.attended", "Appointment", appointmentId);
    return tx.appointment.findUniqueOrThrow({ where: { id: appointmentId } });
  });
}

export async function rescheduleAppointment(appointmentId: number, newDateRaw: unknown, actor: string) {
  const newDate = parseClinicalDate(newDateRaw);
  if (!newDate) throw new DomainError("A valid new date is required.", 400);
  if (newDate < addDays(new Date(), -1)) throw new DomainError("The new date must be today or later.", 400);

  return prisma.$transaction(async (tx) => {
    const original = await tx.appointment.findUnique({ where: { id: appointmentId }, include: { participant: true } });
    if (!original) throw new DomainError("Appointment not found.", 404);
    if (!(ACTIVE_PARTICIPANT_STATUSES as readonly string[]).includes(original.participant.status)) {
      throw new DomainError(`Participant status is "${original.participant.status}".`, 409);
    }
    await transitionAppointment(tx, appointmentId, "rescheduled", { recordedBy: actor });
    const successor = await tx.appointment.create({
      data: {
        participantId: original.participantId,
        pregnancyId: original.pregnancyId,
        kind: original.kind,
        contactNumber: original.contactNumber,
        scheduledFor: newDate,
        status: "scheduled",
        rescheduledFromId: original.id,
        recordedBy: actor,
      },
    });
    await audit(tx, actor, "appointment.rescheduled", "Appointment", original.id, { successorId: successor.id });
    return { original: await tx.appointment.findUniqueOrThrow({ where: { id: original.id } }), newAppointment: successor };
  });
}

// ---------------------------------------------------------------------------
// Delivery, loss, completion
// ---------------------------------------------------------------------------

export async function recordDelivery(params: {
  participantId: number;
  deliveryDate?: string;
  deliveryPlace?: string;
  babyName?: string;
  actor: string;
}) {
  const now = new Date();
  const deliveredAt = params.deliveryDate ? parseClinicalDate(params.deliveryDate) : now;
  if (!deliveredAt) throw new DomainError("Invalid delivery date.", 400);
  if (deliveredAt.getTime() > now.getTime() + 5 * 60 * 1000) {
    throw new DomainError("Delivery date cannot be in the future.", 400);
  }

  await prisma.$transaction(async (tx) => {
    const preg = await tx.pregnancy.findFirst({ where: { participantId: params.participantId, outcome: "ongoing" } });
    if (!preg) throw new DomainError("No ongoing pregnancy episode found to record delivery.", 409);
    if (preg.lmpDate && deliveredAt < preg.lmpDate) {
      throw new DomainError("Delivery date cannot be before the LMP.", 400);
    }
    assertPregnancyTransition(preg.outcome, "live_birth");

    await transitionParticipant(tx, params.participantId, "postnatal");
    await tx.pregnancy.update({
      where: { id: preg.id },
      data: {
        outcome: "live_birth",
        deliveredAt,
        // Unknown stays unknown: defaulting this made "facility births" always 100%.
        deliveryPlace: params.deliveryPlace?.trim() || null,
      },
    });
    await tx.baby.create({
      data: {
        pregnancyId: preg.id,
        name: params.babyName?.trim() || null,
        babyCode: `BABY-${crypto.randomBytes(4).toString("hex").toUpperCase()}`,
        dateOfBirth: deliveredAt,
        status: "alive",
      },
    });

    // Close antenatal work, then create the WHO postnatal contacts.
    await closeOpenWork(tx, params.participantId, "Closed upon delivery transition to postnatal care.", {
      appointmentKinds: ["anc"],
    });
    await tx.appointment.createMany({
      data: PNC_CONTACTS.filter((c) => addDays(deliveredAt, c.day) >= addDays(now, -1)).map((c) => ({
        participantId: params.participantId,
        pregnancyId: preg.id,
        kind: "pnc",
        contactNumber: c.number,
        scheduledFor: addDays(deliveredAt, c.day),
        status: "scheduled",
        recordedBy: "system:who-schedule",
        notes: `WHO PNC contact ${c.number} (${c.label})`,
      })),
    });
    await audit(tx, params.actor, "pregnancy.delivered", "Pregnancy", preg.id, { participantId: params.participantId });
  });

  await planFor(params.participantId);
}

const LOSS_OUTCOMES: readonly LossOutcome[] = ["stillbirth", "miscarriage", "other_loss"];

/**
 * Pregnancy loss (from active_pregnant) or neonatal death (from postnatal).
 * The participant moves to "loss" (halting all communication atomically) unless a
 * neonatal death leaves another live baby from the same birth, in which case only
 * that baby is marked deceased and postnatal follow-up continues.
 */
export async function recordLoss(params: {
  participantId: number;
  outcome?: string;
  note?: string;
  babyId?: number;
  actor: string;
}) {
  const reason = "Emergency halt due to pregnancy loss / neonatal death.";
  await prisma.$transaction(async (tx) => {
    const participant = await tx.participant.findUnique({ where: { id: params.participantId } });
    if (!participant) throw new DomainError("Participant not found.", 404);
    if (participant.status === "loss") return;

    let survivingBabies = 0;
    if (participant.status === "postnatal") {
      // Neonatal death: the pregnancy outcome (live birth) stays true; the baby changes.
      const preg = await tx.pregnancy.findFirst({
        where: { participantId: params.participantId, outcome: "live_birth" },
        orderBy: { id: "desc" },
        include: { babies: { where: { status: "alive" }, select: { id: true } } },
      });
      const alive = preg?.babies ?? [];
      let babyId = params.babyId;
      if (babyId === undefined) {
        if (alive.length > 1) {
          throw new DomainError("More than one live baby is recorded. Specify which baby died.", 409);
        }
        babyId = alive[0]?.id;
      } else if (!alive.some((b) => b.id === babyId)) {
        throw new DomainError("That baby is not recorded as alive for this participant.", 409);
      }
      if (babyId !== undefined) {
        await tx.baby.updateMany({
          where: { id: babyId, status: "alive" },
          data: { status: "deceased", diedAt: new Date() },
        });
      }
      survivingBabies = alive.filter((b) => b.id !== babyId).length;
      if (preg && params.note) await tx.pregnancy.update({ where: { id: preg.id }, data: { outcomeNote: params.note } });
    } else {
      const outcome = (LOSS_OUTCOMES as readonly string[]).includes(params.outcome ?? "")
        ? (params.outcome as LossOutcome)
        : "other_loss";
      const preg = await tx.pregnancy.findFirst({ where: { participantId: params.participantId, outcome: "ongoing" } });
      if (preg) {
        assertPregnancyTransition(preg.outcome, outcome);
        await tx.pregnancy.update({
          where: { id: preg.id },
          data: { outcome, outcomeNote: params.note?.trim() || null, deliveredAt: outcome === "stillbirth" ? new Date() : null },
        });
      }
    }

    if (survivingBabies > 0) {
      await audit(tx, params.actor, "baby.neonatal_death", "Participant", params.participantId, {
        babyId: params.babyId ?? null,
        survivingBabies,
      });
      return;
    }

    await transitionParticipant(tx, params.participantId, "loss");
    await closeOpenWork(tx, params.participantId, reason);
    await audit(tx, params.actor, "participant.loss", "Participant", params.participantId, {
      outcome: params.outcome ?? null,
    });
  });
}

/** Ends postnatal follow-up after the 6-week window. Called by the scheduler. */
export async function completeFollowUp(participantId: number, actor: string) {
  await prisma.$transaction(async (tx) => {
    const p = await tx.participant.findUnique({ where: { id: participantId }, select: { status: true } });
    if (!p || p.status !== "postnatal") return;
    await transitionParticipant(tx, participantId, "completed");
    await closeOpenWork(tx, participantId, "Postnatal follow-up completed.");
    await audit(tx, actor, "participant.completed", "Participant", participantId);
  });
}

// ---------------------------------------------------------------------------
// Opt-out and withdrawal
// ---------------------------------------------------------------------------

export async function processOptOut(participantId: number, source: string, actor: string, reason?: string) {
  await prisma.$transaction(async (tx) => {
    const p = await tx.participant.findUnique({ where: { id: participantId }, select: { status: true } });
    if (!p) throw new DomainError("Participant not found.", 404);
    if ((HALTED_PARTICIPANT_STATUSES as readonly string[]).includes(p.status)) {
      // Already not messaging. Still log a repeated STOP for the audit trail.
      if (p.status === "opted_out") await tx.optOut.create({ data: { participantId, source, reason } });
      return;
    }
    await transitionParticipant(tx, participantId, "opted_out");
    await tx.optOut.create({ data: { participantId, source, reason } });
    await closeOpenWork(tx, participantId, "Cancelled due to participant opt-out.");
    await audit(tx, actor, "participant.opted_out", "Participant", participantId, { source });
  });
}

/** Soft delete: replaces the old hard DELETE, which destroyed the study audit trail. */
export async function withdrawParticipant(participantId: number, actor: string, reason?: string) {
  await prisma.$transaction(async (tx) => {
    const now = new Date();
    await transitionParticipant(tx, participantId, "withdrawn", {
      withdrawnAt: now,
      withdrawnBy: actor,
      withdrawalReason: reason?.trim() || null,
    });
    await closeOpenWork(tx, participantId, "Participant withdrawn from the study.");
    await audit(tx, actor, "participant.withdrawn", "Participant", participantId, { reason: reason ?? null });
  });
}

// ---------------------------------------------------------------------------
// Phone & manual SMS
// ---------------------------------------------------------------------------

export async function updatePrimaryPhone(params: {
  participantId: number;
  phoneNumber: string;
  ownerType?: string;
  actor: string;
}) {
  const normalized = normalizeEthiopianPhone(params.phoneNumber);
  const ownerType = params.ownerType ? OWNER_TYPES[params.ownerType] ?? "other" : undefined;

  await prisma.$transaction(async (tx) => {
    const participant = await tx.participant.findUnique({ where: { id: params.participantId }, select: { id: true } });
    if (!participant) throw new DomainError("Participant not found.", 404);
    const existing = await tx.participantPhone.findFirst({
      where: { participantId: params.participantId, isPrimary: true },
    });
    if (existing && existing.numberE164 === normalized) {
      if (ownerType) await tx.participantPhone.update({ where: { id: existing.id }, data: { ownerType } });
      return;
    }
    // Keep the old number as history (outbox rows reference it) and add a new primary.
    if (existing) await tx.participantPhone.update({ where: { id: existing.id }, data: { isPrimary: false } });
    await tx.participantPhone.create({
      data: {
        participantId: params.participantId,
        numberE164: normalized,
        phoneHash: hashPhone(normalized),
        ownerType: ownerType ?? existing?.ownerType ?? "self",
        isPrimary: true,
      },
    });
    // Messages queued for the old number move to the new one.
    const newPhone = await tx.participantPhone.findFirstOrThrow({
      where: { participantId: params.participantId, isPrimary: true },
    });
    await tx.outboxMessage.updateMany({
      where: { participantId: params.participantId, status: { in: ["pending", "queued"] } },
      data: { phoneId: newPhone.id },
    });
    await audit(tx, params.actor, "participant.phone_changed", "Participant", params.participantId);
  });
}

export async function queueManualSms(participantId: number, text: string, actor: string): Promise<number> {
  const body = text.trim();
  if (!body) throw new DomainError("Message text cannot be empty.", 400);
  if (body.length > 1000) throw new DomainError("Message is too long.", 400);

  const participant = await prisma.participant.findUnique({
    where: { id: participantId },
    include: { phones: { where: { isPrimary: true } } },
  });
  if (!participant) throw new DomainError("Participant not found.", 404);
  if ((HALTED_PARTICIPANT_STATUSES as readonly string[]).includes(participant.status)) {
    throw new DomainError(`Cannot send SMS while participant status is "${participant.status}".`, 409);
  }
  const phone = participant.phones[0];
  if (!phone) throw new DomainError("No primary phone registered for this mother.", 400);

  const outbox = await prisma.outboxMessage.create({
    data: {
      participantId,
      phoneId: phone.id,
      messageContent: body,
      segments: calculateSmsSegments(body).segmentCount,
      status: "pending",
      scheduledAt: new Date(),
      idempotencyKey: `MANUAL_${crypto.randomUUID()}`,
      callbackToken: crypto.randomBytes(24).toString("base64url"),
    },
  });
  await audit(prisma, actor, "sms.manual_queued", "OutboxMessage", outbox.id, { participantId });
  return outbox.id;
}
