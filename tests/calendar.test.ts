import { describe, expect, it } from "vitest";
import { ethiopianToGregorian, gregorianToEthiopian } from "@/lib/calendar/ethiopian";

const iso = (d: Date) => d.toISOString().slice(0, 10);
// 12:00 EAT on a Gregorian date
const eatNoon = (s: string) => new Date(`${s}T09:00:00Z`);

describe("Ethiopian calendar", () => {
  const known: Array<[string, [number, number, number]]> = [
    ["2024-09-11", [2017, 1, 1]], // Enkutatash 2017
    ["2023-09-12", [2016, 1, 1]], // after a 6-day Pagume
    ["2023-09-11", [2015, 13, 6]], // Pagume 6 (leap year 2015)
    ["2022-09-10", [2014, 13, 5]], // Pagume 5 (common year)
    ["2026-12-08", [2019, 3, 29]],
    ["2000-01-01", [1992, 4, 22]],
  ];

  it.each(known)("%s <-> %j", (g, [y, m, d]) => {
    const e = gregorianToEthiopian(eatNoon(g));
    expect([e.year, e.month, e.day]).toEqual([y, m, d]);
    expect(iso(ethiopianToGregorian(y, m, d))).toBe(g);
  });

  it("round-trips every day 2015-2035 (regression: EC->GC was 30 days early)", () => {
    for (let t = Date.UTC(2015, 0, 1, 9); t < Date.UTC(2035, 0, 1); t += 86_400_000) {
      const d = new Date(t);
      const e = gregorianToEthiopian(d);
      expect(iso(ethiopianToGregorian(e.year, e.month, e.day))).toBe(iso(d));
    }
  });

  it("uses the Ethiopian calendar day, not the server's UTC day", () => {
    // 22:30 UTC on 10 Sep 2024 is already 01:30 on 11 Sep in Addis Ababa = Meskerem 1.
    const e = gregorianToEthiopian(new Date("2024-09-10T22:30:00Z"));
    expect([e.month, e.day]).toEqual([1, 1]);
  });

  it("rejects Pagume 6 in a common year and month 14", () => {
    expect(() => ethiopianToGregorian(2014, 13, 6)).toThrow();
    expect(() => ethiopianToGregorian(2015, 14, 1)).toThrow();
    expect(() => ethiopianToGregorian(2015, 13, 6)).not.toThrow();
  });
});
