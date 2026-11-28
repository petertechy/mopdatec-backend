import { describe, it, expect } from "vitest";
import { checkVotingWindow, cleanText, csvCell, slugify, toCsv, uniqueSlug } from "../../src/modules/awards/services/contentRules";

describe("slugify", () => {
  it("matches the SQL seed's rule", () => {
    expect(slugify("Adex Swag", "Man of the Year")).toBe("adex-swag-man-of-the-year");
    expect(slugify("T.Zamani", "Icon of the Year")).toBe("t-zamani-icon-of-the-year");
    expect(slugify("Seba 05")).toBe("seba-05");
    expect(slugify("  Engr. Habeeb!! ")).toBe("engr-habeeb");
  });
  it("strips accents and caps length without a trailing dash", () => {
    expect(slugify("Adébáyọ̀")).toBe("adebayo");
    const long = slugify("a".repeat(79) + " b");
    expect(long.length).toBeLessThanOrEqual(80);
    expect(long.endsWith("-")).toBe(false);
  });
});

describe("uniqueSlug", () => {
  it("adds -2, -3 and so on when a slug is taken", () => {
    expect(uniqueSlug("eazylife", new Set())).toBe("eazylife");
    expect(uniqueSlug("eazylife", new Set(["eazylife"]))).toBe("eazylife-2");
    expect(uniqueSlug("eazylife", new Set(["eazylife", "eazylife-2"]))).toBe("eazylife-3");
  });
});

describe("csvCell: spreadsheet formula injection", () => {
  it("defuses cells that a spreadsheet would run as formulas", () => {
    expect(csvCell("=HYPERLINK(\"http://evil\",\"click\")")).toBe(`"'=HYPERLINK(""http://evil"",""click"")"`);
    expect(csvCell("+2348031234567")).toBe("'+2348031234567");
    expect(csvCell("-1+1")).toBe("'-1+1");
    expect(csvCell("@SUM(A1)")).toBe("'@SUM(A1)");
  });
  it("quotes commas, quotes and newlines, and leaves normal text alone", () => {
    expect(csvCell("Adex Complex, Community Zone")).toBe('"Adex Complex, Community Zone"');
    expect(csvCell('He said "vote"')).toBe('"He said ""vote"""');
    expect(csvCell("line1\nline2")).toBe('"line1\nline2"');
    expect(csvCell("EazyLife")).toBe("EazyLife");
    expect(csvCell(null)).toBe("");
    expect(csvCell(42)).toBe("42");
  });
  it("toCsv starts with a BOM so Excel shows ₦ correctly", () => {
    const csv = toCsv(["A", "B"], [["₦100", "x"]]);
    expect(csv.startsWith("﻿A,B\r\n")).toBe(true);
    expect(csv).toContain("₦100,x");
  });
});

describe("checkVotingWindow", () => {
  it("requires closing after opening", () => {
    expect(checkVotingWindow(new Date("2026-11-30"), new Date("2026-12-10")).ok).toBe(true);
    expect(checkVotingWindow(new Date("2026-12-10"), new Date("2026-11-30")).ok).toBe(false);
    expect(checkVotingWindow(new Date("2026-12-10"), new Date("2026-12-10")).ok).toBe(false);
    expect(checkVotingWindow(new Date("nonsense"), new Date("2026-12-10")).ok).toBe(false);
  });
});

describe("cleanText", () => {
  it("trims, collapses spaces, caps length, and turns empty into null", () => {
    expect(cleanText("  Adex   Swag ", 100)).toBe("Adex Swag");
    expect(cleanText("   ", 100)).toBeNull();
    expect(cleanText(undefined, 100)).toBeNull();
    expect(cleanText("abcdef", 3)).toBe("abc");
  });
});
