import crypto from "crypto";
import { describe, it, expect } from "vitest";
import { mapPaystackStatus, PaystackGateway, verifyPaystackSignature } from "../../src/modules/awards/payments/paystack";

// A throwaway key that only exists in this test. These tests never call Paystack.
const SECRET = "sk_test_unit_test_only";
const sign = (body: Buffer, key = SECRET) => crypto.createHmac("sha512", key).update(body).digest("hex");
const body = Buffer.from(JSON.stringify({ event: "charge.success", data: { reference: "MA26-ABCDEFGHJK" } }));

describe("verifyPaystackSignature", () => {
  it("accepts a correct signature", () => {
    expect(verifyPaystackSignature(SECRET, body, sign(body))).toBe(true);
  });

  it("rejects a signature made with another key (e.g. the WiFi account's)", () => {
    expect(verifyPaystackSignature(SECRET, body, sign(body, "sk_test_some_other_account"))).toBe(false);
  });

  it("rejects a tampered body", () => {
    const tampered = Buffer.from(body.toString().replace("ABCDEFGHJK", "ZZZZZZZZZZ"));
    expect(verifyPaystackSignature(SECRET, tampered, sign(body))).toBe(false);
  });

  it("rejects missing or garbage input without throwing", () => {
    expect(verifyPaystackSignature(SECRET, body, undefined)).toBe(false);
    expect(verifyPaystackSignature(SECRET, undefined, sign(body))).toBe(false);
    expect(verifyPaystackSignature(SECRET, body, "short")).toBe(false);
    expect(verifyPaystackSignature("", body, sign(body, ""))).toBe(false);
  });
});

describe("PaystackGateway.parseWebhook", () => {
  const gw = new PaystackGateway(SECRET);

  it("extracts event and reference from a signed body", () => {
    expect(gw.parseWebhook(body, { "x-paystack-signature": sign(body) })).toEqual({
      signatureValid: true,
      eventType: "charge.success",
      reference: "MA26-ABCDEFGHJK",
    });
  });

  it("gives nothing back for an unsigned body", () => {
    expect(gw.parseWebhook(body, {})).toEqual({ signatureValid: false, eventType: null, reference: null });
  });
});

describe("mapPaystackStatus", () => {
  it("maps Paystack statuses safely", () => {
    expect(mapPaystackStatus("success")).toBe("success");
    expect(mapPaystackStatus("failed")).toBe("failed");
    // Paystack says "abandoned" for every checkout that hasn't been paid YET
    expect(mapPaystackStatus("abandoned")).toBe("pending");
    expect(mapPaystackStatus("reversed")).toBe("failed");
    expect(mapPaystackStatus("ongoing")).toBe("pending");
    expect(mapPaystackStatus(undefined)).toBe("pending");
  });
});
