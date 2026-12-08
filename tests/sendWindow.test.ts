import { describe, expect, it } from "vitest";
import { isInSendWindow, nextSendWindow } from "@/lib/scheduler/sendWindow";

// EAT = UTC+3, so 08:00 EAT = 05:00Z and 19:00 EAT = 16:00Z.
describe("send windows (EAT)", () => {
  it("is open 08:00-10:00 and 19:00-21:00 EAT only", () => {
    expect(isInSendWindow(new Date("2026-12-08T05:00:00Z"))).toBe(true); // 08:00
    expect(isInSendWindow(new Date("2026-12-08T06:59:59Z"))).toBe(true); // 09:59
    expect(isInSendWindow(new Date("2026-12-08T07:00:00Z"))).toBe(false); // 10:00
    expect(isInSendWindow(new Date("2026-12-08T16:30:00Z"))).toBe(true); // 19:30
    expect(isInSendWindow(new Date("2026-12-08T20:00:00Z"))).toBe(false); // 23:00
  });

  it("vercel cron time 06:00 UTC is inside the morning window", () => {
    expect(isInSendWindow(new Date("2026-12-08T06:00:00Z"))).toBe(true);
  });

  it("moves a night-time send to 08:00 EAT the next day", () => {
    expect(nextSendWindow(new Date("2026-12-08T20:00:00Z")).toISOString()).toBe("2026-12-09T05:00:00.000Z");
  });
});
