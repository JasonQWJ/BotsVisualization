# BotsVisualization

面向 Orca 多席位 Bots 协作的**只读、零 Hook 可视化插件**（`seat-observer`）：提供主区宽画布四区指挥台、右侧精简态势栏、追加式三表事件仓、证据分级拓扑（依赖实线 / 消息脉冲 / 推断虚线）与局部时间轴回放。

> 协作规范、模块领地与 PR 流程见 [docs/collaboration.md](./docs/collaboration.md)。
> 数据源支持矩阵见 [docs/source-support-matrix.md](./docs/source-support-matrix.md)，身份映射与证据核验模板见 [docs/id-mapping-evidence.md](./docs/id-mapping-evidence.md)。

## 安全与只读边界

- **零新增 Hook**，不注册 `agent:launch`、`terminal:send`、`workspace:write` 或 `secrets:own`。
- **业务源数据只读**：仅向插件私有目录写入观测事件仓；不读取 Keychain、OAuth 或认证日志，不将共享系统 Keychain 当作席位身份。
- `trusted-worker` 拥有本机用户权限，manifest capability **不是**文件系统沙箱：实际依赖路径白名单、CLI 参数白名单与显式 profile 限制。

## 本地安装、构建与测试

要求 Node.js `>=22.13`（需支持 `node:sqlite`）：

```sh
npm ci
npm run typecheck
npm test
npm run build
# 生成干净的插件暂存目录 dist-plugin/（仅包含 orca-plugin.json 与生产 dist/）
npm run build -- --stage
# 以下会另建 dist-mock/，不覆盖生产 dist/
CHROMIUM_PATH=/path/to/chromium npm run test:ui
# 本地合成演示：
VITE_BUILD_MOCK=1 npm run dev
```

合成演示地址为 `http://127.0.0.1:5173/src/ui/editor/index.html?mock=1` 或 `/src/ui/panel/index.html?mock=1`。生产构建会将 fixture 解析为禁用模块，不包含测试数据。`dist/`、`dist-plugin/` 与 `dist-mock/` 均被 `.gitignore` 忽略。

## 真机核验清单（Orca >= 1.4.314）

1. 在目标机运行 `node scripts/build.mjs --stage`（或 `npm run build -- --stage`）生成仅含 `orca-plugin.json` 与 `dist/` 的干净暂存目录，再执行 `orca plugin validate dist-plugin`、`orca plugin inspect dist-plugin` 与 `orca plugin check dist-plugin` 验证清单、产物与静态检查；本地热加载可使用 `orca plugin dev watch dist-plugin`。
2. 验证 `ui: "html"` 面板、隔离的 `customEditors` Webview、`window.orca.plugin.request/on`、状态栏更新，以及手动打开 `.seatview` 锚点文件的宽画布交互（无 `workspace:write` 时不自动创建或打开文件）。
3. 在经批准的副本与源上验证 `node:sqlite` 只读访问**真实活跃 WAL** 的并发安全性；禁止对源库执行 checkpoint 或使用 `immutable=1`。
4. 核验 `agent.status.changed` 事件字段（`state`、`sessionId`、`workspaceId`、`terminalId`、`receivedAt`）及其业务语义。
5. 核验真实私有 schema、源路径（如 ACP 模式会话库路径）、revision 唯一性与单调性、身份映射及覆盖缺口；未配置经批准的 profile 时来源保持 `disabled`。
6. 完成端到端身份样本对照、性能预算、P95 延迟与独立 QA 盲审后再推进后续里程碑。

## 配置与数据边界

私有目录：macOS `~/Library/Application Support/seat-observer/`（Linux `~/.local/share/seat-observer/`），包含 `events.db`、可能的 WAL/SHM 和容量暂停时的 `.open-gap.json`。目录默认 0700、DB 0600。删除、VACUUM 和日志裁剪不承诺安全擦除或清理系统备份。

- `orchestration-profile.json` 与 `session_domain-profile.json` 默认不存在。`npx tsx scripts/probe-schema.ts` 只读取固定 Orca orchestration 库并打印表名/列名/指纹，运行前需确认路径和敏感性；其他库需先人工批准，勿发布私有 schema 或业务内容。
- Profile JSON 必填 `fingerprint`（probe 输出的 64 位哈希）、`table`、`idColumn`、`revisionColumn`；orchestration 另需 `stateColumn`。可按已验证语义选择 `projectColumn`、`botColumn`、`sessionColumn`、`itemColumn`、`taskColumn`、`dispatchColumn`、`seatColumn`。**仅在来源字段本身确证含义时配置**。若来源明确包含 task 到 task 依赖或消息关系，可分别指定 `dependencyFromTaskColumn` + `dependencyToTaskColumn`、`messageFromTaskColumn` + `messageToTaskColumn`。没有证据不产生关系；同一任务 ID 跨项目歧义时不画确定连线。
- 分页使用 `(revision,id)`。必须事先证实组合键唯一、排序与数据类型稳定，且所有新增/更新的 revision 全局单调前进；任何历史游标之后的低 revision 更新无法被此方法发现。若不能证明，保持 disabled；重用 key、逆序或删除也需另行设计安全采集，不得宣称完整。
- Session profile 需 `sessionColumn`，可选 `botColumn` / `projectColumn`。AGY 分别用 `agy-worker-a-profile.json` … `agy-scout-profile.json`；每个包含 `file` 绝对路径、`modelColumn`、`inputColumn`、`outputColumn` 和以上通用字段，可选 `sessionColumn` / `cacheReadColumn` / `cacheWriteColumn` / `ttftColumn` / `durationColumn`。文件只允许解析到对应的 `~/.agent-homes/<seat>/` 内。若实际库在别处，不能放宽白名单猜测；先验证并修改代码及测试。`ttft`/`duration` 配置列的单位必须为毫秒，`inputIsUncached: true` 仅在已确定输入不含缓存时使用，否则缓存命中率保持未知。没有可信额度分母时，额度百分比始终为 null。
- `routes-conf.ts` 是独立、默认未接线的受限解析器，只接受非敏感的 `<seat>.route=值` 子集；遇疑似凭据或未知格式会停止且不输出内容。它不会自动将路由变成确定身份。文件实际格式尚未验证。
- 只显示映射出来的状态及关系；无法关联、冲突或推断的内容不能写成确定事实。六格 handoff 只显示已安全映射且已观测字段，目前没有真实业务六格 schema 适配器。来源不可用、采集陈旧和疑似停滞不等于离线。

## 当前工程限制与故障处理

- 默认每次快照最多从事件仓取最近 1,500 条，且强制 512 KiB 上限；过大时报错，**项目级服务端分页/重取未完成**。回放仅基于这个窗口内按观测时间保存的事件与仍保留的关联；截断、观察缺口、来源 schema 未覆盖、绑定变更/缺失都可能让历史不完整。不会生成缺口内事实，也不应把“没有缺口标记”理解为完整覆盖。暂不具备真正的完整历史回放或定期基线重建。
- 事件及 checkpoint 同事务写入并按 event_id 幂等。容量管理先删过期，再分批删最旧非 gap/baseline 事件，同事务写入缺口，仅对私有库 checkpoint/VACUUM；若空间不足不能 VACUUM，则继续限流/暂停。容量暂停有小型独立 marker 供重启后补记；若整个磁盘不可写或突然断电造成 marker 自身未持久化，不能保证覆盖记录。所有保留的 gap / baseline 本身也可能挤满上限。
- 当前接入的 host 事件没有可靠的全局空闲证明，因此 unknown 不等于 inactive，不能承诺会自动进入 30 秒空闲档；须真机验证后接入可靠空闲信号。采集器提供退避、最多两次 busy 短重试、熔断、内存/CPU 降频以及 30 秒心跳节流。同步 SQLite 或 VACUUM 调用无法由 JS 计时器硬中断；暂未实现日志增量 tailer、后台线程隔离、1 MiB/500 ms 物理硬限制及实际性能门禁。触发负载问题时停用对应 profile，而不是声称不会阻塞。
- 已实现的 AGY 数据为按请求更新去重的观测指标；真实字段、路由语义和账号共享情况仍需单独验证。当前仅支持每席位一个显式配置文件，不自动发现所有会话库。
- 席位聚合显示的是本窗口可证实的最低信息，不保证每条手工或未观测的任务都被采到；`Needs You` 未知席位不会默认为 0。回放与当前来源健康必须区分，当前健康不作为历史事实证明。
