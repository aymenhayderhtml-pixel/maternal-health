import { dispatchPendingMessages, planSchedules } from "./dispatcher";

/** One scheduler cycle: plan, then drain due messages within the time budget. */
export async function runSchedulerCycle(opts: { plan?: boolean; budgetMs?: number } = {}) {
  const plan = opts.plan === false ? null : await planSchedules();
  const dispatch = await dispatchPendingMessages({ budgetMs: opts.budgetMs });
  return {
    timestamp: new Date().toISOString(),
    smsMode: dispatch.mode,
    planned: plan?.totalQueued ?? 0,
    plan,
    dispatched: dispatch.sent,
    failed: dispatch.failed,
    retried: dispatch.retried,
    cancelled: dispatch.cancelled,
    staleRecovered: dispatch.staleRecovered,
    truncated: dispatch.truncated,
    outsideSendWindow: dispatch.outsideSendWindow,
    warnings: [
      ...(dispatch.mode === "disabled" ? ["SMS sending is disabled (set SMS_LIVE=1). Messages stay queued."] : []),
      ...(dispatch.outsideSendWindow
        ? ["Outside the SMS send windows (08:00–10:00 and 19:00–21:00 EAT). Due messages stay queued for the next window."]
        : []),
      ...(plan && plan.skippedNoVariant > 0
        ? [`${plan.skippedNoVariant} message(s) skipped: no approved template variant for the participant's language and arm framing.`]
        : []),
    ],
  };
}
