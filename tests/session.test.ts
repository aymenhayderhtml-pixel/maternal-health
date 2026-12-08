import { describe, expect, it } from "vitest";
import { safeEqual, signSession, verifySession } from "@/lib/auth/session";
import { canAccessPath, can } from "@/lib/auth/permissions";

const SECRET = "x".repeat(40);

describe("session tokens", () => {
  it("round-trips a signed session", async () => {
    const token = await signSession({ uid: 7, username: "abebe", role: "MIDWIFE" }, SECRET);
    expect(await verifySession(token, SECRET)).toMatchObject({ uid: 7, username: "abebe", role: "MIDWIFE" });
  });

  it("rejects the old bypass (any cookie containing a dot)", async () => {
    expect(await verifySession("x.y", SECRET)).toBeNull();
    const forged = Buffer.from(JSON.stringify({ uid: 0, username: "admin", role: "ADMIN", exp: 9e9 })).toString("base64url");
    expect(await verifySession(`${forged}.AAAA`, SECRET)).toBeNull();
  });

  it("rejects a tampered payload, wrong secret and expiry", async () => {
    const token = await signSession({ uid: 7, username: "abebe", role: "MIDWIFE" }, SECRET);
    const [, sig] = token.split(".");
    const elevated = Buffer.from(JSON.stringify({ uid: 7, username: "abebe", role: "ADMIN", iat: 1, exp: 9e9 })).toString("base64url");
    expect(await verifySession(`${elevated}.${sig}`, SECRET)).toBeNull();
    expect(await verifySession(token, "y".repeat(40))).toBeNull();
    expect(await verifySession(token, SECRET, new Date(Date.now() + 13 * 3600 * 1000))).toBeNull();
  });

  it("refuses to run without a strong SESSION_SECRET", async () => {
    delete process.env.SESSION_SECRET;
    await expect(signSession({ uid: 1, username: "a", role: "ADMIN" })).rejects.toThrow(/SESSION_SECRET/);
  });

  it("compares secrets in constant time semantics", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abcd")).toBe(false);
  });
});

describe("permissions", () => {
  it("keeps researchers on aggregate, de-identified views", () => {
    expect(canAccessPath("RESEARCHER", "/reports")).toBe(true);
    expect(canAccessPath("RESEARCHER", "/api/reports/export")).toBe(true);
    expect(canAccessPath("RESEARCHER", "/participants")).toBe(false);
    expect(canAccessPath("RESEARCHER", "/api/mothers")).toBe(false);
    expect(canAccessPath("RESEARCHER", "/")).toBe(false);
    expect(canAccessPath("MIDWIFE", "/participants")).toBe(true);
  });
  it("restricts withdrawal and template approval", () => {
    expect(can("MIDWIFE", "participant:withdraw")).toBe(false);
    expect(can("ADMIN", "participant:withdraw")).toBe(true);
    expect(can("MIDWIFE", "templates:approve")).toBe(false);
    expect(can("RESEARCHER", "clinical:read")).toBe(false);
  });
});
