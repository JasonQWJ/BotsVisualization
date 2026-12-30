import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { JsonValue, SeatId } from '../../protocol';
import { project } from '../../worker/domain/projection';
import { useCockpit, connect, notifyEditorDocumentReady } from '../store/cockpit-store';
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
  SEAT_STAGE_GROUPS,
  buildAttentionItems,
  buildDisplaySnapshot,
  buildMilestones,
  buildPanoramaConnectors,
  buildProjectModels,
  buildProjectNameMap,
  buildRecentHandoffs,
  buildRoleCardModels,
  cleanHumanNodeLabel,
  cleanHumanText,
  classifyTimelineKind,
  computeConnectedPath,
  formatClockTime,
  formatClockTimeWithSeconds,
  formatLocalDateTime,
  formatSeatStatus,
  getSeatMeta,
  isExternalWaitingEvent,
  isHumanNeedsYouEvent,
  type PanoramaConnector,
} from '../human-display';
import {
  buildEvidenceChain,
  buildGapIntervals,
  computeTimelineDomain,
  formatDuration,
  formatPayloadItems,
  isGapEvent,
  resolveInspectorSubject,
  synthesizeUnloadedSeqGapEvents,
  type GapInterval,
} from './evidence-model';

const GAP_INLINE_LABEL_MIN_WIDTH_PCT = 13;

type CanvasViewMode = 'panorama' | 'projects';
type DrawerTabMode = 'overview' | 'evidence';

interface MeasuredConnector {
  connector: PanoramaConnector;
  d: string;
  pulseX: number;
  pulseY: number;
}

function gapHumanSummary(gap: GapInterval): string {
  const timeRange = gap.isPointFallback
    ? formatClockTime(gap.fromIso) || '该时刻'
    : `${formatClockTime(gap.fromIso)}–${formatClockTime(gap.toIso)}`;
  if (gap.isOpen) {
    return `${timeRange} 采集覆盖仍在恢复中；该段内不判断团队状态，不视为空闲。`;
  }
  switch (gap.category) {
    case 'retention':
      return `${timeRange} 历史记录已超过保留窗口；该段内不判断团队状态。`;
    case 'capacity':
      return `${timeRange} 采集触发容量保护暂停；该段内不判断团队状态。`;
    case 'collector':
      return `${timeRange} 采集覆盖不完整；该段内不判断团队状态，不视为空闲。`;
    default:
      return `${timeRange} 该时段覆盖不完整；不将缺口视为空闲或无活动。`;
  }
}

function gapHumanTitle(gap: GapInterval): string {
  if (gap.isOpen) return '持续中的覆盖缺口';
  switch (gap.category) {
    case 'retention':
      return '历史保留裁剪';
    case 'capacity':
      return '容量保护暂停';
    case 'collector':
      return '采集覆盖不完整';
    default:
      return '覆盖缺口';
  }
}

function Avatar({
  mark,
  tone,
  size = 'md',
}: {
  mark: string;
  tone: string;
  size?: 'sm' | 'md';
}) {
  return (
    <span className={`avatar ${tone}${size === 'sm' ? ' avatar-sm' : ''}`} aria-hidden="true">
      {mark}
    </span>
  );
}

export function App() {
  const {
    snapshot,
    selected,
    setSelected,
    error,
    refreshing,
    lastRefreshedAt,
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
    jumpToBot,
    sendToBot,
  } = useCockpit();

  const [viewMode, setViewMode] = useState<CanvasViewMode>('panorama');
  const [projectFilterSeat, setProjectFilterSeat] = useState<SeatId | null>(null);
  const [expandedParallelSeats, setExpandedParallelSeats] = useState<SeatId[]>([]);
  const [showInferred, setShowInferred] = useState(true);
  const [hoveredSeat, setHoveredSeat] = useState<SeatId | null>(null);
  const [hoveredConnectorId, setHoveredConnectorId] = useState<string | null>(null);
  const [hoveredGap, setHoveredGap] = useState<GapInterval | null>(null);
  const [manualProjectId, setManualProjectId] = useState('');
  const [replayAt, setReplayAt] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [drawerTab, setDrawerTab] = useState<DrawerTabMode>('overview');
  const [measuredPaths, setMeasuredPaths] = useState<MeasuredConnector[]>([]);
  const [liveClockMs, setLiveClockMs] = useState<number>(() => Date.now());
  const [actionBusy, setActionBusy] = useState<'jump' | 'send' | null>(null);
  const [actionFeedback, setActionFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [actionDraft, setActionDraft] = useState('');
  const [replyOpenId, setReplyOpenId] = useState<string | null>(null);
  const [asideReplyDraft, setAsideReplyDraft] = useState('');
  const [asideFeedback, setAsideFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const canvasBodyRef = useRef<HTMLDivElement | null>(null);
  const cardRefs = useRef<Map<SeatId, HTMLElement>>(new Map());
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const pressedOutsideRef = useRef(false);
  const prevSelectedRef = useRef<string | null>(null);
  const pendingDrawerTabRef = useRef<DrawerTabMode | null>(null);
  const drawerTabRefs = useRef<Record<DrawerTabMode, HTMLButtonElement | null>>({
    overview: null,
    evidence: null,
  });
  const viewTabRefs = useRef<Record<CanvasViewMode, HTMLButtonElement | null>>({
    panorama: null,
    projects: null,
  });
  const milestoneListRef = useRef<HTMLDivElement | null>(null);
  const didInitialMilestoneScrollRef = useRef(false);

  // Notify Orca custom editor host immediately on mount (zero 5s document warning).
  useEffect(() => {
    notifyEditorDocumentReady();
    connect('editor');
  }, []);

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

  const activeReplayGaps = useMemo(
    () =>
      replayAt === null
        ? []
        : gapIntervals.filter(g => replayAt >= g.fromMs && replayAt <= g.toMs),
    [gapIntervals, replayAt],
  );
  const inReplayGap = replayAt !== null && activeReplayGaps.length > 0;

  useEffect(() => {
    if (!playing || replayAt === null) return;
    const stepMs = Math.max(250, Math.round(sliderSpan / 120));
    const timer = setInterval(
      () =>
        setReplayAt(t => {
          if (t === null) return null;
          const next = Math.min(end, t + stepMs * speed);
          if (next >= end) {
            setPlaying(false);
            return null;
          }
          return next;
        }),
      220,
    );
    return () => clearInterval(timer);
  }, [playing, replayAt === null, speed, end, sliderSpan]);

  const isReplay = replayAt !== null;
  useEffect(() => {
    if (isReplay) return;
    setLiveClockMs(Date.now());
    const timer = setInterval(() => setLiveClockMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [isReplay]);

  const atIso = useMemo(
    () =>
      replayAt === null
        ? (snapshot?.generated_at ?? new Date(end).toISOString())
        : new Date(replayAt).toISOString(),
    [replayAt, snapshot?.generated_at, end],
  );

  const displayView = useMemo(() => {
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
    const projected = project(
      projectionEvents,
      snapshot.links ?? [],
      sourceAt,
      atIso,
      snapshot.version,
    );
    return buildDisplaySnapshot(projected, snapshot, atIso, isReplay);
  }, [snapshot, unloadedSeqGapEvents, replayAt, atIso, isReplay]);

  const effectiveLinks = snapshot?.links ?? displayView?.links ?? [];

  const seatTelemetryMap = useMemo(
    () =>
      displayView
        ? buildSeatTelemetryMap({
            events: displayView.events,
            links: effectiveLinks,
            seats: displayView.seats,
            fallbackSeats: isReplay ? undefined : snapshot?.seats,
            atIso,
            isReplay,
          })
        : new Map(),
    [displayView, effectiveLinks, snapshot?.seats, atIso, isReplay],
  );

  const roleModels = useMemo(
    () =>
      displayView
        ? buildRoleCardModels({
            view: displayView,
            links: effectiveLinks,
            telemetryMap: seatTelemetryMap,
            atIso,
            isReplay,
            inReplayGap,
            nowMs: isReplay ? undefined : liveClockMs,
          })
        : [],
    [displayView, effectiveLinks, seatTelemetryMap, atIso, isReplay, inReplayGap, liveClockMs],
  );

  const roleById = useMemo(
    () => new Map(roleModels.map(r => [r.id, r])),
    [roleModels],
  );

  const allProjects = useMemo(
    () =>
      displayView
        ? buildProjectModels({
            view: displayView,
            roleModels,
            links: effectiveLinks,
            atIso,
            isReplay,
            inReplayGap,
          })
        : [],
    [displayView, roleModels, effectiveLinks, atIso, isReplay, inReplayGap],
  );

  const filteredProjects = useMemo(
    () =>
      projectFilterSeat
        ? allProjects.filter(p => p.members.some(m => m.seatId === projectFilterSeat))
        : allProjects,
    [allProjects, projectFilterSeat],
  );

  const projectNameMap = useMemo(
    () => (displayView ? buildProjectNameMap(displayView, isReplay) : new Map<string, string>()),
    [displayView, isReplay],
  );

  const connectors = useMemo(
    () =>
      displayView
        ? buildPanoramaConnectors({
            view: displayView,
            links: effectiveLinks,
            atIso,
            showInferred,
            inReplayGap,
          })
        : [],
    [displayView, effectiveLinks, atIso, showInferred, inReplayGap],
  );

  const connectedPath = useMemo(
    () => computeConnectedPath(connectors, hoveredSeat, hoveredConnectorId),
    [connectors, hoveredSeat, hoveredConnectorId],
  );
  const hasHighlight = Boolean(hoveredSeat || hoveredConnectorId);

  const attentionItems = useMemo(
    () =>
      displayView
        ? buildAttentionItems({
            roleModels,
            view: displayView,
            links: effectiveLinks,
            atIso,
            inReplayGap,
            isReplay,
          })
        : [],
    [displayView, roleModels, effectiveLinks, atIso, inReplayGap],
  );

  const recentHandoffs = useMemo(
    () =>
      displayView
        ? buildRecentHandoffs({
            view: displayView,
            links: effectiveLinks,
            connectors,
            atIso,
            inReplayGap,
          })
        : [],
    [displayView, effectiveLinks, connectors, atIso, inReplayGap],
  );

  const milestones = useMemo(
    () =>
      buildMilestones({
        orderedEvents: ordered,
        links: effectiveLinks,
        startMs: start,
        endMs: sliderMax,
        atIso,
      }),
    [ordered, effectiveLinks, start, sliderMax, atIso],
  );

  const workingMembersCount = useMemo(
    () => roleModels.filter(r => r.primaryBucket === 'working').length,
    [roleModels],
  );

  const activityBuckets = useMemo(() => {
    if (isReplay || inReplayGap || !Array.isArray(displayView?.activity_buckets)) {
      return [];
    }
    return displayView.activity_buckets
      .filter(n => typeof n === 'number' && Number.isFinite(n) && n >= 0)
      .map(n => Math.floor(n));
  }, [displayView?.activity_buckets, isReplay, inReplayGap]);

  const activityMax = useMemo(
    () => activityBuckets.reduce((m, v) => (v > m ? v : m), 0),
    [activityBuckets],
  );
  const activityTotal = useMemo(
    () => activityBuckets.reduce((sum, v) => sum + v, 0),
    [activityBuckets],
  );
  const latestNonZeroBucketIdx = useMemo(() => {
    for (let i = activityBuckets.length - 1; i >= 0; i--) {
      if (activityBuckets[i] > 0) return i;
    }
    return activityBuckets.length - 1;
  }, [activityBuckets]);

  // Measure card positions and build smooth SVG Bézier connectors.
  const measureConnectors = useCallback(() => {
    const body = canvasBodyRef.current;
    if (!body || viewMode !== 'panorama' || connectors.length === 0) {
      setMeasuredPaths([]);
      return;
    }
    const box = body.getBoundingClientRect();
    if (
      box.width < 420 ||
      (typeof window !== 'undefined' && window.matchMedia('(max-width: 719px)').matches)
    ) {
      setMeasuredPaths([]);
      return;
    }

    const next: MeasuredConnector[] = [];
    for (const conn of connectors) {
      const fromEl = cardRefs.current.get(conn.fromSeat);
      const toEl = cardRefs.current.get(conn.toSeat);
      if (!fromEl || !toEl) continue;
      const a = fromEl.getBoundingClientRect();
      const b = toEl.getBoundingClientRect();
      const fromStage = getSeatMeta(conn.fromSeat).stage;
      const toStage = getSeatMeta(conn.toSeat).stage;

      let d: string;
      let pulseX: number;
      let pulseY: number;

      if (fromStage === toStage) {
        // Same-column connector (e.g., assistant -> coordinator)
        const sx = a.left - box.left + a.width / 2;
        const sy = a.bottom - box.top - 1;
        const tx = b.left - box.left + b.width / 2;
        const ty = b.top - box.top + 1;
        d = `M ${sx.toFixed(1)} ${sy.toFixed(1)} C ${sx.toFixed(1)} ${(sy + 8).toFixed(1)}, ${tx.toFixed(1)} ${(ty - 8).toFixed(1)}, ${tx.toFixed(1)} ${ty.toFixed(1)}`;
        pulseX = (sx + tx) / 2;
        pulseY = (sy + ty) / 2;
      } else {
        const leftToRight = fromStage < toStage;
        const sx = leftToRight ? a.right - box.left - 1 : a.left - box.left + 1;
        const sy = a.top - box.top + a.height / 2;
        const tx = leftToRight ? b.left - box.left + 1 : b.right - box.left - 1;
        const ty = b.top - box.top + b.height / 2;
        const span = Math.abs(tx - sx);
        if (Math.abs(toStage - fromStage) >= 2) {
          // Cross-stage arc clears intermediate column cards cleanly.
          const lift = Math.min(a.top, b.top) - box.top - 14;
          const cp1x = sx + (leftToRight ? 24 : -24);
          const cp2x = tx + (leftToRight ? -24 : 24);
          d = `M ${sx.toFixed(1)} ${sy.toFixed(1)} C ${cp1x.toFixed(1)} ${lift.toFixed(1)}, ${cp2x.toFixed(1)} ${lift.toFixed(1)}, ${tx.toFixed(1)} ${ty.toFixed(1)}`;
          pulseX = (sx + tx) / 2;
          pulseY = (sy + ty) / 2 * 0.25 + lift * 0.75;
        } else {
          const dx = Math.max(10, Math.min(span * 0.46, 42)) * (leftToRight ? 1 : -1);
          d = `M ${sx.toFixed(1)} ${sy.toFixed(1)} C ${(sx + dx).toFixed(1)} ${sy.toFixed(1)}, ${(tx - dx).toFixed(1)} ${ty.toFixed(1)}, ${tx.toFixed(1)} ${ty.toFixed(1)}`;
          pulseX = 0.125 * sx + 0.375 * (sx + dx) + 0.375 * (tx - dx) + 0.125 * tx;
          pulseY = (sy + ty) / 2;
        }
      }
      next.push({ connector: conn, d, pulseX, pulseY });
    }
    setMeasuredPaths(next);
  }, [connectors, viewMode]);

  useLayoutEffect(() => {
    const raf = requestAnimationFrame(measureConnectors);
    return () => cancelAnimationFrame(raf);
  }, [measureConnectors, expandedParallelSeats, roleModels, snapshot]);

  useEffect(() => {
    const body = canvasBodyRef.current;
    if (!body) return;
    const onResize = () => requestAnimationFrame(measureConnectors);
    window.addEventListener('resize', onResize);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(onResize);
      ro.observe(body);
    }
    return () => {
      window.removeEventListener('resize', onResize);
      ro?.disconnect();
    };
  }, [measureConnectors]);

  // Native <dialog> open/close lifecycle synced to `selected`.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const wasSelected = prevSelectedRef.current;
    prevSelectedRef.current = selected;
    const requestedTab = pendingDrawerTabRef.current;
    pendingDrawerTabRef.current = null;

    if (selected !== null) {
      if (requestedTab !== null) {
        setDrawerTab(requestedTab);
      } else if (wasSelected === null) {
        // Reset to human-readable overview tab when newly opening drawer from closed state.
        setDrawerTab('overview');
      }
      if (!dialog.open) {
        try {
          dialog.showModal();
        } catch {
          dialog.setAttribute('open', '');
        }
      }
    } else {
      if (dialog.open) {
        dialog.close();
      }
      setDrawerTab('overview');
    }
  }, [selected]);

  const openSelection = useCallback(
    (id: string, initialTab?: DrawerTabMode) => {
      if (initialTab) {
        if (id !== selected) {
          pendingDrawerTabRef.current = initialTab;
        }
        setDrawerTab(initialTab);
      } else {
        pendingDrawerTabRef.current = null;
        if (selected === null) {
          setDrawerTab('overview');
        }
      }
      setSelected(id);
    },
    [selected, setSelected],
  );

  // Inspector / Drawer subject & 4-stage evidence chain
  const subject = useMemo(
    () =>
      resolveInspectorSubject({
        selected,
        view: displayView,
        ordered: timelineSourceEvents,
        gapIntervals,
        replayAt,
        snapshot,
        atIso,
      }),
    [selected, displayView, timelineSourceEvents, gapIntervals, replayAt, snapshot, atIso],
  );

  const {
    node,
    edge,
    found,
    evidence,
    activeGaps,
    primaryGap,
    hasSubject,
    notOccurredYet,
    futureLabel,
    futureObservedAt,
  } = subject;

  const selectedSeatId = useMemo<SeatId | null>(() => {
    if (node?.seat) return node.seat;
    if (selected && selected.startsWith('seat:')) {
      const candidate = selected.slice(5);
      if (roleById.has(candidate as SeatId)) return candidate as SeatId;
    }
    if (evidence && !primaryGap && evidence.entity_json.agy_seat) {
      return evidence.entity_json.agy_seat;
    }
    return null;
  }, [node, selected, evidence, primaryGap, roleById]);

  const selectedRole = selectedSeatId ? (roleById.get(selectedSeatId) ?? null) : null;
  const drawerActionSeat = selectedRole?.id ?? null;
  const drawerActionSessionId =
    (typeof subject.found?.entity_json?.session_id === 'string'
      ? subject.found.entity_json.session_id
      : typeof subject.evidence?.entity_json?.session_id === 'string'
        ? subject.evidence.entity_json.session_id
        : null) ?? null;
  const drawerActionBotId =
    (typeof subject.found?.entity_json?.bot_id === 'string'
      ? subject.found.entity_json.bot_id
      : typeof subject.evidence?.entity_json?.bot_id === 'string'
        ? subject.evidence.entity_json.bot_id
        : null) ?? null;
  const drawerActionItemId =
    (typeof subject.found?.entity_json?.item_id === 'string'
      ? subject.found.entity_json.item_id
      : typeof subject.evidence?.entity_json?.item_id === 'string'
        ? subject.evidence.entity_json.item_id
        : null) ?? null;

  useEffect(() => {
    setActionFeedback(null);
    setActionDraft('');
  }, [selected]);

  const handleQuickJump = useCallback(
    async (seatId: SeatId, sessionId?: string | null, botId?: string | null) => {
      if (actionBusy) return;
      setActionBusy('jump');
      try {
        const res = await jumpToBot({
          seat: seatId,
          ...(sessionId ? { session_id: sessionId } : {}),
          ...(botId ? { bot_id: botId } : {}),
        });
        setAsideFeedback({ ok: res.ok, text: res.reason });
      } finally {
        setActionBusy(null);
      }
    },
    [actionBusy, jumpToBot],
  );

  const handleDrawerJump = useCallback(async () => {
    if (!drawerActionSeat || actionBusy) return;
    setActionBusy('jump');
    setActionFeedback(null);
    try {
      const res = await jumpToBot({
        seat: drawerActionSeat,
        ...(drawerActionSessionId ? { session_id: drawerActionSessionId } : {}),
        ...(drawerActionBotId ? { bot_id: drawerActionBotId } : {}),
      });
      setActionFeedback({ ok: res.ok, text: res.reason });
    } finally {
      setActionBusy(null);
    }
  }, [drawerActionSeat, drawerActionSessionId, drawerActionBotId, actionBusy, jumpToBot]);

  const handleDrawerSend = useCallback(async () => {
    const body = actionDraft.trim();
    if (!drawerActionSeat || !body || actionBusy) return;
    setActionBusy('send');
    setActionFeedback(null);
    try {
      const res = await sendToBot({
        seat: drawerActionSeat,
        message: body,
        ...(drawerActionSessionId ? { session_id: drawerActionSessionId } : {}),
        ...(drawerActionBotId ? { bot_id: drawerActionBotId } : {}),
        ...(drawerActionItemId ? { item_id: drawerActionItemId } : {}),
      });
      setActionFeedback({ ok: res.ok, text: res.reason });
      if (res.ok) setActionDraft('');
    } finally {
      setActionBusy(null);
    }
  }, [
    drawerActionSeat,
    drawerActionSessionId,
    drawerActionBotId,
    drawerActionItemId,
    actionDraft,
    actionBusy,
    sendToBot,
  ]);

  const handleAsideReply = useCallback(
    async (item: { seatId: SeatId; id: string }) => {
      const body = asideReplyDraft.trim();
      if (!body || actionBusy) return;
      setActionBusy('send');
      setAsideFeedback(null);
      try {
        const res = await sendToBot({
          seat: item.seatId,
          message: body,
        });
        setAsideFeedback({ ok: res.ok, text: res.reason });
        if (res.ok) {
          setAsideReplyDraft('');
          setReplyOpenId(null);
        }
      } finally {
        setActionBusy(null);
      }
    },
    [asideReplyDraft, actionBusy, sendToBot],
  );
  const selectedSeatTelemetry = selectedSeatId ? (seatTelemetryMap.get(selectedSeatId) ?? null) : null;
  const selectedEventTelemetry = useMemo(
    () => (evidence && !primaryGap ? extractEventTelemetry(evidence) : null),
    [evidence, primaryGap],
  );

  const selectedConnector = useMemo(
    () =>
      selected
        ? (connectors.find(c => c.id === selected || c.selectId === selected) ?? null)
        : null,
    [connectors, selected],
  );

  const chain = useMemo(
    () =>
      hasSubject
        ? buildEvidenceChain({
            selected,
            evidence,
            node,
            edge,
            primaryGap,
            view: displayView,
            snapshot,
            atIso,
            isReplay,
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
      displayView,
      snapshot,
      atIso,
      isReplay,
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

  const drawerContent = useMemo(() => {
    if (primaryGap) {
      return {
        eyebrow: primaryGap.isOpen ? '覆盖状态 · 进行中' : '覆盖状态',
        title: gapHumanTitle(primaryGap),
        lead: gapHumanSummary(primaryGap),
        body: '该时间段内的活动未获完整采集覆盖，不能将缺口视为团队空闲、已完成或无进展。',
        projectText: null as string | null,
        statusText: primaryGap.isOpen ? '持续缺口' : '覆盖缺口',
        qaText: null as string | null,
        timeText: primaryGap.isPointFallback
          ? formatClockTime(primaryGap.fromIso)
          : `${formatClockTime(primaryGap.fromIso)}–${formatClockTime(primaryGap.toIso)}（${formatDuration(primaryGap.durationMs)}）`,
      };
    }
    if (selectedConnector) {
      const inferred = selectedConnector.kind === 'inferred';
      return {
        eyebrow: inferred ? '推断关联' : selectedConnector.kind === 'message' ? '已观测交接' : '已观测依赖',
        title: selectedConnector.title,
        lead: inReplayGap
          ? '这段时间采集覆盖不完整，不判断该协作关联的当前状态。'
          : selectedConnector.summary,
        body: inferred
          ? '当前仅代表存在关联线索，尚未证实为直接交接；可在「技术证据」中核验原始绑定与置信度。'
          : selectedConnector.kind === 'message'
            ? '基于已观测事件记录确认的角色交接关系。'
            : '基于已观测任务依赖关系确认的协作连接。',
        projectText: null as string | null,
        statusText: inferred ? '推断关联' : '精确证据',
        qaText: null as string | null,
        timeText: selectedConnector.timeLabel || null,
      };
    }
    if (
      selectedRole &&
      (node?.kind === 'seat' || selected === selectedRole.selectId || selected?.startsWith('seat:'))
    ) {
      return {
        eyebrow: '团队角色',
        title: `${selectedRole.meta.roleName} · ${selectedRole.id}`,
        lead:
          inReplayGap
            ? '当前回放时刻覆盖不足，以下仅保留最后已知上下文。'
            : selectedRole.summary ?? selectedRole.secondaryNote ?? selectedRole.meta.roleSub,
        body: selectedRole.recentCompletedTitle ?? selectedRole.taskTitle,
        projectText: selectedRole.projectLabel,
        statusText: selectedRole.primaryStatusLabel,
        qaText:
          selectedRole.qaApplicable && selectedRole.qaRound !== null
            ? `QA 第 ${selectedRole.qaRound} / 2 轮`
            : null,
        timeText: isReplay ? `回放 ${formatClockTime(atIso)}` : formatClockTime(atIso),
      };
    }
    if (notOccurredYet) {
      return {
        eyebrow: '回放时刻提示',
        title: '该记录在当前时刻尚未产生',
        lead: '当前回放游标早于这条记录的观测时间，无法提前展示未来状态。',
        body: '将时间轴向后拖动或点击 LIVE 查看后续进展。',
        projectText: null as string | null,
        statusText: '尚未发生',
        qaText: null as string | null,
        timeText: futureObservedAt ? `首次出现于 ${formatClockTime(futureObservedAt)}` : null,
      };
    }
    if (evidence) {
      const kind = classifyTimelineKind(evidence);
      const kindEyebrow: Record<string, string> = {
        assignment: '任务分派',
        handoff: '协作交接',
        decision: '待你决定',
        qa_feedback: 'QA 反馈',
        blocked: '推进受阻',
        completed: '阶段完成',
        gap: '覆盖缺口',
        other: '观测记录',
      };
      const pid = evidence.entity_json.project_id ?? node?.project_id;
      const pName =
        cleanHumanText(evidence.project_name, 48) ??
        cleanHumanText(node?.project_name, 48) ??
        (pid ? projectNameMap.get(pid) ?? '未命名项目' : null);
      const rawTitle =
        cleanHumanText(evidence.task_title, 60) ??
        cleanHumanText(node?.task_title, 60) ??
        (node?.kind === 'task' ? cleanHumanNodeLabel(node.label, 'task') : null) ??
        cleanHumanText(evidence.event_label, 48) ??
        selectedRole?.taskTitle ??
        kindEyebrow[kind] ??
        '进度记录';
      const isExtWait = isExternalWaitingEvent(evidence);
      const isHumanNeed = isHumanNeedsYouEvent(evidence);
      const rawState = evidence.payload_redacted?.state;
      const statusText = selectedRole
        ? selectedRole.statusLabel
        : isExtWait
          ? '等待中'
          : isHumanNeed || rawState === 'waiting_human' || kind === 'decision'
            ? '等待你'
            : rawState === 'blocked' || kind === 'blocked'
              ? '受阻'
              : rawState === 'done' || kind === 'completed'
                ? '已完成'
                : formatSeatStatus(selectedSeatId ?? 'worker-a', 'working', inReplayGap).label;

      return {
        eyebrow: isExtWait ? '等待中' : isHumanNeed ? '待你决定' : (kindEyebrow[kind] ?? '观测记录'),
        title: rawTitle,
        lead:
          cleanHumanText(evidence.summary, 140) ??
          cleanHumanText(node?.summary, 140) ??
          selectedRole?.summary ??
          '已记录此条协作状态变化，完整原始字段与关联链可在「技术证据」查看。',
        body: selectedRole
          ? `${selectedRole.meta.roleName} · ${rawTitle}`
          : rawTitle,
        projectText: pName,
        statusText,
        qaText:
          selectedRole?.qaApplicable && selectedRole.qaRound !== null
            ? `QA 第 ${selectedRole.qaRound} / 2 轮`
            : null,
        timeText: formatClockTime(evidence.source_time ?? evidence.observed_at),
      };
    }
    return {
      eyebrow: '详情',
      title: selectedRole ? `${selectedRole.meta.roleName}` : '未归属记录',
      lead: '该记录暂未关联到特定角色或项目，可在「技术证据」查看原始信息。',
      body: '暂无更多人类可读摘要。',
      projectText: null as string | null,
      statusText: '待核验',
      qaText: null as string | null,
      timeText: null as string | null,
    };
  }, [
    primaryGap,
    selectedConnector,
    selectedRole,
    node,
    selected,
    notOccurredYet,
    futureObservedAt,
    evidence,
    projectNameMap,
    selectedSeatId,
    inReplayGap,
    isReplay,
    atIso,
  ]);

  const overviewTelemetry = useMemo(() => {
    if (isReplay || primaryGap || selectedConnector) return null;
    const t = selectedSeatTelemetry;
    if (t && t.hasDetailedTelemetry) {
      return {
        heading: t.fromUsageToday && t.windowDate ? `今日用量 · ${t.windowDate}` : '今日用量',
        model: t.model,
        inputTokens: t.inputTokens,
        outputTokens: t.outputTokens,
        cacheReadTokens: t.cacheReadTokens,
        cacheHitRate: t.cacheHitRate,
        ttftMs: t.ttftMs,
        speedTps: t.tokensPerSec,
        requests: t.requests,
        quotaFraction: t.quotaFraction,
      };
    }
    if (selectedEventTelemetry) {
      return {
        heading: '遥测记录',
        model: selectedEventTelemetry.model,
        inputTokens: selectedEventTelemetry.inputTokens,
        outputTokens: selectedEventTelemetry.outputTokens,
        cacheReadTokens: selectedEventTelemetry.cacheReadTokens,
        cacheHitRate: selectedEventTelemetry.cacheHitRate,
        ttftMs: selectedEventTelemetry.ttftMs,
        speedTps: selectedEventTelemetry.tokensPerSec,
        requests: null,
        quotaFraction: selectedEventTelemetry.quotaFraction,
      };
    }
    return null;
  }, [isReplay, primaryGap, selectedConnector, selectedSeatTelemetry, selectedEventTelemetry]);

  const playheadMs = replayAt ?? end;
  const playheadPct = Math.min(100, Math.max(0, ((playheadMs - start) / sliderSpan) * 100));
  const showSizeHelper = Boolean(error && /512\s*KiB|snapshot_too_large/i.test(error));

  const latestHandoff = recentHandoffs[0] ?? null;
  const unlinkedCount = displayView?.unlinked?.length ?? 0;

  const scrollMilestonesToLatest = useCallback(() => {
    const el = milestoneListRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, []);

  useLayoutEffect(() => {
    if (!didInitialMilestoneScrollRef.current && milestones.length > 0) {
      didInitialMilestoneScrollRef.current = true;
      scrollMilestonesToLatest();
      const raf = requestAnimationFrame(scrollMilestonesToLatest);
      return () => cancelAnimationFrame(raf);
    }
  }, [milestones.length, scrollMilestonesToLatest]);

  useEffect(() => {
    if (expandedParallelSeats.length === 0) return;
    const onPointerDown = (e: PointerEvent) => {
      if (
        !(e.target instanceof Element) ||
        (!e.target.closest('[data-testid^="parallel-list-"]') &&
          !e.target.closest('[data-testid^="parallel-badge-"]'))
      ) {
        setExpandedParallelSeats([]);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !dialogRef.current?.open) {
        e.preventDefault();
        const activeSeat = expandedParallelSeats[0];
        setExpandedParallelSeats([]);
        if (activeSeat) {
          document
            .querySelector<HTMLButtonElement>(`[data-testid="parallel-badge-${activeSeat}"]`)
            ?.focus();
        }
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [expandedParallelSeats]);

  const toggleParallelExpand = (seatId: SeatId) => {
    setExpandedParallelSeats(prev => (prev.includes(seatId) ? [] : [seatId]));
  };

  const jumpToProjectsForSeat = (seatId: SeatId) => {
    setExpandedParallelSeats([]);
    setProjectFilterSeat(seatId);
    setViewMode('projects');
  };

  const stepMilestone = (direction: -1 | 1) => {
    setPlaying(false);
    const currentMs = replayAt ?? end;
    if (milestones.length > 0) {
      const target =
        direction < 0
          ? [...milestones].reverse().find(m => m.timeMs < currentMs)
          : milestones.find(m => m.timeMs > currentMs);
      if (target) {
        setReplayAt(target.timeMs >= end ? null : target.timeMs);
        return;
      }
    }
    const fallback =
      direction < 0
        ? [...stepTimes].reverse().find(t => t < currentMs)
        : stepTimes.find(t => t > currentMs);
    if (fallback === undefined) {
      setReplayAt(direction < 0 ? start : null);
    } else {
      setReplayAt(fallback >= end ? null : fallback);
    }
  };

  const handleViewTabKeyDown = (e: React.KeyboardEvent, tab: CanvasViewMode) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const next: CanvasViewMode = tab === 'panorama' ? 'projects' : 'panorama';
      if (next === 'projects') setExpandedParallelSeats([]);
      setViewMode(next);
      viewTabRefs.current[next]?.focus();
    }
  };

  const handleDrawerTabKeyDown = (e: React.KeyboardEvent, tab: DrawerTabMode) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const next: DrawerTabMode = tab === 'overview' ? 'evidence' : 'overview';
      setDrawerTab(next);
      drawerTabRefs.current[next]?.focus();
    }
  };

  const handleBackdropPointerDown = (e: React.PointerEvent<HTMLDialogElement>) => {
    const sheet = sheetRef.current;
    if (!sheet) {
      pressedOutsideRef.current = false;
      return;
    }
    const r = sheet.getBoundingClientRect();
    pressedOutsideRef.current =
      e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };

  const handleBackdropPointerUp = (e: React.PointerEvent<HTMLDialogElement>) => {
    if (!pressedOutsideRef.current) return;
    pressedOutsideRef.current = false;
    const sheet = sheetRef.current;
    if (!sheet) return;
    const r = sheet.getBoundingClientRect();
    const outside =
      e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    if (outside) setSelected(null);
  };

  const activeCoverageHint = hoveredGap
    ? gapHumanSummary(hoveredGap)
    : inReplayGap
      ? gapHumanSummary(activeReplayGaps[0])
      : !isReplay && openGapCount > 0
        ? `当前有 ${openGapCount} 处持续中的覆盖缺口；点击时间轴斜纹段可核验详情（非空闲）。`
        : '';

  const freshnessText = isReplay
    ? '历史回放时刻来源健康不可重建'
    : displayView?.sources.find(s => s.id === evidence?.source_instance)?.stale
      ? '已过期'
      : '见来源健康';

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
        ? '全局覆盖缺口（不绑定单一席位）'
        : '无已记录绑定';

  return (
    <div className="app">
      <header className="topbar" data-testid="cockpit-header">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <svg width="17" height="17" viewBox="0 0 20 20" fill="none">
              <path
                d="M3 13.5c2.5 0 2.5-7 5-7s2.5 7 5 7 2.5-7 4-7"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
              />
            </svg>
          </span>
          <span>Orca</span>
          <span className="brand-sep" aria-hidden="true">/</span>
          <span className="muted">{zh.title}</span>
        </div>
        <div className="top-actions">
          {snapshot?.mode === 'mock' && <span className="demo-label">{zh.mock}</span>}
          {serverProjectId && (
            <span className="scope-chip">
              <span>{projectNameMap.get(serverProjectId) ?? '当前项目范围'}</span>
              <button
                type="button"
                className="scope-clear-btn"
                onClick={() => void setServerProjectScope('')}
              >
                恢复全部
              </button>
            </span>
          )}
          {lastRefreshedAt ? (
            <span className="refresh-updated-at" data-testid="cockpit-last-updated">
              已更新 {formatClockTimeWithSeconds(lastRefreshedAt)}
            </span>
          ) : snapshot?.generated_at ? (
            <span className="refresh-updated-at" data-testid="cockpit-last-updated">
              已更新 {formatClockTime(snapshot.generated_at)}
            </span>
          ) : null}
          <button
            type="button"
            className="top-button"
            data-testid="cockpit-refresh"
            disabled={refreshing}
            aria-busy={refreshing || undefined}
            onClick={() => void refresh()}
          >
            {refreshing && <span className="refresh-spinner" aria-hidden="true" />}
            <span>{refreshing ? zh.refreshing : zh.refresh}</span>
          </button>
        </div>
      </header>

      {error && (
        <div role="alert" className="top-notice top-notice-error">
          <span>{showSizeHelper ? '当前数据体积超出单次快照上限，请按项目范围加载。' : '数据读取失败，请检查 Orca 连接后重试。'}</span>
          {showSizeHelper && (
            <div className="scope-actions">
              {knownProjects.map(pid => (
                <button
                  type="button"
                  key={pid}
                  className="subtle-btn"
                  onClick={() => void setServerProjectScope(pid)}
                >
                  {projectNameMap.get(pid) ?? '未命名项目'}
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
                  aria-label="指定项目范围"
                  placeholder="输入项目标识"
                  value={manualProjectId}
                  onChange={e => setManualProjectId(e.target.value)}
                />
                <button type="submit" className="subtle-btn">
                  加载
                </button>
              </form>
            </div>
          )}
        </div>
      )}

      {resetNotice && (
        <div role="status" className="top-notice top-notice-muted">
          <span>{resetNotice}</span>
          <button type="button" className="subtle-btn" onClick={dismissResetNotice}>
            知道了
          </button>
        </div>
      )}

      <main className="main">
        <div className="intro">
          <div>
            <p className="eyebrow">TEAM OVERVIEW · 六席位协作</p>
            <h1>团队此刻在推进什么</h1>
            <p className="intro-sub">
              {inReplayGap
                ? '以下为缺口前的最后已知记录；该时段覆盖不完整，状态暂不判断。'
                : '并行任务、待你决定的事，以及刚刚发生的交接。'}
            </p>
          </div>
          <div className="intro-right" data-testid="cockpit-live-indicator">
            <span className={`live-dot${inReplayGap ? ' is-gap' : isReplay ? ' is-replay' : ''}`} aria-hidden="true" />
            <b>{inReplayGap ? '回放 · 覆盖不足' : isReplay ? '历史回放' : '实时视角'}</b>
            <br />
            <span className="clock-time">{formatClockTime(atIso) || '等待同步'}</span>
          </div>
        </div>

        <section className="overview" aria-label="团队摘要" data-testid="overview-metrics">
          <div
            className={`metric${workingMembersCount > 0 && !isReplay && !inReplayGap ? ' is-live-working' : ''}`}
            data-testid="metric-active"
          >
            <div className="metric-icon tone-green" aria-hidden="true">↗</div>
            <div className="metric-text">
              <div className="metric-title metric-title-row">
                <span>正在推进</span>
                {workingMembersCount > 0 && !isReplay && !inReplayGap && (
                  <span className="kpi-live-badge" data-testid="kpi-live-badge">
                    <i aria-hidden="true" />
                    实时
                  </span>
                )}
              </div>
              <div className="metric-value">
                {inReplayGap ? (
                  <>
                    暂不判断 <span>采集覆盖不完整</span>
                  </>
                ) : workingMembersCount > 0 ? (
                  <>
                    {workingMembersCount} 位工作中{' '}
                    <span>{allProjects.length > 0 ? `跨 ${allProjects.length} 个项目` : '实时观测中'}</span>
                  </>
                ) : (
                  <>
                    0 位工作中 <span>暂无进行中任务</span>
                  </>
                )}
              </div>
            </div>
            {activityBuckets.length > 0 && (
              <div
                className="kpi-sparkline"
                data-testid="metric-activity-sparkline"
                role="img"
                aria-label={`近 ${activityBuckets.length} 个时段活跃计数，共 ${activityTotal} 次`}
                title={`近 ${activityBuckets.length} 个时段实测活跃计数`}
              >
                {activityBuckets.map((count, idx) => {
                  const pct =
                    count === 0 || activityMax === 0
                      ? 14
                      : Math.max(22, Math.round((count / activityMax) * 100));
                  const isZero = count === 0;
                  const isLatest = idx === latestNonZeroBucketIdx && !isZero;
                  return (
                    <span
                      key={idx}
                      className={`kpi-spark-bar${isZero ? ' is-zero' : ''}${isLatest ? ' is-latest' : ''}`}
                      style={{ height: `${pct}%` }}
                    />
                  );
                })}
              </div>
            )}
          </div>

          <button
            type="button"
            className="metric metric-interactive"
            data-testid="metric-needs-you"
            disabled={inReplayGap || attentionItems.length === 0}
            onClick={() => {
              if (attentionItems[0]) setSelected(attentionItems[0].selectId);
            }}
          >
            <div className="metric-icon tone-amber" aria-hidden="true">◇</div>
            <div className="metric-text">
              <div className="metric-title">需要你</div>
              <div className="metric-value">
                {inReplayGap ? (
                  <>
                    暂不判断 <span>覆盖不足</span>
                  </>
                ) : attentionItems.length > 0 ? (
                  <>
                    {attentionItems.length} 项待处理 <span>等待确认或解阻</span>
                  </>
                ) : (
                  <>
                    0 项待定 <span>无需人工介入</span>
                  </>
                )}
              </div>
            </div>
          </button>

          <button
            type="button"
            className="metric metric-interactive"
            data-testid="metric-handoff"
            disabled={inReplayGap || !latestHandoff}
            onClick={() => {
              if (latestHandoff) setSelected(latestHandoff.selectId);
            }}
          >
            <div className="metric-icon tone-green" aria-hidden="true">⇄</div>
            <div className="metric-text">
              <div className="metric-title">最近一次交接</div>
              <div className="metric-value">
                {inReplayGap ? (
                  <>
                    暂不判断 <span>覆盖不足</span>
                  </>
                ) : latestHandoff ? (
                  latestHandoff.fromSeat &&
                  latestHandoff.toSeat &&
                  latestHandoff.fromSeat !== latestHandoff.toSeat &&
                  latestHandoff.fromLabel !== latestHandoff.toLabel ? (
                    <>
                      {latestHandoff.fromLabel} → {latestHandoff.toLabel}{' '}
                      {latestHandoff.timeLabel && <span>{latestHandoff.timeLabel}</span>}
                    </>
                  ) : (
                    <>
                      {latestHandoff.fromLabel} · {latestHandoff.title}{' '}
                      {latestHandoff.timeLabel && <span>{latestHandoff.timeLabel}</span>}
                    </>
                  )
                ) : (
                  <>
                    暂无交接 <span>当前观测窗口</span>
                  </>
                )}
              </div>
            </div>
          </button>
        </section>

        <div className="content-grid">
          <section
            className={`surface canvas-surface${expandedParallelSeats.length > 0 ? ' has-open-popover' : ''}`}
            aria-labelledby="canvas-title"
          >
            <div className="canvas-head">
              <div className="canvas-title" id="canvas-title">
                <span>{viewMode === 'panorama' ? '协作全景' : '按项目推进'}</span>
                <small>
                  {viewMode === 'panorama'
                    ? '6 个角色 · 按协作关系组织'
                    : `${filteredProjects.length} 个项目 · 任务与参与角色`}
                </small>
              </div>
              <div className="segmented" role="tablist" aria-label="切换视图">
                <button
                  ref={el => {
                    viewTabRefs.current.panorama = el;
                  }}
                  type="button"
                  role="tab"
                  data-testid="view-tab-panorama"
                  aria-selected={viewMode === 'panorama'}
                  tabIndex={viewMode === 'panorama' ? 0 : -1}
                  onClick={() => setViewMode('panorama')}
                  onKeyDown={e => handleViewTabKeyDown(e, 'panorama')}
                >
                  协作全景
                </button>
                <button
                  ref={el => {
                    viewTabRefs.current.projects = el;
                  }}
                  type="button"
                  role="tab"
                  data-testid="view-tab-projects"
                  aria-selected={viewMode === 'projects'}
                  tabIndex={viewMode === 'projects' ? 0 : -1}
                  onClick={() => {
                    setExpandedParallelSeats([]);
                    setViewMode('projects');
                  }}
                  onKeyDown={e => handleViewTabKeyDown(e, 'projects')}
                >
                  按项目推进
                </button>
              </div>
            </div>

            <div className="canvas-body" ref={canvasBodyRef}>
              {viewMode === 'panorama' ? (
                <div className="canvas-view-fill" data-testid="panorama-canvas">
                  <div className="stage-grid">
                    {SEAT_STAGE_GROUPS.map(group => (
                      <div
                        key={group.stage}
                        className={`stage${group.seats.some(id => expandedParallelSeats.includes(id)) ? ' has-open-popover' : ''}`}
                        data-testid={`panorama-stage-${group.stage}`}
                      >
                        <div className="stage-label">
                          <b>{group.code}</b> {group.title}
                        </div>
                        <div className="stack">
                          {group.seats.map(seatId => {
                            const r = roleById.get(seatId);
                            if (!r) return null;
                            const isExpanded = expandedParallelSeats.includes(r.id);
                            const isHighlighted = hasHighlight && connectedPath.activeSeatIds.has(r.id);
                            const isDimmed = hasHighlight && !connectedPath.activeSeatIds.has(r.id);
                            const isLiveWorking = r.primaryBucket === 'working' && !isReplay && !inReplayGap;

                            return (
                              <article
                                key={r.id}
                                ref={el => {
                                  if (el) cardRefs.current.set(r.id, el);
                                  else cardRefs.current.delete(r.id);
                                }}
                                data-testid={`role-card-${r.id}`}
                                data-node={r.id}
                                data-bucket={r.primaryBucket}
                                className={`role-card bucket-${r.primaryBucket}${isLiveWorking ? ' is-live-working' : ''}${isHighlighted ? ' is-highlighted' : ''}${isDimmed ? ' is-dimmed' : ''}${isExpanded ? ' is-popover-open' : ''}`}
                                onMouseEnter={() => setHoveredSeat(r.id)}
                                onMouseLeave={() => setHoveredSeat(prev => (prev === r.id ? null : prev))}
                                onFocus={() => setHoveredSeat(r.id)}
                                onBlur={e => {
                                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                                    setHoveredSeat(prev => (prev === r.id ? null : prev));
                                  }
                                }}
                              >
                                {isLiveWorking && (
                                  <div className="role-activity-bar" aria-hidden="true">
                                    <span className="role-activity-shimmer" />
                                  </div>
                                )}
                                <button
                                  type="button"
                                  className="role-head"
                                  data-testid={`role-open-${r.id}`}
                                  aria-label={`查看 ${r.meta.roleName} 的详情`}
                                  onClick={() => setSelected(r.selectId)}
                                >
                                  <Avatar mark={r.meta.mark} tone={r.meta.tone} />
                                  <span className="role-ident">
                                    <span className="role-name">{r.meta.roleName}</span>
                                    <span className="role-sub">{r.id}</span>
                                  </span>
                                  <span className={`status bucket-${r.primaryBucket}`}>
                                    <i aria-hidden="true" />
                                    {r.primaryStatusLabel}
                                  </span>
                                </button>

                                <button
                                  type="button"
                                  className={`task-link${r.hasExplicitTask ? '' : ' is-fallback'}`}
                                  data-testid={`role-task-${r.id}`}
                                  title={r.hasExplicitTask ? r.taskTitle : undefined}
                                  onClick={() => setSelected(r.selectId)}
                                >
                                  <span className="task-link-text">{r.taskTitle}</span>
                                </button>

                                {r.secondaryNote && (
                                  <div
                                    className="role-secondary-note"
                                    title={r.secondaryNote}
                                  >
                                    {r.secondaryNote}
                                  </div>
                                )}

                                {r.projectLabel && (
                                  <div className="project-name">{r.projectLabel}</div>
                                )}

                                <div className="role-foot">
                                  {r.vitalityLabel ? (
                                    <span
                                      className="role-vitality"
                                      data-testid={`role-vitality-${r.id}`}
                                      title={r.vitalityLabel}
                                    >
                                      {r.vitalityLabel}
                                    </span>
                                  ) : (
                                    <span className="role-telemetry">
                                      {r.telemetryText ?? ''}
                                    </span>
                                  )}
                                  <span className="role-tags">
                                    {r.parallelCount > 1 && (
                                      <button
                                        type="button"
                                        className="tag-button"
                                        data-testid={`parallel-badge-${r.id}`}
                                        aria-expanded={isExpanded}
                                        onClick={() => toggleParallelExpand(r.id)}
                                      >
                                        并行 {r.parallelCount} 项
                                      </button>
                                    )}
                                  </span>
                                </div>

                                {isExpanded && r.parallelCount > 1 && (
                                  <div
                                    className={`parallel-drawer${group.stage === 3 ? ' align-end' : ''}`}
                                    data-testid={`parallel-list-${r.id}`}
                                  >
                                    {r.parallelItems.length > 0 ? (
                                      <ul className="parallel-items">
                                        {r.parallelItems.map(item => (
                                          <li key={item.key}>
                                            <button
                                              type="button"
                                              className="parallel-item-btn"
                                              title={`${item.taskTitle} — ${item.projectName} · ${item.stateLabel}`}
                                              onClick={() => {
                                                setExpandedParallelSeats([]);
                                                setSelected(item.selectId);
                                              }}
                                            >
                                              <span>{item.taskTitle}</span>
                                              <small>
                                                {item.projectName} · {item.stateLabel}
                                              </small>
                                            </button>
                                          </li>
                                        ))}
                                      </ul>
                                    ) : (
                                      <p className="parallel-empty">当前观测到多个并行上下文</p>
                                    )}
                                    <button
                                      type="button"
                                      className="text-action parallel-jump-btn"
                                      data-testid={`parallel-jump-${r.id}`}
                                      onClick={() => jumpToProjectsForSeat(r.id)}
                                    >
                                      按项目查看 →
                                    </button>
                                  </div>
                                )}
                              </article>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>

                  <svg
                    className="graph-lines"
                    data-testid="panorama-connectors"
                    aria-label="角色间协作连线"
                  >
                    {measuredPaths.map(({ connector, d }) => {
                      const isActive =
                        hasHighlight && connectedPath.activeConnectorIds.has(connector.id);
                      const isDimmed =
                        hasHighlight && !connectedPath.activeConnectorIds.has(connector.id);
                      const isLiveActive =
                        !isReplay &&
                        !inReplayGap &&
                        (roleById.get(connector.fromSeat)?.primaryBucket === 'working' ||
                          roleById.get(connector.toSeat)?.primaryBucket === 'working');
                      return (
                        <g key={connector.id} data-live-active={isLiveActive ? 'true' : 'false'}>
                          <path
                            d={d}
                            className={`link-visible ${connector.kind}${isLiveActive ? ' is-live-active' : ' is-calm-idle'}${isActive ? ' is-highlighted' : ''}${isDimmed ? ' is-dimmed' : ''}`}
                          />
                          {isLiveActive && !isDimmed && (
                            <>
                              <path
                                d={d}
                                className={`link-flow ${connector.kind}${isActive ? ' is-highlighted' : ''}`}
                                data-live-active="true"
                              />
                              <circle
                                r="2.7"
                                className="link-particle"
                                style={{ offsetPath: `path("${d}")` }}
                              />
                            </>
                          )}
                          <path
                            d={d}
                            className="hit"
                            data-testid={`connector-${connector.id}`}
                            role="button"
                            tabIndex={0}
                            aria-label={`查看协作连线：${connector.title}${connector.kind === 'inferred' ? '（推断关联）' : ''}`}
                            onMouseEnter={() => setHoveredConnectorId(connector.id)}
                            onMouseLeave={() =>
                              setHoveredConnectorId(prev =>
                                prev === connector.id ? null : prev,
                              )
                            }
                            onFocus={() => setHoveredConnectorId(connector.id)}
                            onBlur={() =>
                              setHoveredConnectorId(prev =>
                                prev === connector.id ? null : prev,
                              )
                            }
                            onClick={() => setSelected(connector.selectId)}
                            onKeyDown={e => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                setSelected(connector.selectId);
                              }
                            }}
                          />
                        </g>
                      );
                    })}
                  </svg>

                  <div className="link-legend">
                    <span>
                      <i className="legend-line" aria-hidden="true" />
                      确定依赖
                    </span>
                    <span>
                      <i className="legend-line msg" aria-hidden="true" />
                      已观测交接
                    </span>
                    <span>
                      <i className="legend-line inf" aria-hidden="true" />
                      推断关联
                    </span>
                    <label className="legend-toggle">
                      <input
                        type="checkbox"
                        checked={showInferred}
                        onChange={e => setShowInferred(e.target.checked)}
                      />
                      显示推断连线
                    </label>
                  </div>
                </div>
              ) : (
                <div className="canvas-view-fill" data-testid="projects-canvas">
                  {projectFilterSeat && (
                    <div className="project-filter-bar">
                      <span>
                        已筛选包含「{getSeatMeta(projectFilterSeat).roleName}」的项目
                      </span>
                      <button
                        type="button"
                        className="subtle-btn"
                        data-testid="project-filter-clear"
                        onClick={() => setProjectFilterSeat(null)}
                      >
                        查看全部项目
                      </button>
                    </div>
                  )}

                  {filteredProjects.length > 0 ? (
                    <div className="project-grid">
                      {filteredProjects.map(proj => (
                        <article
                          key={proj.key}
                          className="project-card"
                          data-testid={`project-card-${proj.key}`}
                        >
                          <div className="project-header">
                            <span className="project-dot" aria-hidden="true" />
                            <span className="project-title">{proj.projectName}</span>
                          </div>
                          <p className="project-sub">{proj.subtitle}</p>
                          <div className="project-members">
                            {proj.members.map(member => (
                              <div className="project-work" key={`${proj.key}-${member.seatId}`}>
                                <Avatar
                                  mark={member.meta.mark}
                                  tone={member.meta.tone}
                                  size="sm"
                                />
                                <button
                                  type="button"
                                  onClick={() => setSelected(member.selectId)}
                                >
                                  <span>{member.taskTitle}</span>
                                  <small>
                                    {member.meta.roleName} · {member.primaryStatusLabel}
                                  </small>
                                </button>
                              </div>
                            ))}
                          </div>
                          <div className="project-footer">{proj.footerText}</div>
                        </article>
                      ))}
                    </div>
                  ) : (
                    <div className="empty-canvas-state">
                      <p>当前筛选下暂无可观测项目记录。</p>
                      {projectFilterSeat && (
                        <button
                          type="button"
                          className="subtle-btn"
                          onClick={() => setProjectFilterSeat(null)}
                        >
                          查看全部项目
                        </button>
                      )}
                    </div>
                  )}

                  <div className="link-legend">
                    <span>同一角色可并行参与多个项目；未命名项目按独立标识区分，不按名称合并。</span>
                  </div>
                </div>
              )}
            </div>
          </section>

          <aside className="aside" aria-label="关键提醒与交接">
            <section className="surface aside-card" data-testid="aside-needs-you">
              <div className="aside-top">
                <span className="aside-title">需要你</span>
                {!inReplayGap && attentionItems.length > 0 && (
                  <span className="pill">{attentionItems.length} 项待处理</span>
                )}
              </div>
              {inReplayGap ? (
                <p className="body-sub aside-empty">该时段覆盖不完整，待办状态暂不判断。</p>
              ) : attentionItems.length === 0 ? (
                <p className="body-sub aside-empty">当前没有待你决定或明确阻塞的事项。</p>
              ) : (
                <div className="attention-list">
                  {attentionItems.slice(0, 2).map(item => (
                    <div className="attention-item" key={item.id}>
                      <div className="decision-name" title={item.title}>{item.title}</div>
                      <p className="body-sub">{item.summary}</p>
                      <div className="action-row">
                        <div className="action-row-links">
                          <button
                            type="button"
                            className="text-action"
                            onClick={() => setSelected(item.selectId)}
                          >
                            查看待办 →
                          </button>
                          <button
                            type="button"
                            className="text-action"
                            data-testid={`attention-jump-${item.seatId}`}
                            onClick={() => void handleQuickJump(item.seatId)}
                          >
                            ↗ 会话
                          </button>
                          <button
                            type="button"
                            className="text-action"
                            data-testid={`attention-reply-toggle-${item.seatId}`}
                            onClick={() => {
                              setAsideFeedback(null);
                              setReplyOpenId(prev => (prev === item.id ? null : item.id));
                            }}
                          >
                            {replyOpenId === item.id ? '收起' : '回复'}
                          </button>
                        </div>
                        <span className="quiet-label">
                          {item.meta.roleName}
                          {item.timeLabel ? ` · ${item.timeLabel}` : ''}
                        </span>
                      </div>
                      {replyOpenId === item.id && (
                        <form
                          className="inline-reply-form"
                          data-testid={`attention-reply-form-${item.seatId}`}
                          onSubmit={e => {
                            e.preventDefault();
                            void handleAsideReply(item);
                          }}
                        >
                          <input
                            type="text"
                            className="action-input"
                            data-testid={`attention-reply-input-${item.seatId}`}
                            placeholder={`回复 ${item.meta.roleName}…`}
                            maxLength={500}
                            value={asideReplyDraft}
                            onChange={e => setAsideReplyDraft(e.target.value)}
                          />
                          <button
                            type="submit"
                            className="action-submit-btn"
                            data-testid={`attention-reply-send-${item.seatId}`}
                            disabled={actionBusy === 'send' || !asideReplyDraft.trim()}
                          >
                            {actionBusy === 'send' ? '发送中…' : '发送'}
                          </button>
                        </form>
                      )}
                    </div>
                  ))}
                  {asideFeedback && (
                    <p
                      role="status"
                      className={`action-feedback${asideFeedback.ok ? ' is-ok' : ' is-err'}`}
                    >
                      {asideFeedback.text}
                    </p>
                  )}
                </div>
              )}
            </section>

            <section className="surface aside-card handoff" data-testid="aside-recent-handoffs">
              <div className="aside-top">
                <span className="aside-title">最近交接</span>
                {!inReplayGap && latestHandoff?.timeLabel && (
                  <span className="quiet-label">{latestHandoff.timeLabel}</span>
                )}
              </div>
              {inReplayGap ? (
                <p className="body-sub aside-empty">这一时段覆盖不足，暂不判断最新交接。</p>
              ) : recentHandoffs.length === 0 ? (
                <p className="body-sub aside-empty">当前观测窗口内尚无已记录的交接。</p>
              ) : (
                <div className="handoff-list">
                  {recentHandoffs.slice(0, 2).map(item => {
                    const fromMeta = item.fromSeat ? getSeatMeta(item.fromSeat) : null;
                    const toMeta = item.toSeat ? getSeatMeta(item.toSeat) : null;
                    return (
                      <div className="handoff-entry" key={item.id}>
                        <div className="handoff-person">
                          {fromMeta && <Avatar mark={fromMeta.mark} tone={fromMeta.tone} size="sm" />}
                          {fromMeta && toMeta && fromMeta.id !== toMeta.id && (
                            <span className="arrow" aria-hidden="true">→</span>
                          )}
                          {toMeta && (!fromMeta || toMeta.id !== fromMeta.id) && (
                            <Avatar mark={toMeta.mark} tone={toMeta.tone} size="sm" />
                          )}
                          <span className="handoff-route">
                            {fromMeta && toMeta && fromMeta.id !== toMeta.id
                              ? `${item.fromLabel} → ${item.toLabel}`
                              : item.toLabel}
                          </span>
                        </div>
                        <p className="handoff-content" title={item.title}>{item.title}</p>
                        {item.summary && <p className="handoff-sub">{item.summary}</p>}
                        <div className="handoff-foot">
                          <span className="quiet-label">{item.timeLabel}</span>
                          <button
                            type="button"
                            className="text-action"
                            onClick={() => setSelected(item.selectId)}
                          >
                            查看交接 →
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="side-metrics">
                <div>
                  <strong>{allProjects.length}</strong> <span>个项目可观测</span>
                </div>
                {unlinkedCount > 0 && displayView?.unlinked?.[0] && (
                  <button
                    type="button"
                    className="quiet-link"
                    onClick={() => openSelection(displayView.unlinked![0].event_id, 'evidence')}
                  >
                    未归属记录 {unlinkedCount} 条
                  </button>
                )}
              </div>
            </section>
          </aside>
        </div>

        <section
          className="surface timeline"
          aria-labelledby="timeline-title"
          data-testid="milestone-timeline"
        >
          <div className="timeline-head">
            <div className="timeline-heading">
              <span className="timeline-title" id="timeline-title">{zh.timeline}</span>
              <span className="timeline-help">仅展示经分类的关键进展与交接</span>
            </div>
            <div className="play-controls">
              {paginationSupported && (
                <button
                  type="button"
                  className="icon-button page-load-btn"
                  data-testid="events-load-more"
                  disabled={loadingMore}
                  onClick={() => void loadMoreEvents()}
                >
                  {loadingMore ? zh.loadingMore : hasMoreEvents ? zh.loadMore : '检查增量'}
                </button>
              )}
              <button
                type="button"
                className="icon-button"
                data-testid="timeline-step-back"
                aria-label="上一个关键时刻"
                onClick={() => stepMilestone(-1)}
              >
                ‹
              </button>
              <button
                type="button"
                className="icon-button"
                data-testid="timeline-play"
                aria-label={playing ? '暂停回放' : '播放回放'}
                onClick={() => {
                  if (playing) {
                    setPlaying(false);
                    return;
                  }
                  if (replayAt === null || replayAt >= end) setReplayAt(start);
                  setPlaying(true);
                }}
              >
                {playing ? 'Ⅱ' : '▶'}
              </button>
              <button
                type="button"
                className="icon-button"
                data-testid="timeline-step-forward"
                aria-label="下一个关键时刻"
                onClick={() => stepMilestone(1)}
              >
                ›
              </button>
              <select
                className="speed-select"
                data-testid="timeline-speed"
                aria-label="回放速度"
                value={speed}
                onChange={e => setSpeed(Number(e.target.value))}
              >
                <option value={1}>1×</option>
                <option value={4}>4×</option>
                <option value={10}>10×</option>
              </select>
              <button
                type="button"
                className={`icon-button live${!isReplay ? ' active' : ''}`}
                data-testid="timeline-live"
                onClick={() => {
                  setPlaying(false);
                  setReplayAt(null);
                  scrollMilestonesToLatest();
                  requestAnimationFrame(scrollMilestonesToLatest);
                }}
              >
                LIVE
              </button>
            </div>
          </div>

          <div className="timeline-track-wrap">
            <div className="timeline-track">
              <div className="track-base" />
              <div className="track-progress" style={{ width: `${playheadPct.toFixed(2)}%` }} />
              <div
                className="gap-band-layer"
                aria-label="采集缺口带"
                data-testid="timeline-gap-track"
              >
                {gapIntervals.map(g => {
                  const showInlineText = g.widthPct >= GAP_INLINE_LABEL_MIN_WIDTH_PCT;
                  const widthExpr = `max(${g.widthPct.toFixed(3)}%, 10px)`;
                  const leftExpr = `min(${g.leftPct.toFixed(3)}%, calc(100% - ${widthExpr}))`;
                  const isActive =
                    selected === g.event.event_id ||
                    activeReplayGaps.some(a => a.event.event_id === g.event.event_id);
                  const ariaText = gapHumanSummary(g);

                  return (
                    <button
                      type="button"
                      key={g.event.event_id}
                      data-testid={`gap-band-${g.event.event_id}`}
                      data-gap-category={g.category}
                      data-gap-open={g.isOpen ? 'true' : 'false'}
                      data-width-pct={g.widthPct.toFixed(2)}
                      className={`gap-segment${g.isOpen ? ' is-open' : ''}${isActive ? ' is-active' : ''}`}
                      style={{ left: leftExpr, width: widthExpr }}
                      title={ariaText}
                      aria-label={ariaText}
                      onMouseEnter={() => setHoveredGap(g)}
                      onMouseLeave={() =>
                        setHoveredGap(prev => (prev?.event.event_id === g.event.event_id ? null : prev))
                      }
                      onFocus={() => setHoveredGap(g)}
                      onBlur={() =>
                        setHoveredGap(prev => (prev?.event.event_id === g.event.event_id ? null : prev))
                      }
                      onClick={() => {
                        setPlaying(false);
                        setReplayAt(g.fromMs);
                        setSelected(g.event.event_id);
                      }}
                    >
                      {showInlineText && (
                        <span className="gap-segment-label">
                          {g.isOpen ? '覆盖恢复中 · 非空闲' : '覆盖不完整 · 非空闲'}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
              <input
                type="range"
                aria-label="回放时间"
                data-testid="timeline-slider"
                min={start}
                max={sliderMax}
                step={Math.max(1, Math.round(sliderSpan / 200))}
                value={playheadMs}
                aria-valuetext={`${formatClockTime(atIso)}${inReplayGap ? '，采集覆盖不完整' : ''}`}
                onChange={e => {
                  setPlaying(false);
                  const val = Number(e.target.value);
                  setReplayAt(val >= sliderMax ? null : val);
                }}
              />
            </div>
          </div>

          <div className="milestones" ref={milestoneListRef} data-testid="milestone-list">
            {milestones.length > 0 ? (
              milestones.map(m => (
                <button
                  type="button"
                  key={m.id}
                  data-testid={`milestone-${m.id}`}
                  data-milestone-kind={m.kind}
                  className={`milestone${selected === m.event.event_id ? ' is-selected' : ''}`}
                  title={`${m.timeLabel} · ${m.label}${m.subLabel ? ` — ${m.subLabel}` : ''}`}
                  onClick={() => {
                    setPlaying(false);
                    setReplayAt(m.timeMs >= end ? null : m.timeMs);
                    setSelected(m.event.event_id);
                  }}
                >
                  <span>{m.timeLabel}</span>
                  <b>{m.label}</b>
                  {m.subLabel && <small>{m.subLabel}</small>}
                </button>
              ))
            ) : (
              <span className="milestones-empty">当前窗口暂无已分类的关键时刻</span>
            )}
          </div>

          <div className={`timeline-foot${!activeCoverageHint && !paginationNotice ? ' is-empty' : ''}`}>
            <div className="coverage-hint" aria-live="polite">
              {activeCoverageHint}
            </div>
            {paginationNotice && <span className="pagination-quiet">{paginationNotice}</span>}
          </div>
        </section>
      </main>

      <dialog
        ref={dialogRef}
        className="drawer-dialog"
        data-testid="detail-drawer"
        aria-labelledby="drawer-title"
        onClose={() => setSelected(null)}
        onPointerDown={handleBackdropPointerDown}
        onPointerUp={handleBackdropPointerUp}
      >
        <div className="drawer-sheet" ref={sheetRef}>
          <div className="drawer-head">
            <strong>{zh.inspector}</strong>
            <button
              type="button"
              className="drawer-close"
              data-testid="drawer-close"
              aria-label="关闭详情"
              autoFocus
              onClick={() => setSelected(null)}
            >
              ×
            </button>
          </div>

          <div className="drawer-content">
            <div className="drawer-type">{drawerContent.eyebrow}</div>
            <h2 id="drawer-title">{drawerContent.title}</h2>
            <p className="drawer-lead">{drawerContent.lead}</p>

            <div className="drawer-tabs" role="tablist" aria-label="详情内容">
              <button
                ref={el => {
                  drawerTabRefs.current.overview = el;
                }}
                type="button"
                role="tab"
                id="drawer-tab-overview"
                data-testid="drawer-tab-overview"
                aria-selected={drawerTab === 'overview'}
                tabIndex={drawerTab === 'overview' ? 0 : -1}
                onClick={() => setDrawerTab('overview')}
                onKeyDown={e => handleDrawerTabKeyDown(e, 'overview')}
              >
                {zh.overview}
              </button>
              <button
                ref={el => {
                  drawerTabRefs.current.evidence = el;
                }}
                type="button"
                role="tab"
                id="drawer-tab-evidence"
                data-testid="drawer-tab-evidence"
                aria-selected={drawerTab === 'evidence'}
                tabIndex={drawerTab === 'evidence' ? 0 : -1}
                onClick={() => setDrawerTab('evidence')}
                onKeyDown={e => handleDrawerTabKeyDown(e, 'evidence')}
              >
                {zh.evidence}
              </button>
            </div>

            <div
              role="tabpanel"
              aria-labelledby="drawer-tab-overview"
              data-testid="drawer-panel-overview"
              hidden={drawerTab !== 'overview'}
            >
              <div className="drawer-section">
                <div className="info-panel">
                  <p>{drawerContent.body}</p>
                  <p className="info-meta">
                    {drawerContent.projectText && <span>项目：{drawerContent.projectText}</span>}
                    <span>状态：{drawerContent.statusText}</span>
                    {drawerContent.qaText && <span>{drawerContent.qaText}</span>}
                    {drawerContent.timeText && <span>{drawerContent.timeText}</span>}
                  </p>
                </div>
                {drawerActionSeat ? (
                  <div className="drawer-actions-box" data-testid="drawer-bot-actions">
                    <div className="drawer-actions-head">
                      <button
                        type="button"
                        className="action-jump-btn"
                        data-testid="drawer-jump-btn"
                        disabled={actionBusy === 'jump'}
                        onClick={() => void handleDrawerJump()}
                      >
                        {actionBusy === 'jump'
                          ? '正在跳转…'
                          : `↗ 跳转到 ${getSeatMeta(drawerActionSeat).roleName} 会话`}
                      </button>
                    </div>
                    <form
                      className="drawer-send-form"
                      data-testid="drawer-send-form"
                      onSubmit={e => {
                        e.preventDefault();
                        void handleDrawerSend();
                      }}
                    >
                      <input
                        type="text"
                        className="action-input"
                        data-testid="drawer-send-input"
                        placeholder={`发消息给 ${getSeatMeta(drawerActionSeat).roleName}…`}
                        maxLength={500}
                        value={actionDraft}
                        onChange={e => setActionDraft(e.target.value)}
                      />
                      <button
                        type="submit"
                        className="action-submit-btn"
                        data-testid="drawer-send-btn"
                        disabled={actionBusy === 'send' || !actionDraft.trim()}
                      >
                        {actionBusy === 'send' ? '发送中…' : '发送'}
                      </button>
                    </form>
                    {actionFeedback && (
                      <p
                        role="status"
                        data-testid="drawer-action-feedback"
                        className={`action-feedback${actionFeedback.ok ? ' is-ok' : ' is-err'}`}
                      >
                        {actionFeedback.text}
                      </p>
                    )}
                    <p className="drawer-honest-note" data-testid="drawer-honest-note">
                      通过本机 Orca CLI 跳转会话并发送消息（按席位映射解析目标）
                    </p>
                  </div>
                ) : (
                  <p className="drawer-honest-note" data-testid="drawer-honest-note">
                    当前记录未关联到具体席位，无法直接跳转或回复。
                  </p>
                )}
              </div>

              {selectedRole && selectedRole.parallelItems.length > 1 && !primaryGap && (
                <div className="drawer-section">
                  <h3>并行推进</h3>
                  <ul className="drawer-parallel-list">
                    {selectedRole.parallelItems.map(item => (
                      <li key={item.key}>
                        <strong>{item.taskTitle}</strong>
                        <span>
                          {item.projectName} · {item.stateLabel}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {overviewTelemetry && (
                <div className="drawer-section" data-testid="drawer-telemetry">
                  <h3>{overviewTelemetry.heading}</h3>
                  <dl className="detail-list">
                    {overviewTelemetry.model && (
                      <>
                        <dt>模型</dt>
                        <dd>{overviewTelemetry.model}</dd>
                      </>
                    )}
                    {overviewTelemetry.inputTokens !== null && (
                      <>
                        <dt>输入 Token</dt>
                        <dd>{overviewTelemetry.inputTokens.toLocaleString()}</dd>
                      </>
                    )}
                    {overviewTelemetry.outputTokens !== null && (
                      <>
                        <dt>输出 Token</dt>
                        <dd>{overviewTelemetry.outputTokens.toLocaleString()}</dd>
                      </>
                    )}
                    {overviewTelemetry.cacheReadTokens !== null && (
                      <>
                        <dt>缓存读取</dt>
                        <dd>{overviewTelemetry.cacheReadTokens.toLocaleString()}</dd>
                      </>
                    )}
                    {overviewTelemetry.cacheHitRate !== null && (
                      <>
                        <dt>缓存命中率</dt>
                        <dd>{formatRatePct(overviewTelemetry.cacheHitRate)}</dd>
                      </>
                    )}
                    {overviewTelemetry.ttftMs !== null && (
                      <>
                        <dt>首字耗时</dt>
                        <dd>{formatMs(overviewTelemetry.ttftMs)}</dd>
                      </>
                    )}
                    {overviewTelemetry.speedTps !== null && (
                      <>
                        <dt>输出速度</dt>
                        <dd>{formatTps(overviewTelemetry.speedTps)}</dd>
                      </>
                    )}
                    {overviewTelemetry.requests !== null && (
                      <>
                        <dt>请求次数</dt>
                        <dd>{overviewTelemetry.requests.toLocaleString()}</dd>
                      </>
                    )}
                    {overviewTelemetry.quotaFraction !== null && (
                      <>
                        <dt>额度占比</dt>
                        <dd>{formatQuotaFraction(overviewTelemetry.quotaFraction, 'short')}</dd>
                      </>
                    )}
                  </dl>
                </div>
              )}
            </div>

            <div
              role="tabpanel"
              aria-labelledby="drawer-tab-evidence"
              data-testid="drawer-panel-evidence"
              hidden={drawerTab !== 'evidence'}
            >
              <div className="drawer-section">
                <p className="evidence-note">
                  仅供核对的原始记录、绑定关系与覆盖依据；缺口与推断均保持原样，不臆造缺失字段。
                </p>

                <dl className="detail-list evidence-code">
                  <dt>证据类型</dt>
                  <dd>{evidence?.evidence_type ?? '—'}</dd>
                  <dt>置信度</dt>
                  <dd>{notOccurredYet ? 'unknown' : (evidence?.confidence ?? edge?.confidence ?? 'unknown')}</dd>
                  <dt>事件 ID</dt>
                  <dd>{evidence?.event_id ?? '—'}</dd>
                  <dt>序号 seq</dt>
                  <dd>{evidence?.seq !== undefined ? String(evidence.seq) : '未分配'}</dd>
                  <dt>来源</dt>
                  <dd>{evidence?.source ?? '—'}</dd>
                  <dt>来源实例</dt>
                  <dd>
                    {evidence
                      ? `${evidence.source_instance} · 版本 ${evidence.source_version ?? '未标记'}`
                      : '—'}
                  </dd>
                  <dt>source_key</dt>
                  <dd>{evidence?.source_key ?? '—'}</dd>
                  <dt>源时间</dt>
                  <dd>{evidence?.source_time ? (formatLocalDateTime(evidence.source_time) || evidence.source_time) : '—'}</dd>
                  <dt>观测时间</dt>
                  <dd>{evidence?.observed_at ? (formatLocalDateTime(evidence.observed_at) || evidence.observed_at) : '—'}</dd>
                  <dt>新鲜度</dt>
                  <dd>{freshnessText}</dd>
                  <dt>额度分母</dt>
                  <dd>
                    {selectedSeatTelemetry?.quotaFraction !== null &&
                    selectedSeatTelemetry?.quotaFraction !== undefined
                      ? formatQuotaFraction(selectedSeatTelemetry.quotaFraction, 'full')
                      : '未提供（不估算额度）'}
                  </dd>
                  {primaryGap && (
                    <>
                      <dt>缺口区间</dt>
                      <dd>
                        {formatLocalDateTime(primaryGap.fromIso) || primaryGap.fromIso} →{' '}
                        {primaryGap.isOpen
                          ? `${formatLocalDateTime(primaryGap.toIso) || primaryGap.toIso}（持续中）`
                          : (formatLocalDateTime(primaryGap.toIso) || primaryGap.toIso)}（
                        {formatDuration(primaryGap.durationMs)}）
                      </dd>
                      <dt>缺口原因</dt>
                      <dd>
                        {primaryGap.reason ?? 'unspecified'}
                        {primaryGap.seqRange ? ` · ${primaryGap.seqRange}` : ''}
                      </dd>
                    </>
                  )}
                  <dt>关联摘要</dt>
                  <dd>{bindingSummary}</dd>
                </dl>
              </div>

              {chain && (
                <div className="drawer-section" data-testid="drawer-evidence-chain">
                  <h3>关联证据链（来源 → 绑定 → 置信度 → 冲突原因）</h3>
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
                                {!item.activeAtReplay && <span>回放时刻未生效</span>}
                              </div>
                              <div className="link-meta">
                                <span>
                                  {formatLocalDateTime(item.link.valid_from) || item.link.valid_from} ~{' '}
                                  {item.link.valid_to
                                    ? (formatLocalDateTime(item.link.valid_to) || item.link.valid_to)
                                    : '当前'}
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
                </div>
              )}

              {entityItems.length > 0 && (
                <div className="drawer-section">
                  <h3>实体标识（entity_json）</h3>
                  <dl className="detail-list evidence-code">
                    {entityItems.map(item => (
                      <React.Fragment key={item.key}>
                        <dt>{item.key}</dt>
                        <dd>{item.value}</dd>
                      </React.Fragment>
                    ))}
                  </dl>
                </div>
              )}

              {payloadItems.length > 0 && (
                <div className="drawer-section">
                  <h3>已脱敏载荷</h3>
                  <dl className="detail-list evidence-code">
                    {payloadItems.map(item => (
                      <React.Fragment key={item.key}>
                        <dt>{item.key}</dt>
                        <dd>{item.value}</dd>
                      </React.Fragment>
                    ))}
                  </dl>
                </div>
              )}

              {displayView?.sources && displayView.sources.length > 0 && (
                <div className="drawer-section">
                  <h3>来源健康（{isReplay ? '当前快照参考' : '实时'}）</h3>
                  <ul className="source-health-list">
                    {displayView.sources.map(s => (
                      <li key={s.id} className="evidence-code">
                        <strong>{s.id}</strong>：{s.message}
                        {s.stale ? ' · 已过期' : ''}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {activeGaps.length > 0 && !primaryGap && (
                <div className="drawer-section">
                  <h3>关联缺口区间</h3>
                  <ul className="source-health-list">
                    {activeGaps.map(g => (
                      <li key={g.event.event_id} className="evidence-code">
                        <button
                          type="button"
                          className="link-jump"
                          onClick={() => setSelected(g.event.event_id)}
                        >
                          {g.badgeLabel} · {formatClockTimeWithSeconds(g.fromIso)}–{formatClockTimeWithSeconds(g.toIso)}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </div>
        </div>
      </dialog>
    </div>
  );
}
