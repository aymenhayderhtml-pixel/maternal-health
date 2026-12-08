import { NextResponse } from "next/server";
import { safeEqual } from "@/lib/auth/session";
import { runSchedulerCycle } from "@/lib/scheduler/run";

export const dynamic = "force-dynamic";
// Vercel Hobby allows up to 60s; the dispatcher stops itself at ~45s and the
// next trigger continues where it left off.
export const maxDuration = 60;

/**
 * Called by Vercel Cron (daily, plan + dispatch) and optionally by an external
 * trigger every 15-30 minutes with ?mode=dispatch to drain retries and the
 * evening send window. Both must send `Authorization: Bearer $CRON_SECRET`
 * (Vercel Cron does this automatically when CRON_SECRET is set).
 */
async function handle(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || secret.length < 16) {
    console.error("CRON_SECRET is not configured; refusing to run the scheduler.");
    return NextResponse.json({ error: "Scheduler is not configured." }, { status: 503 });
  }
  const auth = request.headers.get("authorization") ?? "";
  if (!safeEqual(auth, `Bearer ${secret}`)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const mode = new URL(request.url).searchParams.get("mode");
    const result = await runSchedulerCycle({ plan: mode !== "dispatch", budgetMs: 45_000 });
    return NextResponse.json({ status: "success", ...result });
  } catch (error) {
    console.error("Cron scheduler error:", error);
    return NextResponse.json({ status: "error", message: "Internal scheduler failure" }, { status: 500 });
  }
}

export const GET = handle;
export const POST = handle;
