import { describe, it, expect } from "vitest";
import type { Request } from "express";
import { clientIp } from "../../src/modules/awards/http";

function req(remoteAddress: string, xff?: string): Request {
  return { socket: { remoteAddress }, headers: xff ? { "x-forwarded-for": xff } : {} } as unknown as Request;
}

describe("clientIp", () => {
  it("uses the last X-Forwarded-For entry (the one Caddy added) behind the local proxy", () => {
    expect(clientIp(req("127.0.0.1", "102.89.1.1"))).toBe("102.89.1.1");
    expect(clientIp(req("::1", "6.6.6.6, 102.89.1.1"))).toBe("102.89.1.1");
  });

  it("ignores X-Forwarded-For from a direct (non-proxy) connection, where it could be forged", () => {
    expect(clientIp(req("41.58.2.2", "1.2.3.4"))).toBe("41.58.2.2");
  });

  it("falls back to the socket address", () => {
    expect(clientIp(req("127.0.0.1"))).toBe("127.0.0.1");
  });
});
