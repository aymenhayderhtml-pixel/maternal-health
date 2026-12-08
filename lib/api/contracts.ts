import { z } from "zod";

/**
 * Request bodies shared by the API routes AND the client components that call
 * them. Before this module, the Appointments page sent {appointmentId, "attended"}
 * while the API expected {id, "attend"}, so both buttons always failed.
 */

const optionalString = z.string().trim().optional();
const id = z.coerce.number().int().positive();

export const AppointmentPatchBody = z.discriminatedUnion("action", [
  z.object({ action: z.literal("attend"), id, attendedAt: optionalString }),
  z.object({ action: z.literal("reschedule"), id, newDate: z.string().min(1) }),
]);
export type AppointmentPatchBody = z.infer<typeof AppointmentPatchBody>;

export const LOSS_OUTCOME_VALUES = ["miscarriage", "stillbirth", "other_loss", "neonatal_death"] as const;

export const ParticipantActionBody = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("record_delivery"),
    deliveryDate: optionalString,
    deliveryPlace: optionalString,
    babyName: optionalString,
  }),
  z.object({
    action: z.literal("record_loss"),
    outcome: z.enum(LOSS_OUTCOME_VALUES).optional(),
    note: optionalString,
    /** Neonatal death with more than one live baby: which baby died. */
    babyId: z.number().int().positive().optional(),
  }),
  z.object({ action: z.literal("opt_out"), reason: optionalString }),
  z.object({ action: z.literal("send_sms"), customMessage: z.string().trim().min(1).max(1000) }),
  z.object({
    action: z.literal("record_visit"),
    appointmentId: z.coerce.number().int().positive().nullable().optional(),
    contactType: optionalString,
    visitKind: optionalString,
    visitDate: optionalString,
    visitTime: optionalString,
    attendedDate: optionalString,
    attendedTime: optionalString,
    attendanceStatus: z.enum(["attended", "scheduled", "missed"]).optional(),
    notes: optionalString,
  }),
  z.object({
    action: z.literal("update_phone"),
    phoneNumber: z.string().trim().min(9),
    ownerType: optionalString,
  }),
]);
export type ParticipantActionBody = z.infer<typeof ParticipantActionBody>;

export const WithdrawBody = z.object({ reason: optionalString }).optional();

export const EnrollBody = z.object({
  fullName: z.string().trim().min(1).max(200),
  phone: z.string().trim().min(9).optional(),
  phoneNumber: z.string().trim().min(9).optional(),
  phoneOwner: optionalString,
  language: z.enum(["am", "en"]).optional(),
  kebele: z.string().trim().max(100).optional(),
  dateOfBirth: optionalString,
  calendarType: z.enum(["gregorian", "ethiopian"]),
  ethYear: z.coerce.number().int().optional(),
  ethMonth: z.coerce.number().int().optional(),
  ethDay: z.coerce.number().int().optional(),
  gregDate: optionalString,
  lmpDate: optionalString,
  eddDate: optionalString,
  datingMethod: optionalString,
  riskStatus: optionalString,
  consentMethod: z.string().trim().min(1),
  consentConfirmed: z.literal(true, { errorMap: () => ({ message: "Participant consent must be confirmed." }) }),
  studyCode: optionalString,
  initialAncDate: optionalString,
  nextAncDate: optionalString,
  facilityId: z.coerce.number().int().positive().optional(),
});
export type EnrollBody = z.infer<typeof EnrollBody>;

export const TemplateCreateBody = z.object({
  code: z.string().trim().min(2).max(64),
  stream: z.enum(["educational", "anc_reminder", "pnc_reminder", "reschedule"]).default("educational"),
  topic: z.string().trim().max(200).default("general"),
  language: z.enum(["am", "en"]).default("am"),
  framing: z.enum(["gain", "loss", "neutral"]).default("gain"),
  text: z.string().trim().min(1).max(1000),
  gaFromWeeks: z.coerce.number().int().min(0).max(42).optional(),
  gaToWeeks: z.coerce.number().int().min(0).max(42).optional(),
  pncDayFrom: z.coerce.number().int().min(0).max(60).optional(),
  pncDayTo: z.coerce.number().int().min(0).max(60).optional(),
});

export const TemplatePatchBody = z.object({
  id,
  action: z.enum(["submit_review", "approve", "retire", "return_to_draft"]),
});
