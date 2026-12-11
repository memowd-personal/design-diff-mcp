#!/usr/bin/env node
import { appendFile, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { compare, sha256 } from "./compare.js";
import { lineDiff, screenSource } from "./source.js";
import { attach, comment, download, getIssue, jiraConfig, moveToReview } from "./jira.js";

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

// The ticket a local version was submitted to, from registro.jsonl, if any.
async function ticketOf(screen, n) {
  const log = await readFile(join(VERSIONS, "registro.jsonl"), "utf8").catch(() => "");
  for (const line of log.split("\n").reverse()) {
    try {
      const e = JSON.parse(line);
      if (e.pantalla === screen && e.version === n && e.ticket) return e.ticket;
    } catch {}
  }
  return null;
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
        "Para enviarla como v1: submit_version con este hash, el ticket de Jira y una nota con el pedido (o freeze_version para congelarla solo localmente).",
      ].join("\n"),
    );
  }

  const started = Date.now();
  const r = compare(await readFile(join(VERSIONS, latest.file)), candidate);
  const ms = Date.now() - started;
  const oldSource = await readFile(join(VERSIONS, `${screen}-v${latest.n}.dc.html`), "utf8").catch(() => null);

  const lines = [sourceLine(exp), note, `Comparé contra ${latest.file} (v${latest.n}) en ${ms} ms.`];
  const sentTo = await ticketOf(screen, latest.n);
  if (sentTo) lines.push(`Ojo: comparé contra la copia local de v${latest.n}, no contra Jira. Para confirmar qué hay en ${sentTo}, usá verify_version.`);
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
    `Si está bien, envialo como v${latest.n + 1}: submit_version con este hash, el ticket de Jira y una nota con el pedido (o freeze_version para congelarlo solo localmente).`,
  );
  return { content: [{ type: "text", text: lines.join("\n") }, ...content] };
}

// Checks that the export still matches the review and is new. Returns what to freeze, or a fail().
async function prepareFreeze(screen, hash) {
  const exp = await findExport(screen);
  if (!exp) return { error: await missingExport(screen) };
  const png = await readFile(exp.path);
  const { source } = await findSource(screen, exp);
  if (reviewHash(png, source) !== hash) {
    return { error: fail(`El export de "${screen}" (PNG o proyecto) cambió desde la revisión. No congelé nada: volvé a revisarlo con preview_version.`) };
  }
  const latest = await latestVersion(screen);
  let oldSource = null;
  if (latest) {
    oldSource = await readFile(join(VERSIONS, `${screen}-v${latest.n}.dc.html`), "utf8").catch(() => null);
    const samePng = sha256(await readFile(join(VERSIONS, latest.file))) === sha256(png);
    if (samePng && (source == null || source === oldSource)) return { error: fail(`Este export es idéntico a v${latest.n}. No congelé nada.`) };
  }
  const n = (latest?.n ?? 0) + 1;
  return { exp, png, source, oldSource, latest, n, file: `${screen}-v${n}.png`, sourceFile: source != null ? `${screen}-v${n}.dc.html` : null };
}

async function writeFreeze(screen, f, note, extra = {}) {
  await mkdir(VERSIONS, { recursive: true });
  // wx: never overwrite a frozen version
  await writeFile(join(VERSIONS, f.file), f.png, { flag: "wx" });
  if (f.sourceFile) await writeFile(join(VERSIONS, f.sourceFile), f.source, { flag: "wx" });
  const record = {
    pantalla: screen,
    version: f.n,
    archivo: f.file,
    fuente: f.sourceFile,
    hash_png: sha256(f.png),
    hash_fuente: f.source != null ? sha256(f.source) : null,
    nota: note,
    export: f.exp.name,
    ...extra,
    congelado: new Date().toISOString(),
  };
  await appendFile(join(VERSIONS, "registro.jsonl"), JSON.stringify(record) + "\n");
  return record;
}

async function freezeVersion(screen, hash, note) {
  const f = await prepareFreeze(screen, hash);
  if (f.error) return f.error;
  const record = await writeFreeze(screen, f, note);
  return text(
    [
      `Congelé ${screen} v${f.n}: versiones/${f.file}${f.sourceFile ? ` y su fuente ${f.sourceFile}` : " (sin fuente: no había export del proyecto)"}.`,
      `Origen: ${f.exp.name}.`,
      `Hash del PNG: ${record.hash_png}`,
      `Nota: ${note}`,
    ].join("\n"),
  );
}

const noJira = () =>
  fail("Jira no está configurado. Cargá la URL del sitio, el email y el API token en la configuración de la extensión Design Diff en Claude Desktop.");

// Jira first, local freeze last: if Jira fails, nothing is frozen and the designer can retry.
async function submitVersion(screen, ticket, hash, note) {
  const cfg = jiraConfig();
  if (!cfg) return noJira();
  const f = await prepareFreeze(screen, hash);
  if (f.error) return f.error;
  try {
    const issue = await getIssue(cfg, ticket);
    const files = [{ name: f.file, data: f.png, type: "image/png" }];
    if (f.sourceFile) files.push({ name: f.sourceFile, data: Buffer.from(f.source), type: "text/html" });
    if (f.latest) {
      const r = compare(await readFile(join(VERSIONS, f.latest.file)), f.png);
      if (r.changedPixels > 0) files.push({ name: `${screen}-v${f.n}-diff-vs-v${f.latest.n}.png`, data: r.diffPng, type: "image/png" });
    }
    const uploaded = await attach(cfg, ticket, files);
    const diff = f.source != null && f.oldSource != null ? lineDiff(f.oldSource, f.source).map((c) => `${c.type} ${c.line}: ${c.text.trim()}`).join("\n") : null;
    await comment(
      cfg,
      ticket,
      [
        `Design Diff: ${screen} v${f.n} enviada a revisión.`,
        `Pedido: ${note}`,
        `Adjuntos: ${files.map((x) => x.name).join(", ")}.`,
        `SHA-256 del PNG: ${sha256(f.png)}`,
        ...(f.source != null ? [`SHA-256 del fuente: ${sha256(f.source)}`] : []),
        ...(diff ? [`Cambios en el fuente respecto de v${f.latest.n}:`] : []),
      ],
      diff ? diff.slice(0, MAX_DIFF_CHARS) : null,
    );
    const status = await moveToReview(cfg, ticket);
    await writeFreeze(screen, f, note, { ticket, adjuntos: uploaded.map((a) => a.id) });
    return text(
      [
        `Envié ${screen} v${f.n} a ${ticket} (${issue.fields.summary}).`,
        `Adjunté: ${files.map((x) => x.name).join(", ")}, y comenté el pedido con los hashes.`,
        status ? `El ticket pasó a "${status}".` : `No encontré una transición a "${cfg.reviewStatus}": el ticket quedó en "${issue.fields.status.name}".`,
        `También quedó congelada localmente en versiones/${f.file}.`,
        `${cfg.url}/browse/${ticket}`,
      ].join("\n"),
    );
  } catch (e) {
    return fail(`No pude enviar a ${ticket}: ${e.status === 404 ? "el ticket no existe o no tengo acceso" : e.message}. No congelé nada.`);
  }
}

// Is the live design still the version in the ticket? Compares the current export against the
// highest <screen>-vN attachments.
async function verifyVersion(screen, ticket) {
  const cfg = jiraConfig();
  if (!cfg) return noJira();
  let issue;
  try {
    issue = await getIssue(cfg, ticket);
  } catch (e) {
    return fail(`No pude leer ${ticket}: ${e.status === 404 ? "el ticket no existe o no tengo acceso" : e.message}.`);
  }
  const re = new RegExp(`^${screen}-v(\\d+)\\.png$`, "i");
  const pngs = issue.fields.attachment.filter((a) => re.test(a.filename));
  if (!pngs.length) return text(`${ticket} no tiene versiones adjuntas de "${screen}".`);
  const att = pngs.reduce((a, b) => (Number(b.filename.match(re)[1]) > Number(a.filename.match(re)[1]) ? b : a));
  const n = Number(att.filename.match(re)[1]);
  const srcAtt = issue.fields.attachment.find((a) => a.filename.toLowerCase() === `${screen}-v${n}.dc.html`);

  const exp = await findExport(screen);
  if (!exp) return missingExport(screen);
  const png = await readFile(exp.path);
  const { source, note } = await findSource(screen, exp);
  const ticketPng = await download(cfg, att);
  const ticketSource = srcAtt ? (await download(cfg, srcAtt)).toString("utf8") : null;

  const lines = [`${ticket} (${issue.fields.status.name}) tiene ${screen} v${n}, adjuntada el ${att.created.slice(0, 10)}.`, sourceLine(exp), note];
  const r = compare(ticketPng, png);
  const sameSource = source == null || ticketSource == null || source === ticketSource;
  if (r.changedPixels === 0 && !r.sizeMismatch && sameSource) {
    lines.push(`✅ El diseño actual es idéntico a la v${n} del ticket.`);
    return text(lines.join("\n"));
  }
  lines.push(`⚠️ El diseño actual NO coincide con la v${n} del ticket.`);
  if (source != null && ticketSource != null) lines.push("", sourceDiffText(ticketSource, source, n), "");
  const content = [];
  if (r.changedPixels > 0) {
    lines.push(`Visual: cambió el ${r.changedPct.toFixed(2)}% de la pantalla. El fuente es la evidencia; el visual también marca desplazamientos y ruido de render.`);
    content.push({ type: "image", data: r.diffPng.toString("base64"), mimeType: "image/png" });
  }
  lines.push("Si el cambio es intencional, es una versión nueva: revisala con preview_version y enviala con submit_version.");
  return { content: [{ type: "text", text: lines.join("\n") }, ...content] };
}

const pantalla = z
  .string()
  .regex(/^[\w-]+$/, "Solo letras, números, guiones y guiones bajos")
  .describe("Nombre de la pantalla, igual al nombre del artboard en Claude Design, p. ej. 'login'");

const server = new McpServer({ name: "design-diff-mcp", version: "0.4.2" });

server.registerTool(
  "preview_version",
  {
    title: "Revisar cambios de una pantalla",
    description:
      "Compara el último export de una pantalla contra su última versión congelada. Devuelve el diff del fuente (líneas del .dc.html que cambiaron, tomadas del zip 'Entire project') y el diff visual del PNG con las zonas en rojo. El fuente es la evidencia de qué cambió; el visual también marca desplazamientos y ruido de render. Toma los exports de inbox/ o, si no están, los más recientes de Descargas (login@1x.png, login@2x-3.png, …-project.zip). Devuelve el hash que pide freeze_version. No toca exports ni versiones; solo guarda la imagen del diff en diffs/. Usala cuando el diseñador pida revisar o comparar un cambio antes de enviarlo. Compara contra la copia local, no contra Jira: si la pregunta menciona un ticket ('¿sigue siendo el de KAN-5?', '¿cambió desde que se aprobó?'), usá verify_version.",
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

const ticket = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_]*-\d+$/, "Clave de ticket de Jira, p. ej. KAN-4")
  .transform((t) => t.toUpperCase())
  .describe("Clave del ticket de Jira, p. ej. 'KAN-4'");

server.registerTool(
  "submit_version",
  {
    title: "Enviar una versión revisada a Jira",
    description:
      "Envía a revisión el export ya revisado: adjunta al ticket de Jira el PNG, su fuente (.dc.html) y el diff visual contra la versión anterior, comenta el pedido con los hashes SHA-256, mueve el ticket a 'En revisión' y congela la versión localmente. Pide el hash que devolvió preview_version: si el export cambió desde la revisión, no envía. Si Jira falla, no congela nada. Usala solo cuando el diseñador confirme que quiere enviar esta versión a un ticket; si no nombra un ticket, preguntale cuál.",
    inputSchema: {
      pantalla,
      ticket,
      hash: z.string().regex(/^[0-9a-f]{64}$/, "El hash SHA-256 que devolvió preview_version").describe("Hash de la revisión que devolvió preview_version"),
      nota: z.string().min(3).describe("Qué se pidió en esta versión, con las palabras del diseñador. Va en el comentario del ticket."),
    },
  },
  async ({ pantalla, ticket, hash, nota }) => submitVersion(pantalla.toLowerCase(), ticket, hash, nota),
);

server.registerTool(
  "verify_version",
  {
    title: "Verificar que el diseño sigue siendo el del ticket",
    description:
      "Compara el export actual de una pantalla contra la última versión adjunta en el ticket de Jira (fuente y PNG). Responde si el diseño vivo sigue idéntico a lo que se envió o aprobó, y si no, qué cambió. No modifica nada. Es la única tool que lee el ticket: usala siempre que la pregunta mencione un ticket o lo enviado o aprobado ('¿el login sigue siendo el de KAN-5?', '¿cambió desde que se aprobó?'), y antes de implementar. preview_version no consulta Jira.",
    inputSchema: { pantalla, ticket },
    annotations: { readOnlyHint: true },
  },
  async ({ pantalla, ticket }) => verifyVersion(pantalla.toLowerCase(), ticket),
);

await server.connect(new StdioServerTransport());
