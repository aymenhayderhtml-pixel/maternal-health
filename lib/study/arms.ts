/**
 * Study arms and what each arm receives.
 *
 * PROTOCOL DECISION: confirm this table with the PI / approved protocol before
 * enrolling. The defaults implement the usual design for a message-framing trial:
 *   - intervention_gain: gain-framed educational SMS + gain-framed reminders
 *   - intervention_loss: loss-framed educational SMS + loss-framed reminders
 *   - control: standard care, no automated SMS at all
 *
 * The scheduler never falls back to a different framing: if the exact
 * language/framing variant is missing, the message is skipped and counted, so
 * arms can never be contaminated by a missing translation.
 */

export const STUDY_ARMS = ["intervention_gain", "intervention_loss", "control"] as const;
export type StudyArm = (typeof STUDY_ARMS)[number];
export type Framing = "gain" | "loss" | "neutral";
export type MessageStream = "educational" | "anc_reminder" | "pnc_reminder" | "reschedule";

export const ARM_MESSAGE_POLICY: Record<StudyArm, Record<MessageStream, Framing | null>> = {
  intervention_gain: { educational: "gain", anc_reminder: "gain", pnc_reminder: "gain", reschedule: "gain" },
  intervention_loss: { educational: "loss", anc_reminder: "loss", pnc_reminder: "loss", reschedule: "loss" },
  control: { educational: null, anc_reminder: null, pnc_reminder: null, reschedule: null },
};

/** Framing to send for this arm and stream, or null when the arm gets no message. */
export function framingFor(arm: string, stream: MessageStream): Framing | null {
  const policy = ARM_MESSAGE_POLICY[arm as StudyArm];
  if (!policy) return null; // Unknown arm: send nothing rather than guess.
  return policy[stream];
}

/** Allocation ratio inside each permuted block (1:1:1). */
export const ALLOCATION_RATIO: Record<StudyArm, number> = {
  intervention_gain: 1,
  intervention_loss: 1,
  control: 1,
};
