import crypto from "crypto";
import {
  GatewayNotConfiguredError,
  InitializeInput,
  InitializeResult,
  ParsedWebhook,
  PaymentGateway,
  VerifyResult,
} from "./types";

const PAYSTACK_BASE = "https://api.paystack.co";
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * Constant-time signature check: HMAC-SHA512 of the exact raw request bytes,
 * keyed with the secret key, compared against the x-paystack-signature
 * header. Unlike the WiFi payments' `===`, this uses timingSafeEqual, so
 * the comparison time doesn't leak how much of a forged signature was right.
 */
export function verifyPaystackSignature(
  secretKey: string,
  rawBody: Buffer | undefined,
  signature: string | undefined,
): boolean {
  if (!secretKey || !rawBody || !signature) return false;
  const expected = crypto.createHmac("sha512", secretKey).update(rawBody).digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Maps Paystack's transaction status onto ours. Anything unrecognised stays
 * 'pending' (we just check again later).
 *
 * 'abandoned' is deliberately NOT final. Paystack reports every freshly
 * initialised checkout as 'abandoned' until the voter actually pays, so
 * treating it as failed would mark orders failed while voters are still
 * typing their card details (confirmed against the live test API). Orders
 * that really are abandoned are closed off by orderService's reconciler
 * after 24 hours.
 */
export function mapPaystackStatus(status: unknown): VerifyResult["status"] {
  switch (status) {
    case "success":
      return "success";
    case "failed":
    case "reversed":
      return "failed";
    default:
      // 'abandoned', 'ongoing', 'pending', 'processing', 'queued', or anything new
      return "pending";
  }
}

export class PaystackGateway implements PaymentGateway {
  readonly name = "paystack";

  constructor(private readonly secretKey: string) {}

  private assertConfigured() {
    if (!this.secretKey) {
      throw new GatewayNotConfiguredError(
        "Online card payments aren't configured. Set AWARDS_PAYSTACK_SECRET_KEY in the backend .env",
      );
    }
  }

  private async call(path: string, init: RequestInit = {}): Promise<{ ok: boolean; status: number; body: any }> {
    const res = await fetch(`${PAYSTACK_BASE}${path}`, {
      ...init,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${this.secretKey}`,
        "Content-Type": "application/json",
        ...(init.headers || {}),
      },
    });
    const body: any = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, body };
  }

  async initialize(input: InitializeInput): Promise<InitializeResult> {
    this.assertConfigured();
    const { ok, body } = await this.call("/transaction/initialize", {
      method: "POST",
      body: JSON.stringify({
        reference: input.reference,
        amount: input.amountKobo, // Paystack takes NGN amounts in kobo
        currency: "NGN",
        email: input.email,
        callback_url: input.callbackUrl,
        metadata: input.metadata,
      }),
    });
    if (!ok || !body?.status || !body?.data?.authorization_url) {
      throw new Error(body?.message || "Could not start the payment with Paystack");
    }
    return { authorizationUrl: body.data.authorization_url };
  }

  async verify(reference: string): Promise<VerifyResult> {
    this.assertConfigured();
    const { ok, status, body } = await this.call(`/transaction/verify/${encodeURIComponent(reference)}`);

    // Paystack answers 400 or 404 for a reference it has never seen (the voter
    // never reached its checkout page). That's "not paid yet", not an error.
    if (!ok || !body?.status || !body?.data) {
      if (status === 400 || status === 404) {
        return { status: "pending", reference, amountKobo: null, currency: null, gatewayTransactionId: null, paidAt: null, raw: body };
      }
      throw new Error(body?.message || `Paystack verify failed (HTTP ${status})`);
    }

    const d = body.data;
    return {
      status: mapPaystackStatus(d.status),
      reference: typeof d.reference === "string" ? d.reference : reference,
      amountKobo: d.amount != null ? Number(d.amount) : null,
      currency: typeof d.currency === "string" ? d.currency : null,
      gatewayTransactionId: d.id != null ? String(d.id) : null,
      paidAt: d.paid_at ? new Date(d.paid_at) : d.paidAt ? new Date(d.paidAt) : null,
      raw: body,
    };
  }

  parseWebhook(rawBody: Buffer | undefined, headers: Record<string, string | string[] | undefined>): ParsedWebhook {
    const sigHeader = headers["x-paystack-signature"];
    const signature = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader;
    const signatureValid = verifyPaystackSignature(this.secretKey, rawBody, signature);
    if (!signatureValid || !rawBody) {
      return { signatureValid: false, eventType: null, reference: null };
    }
    try {
      const event = JSON.parse(rawBody.toString("utf8"));
      return {
        signatureValid: true,
        eventType: typeof event?.event === "string" ? event.event : null,
        reference: typeof event?.data?.reference === "string" ? event.data.reference : null,
      };
    } catch {
      return { signatureValid: true, eventType: null, reference: null };
    }
  }
}
