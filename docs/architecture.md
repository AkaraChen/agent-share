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

## ACP 会话的所有权与重连

一个 SSH 网关里的所有连接共享同一个 `AcpSessionManager`。它按 `sessionId` 分配执行权。同一会话一次只能执行一个操作，不同会话可以并行。

```mermaid
flowchart TB
  A["连接 A · ACP 网关"] -->|申请会话| M
  B["连接 B · ACP 网关"] -->|申请同一会话| M
  M["AcpSessionManager<br/>按 sessionId 协调"] -->|授予当前连接| L["SessionLease<br/>准备 · 执行 · 关闭"]
  M -->|独占父会话| F["分叉或删除"]
  L -->|运行与停止| R["Agent 运行时"]
  L -->|绑定与清理| W["当前连接的 MCP 桥<br/>服务端临时目录"]
  L -->|保存事件与配置| D[("SQLite")]
  F -->|复制或删除记录| D
  R -->|调用工作区工具| W
```

- **会话忙时**，初始化、历史回放、切换模型和发送消息共用一个独占入口。冲突请求立即返回 `-32602`。审批回复与取消可以继续送达，分叉期间不能再对同一个父会话分叉。
- **空闲时重连**，B 先登记为待接手方。A 失去执行权，停止运行时，等未完成的操作退出，再清理工具桥和临时目录。之后 B 重读数据库并建立自己的工具桥。即使 B 此时也断开，C 仍要等 A 和 B 都清理完毕。
- **关闭与删除**，`session/close` 只关闭本连接持有或正在恢复的会话，历史仍可恢复。`session/delete` 需要会话空闲，先回收旧连接的资源，再删除记录。

所有权协调的范围是同一个服务实例。SQLite 在写事务内分配事件序号，独立启动的多个服务进程不会共享内存里的会话管理器。

## Agent Share 的工作区入口

DSH 通过 `agents` 和 `remote-agents` 的 `--json --catalog` 获取可用 Agent 和成员可用的模型。本机扫描只列出已安装的 Agent。主会话和子 Agent 共用 `local` 或 `connect` 的启动参数，`--tools borrower` 表示工具使用借用方工作区。执行位置由 `agent-remote` 在启动时选择。

- 本机按静态凭据和可用的断网后端选择。远端在同一条已认证 SSH 连接上请求 `acp-agents`，按当前成员可用的执行方式选择。有 `inside` 时优先使用，只有明确支持宿主机执行时才可选 `outside`。探测失败、结果不明确或隔离启动失败都会中止请求。
- 独立 CLI 可将 `--placement auto|outside|inside` 与 `--tools client|sandbox` 独立组合。默认位置仍为 `outside`。`--tools borrower` 保留为 `--tools client --placement auto` 的兼容简写。SSH 传输使用解析后的具体位置。旧客户端会拒绝无法识别的 `borrower`，避免按旧默认值启动。
- DSH 内置模型的会话工具由 DSH 自身权限控制，升级前的会话绑定不再生效。
- 客户端决定会话提示词和工具偏好。`agent-remote` 只注册工具、传递运行参数，不根据 MCP 服务名称或数量拼接系统提示词。

## 托管启动

`agent-remote serve --ready-json` 在各监听器就绪后向标准输出写一行 JSON。托管方校验版本、指纹和预期端口。未开启的监听器端口为 `null`。DSH 只接受本机配置的控制地址。未使用该选项时，独立 CLI 保留可读日志。

```json
{"event":"ready","version":1,"webPort":3000,"sshPort":2222,"fingerprint":"SHA256:…","externalPort":51643}
```

多平台共用服务时，托管方通过环境变量 `AGENT_REMOTE_EXTERNALS` 传入 JSON 数组，每项包含 `source` 和 `key`。每个来源分配一把独立的临时密钥（32 个随机字节，小写十六进制），分别交给对应适配器。重复来源或密钥会中止启动。单平台仍可使用 `AGENT_REMOTE_EXTERNAL_SOURCE` 和 `AGENT_REMOTE_EXTERNAL_KEY`，两种配置方式互斥。

## 2×2 执行矩阵

| Agent 位置 | Tool 位置 | 约束与行为 |
|---|---|---|
| `outside`（宿主机） | `client`（用户本机） | 订阅态与 API Key 均可用；服务端在空桩目录跑 Agent，工具经 SSH 反向调用户本机 MCP |
| `outside`（宿主机） | `sandbox`（服务端沙盒） | 订阅态与 API Key 均可用；Agent 跑宿主机，工具在服务端 MXC 沙盒工作区执行 |
| `inside`（服务端沙盒） | `client`（用户本机） | 仅宿主机存在静态 API Key 时开放；断网沙盒经 UDS 分别接 `hono/proxy` 与客户端 MCP |
| `inside`（服务端沙盒） | `sandbox`（服务端沙盒） | 仅宿主机存在静态 API Key 时开放；Agent 与工具均在 MXC 沙盒内运行，模型流量经 UDS 反代出站 |

## 外部成员的授权边界

1. **网络**。Remote 创建网络邀请码，接收端用它配对并取得主机设备 ID。Remote 决定能否打开或撤销插件流。普通网络邀请与同账号配对均不创建成员。
2. **签发**。Agent Share 通过本机回环控制令牌调用 `POST /api/admin/external-grants`，传入 `source`、`expiresAt`（毫秒）、`allowedAgents` 和 `allowedModels`。网关返回成员 ID、SSH 指纹、截止时间和一次性随机凭证。有效期取网络邀请剩余时间与 15 分钟中的较短者。数据库只保存绑定指纹的 SHA-256 摘要。待领取用户无登录名和密码。IP 成员仍使用原用户接口，新版支持 `generateSecret: true` 创建或轮换密码，DSH 托管明文。
3. **交付**。仅 Agent Share 组合两者。`agent-share:v1:` 后是 base64url 编码的 JSON，含网络码、主机 ID、SSH 指纹、截止时间和 256 位成员凭证，不含权限。编码不提供保密性。通过可信私聊交付完整分享码，不粘贴到聊天、工具或工单。两个凭证独立，不能证明指定账号，也不能证明持有者用的是哪一次网络邀请。已获通道访问权的人拿到成员凭证也能抢先领取。
4. **接入**。号主的适配器从 `registerPluginStream` 获得可信的 `peerDeviceId`，将其 SHA-256 作为 32 字节主体。私有回环监听器用 32 字节临时密钥匹配已配置的来源，同一主体在不同来源下独立授权。TCP 和 WebSocket 的普通 SSH 入口无法设置外部身份。借用端核对 Remote 返回的主机 ID，通过临时桥把凭证经 stdin 交给本机二进制，校验 SSH 主机指纹后仅尝试 password 认证。Remote API 只接收自己的网络码。常规设备连接只用已绑定身份，用户名不参与授权。
5. **授权**。网关通过 SQLite 即时事务检查来源、时限、摘要、禁用状态与现有绑定，原子写入唯一的来源和主体组合并清空摘要。新邀请使用明确的 Agent 允许列表，未选及未来新增的 Agent 默认关闭。旧成员和 IP 成员保留禁用列表。两种表示互斥，经同一成员规则计算，叠加全局禁用和成员模型限制。目录、执行准入和打开会话后的新提示均重读规则。管理员沿用用户编辑、禁用和删除接口。已绑定设备不能用第二张邀请覆盖原权限，停用时仍占用绑定。删除后旧凭证失效，重新加入需另有有效授权。

### 兼容与失败恢复

- 迁移 0007 在原用户行上补齐旧设备来源和主体，保留用户 ID、会话、禁用与模型限制。升级前未建成员的设备一律未授权。旧版借用端可用已有绑定重连新网关，无法领取新码。普通 SSH、CLI 和 IP 连接串不需要成员领取。旧版网关存在自动建员行为，应先升级共享端。新插件只向支持外部成员协议的本机网关转发流，新版借用端使用独立的 SSH 用户名，旧网关会拒绝。版本号相同的旧构建也需要更新。不要将升级后的库交回旧网关运行。
- 领取失败不返回成功。Remote 已兑换但流中断时，原插件进程可凭完整分享码重试，仅在内存按分享码摘要记住已确认的配对。若网关已提交但响应丢失，可直接选择原设备连接。进程重启后若仍未绑定、网络码已用或 Remote 不允许重复邀请，请号主删除待领取成员，在 Remote 解除配对后重新邀请，或改用 IP 直连。
- 生成中断时未交付的网络邀请可能保留至 Remote 过期，插件没有撤回接口。过期待领取用户在下次列出或签发时清理。只撤销网络访问不会删除成员。只删除成员也不会撤销网络配对。已提交的模型调用不会被追溯取消。
