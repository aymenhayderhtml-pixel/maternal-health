import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { actorLabel, requirePermission } from "@/lib/auth/guard";
import { AppointmentPatchBody } from "@/lib/api/contracts";
import { effectiveAppointmentStatus, missedAppointmentWhere } from "@/lib/domain/appointments";
import { markAttended, rescheduleAppointment } from "@/lib/domain/clinicalActions";
import { handleRouteError, parseBody } from "@/lib/http";
import { addDays, endOfDayEAT, parseClinicalDate, startOfDayEAT } from "@/lib/time/eat";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    await requirePermission("clinical:read");
    const { searchParams } = new URL(request.url);
    const filter = searchParams.get("filter") || "all";

    const now = new Date();
    const startOfToday = startOfDayEAT(now);
    const endOfToday = endOfDayEAT(now);

    let where: Prisma.AppointmentWhereInput = {};
    if (filter === "today") {
      where = { scheduledFor: { gte: startOfToday, lte: endOfToday } };
    } else if (filter === "upcoming") {
      where = { scheduledFor: { gt: endOfToday, lte: addDays(endOfToday, 7) }, status: "scheduled" };
    } else if (filter === "missed") {
      where = missedAppointmentWhere(now);
    } else if (filter !== "all") {
      return NextResponse.json({ error: "Unknown filter." }, { status: 400 });
    }

    const appointments = await prisma.appointment.findMany({
      where,
      include: {
        participant: {
          include: { facility: true, phones: { where: { isPrimary: true } } },
        },
      },
      orderBy: { scheduledFor: "asc" },
      take: 500,
    });

    return NextResponse.json(
      appointments.map((apt) => ({
        id: String(apt.id),
        participantId: String(apt.participantId),
        visitType: apt.kind.toUpperCase(),
        contactNumber: apt.contactNumber,
        scheduledFor: apt.scheduledFor.toISOString(),
        status: effectiveAppointmentStatus(apt, now),
        attendedAt: apt.attendedAt?.toISOString() ?? null,
        rescheduledFromId: apt.rescheduledFromId,
        motherName: apt.participant.fullName,
        studyCode: apt.participant.publicCode,
        phone: apt.participant.phones[0]?.numberE164 || "N/A",
        facility: apt.participant.facility.name,
      }))
    );
  } catch (error) {
    return handleRouteError(error, "GET /api/appointments");
  }
}

export async function PATCH(request: Request) {
  try {
    const actor = await requirePermission("clinical:write");
    const body = await parseBody(request, AppointmentPatchBody);

    if (body.action === "attend") {
      const attendedAt = body.attendedAt ? parseClinicalDate(body.attendedAt) : new Date();
      if (!attendedAt) return NextResponse.json({ error: "Invalid attendedAt." }, { status: 400 });
      const appointment = await markAttended(body.id, actorLabel(actor), attendedAt);
      return NextResponse.json({ success: true, appointment });
    }

    const result = await rescheduleAppointment(body.id, body.newDate, actorLabel(actor));
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    return handleRouteError(error, "PATCH /api/appointments");
  }
}
