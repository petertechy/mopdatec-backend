import { describe, it, expect } from "vitest";
import { shouldWriteSnapshot, SNAPSHOT_HEARTBEAT_MS } from "../src/services/usageService";

describe("shouldWriteSnapshot", () => {
  it("writes the first reading, skips unchanged ones, writes changes and heartbeats", () => {
    const t = 1_000_000;
    expect(shouldWriteSnapshot("P1", "*1", 100, t)).toBe(true);
    expect(shouldWriteSnapshot("P1", "*1", 100, t + 20_000)).toBe(false);
    expect(shouldWriteSnapshot("P1", "*1", 150, t + 40_000)).toBe(true);
    expect(shouldWriteSnapshot("P1", "*1", 150, t + 40_000 + SNAPSHOT_HEARTBEAT_MS - 1)).toBe(false);
    expect(shouldWriteSnapshot("P1", "*1", 150, t + 40_000 + SNAPSHOT_HEARTBEAT_MS)).toBe(true);
  });

  it("tracks sessions and vouchers separately", () => {
    const t = 2_000_000;
    expect(shouldWriteSnapshot("P2", "*1", 5, t)).toBe(true);
    expect(shouldWriteSnapshot("P2", "*2", 5, t)).toBe(true);
    expect(shouldWriteSnapshot("P3", "*1", 5, t)).toBe(true);
  });
});
