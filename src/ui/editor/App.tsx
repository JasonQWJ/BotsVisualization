import React, { useEffect, useMemo, useState } from 'react';
import {
  ReactFlow,
  Background,
  Controls,
  MarkerType,
  type Node,
  type Edge,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { SEATS, type JsonValue, type SeatId } from '../../protocol';
import { project } from '../../worker/domain/projection';
import { useCockpit, connect } from '../store/cockpit-store';
import { zh } from '../locales/zh-CN';
import {
  buildSeatTelemetryMap,
  extractEventTelemetry,
  formatCompactTokens,
  formatMs,
  formatQuotaFraction,
  formatRatePct,
  formatTps,
} from '../telemetry';
import {
  buildEvidenceChain,
  buildGapIntervals,
  computeTimelineDomain,
  formatDuration,
  formatPayloadItems,
  formatPayloadValue,
  isGapEvent,
  resolveEventSeatLabels,
  resolveInspectorSubject,
  synthesizeUnloadedSeqGapEvents,
} from './evidence-model';

const EVENT_WINDOW_LIMIT = 400;

const eventLabels: Record<string, string> = {
  dispatch: '派发',
  needs_you: '需要你',
  failure: '失败',
  retry: '重试',
  done: '完成',
  qa_reject: '审核打回',
  gap: '采集缺口',
  agent_status: 'Agent 状态',
  state_observed: '状态快照',
  usage: '用量',
  session_observed: '会话观测',
};

const labels: Record<string, string> = {
  working: '执行中',
  waiting_human: '等待人',
  source_error: '来源异常',
  suspected_stall: '疑似停滞',
  blocked: '阻塞',
  done: '完成',
  idle: '空闲',
  unknown: '未知',
};

const edgeKindLabels: Record<string, string> = {
  dependency: '任务依赖',
  message: '消息流',
  inferred: '推断关系',
};

function isSeatId(value: string): value is SeatId {
  return (SEATS as readonly string[]).includes(value);
}

export function App() {
  const {
    snapshot,
    selected,
    setSelected,
    error,
    loadingMore,
    hasMoreEvents,
    pendingSeqHole,
    paginationSupported,
    paginationNotice,
    resetNotice,
    knownProjects,
    serverProjectId,
    refresh,
    loadMoreEvents,
    setServerProjectScope,
    dismissResetNotice,
  } = useCockpit();
  const [query, setQuery] = useState('');
  const [projectId, setProjectId] = useState('');
  const [manualProjectId, setManualProjectId] = useState('');
  const [state, setState] = useState('');
  const [confidence, setConfidence] = useState('');
  const [showInferred, setShowInferred] = useState(true);
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const [focusUnlinked, setFocusUnlinked] = useState(false);
  const [replayAt, setReplayAt] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [eventWindowExpanded, setEventWindowExpanded] = useState(false);

  useEffect(() => connect('editor'), []);

  const ordered = useMemo(
    () =>
      [...(snapshot?.events ?? [])].sort(
        (a, b) =>
          a.observed_at.localeCompare(b.observed_at) ||
          (a.seq ?? 0) - (b.seq ?? 0) ||
          a.event_id.localeCompare(b.event_id),
      ),
    [snapshot],
  );

  const seqBounds = useMemo(() => {
    let minSeq: number | null = null;
    let maxSeq: number | null = null;
    for (const event of ordered) {
      if (typeof event.seq === 'number' && Number.isSafeInteger(event.seq) && event.seq > 0) {
        if (minSeq === null || event.seq < minSeq) minSeq = event.seq;
        if (maxSeq === null || event.seq > maxSeq) maxSeq = event.seq;
      }
    }
    return { minSeq, maxSeq };
  }, [ordered]);

  const unloadedSeqGapEvents = useMemo(
    () =>
      synthesizeUnloadedSeqGapEvents(ordered, {
        isProjectScoped: Boolean(serverProjectId),
        pendingHole: pendingSeqHole,
      }),
    [ordered, serverProjectId, pendingSeqHole],
  );

  const timelineSourceEvents = useMemo(
    () => (unloadedSeqGapEvents.length > 0 ? [...ordered, ...unloadedSeqGapEvents] : ordered),
    [ordered, unloadedSeqGapEvents],
  );

  const domain = useMemo(
    () => computeTimelineDomain(timelineSourceEvents, snapshot?.generated_at, snapshot?.open_gaps),
    [timelineSourceEvents, snapshot?.generated_at, snapshot?.open_gaps],
  );
  const { start, end, stepTimes } = domain;
  const sliderMax = Math.max(end, start + 1);
  const sliderSpan = Math.max(sliderMax - start, 1);

  const gapIntervals = useMemo(
    () =>
      buildGapIntervals(
        timelineSourceEvents,
        start,
        sliderMax,
        snapshot?.open_gaps,
        snapshot?.generated_at,
      ),
    [timelineSourceEvents, start, sliderMax, snapshot?.open_gaps, snapshot?.generated_at],
  );
  const openGapCount = useMemo(
    () => gapIntervals.filter(g => g.isOpen).length,
    [gapIntervals],
  );

  useEffect(() => {
    if (!playing || replayAt === null) return;
    const timer = setInterval(
      () =>
        setReplayAt(t => {
          if (t === null) return null;
          const next = Math.min(end, t + 250 * speed);
          if (next >= end) setPlaying(false);
          return next;
        }),
      250,
    );
    return () => clearInterval(timer);
  }, [playing, replayAt === null, speed, end]);

  const atIso = useMemo(
    () =>
      replayAt === null
        ? (snapshot?.generated_at ?? new Date(end).toISOString())
        : new Date(replayAt).toISOString(),
    [replayAt, snapshot?.generated_at, end],
  );

  const view = useMemo(() => {
    if (!snapshot) return null;
    const sourceAt =
      replayAt === null
        ? snapshot.sources
        : snapshot.sources.map(s => ({
            ...s,
            state: 'unknown' as const,
            last_success_at: null,
            message: '历史来源健康不可重建',
          }));
    const projectionEvents =
      unloadedSeqGapEvents.length > 0
        ? [...snapshot.events, ...unloadedSeqGapEvents]
        : snapshot.events;
    const result = project(projectionEvents, snapshot.links ?? [], sourceAt, atIso, snapshot.version);
    return { ...result, mode: snapshot.mode };
  }, [snapshot, unloadedSeqGapEvents, replayAt, atIso]);

  const seatTelemetryMap = useMemo(
    () =>
      view
        ? buildSeatTelemetryMap({
            events: view.events,
            links: snapshot?.links ?? view.links ?? [],
            seats: view.seats,
            fallbackSeats: snapshot?.seats,
            atIso,
            isReplay: replayAt !== null,
          })
        : new Map(),
    [view, snapshot?.links, snapshot?.seats, atIso, replayAt],
  );

  const seatProjectsMap = useMemo(() => {
    const map = new Map<SeatId, string[]>();
    for (const n of view?.nodes ?? []) {
      if (n.seat && n.project_ids?.length) {
        map.set(n.seat, [...new Set(n.project_ids)].sort());
      }
    }
    return map;
  }, [view?.nodes]);

  const eventSeatLabels = useMemo(
    () =>
      resolveEventSeatLabels(
        ordered,
        snapshot?.links ?? view?.links ?? [],
        atIso,
        replayAt !== null,
      ),
    [ordered, snapshot?.links, view?.links, atIso, replayAt],
  );

  const projects = useMemo(
    () =>
      [
        ...new Set([
          ...knownProjects,
          ...(snapshot?.events ?? [])
            .map(e => e.entity_json.project_id)
            .filter((x): x is string => !!x),
        ]),
      ].sort(),
    [knownProjects, snapshot],
  );

  const visible = useMemo(() => {
    if (!view) return [];
    return view.nodes.filter(n => {
      const e = view.events.find(x => x.event_id === n.event_id);
      const seat = n.seat ? view.seats.find(s => s.id === n.seat) : undefined;
      if (projectId && n.project_id !== projectId && !n.project_ids?.includes(projectId))
        return false;
      if (
        n.kind !== 'project' &&
        ((n.project_id && collapsed.includes(n.project_id)) ||
          (n.project_ids?.length && n.project_ids.every(p => collapsed.includes(p))))
      )
        return false;
      if (state && (seat?.state ?? e?.payload_redacted.state ?? 'unknown') !== state) return false;
      if (confidence && (e?.confidence ?? 'unknown') !== confidence) return false;
      if (
        query &&
        !`${n.label} ${JSON.stringify(e?.entity_json ?? {})}`
          .toLowerCase()
          .includes(query.toLowerCase())
      )
        return false;
      return true;
    });
  }, [view, projectId, collapsed, state, confidence, query]);

  const nodes = useMemo<Node[]>(
    () =>
      visible.map(n => ({
        id: n.id,
        position: { x: n.x, y: n.y },
        data: { label: n.label },
        type: 'default',
      })),
    [visible],
  );

  const edges = useMemo<Edge[]>(() => {
    const ids = new Set(visible.map(n => n.id));
    return (view?.edges ?? [])
      .filter(
        e =>
          ids.has(e.from) &&
          ids.has(e.to) &&
          (showInferred || e.kind !== 'inferred') &&
          (!confidence || e.confidence === confidence),
      )
      .map(e => ({
        id: e.id,
        source: e.from,
        target: e.to,
        animated: e.kind === 'message',
        markerEnd: { type: MarkerType.ArrowClosed },
        style: {
          stroke:
            e.kind === 'message' ? '#45d6bf' : e.kind === 'inferred' ? '#e5aa51' : '#899bc1',
          strokeWidth: 2,
          strokeDasharray: e.kind === 'inferred' ? '5 5' : undefined,
        },
      }));
  }, [view, visible, showInferred, confidence]);

  const subject = useMemo(
    () =>
      resolveInspectorSubject({
        selected,
        view,
        ordered: timelineSourceEvents,
        gapIntervals,
        replayAt,
        snapshot,
        atIso,
      }),
    [selected, view, timelineSourceEvents, gapIntervals, replayAt, snapshot, atIso],
  );

  const {
    node,
    edge,
    found,
    evidence,
    activeGaps,
    primaryGap,
    secondaryActiveGaps,
    hasSubject,
    notOccurredYet,
    futureLabel,
    futureObservedAt,
  } = subject;
  const selectedSeat = node?.seat ? view?.seats.find(s => s.id === node.seat) : undefined;
  const activeGapIsOpen = activeGaps.some(g => g.isOpen);

  const resolvedEvidenceSeatId = useMemo<SeatId | null>(() => {
    if (selectedSeat) return selectedSeat.id;
    if (!evidence || primaryGap) return null;
    const label = eventSeatLabels.get(evidence.event_id);
    if (!label) return null;
    const normalized = label.replace(/ · 绑定$/, '');
    return isSeatId(normalized) ? normalized : null;
  }, [selectedSeat, evidence, primaryGap, eventSeatLabels]);

  const selectedEventTelemetry = useMemo(
    () => (evidence && !primaryGap ? extractEventTelemetry(evidence) : null),
    [evidence, primaryGap],
  );
  const selectedSeatTelemetry = resolvedEvidenceSeatId
    ? (seatTelemetryMap.get(resolvedEvidenceSeatId) ?? null)
    : null;
  const inspectorUsageTokens =
    selectedSeatTelemetry?.totalTokens ?? selectedSeat?.usage_tokens ?? null;

  const chain = useMemo(
    () =>
      hasSubject
        ? buildEvidenceChain({
            selected,
            evidence,
            node,
            edge,
            primaryGap,
            view,
            snapshot,
            atIso,
            isReplay: replayAt !== null,
            notOccurredYet,
            futureLabel,
            futureObservedAt,
          })
        : null,
    [
      hasSubject,
      selected,
      evidence,
      node,
      edge,
      primaryGap,
      view,
      snapshot,
      atIso,
      replayAt,
      notOccurredYet,
      futureLabel,
      futureObservedAt,
    ],
  );

  const entityItems = useMemo(
    () =>
      evidence
        ? formatPayloadItems(evidence.entity_json as Record<string, JsonValue>)
        : [],
    [evidence],
  );
  const payloadItems = useMemo(
    () => formatPayloadItems(evidence?.payload_redacted),
    [evidence],
  );

  const filteredOrderedEvents = useMemo(
    () =>
      projectId
        ? ordered.filter(e => e.entity_json.project_id === projectId || isGapEvent(e))
        : ordered,
    [ordered, projectId],
  );

  const displayedEvents = useMemo(() => {
    if (eventWindowExpanded || filteredOrderedEvents.length <= EVENT_WINDOW_LIMIT) {
      return filteredOrderedEvents;
    }
    const tailStart = filteredOrderedEvents.length - EVENT_WINDOW_LIMIT;
    return filteredOrderedEvents.filter(
      (e, idx) => idx >= tailStart || isGapEvent(e) || e.event_id === selected,
    );
  }, [filteredOrderedEvents, eventWindowExpanded, selected]);

  const playheadMs = replayAt ?? end;
  const playheadPct = Math.min(100, Math.max(0, ((playheadMs - start) / sliderSpan) * 100));

  const step = (direction: number) => {
    const current = replayAt ?? end;
    const next =
      direction < 0
        ? [...stepTimes].reverse().find(t => t < current)
        : stepTimes.find(t => t > current);
    setReplayAt(next ?? (direction < 0 ? start : end));
    setPlaying(false);
  };

  const bindingSummary = notOccurredYet
    ? '回放时刻尚未产生记录'
    : chain?.bindingStage.relatedLinks.length
      ? chain.bindingStage.relatedLinks
          .map(
            item =>
              `${item.link.from_type}:${item.link.from_id} → ${item.link.to_type}:${item.link.to_id}`,
          )
          .join('；')
      : primaryGap
        ? primaryGap.isOpen
          ? '进行中开放缺口（不绑定单一席位）'
          : '缺口覆盖记录（不绑定单一席位）'
        : '无已记录绑定';

  const freshnessText =
    replayAt !== null
      ? '历史回放时刻来源健康不可重建'
      : view?.sources.find(s => s.id === evidence?.source_instance)?.stale
        ? '已过期'
        : '未确认/见来源健康';

  const subjectTitle =
    node?.label ??
    (edge ? edgeKindLabels[edge.kind] : undefined) ??
    (found ? (eventLabels[found.type] ?? '其他事件') : undefined) ??
    (primaryGap ? primaryGap.badgeLabel : undefined) ??
    futureLabel ??
    selected ??
    '采集缺口';

  const showSizeHelper = Boolean(error && /512\s*KiB|snapshot_too_large/i.test(error));

  const telemetryDisplay = selectedEventTelemetry
    ? {
        heading: '当前事件遥测',
        model: selectedEventTelemetry.model ?? selectedSeatTelemetry?.model ?? null,
        inputTokens: selectedEventTelemetry.inputTokens,
        outputTokens: selectedEventTelemetry.outputTokens,
        cacheReadTokens: selectedEventTelemetry.cacheReadTokens,
        cacheHitRate: selectedEventTelemetry.cacheHitRate,
        ttftMs: selectedEventTelemetry.ttftMs,
        durationMs: selectedEventTelemetry.durationMs,
        tokensPerSec: selectedEventTelemetry.tokensPerSec,
        quotaFraction:
          selectedEventTelemetry.quotaFraction ?? selectedSeatTelemetry?.quotaFraction ?? null,
        sampleCount: selectedSeatTelemetry?.sampleCount ?? null,
      }
    : selectedSeatTelemetry
      ? {
          heading: `席位遥测汇总 (${selectedSeatTelemetry.seatId})`,
          model: selectedSeatTelemetry.model,
          inputTokens: selectedSeatTelemetry.inputTokens,
          outputTokens: selectedSeatTelemetry.outputTokens,
          cacheReadTokens: selectedSeatTelemetry.cacheReadTokens,
          cacheHitRate: selectedSeatTelemetry.cacheHitRate,
          ttftMs: selectedSeatTelemetry.ttftMs,
          durationMs: selectedSeatTelemetry.durationMs,
          tokensPerSec: selectedSeatTelemetry.tokensPerSec,
          quotaFraction: selectedSeatTelemetry.quotaFraction,
          sampleCount: selectedSeatTelemetry.sampleCount,
        }
      : null;

  return (
    <main className="app">
      <header>
        <div>
          <b>{zh.title}</b>
          <span className="sub"> / 六席位态势</span>
        </div>
        <div className="header-actions">
          {snapshot?.mode === 'mock' && <span className="mock">{zh.mock}</span>}{' '}
          <button type="button" onClick={() => void refresh()}>
            {zh.refresh}
          </button>
        </div>
      </header>
      {error && (
        <div role="alert" className="warning alert-bar">
          <span>{error}</span>
          {showSizeHelper && (
            <div className="scope-actions">
              <span>缩小服务端项目范围：</span>
              {knownProjects.map(pid => (
                <button
                  type="button"
                  key={pid}
                  className="page-btn"
                  onClick={() => void setServerProjectScope(pid)}
                >
                  仅加载项目 {pid}
                </button>
              ))}
              <form
                className="scope-form"
                onSubmit={e => {
                  e.preventDefault();
                  const trimmed = manualProjectId.trim();
                  if (trimmed) void setServerProjectScope(trimmed);
                }}
              >
                <input
                  className="scope-input"
                  aria-label="服务端项目范围"
                  placeholder="输入项目 ID"
                  value={manualProjectId}
                  onChange={e => setManualProjectId(e.target.value)}
                />
                <button type="submit" className="page-btn">
                  按项目加载
                </button>
              </form>
            </div>
          )}
        </div>
      )}
      {resetNotice && (
        <div role="status" className="reset-notice-banner">
          <span>{resetNotice}</span>
          <button type="button" className="banner-dismiss" onClick={dismissResetNotice}>
            知道了
          </button>
        </div>
      )}
      <div className="layout">
        <aside className="rail">
          <h2>团队席位</h2>
          {view?.seats.map(s => {
            const t = seatTelemetryMap.get(s.id);
            const seatProjects = seatProjectsMap.get(s.id) ?? [];
            const hasTelemetryLine = Boolean(
              t &&
                (t.model ||
                  t.inputTokens !== null ||
                  t.outputTokens !== null ||
                  t.cacheHitRate !== null ||
                  t.ttftMs !== null ||
                  t.tokensPerSec !== null),
            );
            return (
              <button
                type="button"
                className="seat"
                key={s.id}
                onClick={() => setSelected(view.nodes.find(n => n.seat === s.id)?.id ?? null)}
              >
                <span className="seat-top">
                  <strong>{s.id}</strong>
                  <small>{labels[s.state]}</small>
                </span>
                <span>
                  {s.role} · {s.sessions ?? '未知'} 会话
                </span>
                <span>
                  {s.needs_you !== null && s.needs_you > 0 && <em>需要你 {s.needs_you}</em>}{' '}
                  {s.qa_applicable && <i>QA {s.qa_round ?? '?'}/2</i>}
                </span>
                <span className="usage">
                  <span className="ring" />{' '}
                  {t?.totalTokens !== null && t?.totalTokens !== undefined
                    ? `${t.totalTokens.toLocaleString()} tokens`
                    : '用量 —'}{' '}
                  · 额度 {formatQuotaFraction(t?.quotaFraction ?? s.quota_fraction, 'short')}
                </span>
                {hasTelemetryLine && t && (
                  <span className="seat-telemetry">
                    {t.model && <span className="telemetry-model">{t.model}</span>}
                    {(t.inputTokens !== null || t.outputTokens !== null) && (
                      <span>
                        in {formatCompactTokens(t.inputTokens)} / out{' '}
                        {formatCompactTokens(t.outputTokens)}
                      </span>
                    )}
                    {t.cacheHitRate !== null && <span>缓存 {formatRatePct(t.cacheHitRate)}</span>}
                    {t.ttftMs !== null && <span>TTFT {formatMs(t.ttftMs)}</span>}
                    {t.tokensPerSec !== null && <span>{formatTps(t.tokensPerSec)}</span>}
                  </span>
                )}
                {seatProjects.length > 1 && (
                  <span className="seat-projects">跨项目: {seatProjects.join(', ')}</span>
                )}
              </button>
            );
          })}
        </aside>
        <section className="graph">
          <div className="section-head">
            <h2>{replayAt === null ? '实时拓扑' : '历史拓扑'}</h2>
            <span>
              ━ 依赖　<span className="mint">━ 消息</span>　<span className="gold">┄ 推断</span>
            </span>
          </div>
          <div className="filters">
            <input
              aria-label="搜索"
              placeholder="搜索节点或 ID"
              value={query}
              onChange={e => setQuery(e.target.value)}
            />
            <select
              aria-label="项目筛选"
              value={projectId}
              onChange={e => setProjectId(e.target.value)}
            >
              <option value="">全部项目</option>
              {projects.map(p => (
                <option key={p}>{p}</option>
              ))}
            </select>
            <select aria-label="状态筛选" value={state} onChange={e => setState(e.target.value)}>
              <option value="">全部状态</option>
              {Object.entries(labels).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
            <select
              aria-label="置信度筛选"
              value={confidence}
              onChange={e => setConfidence(e.target.value)}
            >
              <option value="">全部置信度</option>
              <option value="exact">精确</option>
              <option value="inferred">推断</option>
              <option value="unknown">未知</option>
            </select>
            <label>
              <input
                type="checkbox"
                checked={showInferred}
                onChange={e => setShowInferred(e.target.checked)}
              />
              显示推断边
            </label>
            <button type="button" onClick={() => setFocusUnlinked(!focusUnlinked)}>
              未关联 {view?.unlinked?.length ?? 0}
            </button>
            {serverProjectId && (
              <span className="scope-chip">
                服务端范围: {serverProjectId}
                <button
                  type="button"
                  className="link-jump"
                  onClick={() => void setServerProjectScope('')}
                >
                  恢复全局
                </button>
              </span>
            )}
          </div>
          <div className="filters">
            {projects.map(p => (
              <button
                type="button"
                key={p}
                onClick={() =>
                  setCollapsed(v => (v.includes(p) ? v.filter(x => x !== p) : [...v, p]))
                }
              >
                {collapsed.includes(p) ? '展开' : '折叠'}项目 {p}
              </button>
            ))}
          </div>
          {focusUnlinked && (
            <div className="unlinked">
              <b>未关联（不猜测席位）</b>
              {view?.unlinked?.length ? (
                view.unlinked.map((x, idx) => (
                  <button
                    type="button"
                    key={`${x.event_id}-${idx}`}
                    onClick={() => setSelected(x.event_id)}
                  >
                    {x.event_id.slice(0, 24)} · {x.reason}
                  </button>
                ))
              ) : (
                <span> 暂无</span>
              )}
            </div>
          )}
          <div className="flow">
            <ReactFlow
              nodes={nodes}
              edges={edges}
              fitView
              onNodeClick={(_, n) => setSelected(n.id)}
              onEdgeClick={(_, e) => setSelected(e.id)}
              nodesDraggable={false}
            >
              <Background />
              <Controls />
            </ReactFlow>
          </div>
        </section>
        <aside className="inspector">
          <h2>{zh.inspector}</h2>
          {activeGaps.length > 0 && secondaryActiveGaps.length > 0 && (
            <div className="active-gap-banner" role="status">
              <b>
                {secondaryActiveGaps.some(g => g.isOpen)
                  ? '当前时刻处于进行中开放缺口，数据持续缺失'
                  : '当前时刻处于采集缺口，状态可能不完整'}
              </b>
              {secondaryActiveGaps.map(g => (
                <div className="active-gap-item" key={g.event.event_id}>
                  <span>
                    {g.badgeLabel} · {g.fromIso.slice(11, 19)}–{g.toIso.slice(11, 19)}（
                    {formatDuration(g.durationMs)}）
                  </span>
                  <button
                    type="button"
                    className="link-jump"
                    onClick={() => setSelected(g.event.event_id)}
                  >
                    定位此缺口证据
                  </button>
                </div>
              ))}
            </div>
          )}
          {!hasSubject || !chain ? (
            <p>{zh.empty}</p>
          ) : (
            <>
              <h3>{subjectTitle}</h3>
              {notOccurredYet && (
                <div className="future-callout" role="status">
                  <b>所选对象在当前回放时刻尚未产生记录</b>
                  <p>
                    {futureObservedAt
                      ? `首次记录观测于 ${futureObservedAt}，晚于当前回放时刻 ${atIso}。`
                      : `截至回放时刻 ${atIso} 尚未观测到该对象记录。`}
                  </p>
                </div>
              )}
              {primaryGap && (
                <div className="gap-callout" role="status">
                  <b>
                    {primaryGap.isOpen
                      ? '进行中开放缺口 · 数据持续缺失（非空闲）'
                      : activeGaps.some(g => g.event.event_id === primaryGap.event.event_id)
                        ? '当前时刻处于采集缺口，状态可能不完整'
                        : '数据缺失 / 采集或保留缺口'}
                  </b>
                  <p>{primaryGap.detailLabel}</p>
                </div>
              )}
              <dl className="inspector-dl">
                <dt>状态</dt>
                <dd>
                  {notOccurredYet
                    ? '尚未产生记录（晚于当前回放时刻）'
                    : selectedSeat
                      ? labels[selectedSeat.state]
                      : primaryGap
                        ? primaryGap.isOpen
                          ? '开放态数据缺失（非空闲）'
                          : '数据缺失（非空闲）'
                        : formatPayloadValue(evidence?.payload_redacted.state)}
                </dd>
                <dt>置信度</dt>
                <dd>{notOccurredYet ? 'unknown' : (evidence?.confidence ?? edge?.confidence ?? 'unknown')}</dd>
                <dt>证据类型</dt>
                <dd>{evidence?.evidence_type ?? '—'}</dd>
                <dt>事件序号</dt>
                <dd>
                  {evidence
                    ? `事件 #${evidence.event_id} · seq ${evidence.seq ?? '未分配'} (${eventLabels[evidence.type] ?? evidence.type})`
                    : '无直接事件'}
                </dd>
                <dt>来源</dt>
                <dd>{evidence?.source ?? '—'}</dd>
                <dt>来源实例</dt>
                <dd>
                  {evidence
                    ? `${evidence.source_instance} · 版本 ${evidence.source_version ?? '未标记'}`
                    : '—'}
                </dd>
                <dt>来源时间</dt>
                <dd>{evidence?.source_time ?? '—'}</dd>
                <dt>观测时间</dt>
                <dd>{evidence?.observed_at ?? '—'}</dd>
                <dt>来源键</dt>
                <dd>{evidence?.source_key ?? '—'}</dd>
                <dt>新鲜度</dt>
                <dd>{freshnessText}</dd>
                <dt>QA 轮次</dt>
                <dd>
                  {selectedSeat?.qa_applicable ? `${selectedSeat.qa_round ?? '?'}/2` : '不适用/—'}
                </dd>
                <dt>用量</dt>
                <dd>
                  {inspectorUsageTokens !== null ? inspectorUsageTokens.toLocaleString() : '—'}
                </dd>
                {selectedSeat && (
                  <>
                    <dt>额度</dt>
                    <dd>
                      {formatQuotaFraction(
                        selectedSeatTelemetry?.quotaFraction ?? selectedSeat.quota_fraction,
                        'full',
                      )}
                    </dd>
                  </>
                )}
                {primaryGap && (
                  <>
                    <dt>缺口区间</dt>
                    <dd>
                      {primaryGap.fromIso} →{' '}
                      {primaryGap.isOpen ? `${primaryGap.toIso}（持续中）` : primaryGap.toIso}（
                      {formatDuration(primaryGap.durationMs)}）
                    </dd>
                    <dt>缺口原因</dt>
                    <dd>
                      {primaryGap.badgeLabel}
                      {primaryGap.seqRange ? ` · ${primaryGap.seqRange}` : ''}
                    </dd>
                  </>
                )}
                <dt>关联证据</dt>
                <dd>{bindingSummary}</dd>
              </dl>

              {telemetryDisplay && (
                <section className="telemetry-panel" aria-label={zh.telemetry}>
                  <h3>{zh.telemetry}</h3>
                  <p className="chain-subtitle">
                    {telemetryDisplay.heading}
                    {telemetryDisplay.sampleCount !== null && telemetryDisplay.sampleCount > 0
                      ? ` · ${telemetryDisplay.sampleCount} 条遥测记录`
                      : ''}
                  </p>
                  <dl className="telemetry-grid">
                    <dt>模型</dt>
                    <dd>{telemetryDisplay.model ?? '—'}</dd>
                    <dt>输入 tokens</dt>
                    <dd>
                      {telemetryDisplay.inputTokens !== null
                        ? telemetryDisplay.inputTokens.toLocaleString()
                        : '—'}
                    </dd>
                    <dt>输出 tokens</dt>
                    <dd>
                      {telemetryDisplay.outputTokens !== null
                        ? telemetryDisplay.outputTokens.toLocaleString()
                        : '—'}
                    </dd>
                    <dt>缓存读取</dt>
                    <dd>
                      {telemetryDisplay.cacheReadTokens !== null
                        ? telemetryDisplay.cacheReadTokens.toLocaleString()
                        : '—'}
                    </dd>
                    <dt>缓存命中率</dt>
                    <dd>{formatRatePct(telemetryDisplay.cacheHitRate)}</dd>
                    <dt>首字延迟</dt>
                    <dd>{formatMs(telemetryDisplay.ttftMs)}</dd>
                    <dt>耗时</dt>
                    <dd>{formatMs(telemetryDisplay.durationMs)}</dd>
                    <dt>吞吐速率</dt>
                    <dd>{formatTps(telemetryDisplay.tokensPerSec)}</dd>
                    <dt>额度占比</dt>
                    <dd>{formatQuotaFraction(telemetryDisplay.quotaFraction, 'full')}</dd>
                  </dl>
                </section>
              )}

              <section className="evidence-chain" aria-label="关联证据链">
                <h3>关联证据链</h3>
                <p className="chain-subtitle">来源 → 绑定 → 置信度 → 冲突原因</p>
                <ol className="chain-list">
                  <li className="chain-step chain-source">
                    <div className="chain-head">
                      <span>1. 来源</span>
                      <small>{chain.sourceStage.evidenceTypeLabel}</small>
                    </div>
                    <p>{chain.sourceStage.summary}</p>
                    <p className="chain-meta">
                      {chain.sourceStage.eventMeta} · {chain.sourceStage.versionLabel}
                    </p>
                    <p className="chain-meta">{chain.sourceStage.healthLabel}</p>
                  </li>

                  <li className="chain-step chain-binding">
                    <div className="chain-head">
                      <span>2. 绑定</span>
                      <small>{chain.bindingStage.summaryText}</small>
                    </div>
                    <p>{chain.bindingStage.seatPath}</p>
                    {chain.bindingStage.entityTags.length > 0 && (
                      <div className="tag-row">
                        {chain.bindingStage.entityTags.map(tag => (
                          <span className="entity-tag" key={tag}>
                            {tag}
                          </span>
                        ))}
                      </div>
                    )}
                    {chain.bindingStage.relatedLinks.length > 0 && (
                      <ul className="link-list">
                        {chain.bindingStage.relatedLinks.map(item => (
                          <li
                            key={item.link.link_id}
                            className={`link-item${item.rejectedIdentity ? ' link-rejected' : ''}${!item.activeAtReplay ? ' link-inactive' : ''}`}
                          >
                            <div className="link-route">
                              {item.link.from_type}:{item.link.from_id} → {item.link.to_type}:
                              {item.link.to_id}
                            </div>
                            <div className="link-meta">
                              <span>{item.relationLabel}</span>
                              <span>{item.confidenceLabel}</span>
                              {item.rejectedIdentity && <span>已排除（共享凭据）</span>}
                              {!item.activeAtReplay && <span>回放时刻未生效/已失效</span>}
                            </div>
                            <div className="link-meta">
                              <span>
                                有效期: {item.link.valid_from} ~ {item.link.valid_to ?? '当前'}
                              </span>
                              {item.link.evidence_ref && (
                                <button
                                  type="button"
                                  className="link-jump"
                                  onClick={() => setSelected(item.link.evidence_ref!)}
                                >
                                  证据 #{item.link.evidence_ref}
                                </button>
                              )}
                            </div>
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>

                  <li
                    className={`chain-step chain-confidence${chain.confidenceStage.isUncertain ? ' is-uncertain' : ' is-exact'}`}
                  >
                    <div className="chain-head">
                      <span>3. 置信度</span>
                      <small>{chain.confidenceStage.badgeLabel}</small>
                    </div>
                    <p>{chain.confidenceStage.basisText}</p>
                  </li>

                  <li className={`chain-step chain-conflict sev-${chain.conflictStage.severity}`}>
                    <div className="chain-head">
                      <span>4. 冲突与未关联原因</span>
                      <small>{chain.conflictStage.headline}</small>
                    </div>
                    <ul className="reason-list">
                      {chain.conflictStage.reasons.map((reason, idx) => (
                        <li key={idx}>{reason}</li>
                      ))}
                    </ul>
                    {chain.conflictStage.rejectedCredentialNote && (
                      <p className="chain-meta">{chain.conflictStage.rejectedCredentialNote}</p>
                    )}
                  </li>
                </ol>
              </section>

              <h3>实体标识（entity_json）</h3>
              {entityItems.length > 0 ? (
                <dl className="payload-grid">
                  {entityItems.map(item => (
                    <React.Fragment key={item.key}>
                      <dt>{item.key}</dt>
                      <dd>{item.value}</dd>
                    </React.Fragment>
                  ))}
                </dl>
              ) : (
                <p className="hint">{evidence ? '无实体标识' : '—'}</p>
              )}

              <h3>已验证 handoff 字段</h3>
              {payloadItems.length > 0 ? (
                <dl className="payload-grid payload-scroll">
                  {payloadItems.map(item => (
                    <React.Fragment key={item.key}>
                      <dt>{item.key}</dt>
                      <dd>{item.value}</dd>
                    </React.Fragment>
                  ))}
                </dl>
              ) : (
                <p className="hint">{evidence ? '无载荷字段' : '—'}</p>
              )}

              {edge?.kind === 'inferred' && (
                <p className="warning">此关系为推断，并非确定因果。</p>
              )}
            </>
          )}
          <h3>来源健康（当前）</h3>
          {replayAt !== null && (
            <p className="hint">注：以下为当前实时来源健康，不作为历史回放时刻的事实证明。</p>
          )}
          {snapshot?.sources.map(s => (
            <p key={s.id} className="source-health-line">
              {s.id}：{s.message}
              {s.stale ? ' · 已过期' : ''}
            </p>
          ))}
        </aside>
      </div>
      <section className="timeline">
        <div className="section-head">
          <h2>事件与覆盖</h2>
          <span>按观测时间回放；截断窗口与缺口内不保证完整</span>
        </div>
        <div className="pagination-bar" aria-label="分页与事件窗口">
          <span className="page-status">
            已加载 {ordered.length} 条事件
            {seqBounds.minSeq !== null && seqBounds.maxSeq !== null
              ? ` · seq ${seqBounds.minSeq}..${seqBounds.maxSeq}`
              : ''}
            {projectId ? ` · 项目筛选显示 ${filteredOrderedEvents.length} 条` : ''}
            {unloadedSeqGapEvents.length > 0 ? ` · 待补齐断层 ${unloadedSeqGapEvents.length} 处` : ''}
            {openGapCount > 0 ? ` · 进行中缺口 ${openGapCount} 处` : ''}
          </span>
          <div className="page-actions">
            {filteredOrderedEvents.length > EVENT_WINDOW_LIMIT && (
              <button
                type="button"
                className="page-btn"
                onClick={() => setEventWindowExpanded(v => !v)}
              >
                {eventWindowExpanded
                  ? `收起为最新 ${EVENT_WINDOW_LIMIT} 条`
                  : `展开全部 ${filteredOrderedEvents.length} 条`}
              </button>
            )}
            <button
              type="button"
              className="page-btn"
              data-testid="events-load-more"
              disabled={loadingMore || !paginationSupported}
              aria-disabled={loadingMore || !paginationSupported ? 'true' : undefined}
              onClick={() => void loadMoreEvents()}
            >
              {loadingMore
                ? zh.loadingMore
                : !paginationSupported
                  ? '仅快照模式'
                  : hasMoreEvents
                    ? zh.loadMore
                    : '检查增量事件'}
            </button>
          </div>
          {paginationNotice && <span className="page-notice">{paginationNotice}</span>}
        </div>
        <div className="replay-controls">
          <div className="replay-buttons">
            <button
              type="button"
              onClick={() => {
                setReplayAt(null);
                setPlaying(false);
              }}
            >
              LIVE
            </button>
            <button
              type="button"
              onClick={() => {
                if (replayAt === null) setReplayAt(start);
                setPlaying(v => !v);
              }}
            >
              {playing ? '暂停' : '播放'}
            </button>
            <button type="button" onClick={() => step(-1)}>
              上一步
            </button>
            <button type="button" onClick={() => step(1)}>
              下一步
            </button>
            <select
              aria-label="回放速度"
              value={speed}
              onChange={e => setSpeed(Number(e.target.value))}
            >
              <option value={1}>1×</option>
              <option value={10}>10×</option>
              <option value={100}>100×</option>
            </select>
          </div>
          <div className="scrubber-stack">
            <input
              className="scrubber-input"
              aria-label="回放时间"
              type="range"
              min={start}
              max={sliderMax}
              value={playheadMs}
              aria-valuetext={replayAt === null ? 'LIVE' : new Date(replayAt).toISOString()}
              style={{ '--slider-progress': `${playheadPct.toFixed(3)}%` } as React.CSSProperties}
              onChange={e => {
                setPlaying(false);
                setReplayAt(Number(e.target.value));
              }}
            />
            <div className="gap-band" aria-label="采集缺口带">
              <span
                className="gap-playhead"
                aria-hidden="true"
                style={{ left: `${playheadPct.toFixed(3)}%` }}
              />
              {gapIntervals.length > 0 ? (
                gapIntervals.map(g => {
                  const isActive =
                    selected === g.event.event_id ||
                    activeGaps.some(a => a.event.event_id === g.event.event_id);
                  const widthExpr = `max(${g.widthPct.toFixed(4)}%, 24px)`;
                  const leftExpr = `min(${g.leftPct.toFixed(4)}%, calc(100% - ${widthExpr}))`;
                  const rangeText = g.isPointFallback
                    ? g.fromIso.slice(11, 19)
                    : `${g.fromIso.slice(11, 19)}–${g.toIso.slice(11, 19)} (${formatDuration(g.durationMs)})`;
                  const bandLabel = g.isOpen
                    ? `${g.badgeLabel} · ${rangeText}（非空闲）`
                    : `数据缺失 · ${g.badgeLabel} · ${rangeText}`;
                  return (
                    <button
                      type="button"
                      key={g.event.event_id}
                      data-testid={`gap-band-${g.event.event_id}`}
                      data-gap-category={g.category}
                      data-gap-open={g.isOpen ? 'true' : 'false'}
                      data-from={g.fromIso}
                      data-to={g.toIso}
                      aria-pressed={selected === g.event.event_id}
                      className={`gap gap-${g.category}${g.isOpen ? ' gap-open' : ''}${isActive ? ' gap-active' : ''}`}
                      style={{ width: widthExpr, left: leftExpr }}
                      title={`${g.badgeLabel} | 起: ${g.fromIso} → 止: ${g.toIso} (${formatDuration(g.durationMs)}) — 数据缺失，非空闲`}
                      onClick={() => {
                        setPlaying(false);
                        setReplayAt(g.fromMs);
                        setSelected(g.event.event_id);
                      }}
                    >
                      <span className="gap-band-text">{bandLabel}</span>
                    </button>
                  );
                })
              ) : (
                <span className="gap-empty">未记录缺口 ≠ 覆盖完整（不代表期间席位空闲）</span>
              )}
            </div>
            <div className="scrubber-caption">
              <span>{new Date(start).toISOString().slice(11, 19)}</span>
              <span>斜纹带 = 数据缺失 / 采集或保留缺口（严禁视为空闲或无活动）</span>
              <span>{new Date(end).toISOString().slice(11, 19)}</span>
            </div>
          </div>
          <div className="replay-readout">
            <span>{replayAt === null ? 'LIVE' : new Date(replayAt).toISOString()}</span>
            {activeGaps.length > 0 && (
              <span
                className={`gap-now-pill${activeGapIsOpen ? ' gap-now-open' : ''}`}
                role="status"
              >
                {activeGapIsOpen
                  ? '进行中开放缺口 · 状态可能不完整（非空闲）'
                  : '当前时刻处于采集缺口，状态可能不完整'}
              </span>
            )}
          </div>
        </div>
        <div className="event-list">
          {displayedEvents.map(e => (
            <button
              type="button"
              key={e.event_id}
              className={isGapEvent(e) ? 'event gap' : 'event'}
              onClick={() => {
                setPlaying(false);
                setReplayAt(Date.parse(e.observed_at));
                setSelected(e.event_id);
              }}
            >
              <time>{e.source_time?.slice(11, 19) ?? '时间未知'}</time>
              <b>{eventLabels[e.type] ?? '其他事件'}</b>
              <span>{eventSeatLabels.get(e.event_id) ?? e.entity_json.agy_seat ?? '未关联'}</span>
            </button>
          ))}
        </div>
      </section>
    </main>
  );
}
