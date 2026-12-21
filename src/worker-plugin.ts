import { createClaudeCodePlugin, discoverClaudeWorkspaces, type ClaudeNativeAnswer, type ClaudeNativeQuestion, type ClaudeRunInput } from "./index.js";

/**
 * Superagent Worker entry (plugin API 1), named by `superagent.entry` in
 * package.json. The Worker imports this module and calls createWorkerPlugin
 * with its host settings; the returned object is the contract the Worker
 * dispatches through.
 */
export const PLUGIN_API_VERSION = 1;

export interface PluginHost {
  apiVersion: number;
  command?: string;
  model?: string;
  sessionBriefs: boolean;
  log(message: string): void;
}

interface RunInput {
  workspace: string;
  taskId: string;
  bindingId: string;
  harnessSessionRef: string;
  reportCommand: string;
  goal: string;
  title?: string;
  brief: Parameters<ReturnType<typeof createClaudeCodePlugin>["start"]>[0]["brief"];
  signal: AbortSignal;
  detachSignal?: AbortSignal;
  onNativeStarted(harnessSessionRef: string): void;
  onActivity?: ClaudeRunInput["onActivity"];
  onProgress?: ClaudeRunInput["onProgress"];
  onActiveTool?: ClaudeRunInput["onActiveTool"];
  onRuntimeMeta?: ClaudeRunInput["onRuntimeMeta"];
  registerSteer?: ClaudeRunInput["registerSteer"];
  askCenter?: (question: ClaudeNativeQuestion) => Promise<ClaudeNativeAnswer | null>;
}

export function createWorkerPlugin(host: PluginHost) {
  if (host.apiVersion !== PLUGIN_API_VERSION) throw new Error(`unsupported plugin API ${host.apiVersion}`);
  const plugin = createClaudeCodePlugin({
    ...(host.command && { command: host.command }),
    ...(host.model && { model: host.model }),
    sessionBriefs: host.sessionBriefs,
    mode: process.env.SUPERAGENT_CLAUDE_MODE === "print" ? "print" : "sdk",
  });
  return {
    id: plugin.id,
    harness: "claude-code",
    label: plugin.label,
    ...(host.model && { model: host.model }),
    capabilities: plugin.capabilities,
    appearance: plugin.appearance,
    sessions: plugin.sessions,
    discoverWorkspaces: () => discoverClaudeWorkspaces(),
    // The SDK session dies with the Worker, so there is no reattach: an aborted
    // run is reported uncertain and resumed fresh by the center.
    run: (action: "start" | "resume", input: RunInput) => {
      const native = { ...input, onNativeStarted: (id?: string) => input.onNativeStarted(id ?? input.harnessSessionRef) };
      return action === "start" ? plugin.start(native) : plugin.resume(native);
    },
    attach: (input: Omit<RunInput, "brief" | "signal" | "onNativeStarted">) => plugin.attach(input),
  };
}
