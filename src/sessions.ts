import { createReadStream, statSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

export const SESSION_READ_MAX_BYTES = 64 * 1024;
const TITLE_SCAN_BYTES = 64 * 1024;
const TITLE_MAX_CHARS = 80;
// Appended to the head fragment when a single message exceeds the page limit.
const TRUNCATION_MARKER = "…[truncated]";
const TRUNCATION_MARKER_BYTES = Buffer.byteLength(TRUNCATION_MARKER);

// Cut text at a byte budget without splitting a UTF-8 sequence: trim back to
// the last code point boundary that fits.
function sliceBytes(text: string, budget: number): string {
  if (Buffer.byteLength(text) <= budget) return text;
  const buffer = Buffer.from(text, "utf8");
  let end = budget;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  return buffer.subarray(0, end).toString("utf8");
}
const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

// Sanitization copied from superagent-core src/shared/diagnostics.ts
// (sanitizeSecrets). The two repositories are independent, so the small
// function is duplicated here instead of imported across repo boundaries.
// Keep in sync with the source when the upstream patterns change.
export function sanitizeSecrets(text: string): string {
  for (const [name, value] of Object.entries(process.env)) {
    if (value && value.length >= 12 && /(?:TOKEN|PASSWORD|SECRET|ACCESS_KEY|API_?KEY)$/i.test(name)) {
      text = text.replaceAll(value, () => "[redacted]");
    }
  }
  return text
    .replace(/(\bBearer\s+)[^\s"',;]+/gi, "$1[redacted]")
    .replace(/(\b(?:api[_-]?key|password|passwd|credential|(?:access|refresh|auth|api|bearer|session|secret|client|id|oauth|csrf|worker|cli|web|bot|private|public)[_-]?token|token(?![s\w])|secret)["']?\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s&,;}]+)/gi, "$1[redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, "[redacted]")
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[redacted]@");
}

// Claude Code stores session transcripts at ~/.claude/projects/<slug>/*.jsonl.
// Slug rule verified against real directories on Linux (Claude Code 2.1.x):
//   /home/dev/work/cross-device-superagent  ->  -home-dev-work-cross-device-superagent
//   /home/dev/work/中文目录                ->  -home-dev-work-----
//   /tmp/ro-ws-test                            ->  -tmp-ro-ws-test
// Every character outside [A-Za-z0-9] (including "/", "_", ".", spaces and
// each non-ASCII UTF-16 code unit) becomes "-". Hyphens in the original path
// are already "-" and pass through unchanged. See test/sessions.test.mjs for
// the verification cases.
export function workspaceToSlug(workspace: string): string {
  return workspace.replace(/[^A-Za-z0-9]/g, "-");
}

export function defaultProjectsRoot(): string {
  return path.join(os.homedir(), ".claude", "projects");
}

export interface SessionListEntry {
  sessionId: string;
  updatedAt: string;
  sizeBytes: number;
  title: string | null;
  resumable: true;
}

export interface SessionReadResult {
  sessionId: string;
  workspace: string;
  excerpt: string;
  truncated: boolean;
  totalBytes: number;
  servedBytes: number;
  offsetBytes: number;
  nextOffsetBytes: number;
  sourceFormat: "claude-code-jsonl";
  offsetUnit: "bytes";
  fetchedAt: string;
}

function assertWorkspace(workspace: string): void {
  // 4096 matches the path cap the superagent-core wire schemas enforce on both
  // the registration contexts and the context_query workspace, so a declared
  // workspace can always be queried.
  if (typeof workspace !== "string" || !workspace.trim() || workspace.length > 4096 || workspace.includes("\0")) {
    throw new Error("workspace path is missing or invalid");
  }
}

async function projectsDir(workspace: string, projectsRoot: string): Promise<string> {
  assertWorkspace(workspace);
  const root = path.resolve(projectsRoot);
  const dir = path.join(root, workspaceToSlug(workspace));
  if (path.relative(root, dir).startsWith("..")) {
    throw new Error("resolved projects directory escapes the projects root");
  }
  return dir;
}

interface JsonlMessage {
  type?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  isCompactSummary?: boolean;
  aiTitle?: unknown;
  message?: {
    role?: string;
    content?: unknown;
    stop_reason?: unknown;
  };
}

function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter(block => block && typeof block === "object" && (block as { type?: string }).type === "text")
      .map(block => String((block as { text?: unknown }).text ?? ""))
      .join("\n");
  }
  return "";
}

function parseLine(line: string): JsonlMessage | null {
  try {
    const value = JSON.parse(line) as JsonlMessage | null;
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

// Slash-command invocations and local-command output are wrapped in XML-ish
// tags by the harness; they are bookkeeping, not a user-typed prompt.
const COMMAND_WRAPPER = /^\s*<command-(?:name|message|args|contents)\b/;
const LOCAL_COMMAND_WRAPPER = /^\s*<local-command-(?:stdout|stderr|caveat)\b/;

// A user message counts as a real conversation prompt only when it is neither
// meta (local-command caveats, harness-injected) nor a tool_result envelope.
function userPromptText(event: JsonlMessage): string {
  if (event.type !== "user" || event.isMeta || event.isSidechain) return "";
  const content = event.message?.content;
  if (typeof content === "string") {
    if (COMMAND_WRAPPER.test(content) || LOCAL_COMMAND_WRAPPER.test(content)) return "";
    return content;
  }
  if (Array.isArray(content)) {
    const hasToolResult = content.some(
      block => block && typeof block === "object" && (block as { type?: string }).type === "tool_result",
    );
    if (hasToolResult) return "";
    const text = textOfContent(content);
    if (COMMAND_WRAPPER.test(text) || LOCAL_COMMAND_WRAPPER.test(text)) return "";
    return text;
  }
  return "";
}

async function extractTitle(file: string): Promise<string | null> {
  // Scan only the head of the file: large sessions are never read in full.
  const stream = createReadStream(file, { encoding: "utf8", start: 0, end: TITLE_SCAN_BYTES - 1 });
  try {
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      const event = parseLine(line);
      if (!event) continue;
      const text = userPromptText(event).replace(/\s+/g, " ").trim();
      if (text) return [...text].slice(0, TITLE_MAX_CHARS).join("");
    }
    return null;
  } catch {
    return null;
  } finally {
    stream.destroy();
  }
}

export async function listClaudeSessions(
  workspace: string,
  options?: { projectsRoot?: string },
): Promise<SessionListEntry[]> {
  const dir = await projectsDir(workspace, options?.projectsRoot ?? defaultProjectsRoot());
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const entries: SessionListEntry[] = [];
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const sessionId = name.slice(0, -".jsonl".length);
    if (!UUID_PATTERN.test(sessionId)) continue;
    const file = path.join(dir, name);
    let info;
    try {
      info = await stat(file);
    } catch {
      continue; // removed between readdir and stat
    }
    if (!info.isFile()) continue;
    entries.push({
      sessionId,
      updatedAt: info.mtime.toISOString(),
      sizeBytes: info.size,
      title: await extractTitle(file),
      resumable: true,
    });
  }
  entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return entries;
}

async function extractWorkspaceCwd(file: string): Promise<string | null> {
  const stream = createReadStream(file, { encoding: "utf8", start: 0, end: TITLE_SCAN_BYTES - 1 });
  try {
    const reader = createInterface({ input: stream, crlfDelay: Infinity });
    let count = 0;
    for await (const line of reader) {
      count += 1;
      if (count > 30) break;
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as { cwd?: unknown } | null;
        if (parsed && typeof parsed.cwd === "string" && parsed.cwd.trim().length > 0) {
          return parsed.cwd;
        }
      } catch {
        // ignore corrupt prefix line
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    stream.destroy();
  }
}

export async function discoverClaudeWorkspaces(projectsRoot = defaultProjectsRoot()): Promise<string[]> {
  let dirs;
  try {
    dirs = await readdir(projectsRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const discovered: { cwd: string; mtimeMs: number }[] = [];
  const tmpPrefix = `${os.tmpdir()}${path.sep}`;
  for (const dirent of dirs) {
    if (!dirent.isDirectory()) continue;
    const projectDir = path.join(projectsRoot, dirent.name);
    let files: string[];
    try {
      files = (await readdir(projectDir)).filter(name => name.endsWith(".jsonl"));
    } catch {
      continue;
    }
    const candidates: { file: string; mtimeMs: number }[] = [];
    for (const name of files) {
      const file = path.join(projectDir, name);
      try {
        const info = await stat(file);
        if (info.isFile()) candidates.push({ file, mtimeMs: info.mtimeMs });
      } catch {
        // ignore vanished file
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const candidate of candidates.slice(0, 3)) {
      const cwd = await extractWorkspaceCwd(candidate.file);
      if (!cwd) continue;
      const resolved = path.resolve(cwd);
      const tmp = path.resolve(os.tmpdir());
      const norm = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;
      const nResolved = norm(resolved);
      const nTmp = norm(tmp);
      if (
        nResolved === "/tmp" ||
        nResolved.startsWith("/tmp/") ||
        nResolved === nTmp ||
        nResolved.startsWith(nTmp + path.sep) ||
        resolved.startsWith(tmpPrefix)
      ) continue;
      try {
        if (!statSync(resolved).isDirectory()) continue;
      } catch {
        continue;
      }
      discovered.push({ cwd: resolved, mtimeMs: candidates[0].mtimeMs });
      break;
    }
  }
  discovered.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const item of discovered) {
    if (seen.has(item.cwd)) continue;
    seen.add(item.cwd);
    unique.push(item.cwd);
  }
  return unique;
}

function clipToolName(input: unknown): string {
  if (typeof input !== "object" || input === null) return "";
  const name = (input as { name?: unknown }).name;
  return typeof name === "string" ? name.slice(0, 64) : "";
}

// Summarize one transcript line into zero or more human-readable lines.
// Tool use/result details compress to one-line markers; everything else
// (system notices, snapshots, harness bookkeeping) is omitted.
function summarizeLine(event: JsonlMessage): string[] {
  if (event.isSidechain || event.isMeta) return [];
  const content = event.message?.content;
  if (event.type === "user") {
    if (typeof content === "string") {
      const text = content.trim();
      if (!text || COMMAND_WRAPPER.test(text) || LOCAL_COMMAND_WRAPPER.test(text)) return [];
      return [`[user] ${text}`];
    }
    if (!Array.isArray(content)) return [];
    const out: string[] = [];
    let results = 0;
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const type = (block as { type?: string }).type;
      if (type === "text") {
        const text = String((block as { text?: unknown }).text ?? "").trim();
        if (text && !COMMAND_WRAPPER.test(text) && !LOCAL_COMMAND_WRAPPER.test(text)) out.push(`[user] ${text}`);
      } else if (type === "tool_result") {
        results += 1;
      }
    }
    if (results) out.push(`[tool_result x${results}]`);
    return out;
  }
  if (event.type === "assistant") {
    if (!Array.isArray(content)) return [];
    const stop = event.message?.stop_reason;
    const callsTool = stop === "tool_use" || content.some(block => block && typeof block === "object" && block.type === "tool_use");
    const marker = callsTool ? "[assistant:commentary]"
      : typeof stop === "string" && stop ? "[assistant:final_answer]" : "[assistant]";
    const out: string[] = [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const type = (block as { type?: string }).type;
      if (type === "text") {
        const text = String((block as { text?: unknown }).text ?? "").trim();
        if (text) out.push(`${marker} ${text}`);
      } else if (type === "tool_use") {
        out.push(`[tool: ${clipToolName(block) || "unknown"}]`);
      }
    }
    return out;
  }
  return [];
}

export async function readClaudeSession(
  workspace: string,
  sessionId: string,
  options?: { offsetBytes?: number; limitBytes?: number; tail?: boolean; projectsRoot?: string },
): Promise<SessionReadResult> {
  assertWorkspace(workspace);
  if (!UUID_PATTERN.test(sessionId)) {
    throw new Error("sessionId must be a UUID");
  }
  const limitBytes = options?.limitBytes ?? SESSION_READ_MAX_BYTES;
  if (!Number.isInteger(limitBytes) || limitBytes < 1 || limitBytes > SESSION_READ_MAX_BYTES) {
    throw new Error(`limitBytes must be an integer between 1 and ${SESSION_READ_MAX_BYTES}`);
  }
  const dir = await projectsDir(workspace, options?.projectsRoot ?? defaultProjectsRoot());
  const file = path.join(dir, `${sessionId}.jsonl`);
  // The UUID-only filename cannot escape dir, but verify the resolved path
  // prefix anyway as defense in depth against a symlinked projects directory.
  const rootResolved = path.resolve(options?.projectsRoot ?? defaultProjectsRoot());
  if (!file.startsWith(dir + path.sep) || (dir !== rootResolved && !dir.startsWith(rootResolved + path.sep))) {
    throw new Error("resolved session path escapes the projects directory");
  }
  const handle = await open(file, "r");
  let info;
  try {
    info = await handle.stat();
    if (!info.isFile()) throw new Error("session transcript is not a regular file");
  } finally {
    await handle.close();
  }
  const totalBytes = info.size;

  if (options?.tail === true && options?.offsetBytes === undefined) {
    const startByte = Math.max(0, totalBytes - Math.max(limitBytes * 8, 256 * 1024));
    const stream = createReadStream(file, { encoding: "utf8", start: startByte });
    const collected: string[] = [];
    let skippingFirst = startByte > 0;
    try {
      const reader = createInterface({ input: stream, crlfDelay: Infinity });
      for await (const line of reader) {
        if (skippingFirst) {
          // A mid-file byte offset can split the leading line; drop it cleanly.
          skippingFirst = false;
          continue;
        }
        if (!line.trim()) continue;
        const event = parseLine(line);
        if (!event) continue;
        for (const summary of summarizeLine(event)) {
          collected.push(sanitizeSecrets(summary));
        }
      }
    } finally {
      stream.destroy();
    }
    const kept: string[] = [];
    let excerptBytes = 0;
    for (let index = collected.length - 1; index >= 0; index -= 1) {
      const clean = collected[index];
      const addition = (kept.length ? 1 : 0) + Buffer.byteLength(clean);
      if (excerptBytes + addition <= limitBytes) {
        kept.push(clean);
        excerptBytes += addition;
        continue;
      }
      if (!kept.length) {
        const budget = limitBytes - TRUNCATION_MARKER_BYTES;
        if (budget > 0) kept.push(sliceBytes(clean, budget) + TRUNCATION_MARKER);
      }
      break;
    }
    kept.reverse();
    const excerpt = kept.join("\n");
    return {
      sessionId,
      workspace,
      excerpt,
      truncated: startByte > 0 || kept.length < collected.length,
      totalBytes,
      servedBytes: Buffer.byteLength(excerpt),
      offsetBytes: startByte,
      nextOffsetBytes: totalBytes,
      sourceFormat: "claude-code-jsonl",
      offsetUnit: "bytes",
      fetchedAt: new Date().toISOString(),
    };
  }

  const offsetBytes = Math.max(0, Math.min(options?.offsetBytes ?? 0, totalBytes));

  const stream = createReadStream(file, { encoding: "utf8", start: offsetBytes });
  // Redaction happens per summary line, before the byte limit is enforced, so
  // the served excerpt can never exceed limitBytes through expansion after the
  // fact. (Redaction only ever shrinks text, but enforcing the limit on the
  // exact served bytes keeps the invariant independent of that assumption.)
  const redacted: string[] = [];
  let excerptBytes = 0;
  let consumedBytes = 0;
  let truncated = false;
  try {
    const reader = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of reader) {
      consumedBytes += Buffer.byteLength(line) + 1; // newline consumed by the reader
      if (!line.trim()) continue;
      const event = parseLine(line);
      if (!event) continue;
      const lineStartBytes = consumedBytes - Buffer.byteLength(line) - 1;
      for (const summary of summarizeLine(event)) {
        const clean = sanitizeSecrets(summary);
        const addition = (redacted.length ? 1 : 0) + Buffer.byteLength(clean);
        if (excerptBytes + addition <= limitBytes) {
          redacted.push(clean);
          excerptBytes += addition;
          continue;
        }
        truncated = true;
        const fitsOnFreshPage = addition <= limitBytes;
        if (fitsOnFreshPage && redacted.length > 0 && lineStartBytes > 0) {
          // The message fits on a fresh page but not behind the lines already
          // collected here. Rewind the scan to the start of its line so the
          // next page begins exactly there; nothing is skipped or duplicated.
          // (When this is the first line of the scan, rewinding is a no-op and
          // the fragment branch below serves it instead.)
          consumedBytes = lineStartBytes;
        } else {
          // The message cannot fit on any page, or it is the first line of the
          // scan and does not fit even here. Either way it must surface rather
          // than wedge paging or silently vanish: serve a head fragment of the
          // redacted line within the remaining budget, marked as elided, and
          // let the scan advance past the whole source line.
          const separator = redacted.length ? 1 : 0;
          const budget = limitBytes - excerptBytes - separator - TRUNCATION_MARKER_BYTES;
          if (budget > 0) {
            redacted.push(sliceBytes(clean, budget) + TRUNCATION_MARKER);
          }
        }
        break;
      }
      if (truncated) break;
    }
  } finally {
    stream.destroy();
  }
  // consumedBytes is an exact count of bytes scanned in this pass, except the
  // trailing newline of the final line may not exist in the file. nextOffset is
  // only meaningful to within a line boundary, which is sufficient for paging
  // because extraction is line-oriented either way.
  const scannedBytes = Math.min(consumedBytes, totalBytes - offsetBytes);
  const reachedEnd = offsetBytes + scannedBytes >= totalBytes;
  if (!reachedEnd) truncated = true;
  const excerpt = redacted.join("\n");
  const servedBytes = Buffer.byteLength(excerpt);
  return {
    sessionId,
    workspace,
    excerpt,
    truncated,
    totalBytes,
    servedBytes,
    offsetBytes,
    nextOffsetBytes: Math.min(offsetBytes + scannedBytes, totalBytes),
    sourceFormat: "claude-code-jsonl",
    offsetUnit: "bytes",
    fetchedAt: new Date().toISOString(),
  };
}

/* ---------- session outline (device index material) ---------- */

export const OUTLINE_PROMPT_CHARS = 300;
export const OUTLINE_RECENT_PROMPTS = 5;
export const OUTLINE_COMPACT_CHARS = 3000;
// Dispatches from the center open their session with this JSON preamble.
const CENTER_PREAMBLE = /^\s*\{\s*"source"\s*:\s*"center"/;

export interface SessionOutline {
  sessionId: string;
  updatedAt: string;
  sizeBytes: number;
  /** Claude Code's own generated title (latest `ai-title` record). */
  aiTitle: string | null;
  firstPrompt: string | null;
  /** The last few things the user asked, oldest first. */
  recentPrompts: string[];
  /** Head of the latest compaction summary Claude Code wrote, if any. */
  compactSummary: string | null;
  userTurns: number;
  /** The session was started by a superagent center dispatch, not by the user. */
  fromCenter: boolean;
}

const clip = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : flat;
};

/**
 * A compact outline of one session for building the device index: one pass
 * over the whole transcript (the `ai-title` record usually sits well past the
 * head), keeping only titles, the user's own prompts and compaction
 * summaries. For local search only, also stream answers to the caller.
 */
export async function outlineClaudeSession(
  workspace: string,
  sessionId: string,
  options?: { projectsRoot?: string; onAnswer?(text: string): void },
): Promise<SessionOutline> {
  assertWorkspace(workspace);
  if (!UUID_PATTERN.test(sessionId)) throw new Error("sessionId must be a UUID");
  const dir = await projectsDir(workspace, options?.projectsRoot ?? defaultProjectsRoot());
  const file = path.join(dir, `${sessionId}.jsonl`);
  const info = await stat(file);
  if (!info.isFile()) throw new Error("session transcript is not a regular file");
  let aiTitle: string | null = null;
  let firstPrompt: string | null = null;
  let compact: string | null = null;
  let fromCenter = false;
  let userTurns = 0;
  const recent: string[] = [];
  const stream = createReadStream(file, { encoding: "utf8" });
  try {
    const reader = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of reader) {
      if (!line.trim()) continue;
      const event = parseLine(line);
      if (!event) continue;
      if (event.type === "ai-title" && typeof event.aiTitle === "string" && event.aiTitle.trim()) {
        aiTitle = clip(event.aiTitle, TITLE_MAX_CHARS);
        continue;
      }
      if (event.type === "user" && event.isCompactSummary) {
        compact = textOfContent(event.message?.content);
        continue;
      }
      if (options?.onAnswer && event.type === "assistant") {
        for (const line of summarizeLine(event)) {
          if (/^\[assistant(?::final_answer)?\] /.test(line)) options.onAnswer(sanitizeSecrets(line));
        }
        continue;
      }
      const text = userPromptText(event).trim();
      if (!text || /^\s*<(?:system-reminder|task-notification)\b/.test(text)) continue;
      if (firstPrompt === null) {
        fromCenter = CENTER_PREAMBLE.test(text);
        firstPrompt = clip(text, OUTLINE_PROMPT_CHARS);
      }
      userTurns += 1;
      recent.push(clip(text, OUTLINE_PROMPT_CHARS));
      if (recent.length > OUTLINE_RECENT_PROMPTS) recent.shift();
    }
  } finally {
    stream.destroy();
  }
  // The compaction summary leads with a fixed preamble; keep what follows it.
  const summaryBody = compact?.replace(/^[\s\S]*?\bSummary:\s*/, "") ?? null;
  return {
    sessionId,
    updatedAt: info.mtime.toISOString(),
    sizeBytes: info.size,
    aiTitle: aiTitle && sanitizeSecrets(aiTitle),
    firstPrompt: firstPrompt && sanitizeSecrets(firstPrompt),
    // While the window still holds the first prompt, drop it: it is reported above.
    recentPrompts: (userTurns > OUTLINE_RECENT_PROMPTS ? recent : recent.slice(1)).map(sanitizeSecrets),
    compactSummary: summaryBody ? sanitizeSecrets([...summaryBody.trim()].slice(0, OUTLINE_COMPACT_CHARS).join("")) : null,
    userTurns,
    fromCenter,
  };
}
