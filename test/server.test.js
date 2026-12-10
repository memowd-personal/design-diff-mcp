import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const white = (w, h) => {
  const img = new PNG({ width: w, height: h });
  img.data.fill(255);
  return PNG.sync.write(img);
};

test("preview_version over MCP: missing export, first version, no changes, changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "design-diff-"));
  await mkdir(join(root, "inbox"));
  await mkdir(join(root, "versiones"));
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: ["src/server.js"], env: { ...process.env, DESIGN_DIFF_DIR: root } }),
  );
  const call = async (pantalla) => client.callTool({ name: "preview_version", arguments: { pantalla } });
  const firstText = (r) => r.content[0].text;

  try {
    assert.match(firstText(await call("login")), /No encontré login\.png/);

    await writeFile(join(root, "inbox", "Login.png"), white(40, 40));
    assert.match(firstText(await call("login")), /primera versión/);

    await writeFile(join(root, "versiones", "login-v1.png"), white(40, 40));
    await writeFile(join(root, "versiones", "login-v2.png"), white(40, 40));
    const same = firstText(await call("login"));
    assert.match(same, /contra login-v2\.png/); // picks the highest version, not v1
    assert.match(same, /Sin cambios/);

    const changed = PNG.sync.read(white(40, 40));
    changed.data.fill(0, 0, 40 * 4 * 4); // first 4 rows black
    await writeFile(join(root, "inbox", "Login.png"), PNG.sync.write(changed));
    const r = await call("login");
    assert.match(firstText(r), /contra login-v2\.png/);
    assert.match(firstText(r), /Cambió el 10\.00%/);
    assert.equal(r.content[1].type, "image");

    const bad = await call("../secreto");
    assert.equal(bad.isError, true);
  } finally {
    await client.close();
  }
});
