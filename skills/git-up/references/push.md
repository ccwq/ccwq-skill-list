# Push 规则

`--push/-P` 只能跟提交执行模式组合：`-cP`、`-pcP`、`-sP` 或 `-s -P`。不支持单独 push、`-p -P` 或 `-d -P`。

使用当前分支已配置的 upstream，不自动创建 upstream 或改变 remote。网络/传输错误最多重试 3 次，并报告 attempt；可重试的例子包括 DNS、超时、连接重置、TLS、HTTP 5xx、early EOF、RPC failed 和 remote end hung up unexpectedly。

认证、权限、repository not found、无 upstream、non-fast-forward、protected branch、pre-receive hook 拒绝和计划/工作区错误不重试。最终失败必须报告 commit 是否完成、尝试次数、最后 stderr 和失败分类。

## 组合模式的推送

`-pcbP`、`-cbP`、`-bP` 推送的是合回后的本地主分支，规则与上文不同：由 `push_main.mjs` 执行。推送目标由推送前的只读 `inspect` 绑定成凭据（凭据在任何提交或合并之前取得），推送时原样带回比对；显式单一 ref，每轮 2 次共 2 轮，轮内间隔 10 秒、轮间间隔 25 秒，且要求合回结果与恢复校验均已通过。携带路线采集凭据时加 `--require-restore`，恢复失败后工作区即使暂时干净也仍需有效恢复结果；恢复证据取自本次 `restored` 的原始结果，推送失败时不重新采集凭据。完整契约见 [composition.md](composition.md)。
