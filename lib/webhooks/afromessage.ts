import { safeEqual } from "@/lib/auth/session";
import type { OutboxStatus } from "@/lib/domain/stateMachines";

/** Reads a webhook body whether AfroMessage posts JSON or form-encoded data. */
export async function readWebhookBody(request: Request): Promise<Record<string, unknown>> {
  const type = request.headers.get("content-type") ?? "";
  try {
    if (type.includes("application/json")) return ((await request.json()) ?? {}) as Record<string, unknown>;
    const text = await request.text();
    if (!text) return {};
    if (text.trim().startsWith("{")) return JSON.parse(text);
    return Object.fromEntries(new URLSearchParams(text));
  } catch {
    return {};
  }
}

/** Maps a gateway delivery status to our outbox status, or null if unrecognised. */
export function mapDeliveryStatus(raw: string): OutboxStatus | null {
  const s = raw.toLowerCase();
  if (s.includes("undeliver") || s.includes("fail") || s.includes("reject") || s.includes("expire")) return "failed";
  if (s.includes("deliver")) return "delivered";
  if (s === "sent" || s.includes("submit") || s.includes("sent")) return "sent";
  return null;
}

const STOP_KEYWORDS = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "QUIT", "CANCEL", "አቁም", "ይቁም"]);

/** True only when the whole message is an opt-out keyword (ignores case and punctuation). */
export function isStopKeyword(message: string): boolean {
  const normalized = message
    .normalize("NFC")
    .toUpperCase()
    .replace(/[\s.,!?;:'"()\-።፣፤]+/g, "");
  return STOP_KEYWORDS.has(normalized);
}

/**
 * Inbound SMS webhooks carry no per-message token, so they are authenticated
 * with a shared secret in the configured URL (?secret=) or a header.
 */
export function inboundSecretValid(request: Request): "ok" | "unconfigured" | "invalid" {
  const expected = process.env.AFROMESSAGE_WEBHOOK_SECRET;
  if (!expected || expected.length < 16) return "unconfigured";
  const url = new URL(request.url);
  const provided = request.headers.get("x-webhook-secret") ?? url.searchParams.get("secret") ?? "";
  return safeEqual(provided, expected) ? "ok" : "invalid";
}
