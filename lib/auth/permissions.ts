import type { Role } from "./session";

/**
 * Single source of truth for who may do what.
 *
 * RESEARCHER is deliberately limited to de-identified aggregate views and exports:
 * no names, phone numbers or per-mother message content.
 */
export const PERMISSIONS = {
  /** Read identifiable participant data (names, phones, timelines, SMS content). */
  "clinical:read": ["ADMIN", "MIDWIFE", "SUPERVISOR"],
  /** Enrol, record visits/deliveries/losses, opt-outs, phone changes, manual SMS. */
  "clinical:write": ["ADMIN", "MIDWIFE", "SUPERVISOR"],
  /** Withdraw a participant from the study (soft delete). */
  "participant:withdraw": ["ADMIN"],
  /** Draft templates and submit them for review. */
  "templates:author": ["ADMIN", "SUPERVISOR"],
  /** Approve or retire templates. */
  "templates:approve": ["ADMIN", "SUPERVISOR"],
  /** Run the scheduler manually from the UI. */
  "scheduler:run": ["ADMIN", "SUPERVISOR"],
  /** Aggregate dashboards, reports and de-identified exports. */
  "reports:read": ["ADMIN", "SUPERVISOR", "RESEARCHER"],
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof PERMISSIONS;

export function can(role: Role, permission: Permission): boolean {
  return (PERMISSIONS[permission] as readonly Role[]).includes(role);
}

/**
 * Page prefixes a role may open. Used by middleware so server components that
 * read PII directly from Prisma are never rendered for RESEARCHER sessions.
 */
const RESEARCHER_PAGE_PREFIXES = ["/reports", "/dashboard"];
const RESEARCHER_API_PREFIXES = ["/api/reports/", "/api/auth/"];

export function canAccessPath(role: Role, pathname: string): boolean {
  if (role !== "RESEARCHER") return true;
  if (pathname.startsWith("/api/")) {
    return RESEARCHER_API_PREFIXES.some((p) => pathname.startsWith(p));
  }
  return RESEARCHER_PAGE_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

export function homePathFor(role: Role): string {
  return role === "RESEARCHER" ? "/reports" : "/";
}
