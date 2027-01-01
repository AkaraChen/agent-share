# Agent Share 配置样本

`0.1.1.json` 和 `0.2.0.json` 至 `0.2.4.json` 由相应版本的 npm 包 `dsh-agent-share` 生成。每版使用独立临时目录、虚构的服务器、禁用的连接和固定指纹，通过 `createAgentRemotePlugin` 的 `initialConfig` 注入样本，再调用 `rpc.updateLocalServer({ sshPort: 2301 })` 触发该版本的实际写入流程。没有采集用户文件或真实凭据。

`0.2.4.json` 使用 npm 的 `dsh-agent-share@0.2.4`。输入沿用 0.2.2 的 `localServer`（初始 SSH 端口改为 2222）和 `remoteServers`，再加上 0.2.1 的 `lab-east` 卡片。让插件写入默认运行时版本，直接复制保存后的 `plugin-settings.json`。

`current.json` 保留同一台 `lab-west` 服务器和一条模型限制。变更存储格式时，从新版写入结果更新这个样本，保留历史样本。Git 标签会固定当时的文件，测试只读取标签内的 JSON。不要根据 `binaryVersion` 选择迁移步骤，该字段代表运行时偏好。

在仓库根执行 `bun run test:migrations`。用例覆盖旧 Remote 的重新授权标记、设备模式、密钥文件路径、启用偏好、自定义程序路径、模型限制和凭据引用。成员权限由服务端数据库维护，协议和宿主版本兼容仍需集成测试。
