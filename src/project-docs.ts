import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";
import { sanitizeSecrets } from "./sessions.js";

/**
 * The common description files of a project, for building the device index
 * without starting a harness session: READMEs, agent instructions (AGENTS.md,
 * CLAUDE.md, GEMINI.md) and the dependency manifest. The workspace root and
 * its direct subdirectories are read (a workspace folder often holds several
 * repositories); symlinks, hidden folders and dependency folders are skipped.
 */

export const PROJECT_DOC_MAX_BYTES = 6 * 1024;
export const PROJECT_DOCS_TOTAL_BYTES = 48 * 1024;
const MAX_SUBDIRS = 12;

const ROOT_DOCS = [/^readme(\.[a-z]+)?$/i, /^agents\.md$/i, /^claude\.md$/i, /^gemini\.md$/i];
const MANIFESTS = [/^package\.json$/, /^pyproject\.toml$/, /^cargo\.toml$/i, /^go\.mod$/];
const NESTED = [{ dir: ".claude", file: /^claude\.md$/i }];
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "target", "vendor", "venv", "__pycache__"]);

export interface ProjectDoc {
  /** Relative to the workspace, "/"-separated. */
  path: string;
  bytes: number;
  truncated: boolean;
  text: string;
}

export interface ProjectDocs {
  workspace: string;
  files: ProjectDoc[];
  /** Direct subdirectories (repositories, packages), for orientation. */
  subdirs: string[];
}

async function readHead(file: string, max: number): Promise<{ text: string; bytes: number; truncated: boolean }> {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    const buffer = Buffer.alloc(Math.min(size, max));
    await handle.read(buffer, 0, buffer.length, 0);
    let text = buffer.toString("utf8");
    if (size > max) text = text.replace(/�+$/, "");
    return { text, bytes: size, truncated: size > max };
  } finally {
    await handle.close();
  }
}

/** package.json is mostly noise for an index: keep what describes the project. */
function condenseManifest(name: string, text: string): string {
  if (name !== "package.json") return text;
  try {
    const pkg = JSON.parse(text) as Record<string, unknown>;
    const keys = (value: unknown) => value && typeof value === "object" ? Object.keys(value) : undefined;
    return JSON.stringify({
      name: pkg.name, description: pkg.description, type: pkg.type, engines: pkg.engines,
      scripts: keys(pkg.scripts), dependencies: keys(pkg.dependencies), devDependencies: keys(pkg.devDependencies),
    }, null, 1);
  } catch {
    return text;
  }
}

async function regularFile(file: string): Promise<boolean> {
  try {
    return (await lstat(file)).isFile();
  } catch {
    return false;
  }
}

export async function readProjectDocs(workspace: string): Promise<ProjectDocs> {
  if (typeof workspace !== "string" || !path.isAbsolute(workspace) || workspace.includes("\0")) {
    throw new Error("workspace path is missing or invalid");
  }
  const files: ProjectDoc[] = [];
  let total = 0;
  const add = async (relative: string) => {
    if (total >= PROJECT_DOCS_TOTAL_BYTES) return;
    const file = path.join(workspace, relative);
    if (!(await regularFile(file))) return;
    const head = await readHead(file, Math.min(PROJECT_DOC_MAX_BYTES, PROJECT_DOCS_TOTAL_BYTES - total));
    const text = sanitizeSecrets(condenseManifest(path.basename(relative), head.text));
    total += Buffer.byteLength(text);
    files.push({ path: relative.split(path.sep).join("/"), bytes: head.bytes, truncated: head.truncated, text });
  };
  const describe = async (relativeDir: string) => {
    let names: string[];
    try {
      names = (await readdir(path.join(workspace, relativeDir))).sort();
    } catch {
      return;
    }
    for (const pattern of [...ROOT_DOCS, ...MANIFESTS]) {
      const name = names.find(entry => pattern.test(entry));
      if (name) await add(path.join(relativeDir, name));
    }
    for (const nested of NESTED) {
      if (!names.includes(nested.dir)) continue;
      const inner = await readdir(path.join(workspace, relativeDir, nested.dir)).catch(() => [] as string[]);
      const name = inner.find(entry => nested.file.test(entry));
      if (name) await add(path.join(relativeDir, nested.dir, name));
    }
  };
  await describe("");
  const subdirs: string[] = [];
  for (const entry of await readdir(workspace, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
    subdirs.push(entry.name);
  }
  subdirs.sort();
  for (const dir of subdirs.slice(0, MAX_SUBDIRS)) await describe(dir);
  return { workspace, files, subdirs: subdirs.slice(0, 64) };
}
