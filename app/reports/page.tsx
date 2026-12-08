import prisma from "@/lib/prisma";
import { calculateGestationalAge } from "@/lib/ethiopianCalendar";
import { computeCascade, computeIndicators } from "@/lib/reports/indicators";
import {
  ReportsClient,
  BenchmarkRow,
  CascadeMilestone,
  RiskStageRow,
} from "./ReportsClient";

export const dynamic = "force-dynamic";

// NOTE: whoTarget / edhsBaseline values below are display targets carried over
// from the original design. Cite their source (WHO 2016 ANC guideline, EDHS 2016 /
// EMDHS 2019) or remove them before publishing reports.

export default async function ReportsPage() {
  const now = new Date();
  const participants = await prisma.participant.findMany({
    include: {
      pregnancies: { orderBy: { id: "desc" } },
      appointments: { orderBy: { scheduledFor: "asc" } },
      outboxMessages: { select: { status: true, gatewayMsgId: true } },
    },
  });
  const ind = computeIndicators(participants, now);

  const benchmarks: BenchmarkRow[] = [
    {
      label: `ANC contacts attended on time (≤ 7 days of scheduled date), among contacts due`,
      shortLabel: "ANC On-Time (≤ 7d)",
      numerator: ind.ancOnTime.numerator,
      denominator: ind.ancOnTime.denominator,
      ratePct: ind.ancOnTime.ratePct,
      whoTarget: 80,
      whoTargetDisplay: "80%",
      edhsBaseline: 34,
      edhsDisplay: "34%",
    },
    {
      label: "Women with ≥ 4 ANC contacts by delivery",
      shortLabel: "≥ 4 ANC Contacts",
      numerator: ind.anc4.numerator,
      denominator: ind.anc4.denominator,
      ratePct: ind.anc4.ratePct,
      whoTarget: 85,
      whoTargetDisplay: "85%",
      edhsBaseline: 43,
      edhsDisplay: "43%",
    },
    {
      label: "Women with ≥ 8 ANC contacts (WHO 2016 guideline)",
      shortLabel: "≥ 8 ANC Contacts",
      numerator: ind.anc8.numerator,
      denominator: ind.anc8.denominator,
      ratePct: ind.anc8.ratePct,
      whoTarget: 60,
      whoTargetDisplay: "60%",
      edhsBaseline: 18,
      edhsDisplay: "18%",
    },
    {
      label: "Missed visits followed up (rescheduled or attended within 7 days)",
      shortLabel: "Missed Visits Followed Up",
      numerator: ind.missedFollowedUp.numerator,
      denominator: ind.missedFollowedUp.denominator,
      ratePct: ind.missedFollowedUp.ratePct,
      whoTarget: 75,
      whoTargetDisplay: "75%",
      edhsBaseline: 25,
      edhsDisplay: "25%",
    },
    {
      label: "Facility births, among deliveries with a recorded place",
      shortLabel: "Facility Births Share",
      numerator: ind.facilityBirths.numerator,
      denominator: ind.facilityBirths.denominator,
      ratePct: ind.facilityBirths.ratePct,
      whoTarget: 90,
      whoTargetDisplay: "90%",
      edhsBaseline: 48,
      edhsDisplay: "48%",
    },
    {
      label: "PNC contact attended within 7 days of birth",
      shortLabel: "PNC within 7 Days",
      numerator: ind.pncWithin7.numerator,
      denominator: ind.pncWithin7.denominator,
      ratePct: ind.pncWithin7.ratePct,
      whoTarget: 85,
      whoTargetDisplay: "85%",
      edhsBaseline: 34,
      edhsDisplay: "34%",
    },
    {
      label: "SMS confirmed delivered (delivery report received), among real gateway sends",
      shortLabel: "SMS Telephony Delivery",
      numerator: ind.smsDelivery.numerator,
      denominator: ind.smsDelivery.denominator,
      ratePct: ind.smsDelivery.ratePct,
      whoTarget: 95,
      whoTargetDisplay: "95%",
      edhsBaseline: 88,
      edhsDisplay: "88%",
    },
    {
      label: "Participant SMS Opt-Out Rate",
      shortLabel: "SMS Opt-Out Rate",
      numerator: ind.optOut.numerator,
      denominator: ind.optOut.denominator,
      ratePct: ind.optOut.ratePct,
      whoTarget: null,
      whoTargetDisplay: "< 5%",
      edhsBaseline: null,
      edhsDisplay: "-",
    },
  ];

  // Care-continuum cascade by WHO contact number (8 ANC + 4 PNC).
  const cascade: CascadeMilestone[] = computeCascade(participants, now);

  // Gestational & Risk Stratification
  const buckets = {
    t1Std: 0, t1High: 0,
    t2Std: 0, t2High: 0,
    t3Std: 0, t3High: 0,
    postTermStd: 0, postTermHigh: 0,
    pncStd: 0, pncHigh: 0,
  };

  for (const p of participants) {
    const preg = p.pregnancies[0];
    const isHigh = preg?.riskStatus === "high" || preg?.riskStatus === "elevated";
    if (p.status === "postnatal") {
      if (isHigh) buckets.pncHigh++;
      else buckets.pncStd++;
      continue;
    }
    if (p.status !== "active_pregnant" || !preg?.eddDate) continue;
    const ga = calculateGestationalAge(preg.eddDate);
    if (ga.weeks <= 12) {
      if (isHigh) buckets.t1High++; else buckets.t1Std++;
    } else if (ga.weeks <= 27) {
      if (isHigh) buckets.t2High++; else buckets.t2Std++;
    } else if (ga.weeks <= 40) {
      if (isHigh) buckets.t3High++; else buckets.t3Std++;
    } else {
      if (isHigh) buckets.postTermHigh++; else buckets.postTermStd++;
    }
  }

  const riskStages: RiskStageRow[] = [
    {
      label: "1st Trimester (1–12 weeks)",
      chartLabel: "1st Trimester (1-12w)",
      standard: buckets.t1Std,
      high: buckets.t1High,
      total: buckets.t1Std + buckets.t1High,
      protocol: "Dating scan & baseline labs",
      badgeClass: "badge-neutral",
    },
    {
      label: "2nd Trimester (13–27 weeks)",
      chartLabel: "2nd Trimester (13-27w)",
      standard: buckets.t2Std,
      high: buckets.t2High,
      total: buckets.t2Std + buckets.t2High,
      protocol: "Routine bi-weekly SMS reminders",
      badgeClass: "badge-info",
    },
    {
      label: "3rd Trimester (28–40 weeks)",
      chartLabel: "3rd Trimester (28-42w)",
      standard: buckets.t3Std,
      high: buckets.t3High,
      total: buckets.t3Std + buckets.t3High,
      protocol: "Birth preparedness & danger signs",
      badgeClass: "badge-warning",
    },
    {
      label: "Post-Term (> 40 weeks)",
      chartLabel: "Post-Term (>42w)",
      standard: buckets.postTermStd,
      high: buckets.postTermHigh,
      total: buckets.postTermStd + buckets.postTermHigh,
      protocol: "Immediate delivery triage / HEW call",
      badgeClass: "badge-urgent",
    },
    {
      label: "Postnatal Cohort (Completed Delivery)",
      chartLabel: "Postnatal Cohort",
      standard: buckets.pncStd,
      high: buckets.pncHigh,
      total: buckets.pncStd + buckets.pncHigh,
      protocol: "Postpartum & baby education (every week)",
      badgeClass: "badge-success",
    },
  ];

  const generatedAt = new Date().toISOString().slice(0, 16).replace("T", " ");

  return (
    <ReportsClient
      facilitySubtitle="Wolkite University Specialized Hospital (WUSH-001)"
      generatedAt={generatedAt}
      kpis={{
        activeWomen: ind.activeWomen,
        ancOnTimePct: ind.ancOnTime.ratePct,
        ancAttended: ind.ancOnTime.numerator,
        ancTotal: ind.ancOnTime.denominator,
        facilityBirthPct: ind.facilityBirths.ratePct,
        facilityBirths: ind.facilityBirths.numerator,
        totalBirths: ind.facilityBirths.denominator,
        pnc7dPct: ind.pncWithin7.ratePct,
        pnc7dCount: ind.pncWithin7.numerator,
      }}
      benchmarks={benchmarks}
      cascade={cascade}
      riskStages={riskStages}
    />
  );
}
