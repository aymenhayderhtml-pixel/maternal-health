import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  processOptOut,
  queueManualSms,
  recordDelivery,
  recordLoss,
  recordVisit,
  updatePrimaryPhone,
  withdrawParticipant,
} from "@/lib/domain/clinicalActions";
import { calculateGestationalAge, calculatePostnatalAge } from "@/lib/clinical/gestational-age";
import { gregorianToEthiopian, formatEthiopianDate } from "@/lib/calendar/ethiopian";
import { sendOutboxNow } from "@/lib/scheduler/dispatcher";
import { actorLabel, requirePermission } from "@/lib/auth/guard";
import { ParticipantActionBody, WithdrawBody } from "@/lib/api/contracts";
import { handleRouteError, parseBody } from "@/lib/http";
import { framingFor } from "@/lib/study/arms";

export const dynamic = "force-dynamic";

function parseId(raw: string): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export async function GET(
  request: Request,
  props: { params: Promise<{ id: string }> }
) {
  try {
    await requirePermission("clinical:read");
    const params = await props.params;
    const participantId = parseInt(params.id, 10);
    if (isNaN(participantId)) {
      return NextResponse.json({ error: "Invalid participant ID" }, { status: 400 });
    }

    const participant = await prisma.participant.findUnique({
      where: { id: participantId },
      include: {
        facility: true,
        phones: true,
        optOuts: true,
        appointments: {
          orderBy: { scheduledFor: "asc" },
        },
        pregnancies: {
          orderBy: { id: "desc" },
          take: 1,
          include: {
            babies: true,
          },
        },
        outboxMessages: {
          orderBy: { scheduledAt: "desc" },
          take: 50,
          include: {
            phone: true,
            variant: {
              include: { template: true },
            },
            deliveryEvents: {
              orderBy: { id: "desc" },
              take: 1,
            },
          },
        },
      },
    });

    if (!participant) {
      return NextResponse.json({ error: "Participant not found" }, { status: 404 });
    }

    const activePregnancy = participant.pregnancies[0] || null;
    let clinicalMetrics: any = null;

    if (activePregnancy) {
      const edd = activePregnancy.eddDate;
      const lmp = activePregnancy.lmpDate;
      const lmpEth = lmp ? gregorianToEthiopian(lmp) : null;
      const eddEth = edd ? gregorianToEthiopian(edd) : null;

      if (participant.status === "active_pregnant" && edd) {
        const ga = calculateGestationalAge(edd);
        clinicalMetrics = {
          protocol: "antenatal",
          ga,
          eddGregorian: edd.toISOString().split("T")[0],
          eddEthiopian: eddEth ? formatEthiopianDate(eddEth.year, eddEth.month, eddEth.day) : "N/A",
          eddEthObj: eddEth,
          lmpEthiopian: lmpEth ? formatEthiopianDate(lmpEth.year, lmpEth.month, lmpEth.day) : "N/A",
          riskStatus: activePregnancy.riskStatus,
          datingMethod: activePregnancy.datingMethod,
        };
      } else if (participant.status === "postnatal") {
        const baby = activePregnancy.babies[0];
        const dob = baby?.dateOfBirth || activePregnancy.deliveredAt || new Date();
        const pna = calculatePostnatalAge(dob);
        clinicalMetrics = {
          protocol: "postnatal",
          postnatalAge: pna,
          birthDate: dob.toISOString().split("T")[0],
          outcome: activePregnancy.outcome,
          deliveryPlace: activePregnancy.deliveryPlace,
          babies: activePregnancy.babies,
          eddGregorian: edd ? edd.toISOString().split("T")[0] : null,
          eddEthiopian: eddEth ? formatEthiopianDate(eddEth.year, eddEth.month, eddEth.day) : "N/A",
        };
      } else if (participant.status === "loss") {
        clinicalMetrics = {
          protocol: "loss",
          outcome: activePregnancy.outcome,
          eddGregorian: edd ? edd.toISOString().split("T")[0] : null,
          eddEthiopian: eddEth ? formatEthiopianDate(eddEth.year, eddEth.month, eddEth.day) : "N/A",
        };
      }
    }

    const primaryPhone = participant.phones.find((p) => p.isPrimary) || participant.phones[0] || null;

    return NextResponse.json({
      participant: {
        id: participant.id,
        studyCode: participant.publicCode,
        fullName: participant.fullName,
        kebele: participant.kebele,
        preferredLanguage: participant.preferredLanguage,
        studyArm: participant.studyArm,
        status: participant.status,
        createdAt: participant.enrolledAt,
        facility: participant.facility,
        primaryPhone: primaryPhone
          ? {
              id: primaryPhone.id,
              phoneNumber: primaryPhone.numberE164,
              ownerType: primaryPhone.ownerType,
            }
          : null,
        phones: participant.phones.map((p) => ({
          id: p.id,
          phoneNumber: p.numberE164,
          ownerType: p.ownerType,
          isPrimary: p.isPrimary,
        })),
        appointments: participant.appointments.map((a) => ({
          id: a.id,
          kind: a.kind,
          visitType: a.kind === "anc" ? "Antenatal Checkup" : "Postnatal Checkup",
          scheduledFor: a.scheduledFor,
          status: a.status,
          recordedBy: a.recordedBy || "Clinic Staff",
          notes: a.notes || "Routine Visit",
        })),
        outboxMessages: participant.outboxMessages.map((m) => ({
          id: m.id,
          messageBody: m.messageContent,
          segments: m.segments,
          scheduledFor: m.scheduledAt,
          sentAt: m.sentAt,
          status: m.status,
          // The message row is the source of truth; out-of-order events are logged but not applied.
          deliveryStatus: m.status,
          templateCode: m.variant?.template.code || "CUSTOM",
          clinicalStage: m.variant?.template.stream || "antenatal",
          gatewayMessageId: m.gatewayMsgId,
        })),
      },
      activePregnancy: activePregnancy
        ? {
            id: activePregnancy.id,
            status: participant.status,
            framingVariant: framingFor(participant.studyArm, "educational"),
            estimatedDeliveryDate: activePregnancy.eddDate,
            deliveredAt: activePregnancy.deliveredAt,
            deliveryPlace: activePregnancy.deliveryPlace,
            riskStatus: activePregnancy.riskStatus,
            babies: activePregnancy.babies,
          }
        : null,
      clinicalMetrics,
    });
  } catch (error: any) {
    return handleRouteError(error, "GET /api/mothers/[id]");
  }
}

export async function POST(
  request: Request,
  props: { params: Promise<{ id: string }> }
) {
  try {
    const actor = await requirePermission("clinical:write");
    const participantId = parseId((await props.params).id);
    if (!participantId) {
      return NextResponse.json({ error: "Invalid participant ID" }, { status: 400 });
    }
    const label = actorLabel(actor);
    const body = await parseBody(request, ParticipantActionBody);

    switch (body.action) {
      case "record_delivery":
        await recordDelivery({ participantId, ...body, actor: label });
        return NextResponse.json({ success: true, message: "Delivery recorded successfully" });

      case "record_loss":
        await recordLoss({
          participantId,
          outcome: body.outcome === "neonatal_death" ? undefined : body.outcome,
          note: body.note,
          babyId: body.babyId,
          actor: label,
        });
        return NextResponse.json({
          success: true,
          message: "Sensitive loss protocol activated. All scheduled messages cancelled immediately.",
        });

      case "opt_out":
        await processOptOut(participantId, "web_ui", label, body.reason || "Staff recorded participant opt-out request");
        return NextResponse.json({ success: true, message: "Participant successfully opted out" });

      case "send_sms": {
        const outboxId = await queueManualSms(participantId, body.customMessage, label);
        const outcome = await sendOutboxNow(outboxId);
        const msg = await prisma.outboxMessage.findUnique({
          where: { id: outboxId },
          select: { status: true, gatewayMsgId: true, failureReason: true },
        });
        return NextResponse.json({
          success: outcome === "submitted",
          outboxId,
          status: msg?.status,
          messageId: msg?.gatewayMsgId,
          error: outcome === "submitted" ? undefined : msg?.failureReason || "Message was not sent.",
        });
      }

      case "record_visit": {
        const apt = await recordVisit({ participantId, ...body, actor: label });
        return NextResponse.json({ success: true, appointment: apt });
      }

      case "update_phone":
        await updatePrimaryPhone({ participantId, phoneNumber: body.phoneNumber, ownerType: body.ownerType, actor: label });
        return NextResponse.json({ success: true });
    }
  } catch (error) {
    return handleRouteError(error, "POST /api/mothers/[id]");
  }
}

export async function PATCH(
  request: Request,
  props: { params: Promise<{ id: string }> }
) {
  return POST(request, props);
}

/**
 * Withdraws the participant (soft delete). Study records are never destroyed;
 * the old hard delete cascaded away appointments, SMS logs and opt-out records.
 */
export async function DELETE(
  request: Request,
  props: { params: Promise<{ id: string }> }
) {
  try {
    const actor = await requirePermission("participant:withdraw");
    const participantId = parseId((await props.params).id);
    if (!participantId) {
      return NextResponse.json({ error: "Invalid participant ID" }, { status: 400 });
    }
    const text = await request.text();
    const body = WithdrawBody.parse(text ? JSON.parse(text) : undefined);
    await withdrawParticipant(participantId, actorLabel(actor), body?.reason);
    return NextResponse.json({ success: true, status: "withdrawn" });
  } catch (error) {
    return handleRouteError(error, "DELETE /api/mothers/[id]");
  }
}
