#!/usr/bin/env node
// Compares two exports with the same engine as preview_version, without Claude Desktop.
// Usage: npm run check -- antes.png despues.png [threshold]
import { readFile, writeFile } from "node:fs/promises";
import { compare } from "../src/compare.js";

const [before, after, threshold = "0.1"] = process.argv.slice(2);
if (!before || !after) {
  console.error("Uso: npm run check -- antes.png despues.png [threshold]");
  process.exit(2);
}

const started = Date.now();
const r = compare(await readFile(before), await readFile(after), { threshold: Number(threshold) });
const diffPath = after.replace(/\.png$/i, "") + ".diff.png";
await writeFile(diffPath, r.diffPng);

console.log(`${r.changedPixels} píxeles cambiados (${r.changedPct.toFixed(4)}%) · threshold ${threshold} · ${Date.now() - started} ms`);
if (r.sizeMismatch) console.log(`⚠️ Tamaños distintos: ${r.sizes.baseline.join("×")} vs ${r.sizes.candidate.join("×")}`);
console.log(`Diff: ${diffPath}`);
