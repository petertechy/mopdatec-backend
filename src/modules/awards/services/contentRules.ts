/**
 * Pure helpers for admin content editing and exports, with no database
 * access, so they can be unit-tested (tests/awards/contentRules.test.ts).
 */

/** "Adex Swag", "Man of the Year" -> "adex-swag-man-of-the-year". Matches the SQL seed's slug rule. */
export function slugify(...parts: string[]): string {
  return parts
    .join(" ")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
}

/** The first slug that isn't taken: base, base-2, base-3 and so on. */
export function uniqueSlug(base: string, taken: Set<string>): string {
  const root = base || "item";
  if (!taken.has(root)) return root;
  for (let i = 2; ; i++) {
    const candidate = `${root}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * One CSV cell. It quotes when needed AND defuses spreadsheet formula
 * injection: a voter could type `=HYPERLINK(...)` or `+cmd|...` as their
 * name, and Excel or Google Sheets would run it when an admin opens the
 * export. Any cell starting with = + - @ tab or CR gets a leading
 * apostrophe, so spreadsheets show it as plain text.
 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  let s = value instanceof Date ? value.toISOString() : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** A whole CSV document, with a UTF-8 BOM so Excel shows ₦ and accents correctly. */
export function toCsv(header: string[], rows: unknown[][]): string {
  const lines = [header.map(csvCell).join(","), ...rows.map((r) => r.map(csvCell).join(","))];
  return "﻿" + lines.join("\r\n") + "\r\n";
}

export type WindowCheck = { ok: true } | { ok: false; error: string };

export function checkVotingWindow(opensAt: Date, closesAt: Date): WindowCheck {
  if (Number.isNaN(opensAt.getTime()) || Number.isNaN(closesAt.getTime())) return { ok: false, error: "Enter valid dates and times" };
  if (closesAt <= opensAt) return { ok: false, error: "Voting must close after it opens" };
  return { ok: true };
}

/** Plain-text field cleanup for names, subtitles and bios. */
export function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const s = value.replace(/\s+\n/g, "\n").replace(/[ \t]+/g, " ").trim();
  return s ? s.slice(0, max) : null;
}
