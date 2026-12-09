// Starts vitest from an upper-case drive letter on Windows.
//
// VS Code opens this folder as "c:\..." (lowercase drive). Vitest then loads
// itself under that spelling while the test files resolve it as "C:\...",
// so two copies of vitest end up in each worker and every test file fails
// with "Vitest failed to find the runner". A vitest.config.ts is too late to
// fix this (vitest is already loaded by then), so `npm test` runs this file
// first: it switches to the upper-case path and loads vitest from there.
// On Linux/macOS (the VPS, CI) it changes nothing.
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const upper = root.replace(/^[a-z]:/, (d) => d.toUpperCase());
process.chdir(upper);

const entry = path.join(upper, "node_modules", "vitest", "vitest.mjs");
process.argv = [process.argv[0], entry, ...process.argv.slice(2)];
await import(pathToFileURL(entry).href);
