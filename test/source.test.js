import { test } from "node:test";
import assert from "node:assert/strict";
import { lineDiff, readZip, screenSource } from "../src/source.js";
import { makeZip } from "./zip.js";

test("readZip reads stored and deflated entries, skipping folders", () => {
  for (const deflate of [false, true]) {
    const files = readZip(makeZip({ "a/": "", "a/login.dc.html": "<p>hola</p>", "canvas.json": "{}" }, { deflate }));
    assert.deepEqual([...files.keys()], ["a/login.dc.html", "canvas.json"]);
    assert.equal(files.get("a/login.dc.html").toString(), "<p>hola</p>");
  }
  assert.throws(() => readZip(Buffer.from("not a zip")), /zip válido/);
});

test("screenSource maps the artboard title through canvas.json and ignores _runtime", () => {
  const canvas = JSON.stringify({ artboards: [{ file: "inicio.dc.html", title: "Login" }] });
  const zip = makeZip({ "canvas.json": canvas, "inicio.dc.html": "real", "_runtime/login.dc.html": "runtime", "login.dc.html": "decoy" });
  assert.equal(screenSource(zip, "login"), "real");
  assert.equal(screenSource(makeZip({ "_runtime/login.dc.html": "runtime" }), "login"), null);
  assert.equal(screenSource(makeZip({ "login.dc.html": "por nombre" }), "login"), "por nombre");
});

test("lineDiff reports only the changed lines with their numbers", () => {
  assert.deepEqual(lineDiff("a\nb\nc", "a\nb\nc"), []);
  assert.deepEqual(lineDiff("a\nb\nc", "a\nb\nSSO\nc"), [{ type: "+", line: 3, text: "SSO" }]);
  assert.deepEqual(lineDiff("a\nb\nc", "a\nB\nc"), [
    { type: "-", line: 2, text: "b" },
    { type: "+", line: 2, text: "B" },
  ]);
});
