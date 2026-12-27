<p align="center"><img src="assets/hero-zh.png" alt="Agent Share — 一次开启，把闲置的 Agent 借给朋友" width="100%"></p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-agent-share"><img src="https://img.shields.io/npm/v/dsh-agent-share?color=CB3837&amp;logo=npm" alt="npm"></a>
  <a href="https://github.com/AkaraChen/agent-share/releases/latest"><img src="https://img.shields.io/github/v/release/AkaraChen/agent-share?logo=github" alt="Release"></a>
  <a href="https://github.com/AkaraChen/agent-share/blob/main/package.json"><img src="https://img.shields.io/badge/License-MIT-blue" alt="License: MIT"></a>
</p>

你订了 Claude Code、Codex 之类的 Agent，但额度经常用不完？朋友想用又不想自己订？

**Agent Share** 是一个 DeepSeek Harness（DSH）插件，让你把电脑上已经登录好的 Agent 借给朋友，或者在自己的另一台设备上继续用。

- **不用交出账号**：Agent 一直在你的电脑上运行，朋友拿不到你的 Token、Cookie 或 API Key，也不会触发异地登录风控。
- **朋友的代码留在朋友那里**：Agent 读写的是朋友自己项目里的文件，执行的是朋友电脑上的命令，并且遵循朋友当前会话的权限设置。
- **不需要公网 IP**：同一局域网或 Tailscale 下可以直连；跨网络可以配合 DS Harness Remote，不用开放任何端口。

支持 Claude Code、Codex、Antigravity、Grok Build、Kimi Code、Qwen Code、Pi、OpenCode 等。

## 安装

在 DSH 的 **插件管理** 中搜索并安装 `dsh-agent-share`，或者用命令行：

```sh
dsh plugin --profile desktop add dsh-agent-share   # 桌面端
dsh plugin --profile web add dsh-agent-share       # Web 端
```

安装后重载 DSH，打开 **设置 → 插件 → Agent Share**。

> 需要 DSH ≥ 0.3.0-rc.1。不想自己处理版本和依赖的话，可以把这句话发给你的 DSH：
>
> `帮我安装并配置 dsh-agent-share 插件，说明见 https://github.com/AkaraChen/agent-share/tree/main/dsh`

## 我想把 Agent 借给朋友

先和朋友商量好连接方式：

| 你们的情况 | 选择 |
| --- | --- |
| 同一局域网，或都在同一个 Tailscale 网络里 | **IP 直连** |
| 不在同一网络，且都装了 [`ds-harness-remote`](https://github.com/liguobao/ds-harness-remote) | **DS Harness Remote** |

**IP 直连**

1. 在 **本地共享** 中打开 **IP 直连**，选择朋友能访问到的网卡（有 Tailscale 时优先选它）。
2. 展开 **共享成员 → 添加成员**，勾选允许朋友使用的 Agent，保存。
3. 点击 **复制连接串**，私下发给朋友。连接串里可能带有密码，不要公开发布。

**DS Harness Remote**

1. 双方都登录同一台 Remote Server。
2. 在 **本地共享** 中打开 **DS Harness Remote**，点击该行的 **插件设置**，在 **第三方插件授权** 里允许 `dsh-agent-share` 的 `sshDevice` 流。
3. 进入 **共享成员 → 添加成员 → DS Harness Remote**，点击 **生成邀请码**，私下发给朋友。邀请码只能使用一次。

想收回权限时，删除对应的共享成员即可；通过 Remote 发出的授权，请到 Server 的 **账号安全** 页面撤销。

## 我想用朋友借给我的 Agent

1. 在 **远程接入** 中点击 **添加连接**。
2. 按朋友给你的东西填写：
   - 收到的是 `agent-remote://` 连接串：选择 **IP 直连**，粘贴进去。
   - 收到的是邀请码：选择 **DS Harness Remote → 使用邀请码**，点击 **接受邀请**，再在 **共享给我的设备** 中选中朋友的设备。
3. 保存并启用，核对一下主机指纹是否和朋友那边一致。

连上之后，就能在会话里使用朋友的 Agent 了。如果想在**主会话**的模型选择器里直接切换到它（包括选模型、调思考强度），需要再装一个 ACP 适配器：在 **组件管理** 中复制适配器的包名，安装后重载 DSH。

> 用自己的另一台设备？方法一样。用 DS Harness Remote 时不需要邀请码，直接在 **我的设备** 里选择即可。

## 其他实用功能

- **在 DSH 里直接用本机的 Agent**：在 **本机设置** 中点击「扫描本机 Agent」，把想用的逐个打开。
- **会话沙盒**：用 DSH 内置模型聊天时，输入框旁边会出现沙盒开关，打开后文件和网络访问会被限制在当前工作区。不需要的话，可以在设置里整体关掉。
- **会话分叉**：从当前对话末尾分出一个独立的新会话，方便尝试别的方向。分叉不会复制工作区文件。

## 常见问题

**朋友能看到我的账号或电脑上的文件吗？**

看不到。账号凭据始终留在你的电脑上，朋友只能通过你允许的 Agent 对话。

**朋友的代码会传到我电脑上吗？**

文件不会传过来，Agent 在朋友自己的项目里读写和执行命令。但为了完成任务，对话里涉及的代码片段和命令输出会经过你的电脑，并发送给对应的模型服务。请只和信任的人互相共享。

**需要公网 IP 或路由器端口转发吗？**

不需要。同一局域网或 Tailscale 下用 IP 直连；跨网络用 DS Harness Remote。

**朋友不用 DSH，也能用吗？**

可以，但需要你在一台长期在线的机器上部署独立服务端，见下文。

## 进阶：在服务器上长期共享

如果你想在一台常开的电脑或服务器上，给多位朋友分别开账号、按人分配可用的 Agent，可以直接运行独立服务端。它自带 Web 管理面板，朋友登录后能一键复制 DSH、[`acpc`](https://github.com/AkaraChen/acpc)（终端）或 Lody 的接入命令。

<p align="center">
  <img src="assets/ui-connect.png" alt="连接面板" width="100%" />
</p>

从 [Releases](https://github.com/AkaraChen/agent-share/releases/latest) 下载对应平台的 `agent-remote`，然后运行：

```sh
agent-remote serve --ssh-host 0.0.0.0
```

首次启动时，终端会打印 `admin` 的初始密码。Web 面板默认只监听 `127.0.0.1:3000`，需要远程访问时，建议通过 Tailscale、Cloudflare Tunnel 或 HTTPS 反向代理暴露。

<details>
<summary>全部参数</summary>

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `--web-host` / `--web-port` | `127.0.0.1` / `3000` | Web 面板监听地址 |
| `--ssh-host` / `--ssh-port` | `127.0.0.1` / `2222` | 朋友连接用的地址，对外共享时改成 `0.0.0.0` |
| `--db` | `./agent-remote.db` | 数据库文件 |
| `--data-dir` | `./data` | 会话与运行数据目录 |
| `--trust-proxy` | 关闭 | 部署在反向代理后面时打开 |

</details>

## 相关项目

- [`ds-harness-remote`](https://github.com/liguobao/ds-harness-remote)：跨设备远程访问 DSH，Agent Share 借助它实现免公网共享。
- [`@zaimokuza/dsh-acp-adapter`](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter)：让共享的 Agent 出现在 DSH 主会话的模型选择器里。
- [`acpc`](https://github.com/AkaraChen/acpc)：终端里的 ACP 客户端，适合不用 DSH 的朋友。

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
