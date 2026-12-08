import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { isRole, SESSION_COOKIE, SessionPayload, verifySession } from "./session";
import { can, Permission } from "./permissions";

export interface Actor {
  uid: number;
  username: string;
  role: SessionPayload["role"];
}

export class AuthError extends Error {
  constructor(public status: 401 | 403, message: string) {
    super(message);
    this.name = "AuthError";
  }
}

/**
 * Resolves the current user from the signed cookie and re-reads the account from
 * the database, so deleting a user or changing their role takes effect
 * immediately instead of when the 12-hour cookie expires.
 */
export async function getActor(): Promise<Actor | null> {
  const store = await cookies();
  const session = await verifySession(store.get(SESSION_COOKIE)?.value);
  if (!session) return null;

  if (session.uid === 0) {
    // Bootstrap admin: only valid while CLINICAL_ADMIN_PASSWORD is configured.
    if (!process.env.CLINICAL_ADMIN_PASSWORD) return null;
    return { uid: 0, username: session.username, role: "ADMIN" };
  }

  const user = await prisma.user.findUnique({
    where: { id: session.uid },
    select: { id: true, username: true, role: true, active: true },
  });
  if (!user || !user.active || !isRole(user.role)) return null;
  return { uid: user.id, username: user.username, role: user.role };
}

export async function requirePermission(permission: Permission): Promise<Actor> {
  const actor = await getActor();
  if (!actor) throw new AuthError(401, "Authentication required");
  if (!can(actor.role, permission)) throw new AuthError(403, "You do not have permission to do this.");
  return actor;
}

/** Human-readable attribution stored in recordedBy / audit columns. */
export function actorLabel(actor: Actor): string {
  return actor.uid === 0 ? `${actor.username} (bootstrap)` : `${actor.username}#${actor.uid}`;
}

export function authErrorResponse(error: unknown): NextResponse | null {
  if (error instanceof AuthError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  return null;
}
