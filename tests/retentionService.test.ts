import { describe, it, expect } from "vitest";
import { msUntilNextRun } from "../src/services/retentionService";

describe("msUntilNextRun", () => {
  it("waits until 02:00 UTC later the same day", () => {
    expect(msUntilNextRun(new Date("2026-12-08T01:00:00Z"))).toBe(60 * 60 * 1000);
  });
  it("rolls over to the next day once 02:00 UTC has passed", () => {
    expect(msUntilNextRun(new Date("2026-12-08T13:00:00Z"))).toBe(13 * 60 * 60 * 1000);
    expect(msUntilNextRun(new Date("2026-12-08T02:00:00Z"))).toBe(24 * 60 * 60 * 1000);
  });
});
