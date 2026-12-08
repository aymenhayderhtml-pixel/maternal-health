import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { actorLabel, requirePermission } from "@/lib/auth/guard";
import { audit } from "@/lib/domain/transitions";
import { handleRouteError } from "@/lib/http";
import { computeIndicators, Ratio } from "@/lib/reports/indicators";

export const dynamic = "force-dynamic";

/** RFC 4180 quoting + protection against spreadsheet formula injection. */
function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) || s !== String(value) ? `"${s.replace(/"/g, '""')}"` : s;
}

function csv(rows: unknown[][]): string {
  return rows.map((r) => r.map(csvCell).join(",")).join("\n");
}

/**
 * De-identified research export. Contains study codes and study arms, never
 * names, phone numbers, dates of birth or message content.
 */
export async function GET(req: NextRequest) {
  try {
    const actor = await requirePermission("reports:read");
    const format = req.nextUrl.searchParams.get("format") || "csv";
    if (!["csv", "json", "microdata_csv", "xlsx"].includes(format)) {
      return NextResponse.json({ error: "Unknown export format." }, { status: 400 });
    }
    const facilityParam = req.nextUrl.searchParams.get("facility_id");
    const facilityId = facilityParam ? Number(facilityParam) : null;

    const participants = await prisma.participant.findMany({
      where: facilityId && Number.isInteger(facilityId) ? { facilityId } : {},
      include: {
        facility: { select: { code: true } },
        pregnancies: { orderBy: { id: "desc" } },
        appointments: true,
        outboxMessages: { select: { status: true, gatewayMsgId: true } },
      },
      orderBy: { id: "asc" },
    });

    const ind = computeIndicators(participants);
    const row = (indicator: string, r: Ratio) => ({ indicator, numerator: r.numerator, denominator: r.denominator, rate_pct: r.ratePct });
    const indicators = [
      { indicator: "Active enrolled mothers", numerator: ind.activeWomen, denominator: null, rate_pct: null },
      row("ANC contacts attended on time (<=7d), among due", ind.ancOnTime),
      row(">=4 ANC contacts by delivery", ind.anc4),
      row(">=8 ANC contacts by delivery", ind.anc8),
      row("Missed visits followed up within 7 days", ind.missedFollowedUp),
      row("Facility births, among deliveries with known place", ind.facilityBirths),
      row("PNC contact within 7 days of birth", ind.pncWithin7),
      row("SMS confirmed delivered, among real gateway sends", ind.smsDelivery),
      row("Participant SMS opt-out rate", ind.optOut),
    ];

    const cohort = participants.map((p) => {
      const preg = p.pregnancies[0];
      return {
        study_code: p.publicCode,
        facility_code: p.facility.code,
        status: p.status,
        language: p.preferredLanguage,
        study_arm: p.studyArm,
        risk_status: preg?.riskStatus ?? null,
        pregnancy_outcome: preg?.outcome ?? null,
        anc_attended: p.appointments.filter((a) => a.kind === "anc" && a.status === "attended").length,
        pnc_attended: p.appointments.filter((a) => a.kind === "pnc" && a.status === "attended").length,
        delivered: Boolean(preg?.deliveredAt && preg.outcome === "live_birth"),
        withdrawn: p.status === "withdrawn",
      };
    });

    await audit(prisma, actorLabel(actor), "report.exported", "Report", format, { rows: cohort.length });

    if (format === "json") {
      return NextResponse.json(
        { generatedAt: new Date().toISOString(), deidentified: true, indicators, cohort },
        { headers: { "Content-Disposition": 'attachment; filename="mnh_research_dataset.json"', "Cache-Control": "no-store" } }
      );
    }

    if (format === "microdata_csv") {
      const keys = Object.keys(cohort[0] ?? { study_code: "" }) as (keyof (typeof cohort)[number])[];
      return new NextResponse(csv([keys, ...cohort.map((c) => keys.map((k) => c[k]))]), {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": 'attachment; filename="mnh_cohort_microdata.csv"',
          "Cache-Control": "no-store",
        },
      });
    }

    // "xlsx" is kept as an alias for old links; the file has always been CSV.
    return new NextResponse(
      csv([
        ["Indicator", "Numerator", "Denominator", "Rate (%)"],
        ...indicators.map((r) => [r.indicator, r.numerator, r.denominator, r.rate_pct]),
      ]),
      {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": 'attachment; filename="mnh_indicators_summary.csv"',
          "Cache-Control": "no-store",
        },
      }
    );
  } catch (error) {
    return handleRouteError(error, "GET /api/reports/export");
  }
}
