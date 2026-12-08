import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { transitionOutbox } from "@/lib/domain/transitions";
import { mapDeliveryStatus, readWebhookBody } from "@/lib/webhooks/afromessage";

export const dynamic = "force-dynamic";

/**
 * Delivery reports. Authenticated by the unguessable per-message callback token
 * that the dispatcher put in the callback URL (?token=...). A bare gateway
 * message_id is NOT accepted any more: anyone could have forged it.
 */
export async function POST(request: Request) {
  try {
    const url = new URL(request.url);
    const body = await readWebhookBody(request);
    const token = url.searchParams.get("token") || String(body.callback_token ?? "");
    if (!token || token.length < 16) {
      return NextResponse.json({ error: "Missing callback token" }, { status: 401 });
    }

    const outbox = await prisma.outboxMessage.findUnique({ where: { callbackToken: token } });
    if (!outbox) {
      return NextResponse.json({ error: "Unknown callback token" }, { status: 401 });
    }

    const rawStatus = String(body.status ?? body.delivery_status ?? "").slice(0, 64);
    const mapped = mapDeliveryStatus(rawStatus);
    let applied = false;
    if (mapped) {
      // Compare-and-set: an out-of-order "sent" after "delivered" is logged, not applied.
      applied = await transitionOutbox(prisma, outbox.id, mapped, {
        deliveredAt: mapped === "delivered" ? new Date() : undefined,
        failureReason: mapped === "failed" ? `Gateway reported: ${rawStatus}` : undefined,
      });
    }

    await prisma.deliveryEvent.create({
      data: {
        outboxId: outbox.id,
        rawStatus: rawStatus || "unknown",
        mappedStatus: mapped ?? "unrecognised",
        applied,
        // Keep only non-identifying fields from the gateway payload.
        rawPayload: {
          status: rawStatus,
          message_id: body.message_id ?? body.id ?? null,
          received: new Date().toISOString(),
        } as Prisma.InputJsonValue,
      },
    });

    return NextResponse.json({ acknowledge: true });
  } catch (error) {
    console.error("AfroMessage callback error:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
