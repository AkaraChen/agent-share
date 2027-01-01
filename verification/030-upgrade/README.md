# 网关升级后旧 ACP 会话的分叉复现

适用于 [候选 979b46d](https://github.com/AkaraChen/agent-share/commit/979b46dd6518485de97db6ecf954110a71479271) 和 [四平台演练 53090394013](https://github.com/AkaraChen/agent-share/actions/runs/53090394013)。这是验收分支上的独立测试，未加入发布流程。

## 预期与实测

借用端固定使用 DSH 0.4.0-rc.2、适配器 0.4.0-rc.2.6 和候选插件。用真实 SSH 连接回环地址的 0.2.4 网关，发消息并关闭会话。切换到 0.3.0 网关，沿用同一数据库和主机密钥。新会话和恢复的旧会话都应能从最近一次完整回复分叉，子会话的原生 ID 应不同于父会话。

- 新会话分叉成功，旧会话也能用原生 ID 续聊。
- 旧会话续聊后，适配器的持久绑定仍记录 `agent.version=0.2.4`。父会话在线时 `nativeForkUnsupported` 返回 `unavailable`。重新打开父会话，注册分叉后子会话的首轮返回 `ACP_FORK_UNAVAILABLE`。
- 在独立双宿主验收中，进程内调试命中适配器 `lib/runtime/session/session-runtime.js` 第 799 行。它在发送分叉请求前比较旧绑定的 0.2.4 与新握手的 0.3.0。直接调用同网关的 ACP 分叉成功。

## 运行

使用该验收分支的干净隔离工作树，Linux x64、Node 26.15.1、Bun 1.5.0、pnpm 12.31.0 和可下载该次制品的 GitHub CLI。以下命令使用 Bash，在仓库根执行。演练制品有保留期限。已保留原始文件时可直接使用对应目录。

```bash
set -euo pipefail
umask 077
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
repo=AkaraChen/agent-share
test "$(gh run view 53090394013 -R "$repo" --json headSha --jq .headSha)" = 979b46dd6518485de97db6ecf954110a71479271
gh run download 53090394013 -R "$repo" -n release-bundle -D "$work/raw"
gh release download v0.2.4 -R "$repo" -p agent-remote-linux-x64 -D "$work/old"
(cd "$work/raw" && sha256sum -c SHA256SUMS)
chmod 700 "$work"/{raw,old}/agent-remote-linux-x64
npm pack --registry=https://registry.npmjs.org dsh-agent-share@0.2.4 --pack-destination "$work"
npm install --prefix "$work/host" --no-audit --no-fund @deepseek-ai/dsh@0.4.0-rc.2
bun install --frozen-lockfile
export AGENT_REMOTE_CHECKSUMS_FILE="$work/raw/SHA256SUMS"
(cd dsh && bun run build && npm pack --pack-destination "$work")
TMPDIR=/tmp node verification/030-upgrade/fork.mjs \
  "$work/host/node_modules/@deepseek-ai/dsh" \
  "$work/dsh-agent-share-0.2.4.tgz" "$work/dsh-agent-share-0.3.0.tgz" \
  "$work/old/agent-remote-linux-x64" "$work/raw/agent-remote-linux-x64"
```

脚本检查旧 npm 包和两个 Linux 裸包的 SHA-256。它创建独立的 HOME、DSH 配置和临时网关凭据，通过 DSH 插件命令安装本地候选包和指定适配器。为单独验证分叉，借用端用 `AGENT_REMOTE_BIN` 指向已核验的候选裸包。两版网关各用相应插件内置的 LocalServerManager。模型夹具仅处理 stream-json，并返回实际收到的原生会话参数。

候选上的失败用例应先打印 `old completed`、`new control completed`、`fork completed` 和 `resume old completed`，然后以 `ACP_FORK_UNAVAILABLE` 退出 1。其他失败不能算复现。修复后应有第二次 `fork completed`，子会话携带父 ID 和分叉标志且原生 ID 独立，退出 0。不要手改绑定或跳过身份检查。
