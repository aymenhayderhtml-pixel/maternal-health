/**
 * Signed session tokens: base64url(JSON payload) + "." + base64url(HMAC-SHA256).
 *
 * Uses Web Crypto only, so the same code runs in the Edge middleware and in
 * Node.js route handlers / server components.
 */

export const SESSION_COOKIE = "mnh_session";
export const SESSION_TTL_SECONDS = 60 * 60 * 12;

export const ROLES = ["ADMIN", "MIDWIFE", "SUPERVISOR", "RESEARCHER"] as const;
export type Role = (typeof ROLES)[number];

export interface SessionPayload {
  /** User.id, or 0 for the bootstrap admin account. */
  uid: number;
  username: string;
  role: Role;
  /** Issued-at and expiry, seconds since epoch. */
  iat: number;
  exp: number;
}

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

const encoder = new TextEncoder();
const MIN_SECRET_LENGTH = 32;

export function getSessionSecret(): string {
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `SESSION_SECRET must be set to a random string of at least ${MIN_SECRET_LENGTH} characters.`
    );
  }
  return secret;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(input: string): Uint8Array<ArrayBuffer> {
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((input.length + 3) % 4);
  const binary = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

export async function signSession(
  data: Pick<SessionPayload, "uid" | "username" | "role">,
  secret: string = getSessionSecret(),
  now: Date = new Date()
): Promise<string> {
  const iat = Math.floor(now.getTime() / 1000);
  const payload: SessionPayload = { ...data, iat, exp: iat + SESSION_TTL_SECONDS };
  const body = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(body));
  return `${body}.${toBase64Url(new Uint8Array(sig))}`;
}

/**
 * Returns the payload only if the signature is valid, the token is unexpired and
 * the payload is well-formed. Never throws on attacker-controlled input.
 */
export async function verifySession(
  token: string | undefined | null,
  secret?: string,
  now: Date = new Date()
): Promise<SessionPayload | null> {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  try {
    const key = await hmacKey(secret ?? getSessionSecret());
    // crypto.subtle.verify is constant-time with respect to the signature.
    const ok = await crypto.subtle.verify(
      "HMAC",
      key,
      fromBase64Url(parts[1]),
      encoder.encode(parts[0])
    );
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[0])));
    if (
      typeof payload?.uid !== "number" ||
      typeof payload?.username !== "string" ||
      !isRole(payload?.role) ||
      typeof payload?.exp !== "number" ||
      payload.exp <= Math.floor(now.getTime() / 1000)
    ) {
      return null;
    }
    return payload as SessionPayload;
  } catch {
    return null;
  }
}

/** Constant-time string comparison for secrets (Edge- and Node-safe). */
export function safeEqual(a: string, b: string): boolean {
  const ab = encoder.encode(a);
  const bb = encoder.encode(b);
  let diff = ab.length ^ bb.length;
  const len = Math.max(ab.length, bb.length);
  for (let i = 0; i < len; i++) diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  return diff === 0;
}
