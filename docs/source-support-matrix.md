# 数据源支持矩阵（公开安全模板）

本文件用于记录 `seat-observer` 各类只读数据源与观测通道的**接入状态、安全边界、游标前置条件与核验模板**。

> **公开安全原则**
> - 本文件仅保留抽象路径模板、字段角色与核验状态；**严禁填入**本地绝对路径、真实用户名、主机名、数据库内容、密钥、Token 或真实业务 ID。
> - 真实 schema 指纹与业务语义核验必须在本地受控环境完成，仅回填脱敏结论与 64 位 SHA-256 指纹占位/经批准摘要。
> - 未通过核验或未配置已批准 profile 的来源，必须保持 `disabled`，不得通过放宽白名单猜测路径或语义。

---

## 1. 数据源支持矩阵

| 来源 ID (`source_instance`) | 抽象路径 / 入口模板 | 当前代码状态 | 访问与隔离方式 | 游标 / 增量机制 | 必要前置条件 | 缺口 / 失败行为 | 默认状态 | 核验状态 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `orca_host` | 宿主事件 `agent.status.changed` | 已接线（待真机核验） | 插件事件订阅（只读） | 实时事件，无历史游标；按 `(workspaceId, sessionId, terminalId, state, receivedAt)` 哈希幂等 | 确认 `state`、`sessionId`、`workspaceId`、`terminalId`、`receivedAt` 语义；当前 `unknown` 不可视为全局空闲 | 缺口期间不补造事件；宿主停滞/重启后补记 `collector_unobserved` 缺口 | 开启（依赖宿主事件） | `待核验` |
| `orchestration` | `<orca-root>/orchestration.db` + `<private-dir>/orchestration-profile.json` | 适配器已实现（待真机 schema 核验） | `openReadOnly` + `PRAGMA query_only=ON` + `safeReadPath` 白名单 | `(revision, id)` 复合游标，单批 500 行 | 64 位 schema `fingerprint` 匹配；`table`、`idColumn`、`revisionColumn`、`stateColumn` 已确证；组合键唯一且 `revision` 全局单调递增 | `SCHEMA_MISMATCH` 触发 `RecoveryGate` 熔断；未知状态或重复游标键立即停止且不推进游标 | `disabled` | `待核验` |
| `session_domain` | `<orca-root>/agent-session-domain.db` + `<private-dir>/session_domain-profile.json` | 适配器已实现（待真机 schema 核验） | `openReadOnly` + `PRAGMA query_only=ON` + `safeReadPath` 白名单 | `(revision, id)` 复合游标，单批 500 行 | 64 位 schema `fingerprint` 匹配；`sessionColumn` 必填且值为安全 ID；可选 `botColumn` / `projectColumn` 经语义确证 | 无效 `session_id` 或指纹不匹配时停止并保留游标，状态置 `degraded` / `incompatible` | `disabled` | `待核验` |
| `agy-worker-a` | `<seat-home>/worker-a/<db-file>` + `<private-dir>/agy-worker-a-profile.json` | 适配器已实现（根目录当前固定，待核验） | `openReadOnly` + `PRAGMA query_only=ON` + `safeReadPath` 白名单 | `(revision, id)` 复合游标，单批 500 行 | 64 位 schema `fingerprint` 匹配；`modelColumn`、`inputColumn`、`outputColumn` 必填；`ttft`/`duration` 单位须为毫秒；`inputIsUncached` 仅在确证后启用 | 文件不在白名单根内或字段缺失时拒绝读取；无可靠额度分母时 `quota_fraction` 恒为 `null` | `disabled` | `待核验` |
| `agy-worker-b` | `<seat-home>/worker-b/<db-file>` + `<private-dir>/agy-worker-b-profile.json` | 同 `agy-worker-a` | 同上 | 同上 | 同上 | 同上 | `disabled` | `待核验` |
| `agy-qa` | `<seat-home>/qa/<db-file>` + `<private-dir>/agy-qa-profile.json` | 同 `agy-worker-a` | 同上 | 同上 | 同上 | 同上 | `disabled` | `待核验` |
| `agy-scout` | `<seat-home>/scout/<db-file>` + `<private-dir>/agy-scout-profile.json` | 同 `agy-worker-a` | 同上 | 同上 | 同上 | 同上 | `disabled` | `待核验` |
| `routes_conf` | `<approved-root>/routes.conf`（`routes-conf.ts`） | 独立受限解析器（**默认未接线**） | `safeReadPath` + 64 KiB 上限 + 密钥关键词拒绝 | 无（配置提示文件） | 仅接受 `<seat>.route=<value>` 安全子集；**不可**自动晋升为确定身份绑定 | 命中疑似凭据、未知行或超限时直接拒绝且不回显原文 | `disabled`（未接线） | `待核验` |
| `observer_store` | `<private-dir>/events.db`（含 WAL/SHM 及 `.open-gap.json`） | 已实现（插件私有目录） | 私有读写（目录 `0700`，DB `0600`），禁止符号链接 | 自增 `seq` + `event_id` 幂等写入 | 不得与业务源库混淆；容量限制 `trim=48MiB / soft=56MiB / stop=64MiB` | 删旧时同事务写入 `retention_trim` 缺口；超限暂停时写入 `.open-gap.json` 且不推进源游标 | 开启 | `待真机压测` |
| `six_field_handoff` | 未知（暂无适配器） | **未支持** | N/A | N/A | 须先确定真实 schema、脱敏策略与契约映射 | 仅展示已安全映射并观测到的字段 | `unsupported` | `未启动` |
| `log_tailer` | 未知（暂无增量 tailer） | **未支持** | N/A | N/A | 须设计文件轮转、截断检测与内存/IO 预算 | N/A | `unsupported` | `未启动` |
| `quota_denominator` | 无可信只读额度分母来源 | **未支持** | N/A | N/A | 禁止读取 Keychain / OAuth / 认证日志推测额度 | `quota_fraction` 始终保持 `null` | `unsupported` | `不适用` |

> 注：表中 `<orca-root>` 在 macOS 对应 `~/Library/Application Support/orca`，Linux 对应 `~/.config/orca`；`<private-dir>` 在 macOS 对应 `~/Library/Application Support/seat-observer`，Linux 对应 `~/.local/share/seat-observer`；`<seat-home>` 当前代码限定为 `~/.agent-homes/<seat>`（Wave 1 若需支持可配置根目录，须在独立 PR 中经路径白名单安全评审后调整）。

---

## 2. 安全探测脚本使用规范

`scripts/probe-schema.ts` 用于在受控本地环境输出**仅限 schema 元数据与指纹**的摘要：

- 仅允许只读打开固定目标库（默认 `orchestration`，拒绝未批准参数或任意文件路径）。
- 仅输出 `schemaProbeVersion`、`source`、`fingerprint`、`userVersion`、`tableCount` 与脱敏后的 `tables`（表名、列名、类型）。
- 禁止输出行数据、原始 payload、本地绝对路径、用户名、错误堆栈或疑似密钥字段名。
- 若命中敏感字段名或异常类型字符串，脚本会以 `[redacted_*]` 占位符替换并统计 `redactedCount`，同时在输出前执行最终路径/密钥正则阻断。

推荐命令（仅在本地已确认目标库安全性后执行）：

```sh
npx tsx scripts/probe-schema.ts
```

---

## 3. 真机核验记录模板（待回填）

每次在目标环境完成真机核验后，按如下模板补充脱敏结论（**切勿提交真实样本行或绝对路径**）：

| 核验日期 | 环境标签（脱敏） | Orca / Node 版本 | 来源 ID | Schema 指纹（64 位 hex 或 `<pending>`） | WAL 并发只读 | 游标唯一性 / 单调性 | 判定（`verified` / `blocked` / `deferred`） | 备注 / 关联证据章节 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `<YYYY-MM-DD>` | `<env-label>` | `<orca-ver> / <node-ver>` | `orca_host` | `N/A` | `N/A` | `N/A` | `<status>` | `<ref>` |
| `<YYYY-MM-DD>` | `<env-label>` | `<orca-ver> / <node-ver>` | `orchestration` | `<64-hex-sha256>` | `<pass/fail>` | `<pass/fail>` | `<status>` | `<ref>` |
| `<YYYY-MM-DD>` | `<env-label>` | `<orca-ver> / <node-ver>` | `session_domain` | `<64-hex-sha256>` | `<pass/fail>` | `<pass/fail>` | `<status>` | `<ref>` |
| `<YYYY-MM-DD>` | `<env-label>` | `<orca-ver> / <node-ver>` | `agy-worker-a` | `<64-hex-sha256>` | `<pass/fail>` | `<pass/fail>` | `<status>` | `<ref>` |
| `<YYYY-MM-DD>` | `<env-label>` | `<orca-ver> / <node-ver>` | `agy-worker-b` | `<64-hex-sha256>` | `<pass/fail>` | `<pass/fail>` | `<status>` | `<ref>` |
| `<YYYY-MM-DD>` | `<env-label>` | `<orca-ver> / <node-ver>` | `agy-qa` | `<64-hex-sha256>` | `<pass/fail>` | `<pass/fail>` | `<status>` | `<ref>` |
| `<YYYY-MM-DD>` | `<env-label>` | `<orca-ver> / <node-ver>` | `agy-scout` | `<64-hex-sha256>` | `<pass/fail>` | `<pass/fail>` | `<status>` | `<ref>` |
| `<YYYY-MM-DD>` | `<env-label>` | `<orca-ver> / <node-ver>` | `routes_conf` | `N/A` | `N/A` | `N/A` | `<status>` | `<ref>` |

---

## 4. Wave 1 演进边界提示

- **通配符路由与可配置 AGY 根目录**：仅限 worker 层改造与白名单安全评审，无需在 `src/protocol.ts` 中暴露本地路径；若将通配符路由语义用于身份绑定，须先完成 `docs/id-mapping-evidence.md` 的证据核验。
- **事件分页读取（`cursor` / `afterSeq`）**：当前 `snapshot.get` 仅支持 `project_id?: string` 且受 `512 KiB` / `1,500` 条上限约束；引入分页读取需先由主仓以独立小 PR 更新 `src/protocol.ts` 契约。
- **时间轴比例缺口带与证据展示**：当前 `EventRow`（`evidence_type: 'gap'`、`payload_redacted`）已支撑基础缺口带与检查器；若需强类型缺口摘要字段，可另开契约 PR。
- **生产包隔离**：新增合成压测夹具（如 `tests/fixtures/phase1-stress.ts`）若在后续被 UI 演示模式引用，须同步在独立根配置 PR 中将 `vite.config.ts` 的排除规则扩展到整个 `tests/fixtures/` 目录。
