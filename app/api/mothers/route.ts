import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { calculateGestationalAge, calculatePostnatalAge } from "@/lib/clinical/gestational-age";
import { requirePermission, actorLabel } from "@/lib/auth/guard";
import { EnrollBody } from "@/lib/api/contracts";
import { enrollParticipant } from "@/lib/domain/clinicalActions";
import { handleRouteError, parseBody } from "@/lib/http";
import { PARTICIPANT_STATUSES, isOneOf } from "@/lib/domain/stateMachines";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    await requirePermission("clinical:read");
    const { searchParams } = new URL(request.url);
    const search = searchParams.get("search") || searchParams.get("q") || "";
    const status = searchParams.get("status") || "all";

    const whereClause: any = {};
    if (search) {
      whereClause.OR = [
        { fullName: { contains: search, mode: "insensitive" } },
        { publicCode: { contains: search, mode: "insensitive" } },
        { phones: { some: { numberE164: { contains: search } } } },
      ];
    }

    if (status !== "all" && status !== "") {
      if (status === "pregnant" || status === "active_pregnant") {
        whereClause.status = "active_pregnant";
      } else if (status === "postnatal") {
        whereClause.status = "postnatal";
      } else if (status === "completed") {
        whereClause.status = "completed";
      } else if (status === "opted_out") {
        whereClause.status = "opted_out";
      } else if (status === "loss") {
        whereClause.status = "loss";
      } else if (isOneOf(PARTICIPANT_STATUSES, status)) {
        whereClause.status = status;
      } else {
        return NextResponse.json({ error: "Unknown status filter." }, { status: 400 });
      }
    }

    const participants = await prisma.participant.findMany({
      where: whereClause,
      include: {
        facility: true,
        phones: { where: { isPrimary: true } },
        pregnancies: {
          orderBy: { id: "desc" },
          take: 1,
          include: {
            babies: true,
          },
        },
        appointments: {
          where: { status: "scheduled" },
          orderBy: { scheduledFor: "asc" },
          take: 1,
        },
      },
      orderBy: { enrolledAt: "desc" },
    });

    const enriched = participants.map((p) => {
      const activePregnancy = p.pregnancies[0] || null;
      const primaryPhone = p.phones[0] || null;
      let ga = null;
      let stage = "Unknown";
      let pncFormatted = null;

      if (p.status === "postnatal") {
        const baby = activePregnancy?.babies[0];
        const dob = baby?.dateOfBirth || activePregnancy?.deliveredAt || new Date();
        const pnc = calculatePostnatalAge(dob);
        stage = pnc.formatted;
        pncFormatted = pnc.formatted;
      } else if (p.status === "loss") {
        stage = "Sensitive Loss";
      } else if (p.status === "opted_out") {
        stage = "Opted Out";
      } else if (p.status === "completed") {
        stage = "Graduated";
      } else if (activePregnancy?.eddDate) {
        ga = calculateGestationalAge(activePregnancy.eddDate);
        stage = `${ga.formatted} (T${ga.trimester})`;
      }

      return {
        id: String(p.id),
        studyCode: p.publicCode,
        fullName: p.fullName,
        kebele: p.kebele,
        phone: primaryPhone?.numberE164 || "N/A",
        phoneOwner: primaryPhone?.ownerType || "self",
        preferredLanguage: p.preferredLanguage,
        facilityName: p.facility.name,
        stage,
        ga,
        pncFormatted,
        status: p.status,
        studyArm: p.studyArm,
        activePregnancyId: activePregnancy?.id || null,
        nextAppointment: p.appointments[0]
          ? {
              id: String(p.appointments[0].id),
              visitType: p.appointments[0].kind.toUpperCase(),
              scheduledFor: p.appointments[0].scheduledFor.toISOString(),
            }
          : null,
        edd: activePregnancy?.eddDate ? activePregnancy.eddDate.toISOString() : null,
      };
    });

    return NextResponse.json(enriched);
  } catch (error: any) {
    return handleRouteError(error, "GET /api/mothers");
  }
}

export async function POST(request: Request) {
  try {
    const actor = await requirePermission("clinical:write");
    const body = await parseBody(request, EnrollBody);
    const phone = body.phone || body.phoneNumber;
    if (!phone) {
      return NextResponse.json({ error: "Mother phone number is required." }, { status: 400 });
    }
    // studyArm / framingVariant are intentionally NOT read from the request:
    // allocation happens server-side in lib/study/randomization.ts.
    const result = await enrollParticipant(
      {
        fullName: body.fullName,
        phone,
        phoneOwner: body.phoneOwner,
        language: body.language,
        kebele: body.kebele,
        dateOfBirth: body.dateOfBirth,
        calendarType: body.calendarType,
        ethYear: body.ethYear,
        ethMonth: body.ethMonth,
        ethDay: body.ethDay,
        lmpDate: body.lmpDate || body.gregDate,
        eddDate: body.eddDate,
        datingMethod: body.datingMethod,
        riskStatus: body.riskStatus,
        consentMethod: body.consentMethod,
        consentConfirmed: body.consentConfirmed,
        studyCode: body.studyCode,
        initialAncDate: body.nextAncDate || body.initialAncDate,
        facilityId: body.facilityId,
      },
      { label: actorLabel(actor), isAdmin: actor.role === "ADMIN" }
    );
    return NextResponse.json({ success: true, ...result }, { status: 201 });
  } catch (error) {
    return handleRouteError(error, "POST /api/mothers");
  }
}
