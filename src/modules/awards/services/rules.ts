import crypto from "crypto";
import type { VerifyResult } from "../payments";

/**
 * Pure rules with no database or network access, so the money decisions
 * can be unit-tested exhaustively (tests/awards/rules.test.ts).
 */

export interface PollWindow {
  status: "draft" | "open" | "closed";
  votingOpensAt: Date;
  votingClosesAt: Date;
}

export function isVotingOpen(poll: PollWindow, now: Date = new Date()): boolean {
  return poll.status === "open" && now >= poll.votingOpensAt && now <= poll.votingClosesAt;
}

export type VoteCountCheck = { ok: true; votes: number } | { ok: false; error: string };

export function checkVoteCount(votes: unknown, maxVotesPerOrder: number): VoteCountCheck {
  if (typeof votes !== "number" || !Number.isInteger(votes)) {
    return { ok: false, error: "Number of votes must be a whole number" };
  }
  if (votes < 1) return { ok: false, error: "You need to buy at least 1 vote" };
  if (votes > maxVotesPerOrder) {
    return { ok: false, error: `You can buy up to ${maxVotesPerOrder.toLocaleString("en-NG")} votes in one payment` };
  }
  return { ok: true, votes };
}

/** Throws rather than silently overflowing. Amounts must stay exact integers in kobo. */
export function computeAmountKobo(votes: number, unitPriceKobo: number): number {
  const amount = votes * unitPriceKobo;
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error("Invalid order amount");
  }
  return amount;
}

// Crockford base32 (no I, L, O, U), so a reference read out over the phone
// or typed from a screenshot can't be confused (0 vs O, 1 vs I or L).
const REF_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** e.g. "MA26-7K3QX9PDRT". 50 random bits, plenty for a short event. */
export function generateReference(prefix = "MA26"): string {
  const bytes = crypto.randomBytes(10);
  let out = "";
  for (let i = 0; i < 10; i++) out += REF_ALPHABET[bytes[i] % 32];
  return `${prefix}-${out}`;
}

/**
 * Normalises a Nigerian mobile number to 0XXXXXXXXXX (11 digits). Accepts
 * 080..., +23480..., 23480..., and spaces or dashes. Returns null if it
 * isn't a plausible Nigerian mobile number.
 */
export function normalizeNigerianPhone(input: string): string | null {
  const digits = input.replace(/[\s\-().]/g, "").replace(/^\+/, "");
  let local: string;
  if (/^234\d{10}$/.test(digits)) local = "0" + digits.slice(3);
  else if (/^0\d{10}$/.test(digits)) local = digits;
  else if (/^[789]\d{9}$/.test(digits)) local = "0" + digits;
  else return null;
  // Nigerian mobile prefixes all start 07, 08 or 09
  return /^0[789]\d{9}$/.test(local) ? local : null;
}

export interface CreditableOrder {
  reference: string;
  status: string;
  amountKobo: number;
}

export type CreditDecision =
  | { action: "already_paid" }
  | { action: "credit" }
  | { action: "fail" }
  | { action: "wait" }
  | { action: "ignore"; reason: string }
  | { action: "needs_review"; reason: string };

/**
 * Decides what to do with an order after asking the gateway's verify API
 * about it. The only path that credits votes for gateway payments runs
 * through here.
 *
 * Credits only when ALL of these hold:
 *  - the gateway answered about this exact reference
 *  - it says success
 *  - the amount paid equals our server-computed amount, to the kobo
 *  - the currency is NGN
 *  - the payment happened before voting closed
 * Anything that looks like money was taken but doesn't add up goes to
 * 'needs_review' for an admin. It is never silently counted, and never
 * silently dropped.
 */
export function decideCredit(
  order: CreditableOrder,
  verify: VerifyResult,
  votingClosesAt: Date,
  now: Date = new Date(),
): CreditDecision {
  if (order.status === "paid") return { action: "already_paid" };
  // Only orders that are still waiting on the gateway can be credited here.
  // 'failed' is included because a gateway can report failed and then
  // success for a retried charge on the same reference. 'rejected' and
  // 'needs_review' are admin territory and never change automatically.
  if (order.status !== "pending" && order.status !== "failed") {
    return { action: "ignore", reason: `order is ${order.status}` };
  }

  if (verify.reference !== order.reference) {
    return { action: "needs_review", reason: "gateway_reference_mismatch" };
  }

  if (verify.status === "pending") return { action: "wait" };
  if (verify.status === "failed") {
    return order.status === "pending" ? { action: "fail" } : { action: "ignore", reason: "already failed" };
  }

  // verify.status === "success": real money has moved from here on
  if (verify.currency !== "NGN") {
    return { action: "needs_review", reason: "currency_mismatch" };
  }
  if (verify.amountKobo === null || verify.amountKobo !== order.amountKobo) {
    return { action: "needs_review", reason: "amount_mismatch" };
  }
  const paidAt = verify.paidAt ?? now;
  if (paidAt > votingClosesAt) {
    return { action: "needs_review", reason: "paid_after_voting_closed" };
  }
  return { action: "credit" };
}

// ---------------------------------------------------------------------------
// Bank transfer: receipts and admin review
// ---------------------------------------------------------------------------

export const MAX_RECEIPT_BYTES = 5 * 1024 * 1024;

export type ReceiptMime = "image/jpeg" | "image/png" | "image/webp" | "application/pdf";

/**
 * Works out the file type from its first bytes ("magic numbers"), never from
 * the Content-Type the browser claims, so a script or HTML file renamed to
 * .jpg is refused. Returns null for anything that isn't an accepted type.
 */
export function detectReceiptType(buf: Buffer): ReceiptMime | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (buf.subarray(0, 5).toString("ascii") === "%PDF-") return "application/pdf";
  return null;
}

/** Orders that a voter can still attach a receipt to. */
export function canAttachReceipt(order: { method: string; status: string }): boolean {
  return order.method === "bank_transfer" && (order.status === "pending" || order.status === "awaiting_review");
}

export type ReviewCheck = { ok: true } | { ok: false; error: string; httpStatus: number };

/**
 * Whether an admin may approve or reject this order. Only bank transfers
 * are reviewed by hand. Card payments are decided by the gateway's verify
 * API, never by a person.
 */
export function checkReview(order: { method: string; status: string }, action: "approve" | "reject"): ReviewCheck {
  if (order.method !== "bank_transfer") {
    return { ok: false, error: "Only bank-transfer orders are approved by hand", httpStatus: 400 };
  }
  if (order.status === "paid") return { ok: false, error: "This order is already approved and its votes are counted", httpStatus: 409 };
  if (order.status === "rejected") return { ok: false, error: "This order was already rejected", httpStatus: 409 };
  if (order.status !== "awaiting_review" && order.status !== "pending") {
    return { ok: false, error: `Can't ${action} an order that is ${order.status}`, httpStatus: 409 };
  }
  return { ok: true };
}

/** Bank alert references look like "000013251128093512345678901234" or "FT2513...". Kept loose but sane. */
export function normalizeBankReference(input: string): string | null {
  const ref = input.trim().replace(/\s+/g, "");
  return /^[A-Za-z0-9\-/_.]{6,64}$/.test(ref) ? ref : null;
}
