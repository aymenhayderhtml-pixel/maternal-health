import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { calculateSmsSegments } from "@/lib/smsEncoding";
import { actorLabel, requirePermission } from "@/lib/auth/guard";
import { TemplateCreateBody, TemplatePatchBody } from "@/lib/api/contracts";
import { assertTemplateTransition, DomainError, TemplateApprovalStatus } from "@/lib/domain/stateMachines";
import { audit } from "@/lib/domain/transitions";
import { handleRouteError, parseBody } from "@/lib/http";

export const dynamic = "force-dynamic";

const FORBIDDEN_TERMS = ["diagnosis", "hiv", "syphilis", "positive", "abortion"];

/** Creates a template in DRAFT. It must be submitted and approved before it is ever sent. */
export async function POST(req: NextRequest) {
  try {
    const actor = await requirePermission("templates:author");
    const body = await parseBody(req, TemplateCreateBody);
    const code = body.code.toUpperCase();

    const lower = body.text.toLowerCase();
    if (FORBIDDEN_TERMS.some((w) => lower.includes(w))) {
      return NextResponse.json(
        { error: "Privacy violation: clinical diagnoses are forbidden in SMS templates." },
        { status: 400 }
      );
    }
    if (body.gaFromWeeks != null && body.gaToWeeks != null && body.gaFromWeeks > body.gaToWeeks) {
      throw new DomainError("gaFromWeeks must be ≤ gaToWeeks.", 400);
    }
    if (body.pncDayFrom != null && body.pncDayTo != null && body.pncDayFrom > body.pncDayTo) {
      throw new DomainError("pncDayFrom must be ≤ pncDayTo.", 400);
    }

    const created = await prisma.messageTemplate.create({
      data: {
        code,
        stream: body.stream,
        topic: body.topic,
        gaFromWeeks: body.gaFromWeeks ?? null,
        gaToWeeks: body.gaToWeeks ?? null,
        pncDayFrom: body.pncDayFrom ?? null,
        pncDayTo: body.pncDayTo ?? null,
        approvalStatus: "draft",
        createdBy: actorLabel(actor),
        variants: {
          create: {
            language: body.language,
            framing: body.framing,
            body: body.text,
            segmentCount: calculateSmsSegments(body.text).segmentCount,
          },
        },
      },
      include: { variants: true },
    });
    await audit(prisma, actorLabel(actor), "template.created", "MessageTemplate", created.id);

    return NextResponse.json(created, { status: 201 });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      return NextResponse.json({ error: "A template with this code already exists." }, { status: 409 });
    }
    return handleRouteError(error, "POST /api/templates");
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const body = await parseBody(req, TemplatePatchBody);
    const permission = body.action === "approve" || body.action === "retire" ? "templates:approve" : "templates:author";
    const actor = await requirePermission(permission);
    const label = actorLabel(actor);

    const statusMap: Record<typeof body.action, TemplateApprovalStatus> = {
      submit_review: "in_review",
      approve: "approved",
      retire: "retired",
      return_to_draft: "draft",
    };
    const nextStatus = statusMap[body.action];

    const updated = await prisma.$transaction(async (tx) => {
      const current = await tx.messageTemplate.findUnique({ where: { id: body.id } });
      if (!current) throw new DomainError("Template not found", 404);
      assertTemplateTransition(current.approvalStatus, nextStatus);
      // Separation of duties is opt-in: a single-researcher deployment has nobody else
      // to approve. Self-approval stays visible because createdBy === approvedBy.
      const requireSecondApprover = process.env.REQUIRE_SEPARATE_TEMPLATE_APPROVER === "1";
      if (requireSecondApprover && nextStatus === "approved" && current.createdBy && current.createdBy === label) {
        throw new DomainError("A template must be approved by someone other than its author.", 409);
      }
      const res = await tx.messageTemplate.updateMany({
        where: { id: body.id, approvalStatus: current.approvalStatus },
        data: { approvalStatus: nextStatus, ...(nextStatus === "approved" ? { approvedBy: label } : {}) },
      });
      if (res.count !== 1) throw new DomainError("Template was changed by someone else. Reload and retry.", 409);

      if (nextStatus === "retired") {
        // Retiring a template stops its queued messages too.
        await tx.outboxMessage.updateMany({
          where: { variant: { templateId: body.id }, status: { in: ["pending", "queued"] } },
          data: { status: "cancelled", failureReason: "Template retired." },
        });
      }
      await audit(tx, label, `template.${nextStatus}`, "MessageTemplate", body.id);
      return tx.messageTemplate.findUniqueOrThrow({ where: { id: body.id } });
    });

    return NextResponse.json({ success: true, template: updated });
  } catch (error) {
    return handleRouteError(error, "PATCH /api/templates");
  }
}
