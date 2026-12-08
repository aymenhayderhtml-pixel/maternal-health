import { NextResponse } from "next/server";
import { z, ZodError, ZodTypeAny } from "zod";
import { AuthError } from "@/lib/auth/guard";
import { DomainError } from "@/lib/domain/stateMachines";

/**
 * Converts known errors into JSON responses. Unknown errors are logged and
 * returned as a generic 500 so database / Prisma internals never reach clients.
 */
export function handleRouteError(error: unknown, context: string): NextResponse {
  if (error instanceof AuthError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  if (error instanceof DomainError) {
    return NextResponse.json({ error: error.message }, { status: error.statusCode });
  }
  if (error instanceof ZodError) {
    const first = error.issues[0];
    return NextResponse.json(
      { error: first ? `${first.path.join(".") || "body"}: ${first.message}` : "Invalid request." },
      { status: 400 }
    );
  }
  console.error(`${context} failed:`, error);
  return NextResponse.json({ error: "Something went wrong. Please try again." }, { status: 500 });
}

export async function parseBody<S extends ZodTypeAny>(request: Request, schema: S): Promise<z.output<S>> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    throw new DomainError("Request body must be valid JSON.", 400);
  }
  return schema.parse(raw);
}
