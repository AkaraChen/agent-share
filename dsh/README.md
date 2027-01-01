# DSH Agent Share

共享本机的 Codex、Claude Code 等 Agent，或在自己的项目里使用远程 Agent。文件读写和命令执行都在当前 DSH 工作区完成。

[Agent Share 技术白皮书](https://github.com/AkaraChen/agent-share/blob/main/docs/whitepaper/README.md)

支持 Linux（x64、ARM64）、Windows（x64）和 macOS（Apple 芯片，需使用 ARM64 版 DSH）。

在 DSH **插件管理** 中安装 `dsh-agent-share`，重载后打开 **设置 → 插件 → Agent Share**。

在页面顶部可选择默认的 **平铺**（在当前页编辑），或 **组合**（按本地共享、远程接入、本机设置分页）。两种布局共用同一套配置，布局偏好保存在当前客户端。

## 本地共享

- **IP 直连**：打开开关，选择对方能访问的网卡。服务启动后，展开 **共享成员 → 添加成员**，选择允许使用的 Agent 并保存。点击 **复制连接串**，私下发给对方。
- **DS Harness Remote**：两端安装 `ds-harness-remote`，分别登录同一 Server。开启共享后，点击该行的 **插件设置**，在 **第三方插件授权** 中允许 `dsh-agent-share` 的 `sshDevice` 流。进入 **共享成员 → 添加成员**。若同时开启了 IP 直连，选择 **DS Harness Remote**。选好 Agent 和模型，点击 **生成邀请码**，私发完整分享码。分享码有效期最多 15 分钟。最先持码领取的设备获得权限，不能据此确认指定账号。

若提示 Remote 网关未就绪，请升级本机 `agent-remote` 并重启共享。若网关正常但无法邀请，请检查 Remote 登录状态和版本，已获授权的设备仍可连接。

在 **共享成员** 中添加或编辑成员时，点击 Agent 行展开模型列表，勾选这个成员可以使用的模型。全选后保存会恢复为 **全部模型**，以后新增的模型也会自动开放。未限制模型时，未提供模型列表的 Agent 使用默认模型。外部成员受限时，网关无法核实模型会拒绝调用。

删除待领取成员可取消分享码。编辑、停用或删除已绑定的成员可变更或收回 Agent 权限。取消网络配对请另到 Remote Server 的 **账号安全** 页面操作。

## 远程接入

点击 **添加连接**，选择连接方式。

- **IP 直连**：粘贴 `agent-remote://` 连接串，或填写地址、用户名和密码。
- **DS Harness Remote**：直接在新增连接的地址栏粘贴完整分享码，或选择 **DS Harness Remote → 使用邀请码**。看到遮蔽的分享码后，点击 **接受邀请** 才会兑换。确认界面提示已领取权限，核对设备和指纹后保存。若已配对但领取中断，请在原插件进程中用同一分享码重试。已领取的设备可直接选择连接。

已有成员升级后保留权限及停用状态。普通 Remote 邀请、同账号配对均不自动授予成员权限。两端都需支持新版分享码。若同账号无法互邀，可用 IP 直连。

保存并启用连接，核对主机指纹。要在主会话中使用远程 Agent，请先在 **组件管理** 中复制 ACP 适配器的包名并安装，再到项目会话的模型选择器中选择 Agent。

## 本机功能

安装 **`@zaimokuza/dsh-acp-adapter`** 后，点击 **扫描本机 Agent**，逐个开启需要在 DSH 中使用的 Agent。

启用后，新建的本机 ACP 会话会把消息历史和原生会话 ID 保存在 `<DSH_HOME>/agent-remote/data/local-acp/local.db`。重启后可继续对话。请按聊天记录保护这个目录。旧版进程退出时丢失的内存记录无法补回。

插件托管的本机和远端 Agent 都通过固定的 `current` 路径启动。首次升级到这个入口时，适配器仍可能要求重连。之后仅更换运行时版本会沿用同一条启动命令。自定义路径不受影响。

> **升级提示**　Agent Share 已移除 DSH 内置模型的会话沙盒。继续旧会话时，文件和命令工具遵循 DSH 当前的权限设置。旧开关和绑定不再生效，升级不会删除会话历史或工作区文件。
>
> 本机和共享 Agent 的执行隔离由 `agent-remote` 决定。若旧网关无法启动隔离会话，请升级共享端。插件不会自动改用宿主机重试。

## 为 ACP 会话选择工作区工具

调用方在启动前已确认会话提供同类工具时，可以从借用方的 `workspace` MCP 中移除指定工具。先用 `agent-remote local --help` 或 `connect --help` 确认使用端支持 `--disable-tools`，旧版可能忽略未知参数。

```sh
agent-remote local --agent claude --tools borrower --disable-tools Read,Write
agent-remote connect --host dev.example:2222 --user alice --agent codex --tools borrower --disable-tools Read,Write,Edit,Glob,Grep,Bash
```

- 不传时保留六项。用英文逗号分隔，区分大小写，忽略每项两端空白和重复名称。空值、空项、未知名称均报错。请将名称放在一个参数中，重复传参时仅最后一个值生效。
- 适用于默认的 `--tools client` 和 `--tools borrower`，与 `--tools sandbox` 同用会报错。全部移除后，`workspace` 返回空列表，DSH 的 MCP 路由和 Skill 仍可用，具体工具以会话实际提供的列表为准。
- 选择只影响本次启动的内置工具，其他工具仍可执行同类操作。远程网关在转发前审批，直接请求已移除的 `Write`、`Edit` 或 `Bash` 仍可能触发审批，批准后使用端也会返回 `unknown tool`。

Agent Share 同步的是静态启动命令。主会话在 ACP 初始化后才注入 MCP 服务，`dshteam_*` 的名称无法说明有哪些工具。工具偏好与系统提示由客户端决定，运行时不会额外拼接提示词。当前子 Agent 发送 `mcpServers: []`。两者默认都保留内置工具。要按会话自动裁剪，宿主需在启动前确认可用工具并传参。

## 组件管理

查看 ACP 适配器（`@zaimokuza/dsh-acp-adapter`）和 Agent 运行时（`agent-remote`）的状态。点击复制图标可复制适配器的完整包名，如有推荐版本会一并复制。安装后重载 DSH。

从 v0.2.4 升级前，请先停机备份网关数据和插件配置，优先升级共享端。旧网关不支持模型白名单和新版 Remote 设备登录，仅配对的设备需要重新授权。不要将升级后的数据库交回旧网关。

插件 0.3.0 要求本机 `agent-remote` 至少为 0.3.0。托管的旧版本和 `0.3.0-dev.0` 随配置加载升级。设置了 `binaryPath` 或 `AGENT_REMOTE_BIN` 时，版本过旧或无法识别会暂停注册本机与远端 Agent，保留原配置。替换指定的运行时后，点击 **重试**。

正式 npm 包内置四平台裸包的 SHA-256，优先从 CDN 下载压缩包。传输失败时依次尝试同版 GitHub 压缩包和裸包。摘要或版本不符时停止安装，保留原入口。

> 共享 Agent 的操作遵循当前会话权限。代码片段和命令输出可能传给共享端及模型服务。
