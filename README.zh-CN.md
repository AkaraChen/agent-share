<p align="center"><img src="assets/hero-zh.png" alt="Agent Share — 一次开启，把闲置的 Agent 借给朋友" width="100%"></p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-agent-share"><img src="https://img.shields.io/npm/v/dsh-agent-share?color=CB3837&amp;logo=npm" alt="npm"></a>
  <a href="https://github.com/AkaraChen/agent-share/releases/latest"><img src="https://img.shields.io/github/v/release/AkaraChen/agent-share?logo=github" alt="Release"></a>
  <a href="https://github.com/AkaraChen/agent-share/blob/main/package.json"><img src="https://img.shields.io/badge/License-MIT-blue" alt="License: MIT"></a>
</p>

<p align="center"><a href="README.md">English</a> · <b>简体中文</b> · <a href="docs/whitepaper/README.md">技术白皮书</a></p>

**Agent Share** 是一个 DeepSeek Harness（DSH）插件，让你把自己的 Claude Code、Codex 等 Agent 安全地借给朋友用：不交出账号，也不用折腾网络。

- **不用交出账号**：Agent 一直在你的电脑上运行，朋友拿不到你的 Token、Cookie 或 API Key，也不会触发异地登录风控。
- **朋友的代码留在朋友那里**：Agent 读写的是朋友自己项目里的文件，执行的是朋友电脑上的命令，并且遵循朋友当前会话的权限设置。
- **不需要公网 IP**：同一局域网或 Tailscale 下可以直连；跨网络可以配合 DS Harness Remote，不用开放任何端口。

支持 Claude Code、Codex、Antigravity、Grok Build、Kimi Code、Qwen Code、Pi、OpenCode 等。

> **阅读[《Agent Share 技术白皮书》](docs/whitepaper/README.md)** — **模型在哪里推理、Agent 在哪里运行、任务在哪里执行，可以是三个不同的地方。** 了解三层解耦如何让 Linux 服务器上的 Codex 直接调用你 Mac 上的 `xcodebuild`，以及完整的数据与权限边界。

## 安装

在 DSH 的 **插件管理** 中搜索并安装 `dsh-agent-share`，或者用命令行：

```sh
dsh plugin --profile desktop add dsh-agent-share   # 桌面端
dsh plugin --profile web add dsh-agent-share       # Web 端
```

安装后重载 DSH，打开 **设置 → 插件 → Agent Share**。

<p><img src="assets/guide/zh-01-install.png" alt="打开插件，添加 dsh-agent-share，然后打开 Agent Share 设置" width="100%"></p>

> 需要 DSH ≥ 0.3.0-rc.1。支持 Linux（x64、ARM64）、Windows（x64）和 macOS（Apple 芯片，需使用 ARM64 版 DSH）。
>
> 不想自己处理版本和依赖的话，可以把这句话发给你的 DSH：
>
> `帮我安装并配置 dsh-agent-share 插件，说明见 https://github.com/AkaraChen/agent-share/tree/main/dsh`

## 从 v0.2.4 升级到 v0.3.0

建议先升级共享端。停机后备份网关数据目录和插件配置，回退时使用备份。请勿让旧网关打开迁移后的数据库。

- **运行时**　使用 Node `^24.22.3 || >=26.13.1` 和匹配 DSH 版本的 ACP 适配器。托管的 v0.2.4 和 `0.3.0-dev.0` 会升级到 0.3.0。指定了 `binaryPath` 或 `AGENT_REMOTE_BIN` 时，请自行替换为 0.3.0 或更高版本再重试。正式 npm 包内置四平台裸包 SHA-256。CDN 传输失败会尝试同版本 GitHub，摘要或版本不符则停止安装。
- **会话**　首次切换到固定的 `current` 入口时，ACP 启动指纹可能变化，需要重连。SSH 主机指纹仍需单独核对。新建的本机会话会把历史和原生会话 ID 写入 `<DSH_HOME>/agent-remote/data/local-acp/`，请妥善保护。v0.2.4 退出时已丢失的内存映射无法补回。远端历史仍由网关保存。
- **授权**　插件加载时迁移配置。网关通过 0006 和 0007 迁移增加按 Agent 限制模型和设备授权，保留原成员 ID 和禁用项。旧网关无法执行新模型限制，也不接受新版 Remote 设备登录。新分享码需要两端升级。仅配对、尚无成员权限的设备需重新授权。SSH 直连仍取决于网关声明的能力。
- **工作区**　DSH 内置模型的工具使用当前会话权限，旧会话也适用，旧沙盒开关不再生效。共享 Agent 隔离启动失败会停止，不会自动改用宿主机重试。

维护者核对账户、权限和最终清单后，可在对应正式 tag 选择 `sync_r2_only` [手动补传 R2](docs/runtime-release.md)。分支演练只用本地存储。

## 我想把 Agent 借给朋友

先和朋友商量好连接方式：

| 你们的情况 | 选择 |
| --- | --- |
| 同一局域网，或都在同一个 Tailscale 网络里 | **IP 直连** |
| 不在同一网络，且都装了 [`ds-harness-remote`](https://github.com/liguobao/ds-harness-remote) | **DS Harness Remote** |

**IP 直连**

1. 在 **本地共享** 中打开 **IP 直连**，选择朋友能访问到的网卡（有 Tailscale 时优先选它）。

   <p><img src="assets/guide/zh-02-direct-enable.png" alt="打开 IP 直连，选择可达网卡（优先 Tailscale），点击开启" width="500"></p>

2. 展开 **共享成员 → 添加成员**，勾选允许朋友使用的 Agent。要限制某个 Agent 的模型，点击该 Agent 行展开模型列表，勾选后保存。

   <p><img src="assets/guide/zh-03-direct-member.png" alt="点击添加成员，勾选允许朋友使用的 Agent 并保存" width="600"></p>

3. 点击 **复制连接串**，私下发给朋友。连接串里可能带有密码，不要公开发布。

   <p><img src="assets/guide/zh-04-direct-copy.png" alt="在共享成员行点击复制连接串" width="500"></p>

**DS Harness Remote**

1. 双方都登录同一台 Remote Server。
2. 在 **本地共享** 中打开 **DS Harness Remote**，点击该行的 **插件设置**，在 **第三方插件授权** 里允许 `dsh-agent-share` 的 `sshDevice` 流。

   <p><img src="assets/guide/zh-05-remote-enable.png" alt="打开 DS Harness Remote，点击插件设置并授权 sshDevice 流" width="500"></p>

3. 进入 **共享成员 → 添加成员**。若同时开启了 IP 直连，选择 **DS Harness Remote**。选择可用的 Agent，展开各行限定模型，再点击 **生成邀请码**。私发完整分享码。最先持码领取的已配对设备获得权限，分享码无法证明持有者是指定账号。

   <p><img src="assets/guide/zh-06-remote-invite.png" alt="选择 DS Harness Remote 并生成一次性邀请码" width="680"></p>

停用或删除成员即可收回 Agent 权限。删除待领取成员可取消分享码。网络配对单独在 Remote Server 的 **账号安全** 页面撤销。

## 我想用朋友借给我的 Agent

1. 在 **远程接入** 中点击 **添加连接**。
2. 按朋友给你的东西填写：
   - 收到的是 `agent-remote://` 连接串：选择 **IP 直连**，粘贴进去。

      <p><img src="assets/guide/zh-07-borrow-direct.png" alt="点击添加连接，选择 IP 直连并粘贴 agent-remote:// 连接串后保存" width="500"></p>

   - 收到分享码时，可直接粘贴到新增连接的地址栏，或选择 **DS Harness Remote → 使用邀请码**。看到遮蔽的分享码后，点击 **接受邀请** 才会兑换。等界面确认已领取成员权限，核对所选设备后保存。

      <p><img src="assets/guide/zh-08-borrow-remote.png" alt="粘贴并接受一次性邀请码，再在共享给我的设备中选中朋友设备并保存" width="570"></p>

3. 保存并启用，核对一下主机指纹是否和朋友那边一致。

   <p><img src="assets/guide/zh-09-connected-acp.png" alt="启用连接并可在编辑中核对主机指纹，并在组件管理复制 ACP 适配器包名" width="570"></p>

连上之后，就能在会话里使用朋友的 Agent 了。如果想在**主会话**的模型选择器里直接切换到它（包括选模型、调思考强度），需要再装一个 ACP 适配器：在 **组件管理** 中复制适配器的包名，安装后重载 DSH。

<p><img src="assets/guide/zh-10-main-session.png" alt="在 DSH 主会话模型选择器切换共享 Agent，并选择模型、思考强度与本机工作目录" width="720"></p>

> 重连时直接选择已授权设备。旧成员保留原有权限和停用状态。新设备即使同账号，也需要成员授权。普通 Remote 邀请和账号配对只开通网络。新分享码需要两端更新 Agent Share 和 agent-remote。若 Remote 不支持同账号互邀，可使用 IP 直连。

## 常见问题

<details>
<summary><b>1. 朋友能看到我的账号或电脑上的文件吗？</b></summary>

看不到。账号凭据始终留在你的电脑上，朋友只能通过你允许的 Agent 对话。

</details>

<details>
<summary><b>2. 朋友的代码会传到我电脑上吗？</b></summary>

文件不会传过来，Agent 在朋友自己的项目里读写和执行命令。但为了完成任务，对话里涉及的代码片段和命令输出会经过你的电脑，并发送给对应的模型服务。请只和信任的人互相共享。

</details>

<details>
<summary><b>3. 需要公网 IP 或路由器端口转发吗？</b></summary>

不需要。同一局域网或 Tailscale 下用 IP 直连；跨网络用 DS Harness Remote。

</details>

<details>
<summary><b>4. 朋友需要自己安装或登录 Agent 吗？</b></summary>

不需要。朋友只要装好 DSH 和 Agent Share 插件。Agent 用的是你电脑上已经安装、登录好的那份。

</details>

<details>
<summary><b>5. 朋友用的额度算谁的？</b></summary>

算你的。朋友的每次对话都会消耗你账号的订阅额度或 API 用量，借出前请心里有数。

</details>

<details>
<summary><b>6. 我的电脑需要一直开着吗？</b></summary>

需要。朋友使用期间，你的电脑要保持开机联网，DSH 要开着，本地共享也要保持开启。电脑一睡眠，朋友那边就会断开。

</details>

<details>
<summary><b>7. 能只借出部分 Agent 吗？可以同时借给几个人吗？</b></summary>

都可以。为每个人添加一个共享成员，分别选择可用的 Agent 和模型。全选后保存会恢复为 **全部模型**，以后新增的模型也会自动开放。未提供模型列表的 Agent 使用默认模型。

</details>

<details>
<summary><b>8. 怎么收回朋友的使用权？</b></summary>

在 **共享成员** 中删除对应的成员；想立刻停止所有共享，直接关闭本地共享的开关。如需同时取消网络配对，请到 Remote Server 的 **账号安全** 页面撤销。

</details>

<details>
<summary><b>9. 朋友连不上怎么办？</b></summary>

- **IP 直连**：确认你选的网卡地址朋友能访问到（比如双方都在同一个 Tailscale 网络里），并检查系统防火墙有没有拦截对应端口。
- **DS Harness Remote**：确认双方登录的是同一台 Server，并且你已经在 **第三方插件授权** 中允许了 `dsh-agent-share` 的 `sshDevice` 流。

</details>

<details>
<summary><b>10. 提示主机指纹不一致，怎么办？</b></summary>

先停下来，私下和朋友核对他设置页里显示的指纹。如果对不上，说明你连到的可能不是朋友的电脑，不要继续连接。如果朋友清空过插件数据或换了电脑，指纹本来就会变，确认后再接受。

</details>

<details>
<summary><b>11. 模型选择器里找不到朋友的 Agent？</b></summary>

在主会话里使用远程 Agent，需要先安装 ACP 适配器：在 **组件管理** 中复制包名并安装，然后重载 DSH。

</details>

## 相关项目

- [`ds-harness-remote`](https://github.com/liguobao/ds-harness-remote)：跨设备远程访问 DSH，Agent Share 借助它实现免公网共享。
- [`@zaimokuza/dsh-acp-adapter`](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter)：让共享的 Agent 出现在 DSH 主会话的模型选择器里。

想了解实现原理或参与开发，请看[技术白皮书](docs/whitepaper/README.md)和[架构说明](docs/architecture.md)。

## Star History

<a href="https://www.star-history.com/?repos=AkaraChen%2Fagent-share&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=AkaraChen/agent-share&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=AkaraChen/agent-share&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=AkaraChen/agent-share&type=date&legend=top-left" />
 </picture>
</a>

## License

MIT
