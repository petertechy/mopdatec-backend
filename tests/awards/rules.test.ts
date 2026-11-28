import { describe, it, expect } from "vitest";
import {
  checkVoteCount,
  computeAmountKobo,
  decideCredit,
  generateReference,
  isVotingOpen,
  normalizeNigerianPhone,
} from "../../src/modules/awards/services/rules";
import type { VerifyResult } from "../../src/modules/awards/payments";

const CLOSES = new Date("2026-12-10T22:59:59Z");
const order = { reference: "MA26-ABCDEFGHJK", status: "pending", amountKobo: 500_000 };

function verified(over: Partial<VerifyResult> = {}): VerifyResult {
  return {
    status: "success",
    reference: order.reference,
    amountKobo: 500_000,
    currency: "NGN",
    gatewayTransactionId: "123",
    paidAt: new Date("2026-12-05T10:00:00Z"),
    raw: {},
    ...over,
  };
}

describe("decideCredit", () => {
  it("credits a verified, exact, on-time NGN payment", () => {
    expect(decideCredit(order, verified(), CLOSES)).toEqual({ action: "credit" });
  });

  it("never credits an order twice", () => {
    expect(decideCredit({ ...order, status: "paid" }, verified(), CLOSES)).toEqual({ action: "already_paid" });
  });

  it("flags underpayment and overpayment instead of counting them", () => {
    expect(decideCredit(order, verified({ amountKobo: 499_999 }), CLOSES)).toEqual({ action: "needs_review", reason: "amount_mismatch" });
    expect(decideCredit(order, verified({ amountKobo: 500_100 }), CLOSES)).toEqual({ action: "needs_review", reason: "amount_mismatch" });
    expect(decideCredit(order, verified({ amountKobo: null }), CLOSES)).toEqual({ action: "needs_review", reason: "amount_mismatch" });
  });

  it("flags a non-NGN currency", () => {
    expect(decideCredit(order, verified({ currency: "USD" }), CLOSES)).toEqual({ action: "needs_review", reason: "currency_mismatch" });
  });

  it("flags a gateway answer about a different reference", () => {
    expect(decideCredit(order, verified({ reference: "MA26-ZZZZZZZZZZ" }), CLOSES)).toEqual({
      action: "needs_review",
      reason: "gateway_reference_mismatch",
    });
  });

  it("flags payment made after voting closed", () => {
    expect(decideCredit(order, verified({ paidAt: new Date("2026-12-10T23:00:01Z") }), CLOSES)).toEqual({
      action: "needs_review",
      reason: "paid_after_voting_closed",
    });
  });

  it("uses 'now' when the gateway gives no paid-at time", () => {
    const after = new Date("2026-12-11T00:00:00Z");
    expect(decideCredit(order, verified({ paidAt: null }), CLOSES, after).action).toBe("needs_review");
    const before = new Date("2026-12-09T00:00:00Z");
    expect(decideCredit(order, verified({ paidAt: null }), CLOSES, before).action).toBe("credit");
  });

  it("waits on pending, fails on failed", () => {
    expect(decideCredit(order, verified({ status: "pending" }), CLOSES)).toEqual({ action: "wait" });
    expect(decideCredit(order, verified({ status: "failed" }), CLOSES)).toEqual({ action: "fail" });
  });

  it("lets a previously failed order be credited if the gateway now says success", () => {
    expect(decideCredit({ ...order, status: "failed" }, verified(), CLOSES)).toEqual({ action: "credit" });
  });

  it("never touches orders an admin owns", () => {
    for (const status of ["rejected", "needs_review", "awaiting_review"]) {
      expect(decideCredit({ ...order, status }, verified(), CLOSES).action).toBe("ignore");
    }
  });
});

describe("checkVoteCount / computeAmountKobo", () => {
  it("accepts whole numbers from 1 up to the cap", () => {
    expect(checkVoteCount(1, 10_000)).toEqual({ ok: true, votes: 1 });
    expect(checkVoteCount(10_000, 10_000)).toEqual({ ok: true, votes: 10_000 });
  });

  it("rejects zero, negatives, fractions, strings and anything over the cap", () => {
    for (const v of [0, -5, 2.5, "10", NaN, Infinity, 10_001, null, undefined]) {
      expect(checkVoteCount(v, 10_000).ok).toBe(false);
    }
  });

  it("computes ₦100 x votes in kobo", () => {
    expect(computeAmountKobo(1, 10_000)).toBe(10_000);
    expect(computeAmountKobo(50, 10_000)).toBe(500_000);
    expect(computeAmountKobo(10_000, 10_000)).toBe(100_000_000);
  });

  it("refuses unsafe amounts", () => {
    expect(() => computeAmountKobo(Number.MAX_SAFE_INTEGER, 10_000)).toThrow();
  });
});

describe("isVotingOpen", () => {
  const poll = { status: "open" as const, votingOpensAt: new Date("2026-11-29T23:00:00Z"), votingClosesAt: CLOSES };

  it("is open only inside the window and only when status is open", () => {
    expect(isVotingOpen(poll, new Date("2026-12-01T12:00:00Z"))).toBe(true);
    expect(isVotingOpen(poll, new Date("2026-11-29T22:59:59Z"))).toBe(false);
    expect(isVotingOpen(poll, new Date("2026-12-10T23:00:00Z"))).toBe(false);
    expect(isVotingOpen({ ...poll, status: "closed" }, new Date("2026-12-01T12:00:00Z"))).toBe(false);
    expect(isVotingOpen({ ...poll, status: "draft" }, new Date("2026-12-01T12:00:00Z"))).toBe(false);
  });
});

describe("generateReference", () => {
  it("has the expected shape and no confusable characters", () => {
    for (let i = 0; i < 200; i++) {
      expect(generateReference()).toMatch(/^MA26-[0-9A-HJKMNP-TV-Z]{10}$/);
    }
  });

  it("doesn't repeat", () => {
    const refs = new Set(Array.from({ length: 5_000 }, () => generateReference()));
    expect(refs.size).toBe(5_000);
  });
});

describe("normalizeNigerianPhone", () => {
  it("normalises the common ways people type a number", () => {
    expect(normalizeNigerianPhone("08031234567")).toBe("08031234567");
    expect(normalizeNigerianPhone("+2348031234567")).toBe("08031234567");
    expect(normalizeNigerianPhone("2348031234567")).toBe("08031234567");
    expect(normalizeNigerianPhone("0803 123 4567")).toBe("08031234567");
    expect(normalizeNigerianPhone("8031234567")).toBe("08031234567");
    expect(normalizeNigerianPhone("0906-191-4161")).toBe("09061914161");
  });

  it("rejects things that aren't Nigerian mobile numbers", () => {
    for (const p of ["12345", "0123456789", "01234567890", "080312345678", "abcdefghijk", ""]) {
      expect(normalizeNigerianPhone(p)).toBeNull();
    }
  });
});
