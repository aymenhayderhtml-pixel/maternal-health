import crypto from "crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { calculateGestationalAge, calculatePostnatalAge, isOverdue } from "@/lib/clinical/gestational-age";
import { PNC_FOLLOW_UP_DAYS } from "@/lib/clinical/schedule";
import { calculateSmsSegments } from "@/lib/sms/ucs2-segment-counter";
import { sendSms, smsMode } from "@/lib/sms/afromessage";
import { framingFor, MessageStream } from "@/lib/study/arms";
import { missedCutoff } from "@/lib/domain/appointments";
import { completeFollowUp } from "@/lib/domain/clinicalActions";
import { HALTED_PARTICIPANT_STATUSES } from "@/lib/domain/stateMachines";
import { transitionOutbox } from "@/lib/domain/transitions";
import { isInSendWindow, nextSendWindow } from "./sendWindow";

export { getNextSendWindow, nextSendWindow } from "./sendWindow";

export const MAX_SEND_ATTEMPTS = 3;
/** A phone with this many consecutive gateway failures is treated as unreachable. */
export const PHONE_UNREACHABLE_AFTER = 3;
/** A row stuck in "sending" longer than this belongs to a crashed/timed-out run. */
export const STALE_CLAIM_MINUTES = 15;
const RETRY_DELAYS_MIN = [15, 45];

export interface PlanSchedulesResult {
  /** Rows actually inserted this run. The *Candidates counts include rows already queued earlier (deduplicated by idempotency key). */
  totalQueued: number;
  educationalCandidates: number;
  reminderCandidates: number;
  rescheduleCandidates: number;
  overdueFlagged: number;
  missedFlagged: number;
  completed: number;
  /** Arm policy says this participant gets no message of this kind (e.g. control). */
  skippedByArmPolicy: number;
  /** No approved template variant in the exact language + framing. */
  skippedNoVariant: number;
  skippedNoPhone: number;
}

export interface DispatchMessagesResult {
  mode: ReturnType<typeof smsMode>;
  sent: number;
  failed: number;
  retried: number;
  cancelled: number;
  staleRecovered: number;
  /** True when the time budget ran out before the queue was drained. */
  truncated: boolean;
  /** True when the run happened outside the EAT send windows, so nothing was sent. */
  outsideSendWindow: boolean;
}

type ApprovedTemplate = Prisma.MessageTemplateGetPayload<{ include: { variants: true } }>;

interface PlanContext {
  asOf: Date;
  templates: ApprovedTemplate[];
  rows: Prisma.OutboxMessageCreateManyInput[];
  result: PlanSchedulesResult;
}

function pickVariant(template: ApprovedTemplate, language: string, framing: string) {
  // Exact match only: never fall back to another framing or language.
  return template.variants.find((v) => v.language === language && v.framing === framing) ?? null;
}

function queueRow(
  ctx: PlanContext,
  params: {
    participantId: number;
    phoneId: number | undefined;
    idempotencyKey: string;
    variant: { id: number; body: string };
  }
) {
  if (!params.phoneId) {
    ctx.result.skippedNoPhone++;
    return false;
  }
  ctx.rows.push({
    participantId: params.participantId,
    phoneId: params.phoneId,
    variantId: params.variant.id,
    idempotencyKey: params.idempotencyKey,
    scheduledAt: nextSendWindow(ctx.asOf),
    status: "pending",
    callbackToken: crypto.randomBytes(24).toString("base64url"),
    segments: calculateSmsSegments(params.variant.body).segmentCount,
    messageContent: params.variant.body,
  });
  return true;
}

function resolveStreamMessage(
  ctx: PlanContext,
  mother: { studyArm: string; preferredLanguage: string },
  stream: MessageStream,
  template: ApprovedTemplate | undefined
) {
  const framing = framingFor(mother.studyArm, stream);
  if (!framing) {
    ctx.result.skippedByArmPolicy++;
    return null;
  }
  const variant = template ? pickVariant(template, mother.preferredLanguage || "am", framing) : null;
  if (!variant) {
    ctx.result.skippedNoVariant++;
    return null;
  }
  return variant;
}

/**
 * Plans educational messages, 72-hour reminders and missed-visit follow-ups.
 *
 * Idempotent and safe to run concurrently: every message has a deterministic
 * idempotency key and rows are inserted with ON CONFLICT DO NOTHING.
 *
 * Pass `participantId` to plan for a single mother (used right after enrolment or
 * delivery so a request never scans the whole cohort).
 */
export async function planSchedules(
  opts: { asOf?: Date; participantId?: number } = {}
): Promise<PlanSchedulesResult> {
  const asOf = opts.asOf ?? new Date();
  const onlyParticipant = opts.participantId ? { id: opts.participantId } : {};
  const result: PlanSchedulesResult = {
    totalQueued: 0,
    educationalCandidates: 0,
    reminderCandidates: 0,
    rescheduleCandidates: 0,
    overdueFlagged: 0,
    missedFlagged: 0,
    completed: 0,
    skippedByArmPolicy: 0,
    skippedNoVariant: 0,
    skippedNoPhone: 0,
  };

  const templates = await prisma.messageTemplate.findMany({
    where: { approvalStatus: "approved" },
    include: { variants: true },
    orderBy: { id: "asc" },
  });
  const ctx: PlanContext = { asOf, templates, rows: [], result };
  const educational = templates.filter((t) => t.stream === "educational");
  const firstOfStream = (stream: string) => templates.find((t) => t.stream === stream);

  // 1. Antenatal education: once per pregnancy per template.
  const pregnantMothers = await prisma.participant.findMany({
    where: { ...onlyParticipant, status: "active_pregnant" },
    include: {
      pregnancies: { where: { outcome: "ongoing" }, take: 1 },
      phones: { where: { isPrimary: true } },
    },
  });

  for (const mother of pregnantMothers) {
    const pregnancy = mother.pregnancies[0];
    if (!pregnancy) continue;
    if (isOverdue(pregnancy.eddDate, asOf)) {
      result.overdueFlagged++;
      continue;
    }
    const week = calculateGestationalAge(pregnancy.eddDate, asOf).weeks;
    for (const template of educational) {
      if (template.gaFromWeeks == null || template.gaToWeeks == null) continue;
      if (week < template.gaFromWeeks || week > template.gaToWeeks) continue;
      if (template.riskFilter && template.riskFilter !== pregnancy.riskStatus) continue;
      const variant = resolveStreamMessage(ctx, mother, "educational", template);
      if (!variant) continue;
      if (
        queueRow(ctx, {
          participantId: mother.id,
          phoneId: mother.phones[0]?.id,
          idempotencyKey: `EDU_PREG${pregnancy.id}_${template.code}`,
          variant,
        })
      ) {
        result.educationalCandidates++;
      }
    }
  }

  // 2. Postnatal education, and closing follow-up after the PNC window.
  const postnatalMothers = await prisma.participant.findMany({
    where: { ...onlyParticipant, status: "postnatal" },
    include: {
      pregnancies: { where: { outcome: "live_birth" }, orderBy: { id: "desc" }, take: 1 },
      phones: { where: { isPrimary: true } },
    },
  });

  for (const mother of postnatalMothers) {
    const pregnancy = mother.pregnancies[0];
    if (!pregnancy?.deliveredAt) continue;
    const pnc = calculatePostnatalAge(pregnancy.deliveredAt, asOf);
    if (pnc.days >= PNC_FOLLOW_UP_DAYS) {
      await completeFollowUp(mother.id, "system:scheduler");
      result.completed++;
      continue;
    }
    for (const template of educational) {
      if (template.pncDayFrom == null || template.pncDayTo == null) continue;
      if (pnc.days < template.pncDayFrom || pnc.days > template.pncDayTo) continue;
      const variant = resolveStreamMessage(ctx, mother, "educational", template);
      if (!variant) continue;
      if (
        queueRow(ctx, {
          participantId: mother.id,
          phoneId: mother.phones[0]?.id,
          idempotencyKey: `EDU_PREG${pregnancy.id}_${template.code}`,
          variant,
        })
      ) {
        result.educationalCandidates++;
      }
    }
  }

  // 3. 72-hour reminders for upcoming visits.
  const upcoming = await prisma.appointment.findMany({
    where: {
      status: "scheduled",
      scheduledFor: { gte: asOf, lte: new Date(asOf.getTime() + 72 * 3600 * 1000) },
      participant: { ...onlyParticipant, status: { in: ["active_pregnant", "postnatal"] } },
    },
    include: { participant: { include: { phones: { where: { isPrimary: true } } } } },
  });

  for (const apt of upcoming) {
    const stream: MessageStream = apt.kind === "pnc" ? "pnc_reminder" : "anc_reminder";
    const variant = resolveStreamMessage(ctx, apt.participant, stream, firstOfStream(stream));
    if (!variant) continue;
    if (
      queueRow(ctx, {
        participantId: apt.participantId,
        phoneId: apt.participant.phones[0]?.id,
        idempotencyKey: `REMIND_APT${apt.id}_72H`,
        variant,
      })
    ) {
      result.reminderCandidates++;
    }
  }

  // 4. Persist missed visits (single definition: lib/domain/appointments.ts) and
  //    queue a follow-up message. The status change is a compare-and-set so a
  //    visit recorded as attended concurrently is never overwritten.
  const pastDue = await prisma.appointment.findMany({
    where: {
      status: "scheduled",
      scheduledFor: { lt: missedCutoff(asOf) },
      participant: { ...onlyParticipant, status: { in: ["active_pregnant", "postnatal"] } },
    },
    include: { participant: { include: { phones: { where: { isPrimary: true } } } } },
  });

  for (const apt of pastDue) {
    const flipped = await prisma.appointment.updateMany({
      where: { id: apt.id, status: "scheduled" },
      data: { status: "missed" },
    });
    if (flipped.count !== 1) continue;
    result.missedFlagged++;
    const variant = resolveStreamMessage(ctx, apt.participant, "reschedule", firstOfStream("reschedule"));
    if (!variant) continue;
    if (
      queueRow(ctx, {
        participantId: apt.participantId,
        phoneId: apt.participant.phones[0]?.id,
        idempotencyKey: `RESCHEDULE_APT${apt.id}`,
        variant,
      })
    ) {
      result.rescheduleCandidates++;
    }
  }

  if (ctx.rows.length > 0) {
    // ON CONFLICT DO NOTHING: rows another run already planned are skipped.
    const created = await prisma.outboxMessage.createMany({ data: ctx.rows, skipDuplicates: true });
    result.totalQueued = created.count;
  }

  return result;
}

function retryAt(attempts: number, now: Date): Date {
  const delayMin = RETRY_DELAYS_MIN[Math.min(attempts - 1, RETRY_DELAYS_MIN.length - 1)];
  return nextSendWindow(new Date(now.getTime() + delayMin * 60 * 1000));
}

/**
 * Sends one already-claimed ("sending") message and records the outcome.
 * Returns the final status written.
 */
async function deliverClaimed(id: number): Promise<"submitted" | "queued" | "failed" | "cancelled"> {
  const msg = await prisma.outboxMessage.findUnique({
    where: { id },
    include: { phone: true, participant: { select: { status: true } } },
  });
  if (!msg || msg.status !== "sending") return "cancelled";

  // Re-check halting conditions AFTER the claim, so an opt-out that landed while
  // this run was working through its batch still stops the message.
  if ((HALTED_PARTICIPANT_STATUSES as readonly string[]).includes(msg.participant.status)) {
    await transitionOutbox(prisma, id, "cancelled", { failureReason: `Participant status is ${msg.participant.status}.` }, { from: ["sending"] });
    return "cancelled";
  }
  if (!msg.phone?.numberE164) {
    await transitionOutbox(prisma, id, "failed", { failureReason: "No valid E.164 phone number." }, { from: ["sending"] });
    return "failed";
  }
  if (msg.phone.failureCount >= PHONE_UNREACHABLE_AFTER) {
    await transitionOutbox(
      prisma,
      id,
      "failed",
      { failureReason: `Phone unreachable after ${PHONE_UNREACHABLE_AFTER} consecutive gateway failures. Update the number.` },
      { from: ["sending"] }
    );
    return "failed";
  }

  const result = await sendSms(msg.phone.numberE164, msg.messageContent, msg.callbackToken);
  const now = new Date();
  const attempts = msg.attempts + 1;

  await prisma.deliveryEvent.create({
    data: {
      outboxId: id,
      rawStatus: result.sandbox ? "sandbox_submitted" : result.status,
      mappedStatus: result.successful ? "submitted" : "failed",
      rawPayload: result.rawPayload as Prisma.InputJsonValue,
    },
  });

  if (result.successful) {
    await transitionOutbox(
      prisma,
      id,
      "submitted",
      { gatewayMsgId: result.gatewayMessageId || null, sentAt: now, attempts, failureReason: null },
      { from: ["sending"] }
    );
    await prisma.participantPhone.update({
      where: { id: msg.phone.id },
      data: { failureCount: 0, lastSuccessAt: now },
    });
    return "submitted";
  }

  await prisma.participantPhone.update({
    where: { id: msg.phone.id },
    data: { failureCount: { increment: 1 } },
  });

  if (result.permanent || attempts >= MAX_SEND_ATTEMPTS) {
    await transitionOutbox(prisma, id, "failed", { attempts, failureReason: result.errorMessage }, { from: ["sending"] });
    return "failed";
  }
  await transitionOutbox(
    prisma,
    id,
    "queued",
    { attempts, scheduledAt: retryAt(attempts, now), failureReason: result.errorMessage, claimedAt: null },
    { from: ["sending"] }
  );
  return "queued";
}

/** Claims a pending/queued message for this run. False if another run got it first. */
async function claim(id: number): Promise<boolean> {
  return transitionOutbox(prisma, id, "sending", { claimedAt: new Date() }, { from: ["pending", "queued"] });
}

/**
 * Sends a single message immediately (manual SMS from the participant page).
 */
export async function sendOutboxNow(id: number) {
  if (!(await claim(id))) return "cancelled" as const;
  return deliverClaimed(id);
}

/**
 * Drains due messages within a time budget.
 *
 * Safe under concurrency and re-entry: each message is claimed with a
 * compare-and-set (pending|queued -> sending) before the gateway call, so the
 * Vercel cron, an external trigger and the manual "Sync" button can overlap
 * without double-sending. Runs that time out leave the rest for the next run.
 */
export async function dispatchPendingMessages(
  opts: { asOf?: Date; budgetMs?: number; concurrency?: number; batchSize?: number } = {}
): Promise<DispatchMessagesResult> {
  const mode = smsMode();
  const result: DispatchMessagesResult = {
    mode,
    sent: 0,
    failed: 0,
    retried: 0,
    cancelled: 0,
    staleRecovered: 0,
    truncated: false,
    outsideSendWindow: false,
  };
  if (mode === "disabled") return result;
  // Automated messages only go out inside the send windows, whoever triggers the
  // run (Vercel cron, an external pinger, or the manual Sync button at night).
  // Staff-initiated single sends (sendOutboxNow) are not affected.
  if (!isInSendWindow(opts.asOf ?? new Date())) {
    result.outsideSendWindow = true;
    return result;
  }

  const started = Date.now();
  const budgetMs = opts.budgetMs ?? 45_000;
  const concurrency = opts.concurrency ?? 5;
  const batchSize = opts.batchSize ?? 25;

  // Messages claimed by a run that crashed or timed out mid-send. The gateway
  // may or may not have accepted them, so they are NOT retried automatically
  // (that could double-send); staff see them as failed and can resend manually.
  const stale = await prisma.outboxMessage.updateMany({
    where: { status: "sending", claimedAt: { lt: new Date(Date.now() - STALE_CLAIM_MINUTES * 60 * 1000) } },
    data: { status: "failed", failureReason: "Send outcome unknown (dispatcher interrupted). Check the gateway log before resending." },
  });
  result.staleRecovered = stale.count;

  const seen = new Set<number>();
  while (true) {
    if (Date.now() - started > budgetMs) {
      result.truncated = true;
      break;
    }
    const asOf = opts.asOf ?? new Date();
    const due = await prisma.outboxMessage.findMany({
      where: {
        status: { in: ["pending", "queued"] },
        scheduledAt: { lte: asOf },
        id: { notIn: [...seen] },
      },
      select: { id: true },
      orderBy: [{ scheduledAt: "asc" }, { id: "asc" }],
      take: batchSize,
    });
    if (due.length === 0) break;

    const queue = due.map((d) => d.id);
    queue.forEach((id) => seen.add(id));
    const worker = async () => {
      while (queue.length > 0) {
        if (Date.now() - started > budgetMs) {
          result.truncated = true;
          return;
        }
        const id = queue.shift()!;
        if (!(await claim(id))) continue;
        const outcome = await deliverClaimed(id);
        if (outcome === "submitted") result.sent++;
        else if (outcome === "failed") result.failed++;
        else if (outcome === "queued") result.retried++;
        else result.cancelled++;
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
  }

  return result;
}
