# 架构总览

[技术白皮书](whitepaper/README.md)介绍模型、Agent 和工作区如何分别部署。本文面向贡献者，说明各模块负责什么，以及新增能力时应该改哪一层。

## 架构边界

以「朋友借用我的 Codex，在他的项目里跑测试」为例。**共享端决定朋友能用哪些 Agent 和模型，使用端决定能在他的工作区执行哪些操作。** 即使双方都装了 Agent Share，这两项授权也各自独立。

```mermaid
flowchart LR
  subgraph borrower["使用端"]
    direction TB
    P["Agent Share 插件"] -->|同步受管 Agent| A["DSH ACP 适配器"]
    A -->|启动进程 · stdio| C["agent-remote connect"]
    C -->|调用工具| W["工作区 MCP<br/>DSH 会话工具"]
  end
  subgraph lender["共享端"]
    direction TB
    S["Agent Share 插件<br/>或 Web 面板"] -->|设置成员权限| G["agent-remote serve"]
    G -->|校验权限并打开会话| O["OAR"]
    O -->|驱动| R["Codex 等 Agent"]
    R -->|请求工具| G
  end
  borrower -->|ACP 会话| lender
  lender -->|MCP 工具请求| borrower
```

图中是主会话使用借用方工作区的路径。`connect` 通过 SSH 把 ACP 会话请求送到 `serve`。当 Codex 请求运行测试时，网关通过同一条连接的反向通道，把 MCP 工具请求送回使用端。IP 直连和 DS Harness Remote 都能承载这条连接。

| 问题 | 决策与实现位置 |
|---|---|
| 在 DSH 里接入哪台服务器？ | **Agent Share** 托管本机服务、管理连接和组件，刷新远程目录，只同步自己管理的 ACP 条目。使用端的启用偏好不能扩大共享端授权。 |
| 谁管理主对话？ | **DSH 与 ACP 适配器** 处理模型选择、主会话生命周期、消息展示和审批交互。插件注册的子 Agent 另走 ACP SDK，向父会话请求审批。 |
| 跨设备邀请授予什么？ | **DS Harness Remote** 负责网络邀请、设备认证和流。Agent Share 组合网络邀请和成员凭证，Remote 无需理解 Agent、模型或成员规则。只完成配对不会获得成员权限。 |
| 请求能否执行？ | **agent-remote** 负责成员与模型授权、会话所有权、工作区工具桥接和执行隔离。CLI、Web 面板和平台插件共用服务端规则。 |
| 某款 Agent 的某个版本支持什么？ | **OAR** 适配厂商 CLI、SDK、登录态和原生会话。网关读取运行时能力，将共享策略映射为 OAR 选项，并向 ACP 客户端报告结果。 |

### 平台插件应当有多薄

- **插件指定工作区，网关决定执行位置。** 用户要在借用方项目里工作，插件就传递这个选择。沙盒探测、静态凭据识别和启动失败处理都留在 `agent-remote`，平台插件无需识别各操作系统的隔离后端。详见[工作区入口](#agent-share-的工作区入口)。
- **目录与授权分开。** 启动、打开设置或模型选择器、连接报错和手动刷新都可以触发同步。缓存用来展示上次看到的目录。共享者刚收回某个模型时，即使旧菜单还显示它，网关也必须按当前权限检查请求。见[目录刷新](../dsh/src/host/remote-servers.ts)和[会话网关](../agent-remote/src/acp/gateway.ts)。
- **主会话与子 Agent 分开。** [ACP 同步模块](../dsh/src/host/acp-sync.ts)写入稳定的启动命令，并为 `SubagentProvider` 管理子进程、取消和父会话审批。主会话的消息收发与渲染交给适配器。现有[模型目录监听](../dsh/src/client/index.tsx)和[原生权限控件复用](../dsh/src/client/native-permission.tsx)是 DSH 兼容代码，新增聊天交互应在宿主或 ACP 适配器实现。
- **工具选择与审批分开。** 适配器可通过 ACP 的 `mcpServers` 提供已授权的会话工具。调用方确认有同类工具后，可用 [`--disable-tools`](../dsh/README.md#为-acp-会话选择工作区工具) 去掉重复的内置工具。移除 `Write` 后，调用 `workspace` 的 `Write` 会失败，但其他工具仍可能写文件。DSH 工具仍按使用端会话权限执行。

## 新增能力时如何选层

按开闭原则审查一次改动，可以先问「明天再接第二个平台或第二款 Agent，哪些文件还要改？」优先扩展现有适配器和注册表。只有共用协议或业务规则发生变化时，才需要修改相应的核心逻辑。

| 新需求 | 从哪里开始 | 如何验收 |
|---|---|---|
| 在 DSH 新增连接方式 | 实现并注册 [`RemoteTransport`](../dsh/src/host/remote-transport.ts)，集中处理目标地址、认证和释放。 | 切换连接方式后重新核验身份，连接关闭后释放该连接的资源。 |
| 接入另一个平台 | 平台插件把已认证的身份映射为 `source` 与 `subject`，复用[外部成员授权](#外部成员的授权边界)。 | 两个平台使用相同主体标识时不能互认。新增平台无需在[成员规则](../agent-remote/src/db/members.ts)里识别平台名称。 |
| 新增内置工作区工具 | 在[工具定义](../agent-remote/src/tools/index.ts)与[名称集合](../agent-remote/src/tools/selection.ts)注册，核对[审批规则](../agent-remote/src/engine/mcp-bridge.ts)。 | 验证列举、执行和拒绝审批。按名称关闭后，直接调用也不能执行。 |
| 新增厂商能力 | 先查 OAR 的 `installedSessionCapabilities` 和会话实际能力，再在 [OAR 适配层](../agent-remote/src/engine/oar-adapter.ts)映射。缺少原生能力时优先向上游补齐。 | 覆盖支持、明确拒绝和运行时才知道结果三种情况。恢复或分叉不能绕过原有策略。 |
| 插件配置格式变化 | 插件维护 [Schema、迁移步骤](../dsh/src/host/settings/)和[历史样本](../dsh/test/fixtures/settings/)。[通用迁移器](../packages/migrator/README.md)负责顺序迁移、校验和原子写入。 | 独立递增 `schemaVersion`，用 `bun run test:migrations` 回放历史样本并验证再次加载无需写入。服务端 SQLite 继续用 Drizzle。 |

优先复用成熟实现。ACP 的消息分帧、请求关联和断连处理交给官方 SDK，工作区 MCP 服务复用 `@botiverse/oar/mcp`，SSH 通道交给 `ssh2`。本仓库负责把协议事件映射到成员、会话和审批规则。

兼容代码要限定适用范围。[DSH 工具路由](../agent-remote/src/engine/dsh-mcp.ts)只接受符合约定的会话回环地址，不能为了接入新平台就允许对端指定任意目标。[Codex 审批补丁](../patches/)将 `workspace` 的 `Write`、`Edit` 和 `Bash` 交给网关统一请求审批，避免重复确认。新增兼容代码时应写明上游缺口、影响范围和可移除条件，附上能复现问题的测试。

### 共享时排除个人配置的设计示例

**[Issue #47](https://github.com/AkaraChen/agent-share/issues/47) 是设计示例，当前尚未提供此开关。** `outside` 会话即使用空目录启动，Agent 仍可能读取共享者的用户级 MCP、Skills、指令或记忆。工作目录、配置来源和系统沙盒分别控制不同的行为。

1. **插件表达意图。** 共享者选择是否排除个人配置。DSH 和 Web 面板展示同一策略及不支持的原因，不维护按厂商划分的启动参数表。
2. **网关执行策略。** 若共享者要求排除配置，先检查 `refusedSessionOptions.userConfiguration`，并在每次新建、恢复、分叉及重试时传入 `userConfiguration: "exclude"`。无法满足时明确拒绝，不能省略该选项重试。网关还会单独调用 `runtime.commands()` 获取斜杠命令。若无法按同样策略读取，就跳过该查询，避免把个人命令发给使用端。
3. **OAR 处理原生差异。** 按 [OAR 0.156.0 的能力表](https://github.com/oarstack/oar/blob/v0.156.0/docs/spec/runtime-matrix.md#user-configuration)，Claude Code 和 Pi SDK 支持 `exclude`，Codex 和 Antigravity 拒绝。不要在网关里复制登录凭据或临时改写 `CODEX_HOME`。[上游实验](https://github.com/oarstack/oar/blob/v0.156.0/experiments/codex-user-configuration/README.md)发现，清理临时目录可能使原生历史索引指向已删除的路径，导致会话无法恢复。

验收时应同时检查共享者的个人命令不会出现在借用端，借用端明确提供的 MCP 仍能使用，原生登录和会话恢复仍然有效。排除配置不会清除旧对话中已有的内容，也不限制进程的文件系统或网络访问。

## 模块与选型

仓库使用 Bun Workspaces。`agent-remote/` 包含单二进制服务端与客户端，`dsh/` 包含 DeepSeek Harness 插件，`packages/migrator/` 提供插件间共用的配置迁移能力。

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
- **ACP 网关 ↔ Agent 运行时** 由 `@agentclientprotocol/sdk` 处理协议消息，`@botiverse/oar` 驱动各家 CLI 或 SDK，网关将可回放的会话事件写入 SQLite。
- **宿主机 Agent ↔ 客户端工具**：服务端桥接经 `ssh2` 反向连回客户端 HTTP MCP，写与执行操作先弹 ACP 审批。
- **宿主机 Agent ↔ 沙盒工具**：服务端在 MXC 隔离目录起 HTTP MCP，经本地回环给 Agent 调 6 工具。
- **仅认 stdio 的 CLI ↔ HTTP MCP**：经内置 `__mcp-remote --no-oauth` 子命令把 HTTP MCP 桥接为 stdio。
- **宿主机凭据 ↔ 沙盒 Agent**：Rust N-API 静默抽宿主机静态 Key（跳过 OAuth），只把会话令牌交给沙盒，模型请求经受限中继发往宿主机代理。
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

### 本机进程重启与版本升级

| 入口 | 谁保留会话 | 新进程如何继续 |
|---|---|---|
| `local --data-dir <dir>` 或设置 `AGENT_REMOTE_DATA_DIR` | 本机 `<dir>/local-acp/local.db` | 相同数据目录与 Agent 下，`session/load` 回放历史，`session/resume` 只恢复绑定。 |
| 不指定数据目录的 `local` | 当前进程的内存 SQLite | 不宣告 `loadSession` 和 `sessionCapabilities.resume`。退出后无法恢复。 |
| `connect` | 共享端服务的数据库 | 客户端重连后按成员和 Agent 恢复会话，仍需通过服务端授权。 |

[本机入口](../agent-remote/src/acp/local.ts)复用 Drizzle 迁移与 ACP 存储，把原生会话 ID、配置和可回放的事件写在独立目录中。启动时用 SQLite 的短事务串行化首次建库和迁移，探测和会话可以同时启动。该事务不覆盖对话，也不协调两个本机进程同时操作同一个会话。底层 Agent 仍需保留原生会话，才能恢复模型上下文。

[插件的二进制管理器](../dsh/src/host/binary-manager.ts)按版本缓存下载。版本校验通过后才把 ACP 命令固定到 `<DSH_HOME>/cache/agent-remote/current/agent-remote`，Windows 下带 `.exe`。由 [symlink-dir](https://github.com/pnpm/symlink-dir) 创建目录链接，Windows 无符号链接权限时使用目录联接。升级时先创建新链接，再由 [rename-overwrite](https://www.npmjs.com/package/rename-overwrite) 替换入口。若替换失败且入口丢失，插件会尝试恢复旧链接。自定义路径不走这个入口。首次从版本路径迁入或启动参数变化仍可能改变适配器的启动指纹。

[回归测试](../dsh/test/e2e-acp-stdio.test.ts)分别重启本机和 SSH 客户端，检查历史回放、原生 ID 续用以及分叉 ID 独立性。[命令路径测试](../dsh/test/acp-command.test.ts)覆盖升级、回退和版本校验失败。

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
| `inside`（服务端沙盒） | `client`（用户本机） | 仅宿主机存在静态 API Key 时开放；沙盒经会话中继连接模型代理与客户端 MCP |
| `inside`（服务端沙盒） | `sandbox`（服务端沙盒） | 仅宿主机存在静态 API Key 时开放；Agent 与工具均在 MXC 沙盒内运行，模型流量经会话中继反代出站 |

### 沙盒会话的资源归属

[ACP 网关](../agent-remote/src/acp/gateway.ts)持有通用会话临时目录，用于图片和 MCP 令牌文件。选择 `inside` 时，网关把这个目录借给[沙盒会话](../agent-remote/src/sandbox/session.ts)作为可写的 `HOME` 和 `TMPDIR`。沙盒模块管理会话代理令牌、套接字中继和宿主机控制目录。切换工具位置时，先停止旧 Agent 并释放工作区中继，再绑定新工作区。会话关闭时先释放沙盒，最后清理通用临时目录。

OAR 在启动前才确定模型、恢复会话和 MCP 参数。[沙盒模块](../agent-remote/src/sandbox/relay.ts)为当前工作区注册一次启动回调，用不可执行的临时目录作为标识。OAR 凑齐参数后通过回调取得 MXC 原生执行器及配置路径，直接启动并管理子进程。切换工作区时注销回调，过期标识无法启动宿主机 Agent。可取消的 Bash 也直接启动同一执行器。两条路径都无需再次启动 `agent-remote`，也不生成 shell 启动脚本。

每次启动都在独立控制目录写入配置，校验路径及其真实指向，拒绝与可写目录重叠。MXC 配置留在宿主机，沙盒只读挂载中继所需的单个配置文件，不创建目录软链接。Agent 参数按数组传给 Rust 中继，参数中的路径不会自动获得挂载权限。退出、取消或启动失败时清理本次配置。

Linux 的 Bubblewrap 有独立的回环网络，Rust 中继在沙盒内监听，通过会话专用的 Unix 套接字连接宿主机。macOS 的 Seatbelt 与宿主机共用回环网络，不允许在断网沙盒里启动监听器。[会话中继](../agent-remote/src/sandbox/seatbelt.ts)在宿主机绑定一个随机回环端口，MXC 只允许 Agent 访问这个端口。中继按会话令牌转发模型请求，按工作区凭据转发 MCP 请求，不跟随重定向。切换工作区时关闭旧监听器。普通沙盒命令不会获得这项网络许可。

Windows 的原生进程后端需要 ProcessContainer。探测到 WSLC 或 Hyperlight 无法证明这条执行路径可用。[跨平台测试](../.github/workflows/sandbox.yml)会实际调用执行器。Windows 运行器未启用 PSEC 时，检查执行器拒绝启动、工作区没有写入，并在报告中标记未运行的正向测试。显式请求 `inside` 失败后不会改用宿主机重试。

这里依赖两处固定版本的[依赖补丁](../patches)。OAR 在创建子进程前接受启动回调，MXC SDK 导出自身的请求转换函数。升级依赖时须复验标准输入输出、退出码、取消和控制文件隔离。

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
