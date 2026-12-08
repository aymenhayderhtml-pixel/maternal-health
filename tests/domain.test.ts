import { describe, expect, it } from "vitest";
import {
  allowedFrom,
  canTransition,
  OUTBOX_TRANSITIONS,
  PARTICIPANT_TRANSITIONS,
  PREGNANCY_TRANSITIONS,
  APPOINTMENT_TRANSITIONS,
} from "@/lib/domain/stateMachines";
import { effectiveAppointmentStatus, missedCutoff } from "@/lib/domain/appointments";
import { ancContactDate, inferAncContactNumber, parseContactType } from "@/lib/clinical/schedule";
import { framingFor } from "@/lib/study/arms";
import { buildBlock, stratumKey } from "@/lib/study/randomization";
import { isStopKeyword, mapDeliveryStatus } from "@/lib/webhooks/afromessage";
import { normalizeEthiopianPhone } from "@/lib/domain/phone";
import { AppointmentPatchBody, ParticipantActionBody } from "@/lib/api/contracts";

describe("state machines", () => {
  it("never lets a terminal outbox state move", () => {
    for (const s of ["delivered", "failed", "cancelled"] as const) expect(OUTBOX_TRANSITIONS[s]).toEqual([]);
  });
  it("requires a claim (sending) before submitted", () => {
    expect(allowedFrom(OUTBOX_TRANSITIONS, "submitted")).toEqual(["sending"]);
    expect(canTransition(OUTBOX_TRANSITIONS, "pending", "submitted")).toBe(false);
  });
  it("only lets cancellable states be cancelled", () => {
    expect(allowedFrom(OUTBOX_TRANSITIONS, "cancelled").sort()).toEqual(["pending", "queued", "sending"]);
  });
  it("does not allow a pregnancy to complete without delivery or loss", () => {
    expect(canTransition(PARTICIPANT_TRANSITIONS, "active_pregnant", "completed")).toBe(false);
    expect(canTransition(PARTICIPANT_TRANSITIONS, "postnatal", "loss")).toBe(true);
    expect(canTransition(PARTICIPANT_TRANSITIONS, "withdrawn", "active_pregnant")).toBe(false);
  });
  it("closes pregnancy outcomes", () => {
    expect(canTransition(PREGNANCY_TRANSITIONS, "live_birth", "stillbirth")).toBe(false);
    expect(canTransition(APPOINTMENT_TRANSITIONS, "attended", "scheduled")).toBe(false);
  });
});

describe("missed appointments (single definition)", () => {
  const now = new Date("2025-03-10T06:00:00Z"); // 09:00 EAT, 10 March
  it("gives a full grace day after the visit date", () => {
    expect(missedCutoff(now).toISOString()).toBe("2025-03-08T21:00:00.000Z");
    expect(effectiveAppointmentStatus({ status: "scheduled", scheduledFor: new Date("2025-03-09T06:00:00Z") }, now)).toBe("scheduled");
    expect(effectiveAppointmentStatus({ status: "scheduled", scheduledFor: new Date("2025-03-08T06:00:00Z") }, now)).toBe("missed");
    expect(effectiveAppointmentStatus({ status: "attended", scheduledFor: new Date("2025-01-01") }, now)).toBe("attended");
  });
});

describe("WHO schedule", () => {
  const edd = new Date("2025-09-01T09:00:00Z");
  it("maps ANC dates to WHO 2016 contacts (12/20/26/30/34/36/38/40)", () => {
    expect(inferAncContactNumber(ancContactDate(edd, 1), edd)).toBe(1);
    expect(inferAncContactNumber(ancContactDate(edd, 8), edd)).toBe(8);
    expect(inferAncContactNumber(new Date(edd.getTime() - 30 * 7 * 864e5), edd)).toBe(1); // 10 weeks
  });
  it("parses UI contact identifiers", () => {
    expect(parseContactType("anc_3")).toEqual({ kind: "anc", number: 3 });
    expect(parseContactType("pnc_4")).toEqual({ kind: "pnc", number: 4 });
    expect(parseContactType("anc_9")).toBeNull();
  });
});

describe("study arms and randomisation", () => {
  it("never sends to control and never mixes framing", () => {
    expect(framingFor("control", "educational")).toBeNull();
    expect(framingFor("control", "anc_reminder")).toBeNull();
    expect(framingFor("intervention_loss", "anc_reminder")).toBe("loss");
    expect(framingFor("intervention_gain", "reschedule")).toBe("gain");
    expect(framingFor("bogus", "educational")).toBeNull();
  });
  it("builds balanced permuted blocks", () => {
    for (const m of [1, 2]) {
      const block = buildBlock(m);
      expect(block).toHaveLength(3 * m);
      for (const arm of ["intervention_gain", "intervention_loss", "control"]) {
        expect(block.filter((a) => a === arm)).toHaveLength(m);
      }
    }
  });
  it("stratifies by facility and raised risk", () => {
    expect(stratumKey(1, "low")).not.toBe(stratumKey(1, "high"));
    expect(stratumKey(1, "elevated")).toBe(stratumKey(1, "high"));
  });
});

describe("webhooks", () => {
  it("only treats a whole-message keyword as STOP", () => {
    expect(isStopKeyword("STOP")).toBe(true);
    expect(isStopKeyword(" stop! ")).toBe(true);
    expect(isStopKeyword("አቁም።")).toBe(true);
    expect(isStopKeyword("please don't stop sending")).toBe(false);
    expect(isStopKeyword("STOPPED BY CLINIC")).toBe(false);
  });
  it("maps delivery statuses conservatively", () => {
    expect(mapDeliveryStatus("DELIVERED")).toBe("delivered");
    expect(mapDeliveryStatus("Undelivered")).toBe("failed");
    expect(mapDeliveryStatus("sent")).toBe("sent");
    expect(mapDeliveryStatus("weird")).toBeNull();
  });
});

describe("phone numbers", () => {
  it("normalises Ethiopian mobiles", () => {
    expect(normalizeEthiopianPhone("0911 22 33 44")).toBe("+251911223344");
    expect(normalizeEthiopianPhone("+251711223344")).toBe("+251711223344");
    expect(() => normalizeEthiopianPhone("0111223344")).toThrow();
  });
});

describe("API contracts shared by UI and routes", () => {
  it("accepts what the Appointments page now sends", () => {
    expect(AppointmentPatchBody.parse({ id: 5, action: "attend" })).toMatchObject({ id: 5, action: "attend" });
    expect(() => AppointmentPatchBody.parse({ appointmentId: "5", action: "attended" })).toThrow();
  });
  it("accepts the loss outcome field the UI sends", () => {
    expect(ParticipantActionBody.parse({ action: "record_loss", outcome: "stillbirth" })).toMatchObject({ outcome: "stillbirth" });
    expect(() => ParticipantActionBody.parse({ action: "record_loss", outcome: "made-up" })).toThrow();
  });
});
