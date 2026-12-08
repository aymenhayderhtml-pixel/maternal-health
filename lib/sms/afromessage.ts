/**
 * AfroMessage SMS Gateway Client.
 * Routes automated maternal & newborn SMS across Ethio Telecom & Safaricom Ethiopia.
 */

export interface SmsSendResult {
  successful: boolean;
  gatewayMessageId: string;
  status: "submitted" | "failed";
  errorMessage?: string;
  /** True when the failure is permanent (bad config / rejected request) and retrying is pointless. */
  permanent?: boolean;
  sandbox: boolean;
  rawPayload: Record<string, unknown>;
}

export type SmsMode = "live" | "sandbox" | "disabled";

const isProduction = () => process.env.VERCEL_ENV === "production" || process.env.NODE_ENV === "production";

/**
 * live:     SMS_LIVE=1
 * sandbox:  SMS_SANDBOX=1, or any non-production environment (fake success, no SMS)
 * disabled: production without either flag. Nothing is sent and nothing is marked
 *           as sent, so a missing env var can no longer silently fake deliveries.
 */
export function smsMode(): SmsMode {
  if (process.env.SMS_LIVE === "1") return "live";
  if (process.env.SMS_SANDBOX === "1" || !isProduction()) return "sandbox";
  return "disabled";
}

function config() {
  return {
    baseUrl: process.env.AFROMESSAGE_BASE_URL || "https://api.afromessage.com/api",
    token: process.env.AFROMESSAGE_TOKEN || process.env.AFROMESSAGE_API_KEY || "",
    identifierId: process.env.AFROMESSAGE_IDENTIFIER_ID || process.env.AFROMESSAGE_SENDER_ID || "",
    senderName: process.env.AFROMESSAGE_SENDER_NAME || "",
    callbackBase: process.env.CALLBACK_BASE_URL || "",
    timeoutMs: Number(process.env.AFROMESSAGE_TIMEOUT_MS || 10000),
  };
}

export function callbackUrlFor(callbackToken: string): string | undefined {
  const { callbackBase } = config();
  if (!callbackBase) return undefined;
  return `${callbackBase.replace(/\/$/, "")}/api/webhook/afromessage/callback?token=${encodeURIComponent(callbackToken)}`;
}

/**
 * Sends one SMS. `toE164` must already be normalised (+2519/+2517...).
 * `callbackToken` is required so every delivery report can be authenticated.
 */
export async function sendSms(toE164: string, message: string, callbackToken: string): Promise<SmsSendResult> {
  const mode = smsMode();

  if (mode === "disabled") {
    return {
      successful: false,
      gatewayMessageId: "",
      status: "failed",
      permanent: false,
      sandbox: false,
      errorMessage: "SMS sending is disabled: set SMS_LIVE=1 (or SMS_SANDBOX=1 for a test deployment).",
      rawPayload: {},
    };
  }

  if (mode === "sandbox") {
    return {
      successful: true,
      gatewayMessageId: `sandbox_${callbackToken.slice(0, 12)}`,
      status: "submitted",
      sandbox: true,
      // Never store message content or phone numbers in delivery logs.
      rawPayload: { mode: "sandbox" },
    };
  }

  const cfg = config();
  if (!cfg.token) {
    return {
      successful: false,
      gatewayMessageId: "",
      status: "failed",
      permanent: true,
      sandbox: false,
      errorMessage: "AFROMESSAGE_TOKEN is missing in environment configuration.",
      rawPayload: {},
    };
  }

  const payload: Record<string, unknown> = { to: toE164, message };
  if (cfg.identifierId) payload.from = cfg.identifierId;
  if (cfg.senderName) payload.sender = cfg.senderName;
  const callback = callbackUrlFor(callbackToken);
  if (callback) payload.callback = callback;

  try {
    const res = await fetch(`${cfg.baseUrl.replace(/\/$/, "")}/send`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });

    const data = (await res.json().catch(() => ({}))) as Record<string, any>;
    const safeLog = { httpStatus: res.status, acknowledge: data.acknowledge, status: data.status, id: data.response?.id ?? data.id };

    if (res.ok && (data.acknowledge === "success" || data.status === "success")) {
      const msgId = data.response?.message_id || data.response?.id || data.id;
      return {
        successful: true,
        gatewayMessageId: msgId ? String(msgId) : "",
        status: "submitted",
        sandbox: false,
        rawPayload: safeLog,
      };
    }

    return {
      successful: false,
      gatewayMessageId: "",
      status: "failed",
      // 4xx other than 429 are request/config problems; retrying will not help.
      permanent: res.status >= 400 && res.status < 500 && res.status !== 429,
      sandbox: false,
      errorMessage: String(data.response?.errors?.[0] || data.message || data.error || `HTTP ${res.status}`),
      rawPayload: safeLog,
    };
  } catch (error) {
    const errMessage = error instanceof Error ? error.message : "Unknown gateway connection error";
    return {
      successful: false,
      gatewayMessageId: "",
      status: "failed",
      sandbox: false,
      errorMessage: errMessage,
      rawPayload: { exception: errMessage },
    };
  }
}
