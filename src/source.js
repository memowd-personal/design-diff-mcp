import { inflateRawSync } from "node:zlib";

// Minimal zip reader for Claude Design's "Entire project" export: stored or deflated entries,
// no zip64, no encryption. ponytail: swap for a zip library if exports ever exceed 4 GB.
export function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("No es un zip válido");
  const files = new Map();
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = buf.readUInt16LE(eocd + 10); n > 0; n--) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("Zip dañado");
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const skip = nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + size);
    if (!name.endsWith("/")) files.set(name, method === 8 ? inflateRawSync(raw) : raw);
    p += 46 + skip;
  }
  return files;
}

const base = (path) => path.split("/").pop();

// The artboard's source: the file canvas.json lists under that title, else <screen>.dc.html.
// _runtime/ is Anthropic's runtime, not the design: never part of the source.
export function screenSource(zipBuf, screen) {
  const files = [...readZip(zipBuf)].filter(([name]) => !name.includes("_runtime/"));
  const get = (file) => files.find(([name]) => base(name).toLowerCase() === file.toLowerCase())?.[1];
  let file = `${screen}.dc.html`;
  const canvas = get("canvas.json");
  if (canvas) {
    const boards = JSON.parse(canvas.toString("utf8")).artboards ?? [];
    file = boards.find((b) => b.title?.toLowerCase() === screen.toLowerCase())?.file ?? file;
  }
  return get(file)?.toString("utf8") ?? null;
}

// Changed lines between two texts, LCS-based: [{ type: "-"|"+", line: n, text }].
// ponytail: O(n·m) table; artboards are a few hundred lines, fine until ~2000×2000.
export function lineDiff(a, b) {
  const A = a.split("\n");
  const B = b.split("\n");
  const L = Array.from({ length: A.length + 1 }, () => new Uint32Array(B.length + 1));
  for (let i = A.length - 1; i >= 0; i--)
    for (let j = B.length - 1; j >= 0; j--)
      L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [];
  let i = 0;
  let j = 0;
  while (i < A.length || j < B.length) {
    if (i < A.length && j < B.length && A[i] === B[j]) { i++; j++; }
    else if (i < A.length && (j === B.length || L[i + 1][j] >= L[i][j + 1])) { out.push({ type: "-", line: i + 1, text: A[i] }); i++; } // removals first, like git
    else { out.push({ type: "+", line: j + 1, text: B[j] }); j++; }
  }
  return out;
}
