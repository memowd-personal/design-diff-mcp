import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { makeZip } from "./zip.js";

const png = (blackRows = 0) => {
  const img = new PNG({ width: 40, height: 40 });
  img.data.fill(255);
  img.data.fill(0, 0, 40 * 4 * blackRows);
  return PNG.sync.write(img);
};
const project = (body) => makeZip({ "canvas.json": JSON.stringify({ artboards: [{ file: "login.dc.html", title: "login" }] }), "login.dc.html": body });

// Just enough Jira Cloud REST v3 for the tools: issue, attachments, comments, transitions.
function fakeJira() {
  const issue = { summary: "Login con SSO", status: "Tareas por hacer", attachments: [], comments: [], files: new Map() };
  let nextId = 100;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const send = (code, data) => {
      res.writeHead(code, { "Content-Type": Buffer.isBuffer(data) ? "application/octet-stream" : "application/json" });
      res.end(Buffer.isBuffer(data) ? data : JSON.stringify(data));
    };
    if (req.headers.authorization !== "Basic " + Buffer.from("dev@example.com:secreto").toString("base64")) return send(401, { errorMessages: ["auth"] });
    const url = new URL(req.url, "http://x");
    if (!url.pathname.includes("/KAN-4") && !url.pathname.includes("/attachment/content/")) return send(404, { errorMessages: ["Issue does not exist"] });
    if (req.method === "GET" && url.pathname === "/rest/api/3/issue/KAN-4")
      return send(200, { key: "KAN-4", fields: { summary: issue.summary, status: { name: issue.status }, attachment: issue.attachments } });
    if (req.method === "POST" && url.pathname.endsWith("/attachments")) {
      assert.equal(req.headers["x-atlassian-token"], "no-check");
      const form = await new Response(body, { headers: { "content-type": req.headers["content-type"] } }).formData();
      const out = [];
      for (const file of form.getAll("file")) {
        const a = { id: String(nextId++), filename: file.name, created: "2026-12-10T12:00:00.000+0000" };
        issue.files.set(a.id, Buffer.from(await file.arrayBuffer()));
        issue.attachments.push(a);
        out.push(a);
      }
      return send(200, out);
    }
    if (req.method === "GET" && url.pathname.startsWith("/rest/api/3/attachment/content/")) return send(200, issue.files.get(url.pathname.split("/").pop()));
    if (req.method === "POST" && url.pathname.endsWith("/comment")) {
      issue.comments.push(JSON.parse(body).body);
      return send(201, { id: "1" });
    }
    if (url.pathname.endsWith("/transitions")) {
      if (req.method === "GET") return send(200, { transitions: [{ id: "21", to: { name: "En curso" } }, { id: "31", to: { name: "En revisión" } }] });
      assert.equal(JSON.parse(body).transition.id, "31");
      issue.status = "En revisión";
      res.writeHead(204).end();
      return;
    }
    send(400, { errorMessages: [`unexpected ${req.method} ${url.pathname}`] });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, issue, url: `http://127.0.0.1:${server.address().port}` })));
}

async function connect(env) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["src/server.js"], env: { ...process.env, ...env } }));
  const call = (name, args) => client.callTool({ name, arguments: args });
  return { client, call };
}

const txt = (r) => r.content[0].text;
const hashOf = (r) => txt(r).match(/Hash de la revisión: ([0-9a-f]{64})/)[1];

test("submit_version attaches, comments, moves to review, then freezes; verify_version detects edits", async () => {
  const jira = await fakeJira();
  const root = await mkdtemp(join(tmpdir(), "design-diff-"));
  const downloads = join(root, "Downloads");
  await mkdir(downloads);
  const { client, call } = await connect({
    DESIGN_DIFF_DIR: root,
    DESIGN_DIFF_DOWNLOADS: downloads,
    HOME: root, // never read the developer's real ~/.design-diff-jira
    JIRA_URL: jira.url + "/jira/for-you", // a pasted browser URL works too
    JIRA_EMAIL: "dev@example.com",
    JIRA_TOKEN: "secreto",
  });
  try {
    await writeFile(join(downloads, "login@1x.png"), png());
    await writeFile(join(downloads, "Nimbo-project.zip"), project("<h1>Hola</h1>\n<button>Entrar</button>"));
    const v1 = await call("preview_version", { pantalla: "login" });
    const sent1 = await call("submit_version", { pantalla: "login", ticket: "kan-4", hash: hashOf(v1), nota: "versión inicial" });
    assert.match(txt(sent1), /Envié login v1 a KAN-4 \(Login con SSO\)/);
    assert.match(txt(sent1), /pasó a "En revisión"/);
    assert.deepEqual(jira.issue.attachments.map((a) => a.filename), ["login-v1.png", "login-v1.dc.html"]);
    assert.equal(await readFile(join(root, "versiones", "login-v1.png")).then((b) => b.length), png().length);

    assert.match(txt(await call("verify_version", { pantalla: "login", ticket: "KAN-4" })), /idéntico a la v1 del ticket/);
    assert.match(txt(await call("preview_version", { pantalla: "login" })), /no contra Jira\. Para confirmar qué hay en KAN-4, usá verify_version/);

    // The designer edits after sending: verify catches it with the source lines.
    await writeFile(join(downloads, "login@1x-2.png"), png(4));
    await writeFile(join(downloads, "Nimbo-project-2.zip"), project("<h1>Hola</h1>\n<a>SSO</a>\n<button>Entrar</button>"));
    const drift = await call("verify_version", { pantalla: "login", ticket: "KAN-4" });
    assert.match(txt(drift), /NO coincide con la v1 del ticket/);
    assert.match(txt(drift), /\+ 2: <a>SSO<\/a>/);
    assert.equal(drift.content[1].type, "image");

    // Sending v2 adds the visual diff and the source diff to the comment.
    const v2 = await call("preview_version", { pantalla: "login" });
    assert.match(txt(await call("submit_version", { pantalla: "login", ticket: "KAN-4", hash: hashOf(v2), nota: "link de SSO" })), /Envié login v2/);
    assert.deepEqual(jira.issue.attachments.slice(2).map((a) => a.filename), ["login-v2.png", "login-v2.dc.html", "login-v2-diff-vs-v1.png"]);
    const lastComment = JSON.stringify(jira.issue.comments.at(-1));
    assert.match(lastComment, /Pedido: link de SSO/);
    assert.match(lastComment, /\+ 2: <a>SSO<\/a>/);
    const log = (await readFile(join(root, "versiones", "registro.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
    assert.deepEqual(log.map((e) => [e.version, e.ticket]), [[1, "KAN-4"], [2, "KAN-4"]]);

    // A missing ticket fails before freezing anything.
    await writeFile(join(downloads, "login@1x-3.png"), png(8));
    const v3 = await call("preview_version", { pantalla: "login" });
    const bad = await call("submit_version", { pantalla: "login", ticket: "KAN-999", hash: hashOf(v3), nota: "otra prueba" });
    assert.equal(bad.isError, true);
    assert.match(txt(bad), /no existe o no tengo acceso\. No congelé nada/);
    await assert.rejects(readFile(join(root, "versiones", "login-v3.png")));
  } finally {
    await client.close();
    jira.server.close();
  }
});

test("without Jira settings the Jira tools explain how to configure them", async () => {
  const root = await mkdtemp(join(tmpdir(), "design-diff-"));
  const { client, call } = await connect({ DESIGN_DIFF_DIR: root, HOME: root, JIRA_URL: "", JIRA_EMAIL: "", JIRA_TOKEN: "" });
  try {
    const r = await call("verify_version", { pantalla: "login", ticket: "KAN-4" });
    assert.equal(r.isError, true);
    assert.match(txt(r), /Jira no está configurado/);
  } finally {
    await client.close();
  }
});
