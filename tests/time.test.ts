import { describe, expect, it } from "vitest";
import { isoDateEAT, parseClinicalDate, parseLocalEAT, startOfDayEAT } from "@/lib/time/eat";
import { nextSendWindow } from "@/lib/scheduler/sendWindow";

describe("EAT helpers", () => {
  it("parses clinician input as Addis Ababa wall-clock time", () => {
    expect(parseLocalEAT("2025-03-10", "09:00")?.toISOString()).toBe("2025-03-10T06:00:00.000Z");
  });
  it("rejects malformed and rolled-over dates", () => {
    expect(parseLocalEAT("2025-02-31", "09:00")).toBeNull();
    expect(parseLocalEAT("10/03/2025", "09:00")).toBeNull();
    expect(parseLocalEAT("2025-03-10", "25:00")).toBeNull();
    expect(parseClinicalDate("not a date")).toBeNull();
  });
  it("computes the EAT day boundary independent of server TZ", () => {
    const at = new Date("2025-03-09T22:00:00Z"); // 01:00 EAT on 10 March
    expect(isoDateEAT(at)).toBe("2025-03-10");
    expect(startOfDayEAT(at).toISOString()).toBe("2025-03-09T21:00:00.000Z");
  });
});

describe("send windows (08-10 and 19-21 EAT)", () => {
  const eat = (h: number, m = 0) => new Date(Date.UTC(2025, 2, 10, h - 3, m));
  it("sends immediately inside a window", () => {
    expect(nextSendWindow(eat(9, 30))).toEqual(eat(9, 30));
    expect(nextSendWindow(eat(20, 15))).toEqual(eat(20, 15));
  });
  it("defers to the next window", () => {
    expect(nextSendWindow(eat(6))).toEqual(eat(8));
    expect(nextSendWindow(eat(13))).toEqual(eat(19));
    expect(nextSendWindow(eat(22)).toISOString()).toBe("2025-03-11T05:00:00.000Z");
  });
});
