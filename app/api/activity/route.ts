import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requirePermission } from "@/lib/auth/guard";
import { runSchedulerCycle } from "@/lib/scheduler/run";
import { handleRouteError } from "@/lib/http";
import { OUTBOX_STATUSES, isOneOf } from "@/lib/domain/stateMachines";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request) {
  try {
    await requirePermission("clinical:read");
    const status = new URL(request.url).searchParams.get("status") || "all";
    if (status !== "all" && !isOneOf(OUTBOX_STATUSES, status)) {
      return NextResponse.json({ error: "Unknown status filter." }, { status: 400 });
    }

    const messages = await prisma.outboxMessage.findMany({
      where: status === "all" ? {} : { status },
      include: {
        participant: true,
        phone: true,
        variant: { include: { template: true } },
      },
      orderBy: { scheduledAt: "desc" },
      take: 100,
    });

    return NextResponse.json(
      messages.map((m) => ({
        id: String(m.id),
        recipientPhone: m.phone?.numberE164 || "N/A",
        messageBody: m.messageContent,
        clinicalStage: m.variant?.template?.stream || "manual",
        status: m.status,
        deliveryStatus: m.status,
        scheduledFor: m.scheduledAt.toISOString(),
        sentAt: m.sentAt?.toISOString() || null,
        deliveredAt: m.deliveredAt?.toISOString() || null,
        motherName: m.participant?.fullName || "Participant",
        studyCode: m.participant?.publicCode || "N/A",
        templateCode: m.variant?.template?.code || "MANUAL",
        framingVariant: m.variant?.framing ?? null,
        languageCode: m.variant?.language ?? null,
      }))
    );
  } catch (error) {
    return handleRouteError(error, "GET /api/activity");
  }
}

/** Manual "Sync" button. Safe to overlap with the cron: messages are claimed before sending. */
export async function POST() {
  try {
    await requirePermission("scheduler:run");
    const result = await runSchedulerCycle({ budgetMs: 45_000 });
    return NextResponse.json({ success: true, ...result, errors: result.failed });
  } catch (error) {
    return handleRouteError(error, "POST /api/activity");
  }
}
