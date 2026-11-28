import { describe, it, expect } from "vitest";
import { canAttachReceipt, checkReview, detectReceiptType, normalizeBankReference } from "../../src/modules/awards/services/rules";

const pad = (b: number[]) => Buffer.concat([Buffer.from(b), Buffer.alloc(16)]);

describe("detectReceiptType (by file bytes, not by claimed type)", () => {
  it("recognises JPEG, PNG, WebP and PDF", () => {
    expect(detectReceiptType(pad([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(detectReceiptType(pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
    expect(detectReceiptType(Buffer.concat([Buffer.from("RIFF"), Buffer.from([0, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(8)]))).toBe("image/webp");
    expect(detectReceiptType(Buffer.from("%PDF-1.7\n%âãÏÓ\n1 0 obj"))).toBe("application/pdf");
  });

  it("refuses HTML, scripts, SVG and other files dressed up as receipts", () => {
    for (const s of ["<html><script>alert(1)</script>", "<svg onload=alert(1)>    ", "#!/bin/sh\nrm -rf /    ", "GIF89a............", "PK\u0003\u0004zipfile....."]) {
      expect(detectReceiptType(Buffer.from(s))).toBeNull();
    }
    expect(detectReceiptType(Buffer.alloc(3))).toBeNull();
  });
});

describe("canAttachReceipt", () => {
  it("only bank transfers that are still open", () => {
    expect(canAttachReceipt({ method: "bank_transfer", status: "pending" })).toBe(true);
    expect(canAttachReceipt({ method: "bank_transfer", status: "awaiting_review" })).toBe(true);
    expect(canAttachReceipt({ method: "bank_transfer", status: "paid" })).toBe(false);
    expect(canAttachReceipt({ method: "bank_transfer", status: "rejected" })).toBe(false);
    expect(canAttachReceipt({ method: "gateway", status: "pending" })).toBe(false);
  });
});

describe("checkReview", () => {
  it("allows approving or rejecting open bank transfers", () => {
    expect(checkReview({ method: "bank_transfer", status: "awaiting_review" }, "approve").ok).toBe(true);
    expect(checkReview({ method: "bank_transfer", status: "pending" }, "reject").ok).toBe(true);
  });
  it("never lets a person approve a card payment (only the gateway can)", () => {
    expect(checkReview({ method: "gateway", status: "needs_review" }, "approve").ok).toBe(false);
  });
  it("never double-approves or revives a rejected order", () => {
    expect(checkReview({ method: "bank_transfer", status: "paid" }, "approve").ok).toBe(false);
    expect(checkReview({ method: "bank_transfer", status: "rejected" }, "approve").ok).toBe(false);
  });
});

describe("normalizeBankReference", () => {
  it("accepts typical bank alert references and strips spaces", () => {
    expect(normalizeBankReference(" 000013 2511 2809 3512 ")).toBe("000013251128093512");
    expect(normalizeBankReference("FT25332ABC12")).toBe("FT25332ABC12");
  });
  it("rejects junk", () => {
    for (const r of ["", "123", "drop table;", "<script>"]) expect(normalizeBankReference(r)).toBeNull();
  });
});
