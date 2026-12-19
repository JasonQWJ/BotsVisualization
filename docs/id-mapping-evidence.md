# 身份映射与证据分级核验记录（公开安全模板）

本文件规定 `seat-observer` 中席位、会话、任务、项目与关系的**证据分级原则与核验模板**，配合 [docs/source-support-matrix.md](./source-support-matrix.md) 使用。

> **公开安全原则**
> - 本文件为公开可审查模板，**严禁填入**真实 `bot_id`、`session_id`、`dispatch_id`、`task_id`、账号名、路由值、主机名、本地绝对路径、原始数据库行或任何凭据。
> - 如需记录核验对照，仅允许使用合成代号（如 `<bot-alias-1>`、`<session-ref-1>`）与脱敏结论。

---

## 1. 规范实体与判定规则（对齐 `src/protocol.ts` 与 `src/worker/domain/links.ts`）

### 1.1 标准席位集合 (`SEATS`)

- `assistant`
- `coordinator`
- `worker-a`
- `worker-b`
- `qa`
- `scout`

### 1.2 实体字段 (`Entities`)

| 字段 | 含义 | 安全约束 |
| --- | --- | --- |
| `project_id` | 项目作用域标识 | 仅允许匹配 `/^[\w.:-]{1,160}$/` 的非敏感 ID |
| `bot_id` | Bot 标识 | 同上；仅在确证绑定时用于席位解析 |
| `session_id` | 会话标识 | 同上 |
| `item_id` | 单据 / 事项标识 | 同上 |
| `task_id` | 任务标识 | 同上；跨项目同名任务必须保留歧义，不得强行连线 |
| `dispatch_id` | 派发标识 | 同上 |
| `agy_seat` | 规范席位 ID | 必须在 `SEATS` 枚举内 |

### 1.3 证据分级与确定性边界

- **`evidence_type`**：`observed_event` | `observed_snapshot` | `derived_delta` | `heuristic` | `gap`
- **`confidence`**：
  - `exact`：仅当已批准来源行**直接同时包含**绑定端点字段且不存在冲突时赋予。
  - `inferred`：基于启发式或非直接证据得出，UI 必须以虚线与显著提示区分。
  - `unknown`：缺少证据、存在绑定冲突或位于采集缺口内；**不得**渲染为确定事实。
- **硬性拒绝规则**（已在 `resolveSeat` 中固化）：
  1. `account` / `keychain` / `credential` 类节点**永远不作为身份边**；共享系统账号不能区分 `assistant` 与 `coordinator`。
  2. 同一引用集合可到达多个不同席位时，判定为 `绑定冲突`，归入 `unlinked`。
  3. 同一 `task_id` 在多个项目下同时存在时，不生成确定依赖/消息边，归入 `unlinked`。
  4. `routes.conf` 仅提供受限路由提示，**不会自动生成 `exact` 身份绑定**。
  5. 采集陈旧、来源不可用与疑似停滞均**不等于**离线或空闲。

---

## 2. 席位身份绑定核验模板（空模板）

| 目标席位 (`SeatId`) | `bot_id` 来源与字段 | `session_id` 来源与字段 | `dispatch_id` 来源与字段 | AGY 配置来源 | 证据等级 (`exact`/`inferred`/`unknown`) | 是否可能与他席共享账号/路由 | 冲突处理规则 | 核验状态 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `assistant` | `<source.column 或 N/A>` | `<source.column 或 N/A>` | `<source.column 或 N/A>` | `N/A` | `<level>` | `<yes/no/unknown>` | 冲突时置 `unlinked` | `待核验` |
| `coordinator` | `<source.column 或 N/A>` | `<source.column 或 N/A>` | `<source.column 或 N/A>` | `N/A` | `<level>` | `<yes/no/unknown>` | 冲突时置 `unlinked` | `待核验` |
| `worker-a` | `<source.column 或 N/A>` | `<source.column 或 N/A>` | `<source.column 或 N/A>` | `<profile-name>` | `<level>` | `<yes/no/unknown>` | 冲突时置 `unlinked` | `待核验` |
| `worker-b` | `<source.column 或 N/A>` | `<source.column 或 N/A>` | `<source.column 或 N/A>` | `<profile-name>` | `<level>` | `<yes/no/unknown>` | 冲突时置 `unlinked` | `待核验` |
| `qa` | `<source.column 或 N/A>` | `<source.column 或 N/A>` | `<source.column 或 N/A>` | `<profile-name>` | `<level>` | `<yes/no/unknown>` | 冲突时置 `unlinked` | `待核验` |
| `scout` | `<source.column 或 N/A>` | `<source.column 或 N/A>` | `<source.column 或 N/A>` | `<profile-name>` | `<level>` | `<yes/no/unknown>` | 冲突时置 `unlinked` | `待核验` |

---

## 3. 来源列 → 协议字段语义确证模板（空模板）

| 来源 ID | Profile 必填/可选字段 | 对应源列（仅经核验后填写） | 类型与单位约束 | 语义确证依据（脱敏） | 核验状态 |
| --- | --- | --- | --- | --- | --- |
| `orchestration` | `table` / `idColumn` / `revisionColumn` / `stateColumn` | `<table / col>` | `revisionType`: `<integer\|text>`；状态须在白名单内 | `<evidence-ref>` | `待核验` |
| `orchestration` | `projectColumn` / `botColumn` / `sessionColumn` / `itemColumn` / `taskColumn` / `dispatchColumn` / `seatColumn` | `<col 或 N/A>` | 符合安全 ID 正则 | `<evidence-ref>` | `待核验` |
| `orchestration` | `dependencyFromTaskColumn` + `dependencyToTaskColumn` | `<col pair 或 N/A>` | 成对配置且同属已确认任务域 | `<evidence-ref>` | `待核验` |
| `orchestration` | `messageFromTaskColumn` + `messageToTaskColumn` | `<col pair 或 N/A>` | 成对配置且同属已确认任务域 | `<evidence-ref>` | `待核验` |
| `session_domain` | `table` / `idColumn` / `revisionColumn` / `sessionColumn`（可选 `botColumn` / `projectColumn`） | `<table / col>` | `sessionColumn` 必填且非空 | `<evidence-ref>` | `待核验` |
| `agy-<seat>` | `table` / `idColumn` / `revisionColumn` / `modelColumn` / `inputColumn` / `outputColumn` | `<table / col>` | 数值须为非负有限数 | `<evidence-ref>` | `待核验` |
| `agy-<seat>` | `cacheReadColumn` / `cacheWriteColumn` / `inputIsUncached` | `<col 或 N/A>` | 仅在确证 `input` 不含缓存时设 `inputIsUncached: true` | `<evidence-ref>` | `待核验` |
| `agy-<seat>` | `ttftColumn` / `durationColumn` | `<col 或 N/A>` | 单位必须确证为**毫秒 (ms)** | `<evidence-ref>` | `待核验` |

---

## 4. 路由提示与通配符规则核验模板（空模板）

若 Wave 1 扩展 `routes-conf.ts` 支持通配符路由，必须在接入前完成以下核验：

| 路由模式模板（脱敏） | 适用席位 / 范围 | 匹配优先级与冲突策略 | 是否含凭据或动态敏感值 | 是否允许作为绑定依据 | 核验状态 |
| --- | --- | --- | --- | --- | --- |
| `<seat>.route=<value>` | 单席位显式值 | 精确键优先；禁止未批准语法 | `否`（正则与密钥词阻断） | 否（仅作 hint） | `待核验` |
| `<wildcard-pattern>` | `<scope>` | `<explicit > wildcard / reject ambiguous>` | `<yes/no>` | `<默认否，需独立评审>` | `待核验` |

---

## 5. 反例与拒绝样本检查清单

在宣称身份映射核验通过前，应逐项确认以下负例均按 fail-closed 行为处理：

- [ ] 共享账号 / Keychain / credential 记录不会被映射为任意席位（`resolveSeat` 返回 `seat: null`）。
- [ ] 同一 `session_id` 同时绑定到两个不同席位时，输出 `绑定冲突` 且不自动仲裁。
- [ ] 跨项目重复 `task_id` 不会生成确定 `dependency` 或 `message` 边。
- [ ] 缺失 `evidence_ref` 的绑定不会被当作 `exact` 证据参与席位解析。
- [ ] `routes.conf` 出现疑似凭据字段或未知格式时立即抛错且错误消息不含原文。
- [ ] `revision` 非单调或 `(revision, id)` 出现重复键时采集停止且不推进游标。
- [ ] 采集缺口事件（`type: 'gap'`）的 `confidence` 保持 `unknown`，不补造缺口内事件。

---

## 6. 提交前脱敏自查

- [ ] 无真实 `bot_id`、`session_id`、`dispatch_id`、`task_id`、账号、邮箱或主机名。
- [ ] 无本地绝对路径、数据库文件、日志片段或 `.envrc` 内容。
- [ ] 无内部编排代号或私有环境前缀。
- [ ] 所有未核验项显式标注 `待核验` / `unknown`，未将推测写成事实。
