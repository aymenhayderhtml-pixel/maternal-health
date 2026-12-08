import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { processOptOut } from "@/lib/domain/clinicalActions";
import { normalizeEthiopianPhone } from "@/lib/domain/phone";
import { inboundSecretValid, isStopKeyword, readWebhookBody } from "@/lib/webhooks/afromessage";

export const dynamic = "force-dynamic";

/**
 * Inbound SMS (STOP / አቁም opt-outs).
 *
 * - Requires AFROMESSAGE_WEBHOOK_SECRET (URL ?secret= or x-webhook-secret header).
 * - The response is identical whether or not the number is enrolled, so this
 *   endpoint can no longer be used to discover who is a participant.
 * - A shared phone (e.g. a husband's number used by two enrolled mothers) opts
 *   out every participant using it: an opt-out must never be silently partial.
 */
export async function POST(request: Request) {
  const auth = inboundSecretValid(request);
  if (auth === "unconfigured") {
    console.error("AFROMESSAGE_WEBHOOK_SECRET is not configured; inbound SMS rejected.");
    return NextResponse.json({ error: "Webhook is not configured." }, { status: 503 });
  }
  if (auth === "invalid") {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await readWebhookBody(request);
    const from = String(body.from ?? body.sender ?? "");
    const message = String(body.message ?? body.text ?? "");

    if (from && message && isStopKeyword(message)) {
      let phone: string | null = null;
      try {
        phone = normalizeEthiopianPhone(from);
      } catch {
        phone = null;
      }
      if (phone) {
        const phones = await prisma.participantPhone.findMany({
          where: { numberE164: phone },
          select: { participantId: true },
        });
        for (const id of new Set(phones.map((p) => p.participantId))) {
          await processOptOut(id, "sms_reply", "system:inbound-sms", "Inbound STOP keyword");
        }
      }
    }

    return NextResponse.json({ acknowledge: true });
  } catch (error) {
    console.error("AfroMessage inbound error:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
