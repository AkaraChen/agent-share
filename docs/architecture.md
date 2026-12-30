# 架构总览

`agent-remote` 是一个单二进制方案整合器：所有协议、鉴权、沙盒与工具能力均复用成熟上游库，自身只保留清晰边界的薄胶水层。

## 模块与选型

仓库为 Bun Workspaces Monorepo：核心单二进制服务端/客户端位于 `agent-remote/`，DeepSeek Harness 插件位于 `dsh/`。

| 职责 | 核心依赖 | 代码位置 |
|---|---|---|
| CLI 入口与交互 | `citty`、`@clack/prompts` | `agent-remote/src/cli/` |
| SSHv2 服务端与客户端 | `ssh2`、`rate-limiter-flexible` | `agent-remote/src/ssh/`、`agent-remote/src/client/` |
| ACP v1 协议与多 Agent 驱动 | `@agentclientprotocol/sdk`、`@botiverse/oar` | `agent-remote/src/acp/`、`agent-remote/src/engine/` |
| 6 工具 MCP（Read/Write/Edit/Glob/Grep/Bash） | `@botiverse/oar/mcp`、`@modelcontextprotocol/sdk`、`fast-glob`、`diff`、`@vscode/ripgrep`、`tree-kill`、`mcp-remote` | `agent-remote/src/tools/`、`agent-remote/src/engine/mcp-bridge.ts` |
| 禁内网沙盒隔离 | `@microsoft/mxc-sdk/v1`（Linux `bubblewrap` + `slirp4netns`）、`node:net` `BlockList` | `agent-remote/src/sandbox/`、`agent-remote/src/network/` |
| 宿主机静态 API Key 提取 | Rust N-API 封装上游 `sandbox-agent-agent-credentials`（强锁 `include_oauth: false`） | `agent-remote/native/agent-credentials-napi/`、`agent-remote/src/credentials/` |
| 沙盒出站换头反代 | `hono/proxy`（防 SSRF + 禁 `3xx` 自动跳转） | `agent-remote/src/proxy/` |
| 控制面 API 与鉴权 | `hono`、`hono/client`、`@hono/zod-validator`、`zod` v4、`better-auth`、`Bun.password`（Argon2id） | `agent-remote/src/web/`、`agent-remote/src/auth/`、`agent-remote/src/contracts/` |
| 持久化与内嵌迁移 | `drizzle-orm` + `bun:sqlite` | `agent-remote/src/db/`、`agent-remote/drizzle/` |
| Web 面板前端 | React 19、Vite、Tailwind v4、shadcn/ui、`@tanstack/react-router`、`@tanstack/react-query`、`react-hook-form`、`@phosphor-icons/react`、`@lobehub/icons-static-svg`、`sonner` | `agent-remote/web/` |
| 单二进制打包与自释放 | `bun build --compile`、`with { type: "file" }` | `agent-remote/scripts/compile.ts`、`agent-remote/src/runtime/native-assets.ts` |

## 接缝说明（Seams）

- **客户端 ↔ 服务端（SSH）**：`ssh2` 鉴权建连，主通道透传 ACP 流，反向转发把客户端本地 MCP 暴露给服务端。
- **ACP 网关 ↔ Agent 运行时**：`@agentclientprotocol/sdk` 接管标准 ACP，直驱 `@botiverse/oar` 跑各家 CLI，事件全量落库。
- **宿主机 Agent ↔ 客户端工具**：服务端桥接经 `ssh2` 反向连回客户端 HTTP MCP，写与执行操作先弹 ACP 审批。
- **宿主机 Agent ↔ 沙盒工具**：服务端在 MXC 隔离目录起 HTTP MCP，经本地回环给 Agent 调 6 工具。
- **仅认 stdio 的 CLI ↔ HTTP MCP**：经内置 `__mcp-remote --no-oauth` 子命令把 HTTP MCP 桥接为 stdio。
- **宿主机凭据 ↔ 沙盒 Agent**：Rust N-API 静默抽宿主机静态 Key（跳过 OAuth），仅把假 Token 经 UDS 送进沙盒。
- **沙盒 Agent ↔ 模型厂商**：断网沙盒经 UDS 连宿主机 `hono/proxy`，校验非内网并换真 Key 透传 SSE 流。
- **Web 前端 ↔ 控制面后端**：前端用 `hc<AppType>` 调 Hono RPC，Cookie 走 Better-Auth，与 SSH 共用用户表。
- **单二进制 ↔ 内嵌资产**：构建期内嵌前端、SQL 迁移、MXC 与 Rust N-API，运行时从 `$bunfs` 自释放。

## Agent Share 的工作区入口

DSH 通过 `agents` 和 `remote-agents` 的 `--json --catalog` 获取可用 Agent 和成员可用的模型。本机扫描只列出已安装的 Agent。主会话和子 Agent 共用 `local` 或 `connect` 的启动参数，`--tools borrower` 表示工具使用借用方工作区。执行位置由 `agent-remote` 在启动时选择。

- 本机按静态凭据和可用的断网后端选择。远端在同一条已认证 SSH 连接上请求 `acp-agents`，按当前成员可用的执行方式选择。有 `inside` 时优先使用，只有明确支持宿主机执行时才可选 `outside`。探测失败、结果不明确或隔离启动失败都会中止请求。
- SSH 执行命令仍传 `--tools client` 和具体位置。独立 CLI 原有的 `--tools client|sandbox`、默认 `outside` 和显式 `--placement` 保持兼容。旧客户端会拒绝无法识别的 `borrower`，避免按旧默认值启动。
- DSH 内置模型的会话工具由 DSH 自身权限控制，升级前的会话绑定不再生效。

## 2×2 执行矩阵

| Agent 位置 | Tool 位置 | 约束与行为 |
|---|---|---|
| `outside`（宿主机） | `client`（用户本机） | 订阅态与 API Key 均可用；服务端在空桩目录跑 Agent，工具经 SSH 反向调用户本机 MCP |
| `outside`（宿主机） | `sandbox`（服务端沙盒） | 订阅态与 API Key 均可用；Agent 跑宿主机，工具在服务端 MXC 沙盒工作区执行 |
| `inside`（服务端沙盒） | `client`（用户本机） | 仅宿主机存在静态 API Key 时开放；断网沙盒经 UDS 分别接 `hono/proxy` 与客户端 MCP |
| `inside`（服务端沙盒） | `sandbox`（服务端沙盒） | 仅宿主机存在静态 API Key 时开放；Agent 与工具均在 MXC 沙盒内运行，模型流量经 UDS 反代出站 |
