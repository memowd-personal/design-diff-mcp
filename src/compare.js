import { createHash } from "node:crypto";
import { PNG } from "pngjs";
import pixelmatch from "pixelmatch";

// Copies the top-left w×h area of a decoded PNG.
function crop(img, w, h) {
  if (img.width === w && img.height === h) return img.data;
  const out = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    img.data.copy(out, y * w * 4, y * img.width * 4, (y * img.width + w) * 4);
  }
  return out;
}

/**
 * Compares two PNG exports pixel by pixel.
 * Different sizes are compared over the common top-left area and flagged.
 */
export function compare(baseline, candidate, { threshold = 0.1 } = {}) {
  const a = PNG.sync.read(baseline);
  const b = PNG.sync.read(candidate);
  const width = Math.min(a.width, b.width);
  const height = Math.min(a.height, b.height);
  const diff = new PNG({ width, height });
  // ponytail: one global threshold; calibrate it with the export-twice test before trusting small diffs
  const changedPixels = pixelmatch(crop(a, width, height), crop(b, width, height), diff.data, width, height, { threshold });
  return {
    changedPixels,
    changedPct: (changedPixels / (width * height)) * 100,
    sizeMismatch: a.width !== b.width || a.height !== b.height,
    sizes: { baseline: [a.width, a.height], candidate: [b.width, b.height] },
    diffPng: PNG.sync.write(diff),
    hash: sha256(candidate),
  };
}

export const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
