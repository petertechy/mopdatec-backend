/**
 * The contract every payment gateway adapter implements (Paystack today;
 * Korapay or Flutterwave later). Nothing outside payments/ knows which
 * gateway is in use, so switching gateways means adding an adapter and
 * changing AWARDS_PAYMENT_GATEWAY. No order or vote code changes.
 *
 * Amounts are always in kobo.
 */

export interface InitializeInput {
  /** Our own order reference. The gateway is told to use it as its transaction reference. */
  reference: string;
  amountKobo: number;
  email: string;
  callbackUrl: string;
  metadata?: Record<string, unknown>;
}

export interface InitializeResult {
  /** The gateway's hosted checkout page to send the voter to. */
  authorizationUrl: string;
}

export type VerifiedStatus = "success" | "failed" | "pending";

export interface VerifyResult {
  status: VerifiedStatus;
  /** Echoed back so callers can confirm the gateway answered about the right transaction. */
  reference: string;
  amountKobo: number | null;
  currency: string | null;
  gatewayTransactionId: string | null;
  /** When the gateway says the payment happened. */
  paidAt: Date | null;
  /** The gateway's full response, kept in awards_payment_events for disputes. */
  raw: unknown;
}

export interface ParsedWebhook {
  /** False means the request didn't come from the gateway. Reject it. */
  signatureValid: boolean;
  eventType: string | null;
  reference: string | null;
}

export interface PaymentGateway {
  readonly name: string;
  initialize(input: InitializeInput): Promise<InitializeResult>;
  /**
   * Asks the gateway's own API about a transaction. This is the only source
   * of truth for "was this paid?". Webhook bodies are only a hint to call
   * this, never trusted on their own.
   */
  verify(reference: string): Promise<VerifyResult>;
  /** Checks the webhook signature over the exact raw bytes and pulls out the reference. */
  parseWebhook(rawBody: Buffer | undefined, headers: Record<string, string | string[] | undefined>): ParsedWebhook;
}

export class GatewayNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GatewayNotConfiguredError";
  }
}
