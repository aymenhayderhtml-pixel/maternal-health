import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { SESSION_COOKIE, verifySession } from "@/lib/auth/session";
import { canAccessPath, homePathFor } from "@/lib/auth/permissions";

const PUBLIC_PATHS = ["/login", "/api/auth/login", "/api/auth/logout", "/favicon.ico"];
// These endpoints authenticate themselves (CRON_SECRET / webhook secret + callback token).
const SELF_AUTHENTICATED_PREFIXES = ["/api/cron/", "/api/webhook/"];

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (
    PUBLIC_PATHS.includes(pathname) ||
    pathname.startsWith("/_next/") ||
    SELF_AUTHENTICATED_PREFIXES.some((prefix) => pathname.startsWith(prefix))
  ) {
    return NextResponse.next();
  }

  let session = null;
  try {
    session = await verifySession(request.cookies.get(SESSION_COOKIE)?.value);
  } catch (error) {
    // Missing/short SESSION_SECRET: fail closed rather than letting anyone in.
    console.error("Session verification unavailable:", error);
    return NextResponse.json({ error: "Server authentication is not configured." }, { status: 503 });
  }

  if (!session) {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json({ error: "Authentication required" }, { status: 401 });
    }
    const loginUrl = new URL("/login", request.url);
    const res = NextResponse.redirect(loginUrl);
    if (request.cookies.has(SESSION_COOKIE)) res.cookies.delete(SESSION_COOKIE);
    return res;
  }

  if (!canAccessPath(session.role, pathname)) {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json({ error: "You do not have permission to access this resource." }, { status: 403 });
    }
    return NextResponse.redirect(new URL(homePathFor(session.role), request.url));
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
