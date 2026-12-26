# BotsVisualization

面向 Orca 多席位 Bots 协作的**只读、零 Hook 可视化插件**（`seat-observer`，兼容 `orca >= 1.4.314`）：在不写入业务数据、不注册任何 Hook 的前提下，把本地协作状态、单据与推理遥测汇总为直观的三栏协作全景、项目推进视图、右侧 `summary` 态势栏与可核验的证据链回放。

> 文档索引：[协作规范](./docs/collaboration.md) · [数据源支持矩阵](./docs/source-support-matrix.md) · [身份映射与证据模板](./docs/id-mapping-evidence.md) · [Phase 1 验收矩阵](./docs/qa/phase1-acceptance-matrix.md)

## 核心亮点

- **只读与零 Hook**：仅声明 `agent:read`、`workspace:read` 权限，不注册 `agent:launch`、`terminal:send`、`workspace:write` 或 `secrets:own`；所有观测记录仅写入插件私有 SQLite 事件仓（`events`、`links_or_bindings`、`checkpoints_and_gaps` 及 `baselines`）。
- **实时三态真相源**：优先融合宿主 `live_agents`、`host_event`（`agent.status.changed`）与历史事件（`historical`），在 UI 中将席位收口为清晰的三桶状态（`工作中` / `等你拍板` / `空闲`，回放落入缺口时标记为 `覆盖不足`）。非回放模式下，当实时快照返回 `seat.needs_you === 0`（且非 `waiting_human` / `blocked`）时，界面将其视为权威值，不再用已被替代的历史 `needs_you` 记录反扑顶出待办。
- **三栏协作全景 + 340px `summary` 侧栏**：
  - 主区 `.seatview` 宽画布提供「协作全景」（`01 协调与决定` / `02 并行推进` / `03 审核与侦察` 三栏与 SVG 协作连线）与「按项目推进」双视图，支持点击「并行 N 项」徽章展开并跳至按席位筛选的项目视图。
  - 右侧滑出抽屉采用「概览 / 技术证据」双标签页：默认「概览」零协议噪声展示当前任务与实测今日用量；「技术证据」提供来源 → 绑定 → 置信度 → 冲突/未关联原因的四段核验链。
  - `summary` 侧栏面板（以 `340px` 为基准布局，适配 `200px`–`380px` 宽度）集中展示待确认事项、缺口提示、数据源受限提醒与 6 个角色精简状态。
- **刷新体验与分页补齐**：顶部与侧栏均提供刷新按钮（显示 `刷新中…` 指示器与 `已更新` 本地时钟；主区刷新后精确到秒，侧栏显示 `HH:MM`）。非回填场景的实时刷新会干净替换当前打包窗口（不残存过期历史项），Worker 侧对并发无分页刷新执行合并与 `1s` 冷却；`events.page` IPC 游标分页已完整实现，支持按项目作用域加载更多历史或补齐前序记录。
- **默认零噪声与严格 IPC**：全链路通过 `toStrictJsonValue` 约束 IPC 输出（不含 `undefined` 键、循环引用或非有限数值）；默认主界面过滤 UUID、SHA 哈希、本地路径与内部协议字段，无数据时省略 `activity_buckets` 趋势条与未定义字段。

## 当前功能与诚实限制

### 已实现能力

- 6 个固定席位视图（`assistant`、`coordinator`、`worker-a`、`worker-b`、`qa`、`scout`）的三栏全景、项目视图、证据分级连线（依赖实线 / 消息脉冲 / 推断虚线）与局部时间轴回放。
- 底部关键时刻时间轴（按比例渲染采集缺口条纹带；窄于 `13%` 的缺口自动隐藏内嵌文案，避免挤压；非缺口且无意义的历史 `other` 事件不占用主时间轴）。
- `events.page` 游标分页服务：支持 `cursor` 或 `after_seq`（互斥，不可同时传入）、默认每页 `200` 条（上限 `1,000` 条），响应严格控制在 `512 KiB` 以内；跨保留裁剪或基线切换时返回 `reset_required: true`，前端自动刷新基线并提示用户。
- 只读多源采集适配器：`orchestration`、`bot_items`、`session_domain`、`agy-<seat>`（含 protobuf 遥测解析）以及宿主 `agent.status.changed` 事件。
- 可选的 `activity_buckets` 近期活动趋势条：仅在实时且后端提供数据时渲染，回放模式或落入缺口时自动省略，不伪造零值曲线。

### 当前限制（请务必知悉）

- **无法从卡片直接跳转对话**：受限于当前 Orca 插件 SDK 能力，界面明确提示「当前 Orca 插件接口暂不支持直接跳转会话」；同时插件未申请 `workspace:write`，点击侧栏「打开主区指挥台」不会自动创建或拉起 `.seatview` 文件，需由用户在 Orca 中手动打开。
- **额度占比严格为 `null`**：没有可信额度分母时，`quota_fraction` 始终为 `null`，界面不会估算或伪造额度百分比。
- **快照、分页与保留窗口**：
  - 单次 `snapshot.get` 与 `events.page` IPC 均强制 `512 KiB` 硬上限（`SNAPSHOT_LIMIT_BYTES`）；快照超限时按优先级保留最新锚点及关键里程碑（并抑制已被新状态替代的 `bot_items` `needs_you` / `blocked` 事件），其余记录可通过 `events.page` 分页加载。
  - 前端内存最多保留 `20,000` 条合并事件（始终优先保留缺口记录）。
  - 私有事件仓默认保留 `7` 天，容量阈值为 `trim: 48 MiB` / `soft: 56 MiB` / `stop: 64 MiB` / `reserve: 512 KiB`；基线最多保留 `24` 份（单份上限 `256 KiB`，总量上限 `4 MiB`）。容量暂停通过独立的 `.open-gap.json` 标记在重启后补记缺口；若磁盘完全不可写或突然断电导致标记自身未落盘，无法保证缺口完整落库，且保留的缺口/基线本身也可能占用配额。
- **遥测与轮询边界**：
  - 今日用量统计向前回溯 `48h`（`USAGE_LOOKBACK_MS`），仅聚合已观测且通过去重的请求指标。
  - `live_agents` 轮询默认最多扫描 `128` 个 workspace（硬上限 `256`）；UI 活跃时宿主元数据刷新间隔 `5s`（后台 `15s`），实时事件触发带 `250ms` 防抖与 `1s` 冷却。
  - 调度器内置失败退避、SQLite busy 最多 `2` 次短重试、熔断器（连续 `5` 次失败开启 `300s`，需连续 `2` 次成功恢复）、内存守卫（`150 MiB` 软限 / `200 MiB` 持续 `30s` 暂停）与 CPU 软预算（按 `60s` 窗口监测单核 `5%` 阈值）。目前宿主事件尚无可靠的全局空闲证明（`unknown` 不等于 `inactive`），不承诺自动切入 `30s` 空闲档；同步 `node:sqlite` 与 `VACUUM` 也无法由 JS 计时器硬中断。
- **回放边界**：时间轴回放仅基于当前保留与已加载窗口内的观测记录，不重建缺失时段事实，也不会把当前实时健康状态倒推为历史事实；缺口不等同于空闲或无进展。
- **`routes-conf` 状态**：`src/worker/adapters/routes-conf.ts` 是独立、**默认未接线**的受限解析器/匹配器（仅接受 `routes.conf` 基名，输出标记 `advisoryOnly: true`），不会自动将路由规则转化为确定身份。

## 快速安装到 Orca

环境要求：Node.js `>=22.13`（需内置 `node:sqlite`）及 Orca `>=1.4.314`。

```sh
# 1. 安装依赖
npm ci

# 2. 生成干净的插件暂存目录 dist-plugin/（仅包含 orca-plugin.json 与生产 dist/）
npm run build -- --stage

# 3. 校验清单、产物与静态安全检查
orca plugin validate dist-plugin
orca plugin inspect dist-plugin
orca plugin check dist-plugin

# 4. 安装到 Orca
# 如宿主因 trusted-worker 执行模式提示需要显式批准，请按提示确认或追加 --approve
orca plugin install dist-plugin
```

本地调试热加载可使用：

```sh
orca plugin dev watch dist-plugin
```

安装完成后，在 Orca 右侧打开「席位态势」（`summary`）面板；如需进入三栏宽画布与回放视图，请手动创建或打开一个 `.seatview` 锚点文件。未配置任何已批准的 `<source>-profile.json` 时，对应数据源默认保持 `disabled`，插件仍可正常加载宿主事件与侧栏概览。

> 说明：`npm run build -- --stage` 会拒绝符号链接，且禁止与 `VITE_BUILD_MOCK=1` 组合，确保暂存包不包含合成演示数据。

## 本地开发与测试命令

所有命令与 [package.json](./package.json) 保持一致：

```sh
# 安装依赖
npm ci

# TypeScript 类型检查
npm run typecheck

# 单元测试（node:sqlite + tsx；当前仓库共 11 个测试文件、79 条用例）
npm test

# 生产构建（输出到 dist/）
npm run build

# 构建并生成插件暂存包（输出到 dist/ 与 dist-plugin/）
npm run build -- --stage

# UI 冒烟与回归测试（会先用 VITE_BUILD_MOCK=1 构建 dist-mock/，不覆盖生产 dist/）
# 需先执行 npm run build 生成生产 dist/，以校验 fixture 隔离
CHROMIUM_PATH=/path/to/chromium npm run test:ui

# 本地合成数据演示服务器
VITE_BUILD_MOCK=1 npm run dev
```

本地演示地址（仅在 `VITE_BUILD_MOCK=1` 模式下启用）：

- 主区指挥台：`http://127.0.0.1:5173/src/ui/editor/index.html?mock=1`
- 侧栏概览面板：`http://127.0.0.1:5173/src/ui/panel/index.html?mock=1`

生产构建会将 fixture 解析为禁用模块，`test:ui` 也会扫描 `dist/assets`（及存在时的 `dist-plugin/dist/assets`）确保零测试数据残留。`dist/`、`dist-plugin/` 与 `dist-mock/` 均已被 `.gitignore` 忽略。

## 配置与安全边界

### 目录与执行权限

- 插件私有目录（`<privateDir>`）：
  - macOS：`~/Library/Application Support/seat-observer/`
  - Linux：`${XDG_DATA_HOME:-~/.local/share}/seat-observer/`
  - 目录默认 `0700`、数据库 `0600`（拒绝符号链接），包含 `events.db`（及 WAL/SHM）与容量暂停时的 `.open-gap.json`。删除、`VACUUM` 与日志裁剪不承诺安全擦除或清理系统备份。
- Orca 默认数据根目录（`<orcaRoot>`）：
  - macOS：`~/Library/Application Support/orca/`
  - Linux：`${XDG_CONFIG_HOME:-~/.config}/orca/`
- **`trusted-worker` 安全提示**：Worker 进程拥有本机用户权限，manifest capability **不是**文件系统沙箱。只读边界实际依赖：绝对路径与 `realpath` 白名单校验、敏感路径段/扩展名/密钥关键词拒绝、SQLite 伴生文件（`-wal`/`-shm`/`-journal`）符号链接与越界检查、`PRAGMA query_only=ON`，以及严格只读的 CLI 参数白名单（仅允许 `bot list --json` 与 `worktree ps --json`）。

### 可选数据源与 Profile（`<privateDir>/<source>-profile.json`）

每个 profile 上限 `16 KiB`、拒绝符号链接、必填 64 位十六进制 schema `fingerprint`；文件不存在时对应源保持 `disabled`。

| 数据源 | Profile 文件名 | 默认库文件（位于 `<orcaRoot>` 下） | 说明 |
| --- | --- | --- | --- |
| `orchestration` | `orchestration-profile.json` | `orchestration.db` | 支持 `mode: "orca_v1"` 多表只读采集（`messages`、`bot_requests`、`dispatch_contexts`、`worker_dispatches`、`worker_dock_facts`、`tasks`），或经批准的单表 `(revision, id)` profile。可用 `npx tsx scripts/probe-schema.ts` 获取脱敏表结构与指纹（仅读取 `orchestration.db`）。 |
| `bot_items` | `bot_items-profile.json` | `bot-items.sqlite` | `mode: "orca_v1"` 采集 `item_events` 与 `items`，区分人类待办 `needs_you`、外部等待 `waiting` 与 `wait_ended`，解析 `waiting_ask_at` 并在打包时阻止已替代的 `needs_you` / `blocked` 复活。 |
| `session_domain` | `session_domain-profile.json` | `agent-session-domain.db` | 支持 `mode: "orca_v1"`（`agent_session_records`、`journal_chat_state`、`journal_events`）或单表 profile；允许根目录受 `runtime-config.json` 的 `sessionDomainRoots` 控制（未配置时回退 `<orcaRoot>`）。 |
| `agy-<seat>` | `agy-<seat>-profile.json` | 由根目录策略解析 | `<seat>` 为 `assistant`、`coordinator`、`worker-a`、`worker-b`、`qa`、`scout`。支持 `mode: "protobuf_v1"`（经 `agy-protobuf.ts` 在字节、字段数与递归深度上限内解析 `gen_metadata` 及 step 时间戳），也支持显式列映射的旧版 profile；`quota_fraction` 恒为 `null`。 |

> 单表 legacy 分页依赖 `(revision, id)` 组合键唯一、类型稳定且 `revision` 全局单调前进；无法证实时请保持对应源 `disabled`。

### 可配置运行时根目录（`<privateDir>/runtime-config.json`）

根目录策略由 [src/worker/security/runtime-roots.ts](./src/worker/security/runtime-roots.ts) 强制校验（上限 `16 KiB`、拒绝符号链接、禁止包含疑似凭据）：

- 仅允许顶层键 `agyAllowedRoots` 与 `sessionDomainRoots`。
- `agyAllowedRoots` 支持以下占位字段：
  - `seatBaseDirs`：席位根目录数组（按 `<baseDir>/<seat>` 解析）。
  - `perSeatRoots`：按席位显式指定的目录数组（设为 `[]` 可显式禁用该席位）。
  - `acpSessionsRoots` 与 `perSeatSessionIds`：按允许的会话 ID 计算 SHA-256 前 32 位哈希子目录，定位对应会话存储。
- **默认失败关闭**：拒绝文件系统根目录、用户主目录、临时目录及 `/Users`、`/home` 等宽泛路径；强制执行跨席位目录零重叠（`assertNoCrossSeatOverlap`，如 `.../qa` 与 `.../qa-2` 这类无包含关系的兄弟目录允许共存）。未配置 `runtime-config.json` 时，AGY 默认仅允许存在的 `~/.agent-homes/<seat>`，否则回退为 `[]`。

### `routes-conf` 状态

`routes-conf.ts` 为独立模块，当前**未接入主采集链路**。仅支持读取名为 `routes.conf` 的受限非敏感配置（`<seat>.route=<value>`、`*.route=<value>` 及通用 `<prefix>:<name>[*]=<value>`），遇疑似凭据、控制字符、未知前缀或冲突规则即拒绝且不回显原文；匹配结果标记为 `advisoryOnly: true`，不构成确定席位身份。

### Orca 升级后遇到 `SCHEMA_MISMATCH` 如何恢复

当 Orca 升级改变了本地库表结构时，对应适配器会抛出 `SCHEMA_MISMATCH`，`RecoveryGate` 会将该来源标记为 `incompatible` 并停止轮询，**不会**影响其他来源或清空已有历史事件。恢复步骤如下：

1. **确认来源变更**：仅在确认是预期中的 Orca 升级后操作。对于 `orchestration`，可运行 `npx tsx scripts/probe-schema.ts` 获取脱敏后的表名、列名与新的 64 位 `fingerprint`；其他来源请在本地核验表结构（切勿将私有 schema 或业务内容提交到公开仓库）。
2. **核对语义并更新 profile**：确认字段语义及游标前提仍成立后，更新 `<privateDir>/<source>-profile.json` 中的 `fingerprint`（及必要的表/列映射）。若无法确认语义变化，请保持该来源 `disabled`。
3. **自动恢复或重载**：`RecoveryGate` 会根据配置文件与目标文件的签名变化自动放行重试；如仍处于退避窗口，可在 Orca 中重新加载插件或重启对应采集源后观察状态恢复为 `ok`。

## 文档索引

| 文档 | 内容说明 |
| --- | --- |
| [docs/collaboration.md](./docs/collaboration.md) | 协作规范、模块领地分工、分支与 PR 评审流程 |
| [docs/source-support-matrix.md](./docs/source-support-matrix.md) | 各类只读数据源支持矩阵、游标前置条件与核验模板 |
| [docs/id-mapping-evidence.md](./docs/id-mapping-evidence.md) | 身份映射与证据分级原则及公开安全核验模板 |
| [docs/qa/phase1-acceptance-matrix.md](./docs/qa/phase1-acceptance-matrix.md) | Phase 1 验收矩阵、风险核查与契约对齐评估 |

## 许可证

详见 [LICENSE](./LICENSE)。
