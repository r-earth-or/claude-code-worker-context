import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { outlineClaudeSession, readProjectDocs, workspaceToSlug } from "../dist/index.js";

async function fixtureRoot(t) {
  const root = await mkdtemp(join(tmpdir(), "claude-index-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const user = (content, extra = {}) => JSON.stringify({ type: "user", message: { role: "user", content }, ...extra });
const assistant = text => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });

async function seed(root, workspace, lines) {
  const sessionId = randomUUID();
  const dir = join(root, workspaceToSlug(workspace));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${sessionId}.jsonl`), lines.join("\n") + "\n");
  return sessionId;
}

test("an outline keeps the AI title, the user's prompts and the compaction summary", async t => {
  const root = await fixtureRoot(t);
  const workspace = "/srv/app";
  const prompts = ["第一个请求", "二", "三", "四", "五", "六", "七"];
  const sessionId = await seed(root, workspace, [
    user(prompts[0]),
    assistant("assistant text is skipped"),
    JSON.stringify({ type: "ai-title", aiTitle: "旧标题", sessionId: "x" }),
    user("<command-name>/clear</command-name>"),
    ...prompts.slice(1).map(text => user(text)),
    user("This session is being continued from a previous conversation.\n\nSummary:\n用户在重构 api_key=sk-abcdefghijklmnopqrstuvwxyz123456 的鉴权", { isCompactSummary: true }),
    JSON.stringify({ type: "ai-title", aiTitle: "重构鉴权", sessionId: "x" }),
  ]);
  const outline = await outlineClaudeSession(workspace, sessionId, { projectsRoot: root });
  assert.equal(outline.aiTitle, "重构鉴权", "the latest AI title wins");
  assert.equal(outline.firstPrompt, "第一个请求");
  assert.equal(outline.userTurns, 7, "command echoes and compaction summaries are not turns");
  assert.deepEqual(outline.recentPrompts, ["三", "四", "五", "六", "七"]);
  assert.match(outline.compactSummary, /^用户在重构/, "the summary preamble is dropped");
  assert.doesNotMatch(outline.compactSummary, /sk-abcdef/, "secrets are redacted");
  assert.equal(outline.fromCenter, false);
});

test("an outline flags center-started sessions and short sessions keep the first prompt out of recent", async t => {
  const root = await fixtureRoot(t);
  const workspace = "/srv/app";
  const center = await seed(root, workspace, [user('{"source":"center","action":"start","taskId":"t-1"}'), user("继续")]);
  const outline = await outlineClaudeSession(workspace, center, { projectsRoot: root });
  assert.equal(outline.fromCenter, true);
  assert.deepEqual(outline.recentPrompts, ["继续"]);
  assert.equal(outline.aiTitle, null);
  assert.equal(outline.compactSummary, null);
  await assert.rejects(outlineClaudeSession(workspace, "not-a-uuid", { projectsRoot: root }), /UUID/);
});

test("project docs read the root and direct subdirectories, condensing manifests and skipping noise", async t => {
  const workspace = await fixtureRoot(t);
  await writeFile(join(workspace, "README.md"), "# 根项目\n");
  await mkdir(join(workspace, ".claude"));
  await writeFile(join(workspace, ".claude", "CLAUDE.md"), "回答用中文\n");
  await mkdir(join(workspace, "api"));
  await writeFile(join(workspace, "api", "AGENTS.md"), "先跑测试\n");
  await writeFile(join(workspace, "api", "package.json"), JSON.stringify({
    name: "api", description: "接口服务", scripts: { test: "node --test" }, dependencies: { zod: "^3" }, files: ["dist"], version: "1.0.0",
  }));
  await mkdir(join(workspace, "node_modules", "dep"), { recursive: true });
  await writeFile(join(workspace, "node_modules", "dep", "README.md"), "dependency readme");
  await mkdir(join(workspace, ".hidden"));
  await writeFile(join(workspace, ".hidden", "README.md"), "hidden");
  const outside = await fixtureRoot(t);
  await writeFile(join(outside, "README.md"), "outside the workspace");
  await symlink(outside, join(workspace, "linked"));
  await mkdir(join(workspace, "big"));
  await writeFile(join(workspace, "big", "README.md"), "x".repeat(20000));

  const docs = await readProjectDocs(workspace);
  assert.deepEqual(docs.files.map(file => file.path), [
    "README.md", ".claude/CLAUDE.md", "api/AGENTS.md", "api/package.json", "big/README.md",
  ]);
  assert.deepEqual(docs.subdirs, ["api", "big"], "hidden, dependency and symlinked folders are skipped");
  const manifest = JSON.parse(docs.files.find(file => file.path === "api/package.json").text);
  assert.deepEqual([manifest.name, manifest.description, manifest.scripts, manifest.dependencies], ["api", "接口服务", ["test"], ["zod"]]);
  assert.equal(manifest.version, undefined);
  const big = docs.files.find(file => file.path === "big/README.md");
  assert.deepEqual([big.truncated, big.bytes, big.text.length], [true, 20000, 6 * 1024]);
  await assert.rejects(readProjectDocs("relative/path"), /invalid/);
});
