import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/guard";
import { handleRouteError } from "@/lib/http";
import { calculateSmsSegments } from "@/lib/sms/ucs2-segment-counter";

export async function POST(request: Request) {
  try {
    await requirePermission("clinical:read");
    const { text } = await request.json();
    const result = calculateSmsSegments(text || "");
    return NextResponse.json(result);
  } catch (error) {
    return handleRouteError(error, "app/api/sms/calculate-segments/route.ts");
  }
}
