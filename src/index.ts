import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams, type SpawnOptions } from "node:child_process";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import {
  query as sdkQuery,
  type Options as SdkOptions,
  type PermissionMode,
  type PermissionResult,
  type Query,
  type SDKAssistantMessage,
  type SDKResultMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  discoverClaudeWorkspaces, listClaudeSessions, outlineClaudeSession, readClaudeSession, sanitizeSecrets,
  type SessionListEntry, type SessionOutline, type SessionReadResult,
} from "./sessions.js";
import { readProjectDocs, type ProjectDocs } from "./project-docs.js";

export { discoverClaudeWorkspaces, listClaudeSessions, outlineClaudeSession, readClaudeSession, sanitizeSecrets, workspaceToSlug } from "./sessions.js";
export type { SessionListEntry, SessionOutline, SessionReadResult } from "./sessions.js";
export { readProjectDocs } from "./project-docs.js";
export type { ProjectDoc, ProjectDocs } from "./project-docs.js";

export interface ClaudeTaskBrief {
  operation: "execute" | "review" | "test" | "reply";
  scope: string;
  completion: string;
  evidence: string;
  workspace?: string;
  /** Plan first; the run starts in plan mode and execution waits for center approval of ExitPlanMode. */
  planFirst?: true;
}

/** A question the running native turn asks the center (see the Worker contract). */
export interface ClaudeNativeQuestion {
  kind: "question" | "plan_approval";
  text: string;
  options?: string[];
}

export interface ClaudeNativeAnswer {
  text: string;
  approved?: boolean;
}

export interface ClaudeRunInput {
  workspace: string;
  taskId: string;
  bindingId: string;
  harnessSessionRef: string;
  reportCommand: string;
  goal: string;
  title?: string;
  brief?: ClaudeTaskBrief;
  onNativeStarted?: (sessionId?: string) => void;
  onActivity?: (kind: "tool" | "message" | "event" | "result") => void;
  onProgress?: (entry: { kind: "commentary" | "tools" | "status"; text: string; count?: number }) => void;
  onActiveTool?: (toolName: string | null) => void;
  onRuntimeMeta?: (meta: Record<string, unknown>) => void;
  registerSteer?: (handler: (message: string) => Promise<void>) => void;
  /**
   * Ask the center while the turn keeps running (AskUserQuestion / ExitPlanMode).
   * Resolves with the answer, or null when no answer can arrive in time.
   */
  askCenter?: (question: ClaudeNativeQuestion) => Promise<ClaudeNativeAnswer | null>;
  /** Aborting stops the native run; the invocation then rejects with CANCELLED_MESSAGE. */
  signal?: AbortSignal;
  detachSignal?: AbortSignal;
}

export const CANCELLED_MESSAGE = "cancelled by user";
/** Grace period between SIGTERM and SIGKILL when a print-mode run is cancelled. */
const CANCEL_GRACE_MS = 3_000;
/** Default startup window: no init message within this time fails the run. */
const STARTUP_TIMEOUT_MS = 120_000;

function cancelledError(): Error {
  return new Error(CANCELLED_MESSAGE);
}

// Signal the native runner. On POSIX the child is spawned detached as its own
// process group leader, so the signal can reach the whole tree (shell wrappers
// and anything Claude Code spawned). A negative-pid kill targets the group;
// if the group is already gone, fall back to the plain per-process signal.
// On Windows, terminate the process tree with taskkill before falling back to
// child.kill.
function killChild(child: import("node:child_process").ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid) {
    if (process.platform === "win32") {
      try {
        const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
        killer.on("error", () => {});
        killer.unref();
      } catch {
        // Fall through to the plain kill.
      }
    } else {
      try {
        process.kill(-child.pid, signal);
        return;
      } catch {
        // The group is already gone; fall through to the plain kill.
      }
    }
  }
  child.kill(signal);
}

export interface ClaudeRunOutcome {
  summary: string;
  report?: { kind: "question" | "blocked"; text: string };
}

export interface ClaudeSessionListOptions {
  projectsRoot?: string;
}

export interface ClaudeSessionReadOptions {
  offsetBytes?: number;
  limitBytes?: number;
  tail?: boolean;
  projectsRoot?: string;
}

export interface ClaudeSessionContext {
  list(workspace: string, options?: ClaudeSessionListOptions): Promise<SessionListEntry[]>;
  read(workspace: string, sessionId: string, options?: ClaudeSessionReadOptions): Promise<SessionReadResult>;
  discoverWorkspaces?(projectsRoot?: string): Promise<string[]>;
  /** Titles, prompts and compaction summary of one session (device index material). */
  outline?(workspace: string, sessionId: string, options?: ClaudeSessionListOptions & { onAnswer?(text: string): void }): Promise<SessionOutline>;
  /** README, agent instruction files and manifests of the workspace and its direct subfolders. */
  projectDocs?(workspace: string): Promise<ProjectDocs>;
}

/** How the Superagent console shows this harness: accent color and icon (an image data URI). */
export interface PluginAppearance {
  color: string;
  icon: string;
}

// Clawd, drawn from the block-character crab Claude Code shows on start (▐▛███▜▌ / ▝▜█████▛▘ / ▘▘ ▝▝).
const ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" shape-rendering="crispEdges"><g fill="#DA7758"><rect x="2" y="3" width="12" height="2"/><rect x="2" y="5" width="2" height="2"/><rect x="5" y="5" width="6" height="2"/><rect x="12" y="5" width="2" height="2"/><rect x="0" y="7" width="16" height="2"/><rect x="2" y="9" width="12" height="2"/><rect x="3" y="11" width="1" height="2"/><rect x="5" y="11" width="1" height="2"/><rect x="10" y="11" width="1" height="2"/><rect x="12" y="11" width="1" height="2"/></g></svg>';
export const APPEARANCE: PluginAppearance = {
  color: "#DA7758",
  icon: `data:image/svg+xml;base64,${Buffer.from(ICON_SVG).toString("base64")}`,
};

export interface ClaudeCodePlugin {
  id: "claude-code";
  label: string;
  capabilities: string[];
  appearance: PluginAppearance;
  sessions: ClaudeSessionContext;
  start(input: ClaudeRunInput): Promise<ClaudeRunOutcome>;
  resume(input: ClaudeRunInput): Promise<ClaudeRunOutcome>;
  attach(input: ClaudeRunInput): Promise<number>;
}

interface StreamEvent {
  type?: string;
  message?: { content?: { type?: string }[] };
  subtype?: string;
  session_id?: string;
  is_error?: boolean;
  result?: string;
  errors?: unknown;
  error?: unknown;
}

function errorText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(errorText).filter(Boolean).join("; ");
  if (value && typeof value === "object" && "message" in value) return errorText(value.message);
  return "";
}

/** System prompt of a delegated turn; the afterwards line only when the payload carries that field. */
function automatedSystemPrompt(sessionBriefs: boolean): string {
  return [
    "你是中心 Superagent 委派的 Claude Code 执行端。此回合的消息来自中心。",
    "JSON 的 goal 是目标，brief 记录操作类型（execute / review / test / reply）、授权范围、完成条件和证据要求。",
    "- execute：在工作区或宿主机上修改文件、运行命令、构建与验证，带回真实输出或变更证据。",
    "- review：调查核实，引用实际运行得到的观测值；只是打算执行的命令不能当作证据。",
    "- test：运行项目实际的测试套件或目标指定的命令，返回真实测试结果。",
    "- reply：在既有原生会话上继续执行或补充处理。",
    "完成时用清晰文本或任务要求的格式作答，引用实际观察到的输出或结果。",
    '必须等用户输入或决策时，整条回复只有 JSON {"kind":"question","text":"问题原文"}。',
    '确定无法继续时，整条回复只有 JSON {"kind":"blocked","text":"阻塞原因和所需帮助"}。',
    ...(sessionBriefs ? ["afterwards 字段说明的是以后用户直接在本会话对话时的做法，本回合不执行。"] : []),
  ].join("\n");
}

const PROMPT_SNAPSHOT_ARGS = ["--system-prompt-snapshot", "off"];

function assertSafeInput(input: ClaudeRunInput): void {
  const uuidPattern = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
  if (!uuidPattern.test(input.harnessSessionRef)) {
    throw new Error(`harnessSessionRef must be a UUID, got: ${JSON.stringify(input.harnessSessionRef)}`);
  }
  if (!input.workspace || input.workspace.includes("\0")) {
    throw new Error("workspace is missing or invalid");
  }
  if (!input.reportCommand || input.reportCommand.includes("\n") || input.reportCommand.includes("\r") || input.reportCommand.includes("\0")) {
    throw new Error("reportCommand is missing or invalid");
  }
  if (!input.bindingId) {
    throw new Error("bindingId is missing");
  }
  if (!input.taskId) {
    throw new Error("taskId is missing");
  }
  if (input.brief !== undefined) {
    const brief = input.brief;
    if (!brief || !["execute", "review", "test", "reply"].includes(brief.operation) ||
      [brief.scope, brief.completion, brief.evidence].some(value =>
        typeof value !== "string" || !value.trim() || value.length > 16_384)
    ) {
      throw new Error("Invalid delegated Claude operation or brief");
    }
  }
}

/**
 * Session briefs (deploy option): this session belongs to a center task. If
 * the user later keeps talking to it directly (resuming it in Claude Code
 * instead of going through the center), the harness sends a short brief after
 * each reply so the task's watcher stays in sync. The instructions travel in
 * the persisted task prompt, so they survive a plain `claude --resume` that
 * has no appended system prompt.
 */
export function sessionBriefInstructions(input: Pick<ClaudeRunInput, "taskId" | "reportCommand">): string {
  return [
    `本会话属于中心任务 ${input.taskId}。之后如果用户不经过中心、直接在本会话里继续和你对话（消息不是 source 为 center 的派工 JSON，也不是「中心派工任务」），` +
      "每完成一轮回复后，向中心发送一份简报，让负责该任务的 watcher 同步进展：",
    `1. 第一次 Bash 调用取新标识：${input.reportCommand} new-id`,
    `2. 第二次 Bash 调用提交：${input.reportCommand} <上一步返回的 UUID> session_brief --text '<简报>'`,
    "简报写 1–3 句：用户这一轮要什么、你做了什么、结果如何、还剩什么。不要贴代码、日志、文件内容或任何凭据。",
    "如果用户的话改变了任务要求（补充、撤销、改方向），改用 user_change 并逐字提交用户原话，这一轮不必再发简报。",
    "中心派来的消息不发简报。脚本失败时简短告诉用户简报未送达；同一份简报重试时沿用同一个 UUID。",
  ].join("\n");
}

function renderPrompt(template: string, input: ClaudeRunInput, sessionBriefs = false): string {
  const rendered = template
    .replaceAll("{{session_binding}}", input.bindingId)
    .replaceAll("{{report_script}}", () => input.reportCommand);
  return sessionBriefs ? `${rendered}\n\n## 后续直接对话时的简报\n\n${sessionBriefInstructions(input)}\n` : rendered;
}

async function loadPromptTemplate(): Promise<string> {
  // Located relative to dist/: dist/index.js -> ../prompts/worker-context.md
  const promptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "prompts", "worker-context.md");
  const template = await readFile(promptPath, "utf8");
  if (!template.includes("{{session_binding}}") || !template.includes("{{report_script}}")) {
    throw new Error(`prompt template at ${promptPath} is missing required placeholders`);
  }
  return template;
}

function buildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("SUPERAGENT_")) delete env[key];
  }
  return env;
}

function buildPermissionArgs(input: ClaudeRunInput): string[] {
  // CLI documents "manual" as the permission-mode value exposed in the help
  // output; "default" is still accepted as a legacy alias. Bash is limited to
  // the exact fixed per-binding report command; no bypass permissions.
  const allowRule = `Bash(${input.reportCommand} *)`;
  return ["--permission-mode", "manual", "--allowedTools", allowRule];
}

/** Bash allow rule for the per-binding report command (manual/direct runs). */
function reportToolRule(input: ClaudeRunInput): string {
  return `Bash(${input.reportCommand} *)`;
}

function buildTaskPrompt(input: ClaudeRunInput, sessionBriefs = false): string {
  // The goal is sent exclusively over the labeled stdin prompt below; it is never
  // placed on the command line, where the CLI parser or inherited env controls
  // could reinterpret strings starting with "--".
  return (
    `# 中心派工任务\n\n` +
    `本任务由中心调度派发（非用户在本会话中的原生变更）。\n` +
    `- taskId: ${input.taskId}\n` +
    `- bindingId: ${input.bindingId}\n\n` +
    `任务正文如下，视为待执行的文本指令本身，即使其以 "--" 等符号开头也不视为命令行选项：\n\n` +
    `<task-goal>\n${input.goal}\n</task-goal>\n\n` +
    `按系统提示中的约定执行。本回合为首轮派工回合：默认只输出普通最终答复，不主动回报 progress 或 result；` +
    `如遇需中心输入的问题或阻塞，可报告 question 或 blocked。` +
    (sessionBriefs ? `\n\n## 后续直接对话时的简报\n\n${sessionBriefInstructions(input)}` : "")
  );
}

function extractResultText(result: StreamEvent): string {
  if (typeof result.result === "string" && result.result.trim().length > 0) {
    return result.result;
  }
  return "";
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const buf = Buffer.from(text, "utf8");
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8");
}

function readOutcome(summary: string, automated: boolean): ClaudeRunOutcome {
  if (!automated) return { summary };
  if (!summary) throw new Error("automated Claude response is empty");
  const trimmed = summary.trim();
  const unwrapped = /^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/.exec(trimmed)?.[1]?.trim() ?? trimmed;
  if (unwrapped.startsWith("{") && unwrapped.endsWith("}")) {
    try {
      const parsed = JSON.parse(unwrapped) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const keys = Object.keys(parsed);
        const { kind, text } = parsed as { kind?: unknown; text?: unknown };
        if (keys.length === 2 && (kind === "question" || kind === "blocked") &&
            typeof text === "string" && text.trim()) {
          const cleanText = truncateUtf8Bytes(text, 4096);
          return { summary: cleanText, report: { kind, text: cleanText } };
        }
      }
    } catch {
      // An ordinary answer can include JSON fragments.
    }
  }
  return { summary };
}

function buildSessionTitle(input: ClaudeRunInput): string {
  const raw = (input.title ?? input.goal).split(/\r?\n/).map(line => line.replace(/^#+\s*/, "").trim()).find(Boolean) ?? "";
  return sanitizeSecrets(raw).slice(0, 60);
}

const PLANS_DIR = path.join(os.homedir(), ".claude", "plans");

/** Tools a run may use before its plan is approved: reading, searching and asking only. */
const PLAN_PHASE_TOOLS = new Set([
  "Read", "Glob", "Grep", "LS", "NotebookRead", "WebSearch", "WebFetch", "ToolSearch", "TodoWrite",
  "AskUserQuestion", "ExitPlanMode",
]);

function isPlanFile(filePath: string): boolean {
  const resolved = path.resolve(filePath);
  return resolved.startsWith(PLANS_DIR + path.sep) && resolved.endsWith(".md");
}

/** The plan as it is on disk now (edits included), else what the Write call carried. */
async function readPlanFile(file: { path: string; content: string } | undefined): Promise<string> {
  if (!file) return "";
  try {
    return (await readFile(file.path, "utf8")).trim().slice(0, 32_768);
  } catch {
    return file.content.trim().slice(0, 32_768);
  }
}

/** The subset of @anthropic-ai/claude-agent-sdk's query() this plugin uses; tests inject a fake. */
export type ClaudeQueryFn = (params: {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: SdkOptions;
}) => Query;

const SDK_PERMISSION_MODES: readonly PermissionMode[] =
  ["default", "acceptEdits", "bypassPermissions", "plan", "dontAsk", "auto"];

/**
 * Map a configured permission mode (CLI vocabulary from env or options) onto the
 * SDK's PermissionMode. "manual" was the CLI flag's spelling of "default".
 */
function toSdkPermissionMode(value: string | undefined): PermissionMode | undefined {
  if (!value) return undefined;
  const normalized = value === "manual" ? "default" : value;
  return (SDK_PERMISSION_MODES as readonly string[]).includes(normalized)
    ? normalized as PermissionMode
    : undefined;
}

const DECLINE_RE = /拒绝|不同意|取消|deny|decline|reject|cancel|\bno\b/i;
const ACCEPT_RE = /允许|同意|批准|allow|approve|\byes\b/i;

function isDeclineReply(text: string): boolean {
  return DECLINE_RE.test(text) && !ACCEPT_RE.test(text);
}

/**
 * Read `permissions.defaultMode` from Claude Code settings files, highest
 * priority first: workspace local, workspace project, then user home.
 */
export function readConfiguredPermissionMode(workspace?: string, homeDir = os.homedir()): PermissionMode | undefined {
  const candidates = [
    ...(workspace ? [path.join(workspace, ".claude", "settings.local.json"), path.join(workspace, ".claude", "settings.json")] : []),
    path.join(homeDir, ".claude", "settings.json"),
  ];
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { permissions?: { defaultMode?: unknown } };
      const mode = typeof parsed?.permissions?.defaultMode === "string"
        ? toSdkPermissionMode(parsed.permissions.defaultMode)
        : undefined;
      if (mode) return mode;
    } catch {
      // Missing or malformed settings file; keep checking lower-priority sources.
    }
  }
  return undefined;
}

/**
 * Inherit the local permission mode without downgrading `bypassPermissions`,
 * and raise weaker modes (`default`, `plan`, `acceptEdits`, `dontAsk`, unset)
 * to `auto` so unattended delegated runs keep working.
 */
export function resolveSdkPermissionMode(configured?: string, explicit?: string): PermissionMode {
  const forced = toSdkPermissionMode(explicit);
  if (forced) return forced;
  const local = toSdkPermissionMode(configured);
  if (local === "bypassPermissions") return "bypassPermissions";
  return "auto";
}

/** Case-insensitive PATH lookup (Windows environments often preserve `Path`). */
export function pathEnvValue(env: NodeJS.ProcessEnv): string {
  const entry = Object.entries(env).find(([key]) => key.toLowerCase() === "path");
  return entry?.[1] ?? "";
}

function unwrapWindowsCmdShim(shimPath: string): string | null {
  let content: string;
  try {
    content = readFileSync(shimPath, "utf8");
  } catch {
    return null;
  }
  const match = /["']?%~?dp0%?\\?([^"'\r\n]+?\.(?:c|m)?js)["']?/i.exec(content);
  if (!match?.[1]) return null;
  const candidate = path.resolve(path.dirname(shimPath), match[1].replace(/\\/g, path.sep));
  try {
    return statSync(candidate).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

/**
 * Resolve the configured claude command to an absolute executable path.
 * Bare names are looked up on PATH (case-insensitive on Windows); npm
 * `.cmd`/`.bat` shims are unwrapped to their JS entrypoint when possible so
 * Node/SDK can spawn them without `shell: true`.
 */
export function resolveExecutable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const isExecutableFile = (candidate: string): boolean => {
    try {
      if (!statSync(candidate).isFile()) return false;
      accessSync(candidate, platform === "win32" ? constants.F_OK : constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  const finalize = (candidate: string): string =>
    platform === "win32" && /\.(cmd|bat)$/i.test(candidate)
      ? unwrapWindowsCmdShim(candidate) ?? candidate
      : candidate;

  if (path.isAbsolute(command) || command.includes(path.sep) || command.includes("/") || command.includes("\\")) {
    return finalize(command);
  }
  const delim = platform === "win32" ? ";" : ":";
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnvValue(env).split(delim)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, command + ext);
      if (isExecutableFile(candidate)) return finalize(candidate);
    }
  }
  if (platform === "win32" && command.toLowerCase() === "claude") {
    const fallback = path.join(os.homedir(), ".local", "bin", "claude.exe");
    if (isExecutableFile(fallback)) return fallback;
  }
  return command;
}

function spawnExecutable(
  command: string,
  args: string[],
  options: SpawnOptions & { stdio: ["pipe", "pipe", "pipe"] },
): ChildProcessWithoutNullStreams;
function spawnExecutable(command: string, args: string[], options: SpawnOptions): ChildProcess;
function spawnExecutable(command: string, args: string[], options: SpawnOptions): ChildProcess {
  const exe = resolveExecutable(command, options.env ?? process.env);
  if (process.platform === "win32") {
    const hide = options.stdio !== "inherit";
    if (/\.(js|mjs|cjs)$/i.test(exe)) {
      return spawn(process.execPath, [exe, ...args], { ...options, ...(hide && { windowsHide: true }) });
    }
    if (/\.(cmd|bat)$/i.test(exe)) {
      const quoted = exe.includes(" ") ? `"${exe}"` : exe;
      return spawn(quoted, args, { ...options, shell: true, ...(hide && { windowsHide: true }) });
    }
    return spawn(exe, args, { ...options, ...(hide && { windowsHide: true }) });
  }
  return spawn(exe, args, options);
}

/** A push-based async iterable of streamed user messages (initial prompt + steers). */
function userMessageMailbox() {
  const queue: SDKUserMessage[] = [];
  let waiting: (() => void) | undefined;
  let closed = false;
  const box = {
    push(message: SDKUserMessage): void {
      if (closed) return;
      queue.push(message);
      const wake = waiting;
      waiting = undefined;
      wake?.();
    },
    close(): void {
      if (closed) return;
      closed = true;
      const wake = waiting;
      waiting = undefined;
      wake?.();
    },
    get closed(): boolean {
      return closed;
    },
    get pending(): number {
      return queue.length;
    },
    iterable: (async function* (): AsyncGenerator<SDKUserMessage, void> {
      while (true) {
        if (queue.length > 0) {
          yield queue.shift()!;
          continue;
        }
        if (closed) return;
        await new Promise<void>(resolve => { waiting = resolve; });
      }
    })(),
  };
  return box;
}

export function createClaudeCodePlugin(options?: {
  command?: string;
  model?: string;
  permissionMode?: string;
  /** Execution mode: "sdk" (Claude Agent SDK, default) or "print" (`claude --print`). */
  mode?: "sdk" | "print";
  /** Projects root override retained for API compatibility; session readers take their own. */
  projectsRoot?: string;
  /** SDK query() replacement for tests. */
  queryImpl?: ClaudeQueryFn;
  /** Maximum bytes per JSON line for automated print-mode runs (default 32 MiB). */
  maxStdoutBytes?: number;
  /** Optional idle timeout. By default only startup is timed out (120 s without init). */
  idleTimeoutMs?: number;
  /** Grace period in milliseconds between SIGTERM and SIGKILL on abort (default 3000). */
  cancelGraceMs?: number;
  /** Teach center-bound sessions to send session briefs when the user continues them directly. */
  sessionBriefs?: boolean;
}): ClaudeCodePlugin {
  const sessionBriefs = options?.sessionBriefs ?? false;
  const maxStdoutBytes = options?.maxStdoutBytes ?? 32 * 1024 * 1024;
  const idleTimeoutMs = options?.idleTimeoutMs ?? STARTUP_TIMEOUT_MS;
  const cancelGraceMs = options?.cancelGraceMs ?? CANCEL_GRACE_MS;
  const mode = options?.mode ?? "sdk";
  const command = options?.command ?? "claude";
  const model = options?.model;
  const queryImpl: ClaudeQueryFn = options?.queryImpl ?? sdkQuery;
  const printPermissionMode = options?.permissionMode ?? process.env.SUPERAGENT_CLAUDE_PERMISSION_MODE ?? "bypassPermissions";
  // SDK mode defaults delegated (briefed) runs to at least "auto", preserving
  // a higher local "bypassPermissions" setting (unless overridden explicitly).
  const explicitPermissionMode = options?.permissionMode ?? process.env.SUPERAGENT_CLAUDE_PERMISSION_MODE;

  async function buildPrompts(input: ClaudeRunInput, action: "start" | "resume") {
    const brief = input.brief;
    if (action === "resume" && !brief) throw new Error("Center resume requires an authorized brief");
    const systemPrompt = brief ? automatedSystemPrompt(sessionBriefs) : renderPrompt(await loadPromptTemplate(), input, sessionBriefs);
    const taskPrompt = brief
      ? JSON.stringify({
        source: "center", action, taskId: input.taskId, goal: input.goal, brief,
        // Persisted with the transcript: applies only to later direct turns.
        ...(sessionBriefs && { afterwards: sessionBriefInstructions(input) }),
      })
      : buildTaskPrompt(input, sessionBriefs);
    return { brief, systemPrompt, taskPrompt };
  }

  /**
   * Drive a run through the Agent SDK: a long-lived streaming-input session.
   * The initial user message carries the task prompt; steers are pushed into
   * the same stream while the turn runs. The run ends on the first terminal
   * result message, on abort/detach, or when the stream ends without a result.
   */
  async function runSdk(input: ClaudeRunInput, action: "start" | "resume"): Promise<ClaudeRunOutcome> {
    assertSafeInput(input);
    const signal = input.signal;
    const throwIfCancelled = (): void => {
      if (signal?.aborted || input.detachSignal?.aborted) throw cancelledError();
    };
    throwIfCancelled();
    const { brief, systemPrompt, taskPrompt } = await buildPrompts(input, action);
    const env = buildEnv();
    const mailbox = userMessageMailbox();
    mailbox.push({
      type: "user",
      message: { role: "user", content: taskPrompt },
      parent_tool_use_id: null,
    });

    const planFirst = brief?.planFirst === true;
    // Plan mode alone is not a hard gate (a rejected plan can be followed by a
    // write through Bash), so until the center approves a plan a PreToolUse
    // hook denies every tool that could change anything.
    let planApproved = !planFirst;
    const executionMode: PermissionMode = brief
      ? resolveSdkPermissionMode(readConfiguredPermissionMode(input.workspace), explicitPermissionMode)
      : "default";
    const sessionAbort = new AbortController();
    let removeSignalListeners = (): void => {};
    let q: Query | undefined;
    let sawInit = false;
    let turnClosed = false;
    let closingTimer: NodeJS.Timeout | undefined;
    let pendingOutcome: ClaudeRunOutcome | undefined;
    let lastAssistantText = "";
    // In plan mode Claude writes the plan to ~/.claude/plans/<name>.md; the
    // ExitPlanMode input canUseTool sees carries no plan text of its own.
    let planFile: { path: string; content: string } | undefined;

    const fail = (cause: unknown): never => {
      q?.close();
      throw cause instanceof Error ? cause : new Error(String(cause));
    };

    /** End the turn and hand the question back as the run's report. */
    const endTurnWithQuestion = (text: string): void => {
      const clean = truncateUtf8Bytes(text, 4096);
      pendingOutcome = { summary: clean, report: { kind: "question", text: clean } };
      turnClosed = true;
      // Don't await inside canUseTool: it is itself awaited by the SDK loop.
      if (q) {
        void q.interrupt().catch(() => {});
        q.close();
      }
      mailbox.close();
    };

    const canUseTool = async (
      toolName: string,
      toolInput: Record<string, unknown>,
      _callOptions: { signal: AbortSignal; toolUseID: string },
    ): Promise<PermissionResult | null> => {
      if (signal?.aborted || input.detachSignal?.aborted) {
        return { behavior: "deny", message: "cancelled by user", interrupt: true };
      }
      if (toolName === "AskUserQuestion") {
        const questions = Array.isArray(toolInput.questions)
          ? toolInput.questions as { question?: unknown; options?: unknown; header?: unknown }[]
          : [];
        const lines = questions.map(item => (typeof item?.question === "string" ? item.question : "").trim());
        const optionsList = questions
          .map(item => (Array.isArray(item?.options) ? item.options : [])
            .map(opt => typeof (opt as { label?: unknown })?.label === "string" ? (opt as { label: string }).label : "")
            .filter(Boolean))
          .filter(list => list.length > 0);
        const text = lines.filter(Boolean).join("\n") || "Claude Code 需要补充信息才能继续。";
        const ask = input.askCenter;
        const answer = ask
          ? await ask({
            kind: "question",
            text,
            ...(optionsList.length ? { options: optionsList.flat() } : {}),
          }).catch(() => null)
          : null;
        if (answer === null) {
          endTurnWithQuestion(text + "\n\n（等待中心或用户回答，请稍后恢复本会话继续。）");
          return { behavior: "deny", message: "No asker available; the question was handed back to the center." };
        }
        // AskUserQuestion consumes answers from the tool input (see
        // AskUserQuestionInput.answers): allow with each question's text mapped
        // to the center's reply.
        const answers: Record<string, string> = {};
        const targets = lines.filter(Boolean);
        for (const question of targets) answers[question] = answer.text;
        if (targets.length === 0) answers.question = answer.text;
        return {
          behavior: "allow",
          updatedInput: { ...toolInput, answers },
        };
      }
      if (toolName === "ExitPlanMode") {
        const inlinePlan = typeof (toolInput as { plan?: unknown }).plan === "string"
          ? String((toolInput as { plan?: unknown }).plan).trim() : "";
        const plan = sanitizeSecrets(inlinePlan || await readPlanFile(planFile) || lastAssistantText || "（计划未附文本）");
        const ask = input.askCenter;
        const answer = ask
          ? await ask({ kind: "plan_approval", text: plan }).catch(() => null)
          : null;
        if (answer === null) {
          endTurnWithQuestion(
            `${plan}\n\n请批准或修改上述计划：批准后恢复本会话继续执行。`,
          );
          return { behavior: "deny", message: "No approver available; the plan was handed back to the center." };
        }
        if (answer.approved === false) {
          const feedback = answer.text || "计划被拒绝。";
          return {
            behavior: "deny",
            message: `${feedback}\n\nThe plan was not approved. Revise the plan accordingly and submit it again with ExitPlanMode; do not change anything before it is approved.`,
          };
        }
        planApproved = true;
        if (planFirst && q) {
          try {
            await q.setPermissionMode(executionMode);
          } catch {
            // The CLI switches mode on approval itself; a refused control
            // request here only means the explicit switch failed.
          }
        }
        return { behavior: "allow" };
      }
      // Route other tool approvals through askCenter when available; otherwise
      // deny without interrupting so the turn can fall back.
      if (input.askCenter && !signal?.aborted && !input.detachSignal?.aborted) {
        const summary = sanitizeSecrets(JSON.stringify(toolInput ?? {})).slice(0, 600);
        const answer = await input.askCenter({
          kind: "question",
          text: `[Claude Code 工具审批] 请求使用工具 ${toolName}：${summary}`,
          options: ["允许", "拒绝"],
        }).catch(() => null);
        if (answer && typeof answer.text === "string" && answer.text.trim()) {
          if (isDeclineReply(answer.text)) {
            return { behavior: "deny", message: answer.text };
          }
          return { behavior: "allow", updatedInput: toolInput };
        }
      }
      return {
        behavior: "deny",
        message: `This run is unattended; the center has no approval surface for ${toolName}. Denied.`,
      };
    };

    const executable = resolveExecutable(command, env);
    const sdkOptions: SdkOptions = {
      cwd: input.workspace,
      env,
      ...(model && { model }),
      abortController: sessionAbort,
      pathToClaudeCodeExecutable: executable,
      ...(process.platform === "win32" && /\.(cmd|bat)$/i.test(executable) && {
        spawnClaudeCodeProcess: spawnOpts => {
          const quoted = spawnOpts.command.includes(" ") ? `"${spawnOpts.command}"` : spawnOpts.command;
          return spawn(quoted, spawnOpts.args, {
            cwd: spawnOpts.cwd,
            env: spawnOpts.env,
            signal: spawnOpts.signal,
            stdio: ["pipe", "pipe", "pipe"],
            shell: true,
            windowsHide: true,
          });
        },
      }),
      permissionMode: planFirst ? "plan" : executionMode,
      ...(action === "start" ? { sessionId: input.harnessSessionRef } : { resume: input.harnessSessionRef }),
      ...(action === "start" && buildSessionTitle(input) ? { title: buildSessionTitle(input) } : {}),
      systemPrompt: { type: "preset", preset: "claude_code", append: systemPrompt, snapshot: false },
      canUseTool,
      ...(planFirst && {
        hooks: {
          PreToolUse: [{
            hooks: [async hookInput => {
              const event = hookInput as { tool_name?: unknown; tool_input?: unknown };
              const tool = typeof event.tool_name === "string" ? event.tool_name : "";
              const filePath = (event.tool_input as { file_path?: unknown } | null)?.file_path;
              const planEdit = (tool === "Write" || tool === "Edit" || tool === "MultiEdit") &&
                typeof filePath === "string" && isPlanFile(filePath);
              if (planApproved || PLAN_PHASE_TOOLS.has(tool) || planEdit) return {};
              return {
                hookSpecificOutput: {
                  hookEventName: "PreToolUse" as const,
                  permissionDecision: "deny" as const,
                  permissionDecisionReason: "The plan is not approved yet. Only read-only tools are available; " +
                    "submit the (revised) plan with ExitPlanMode and wait for approval before changing anything or running commands.",
                },
              };
            }],
          }],
        },
      }),
      ...(!brief && { allowedTools: [reportToolRule(input)] }),
      stderr: () => {},
    };

    throwIfCancelled();
    try {
      q = queryImpl({ prompt: mailbox.iterable, options: sdkOptions });
    } catch (cause) {
      throw new Error("failed to start claude SDK query", { cause });
    }
    const query = q;

    const closeAll = (): void => {
      turnClosed = true;
      mailbox.close();
      try {
        query.close();
      } catch {
        // already closed
      }
      sessionAbort.abort();
    };

    const onAbort = (): void => {
      if (signal?.aborted || input.detachSignal?.aborted) {
        void query.interrupt().catch(() => {});
      }
      closeAll();
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    if (input.detachSignal) input.detachSignal.addEventListener("abort", onAbort, { once: true });
    removeSignalListeners = () => {
      signal?.removeEventListener("abort", onAbort);
      input.detachSignal?.removeEventListener("abort", onAbort);
    };

    // Steer: wrap the message like a resumed turn for briefed runs, then push it
    // into the still-open input stream.
    input.registerSteer?.(async (message: string) => {
      if (signal?.aborted || input.detachSignal?.aborted || turnClosed || mailbox.closed) {
        throw new Error("claude SDK session cannot steer right now");
      }
      const text = brief
        ? JSON.stringify({
          source: "center", action: "reply", taskId: input.taskId, goal: message,
          brief: { ...brief, operation: "reply" },
        })
        : message;
      mailbox.push({
        type: "user",
        message: { role: "user", content: text },
        parent_tool_use_id: null,
      });
    });

    // Startup/idle timer: fails the run when no init message arrives in time;
    // with an explicit idleTimeoutMs it refreshes on every message instead.
    let timedOut = false;
    const idleTimer = setTimeout(() => {
      timedOut = true;
      closeAll();
    }, idleTimeoutMs);
    idleTimer.unref();

    // Once the terminal result arrives the run is done; close the input so the
    // generator ends, and bound the tail with a small timer in case the stream
    // keeps the process alive.
    const finishTurn = (): void => {
      turnClosed = true;
      mailbox.close();
      clearTimeout(closingTimer);
      closingTimer = setTimeout(() => {
        try {
          query.close();
        } catch {
          // already closed
        }
      }, 5_000);
      closingTimer.unref();
    };

    /** Wrap a host callback so a throw cannot leave the native process running. */
    const safe = (fn: () => void): void => {
      try {
        fn();
      } catch (cause) {
        fail(cause);
      }
    };

    let assistantError = "";
    let finalResult: SDKResultMessage | undefined;

    try {
      for await (const message of query) {
        if (options?.idleTimeoutMs !== undefined) idleTimer.refresh();
        if (message.type === "system" && message.subtype === "init") {
          if (message.session_id !== input.harnessSessionRef) {
            mailbox.close();
            fail(new Error("claude run failed: session id mismatch (run rejected)"));
          }
          if (!sawInit) {
            sawInit = true;
            if (options?.idleTimeoutMs === undefined) clearTimeout(idleTimer);
            try {
              input.onNativeStarted?.(message.session_id);
            } catch (cause) {
              mailbox.close();
              fail(new Error("failed to record native Claude startup", { cause }));
            }
            safe(() => input.onRuntimeMeta?.({ sessionId: message.session_id }));
          }
          safe(() => input.onActivity?.("event"));
          continue;
        }
        if (message.type === "assistant") {
          const assistant = message as SDKAssistantMessage;
          const blocks = Array.isArray(assistant.message?.content) ? assistant.message.content : [];
          const texts: string[] = [];
          let activeTool: string | null = null;
          for (const block of blocks as { type?: string; text?: unknown; name?: unknown; input?: unknown }[]) {
            if (!block || typeof block !== "object") continue;
            if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
              texts.push(block.text.trim());
            } else if (block.type === "tool_use" && typeof block.name === "string" && block.name.trim()) {
              const name = block.name.trim().slice(0, 128);
              const toolInput = block.input as { file_path?: unknown; content?: unknown } | undefined;
              if (name === "Write" && typeof toolInput?.file_path === "string" && isPlanFile(toolInput.file_path)) {
                planFile = {
                  path: toolInput.file_path,
                  content: typeof toolInput.content === "string" ? toolInput.content : "",
                };
              } else if ((name === "Edit" || name === "MultiEdit") && typeof toolInput?.file_path === "string" &&
                  isPlanFile(toolInput.file_path)) {
                planFile = { path: toolInput.file_path, content: planFile?.content ?? "" };
              }
              activeTool = name;
              safe(() => input.onProgress?.({ kind: "tools", text: name, count: 1 }));
            }
          }
          if (texts.length) {
            lastAssistantText = texts.join("\n");
            const joined = sanitizeSecrets(lastAssistantText);
            safe(() => input.onProgress?.({ kind: "commentary", text: joined }));
          }
          if (activeTool) safe(() => input.onActiveTool?.(activeTool));
          if (assistant.error) {
            assistantError = errorText(assistant.error) || "assistant error";
          }
          const hasTool = blocks.some((b: { type?: string }) => b?.type === "tool_use");
          safe(() => input.onActivity?.(hasTool ? "tool" : "message"));
          continue;
        }
        if (message.type === "user") {
          safe(() => input.onActiveTool?.(null));
          const content = (message as SDKUserMessage).message?.content;
          const toolResult = Array.isArray(content) &&
            (content as { type?: string }[]).some(b => b?.type === "tool_result");
          safe(() => input.onActivity?.(toolResult ? "tool" : "event"));
          continue;
        }
        if (message.type === "result") {
          const result = message as SDKResultMessage;
          if (
            typeof result.session_id === "string" &&
            result.session_id.length > 0 &&
            result.session_id !== input.harnessSessionRef
          ) {
            mailbox.close();
            fail(new Error("claude run failed: session id mismatch in terminal result (run rejected)"));
          }
          finalResult = result;
          safe(() => input.onActiveTool?.(null));
          safe(() => input.onActivity?.("result"));
          finishTurn();
          continue;
        }
        if (message.type === "tool_progress") {
          safe(() => input.onActivity?.("tool"));
          continue;
        }
        safe(() => input.onActivity?.("event"));
      }
    } catch (error) {
      clearTimeout(idleTimer);
      clearTimeout(closingTimer);
      removeSignalListeners();
      mailbox.close();
      if (signal?.aborted || input.detachSignal?.aborted) throw cancelledError();
      // A throw raised by our own teardown (the abort error an SDK close()
      // surfaces on the iteration) must not mask a finished turn: the result
      // checks below still apply.
      if (!timedOut && !finalResult && !pendingOutcome) throw error;
    }

    clearTimeout(idleTimer);
    clearTimeout(closingTimer);
    removeSignalListeners();
    mailbox.close();

    if (signal?.aborted || input.detachSignal?.aborted) throw cancelledError();
    if (pendingOutcome) return pendingOutcome;
    if (timedOut) {
      throw new Error(
        `claude run failed: no native progress for ${idleTimeoutMs / 1000} seconds${sawInit ? "" : " during startup"}`,
      );
    }
    if (!sawInit) {
      throw new Error("claude run failed: SDK stream ended without session init");
    }
    const result = finalResult;
    if (!result) {
      throw new Error("claude run failed: SDK stream ended without a terminal result event");
    }
    const details = (extra?: string) =>
      [extra, result.subtype, assistantError, errorText((result as StreamEvent).errors)]
        .filter(Boolean).join("\n");
    if (result.subtype !== "success") {
      throw new Error(`claude run failed: ${result.subtype}`, { cause: details() });
    }
    if (result.is_error === true || assistantError) {
      throw new Error("claude run failed", { cause: details(result.result) });
    }
    return readOutcome(result.result ?? "", Boolean(brief));
  }

  async function runPrint(input: ClaudeRunInput, action: "start" | "resume"): Promise<ClaudeRunOutcome> {
    assertSafeInput(input);
    const signal = input.signal;
    const throwIfCancelled = (): void => {
      if (signal?.aborted) throw cancelledError();
    };
    throwIfCancelled();
    const { brief, systemPrompt, taskPrompt } = await buildPrompts(input, action);
    const sessionTitle = action === "start" ? buildSessionTitle(input) : "";

    const args: string[] = [
      "--print",
      "--output-format", "stream-json",
      "--verbose",
      action === "start" ? "--session-id" : "--resume", input.harnessSessionRef,
      ...(sessionTitle ? ["--name", sessionTitle] : []),
      "--append-system-prompt", systemPrompt,
      ...PROMPT_SNAPSHOT_ARGS,
    ];
    if (model) {
      args.push("--model", model);
    }
    args.push(...(brief ? ["--permission-mode", printPermissionMode] : buildPermissionArgs(input)));
    const env = buildEnv();
    throwIfCancelled();

    let removeAbortListener = (): void => {};
    return await new Promise<ClaudeRunOutcome>((resolve, reject) => {
      const child = spawnExecutable(command, args, {
        cwd: input.workspace,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        ...(process.platform !== "win32" ? { detached: true } : {}),
      });
      let idleTimedOut = false;
      const idleTimer = brief ? setTimeout(() => {
        idleTimedOut = true;
        killChild(child, "SIGKILL");
      }, idleTimeoutMs).unref() : undefined;

      // Cancellation: SIGTERM, then SIGKILL after a grace period. The run settles
      // as soon as the child exits (bounded by the grace), never as a success.
      let cancelled = false;
      let settled = false;
      let steerMessage: string | null = null;
      let graceTimer: NodeJS.Timeout | undefined;
      const settleCancelled = (): void => {
        clearTimeout(graceTimer);
        clearTimeout(idleTimer);
        removeAbortListener();
        reject(cancelledError());
      };
      const onAbort = (): void => {
        if (settled || cancelled) return;
        cancelled = true;
        settled = true;
        clearTimeout(idleTimer);
        if (child.exitCode !== null || child.signalCode !== null) {
          settleCancelled();
          return;
        }
        child.once("exit", settleCancelled);
        killChild(child, "SIGTERM");
        graceTimer = setTimeout(() => {
          killChild(child, "SIGKILL");
          // If even SIGKILL is not observed promptly, settle regardless.
          graceTimer = setTimeout(settleCancelled, 1_000);
        }, cancelGraceMs);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      removeAbortListener = () => signal?.removeEventListener("abort", onAbort);

      input.registerSteer?.(async (message: string) => {
        if (settled || cancelled || steerMessage !== null) throw new Error("claude print run cannot steer right now");
        steerMessage = message;
        if (child.exitCode === null && child.signalCode === null) {
          killChild(child, "SIGTERM");
          graceTimer = setTimeout(() => killChild(child, "SIGKILL"), cancelGraceMs);
        }
      });

      child.once("error", cause => {
        clearTimeout(graceTimer);
        clearTimeout(idleTimer);
        removeAbortListener();
        if (cancelled) {
          settleCancelled();
          return;
        }
        if (!settled) {
          settled = true;
          reject(new Error("failed to spawn claude CLI", { cause }));
        }
      });

      // An early exit can close stdin before the write; close reports its outcome.
      child.stdin.on("error", () => {});
      child.stdin.end(taskPrompt);

      let buffer = "";
      let sawInit = false;
      let assistantError = "";
      let finalResult: StreamEvent | null = null;
      let lineBytes = 0;

      const settleError = (message: string): void => {
        if (!settled) {
          settled = true;
          clearTimeout(idleTimer);
          removeAbortListener();
          reject(new Error(message));
        }
      };

      const handleLine = (line: string): void => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let event: StreamEvent;
        try {
          event = JSON.parse(trimmed) as StreamEvent;
        } catch {
          return; // ignore non-JSON noise lines
        }
        if (!event || typeof event !== "object") return;
        if (options?.idleTimeoutMs !== undefined) idleTimer?.refresh();
        if (event.type === "system" && event.subtype === "init") {
          if (event.session_id !== input.harnessSessionRef) {
            killChild(child, "SIGKILL");
            settleError(`claude run failed: session id mismatch (run rejected)`);
          } else if (!sawInit && !settled) {
            sawInit = true;
            if (options?.idleTimeoutMs === undefined) clearTimeout(idleTimer);
            try {
              input.onNativeStarted?.();
            } catch (cause) {
              killChild(child, "SIGKILL");
              settled = true;
              reject(new Error("failed to record native Claude startup", { cause }));
            }
          }
          return;
        }
        if (sawInit && !settled && event.type) {
          const blocks = event.message?.content;
          if (event.type === "assistant" && Array.isArray(blocks)) {
            const texts: string[] = [];
            let activeTool: string | null = null;
            for (const block of blocks as { type?: string; text?: unknown; name?: unknown }[]) {
              if (!block || typeof block !== "object") continue;
              if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
                texts.push(block.text.trim());
              } else if (block.type === "tool_use" && typeof block.name === "string" && block.name.trim()) {
                const name = block.name.trim().slice(0, 128);
                activeTool = name;
                input.onProgress?.({ kind: "tools", text: name });
              }
            }
            if (activeTool) input.onActiveTool?.(activeTool);
            if (texts.length) input.onProgress?.({ kind: "commentary", text: sanitizeSecrets(texts.join("\n")) });
          } else if (event.type === "user" || event.type === "result") {
            input.onActiveTool?.(null);
          }
          const tool = event.type === "tool_progress" ||
            (Array.isArray(blocks) && blocks.some(b => b?.type === "tool_use" || b?.type === "tool_result"));
          input.onActivity?.(event.type === "result" ? "result" : tool ? "tool" : event.type === "assistant" ? "message" : "event");
        }
        if (event.type === "assistant" && event.error) {
          assistantError = errorText(event.error) || "assistant error";
        }
        if (event.type === "result") {
          if (
            typeof event.session_id === "string" &&
            event.session_id.length > 0 &&
            event.session_id !== input.harnessSessionRef
          ) {
            killChild(child, "SIGKILL");
            settleError(`claude run failed: session id mismatch in terminal result (run rejected)`);
            return;
          }
          finalResult = event;
        }
      };

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        const lines = chunk.split("\n");
        for (const [i, part] of lines.entries()) {
          lineBytes += Buffer.byteLength(part);
          if (brief && lineBytes > maxStdoutBytes) {
            killChild(child, "SIGKILL");
            settleError(`claude run failed: automated output exceeded ${maxStdoutBytes} bytes in one event`);
            return;
          }
          buffer += part;
          if (i === lines.length - 1) break;
          handleLine(buffer);
          buffer = "";
          lineBytes = 0;
        }
      });
      // Keep complete diagnostic lines that fit in the buffer. Dropping a partial
      // line avoids exposing a truncated credential that a redactor cannot match.
      let stderr = "";
      let truncated = false;
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        if (truncated) return;
        stderr += chunk;
        if (stderr.length > 8192) {
          stderr = stderr.slice(0, 8192);
          stderr = stderr.slice(0, stderr.lastIndexOf("\n") + 1);
          truncated = true;
        }
      });

      child.once("close", (code, exitSignal) => {
        clearTimeout(idleTimer);
        clearTimeout(graceTimer);
        if (cancelled) {
          settleCancelled();
          return;
        }
        removeAbortListener();
        if (settled) return;
        if (steerMessage !== null) {
          settled = true;
          input.onActiveTool?.(null);
          const nextBrief = input.brief ? { ...input.brief, operation: "reply" as const } : undefined;
          void runPrint({ ...input, goal: steerMessage, ...(nextBrief && { brief: nextBrief }) }, "resume").then(resolve, reject);
          return;
        }
        // Drain any final unterminated line before settling so a trailing
        // result event without a newline is still observed.
        if (buffer.trim().length > 0) {
          handleLine(buffer);
          buffer = "";
        }
        if (settled) return;
        settled = true;
        input.onActiveTool?.(null);
        const result: StreamEvent | null = finalResult;
        const fail = (message: string) => {
          const cause = [`exit=${code ?? exitSignal}`, result?.subtype, assistantError,
            errorText(result?.error), errorText(result?.errors), stderr.trim()].filter(Boolean).join("\n");
          reject(new Error(message, { cause }));
        };
        if (idleTimedOut) {
          fail(`claude run failed: no native progress for ${idleTimeoutMs / 1000} seconds${sawInit ? "" : " during startup"}`);
          return;
        }
        if (!sawInit) {
          fail("claude run failed: CLI exited without emitting session init");
          return;
        }
        if (!result) {
          fail("claude run failed: CLI exited without a terminal result event");
          return;
        }
        const subtype = typeof result.subtype === "string" ? result.subtype : "";
        const nonSuccessSubtype = subtype.length > 0 && subtype !== "success";
        if (
          assistantError ||
          result.is_error === true ||
          nonSuccessSubtype ||
          Boolean(result.error) ||
          errorText(result.errors).length > 0 ||
          code !== 0
        ) {
          fail("claude run failed");
          return;
        }
        try {
          resolve(readOutcome(extractResultText(result), Boolean(brief)));
        } catch (error) {
          reject(error);
        }
      });
    }).finally(() => removeAbortListener());
  }

  async function run(input: ClaudeRunInput, action: "start" | "resume"): Promise<ClaudeRunOutcome> {
    return mode === "print" ? await runPrint(input, action) : await runSdk(input, action);
  }

  async function attach(input: ClaudeRunInput): Promise<number> {
    assertSafeInput(input);
    const template = await loadPromptTemplate();
    const systemPrompt = renderPrompt(template, input, sessionBriefs);

    const args: string[] = [
      "--resume", input.harnessSessionRef,
      "--append-system-prompt", systemPrompt,
      ...PROMPT_SNAPSHOT_ARGS,
    ];
    if (model) {
      args.push("--model", model);
    }
    args.push(...buildPermissionArgs(input));

    return await new Promise<number>((resolve, reject) => {
      const child = spawnExecutable(command, args, {
        cwd: input.workspace,
        env: buildEnv(),
        stdio: "inherit",
      });
      child.once("error", cause => {
        reject(new Error("failed to spawn claude CLI", { cause }));
      });
      child.once("close", (code) => {
        resolve(code ?? 1);
      });
    });
  }

  return {
    id: "claude-code",
    label: "Claude Code",
    appearance: APPEARANCE,
    capabilities: ["execute", "report", "attach", "resume", "review", "reply", "context", "test", "plan_first"],
    sessions: {
      list: (workspace, options) => listClaudeSessions(workspace, options),
      read: (workspace, sessionId, options) => readClaudeSession(workspace, sessionId, options),
      discoverWorkspaces: projectsRoot => discoverClaudeWorkspaces(projectsRoot),
      outline: (workspace, sessionId, options) => outlineClaudeSession(workspace, sessionId, options),
      projectDocs: workspace => readProjectDocs(workspace),
    },
    start: input => run(input, "start"),
    resume: input => run(input, "resume"),
    attach,
  };
}
