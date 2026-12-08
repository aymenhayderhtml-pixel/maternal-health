import { addDays, hourEAT, startOfDayEAT } from "@/lib/time/eat";

/** Local (EAT) hours during which SMS may be sent: [start, end). */
export const SEND_WINDOWS: ReadonlyArray<readonly [number, number]> = [
  [8, 10],
  [19, 21],
];

const HOUR_MS = 60 * 60 * 1000;

/** True when `at` falls inside one of the EAT send windows. */
export function isInSendWindow(at: Date = new Date()): boolean {
  const hour = hourEAT(at);
  return SEND_WINDOWS.some(([start, end]) => hour >= start && hour < end);
}

/**
 * Returns `at` if it falls inside a send window, otherwise the start of the next
 * window. Pure EAT arithmetic: does not depend on the server's time zone.
 */
export function nextSendWindow(at: Date = new Date()): Date {
  if (isInSendWindow(at)) return at;
  const hour = hourEAT(at);
  const dayStart = startOfDayEAT(at);
  for (const [start] of SEND_WINDOWS) {
    if (hour < start) return new Date(dayStart.getTime() + start * HOUR_MS);
  }
  return new Date(addDays(dayStart, 1).getTime() + SEND_WINDOWS[0][0] * HOUR_MS);
}

/** Backwards-compatible name used elsewhere in the codebase. */
export const getNextSendWindow = nextSendWindow;
