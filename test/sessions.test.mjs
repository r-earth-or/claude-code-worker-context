import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createClaudeCodePlugin, discoverClaudeWorkspaces, listClaudeSessions, readClaudeSession, sanitizeSecrets, workspaceToSlug,
} from "../dist/index.js";

function setEnvironment(t, key, value) {
  const oldValue = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (oldValue === undefined) delete process.env[key];
    else process.env[key] = oldValue;
  });
}

async function fixtureRoot(t) {
  const root = await mkdtemp(join(tmpdir(), "claude-sessions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function userLine(text, extra = {}) {
  return JSON.stringify({
    type: "user", message: { role: "user", content: text },
    uuid: randomUUID(), timestamp: "2026-11-30T03:19:26.836Z", ...extra,
  });
}

function assistantLine(blocks) {
  return JSON.stringify({
    type: "assistant", message: { role: "assistant", content: blocks },
    uuid: randomUUID(), timestamp: "2026-11-30T03:20:00.000Z",
  });
}

async function writeSession(root, workspace, sessionId, lines, mtime) {
  const dir = join(root, workspaceToSlug(workspace));
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${sessionId}.jsonl`);
  await writeFile(file, lines.join("\n") + "\n");
  // Recency ordering must not depend on write timing: filesystem mtimes can
  // share a tick or a coarse granularity, which made the sort flaky.
  if (mtime) await utimes(file, mtime, mtime);
}

test("local search can collect answers without tool calls or hidden reasoning", async t => {
  const root = await fixtureRoot(t);
  const workspace = "/tmp/sa-search";
  const id = randomUUID();
  await writeSession(root, workspace, id, [
    userLine("性能优化"),
    assistantLine([{ type: "text", text: "进度" }, { type: "tool_use", name: "Read" }]),
    assistantLine([{ type: "thinking", thinking: "private" }, { type: "text", text: "权限树优化" }]),
  ]);
  const answers = [];
  const outline = await createClaudeCodePlugin().sessions.outline(workspace, id, {
    projectsRoot: root, onAnswer: text => answers.push(text),
  });
  assert.deepEqual(answers, ["[assistant] 权限树优化"]);
  assert.ok(!JSON.stringify(outline).includes("权限树"));
});

test("workspaceToSlug matches the real Claude Code project directory naming", () => {
  // Verified against real entries in ~/.claude/projects on Linux
  // (Claude Code 2.1.332, 2026-11-30):
  //   /home/dev/work/中文目录 -> -home-dev-work-----
  //   /tmp/ro-ws-test           -> -tmp-ro-ws-test
  // Every character outside [A-Za-z0-9], including each non-ASCII UTF-16
  // unit, becomes "-"; existing hyphens pass through unchanged.
  assert.equal(workspaceToSlug("/home/dev/work/cross-device-superagent"), "-home-dev-work-cross-device-superagent");
  assert.equal(workspaceToSlug("/home/dev/work/中文目录"), "-home-dev-work-----");
  // Underscores, dots and spaces are non-alphanumeric and become dashes too.
  assert.equal(workspaceToSlug("/a_b/c.d/e f"), "-a-b-c-d-e-f");
});

test("listClaudeSessions returns sessions sorted by recency with titles from first user prompts", async t => {
  const root = await fixtureRoot(t);
  const workspace = "/tmp/sa-ws";
  const older = randomUUID();
  const newer = randomUUID();
  await writeSession(root, workspace, older, [
    JSON.stringify({ type: "mode", mode: "normal" }),
    userLine("first prompt title for the older session"),
    assistantLine([{ type: "text", text: "answer" }]),
  ], new Date("2026-11-30T03:00:00.000Z"));
  await writeSession(root, workspace, newer, [
    userLine("最新的会话标题"),
    assistantLine([{ type: "thinking", thinking: "internal", signature: "" }, { type: "text", text: "reply" }]),
  ], new Date("2026-11-30T04:00:00.000Z"));
  // Non-uuid files and non-jsonl files are ignored.
  const dir = join(root, workspaceToSlug(workspace));
  await writeFile(join(dir, "not-a-uuid.jsonl"), userLine("x"));
  await writeFile(join(dir, `${randomUUID()}.txt`), userLine("x"));

  const sessions = await listClaudeSessions(workspace, { projectsRoot: root });
  assert.equal(sessions.length, 2);
  for (const entry of sessions) {
    assert.equal(entry.resumable, true);
    assert.ok(entry.sizeBytes > 0);
    assert.ok(!Number.isNaN(Date.parse(entry.updatedAt)));
  }
  const byRecency = sessions.map(entry => entry.sessionId);
  // The mtimes are pinned explicitly in the fixture; recency ordering never
  // depends on write timing.
  assert.equal(byRecency[0], newer);
  const newerEntry = sessions.find(entry => entry.sessionId === newer);
  assert.equal(newerEntry.title, "最新的会话标题");
  const olderEntry = sessions.find(entry => entry.sessionId === older);
  assert.equal(olderEntry.title, "first prompt title for the older session");

  // Unknown workspace slug directories simply yield an empty list.
  assert.deepEqual(await listClaudeSessions("/tmp/no-such-workspace", { projectsRoot: root }), []);
});

test("listClaudeSessions skips meta and tool_result-only user entries when picking a title", async t => {
  const root = await fixtureRoot(t);
  const workspace = "/tmp/title-ws";
  const sessionId = randomUUID();
  await writeSession(root, workspace, sessionId, [
    userLine("<local-command-caveat>noise</local-command-caveat>", { isMeta: true }),
    JSON.stringify({ type: "user", isSidechain: true, message: { role: "user", content: "sidechain noise" } }),
    JSON.stringify({
      type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "out" }] },
    }),
    userLine("the real first user prompt"),
  ]);
  const [entry] = await listClaudeSessions(workspace, { projectsRoot: root });
  assert.equal(entry.title, "the real first user prompt");
});

test("listClaudeSessions tolerates corrupt jsonl heads and reports a null title", async t => {
  const root = await fixtureRoot(t);
  const workspace = "/tmp/bad-ws";
  const sessionId = randomUUID();
  await writeSession(root, workspace, sessionId, [
    "{not json at all",
    JSON.stringify({ type: "system", subtype: "informational", content: "notice" }),
    JSON.stringify({
      type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x" }] },
    }),
  ]);
  const [entry] = await listClaudeSessions(workspace, { projectsRoot: root });
  assert.equal(entry.sessionId, sessionId);
  assert.equal(entry.title, null);
});

test("listClaudeSessions caps titles at 80 characters", async t => {
  const root = await fixtureRoot(t);
  const workspace = "/tmp/long-ws";
  const sessionId = randomUUID();
  const long = "长".repeat(200);
  await writeSession(root, workspace, sessionId, [userLine(long)]);
  const [entry] = await listClaudeSessions(workspace, { projectsRoot: root });
  assert.equal([...entry.title].length, 80);
});

test("readClaudeSession extracts user/assistant text with one-line tool markers", async t => {
  const root = await fixtureRoot(t);
  const workspace = "/tmp/read-ws";
  const sessionId = randomUUID();
  await writeSession(root, workspace, sessionId, [
    JSON.stringify({ type: "mode", mode: "normal" }),
    userLine("报告 CPU 核数"),
    JSON.stringify({ type: "assistant", message: {
      role: "assistant", stop_reason: "tool_use", content: [{ type: "text", text: "这条文本跟工具调用分开保存。" }],
    } }),
    assistantLine([
      { type: "thinking", thinking: "internal chain", signature: "" },
      { type: "text", text: "让我查看一下。" },
      { type: "tool_use", name: "Bash", input: { command: "nproc" } },
    ]),
    JSON.stringify({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "8" }] },
    }),
    JSON.stringify({ type: "assistant", message: {
      role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "CPU 有 8 核。" }],
    } }),
  ]);
  const result = await readClaudeSession(workspace, sessionId, { projectsRoot: root });
  assert.equal(result.sessionId, sessionId);
  assert.equal(result.workspace, workspace);
  assert.equal(result.sourceFormat, "claude-code-jsonl");
  assert.equal(result.truncated, false);
  assert.ok(result.totalBytes > 0);
  assert.equal(result.offsetBytes, 0);
  assert.equal(result.nextOffsetBytes, result.totalBytes);
  const lines = result.excerpt.split("\n");
  assert.deepEqual(lines, [
    "[user] 报告 CPU 核数",
    "[assistant:commentary] 这条文本跟工具调用分开保存。",
    "[assistant:commentary] 让我查看一下。",
    "[tool: Bash]",
    "[tool_result x1]",
    "[assistant:final_answer] CPU 有 8 核。",
  ]);
  // Thinking blocks never leak into the excerpt.
  assert.ok(!result.excerpt.includes("internal chain"));
});

test("readClaudeSession enforces the byte cap and pages with offsets", async t => {
  const root = await fixtureRoot(t);
  const workspace = "/tmp/paged-ws";
  const sessionId = randomUUID();
  const lines = [];
  for (let index = 0; index < 40; index += 1) {
    lines.push(assistantLine([{ type: "text", text: `paragraph ${index} ` + "x".repeat(200) }]));
  }
  await writeSession(root, workspace, sessionId, lines);
  const first = await readClaudeSession(workspace, sessionId, { projectsRoot: root, limitBytes: 1024 });
  assert.equal(first.truncated, true);
  assert.ok(Buffer.byteLength(first.excerpt) <= 1024);
  assert.ok(first.nextOffsetBytes < first.totalBytes);
  // Page through the entire transcript and verify all 40 paragraphs appear once in order.
  const collected = [first.excerpt];
  let cursor = first.nextOffsetBytes;
  let truncated = first.truncated;
  while (truncated) {
    const page = await readClaudeSession(workspace, sessionId, {
      projectsRoot: root, offsetBytes: cursor, limitBytes: 1024,
    });
    assert.equal(page.offsetBytes, cursor);
    assert.ok(page.excerpt.length > 0);
    collected.push(page.excerpt);
    cursor = page.nextOffsetBytes;
    truncated = page.truncated;
  }
  const combined = collected.join("\n");
  for (let index = 0; index < 40; index += 1) {
    const matches = combined.match(new RegExp(`paragraph ${index} x+`, "g")) ?? [];
    assert.equal(matches.length, 1, `paragraph ${index} appears exactly once`);
  }
  // limitBytes beyond the hard cap is rejected even when asked politely.
  await assert.rejects(
    readClaudeSession(workspace, sessionId, { projectsRoot: root, limitBytes: 64 * 1024 + 1 }),
    /limitBytes/,
  );
});

test("readClaudeSession rejects non-UUID session ids and path traversal attempts", async t => {
  const root = await fixtureRoot(t);
  const workspace = "/tmp/secure-ws";
  for (const bad of ["../..", "..%2f..", "not-a-uuid", `${randomUUID()}/../x`, ""]) {
    await assert.rejects(readClaudeSession(workspace, bad, { projectsRoot: root }), /UUID/);
  }
  // A well-formed UUID that has no transcript on disk is a plain IO failure.
  await assert.rejects(readClaudeSession(workspace, randomUUID(), { projectsRoot: root }), /ENOENT/);
  // Invalid workspace input is rejected before touching the filesystem.
  for (const badWorkspace of ["", "  ", "x\0y", "x".repeat(4097)]) {
    await assert.rejects(readClaudeSession(badWorkspace, randomUUID(), { projectsRoot: root }), /workspace/);
    await assert.rejects(listClaudeSessions(badWorkspace, { projectsRoot: root }), /workspace/);
  }
});

test("titles skip slash-command wrappers and local-command output", async t => {
  const root = await fixtureRoot(t);
  const workspace = "/tmp/slash-ws";
  const sessionId = randomUUID();
  await writeSession(root, workspace, sessionId, [
    userLine("<command-name>/review</command-name>"),
    userLine("<command-message>review</command-message><command-args>src</command-args>"),
    userLine("<local-command-stdout>some output</local-command-stdout>"),
    userLine("the first real user words"),
  ]);
  const [entry] = await listClaudeSessions(workspace, { projectsRoot: root });
  assert.equal(entry.title, "the first real user words");
});

test("readClaudeSession serves an oversized single message truncated but never skips it", async t => {
  const root = await fixtureRoot(t);
  const workspace = "/tmp/huge-ws";
  const sessionId = randomUUID();
  // The giant message alone (12 KB) exceeds the page, so no arrangement of
  // lines can make it fit whole: it must surface as a truncated fragment
  // rather than vanish or wedge paging.
  await writeSession(root, workspace, sessionId, [
    userLine("before the giant"),
    assistantLine([{ type: "text", text: "z".repeat(12_000) }]),
    assistantLine([{ type: "text", text: "after the giant" }]),
  ]);
  const first = await readClaudeSession(workspace, sessionId, { projectsRoot: root, limitBytes: 2048 });
  assert.equal(first.truncated, true);
  assert.ok(first.excerpt.startsWith("[user] before the giant\n"));
  // The oversized message cannot fit whole on any page, so it is served as a
  // truncated head fragment inside the limit rather than vanishing, and the
  // scan advances past the whole source line.
  assert.ok(first.excerpt.includes("[assistant] zzz"));
  assert.ok(first.excerpt.endsWith("…[truncated]"));
  assert.equal(first.excerpt.includes("after the giant"), false);
  assert.ok(Buffer.byteLength(first.excerpt) <= 2048);
  assert.ok(first.nextOffsetBytes < first.totalBytes);

  const second = await readClaudeSession(workspace, sessionId, {
    projectsRoot: root, offsetBytes: first.nextOffsetBytes, limitBytes: 2048,
  });
  assert.equal(second.truncated, false);
  assert.ok(second.excerpt.includes("[assistant] after the giant"));
  // No content was silently skipped: the giant appeared exactly once across
  // the pages (as its head fragment) and paging never looped on it.
  assert.ok(!second.excerpt.includes("zzzz"));
  assert.equal(second.nextOffsetBytes, second.totalBytes);

  // A limit too small even for the marker plus one byte still advances and
  // never exceeds the limit.
  const tiny = await readClaudeSession(workspace, sessionId, {
    projectsRoot: root, offsetBytes: first.nextOffsetBytes, limitBytes: 1,
  });
  assert.equal(tiny.truncated, true);
  assert.ok(Buffer.byteLength(tiny.excerpt) <= 1);
  assert.ok(tiny.nextOffsetBytes > tiny.offsetBytes);
});

test("readClaudeSession applies redaction before the byte limit, never after", async t => {
  const root = await fixtureRoot(t);
  const workspace = "/tmp/cap-ws";
  const sessionId = randomUUID();
  // The raw message is far over the limit, but redaction shrinks it to almost
  // nothing. Because the limit is enforced on the redacted text, the message
  // is served whole instead of being truncated to a fragment.
  await writeSession(root, workspace, sessionId, [
    assistantLine([{ type: "text", text: "token: " + "a".repeat(3000) }]),
  ]);
  const result = await readClaudeSession(workspace, sessionId, { projectsRoot: root, limitBytes: 512 });
  assert.equal(result.truncated, false);
  assert.equal(result.excerpt, "[assistant] token: [redacted]");
  assert.ok(Buffer.byteLength(result.excerpt) <= 512);
});

test("readClaudeSession omits command wrappers from the excerpt", async t => {
  const root = await fixtureRoot(t);
  const workspace = "/tmp/cmd-ws";
  const sessionId = randomUUID();
  await writeSession(root, workspace, sessionId, [
    userLine("<command-name>/init</command-name>"),
    userLine("plain user words"),
  ]);
  const result = await readClaudeSession(workspace, sessionId, { projectsRoot: root });
  assert.ok(!result.excerpt.includes("command-name"));
  assert.ok(result.excerpt.includes("[user] plain user words"));
});

test("readClaudeSession redacts credentials through sanitizeSecrets", async t => {
  const root = await fixtureRoot(t);
  const workspace = "/tmp/secret-ws";
  const sessionId = randomUUID();
  const envSecret = "env-secret-value-1234567890";
  setEnvironment(t, "SUPERAGENT_TEST_TOKEN", envSecret);
  await writeSession(root, workspace, sessionId, [
    userLine(` Bearer abcdef123456token\r\nsecond line uses sk-1234567890abcdef and ${envSecret}`),
    assistantLine([{ type: "text", text: 'password: "hunter2pass" and api_key=abcdef123456' }]),
    assistantLine([{ type: "text", text: "visit https://user:passw0rd@example.com/x" }]),
  ]);
  const result = await readClaudeSession(workspace, sessionId, { projectsRoot: root });
  assert.ok(!result.excerpt.includes("abcdef123456token"));
  assert.ok(!result.excerpt.includes("sk-1234567890abcdef"));
  assert.ok(!result.excerpt.includes(envSecret));
  assert.ok(!result.excerpt.includes("hunter2pass"));
  assert.ok(!result.excerpt.includes("user:passw0rd@"));
  assert.ok(result.excerpt.includes("[redacted]"));
});

test("sanitizeSecrets preserves token usage counters while redacting secrets", () => {
  assert.equal(
    sanitizeSecrets("usage input_tokens=1200 output_tokens=340 max_tokens=4096 api_key=secret_123456"),
    "usage input_tokens=1200 output_tokens=340 max_tokens=4096 api_key=[redacted]",
  );
});

test("large session files stop title scan at the header byte window", async t => {
  const root = await fixtureRoot(t);
  const workspace = "/tmp/big-ws";
  const sessionId = randomUUID();
  // Place >64 KiB of filler before the first user message to verify TITLE_SCAN_BYTES truncation.
  const filler = assistantLine([{ type: "text", text: "y".repeat(4096) }]);
  const lines = [];
  for (let index = 0; index < 32; index += 1) lines.push(filler);
  lines.push(userLine("title past the initial scan window"));
  await writeSession(root, workspace, sessionId, lines);
  const [entry] = await listClaudeSessions(workspace, { projectsRoot: root });
  assert.equal(entry.title, null);
  assert.ok(entry.sizeBytes > 128 * 1024);
});

test("readClaudeSession supports tail mode returning newest chronological messages", async t => {
  const root = await fixtureRoot(t);
  const workspace = "/tmp/tail-ws";
  const sessionId = randomUUID();
  const lines = [
    userLine("oldest question one " + "a".repeat(120)),
    assistantLine([{ type: "text", text: "oldest answer one " + "b".repeat(120) }]),
    userLine("middle question two"),
    assistantLine([{ type: "text", text: "middle answer two" }]),
    userLine("latest question three"),
    assistantLine([{ type: "text", text: "latest answer three" }]),
  ];
  await writeSession(root, workspace, sessionId, lines);
  const result = await readClaudeSession(workspace, sessionId, { projectsRoot: root, tail: true, limitBytes: 200 });
  assert.equal(result.truncated, true);
  assert.ok(result.servedBytes <= 200);
  assert.equal(result.nextOffsetBytes, result.totalBytes);
  assert.doesNotMatch(result.excerpt, /oldest question one/);
  assert.match(result.excerpt, /latest question three/);
  assert.match(result.excerpt, /latest answer three/);
  assert.ok(
    result.excerpt.indexOf("latest question three") < result.excerpt.indexOf("latest answer three"),
    "tail messages keep chronological order",
  );
});

test("discoverClaudeWorkspaces extracts existing non-tmp workspace paths ordered by recency", async t => {
  const root = await fixtureRoot(t);
  // Real non-tmp directory for workspace discovery (tmpdir() is filtered out).
  const realDir = join(process.cwd(), `.tmp-discover-${randomUUID()}`);
  await mkdir(realDir, { recursive: true });
  t.after(() => rm(realDir, { recursive: true, force: true }));

  const missingDir = join(process.cwd(), `.tmp-missing-${randomUUID()}`);
  await writeSession(root, missingDir, randomUUID(), [
    JSON.stringify({ type: "user", cwd: missingDir, message: { role: "user", content: "missing" } }),
  ]);
  await writeSession(root, realDir, randomUUID(), [
    JSON.stringify({ type: "user", cwd: realDir, message: { role: "user", content: "valid" } }),
  ]);

  const workspaces = await discoverClaudeWorkspaces(root);
  assert.deepEqual(workspaces, [realDir]);
  assert.deepEqual(await discoverClaudeWorkspaces(join(root, "does-not-exist")), []);
});
