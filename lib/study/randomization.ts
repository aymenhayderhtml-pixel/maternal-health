import crypto from "crypto";
import type { Prisma } from "@prisma/client";
import { ALLOCATION_RATIO, STUDY_ARMS, StudyArm } from "./arms";

/**
 * Stratified permuted-block randomisation with random block sizes.
 *
 * - Strata: facility x baseline risk (low/high), so arms stay balanced within each.
 * - Blocks: a random multiple of the ratio sum (3 or 6 for 1:1:1), shuffled with a
 *   CSPRNG. Random block sizes stop staff from predicting the last allocations
 *   in a block (allocation concealment).
 * - The sequence is stored in AllocationSlot and consumed in order inside the
 *   enrolment transaction with SELECT ... FOR UPDATE SKIP LOCKED, so concurrent
 *   enrolments never receive the same slot.
 * - The arm is never accepted from the client.
 */

export function stratumKey(facilityId: number, riskStatus: string): string {
  // "elevated" and "high" share the raised-risk stratum.
  return `facility:${facilityId}|risk:${riskStatus === "low" ? "low" : "raised"}`;
}

/** Fisher-Yates shuffle with a cryptographic RNG. */
export function shuffle<T>(items: T[], randomInt: (max: number) => number = crypto.randomInt): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export function buildBlock(
  multiplier: number,
  randomInt: (max: number) => number = crypto.randomInt
): StudyArm[] {
  const arms: StudyArm[] = [];
  for (const arm of STUDY_ARMS) {
    for (let i = 0; i < ALLOCATION_RATIO[arm] * multiplier; i++) arms.push(arm);
  }
  return shuffle(arms, randomInt);
}

const BLOCK_MULTIPLIERS = [1, 2];

/**
 * Assigns the next arm for the stratum to `participantId`. Must be called inside
 * the enrolment transaction.
 */
export async function allocateArm(
  tx: Prisma.TransactionClient,
  params: { participantId: number; facilityId: number; riskStatus: string; actor: string }
): Promise<StudyArm> {
  const stratum = stratumKey(params.facilityId, params.riskStatus);

  for (let attempt = 0; attempt < 3; attempt++) {
    const free = await tx.$queryRaw<Array<{ id: number; arm: StudyArm }>>`
      SELECT id, arm FROM "AllocationSlot"
      WHERE stratum = ${stratum} AND "participantId" IS NULL
      ORDER BY "blockId" ASC, position ASC
      LIMIT 1
      FOR UPDATE SKIP LOCKED`;

    if (free.length > 0) {
      await tx.allocationSlot.update({
        where: { id: free[0].id },
        data: { participantId: params.participantId, assignedAt: new Date(), assignedBy: params.actor },
      });
      return free[0].arm;
    }

    // Sequence exhausted for this stratum: generate the next block. Block ids sort
    // chronologically so slots are always consumed in generation order.
    const multiplier = BLOCK_MULTIPLIERS[crypto.randomInt(BLOCK_MULTIPLIERS.length)];
    const blockId = `${Date.now().toString().padStart(15, "0")}-${crypto.randomBytes(4).toString("hex")}`;
    const arms = buildBlock(multiplier);
    await tx.allocationSlot.createMany({
      data: arms.map((arm, position) => ({ stratum, blockId, position, arm })),
    });
  }

  throw new Error("Could not allocate a study arm. Please retry the enrolment.");
}
