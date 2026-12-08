import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/guard";
import { handleRouteError } from "@/lib/http";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await requirePermission("clinical:read");
    const facilities = await prisma.facility.findMany({
      orderBy: { name: "asc" },
    });
    return NextResponse.json(facilities);
  } catch (error) {
    return handleRouteError(error, "app/api/facilities/route.ts");
  }
}
