import { describe, expect, it } from "vitest";
import { computeIndicators, ReportParticipant } from "@/lib/reports/indicators";

const now = new Date("2025-06-01T09:00:00Z");
const d = (s: string) => new Date(`${s}T09:00:00Z`);
let id = 1;
function apt(over: Partial<ReportParticipant["appointments"][number]>) {
  return {
    id: id++,
    participantId: 1,
    pregnancyId: 1,
    kind: "anc",
    contactNumber: 1,
    scheduledFor: d("2025-05-01"),
    status: "scheduled",
    attendedAt: null,
    recordedBy: null,
    rescheduledFromId: null,
    notes: null,
    createdAt: d("2025-01-01"),
    ...over,
  } as ReportParticipant["appointments"][number];
}
function participant(over: Partial<ReportParticipant>): ReportParticipant {
  return {
    id: 1,
    publicCode: "MOM-1",
    fullName: "x",
    dateOfBirth: null,
    kebele: "",
    facilityId: 1,
    studyArm: "control",
    preferredLanguage: "am",
    status: "active_pregnant",
    consentRecordedBy: "a",
    consentMethod: "Verbal",
    consentedAt: null,
    enrolledAt: d("2025-01-01"),
    withdrawnAt: null,
    withdrawnBy: null,
    withdrawalReason: null,
    pregnancies: [],
    appointments: [],
    outboxMessages: [],
    ...over,
  } as ReportParticipant;
}

describe("report indicators", () => {
  it("excludes future and cancelled visits from the ANC denominator", () => {
    const p = participant({
      appointments: [
        apt({ status: "attended", attendedAt: d("2025-05-03") }),
        apt({ status: "attended", attendedAt: d("2025-05-20") }), // late
        apt({ status: "scheduled", scheduledFor: d("2025-07-01") }), // future
        apt({ status: "cancelled" }),
      ],
    });
    const ind = computeIndicators([p], now);
    expect(ind.ancOnTime).toMatchObject({ numerator: 1, denominator: 2 });
  });

  it("counts rescheduled-after-missed visits as followed up (was always 0)", () => {
    const missed = apt({ status: "rescheduled", scheduledFor: d("2025-05-01") });
    const successor = apt({ rescheduledFromId: missed.id, createdAt: d("2025-05-04") });
    const ind = computeIndicators([participant({ appointments: [missed, successor] })], now);
    expect(ind.missedFollowedUp).toMatchObject({ numerator: 1, denominator: 1 });
  });

  it("does not count unknown delivery places as facility births", () => {
    const preg = (place: string | null) => ({
      id: id++,
      participantId: 1,
      lmpDate: null,
      eddDate: d("2025-05-01"),
      datingMethod: "lmp",
      riskStatus: "low",
      outcome: "live_birth",
      outcomeNote: null,
      deliveredAt: d("2025-05-01"),
      deliveryPlace: place,
    });
    const ind = computeIndicators(
      [participant({ pregnancies: [preg("WUSH"), preg("Home Delivery"), preg(null)] as any })],
      now
    );
    expect(ind.facilityBirths).toMatchObject({ numerator: 1, denominator: 2 });
  });

  it("excludes sandbox sends from SMS delivery", () => {
    const ind = computeIndicators(
      [
        participant({
          outboxMessages: [
            { status: "submitted", gatewayMsgId: "sandbox_abc" },
            { status: "delivered", gatewayMsgId: "123" },
            { status: "submitted", gatewayMsgId: "124" },
          ],
        }),
      ],
      now
    );
    expect(ind.smsDelivery).toMatchObject({ numerator: 1, denominator: 2 });
  });
});
