import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Jira Cloud REST v3 over native fetch. Credentials come from the extension's settings (env),
// or for local development from ~/.design-diff-jira (KEY=value lines). The token is never logged.
export function jiraConfig() {
  const env = { ...process.env };
  // An unfilled extension setting may arrive as the literal "${user_config.…}" placeholder.
  for (const k of ["JIRA_URL", "JIRA_EMAIL", "JIRA_TOKEN"]) if (env[k]?.startsWith("${")) env[k] = "";
  if (!env.JIRA_TOKEN) {
    try {
      for (const line of readFileSync(join(homedir(), ".design-diff-jira"), "utf8").split("\n")) {
        const m = line.match(/^(JIRA_\w+)=(.*)$/);
        if (m && !env[m[1]]) env[m[1]] = m[2].trim();
      }
    } catch {}
  }
  const { JIRA_URL, JIRA_EMAIL, JIRA_TOKEN } = env;
  if (!JIRA_URL || !JIRA_EMAIL || !JIRA_TOKEN) return null;
  return {
    url: JIRA_URL.replace(/\/+$/, "").replace(/\/jira\/.*$/, ""), // accepts a pasted browser URL too
    auth: "Basic " + Buffer.from(`${JIRA_EMAIL}:${JIRA_TOKEN}`).toString("base64"),
    reviewStatus: env.JIRA_REVIEW_STATUS || "En revisión",
  };
}

async function call(cfg, path, { method = "GET", body, headers = {} } = {}) {
  const res = await fetch(cfg.url + path, {
    method,
    body,
    headers: { Authorization: cfg.auth, Accept: "application/json", ...headers },
  });
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 300);
    const err = new Error(`Jira respondió ${res.status} en ${method} ${path}: ${detail}`);
    err.status = res.status;
    throw err;
  }
  return res.status === 204 ? null : res.headers.get("content-type")?.includes("json") ? res.json() : Buffer.from(await res.arrayBuffer());
}

export const getIssue = (cfg, key) => call(cfg, `/rest/api/3/issue/${key}?fields=summary,status,attachment`);

export async function attach(cfg, key, files) {
  const form = new FormData();
  for (const { name, data, type } of files) form.append("file", new Blob([data], { type }), name);
  return call(cfg, `/rest/api/3/issue/${key}/attachments`, { method: "POST", body: form, headers: { "X-Atlassian-Token": "no-check" } });
}

export const download = (cfg, attachment) => call(cfg, `/rest/api/3/attachment/content/${attachment.id}`, { headers: { Accept: "*/*" } });

// Comment in Atlassian Document Format: plain paragraphs plus an optional code block.
export function comment(cfg, key, paragraphs, code) {
  const content = paragraphs.map((t) => ({ type: "paragraph", content: [{ type: "text", text: t }] }));
  if (code) content.push({ type: "codeBlock", attrs: { language: "diff" }, content: [{ type: "text", text: code }] });
  return call(cfg, `/rest/api/3/issue/${key}/comment`, {
    method: "POST",
    body: JSON.stringify({ body: { type: "doc", version: 1, content } }),
    headers: { "Content-Type": "application/json" },
  });
}

// Moves the ticket to the review status if a transition leads there; returns the status name or null.
export async function moveToReview(cfg, key) {
  const { transitions } = await call(cfg, `/rest/api/3/issue/${key}/transitions`);
  const t = transitions.find((t) => t.to?.name?.toLowerCase() === cfg.reviewStatus.toLowerCase());
  if (!t) return null;
  await call(cfg, `/rest/api/3/issue/${key}/transitions`, {
    method: "POST",
    body: JSON.stringify({ transition: { id: t.id } }),
    headers: { "Content-Type": "application/json" },
  });
  return t.to.name;
}
