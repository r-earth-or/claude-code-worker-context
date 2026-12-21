# Claude Code Worker 上下文插件

> 本仓库是 [cross-device-superagent](https://github.com/r-earth-or/cross-device-superagent) 的官方 Worker 插件，用于接入本机 Claude Code。

这个仓库维护 Worker 与本机 Claude Code 的接入，以及可注入执行会话的[上下文回报提示](prompts/worker-context.md)。中心持有任务，Worker 负责连接，Claude Code 的执行 agent 处理实际工作。

## 接入范围

- 接入已授权工作区中的原生会话，返回可核对的会话引用。向中心声明这份配置实际能新开、读取、续接或执行哪些操作。
- 在创建、续接或用户显式接入时加载模板，并由 Worker 提供实际报告脚本和绑定。独立打开的既有会话要明确完成加载后，才可声明“已配置回报”。
- 当用户直接在原生会话补充要求，执行 agent 调用本地脚本，把与任务有关的变化交回中心。目录里的其他聊天只按需要和权限浏览。

## Worker 入口与发布

Worker 不打包本插件，而是从 npm 下载 `@cross-device-superagent/claude-code-worker-context`，并按 package.json 的 `superagent` 清单（`{"apiVersion": 1, "id": "claude-code", "entry": "dist/worker-plugin.js", "binary": "claude"}`）加载。入口 `src/worker-plugin.ts` 导出 `createWorkerPlugin(host)`，`host` 带 `apiVersion`、`command`、`model`、`sessionBriefs`、`log`。本地开发时，把 Worker 的 `SUPERAGENT_PLUGIN_PATHS` 指向本仓库目录即可，不必发布。

本插件在 Worker 的官方白名单里。Worker 只安装带 npm 来源证明（provenance）、且证明指向本仓库 GitHub 地址的版本，所以发布必须在 GitHub Actions 里用 `npm publish --provenance` 完成（`publishConfig.provenance` 已开启）。本地发布的版本没有来源证明，Worker 会拒绝。运行时依赖只有 `@anthropic-ai/claude-agent-sdk`，在 package.json 里写死精确版本；Worker 安装插件时按 registry 的 sha512 单独取这一个 tarball，不装它的可选依赖和 peer 依赖（插件把本机的 `claude` 交给 SDK，不用 SDK 自带的二进制）。`prompts/` 必须随包发布。

## 开发与验证

Worker 插件默认用官方 Claude Agent SDK 驱动一个常驻的 Claude Code 会话（SDK 模式；`SUPERAGENT_CLAUDE_MODE=print` 切回 `print` 模式）：

- **SDK 模式（默认）**：`query()` 以流式输入启动，新会话用 `sessionId` 固定为 Worker 提议的 ID，续接用 `resume`，`title` 让 `/resume` 列表显示任务短标题。助手文本、工具调用实时转成 `onProgress` / `onActiveTool`；`result` 结束本回合。
- **纠偏与中止**：Watcher 的纠偏作为一条新的用户消息推进正在运行的会话，不中断进程；取消或租约到期时调用 `interrupt()` 并关闭会话。Worker 退出时会话随之结束（不接回），由 Worker 标记为结果待核实。
- **运行中提问与计划审批**：`AskUserQuestion` 经 `canUseTool` 交给 Worker 的 `askCenter`，答案按原问题回填，本回合继续。brief 带 `planFirst` 时以 `plan` 模式启动：计划正文从 Claude 写入的 `~/.claude/plans/*.md` 读取并以 `plan_approval` 提交；批准后切换到执行权限模式，退回时把反馈交给 Claude 重新出计划。批准之前，PreToolUse hook 只放行只读工具（读、搜索、提问、提交计划），计划模式本身不是硬性门槛。中心无法作答时（`askCenter` 返回 null），本回合结束并把问题作为 `question` 报告上报。
- **权限模式**：带 brief 的回合默认 `auto`（`SUPERAGENT_CLAUDE_PERMISSION_MODE` 可覆盖）。不用 `bypassPermissions`，因为该模式下 `canUseTool` 不会被调用，提问和计划审批就无从转交。其他需要人工批准的工具调用直接拒绝（无人值守）。
- **`print` 模式（显式切换）**：使用 `--print --output-format stream-json --verbose` 与 `--session-id` / `--resume`，纠偏为中止子进程后 `--resume` 追加指令。
- **受委派回合与原生回合**：带 `brief` 时通过 `--append-system-prompt` 注入受委派约定并以 `source: "center"` JSON 传入目标；`{"kind":"question"|"blocked","text":…}` 转为 Worker 等待报告。原生回合与 `attach` 注入[上下文回报提示](prompts/worker-context.md)，仅预先放行绑定固定的报告脚本 `Bash(<报告脚本> *)`。开启 `sessionBriefs` 后用户直接继续对话时每轮同步一份 `session_brief`。

子进程环境会移除所有 `SUPERAGENT_*` 凭据变量。在本仓运行 `npm ci` 和 `npm test` 构建插件并验证 SDK 模式（启动、续接、纠偏、中止、运行中提问、计划审批与批准前的工具门禁）、`print` 模式与会话索引/读取功能。与中心、Worker 的联调方法见 [cross-device-superagent](https://github.com/r-earth-or/cross-device-superagent) 的 README。

## 许可证

[Apache-2.0](LICENSE)，版权所有 © 2026 r-earth-or。

Claude Code 是 Anthropic 的商标。本项目是独立的开源项目，与 Anthropic 没有关联。
