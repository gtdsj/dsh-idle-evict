# dsh-idle-evict

一个小型 DeepSeek Harness（DSH）插件：在顶层会话空闲达到可配置时长后，调用 DSH
自己的 `AgentHandle.dispose()` 释放该会话的常驻 agent 状态，避免长期运行的 Web
宿主把所有会话的 Agent / Session / 投影无限保留到进程重启。历史仍保存在磁盘上，
用户下次操作时由 DSH 正常恢复会话。

- 零 DSH 核心改动、无需构建；Host 只有一个运行时依赖
  `@deepseek-ai/schemastery`，用于官方配置 schema。
- 内置 DSH 设置页，可在 Web UI 中编辑并校验全部选项；保存后直接应用到正在
  运行的插件，无需重启 DSH 进程。
- 默认空闲阈值 **30 分钟**。
- 支持 `dryRun` 观察、按会话 id 排除，以及保守的安全检查。
- 已通过单元测试和隔离环境中的真实 DSH 实例验证（**0.4.0-alpha.1**、Node 24）。
  包已发布到 [npm](https://www.npmjs.com/package/dsh-idle-evict)，源码与 issue
  位于 [GitHub](https://github.com/gtdsj/dsh-idle-evict)；尚未验证其他 DSH 版本。

英文版见 [README.md](README.md)，兼容性细节见 [docs/compatibility.md](docs/compatibility.md)。

## 环境要求

- DSH `0.4.0-alpha.1`，且具备 [docs/compatibility.md](docs/compatibility.md) 所述的
  `dsh-agent-loop` 与持久化接口。
- Node.js 24（单元测试使用 `node --test`）。
- 可用的会话持久化后端。没有可用持久化服务的会话**不会**被跟踪，因为被释放后
  无法恢复。

## 安装

把包加入承载 Web UI 的 DSH profile：

```sh
dsh plugin --profile <profile> add dsh-idle-evict
```

也可以在仓库中生成离线包再安装：

```sh
npm pack
dsh plugin --profile <profile> add ./dsh-idle-evict-0.1.0.tgz
```

隔离验证中实际安装的是内容相同的本地离线包：
`dsh plugin --profile web add <local.tgz> --offline --ignore-scripts`
（pnpm 11.28.5 / npm 11.21.3）。插件管理器自动激活了 bundle patch，并以默认
配置加载插件；见 [docs/verification.md](docs/verification.md#installation-check)。

安装后重启该 DSH 进程。本包在 `package.json` 的 `dsh.bundle.patch` 中声明了
`cordis.patch.yml`，以 `idle-evict` 插入插件，默认启用并使用安全默认值。以上
命令遵循 DSH 插件 CLI。

重启后，在 DSH Web UI 打开 **「插件」→「dsh-idle-evict」→「设置」→
「配置 dsh-idle-evict」**。表单通过 DSH 的 `configEditor` 读写 profile 的
`cordis.patch.yml`，并用插件导出的 `Config` schema 校验。保存合法配置不会重启
Host 进程，也不会重新加载本插件。

> **安装前已经存活的会话不会被跟踪。** 插件只能保留它生效之后启动的会话的
> handle。安装后请重启一次 DSH，让存量会话经由 `AgentRegistry.start()` 重新
> 打开从而被追踪。启动日志会报告未跟踪的存量 agent 数量。

### 建议的上线步骤

1. 先在**隔离测试 profile / overlay** 中设置 `dryRun: true` 和较短的阈值，不要
   先改生产 profile。
2. 确认只有在会话完成工作并持续空闲达到阈值后，才出现
   `would evict session ...`。
3. 在隔离测试中改成 `dryRun: false`，确认真正释放、历史仍可读，并且下一次
   提示能自动恢复。
4. 之后才考虑在生产 profile 先做一段较长的 dry-run 观察。原始交接中的“生产
   24 小时 dryRun”属于部署运营步骤，本包既不会自动执行，也不把它声称为已完成。

如需覆盖 bundle 插入的配置，可按插件 id 在 profile 的 `cordis.patch.yml` 中覆盖。
例如只观察：

```yaml
- id: idle-evict
  config:
    dryRun: true
    idleTimeoutMs: 120000
    sweepIntervalMs: 10000
```

具体 profile patch 写法取决于你的 DSH 版本；请以插件 bundle 自带的
`cordis.patch.yml` 为模板。

## 配置

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | `false` 时暂停扫描和淘汰；实时跟踪仍保留，便于在设置页重新启用。 |
| `idleTimeoutMs` | `1800000`（30 分钟） | 最短空闲时间；有限数字且至少 `1000` 毫秒。 |
| `sweepIntervalMs` | `60000` | 扫描周期，`1000`–`3600000` 毫秒；定时器会 `unref`。 |
| `excludeSessionIds` | `[]` | 永不淘汰的会话 id；只保留非空字符串并去重。 |
| `dryRun` | `false` | 每个空闲周期最多记录一次候选，不 flush、不 dispose。 |
| `logEvictions` | `true` | 是否输出 would-evict / evicted 的 info 日志；警告不受此项关闭影响。 |

导出给 DSH 的 `Config` schema 把六个字段都声明为 volatile，因此设置控制器可以
在插件运行期间保存它们。保存的值先由 Host 校验，再写入 profile patch 并推送到
实时配置引用；插件随即使用新的超时、排除列表、dry-run/日志开关和启用状态，
检查间隔变化时还会重建扫描定时器。表单接受用换行或逗号分隔的排除会话 id，
会去掉每项首尾空白并去重。非法输入会在字段下方显示错误并禁用「保存」。如果
绕过设置页或 `configEditor` 手工编辑 profile YAML，仍需按 DSH 的常规方式重载
或重启该 profile。

`enabled: false` 会停止新的候选检查和淘汰，但监听器与 `start` 包装仍保留，以便
稍后从设置页重新启用。插件安装期间启动的会话在停用状态下仍会被跟踪（空闲计时
也继续）；重新启用后，原本已跟踪且空闲超过阈值的会话可能立刻变为可淘汰。
重新启用仍不会追溯那些在插件安装前就已经存活的会话。

程序化调用或旧式普通对象配置仍经过 `normalizeConfig`：非法值回退默认值并告警，
未知键忽略。使用 DSH schema 的表单路径会在保存前拒绝非法值，不会送到插件。

## 淘汰判定

插件解开 Cordis traceable 代理后包装原始 `AgentRegistry.start()`，保存
`AgentHandle`，同时保持 receiver、参数和返回值不变。它监听 `agent/status`、
`session/event`、`agent/disposed` 维护空闲时钟。只有全部满足才会淘汰：

- `agent.status` 与 `agent.phase.kind` **都**为 idle。DSH 在维护/压缩期间也会
  报告 `status: 'idle'`，这时不视为空闲。
- inbox 无待处理工作（`agent.inbox.hasPending === false`，它是 getter，不是函数）。
- 该 owner 没有活跃终端，也没有等待发布的终端分配。
- 没有仍在启动、等待、运行、停止中或外部的子智能体。
- 该会话没有 `running` / `stopping` 的后台 job。
- 没有需要该 agent 自动续跑的 active + armed goal。
- 空闲时钟已满 `idleTimeoutMs`，且异步检查之后仍然有效。
- 官方 `workspace/session-activity` waterfall 返回空数组，且注册表仍然把该 id
  映射到**同一个** agent 对象。
- 会话经正常持久化路径被确认可恢复：真实模式中 `sessions.flush(session)` 必须
  返回 `true`；同一个持久化后端仍然存在；快照 header 的 id/cwd/createdAt/
  version/origin 与本地匹配；持久化日志被确认包含捕获到的实时 `seq`。若后端
  报告 `eventCount`，它必须等于该序号；对没有 `eventCount` 的 JSONL 快照，还
  必须确认一个打开、可写、已物化、挂在该 session 与同一后端上的 JSONL writer，
  且 cursor 恰好等于该序号。不认识的字段形状一律跳过。
- `dryRun` 只读取快照，不 flush、不 dispose；未物化或无法确认恢复的会话只会被
  跳过并告警。

所有异步步骤之后，会同步复核生命周期、注册表身份、空闲闸门、goal、持久化
后端和序号，必要时再次核验 JSONL writer。最终复核与调用 `handle.dispose()`
之间没有 `await`。候选检查最多同时进行 4 个，某个 provider 卡住不会堵住所有
其他候选。

异常、未知形状、抛错的服务/getter、缺失必要持久化证据都按**保守保护**处理：
会话保持存活。同一空闲周期内的重复失败告警会去重。

## 日志

使用宿主 logger，前缀 `idle-evict:`；logger 不可用时回退 `console`。

- `tracking enabled ... pre-existing agent(s) not tracked`：启动摘要。安装后重启
  DSH 可使既有会话变得可跟踪。
- `would evict session <id> (idle Ns)`：dryRun 候选，每个空闲周期一次。
- `evicted session <id> (idle Ns)`：真实释放成功一次。
- `cannot be confirmed resumable (...); skip`：持久化证据缺失或不一致，会话保留。
- 其他 `...; skip` 警告：活动或 goal 检查走了保守路径；若相关任务结束后仍持续，
  应排查原因。

`logEvictions: false` 只关闭两条 info 级淘汰日志。

## 生命周期与重要限制

- 卸载/重载插件会恢复 `start`、移除监听器、清理跟踪表，但**不会 dispose 存活
  的 agent**；已经开始、无法取消的 dispose 仍可能完成。
- 只跟踪插件启用后启动、且有可用持久化服务的 agent。子智能体会话
  （`origin: 'subagent'`）和 `excludeSessionIds` 不跟踪。
- 上游存在一个很小的准入竞态：另一个宿主异步任务可能在 prompt 的注册检查与
  使用之间释放会话。最终同步复核显著缩小窗口，但不能跨宿主服务做成原子操作。
  该次请求可能返回 not-found；重试会触发正常自动恢复。重要会话请使用保守阈值。
- 本插件解除的是 JS 引用保留；V8 不保证立即把释放的堆页还给操作系统。请观察
  一段时间的 `heapUsed`/RSS 并考虑 GC 影响，不要期待 RSS 立刻下降。
- v1 没有 `skipIfOpen`：仍然打开的客户端标签页可能短暂看到旧的 live 状态，但
  磁盘历史仍在，下一次操作可以恢复。
- 依赖的 DSH 内部接口与版本相关。缺少核心能力时只告警并停用；不认识的可选结构
  会保护候选。详见 [docs/compatibility.md](docs/compatibility.md)。

## 开发

```sh
npm test        # Node 24 内置测试运行器；不依赖网络或真实 DSH
npm pack --dry-run
```

当前共 **171 项测试通过**。源码结构：

- `lib/index.js`：安装/生命周期、事件跟踪、各类闸门、持久化验证、有界并发扫描、
  释放逻辑。
- `lib/config.js`：导出的 volatile `Config` schema、宽容的默认值与校验，以及
  实时配置引用快照读取。
- `lib/registry.js`：Cordis original 解包、`start` 包装与恢复。
- `client.js`：无需额外构建的 DSH Web 客户端模块，提供中英文设置表单；使用宿主
  模块加载器和官方 row-config 插槽，而不是另一套构建或 HTTP 接口。
- `test/`、`test-support/`：假注册表/handle、定时器、持久化与 writer 夹具、单测。
- [docs/design.md](docs/design.md)：架构与完整安全逻辑。
- [docs/compatibility.md](docs/compatibility.md)：已验证版本、依赖的内部形状与升级
  检查清单。
- [docs/verification.md](docs/verification.md)：验证证据及尚未验证的内容。

仓库中不应出现凭据、生产主机名或操作者本机路径。欢迎在
[GitHub](https://github.com/gtdsj/dsh-idle-evict/issues) 提交 issue 与 pull request。

## 许可证

[MIT](LICENSE)
