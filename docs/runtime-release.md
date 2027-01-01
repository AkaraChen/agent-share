# agent-remote 四平台发布与镜像操作

运行环境为 Bun 1.5.0 和 Node 24.22.3 或 26.13.1 以上。工作流固定 Node 24.22.3。
目标为 Linux x64、Linux arm64、macOS arm64、Windows x64（保留 `.exe`）。

## 入口与边界

| 入口 | 动作 |
| --- | --- |
| Release 手动运行，默认参数 | 演练。即使选了 tag 也只构建、smoke、生成 Actions 产物、压缩、同步到 runner 本地并安装验证。 |
| Verify runtime CDN 手动运行或对应 PR | 只读公开 CDN 和 GitHub Release。使用被测 tag 自己的下载器和 smoke。 |
| 原仓库推送正式 `vX.Y.Z` | 版本必须与运行时一致。四端构建和 smoke 全部通过后，先发布四个裸包和四行 `SHA256SUMS`，再触发既有 npm 工作流。压缩并行进行，向 GitHub 追加四个 `.zst` 后更新为八行清单。 |
| Release 手动选正式 tag 且 `sync_r2_only=true` | 只从同版 GitHub Release 补传 R2。分支拒绝，跳过构建、GitHub 发布和 npm。 |

R2 作业独立于 npm，仅在 GitHub 压缩资产就绪后运行或单独补传。同步错误会让该作业失败，已完成的发布保留。**旧 tag 用的是旧工作流。不要对 v0.2.4 等旧 tag 手动运行 Release**，它们没有上述保护。

## 无生产凭据的演练

在含本工作流的候选分支执行一次默认演练。检查四个裸包 smoke、`release-bundle`（裸包与首版清单）、`runtime-mirror`（独立最终清单和本地镜像）以及四个安装 smoke。发布步骤、npm 和 R2 都应跳过。

```sh
gh workflow run release.yml --ref release/0.3.0-candidate
```

只在本机复验同步可使用下面的命令。第一次从 GitHub 下载 v0.2.4 的公开资产。已有五个输入文件时可离线从 `node` 行开始，运行同步无需安装 npm 依赖。使用全新临时目录，避免污染真实缓存。

```sh
work=$(mktemp -d)
gh release download v0.2.4 -R AkaraChen/agent-share -p SHA256SUMS -p '*.zst' -D "$work/input"
node .github/scripts/sync-runtime-r2.mjs --dry-run v0.2.4 "$work/input" "$work/mirror"
node .github/scripts/sync-runtime-r2.mjs --dry-run v0.2.4 "$work/input" "$work/mirror"
cmp "$work/input/SHA256SUMS" "$work/mirror/agent-remote/v0.2.4/SHA256SUMS"
```

预期第一次创建 5 个对象，再次运行 0 个新增、5 个不变。只在模拟目录中移走一份压缩包，重跑应只补这一份。破坏一个已存在对象后重跑应报冲突。以下测试使用临时文件、合成账户和模拟请求，覆盖事件限制、完整显示名与 ID 核验、签名写入、摘要损坏、冲突、补传和读回失败。

```sh
npm ci --prefix .github/scripts --ignore-scripts --no-audit --no-fund
node --test .github/scripts/runtime-delivery.test.mjs
```

## 验证下载器

```sh
gh workflow run verify-runtime-cdn.yml --ref main -f tag=v0.2.4
```

`--ref` 选验证工作流所在的提交或分支，`tag` 选已经发布的运行时，省略时取最新稳定版。演练则由 Release 调用同一矩阵，固定候选 SHA，用本地镜像响应请求。两条路径都在 `release/` 中按该版本锁文件执行 `bun install --frozen-lockfile --ignore-scripts --filter dsh-agent-share`。这样 Node 直接加载该版本的 TypeScript 及其依赖，保持各自版本下限。

检查独立清单、冷安装、压缩和解压摘要、暖缓存无新请求、重复读取、版本及启动。线上还要求无重定向、压缩包无 Content-Encoding。若已发布版 smoke 失败，自动取 GitHub 同版裸包比对并再跑 smoke 辅助定位，原失败仍生效。

## 正式同步配置

默认关闭。仅经维护者授权后配置。不要从开发机导出登录、复用全局 API Key、打印请求头或将凭据放在命令行、仓库或产物中。

1. 由维护者核对 Cloudflare 个人账户的**完整显示名**和 32 位小写十六进制 ID。登录邮箱标识用户，账户详情中的 `name` 才标识要核验的账户。指定个人账户的显示名由约定邮箱和字面后缀 `'s Account` 组成。脚本固定整个显示名转小写后的 SHA-256，忽略大小写精确匹配。裸邮箱、额外空格、其他前后缀和组织账户一律拒绝。若显示名变更，保持关闭并重新复核，环境变量不能替换显示名指纹。
2. 在 GitHub Actions Secret `CLOUDFLARE_ACCOUNT_ID` 固定该 ID。在独立 Variable `CLOUDFLARE_ACCOUNT_ID_SHA256` 固定复核过的 ID 文本的 SHA-256（无换行、小写十六进制）。更换密钥时保留该固定值。不枚举账户，不自动选默认账户。
3. Secret `RUNTIME_CF_ACCOUNT_READ_TOKEN` 只给该个人账户的 [Account Settings Read](https://developers.cloudflare.com/api/accounts/methods/get/)，用于核对该 ID 返回的真实账户名、ID 与归属。Secret `RUNTIME_R2_ACCESS_KEY_ID` 与 `RUNTIME_R2_SECRET_ACCESS_KEY` 使用仅限该账户 `agent-share-cdn` 桶的 [S3 Object Read & Write](https://developers.cloudflare.com/r2/api/tokens/) 凭据。两种权限分开，均不需要管理权限。
4. 最后将 Variable `RUNTIME_R2_SYNC` 设为 `true`。缺项时正式发布的 R2 步骤会输出 **R2 NOT SYNCED** 警告和作业摘要，显式补传缺配置则失败。ID、账户名、权限或读回校验错误均停止。

## 同版补传与留存

仅在确定已授权写入、目标 tag 含新版工作流且 GitHub 上已有八行清单后，从 Actions 的 Release 选择同一正式 tag，勾选 `sync_r2_only`。也可在已核对的环境中用 `gh workflow run release.yml --ref "$TAG" -f sync_r2_only=true`。无需重跑整个发布，也无需重打 tag。

同步只接受最终清单与四个 `.zst`，先核对全部压缩摘要和解压摘要，再对照现有对象。仅补齐 `agent-share-cdn/agent-remote/vX.Y.Z/` 下缺失的对象，使用 [If-None-Match: *](https://developers.cloudflare.com/r2/api/s3/api/) 防止并发覆盖。逐个按字节读回，最后放入原样的 `SHA256SUMS` 并读回。同名不同内容立即停止，核对源与版本后再处理，禁止强制覆盖。完成后用 Verify runtime CDN 对该 tag 执行四平台公开下载验证。源站读回不能代替 CDN 检查。

不执行线上删除、清桶或生命周期变更。保留最近三次成功发布的稳定版，额外保护从 GitHub 正式发布时间起未满 24 小时的所有版本。时间或状态未知一律保留。v0.2.3 及以前含 Intel Mac 的历史版本和清单整版保留，不套用四平台同步。以后如需清理，另行审查和授权。

## 上线前仍需确认

无生产凭据的演练不能证明个人账户绑定、真实 S3 权限、生产写入与读回或新版本边缘缓存行为。正式 tag 发包、npm 触发及生产补传均须在各自获授权的执行中核验。
