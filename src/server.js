#!/usr/bin/env node
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { compare } from "./compare.js";

const ROOT = process.env.DESIGN_DIFF_DIR || join(homedir(), "DesignDiff");
const INBOX = join(ROOT, "inbox");
const VERSIONS = join(ROOT, "versiones"); // ponytail: local stand-in for the Jira ticket until v1
const DIFFS = join(ROOT, "diffs");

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

async function previewVersion(screen) {
  const inboxFiles = await pngNames(INBOX);
  const candidateFile = inboxFiles.find((f) => f.toLowerCase() === `${screen.toLowerCase()}.png`);
  if (!candidateFile) {
    const list = inboxFiles.length ? inboxFiles.join(", ") : "ninguno";
    return text(`No encontré ${screen}.png en ${INBOX}. Exports disponibles: ${list}. Exportá el PNG con el nombre de la pantalla.`);
  }
  const latest = await latestVersion(screen);
  if (!latest) {
    return text(`"${screen}" no tiene versiones enviadas: es la primera versión, no hay contra qué comparar.`);
  }

  const started = Date.now();
  const r = compare(await readFile(join(VERSIONS, latest.file)), await readFile(join(INBOX, candidateFile)));
  const ms = Date.now() - started;

  const lines = [`Comparé ${candidateFile} contra ${latest.file} (v${latest.n}) en ${ms} ms.`];
  if (r.sizeMismatch) {
    lines.push(`⚠️ Tamaños distintos: v${latest.n} ${r.sizes.baseline.join("×")} vs nuevo ${r.sizes.candidate.join("×")}. Comparé solo el área común.`);
  }
  if (r.changedPixels === 0) {
    lines.push(r.sizeMismatch ? "El área común no tiene cambios." : "Sin cambios: el export es idéntico a la última versión enviada.");
    return text(lines.join("\n"));
  }

  await mkdir(DIFFS, { recursive: true });
  const diffPath = join(DIFFS, `${screen}-v${latest.n}-vs-nuevo.png`);
  await writeFile(diffPath, r.diffPng);
  lines.push(
    `Cambió el ${r.changedPct.toFixed(2)}% de la pantalla (${r.changedPixels} píxeles). En rojo, las zonas cambiadas.`,
    `Diff guardado en ${diffPath}.`,
    `Hash del export nuevo: ${r.hash}`,
    "Revisá con el diseñador que cada zona marcada sea un cambio pedido.",
  );
  return {
    content: [
      { type: "text", text: lines.join("\n") },
      // ponytail: whole diff inline; downscale if Claude Desktop rejects big artboards
      { type: "image", data: r.diffPng.toString("base64"), mimeType: "image/png" },
    ],
  };
}

const server = new McpServer({ name: "design-diff-mcp", version: "0.1.0" });

server.registerTool(
  "preview_version",
  {
    title: "Revisar cambios de una pantalla",
    description:
      "Compara el último export PNG de una pantalla (inbox/<pantalla>.png) contra su última versión enviada y muestra las zonas cambiadas. No toca exports ni versiones; solo guarda la imagen del diff en diffs/. Usala cuando el diseñador pida revisar o comparar un cambio.",
    inputSchema: {
      pantalla: z
        .string()
        .regex(/^[\w-]+$/, "Solo letras, números, guiones y guiones bajos")
        .describe("Nombre de la pantalla, igual al nombre del PNG sin extensión, p. ej. 'login'"),
    },
  },
  async ({ pantalla }) => previewVersion(pantalla),
);

await server.connect(new StdioServerTransport());
