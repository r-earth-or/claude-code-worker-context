import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createClaudeCodePlugin, pathEnvValue, resolveExecutable } from "../dist/index.js";

/**
 * Fake of @anthropic-ai/claude-agent-sdk query(): replays a script of
 * SDKMessage objects and records prompt/option/control calls. The stream ends
 * when the script is exhausted and either the prompt input closed (like the
 * real CLI exiting on stdin EOF) or the query was closed. emit() appends
 * messages mid-run; factory.calls/factory.emit are bound once invoked.
 */
function fakeQuery(script, fn) {
  const calls = { prompt: undefined, options: undefined, streamed: [], interrupt: 0, setPermissionMode: [], close: 0 };
  let closed = false;
  let promptEnded = false;
  let wake = null;
  const emit = message => {
    script.push(message);
    wake?.();
  };
  const q = {
    emit,
    async next() {
      while (script.length === 0 && !closed && !promptEnded) {
        await new Promise(resolve => { wake = resolve; });
      }
      wake = null;
      if (script.length > 0) return { value: script.shift(), done: false };
      return { value: undefined, done: true };
    },
    async return() {
      closed = true;
      wake?.();
      return { value: undefined, done: true };
    },
    async throw(error) { throw error; },
    [Symbol.asyncIterator]() { return this; },
    async interrupt() {
      calls.interrupt += 1;
      return undefined;
    },
    async setPermissionMode(mode) {
      calls.setPermissionMode.push(mode);
      return { mode };
    },
    async streamInput(stream) {
      for await (const item of stream) calls.streamed.push(item);
      promptEnded = true;
      wake?.();
    },
    close() {
      calls.close += 1;
      closed = true;
      wake?.();
    },
  };
  const factory = params => {
    calls.prompt = params.prompt;
    calls.options = params.options;
    // The real SDK drains the prompt stream; so does this fake, so tests can
    // observe streamed user messages (initial prompt and steers).
    if (params.prompt && typeof params.prompt !== "string" && params.prompt[Symbol.asyncIterator]) {
      void q.streamInput(params.prompt);
    } else {
      promptEnded = true;
    }
    fn?.(q);
    return q;
  };
  factory.calls = calls;
  factory.emit = emit;
  factory.q = q;
  return factory;
}

const init = sessionId => ({
  type: "system", subtype: "init", session_id: sessionId,
  apiKeySource: "none", claude_code_version: "2.1.347", cwd: "/tmp", tools: [],
  mcp_servers: [], model: "m", permissionMode: "auto", slash_commands: [],
  output_style: "default", skills: [], plugins: [], uuid: randomUUID(),
});

const assistant = (text, extra = []) => ({
  type: "assistant",
  message: { role: "assistant", content: [{ type: "text", text }, ...extra] },
  parent_tool_use_id: null, uuid: randomUUID(), session_id: randomUUID(),
});

const userResult = () => ({
  type: "user",
  message: { role: "user", content: [{ type: "tool_result", content: "ok" }] },
  parent_tool_use_id: null, session_id: randomUUID(),
});

const success = (sessionId, result) => ({
  type: "result", subtype: "success", session_id: sessionId, result,
  duration_ms: 1, duration_api_ms: 1, is_error: false, num_turns: 1,
  stop_reason: "end_turn", total_cost_usd: 0, usage: {}, modelUsage: {},
  permission_denials: [], uuid: randomUUID(),
});

const errorResult = (sessionId, subtype, errors) => ({
  type: "result", subtype, session_id: sessionId,
  duration_ms: 1, duration_api_ms: 1, is_error: true, num_turns: 1,
  stop_reason: null, total_cost_usd: 0, usage: {}, modelUsage: {},
  permission_denials: [], errors, uuid: randomUUID(),
});

async function fixture(t) {
  const workspace = await mkdtemp(join(tmpdir(), "claude-sdk-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  return {
    workspace,
    input: {
      workspace, taskId: randomUUID(), bindingId: randomUUID(), harnessSessionRef: randomUUID(),
      reportCommand: join(workspace, "report"), goal: "run the tests",
      brief: { operation: "execute", scope: "workspace", completion: "done", evidence: "output" },
    },
  };
}

const canUseToolCall = (calls, toolName, input) =>
  calls.options.canUseTool(toolName, input, { signal: new AbortController().signal, toolUseID: "toolu_1" });

async function waitFor(predicate, tries = 400) {
  for (let i = 0; i < tries; i++) {
    const value = predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return predicate();
}

test("SDK mode starts a session with the proposed id, streams progress and returns the result", async t => {
  const { workspace, input } = await fixture(t);
  const impl = fakeQuery([]);
  const plugin = createClaudeCodePlugin({ queryImpl: impl });
  const started = [];
  const progress = [];
  const tools = [];
  const activities = [];
  const run = plugin.start({
    ...input,
    onNativeStarted: id => started.push(id),
    onProgress: entry => progress.push(entry),
    onActiveTool: name => tools.push(name),
    onActivity: kind => activities.push(kind),
  });
  const calls = await waitFor(() => impl.calls.options && impl.calls);
  assert.equal(typeof calls.options.canUseTool, "function");
  assert.equal(calls.options.cwd, workspace);
  assert.equal(calls.options.sessionId, input.harnessSessionRef);
  assert.equal(calls.options.resume, undefined);
  assert.equal(calls.options.permissionMode, "auto", "briefed runs default to auto so canUseTool is invoked");
  assert.equal(calls.options.systemPrompt.type, "preset");
  assert.equal(calls.options.systemPrompt.snapshot, false);
  assert.match(calls.options.systemPrompt.append, /委派/);

  // The goal travels as a streamed user message, never on the command line.
  const first = await waitFor(() => calls.streamed[0]);
  assert.equal(first.type, "user");
  const payload = JSON.parse(first.message.content);
  assert.equal(payload.source, "center");
  assert.equal(payload.goal, input.goal);
  assert.deepEqual(payload.brief, input.brief);

  impl.emit(init(input.harnessSessionRef));
  impl.emit(assistant("checking files", [{ type: "tool_use", name: "Bash" }]));
  impl.emit(userResult());
  impl.emit(success(input.harnessSessionRef, "all green"));

  assert.deepEqual(await run, { summary: "all green" });
  assert.deepEqual(started, [input.harnessSessionRef]);
  assert.ok(progress.some(p => p.kind === "commentary" && p.text === "checking files"));
  assert.ok(progress.some(p => p.kind === "tools" && p.text === "Bash"));
  assert.ok(tools.includes("Bash"));
  assert.equal(tools.at(-1), null);
  assert.equal(activities.at(-1), "result");
});

test("SDK mode resumes via the resume option and manual runs map to default + allowedTools", async t => {
  const { input } = await fixture(t);
  const impl = fakeQuery([]);
  const plugin = createClaudeCodePlugin({ queryImpl: impl });
  const run = plugin.resume({ ...input, brief: { ...input.brief, operation: "reply" } });
  const calls = await waitFor(() => impl.calls.options && impl.calls);
  assert.equal(calls.options.resume, input.harnessSessionRef);
  assert.equal(calls.options.sessionId, undefined);
  impl.emit(init(input.harnessSessionRef));
  impl.emit(success(input.harnessSessionRef, "resumed done"));
  assert.deepEqual(await run, { summary: "resumed done" });

  // A run without a brief keeps the manual semantics: permissionMode "default"
  // plus an allow rule limited to the report command.
  const impl2 = fakeQuery([]);
  const manual = createClaudeCodePlugin({ queryImpl: impl2 });
  const ref = randomUUID();
  const manualRun = manual.start({ ...input, brief: undefined, harnessSessionRef: ref });
  const calls2 = await waitFor(() => impl2.calls.options && impl2.calls);
  assert.equal(calls2.options.permissionMode, "default");
  assert.deepEqual(calls2.options.allowedTools, [`Bash(${input.reportCommand} *)`]);
  impl2.emit(init(ref));
  impl2.emit(success(ref, "manual done"));
  assert.deepEqual(await manualRun, { summary: "manual done" });
});

test("SDK mode delivers a steer as a streamed user message without a new query", async t => {
  const { input } = await fixture(t);
  const impl = fakeQuery([]);
  const plugin = createClaudeCodePlugin({ queryImpl: impl });
  let steer;
  const run = plugin.start({ ...input, registerSteer: handler => { steer = handler; } });
  const calls = await waitFor(() => impl.calls.options && impl.calls);
  await waitFor(() => calls.streamed.length >= 1 && calls.streamed);
  impl.emit(init(input.harnessSessionRef));
  impl.emit(assistant("first pass working"));
  await steer("switch to tests");
  const steered = await waitFor(() => calls.streamed.length >= 2 && calls.streamed.at(-1));
  const payload = JSON.parse(steered.message.content);
  assert.equal(payload.source, "center");
  assert.equal(payload.action, "reply");
  assert.equal(payload.goal, "switch to tests");
  impl.emit(success(input.harnessSessionRef, "steered final"));
  assert.deepEqual(await run, { summary: "steered final" });
  await assert.rejects(steer("too late"), /cannot steer/);
});

test("abort interrupts and closes the SDK query and rejects as cancelled", async t => {
  const { input } = await fixture(t);
  const impl = fakeQuery([]);
  const plugin = createClaudeCodePlugin({ queryImpl: impl });
  const controller = new AbortController();
  const run = plugin.start({ ...input, signal: controller.signal });
  const calls = await waitFor(() => impl.calls.options && impl.calls);
  impl.emit(init(input.harnessSessionRef));
  impl.emit(assistant("working"));
  controller.abort();
  await assert.rejects(run, { message: "cancelled by user" });
  assert.equal(calls.interrupt, 1);
  assert.ok(calls.close >= 1);
  assert.equal(calls.options.abortController.signal.aborted, true);
});

test("AskUserQuestion goes to askCenter and the answer becomes tool answers", async t => {
  const { input } = await fixture(t);
  const impl = fakeQuery([]);
  const plugin = createClaudeCodePlugin({ queryImpl: impl });
  const asked = [];
  const run = plugin.start({
    ...input,
    askCenter: async question => {
      asked.push(question);
      return { text: "use vitest" };
    },
  });
  const calls = await waitFor(() => impl.calls.options && impl.calls);
  impl.emit(init(input.harnessSessionRef));
  impl.emit(assistant("I need to pick a test runner"));
  const toolInput = {
    questions: [{
      question: "Which test runner?",
      header: "Runner",
      options: [{ label: "vitest", description: "fast" }, { label: "jest", description: "classic" }],
      multiSelect: false,
    }],
  };
  const permission = await canUseToolCall(calls, "AskUserQuestion", toolInput);
  assert.deepEqual(asked, [{
    kind: "question",
    text: "Which test runner?",
    options: ["vitest", "jest"],
  }]);
  assert.equal(permission.behavior, "allow");
  assert.deepEqual(permission.updatedInput.answers, { "Which test runner?": "use vitest" });
  impl.emit(success(input.harnessSessionRef, "chose vitest"));
  assert.deepEqual(await run, { summary: "chose vitest" });
});

test("askCenter null hands the question back as a report and ends the turn", async t => {
  const { input } = await fixture(t);
  const impl = fakeQuery([]);
  const plugin = createClaudeCodePlugin({ queryImpl: impl });
  const run = plugin.start({ ...input, askCenter: async () => null });
  const calls = await waitFor(() => impl.calls.options && impl.calls);
  impl.emit(init(input.harnessSessionRef));
  const permission = await canUseToolCall(calls, "AskUserQuestion", {
    questions: [{ question: "Proceed?", header: "Q", options: [{ label: "yes", description: "" }, { label: "no", description: "" }], multiSelect: false }],
  });
  assert.equal(permission.behavior, "deny");
  const outcome = await run;
  assert.equal(outcome.report?.kind, "question");
  assert.match(outcome.report.text, /Proceed\?/);
  assert.equal(calls.interrupt, 1);
  assert.ok(calls.close >= 1);

  // A missing askCenter behaves the same.
  const impl2 = fakeQuery([]);
  const plugin2 = createClaudeCodePlugin({ queryImpl: impl2 });
  const run2 = plugin2.start({ ...input, askCenter: undefined });
  const calls2 = await waitFor(() => impl2.calls.options && impl2.calls);
  impl2.emit(init(input.harnessSessionRef));
  await canUseToolCall(calls2, "AskUserQuestion", { questions: [{ question: "Color?", header: "C", options: [], multiSelect: false }] });
  const outcome2 = await run2;
  assert.equal(outcome2.report?.kind, "question");
  assert.match(outcome2.report.text, /Color\?/);
});

test("plan_first runs start in plan mode and ExitPlanMode approval switches to the execution mode", async t => {
  const { input } = await fixture(t);
  const impl = fakeQuery([]);
  const plugin = createClaudeCodePlugin({ queryImpl: impl });
  const brief = { ...input.brief, planFirst: true };
  const approvals = [];
  const commentary = [];
  const run = plugin.start({
    ...input, brief,
    onProgress: entry => commentary.push(entry),
    askCenter: async question => {
      approvals.push(question);
      return { approved: true, text: "" };
    },
  });
  const calls = await waitFor(() => impl.calls.options && impl.calls);
  assert.equal(calls.options.permissionMode, "plan");
  impl.emit(init(input.harnessSessionRef));
  impl.emit(assistant("Plan: 1. read code 2. patch bug 3. run tests"));
  await waitFor(() => commentary.some(p => p.text.includes("Plan: 1.")));
  const permission = await canUseToolCall(calls, "ExitPlanMode", {});
  assert.deepEqual(approvals, [{ kind: "plan_approval", text: "Plan: 1. read code 2. patch bug 3. run tests" }]);
  assert.equal(permission.behavior, "allow");
  assert.deepEqual(calls.setPermissionMode, ["auto"]);
  impl.emit(success(input.harnessSessionRef, "implemented"));
  assert.deepEqual(await run, { summary: "implemented" });
});

test("plan_first rejection denies ExitPlanMode with the feedback text", async t => {
  const { input } = await fixture(t);
  const impl = fakeQuery([]);
  const plugin = createClaudeCodePlugin({ queryImpl: impl });
  const commentary = [];
  const run = plugin.start({
    ...input, brief: { ...input.brief, planFirst: true },
    onProgress: entry => commentary.push(entry),
    askCenter: async () => ({ approved: false, text: "cover the rollback path" }),
  });
  const calls = await waitFor(() => impl.calls.options && impl.calls);
  assert.equal(calls.options.permissionMode, "plan");
  impl.emit(init(input.harnessSessionRef));
  impl.emit(assistant("Plan: patch it"));
  await waitFor(() => commentary.some(p => p.text.includes("Plan: patch it")));
  const permission = await canUseToolCall(calls, "ExitPlanMode", {});
  assert.equal(permission.behavior, "deny");
  assert.match(permission.message, /^cover the rollback path/);
  assert.match(permission.message, /submit it again with ExitPlanMode/);
  assert.deepEqual(calls.setPermissionMode, []);
  impl.emit(success(input.harnessSessionRef, "revised plan"));
  assert.deepEqual(await run, { summary: "revised plan" });
});

test("a result error subtype rejects with its errors", async t => {
  const { input } = await fixture(t);
  const impl = fakeQuery([]);
  const plugin = createClaudeCodePlugin({ queryImpl: impl });
  const run = plugin.start(input);
  const calls = await waitFor(() => impl.calls.options && impl.calls);
  impl.emit(init(input.harnessSessionRef));
  impl.emit(errorResult(input.harnessSessionRef, "error_during_execution", ["model missing"]));
  try {
    await run;
    assert.fail("error result must reject");
  } catch (err) {
    assert.match(err.message, /claude run failed: error_during_execution/);
    assert.match(String(err.cause), /model missing/);
  }
});

test("no init within the startup timeout rejects", async t => {
  const { input } = await fixture(t);
  const plugin = createClaudeCodePlugin({
    queryImpl: fakeQuery([]),
    idleTimeoutMs: 60,
  });
  await assert.rejects(plugin.start(input), /no native progress.*during startup/);
});

test("plan_first gates every changing tool until the plan is approved and sends the plan file to the center", async t => {
  const { input } = await fixture(t);
  const plansDir = join(homedir(), ".claude", "plans");
  await mkdir(plansDir, { recursive: true });
  const planPath = join(plansDir, `superagent-test-${randomUUID()}.md`);
  t.after(() => rm(planPath, { force: true }));
  const impl = fakeQuery([]);
  const plugin = createClaudeCodePlugin({ queryImpl: impl });
  const approvals = [];
  const run = plugin.start({
    ...input, brief: { ...input.brief, planFirst: true },
    askCenter: async question => { approvals.push(question); return { approved: true, text: "" }; },
  });
  const calls = await waitFor(() => impl.calls.options && impl.calls);
  const gate = calls.options.hooks.PreToolUse[0].hooks[0];
  const decide = async (tool, toolInput = {}) =>
    (await gate({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: toolInput, tool_use_id: "t" }, "t", { signal: new AbortController().signal }))
      .hookSpecificOutput?.permissionDecision ?? "pass";
  assert.equal(await decide("Bash", { command: "printf hi > x" }), "deny");
  assert.equal(await decide("Write", { file_path: join(input.workspace, "x"), content: "hi" }), "deny");
  assert.equal(await decide("Read", { file_path: join(input.workspace, "x") }), "pass");
  assert.equal(await decide("Write", { file_path: planPath, content: "# Plan\nwrite x" }), "pass");
  impl.emit(init(input.harnessSessionRef));
  await writeFile(planPath, "# Plan\nwrite x\nthen verify");
  impl.emit({
    type: "assistant", session_id: input.harnessSessionRef, parent_tool_use_id: null, uuid: randomUUID(),
    message: { role: "assistant", content: [{ type: "tool_use", id: "w1", name: "Write", input: { file_path: planPath, content: "# Plan\nwrite x" } }] },
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  const permission = await canUseToolCall(calls, "ExitPlanMode", {});
  assert.equal(permission.behavior, "allow");
  assert.equal(approvals[0].text, "# Plan\nwrite x\nthen verify", "the plan as saved on disk reaches the center");
  assert.equal(await decide("Bash", { command: "printf hi > x" }), "pass", "approved plans unlock execution");
  impl.emit(success(input.harnessSessionRef, "done"));
  assert.deepEqual(await run, { summary: "done" });
});

test("pathEnvValue looks up PATH case-insensitively", () => {
  assert.equal(pathEnvValue({ Path: "C:\\bin" }), "C:\\bin");
  assert.equal(pathEnvValue({ PATH: "/usr/bin" }), "/usr/bin");
  assert.equal(pathEnvValue({}), "");
});

test("resolveExecutable finds claude.exe and unwraps npm claude.cmd using Windows Path key", async t => {
  const root = await mkdtemp(join(tmpdir(), "claude-win-bin-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const exeDir = join(root, "exe");
  await mkdir(exeDir, { recursive: true });
  const exePath = join(exeDir, "claude.exe");
  await writeFile(exePath, "");
  assert.equal(resolveExecutable("claude", { Path: exeDir }, "win32"), exePath);

  const shimDir = join(root, "shim");
  const cliPath = join(shimDir, "node_modules", "@anthropic-ai", "claude-code", "cli.js");
  await mkdir(join(shimDir, "node_modules", "@anthropic-ai", "claude-code"), { recursive: true });
  await writeFile(cliPath, "// fake cli");
  await writeFile(
    join(shimDir, "claude.cmd"),
    '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n',
  );
  assert.equal(resolveExecutable("claude", { Path: shimDir }, "win32"), cliPath);
});
