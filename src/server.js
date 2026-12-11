#!/usr/bin/env node
import { appendFile, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { compare, sha256 } from "./compare.js";
import { lineDiff, screenSource } from "./source.js";

const ROOT = process.env.DESIGN_DIFF_DIR || join(homedir(), "DesignDiff");
const INBOX = join(ROOT, "inbox");
const VERSIONS = join(ROOT, "versiones"); // ponytail: local stand-in for the Jira ticket until v1
const DIFFS = join(ROOT, "diffs");
const DOWNLOADS = process.env.DESIGN_DIFF_DOWNLOADS || join(homedir(), "Downloads");
const STALE_MS = 60 * 60 * 1000; // ponytail: fixed 1 h "is this the export you meant?" threshold

const pngNames = async (dir) =>
  (await readdir(dir).catch(() => [])).filter((f) => f.toLowerCase().endsWith(".png"));

// Highest <screen>-vN.png in versiones/, or null for a first version.
async function latestVersion(screen) {
  const re = new RegExp(`^${screen}-v(\\d+)\\.png$`, "i");
  let best = null;
  for (const f of await pngNames(VERSIONS)) {
    const n = Number(f.match(re)?.[1]);
    if (n && (!best || n > best.n)) best = { n, file: f };
  }
  return best;
}

const text = (t) => ({ content: [{ type: "text", text: t }] });
const fail = (t) => ({ ...text(t), isError: true });

const ago = (ms) =>
  ms < 60e3 ? "hace segundos" : ms < 3600e3 ? `hace ${Math.round(ms / 60e3)} min` : `hace ${Math.round(ms / 3600e3)} h`;

// The export to review: inbox/<screen>.png if the designer put one there, else the newest
// Claude Design download for that screen: login.png, login@1x.png, login@2x-3.png, login@1x_1.png…
async function findExport(screen) {
  const inboxFile = (await pngNames(INBOX)).find((f) => f.toLowerCase() === `${screen}.png`);
  if (inboxFile) {
    const { mtimeMs } = await stat(join(INBOX, inboxFile));
    return { path: join(INBOX, inboxFile), name: `inbox/${inboxFile}`, mtimeMs };
  }
  const re = new RegExp(`^${screen}(@\\d+x)?([-_]\\d+)?\\.png$`, "i");
  let best = null;
  for (const f of await pngNames(DOWNLOADS)) {
    if (!re.test(f)) continue;
    const { mtimeMs } = await stat(join(DOWNLOADS, f));
    if (!best || mtimeMs > best.mtimeMs) best = { path: join(DOWNLOADS, f), name: f, mtimeMs };
  }
  return best;
}

// Newest "Entire project" zip: "Nimbo — login y dashboard-project.zip", "…-project-2.zip"…
async function findProject() {
  let best = null;
  for (const dir of [INBOX, DOWNLOADS]) {
    for (const f of await readdir(dir).catch(() => [])) {
      if (!/-project([-_ ]?\(?\d+\)?)?\.zip$/i.test(f)) continue;
      const { mtimeMs } = await stat(join(dir, f));
      if (!best || mtimeMs > best.mtimeMs) best = { path: join(dir, f), name: f, mtimeMs };
    }
  }
  return best;
}

const PROJECT_SKEW_MS = 10 * 60 * 1000; // ponytail: PNG and zip exported >10 min apart probably aren't the same design state

// The artboard's source from the newest project zip, plus a note when it can't be trusted.
async function findSource(screen, exp) {
  const project = await findProject();
  if (!project) return { source: null, note: "Sin export del proyecto: solo hay diff visual. Para el diff del fuente, exportá también Entire project (.zip)." };
  let source;
  try {
    source = screenSource(await readFile(project.path), screen);
  } catch (e) {
    return { source: null, note: `No pude leer ${project.name} (${e.message}): solo hay diff visual.` };
  }
  if (!source) return { source: null, note: `${project.name} no tiene el artboard "${screen}": solo hay diff visual.` };
  const skew = Math.abs(project.mtimeMs - exp.mtimeMs);
  const note =
    skew > PROJECT_SKEW_MS
      ? `⚠️ El proyecto (${project.name}) y el PNG se exportaron con ${ago(skew).replace("hace ", "")} de diferencia: confirmá que sean del mismo estado del diseño.`
      : `Proyecto: ${project.name}.`;
  return { source, note };
}

// One id for what was reviewed: the PNG and, when there is one, its source.
const reviewHash = (png, source) => sha256(source == null ? png : Buffer.concat([png, Buffer.from("\0"), Buffer.from(source)]));

const MAX_DIFF_CHARS = 6000; // ponytail: keeps a full rewrite from flooding the chat; the files are on disk

function sourceDiffText(oldSource, newSource, n) {
  const changes = lineDiff(oldSource, newSource);
  if (!changes.length) return `Fuente: sin cambios respecto de v${n}.`;
  const added = changes.filter((c) => c.type === "+").length;
  let body = changes.map((c) => `${c.type} ${c.line}: ${c.text.trim()}`).join("\n");
  if (body.length > MAX_DIFF_CHARS) body = `${body.slice(0, MAX_DIFF_CHARS)}\n… (recortado)`;
  const count = (k, one, many) => `${k} ${k === 1 ? one : many}`;
  return `Fuente: ${count(added, "línea agregada", "líneas agregadas")} y ${count(changes.length - added, "quitada", "quitadas")} respecto de v${n} (− antes, + ahora):\n${body}`;
}

async function missingExport(screen) {
  const seen = [
    ...(await pngNames(INBOX)).map((f) => `inbox/${f}`),
    ...(await pngNames(DOWNLOADS)).filter((f) => /@\d+x/i.test(f)),
  ];
  return text(
    `No encontré un export de "${screen}" en ${INBOX} ni en ${DOWNLOADS}. ` +
      `Exports que sí veo: ${seen.length ? seen.join(", ") : "ninguno"}. ` +
      `Exportá el PNG del artboard "${screen}" desde Claude Design (Export → PNG).`,
  );
}

function sourceLine(exp) {
  const age = Date.now() - exp.mtimeMs;
  const line = `Export: ${exp.name} (${ago(age)}).`;
  return age > STALE_MS
    ? `${line}\n⚠️ Este export tiene más de una hora: confirmá con el diseñador que sea el que quiere revisar.`
    : line;
}

async function previewVersion(screen) {
  const exp = await findExport(screen);
  if (!exp) return missingExport(screen);
  const candidate = await readFile(exp.path);
  const { source, note } = await findSource(screen, exp);
  const hash = reviewHash(candidate, source);
  const latest = await latestVersion(screen);
  if (!latest) {
    return text(
      [
        sourceLine(exp),
        note,
        `"${screen}" no tiene versiones congeladas: es la primera, no hay contra qué comparar.`,
        `Hash de la revisión: ${hash}`,
        "Para congelarla como v1: freeze_version con este hash y una nota con el pedido.",
      ].join("\n"),
    );
  }

  const started = Date.now();
  const r = compare(await readFile(join(VERSIONS, latest.file)), candidate);
  const ms = Date.now() - started;
  const oldSource = await readFile(join(VERSIONS, `${screen}-v${latest.n}.dc.html`), "utf8").catch(() => null);

  const lines = [sourceLine(exp), note, `Comparé contra ${latest.file} (v${latest.n}) en ${ms} ms.`];
  if (source != null && oldSource != null) {
    lines.push(
      "",
      sourceDiffText(oldSource, source, latest.n),
      "",
      "El fuente es la evidencia de qué cambió. El diff visual también marca desplazamientos (un elemento nuevo empuja a los de abajo) y diferencias de render entre apps: no los cuentes como cambios de diseño si el fuente no los muestra.",
    );
  } else if (source != null) {
    lines.push(`v${latest.n} no tiene fuente congelado: esta vez solo hay diff visual. Desde la próxima versión habrá diff del fuente.`);
  }

  if (r.sizeMismatch) {
    lines.push(`⚠️ Tamaños distintos: v${latest.n} ${r.sizes.baseline.join("×")} vs nuevo ${r.sizes.candidate.join("×")}. Comparé solo el área común.`);
  }
  const sameSource = source != null && oldSource != null && source === oldSource;
  if (r.changedPixels === 0 && (sameSource || oldSource == null || source == null)) {
    lines.push(r.sizeMismatch ? "El área común no tiene cambios." : `Sin cambios: el export es idéntico a v${latest.n}. No hay nada nuevo para congelar.`);
    return text(lines.join("\n"));
  }

  const content = [];
  if (r.changedPixels > 0) {
    await mkdir(DIFFS, { recursive: true });
    const diffPath = join(DIFFS, `${screen}-v${latest.n}-vs-nuevo.png`);
    await writeFile(diffPath, r.diffPng);
    lines.push(`Visual: cambió el ${r.changedPct.toFixed(2)}% de la pantalla (${r.changedPixels} píxeles). En rojo, las zonas cambiadas. Diff guardado en ${diffPath}.`);
    // ponytail: whole diff inline; downscale if Claude Desktop rejects big artboards
    content.push({ type: "image", data: r.diffPng.toString("base64"), mimeType: "image/png" });
  } else {
    lines.push("Visual: sin cambios en píxeles.");
  }
  lines.push(
    `Hash de la revisión: ${hash}`,
    "Revisá con el diseñador que cada cambio corresponda a lo pedido.",
    `Si está bien, congelalo como v${latest.n + 1}: freeze_version con este hash y una nota con el pedido.`,
  );
  return { content: [{ type: "text", text: lines.join("\n") }, ...content] };
}

async function freezeVersion(screen, hash, note) {
  const exp = await findExport(screen);
  if (!exp) return missingExport(screen);
  const candidate = await readFile(exp.path);
  const { source } = await findSource(screen, exp);
  if (reviewHash(candidate, source) !== hash) {
    return fail(`El export de "${screen}" (PNG o proyecto) cambió desde la revisión. No congelé nada: volvé a revisarlo con preview_version.`);
  }
  const latest = await latestVersion(screen);
  if (latest) {
    const samePng = sha256(await readFile(join(VERSIONS, latest.file))) === sha256(candidate);
    const oldSource = await readFile(join(VERSIONS, `${screen}-v${latest.n}.dc.html`), "utf8").catch(() => null);
    if (samePng && (source == null || source === oldSource)) return fail(`Este export es idéntico a v${latest.n}. No congelé nada.`);
  }
  const n = (latest?.n ?? 0) + 1;
  const file = `${screen}-v${n}.png`;
  await mkdir(VERSIONS, { recursive: true });
  // wx: never overwrite a frozen version
  await writeFile(join(VERSIONS, file), candidate, { flag: "wx" });
  if (source != null) await writeFile(join(VERSIONS, `${screen}-v${n}.dc.html`), source, { flag: "wx" });
  const record = {
    pantalla: screen,
    version: n,
    archivo: file,
    fuente: source != null ? `${screen}-v${n}.dc.html` : null,
    hash_png: sha256(candidate),
    hash_fuente: source != null ? sha256(source) : null,
    nota: note,
    export: exp.name,
    congelado: new Date().toISOString(),
  };
  await appendFile(join(VERSIONS, "registro.jsonl"), JSON.stringify(record) + "\n");
  return text(
    [
      `Congelé ${screen} v${n}: versiones/${file}${source != null ? ` y su fuente ${record.fuente}` : " (sin fuente: no había export del proyecto)"}.`,
      `Origen: ${exp.name}.`,
      `Hash del PNG: ${record.hash_png}`,
      `Nota: ${note}`,
    ].join("\n"),
  );
}

const pantalla = z
  .string()
  .regex(/^[\w-]+$/, "Solo letras, números, guiones y guiones bajos")
  .describe("Nombre de la pantalla, igual al nombre del artboard en Claude Design, p. ej. 'login'");

const server = new McpServer({ name: "design-diff-mcp", version: "0.3.0" });

server.registerTool(
  "preview_version",
  {
    title: "Revisar cambios de una pantalla",
    description:
      "Compara el último export de una pantalla contra su última versión congelada. Devuelve el diff del fuente (líneas del .dc.html que cambiaron, tomadas del zip 'Entire project') y el diff visual del PNG con las zonas en rojo. El fuente es la evidencia de qué cambió; el visual también marca desplazamientos y ruido de render. Toma los exports de inbox/ o, si no están, los más recientes de Descargas (login@1x.png, login@2x-3.png, …-project.zip). Devuelve el hash que pide freeze_version. No toca exports ni versiones; solo guarda la imagen del diff en diffs/. Usala cuando el diseñador pida revisar o comparar un cambio.",
    inputSchema: { pantalla },
  },
  async ({ pantalla }) => previewVersion(pantalla.toLowerCase()), // one name per screen: "Login" and "login" share files
);

server.registerTool(
  "freeze_version",
  {
    title: "Congelar una versión revisada",
    description:
      "Congela el export ya revisado (PNG y su fuente) como la siguiente versión (versiones/<pantalla>-vN.png y .dc.html) y lo anota en versiones/registro.jsonl con su hash y la nota. Nunca sobrescribe una versión. Pide el hash que devolvió preview_version: si el PNG o el proyecto cambiaron desde la revisión, no congela. Usala solo cuando el diseñador confirme que quiere enviar esta versión.",
    inputSchema: {
      pantalla,
      hash: z.string().regex(/^[0-9a-f]{64}$/, "El hash SHA-256 que devolvió preview_version").describe("Hash del export que devolvió preview_version"),
      nota: z.string().min(3).describe("Qué se pidió en esta versión, con las palabras del diseñador. Sirve para revisar el diff contra el pedido."),
    },
  },
  async ({ pantalla, hash, nota }) => freezeVersion(pantalla.toLowerCase(), hash, nota),
);

await server.connect(new StdioServerTransport());
