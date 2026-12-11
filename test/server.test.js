import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { makeZip } from "./zip.js";

const white = (w, h) => {
  const img = new PNG({ width: w, height: h });
  img.data.fill(255);
  return PNG.sync.write(img);
};
const withBlackRows = (rows) => {
  const img = PNG.sync.read(white(40, 40));
  img.data.fill(0, 0, 40 * 4 * rows);
  return PNG.sync.write(img);
};

test("designer flow over MCP: downloads → preview → freeze → preview", async () => {
  const root = await mkdtemp(join(tmpdir(), "design-diff-"));
  const downloads = join(root, "Downloads");
  await mkdir(downloads);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["src/server.js"],
      env: { ...process.env, DESIGN_DIFF_DIR: root, DESIGN_DIFF_DOWNLOADS: downloads },
    }),
  );
  const preview = (pantalla) => client.callTool({ name: "preview_version", arguments: { pantalla } });
  const freeze = (pantalla, hash, nota = "pedido de prueba") => client.callTool({ name: "freeze_version", arguments: { pantalla, hash, nota } });
  const txt = (r) => r.content[0].text;
  const hashOf = (r) => txt(r).match(/Hash de la revisión: ([0-9a-f]{64})/)[1];

  try {
    assert.match(txt(await preview("login")), /No encontré un export de "login"/);

    // Newest matching download wins; other screens and look-alike names are ignored.
    const old = join(downloads, "login@1x.png");
    await writeFile(old, withBlackRows(1));
    await utimes(old, new Date(Date.now() - 2 * 3600e3), new Date(Date.now() - 2 * 3600e3));
    await writeFile(join(downloads, "login@1x-2.png"), white(40, 40));
    await writeFile(join(downloads, "loginx@1x.png"), withBlackRows(9));
    await writeFile(join(downloads, "dashboard@1x.png"), withBlackRows(9));

    const first = await preview("Login");
    assert.match(txt(first), /Export: login@1x-2\.png \(hace segundos\)/);
    assert.match(txt(first), /primera/);

    const wrong = await freeze("login", "0".repeat(64));
    assert.equal(wrong.isError, true);
    assert.match(txt(wrong), /cambió desde la revisión/);

    const v1 = await freeze("login", hashOf(first), "versión inicial");
    assert.match(txt(v1), /Congelé login v1/);
    assert.deepEqual(await readFile(join(root, "versiones", "login-v1.png")), await readFile(join(downloads, "login@1x-2.png")));

    assert.match(txt(await preview("login")), /Sin cambios: el export es idéntico a v1/);
    assert.equal((await freeze("login", hashOf(first))).isError, true); // identical to v1: nothing to freeze

    // A new download shows up as a 10% change and freezes as v2 with its note on record.
    await writeFile(join(downloads, "login@1x-3.png"), withBlackRows(4));
    const changed = await preview("login");
    assert.match(txt(changed), /Comparé contra login-v1\.png/);
    assert.match(txt(changed), /Visual: cambió el 10\.00%/);
    assert.equal(changed.content[1].type, "image");
    assert.match(txt(await freeze("login", hashOf(changed), "botón más llamativo")), /Congelé login v2/);
    const log = (await readFile(join(root, "versiones", "registro.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
    assert.deepEqual(log.map((e) => [e.version, e.nota, e.export]), [
      [1, "versión inicial", "login@1x-2.png"],
      [2, "botón más llamativo", "login@1x-3.png"],
    ]);

    // An explicit inbox export wins over downloads; a stale one gets a warning.
    await mkdir(join(root, "inbox"));
    const inbox = join(root, "inbox", "login.png");
    await writeFile(inbox, white(40, 40));
    await utimes(inbox, new Date(Date.now() - 2 * 3600e3), new Date(Date.now() - 2 * 3600e3));
    const fromInbox = txt(await preview("login"));
    assert.match(fromInbox, /Export: inbox\/login\.png \(hace 2 h\)/);
    assert.match(fromInbox, /más de una hora/);
    assert.match(fromInbox, /contra login-v2\.png/);

    assert.equal((await preview("../secreto")).isError, true);
  } finally {
    await client.close();
  }
});

test("source diff: the project zip grounds what changed, and freezes with the PNG", async () => {
  const root = await mkdtemp(join(tmpdir(), "design-diff-"));
  const downloads = join(root, "Downloads");
  await mkdir(downloads);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["src/server.js"],
      env: { ...process.env, DESIGN_DIFF_DIR: root, DESIGN_DIFF_DOWNLOADS: downloads },
    }),
  );
  const preview = () => client.callTool({ name: "preview_version", arguments: { pantalla: "login" } });
  const freeze = (hash, nota) => client.callTool({ name: "freeze_version", arguments: { pantalla: "login", hash, nota } });
  const txt = (r) => r.content[0].text;
  const hashOf = (r) => txt(r).match(/Hash de la revisión: ([0-9a-f]{64})/)[1];
  const canvas = JSON.stringify({ artboards: [{ file: "login.dc.html", title: "login" }] });
  const project = (body) => makeZip({ "canvas.json": canvas, "login.dc.html": body, "_runtime/x.js": String(Math.random()) }, { deflate: true });

  try {
    await writeFile(join(downloads, "login@1x.png"), white(40, 40));
    await writeFile(join(downloads, "Nimbo-project.zip"), project("<h1>Hola</h1>\n<button>Entrar</button>"));
    const first = await preview();
    assert.match(txt(first), /Proyecto: Nimbo-project\.zip/);
    assert.match(txt(await freeze(hashOf(first), "inicial")), /y su fuente login-v1\.dc\.html/);
    assert.equal(await readFile(join(root, "versiones", "login-v1.dc.html"), "utf8"), "<h1>Hola</h1>\n<button>Entrar</button>");

    // Only the source changed (e.g. an aria-label): pixels identical, still a change to review.
    await writeFile(join(downloads, "Nimbo-project-2.zip"), project("<h1>Hola</h1>\n<a>SSO</a>\n<button>Entrar</button>"));
    const r = await preview();
    assert.match(txt(r), /Fuente: 1 línea agregada y 0 quitadas respecto de v1/);
    assert.match(txt(r), /\+ 2: <a>SSO<\/a>/);
    assert.match(txt(r), /El fuente es la evidencia/);
    assert.match(txt(r), /Visual: sin cambios en píxeles/);

    // The zip changing after the review invalidates the hash.
    await writeFile(join(downloads, "Nimbo-project-3.zip"), project("<h1>Otra cosa</h1>"));
    assert.equal((await freeze(hashOf(r), "SSO")).isError, true);

    const again = await preview();
    assert.match(txt(await freeze(hashOf(again), "otra cosa")), /Congelé login v2/);
    const log = (await readFile(join(root, "versiones", "registro.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(log[1].fuente, "login-v2.dc.html");
    assert.match(log[1].hash_fuente, /^[0-9a-f]{64}$/);
  } finally {
    await client.close();
  }
});
