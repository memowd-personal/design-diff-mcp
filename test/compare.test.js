import { test } from "node:test";
import assert from "node:assert/strict";
import { PNG } from "pngjs";
import { compare } from "../src/compare.js";

// White w×h PNG; paint(x, y) returns true for pixels to paint black.
function png(w, h, paint = () => false) {
  const img = new PNG({ width: w, height: h });
  for (let i = 0; i < w * h; i++) {
    const v = paint(i % w, Math.floor(i / w)) ? 0 : 255;
    img.data.set([v, v, v, 255], i * 4);
  }
  return PNG.sync.write(img);
}

test("identical exports report no changes", () => {
  const r = compare(png(100, 100), png(100, 100));
  assert.equal(r.changedPixels, 0);
  assert.equal(r.sizeMismatch, false);
});

test("a changed block is measured as a share of the screen", () => {
  const r = compare(png(100, 100), png(100, 100, (x, y) => x < 10 && y < 10));
  assert.equal(r.changedPixels, 100);
  assert.equal(r.changedPct, 1);
});

test("different sizes are flagged and compared over the common area", () => {
  const r = compare(png(100, 100), png(100, 120, (x, y) => y >= 100));
  assert.equal(r.sizeMismatch, true);
  assert.equal(r.changedPixels, 0); // the extra rows are outside the common area
  assert.deepEqual(r.sizes, { baseline: [100, 100], candidate: [100, 120] });
});

test("the hash identifies the candidate bytes", () => {
  const a = png(10, 10);
  assert.equal(compare(a, a).hash, compare(png(5, 5), a).hash);
  assert.match(compare(a, a).hash, /^[0-9a-f]{64}$/);
});

test("a full desktop artboard compares in under 3 seconds", () => {
  const before = png(1440, 4000);
  const after = png(1440, 4000, (x, y) => x < 300 && y < 300);
  const started = Date.now();
  compare(before, after);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});
