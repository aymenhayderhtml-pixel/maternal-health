import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { isRole, safeEqual, SESSION_COOKIE, SESSION_TTL_SECONDS, signSession } from "@/lib/auth/session";
import { burnPasswordCheck, verifyPassword } from "@/lib/auth/password";
import { homePathFor } from "@/lib/auth/permissions";

export const dynamic = "force-dynamic";

const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MINUTES = 15;
const BOOTSTRAP_USERNAME = "admin";
const INVALID = "Invalid username or password.";

export async function POST(request: Request) {
  let body: any;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  const username = String(body?.username || "").trim();
  const password = String(body?.password || "");
  if (!username || !password) {
    return NextResponse.json({ error: "Username and password are required." }, { status: 400 });
  }

  try {
    const user = await prisma.user.findFirst({
      where: { OR: [{ username }, { email: username }] },
    });

    let authenticated: { uid: number; username: string; role: string } | null = null;

    if (user) {
      if (!user.active) {
        await burnPasswordCheck(password);
        return NextResponse.json({ error: INVALID }, { status: 401 });
      }
      if (user.lockedUntil && user.lockedUntil > new Date()) {
        return NextResponse.json(
          { error: "Too many failed attempts. Try again in a few minutes." },
          { status: 429 }
        );
      }
      if (await verifyPassword(password, user.password)) {
        authenticated = { uid: user.id, username: user.username, role: user.role };
        if (user.failedLoginCount > 0 || user.lockedUntil) {
          await prisma.user.update({
            where: { id: user.id },
            data: { failedLoginCount: 0, lockedUntil: null },
          });
        }
      } else {
        const failures = user.failedLoginCount + 1;
        await prisma.user.update({
          where: { id: user.id },
          data: {
            failedLoginCount: failures >= MAX_FAILED_ATTEMPTS ? 0 : failures,
            lockedUntil:
              failures >= MAX_FAILED_ATTEMPTS
                ? new Date(Date.now() + LOCKOUT_MINUTES * 60 * 1000)
                : user.lockedUntil,
          },
        });
      }
    } else {
      // Bootstrap admin exists only while CLINICAL_ADMIN_PASSWORD is configured, and
      // only for the literal "admin" username when no database user claims it.
      const bootstrap = process.env.CLINICAL_ADMIN_PASSWORD;
      if (bootstrap && bootstrap.length >= 12 && username === BOOTSTRAP_USERNAME) {
        if (safeEqual(password, bootstrap)) {
          authenticated = { uid: 0, username: BOOTSTRAP_USERNAME, role: "ADMIN" };
        }
      } else {
        await burnPasswordCheck(password);
      }
    }

    if (!authenticated || !isRole(authenticated.role)) {
      return NextResponse.json({ error: INVALID }, { status: 401 });
    }

    const token = await signSession({
      uid: authenticated.uid,
      username: authenticated.username,
      role: authenticated.role,
    });
    const res = NextResponse.json({
      success: true,
      user: { username: authenticated.username, role: authenticated.role },
      redirectTo: homePathFor(authenticated.role),
    });
    res.cookies.set(SESSION_COOKIE, token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: SESSION_TTL_SECONDS,
    });
    return res;
  } catch (error) {
    console.error("Login failed:", error);
    return NextResponse.json({ error: "Login failed. Please try again." }, { status: 500 });
  }
}
