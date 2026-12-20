import {
  SEATS,
  type Confidence,
  type EventRow,
  type GapPayload,
  type GraphEdge,
  type GraphNode,
  type JsonValue,
  type LinkRow,
  type SeatId,
  type Snapshot,
} from '../../protocol';
import { resolveSeat } from '../../worker/domain/links';
import { formatLocalDateTime } from '../human-display';

export type GapCategory = 'retention' | 'capacity' | 'collector' | 'other';

export interface GapInterval {
  event: EventRow;
  fromMs: number;
  toMs: number;
  fromIso: string;
  toIso: string;
  durationMs: number;
  isPointFallback: boolean;
  isOpen: boolean;
  reason: string | null;
  category: GapCategory;
  badgeLabel: string;
  detailLabel: string;
  seqRange: string | null;
  leftPct: number;
  widthPct: number;
}

export interface TimelineDomain {
  start: number;
  end: number;
  span: number;
  stepTimes: number[];
}

export interface InspectorSubject {
  node?: GraphNode;
  edge?: GraphEdge;
  found?: EventRow;
  evidence?: EventRow;
  activeGaps: GapInterval[];
  primaryGap: GapInterval | null;
  secondaryActiveGaps: GapInterval[];
  hasSubject: boolean;
  notOccurredYet: boolean;
  futureLabel: string | null;
  futureObservedAt: string | null;
}

export interface RelatedLink {
  link: LinkRow;
  activeAtReplay: boolean;
  rejectedIdentity: boolean;
  relationLabel: string;
  confidenceLabel: string;
  isEdgeBacking: boolean;
  isDirectEvidence: boolean;
}

export interface EvidenceChainModel {
  sourceStage: {
    hasSource: boolean;
    summary: string;
    instanceLabel: string;
    eventMeta: string;
    evidenceTypeLabel: string;
    versionLabel: string;
    healthLabel: string;
    timeNote: string;
  };
  bindingStage: {
    entityTags: string[];
    seatPath: string;
    relatedLinks: RelatedLink[];
    summaryText: string;
  };
  confidenceStage: {
    effective: Confidence;
    badgeLabel: string;
    basisText: string;
    isUncertain: boolean;
  };
  conflictStage: {
    severity: 'conflict' | 'gap' | 'unlinked' | 'inferred' | 'clean';
    headline: string;
    reasons: string[];
    conflictingSeats: SeatId[];
    rejectedCredentialNote: string | null;
  };
}

const IDENTITY_DENY_RE = /account|keychain|credential/i;

const EVIDENCE_TYPE_LABELS: Record<EventRow['evidence_type'], string> = {
  observed_event: '实时观测事件',
  observed_snapshot: '观测状态快照',
  derived_delta: '派生增量',
  heuristic: '启发式证据',
  gap: '采集/保留缺口记录',
};

const RELATION_LABELS: Record<LinkRow['relation'], string> = {
  binding: '身份绑定',
  dependency: '任务依赖',
  message: '消息流',
  other: '其他关联',
};

const CONFIDENCE_LABELS: Record<Confidence, string> = {
  exact: '精确证据',
  inferred: '推断参考（非确定因果）',
  unknown: '未知（未闭合或覆盖缺口）',
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function parseFiniteTime(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function isSeatId(value: string): value is SeatId {
  return (SEATS as readonly string[]).includes(value);
}

function entityKey(type: string, id: string): string {
  return `${type}:${id}`;
}

export function isGapEvent(event: EventRow): boolean {
  return event.evidence_type === 'gap' || event.type === 'gap';
}

export function isOpenGapEvent(event: EventRow): boolean {
  return event.payload_redacted?.open === true || event.source_key === 'open_gap';
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '瞬时标记';
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s`;
  if (ms < 3_600_000) {
    const minutes = Math.floor(ms / 60_000);
    const seconds = Math.round((ms % 60_000) / 1000);
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

export function formatPayloadValue(value: unknown): string {
  if (value === null || value === undefined) return '未知';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

export function formatPayloadItems(
  payload: Record<string, JsonValue> | undefined,
): { key: string; value: string }[] {
  if (!payload) return [];
  return Object.entries(payload).map(([key, value]) => ({
    key,
    value: formatPayloadValue(value),
  }));
}

interface RawGapBounds {
  event: EventRow;
  fromMs: number;
  toMs: number;
  fromIso: string;
  toIso: string;
  durationMs: number;
  isPointFallback: boolean;
  isOpen: boolean;
  reason: string | null;
  category: GapCategory;
  badgeLabel: string;
  detailLabel: string;
  seqRange: string | null;
}

function classifyGapReason(reason: string | null): {
  category: GapCategory;
  badgeLabel: string;
  detailLabel: string;
} {
  if (reason === 'retention_trim') {
    return {
      category: 'retention',
      badgeLabel: '保留裁剪缺口',
      detailLabel: '历史事件因保留期或容量上限裁剪，区间内数据缺失（非席位空闲）',
    };
  }
  if (reason === 'capacity_pause') {
    return {
      category: 'capacity',
      badgeLabel: '容量暂停缺口',
      detailLabel: '事件仓容量保护暂停写入，区间内数据缺失（非席位空闲）',
    };
  }
  if (reason === 'collector_unobserved') {
    return {
      category: 'collector',
      badgeLabel: '采集离线缺口',
      detailLabel: '采集器离线或重启中断，区间内未观测（非席位空闲）',
    };
  }
  if (reason === 'transient_pause') {
    return {
      category: 'collector',
      badgeLabel: '采集短暂暂停',
      detailLabel: '采集器短暂暂停，区间内未观测（非席位空闲）',
    };
  }
  if (reason === 'pagination_unloaded') {
    return {
      category: 'other',
      badgeLabel: '分页待加载窗口',
      detailLabel: '历史分页回补尚未闭合，该序号区间事件尚未加载（非席位空闲），请继续点击「加载更多事件」补齐',
    };
  }
  if (reason) {
    return {
      category: 'other',
      badgeLabel: `采集缺口 (${reason})`,
      detailLabel: `采集或保留中断（${reason}），区间内数据缺失（非席位空闲）`,
    };
  }
  return {
    category: 'other',
    badgeLabel: '未指明原因缺口',
    detailLabel: '采集覆盖中断，区间内数据缺失（非席位空闲）',
  };
}

function subtractCoveredSeqRanges(
  startSeq: number,
  endSeq: number,
  covered: { fromSeq: number; toSeq: number }[],
): { fromSeq: number; toSeq: number }[] {
  if (startSeq > endSeq) return [];
  const uncovered: { fromSeq: number; toSeq: number }[] = [];
  let cursor = startSeq;
  for (const range of covered) {
    if (range.toSeq < cursor) continue;
    if (range.fromSeq > endSeq) break;
    if (range.fromSeq > cursor) {
      uncovered.push({ fromSeq: cursor, toSeq: Math.min(endSeq, range.fromSeq - 1) });
    }
    cursor = Math.max(cursor, range.toSeq + 1);
    if (cursor > endSeq) break;
  }
  if (cursor <= endSeq) {
    uncovered.push({ fromSeq: cursor, toSeq: endSeq });
  }
  return uncovered;
}

export function synthesizeUnloadedSeqGapEvents(
  ordered: EventRow[],
  options?: {
    isProjectScoped?: boolean;
    pendingHole?: { fromSeq: number; toSeq: number; fromIso: string; toIso: string } | null;
  },
): EventRow[] {
  const rawCovered: { fromSeq: number; toSeq: number }[] = [];
  for (const event of ordered) {
    if (!isGapEvent(event)) continue;
    const p = event.payload_redacted ?? {};
    if (p.reason === 'pagination_unloaded') continue;
    const first = p.first_seq;
    const last = p.last_seq;
    if (
      typeof first === 'number' &&
      Number.isSafeInteger(first) &&
      first > 0 &&
      typeof last === 'number' &&
      Number.isSafeInteger(last) &&
      last > 0
    ) {
      rawCovered.push({ fromSeq: Math.min(first, last), toSeq: Math.max(first, last) });
    }
  }
  rawCovered.sort((a, b) => a.fromSeq - b.fromSeq || a.toSeq - b.toSeq);
  const covered: { fromSeq: number; toSeq: number }[] = [];
  for (const r of rawCovered) {
    const prev = covered.at(-1);
    if (prev && r.fromSeq <= prev.toSeq + 1) {
      prev.toSeq = Math.max(prev.toSeq, r.toSeq);
    } else {
      covered.push({ ...r });
    }
  }

  const synthetic: EventRow[] = [];
  const makeHoleEvent = (
    fromSeq: number,
    toSeq: number,
    rawFromIso: string,
    rawToIso: string,
  ): EventRow => {
    const fromMs = parseFiniteTime(rawFromIso);
    const toMs = parseFiniteTime(rawToIso);
    let fromIso = rawFromIso;
    let toIso = rawToIso;
    if (fromMs !== null && toMs !== null && fromMs > toMs) {
      fromIso = new Date(toMs).toISOString();
      toIso = new Date(fromMs).toISOString();
    }
    return {
      event_id: `seq-hole:${fromSeq}-${toSeq}`,
      source: 'observer',
      source_instance: 'pagination',
      source_key: 'pagination_hole',
      type: 'gap',
      source_time: null,
      observed_at: toIso,
      entity_json: {},
      payload_redacted: {
        from: fromIso,
        to: toIso,
        reason: 'pagination_unloaded',
        first_seq: fromSeq,
        last_seq: toSeq,
      },
      evidence_type: 'gap',
      confidence: 'unknown',
      source_version: null,
    };
  };

  if (options?.isProjectScoped) {
    if (options.pendingHole) {
      const hole = options.pendingHole;
      const uncovered = subtractCoveredSeqRanges(hole.fromSeq, hole.toSeq, covered);
      for (const seg of uncovered) {
        synthetic.push(makeHoleEvent(seg.fromSeq, seg.toSeq, hole.fromIso, hole.toIso));
      }
    }
    return synthetic;
  }

  const withSeq = ordered
    .filter(
      (e): e is EventRow & { seq: number } =>
        typeof e.seq === 'number' && Number.isSafeInteger(e.seq) && e.seq > 0,
    )
    .sort((a, b) => a.seq - b.seq);

  for (let i = 0; i < withSeq.length - 1; i++) {
    const prev = withSeq[i];
    const next = withSeq[i + 1];
    if (prev.seq + 1 >= next.seq) continue;
    const uncovered = subtractCoveredSeqRanges(prev.seq + 1, next.seq - 1, covered);
    for (const seg of uncovered) {
      synthetic.push(makeHoleEvent(seg.fromSeq, seg.toSeq, prev.observed_at, next.observed_at));
    }
  }

  return synthetic;
}

export function materializeOpenGapEvents(
  openGaps: GapPayload[] | undefined,
  generatedAtIso?: string,
  existingEvents?: EventRow[],
): EventRow[] {
  if (!openGaps?.length) return [];

  const existingClosedSignatures = new Set<string>();
  for (const event of existingEvents ?? []) {
    if (!isGapEvent(event)) continue;
    const p = event.payload_redacted ?? {};
    const fromMs = parseFiniteTime(p.from);
    const toMs = parseFiniteTime(p.to);
    const reason = typeof p.reason === 'string' && p.reason.trim() ? p.reason.trim() : '';
    if (fromMs !== null && toMs !== null && reason) {
      existingClosedSignatures.add(`${reason}|${fromMs}|${toMs}`);
    }
  }

  const fallbackMs = parseFiniteTime(generatedAtIso) ?? Date.now();
  const result: EventRow[] = [];

  openGaps.forEach((gap, idx) => {
    const reason =
      typeof gap.reason === 'string' && gap.reason.trim()
        ? gap.reason.trim()
        : 'collector_unobserved';
    const parsedFrom = parseFiniteTime(gap.from);
    const parsedTo = parseFiniteTime(gap.to);
    const effectiveToMs = parsedTo ?? fallbackMs ?? parsedFrom ?? Date.now();
    const effectiveFromMs = parsedFrom ?? effectiveToMs;
    const normalizedFromMs = Math.min(effectiveFromMs, effectiveToMs);
    const normalizedToMs = Math.max(effectiveFromMs, effectiveToMs);

    if (parsedTo !== null && existingClosedSignatures.has(`${reason}|${normalizedFromMs}|${normalizedToMs}`)) {
      return;
    }

    const effectiveFromIso = new Date(normalizedFromMs).toISOString();
    const effectiveToIso = new Date(normalizedToMs).toISOString();
    const sourceInstance =
      reason === 'capacity_pause'
        ? 'capacity'
        : reason === 'retention_trim'
          ? 'retention'
          : 'collector';

    const payload: Record<string, JsonValue> = {
      from: effectiveFromIso,
      to: gap.to ?? null,
      effective_to: effectiveToIso,
      open: true,
      reason,
    };
    if (typeof gap.first_seq === 'number' && Number.isFinite(gap.first_seq)) {
      payload.first_seq = gap.first_seq;
    }
    if (typeof gap.last_seq === 'number' && Number.isFinite(gap.last_seq)) {
      payload.last_seq = gap.last_seq;
    }

    result.push({
      event_id: `open-gap:${idx}:${reason}:${effectiveFromIso}`,
      source: 'observer',
      source_instance: sourceInstance,
      source_key: 'open_gap',
      type: 'gap',
      source_time: gap.from ?? null,
      observed_at: effectiveToIso,
      entity_json: {},
      payload_redacted: payload,
      evidence_type: 'gap',
      confidence: 'unknown',
      source_version: null,
    });
  });

  return result;
}

export function parseRawGap(event: EventRow): RawGapBounds {
  const observedMs = parseFiniteTime(event.observed_at) ?? 0;
  const payload = event.payload_redacted ?? {};
  const isOpen = isOpenGapEvent(event);
  const parsedFrom = parseFiniteTime(payload.from);
  const parsedTo = parseFiniteTime(payload.to) ?? parseFiniteTime(payload.effective_to);
  const rawFrom = parsedFrom ?? observedMs;
  const rawTo = parsedTo ?? observedMs;
  const fromMs = Math.min(rawFrom, rawTo);
  const toMs = Math.max(rawFrom, rawTo);
  const durationMs = Math.max(0, toMs - fromMs);
  const rawReason = payload.reason;
  const reason = typeof rawReason === 'string' && rawReason.trim() ? rawReason.trim() : null;
  const base = classifyGapReason(reason);
  const badgeLabel = isOpen ? `进行中缺口 · ${base.badgeLabel}` : base.badgeLabel;
  const detailLabel = isOpen
    ? '开放态采集/容量缺口仍在持续（尚未恢复），区间内数据缺失，严禁视为空闲或无活动'
    : base.detailLabel;
  const firstSeq =
    typeof payload.first_seq === 'number' && Number.isFinite(payload.first_seq)
      ? payload.first_seq
      : null;
  const lastSeq =
    typeof payload.last_seq === 'number' && Number.isFinite(payload.last_seq)
      ? payload.last_seq
      : null;
  const seqRange =
    firstSeq !== null && lastSeq !== null
      ? `seq ${firstSeq}..${lastSeq}`
      : firstSeq !== null
        ? `seq ≥ ${firstSeq}`
        : lastSeq !== null
          ? `seq ≤ ${lastSeq}`
          : null;

  return {
    event,
    fromMs,
    toMs,
    fromIso: new Date(fromMs).toISOString(),
    toIso: new Date(toMs).toISOString(),
    durationMs,
    isPointFallback: durationMs === 0,
    isOpen,
    reason,
    category: base.category,
    badgeLabel,
    detailLabel,
    seqRange,
  };
}

export function computeTimelineDomain(
  ordered: EventRow[],
  fallbackIso?: string,
  openGaps?: GapPayload[],
): TimelineDomain {
  const fallbackMs = parseFiniteTime(fallbackIso) ?? Date.now();
  let minMs = Infinity;
  let maxMs = -Infinity;
  const stepSet = new Set<number>();

  const combined = [
    ...ordered,
    ...materializeOpenGapEvents(openGaps, fallbackIso, ordered),
  ];

  for (const event of combined) {
    const obsMs = parseFiniteTime(event.observed_at);
    if (obsMs !== null) {
      if (obsMs < minMs) minMs = obsMs;
      if (obsMs > maxMs) maxMs = obsMs;
      stepSet.add(obsMs);
    }
    if (isGapEvent(event)) {
      const gap = parseRawGap(event);
      if (gap.fromMs < minMs) minMs = gap.fromMs;
      if (gap.toMs > maxMs) maxMs = gap.toMs;
      stepSet.add(gap.fromMs);
      stepSet.add(gap.toMs);
    }
  }

  if (!Number.isFinite(minMs) || !Number.isFinite(maxMs)) {
    return {
      start: fallbackMs,
      end: fallbackMs,
      span: 1,
      stepTimes: [],
    };
  }

  const start = minMs;
  const end = Math.max(minMs, maxMs);
  return {
    start,
    end,
    span: Math.max(end - start, 1),
    stepTimes: [...stepSet].sort((a, b) => a - b),
  };
}

export function buildGapIntervals(
  ordered: EventRow[],
  start: number,
  end: number,
  openGaps?: GapPayload[],
  fallbackIso?: string,
): GapInterval[] {
  const span = Math.max(end - start, 1);
  const gapEvents = [
    ...ordered.filter(isGapEvent),
    ...materializeOpenGapEvents(openGaps, fallbackIso, ordered),
  ];
  return gapEvents
    .map(event => {
      const raw = parseRawGap(event);
      const leftPct = clamp(((raw.fromMs - start) / span) * 100, 0, 100);
      const rightPct = clamp(((raw.toMs - start) / span) * 100, leftPct, 100);
      return {
        ...raw,
        leftPct,
        widthPct: Math.max(0, rightPct - leftPct),
      };
    })
    .sort((a, b) => a.fromMs - b.fromMs || a.toMs - b.toMs);
}

export function findActiveGaps(gaps: GapInterval[], replayAt: number | null): GapInterval[] {
  if (replayAt === null) return gaps.filter(gap => gap.isOpen);
  return gaps.filter(gap => replayAt >= gap.fromMs && replayAt <= gap.toMs);
}

function findFutureSubjectMeta(
  selected: string,
  ordered: EventRow[],
  snapshot?: Snapshot | null,
): { futureLabel: string | null; futureObservedAt: string | null } {
  const directEvent = ordered.find(e => e.event_id === selected);
  if (directEvent) {
    return { futureLabel: directEvent.type, futureObservedAt: directEvent.observed_at };
  }

  const snapshotNode = snapshot?.nodes.find(n => n.id === selected);
  if (snapshotNode) {
    const backedEvent = snapshotNode.event_id
      ? ordered.find(e => e.event_id === snapshotNode.event_id)
      : undefined;
    if (backedEvent) {
      return { futureLabel: snapshotNode.label, futureObservedAt: backedEvent.observed_at };
    }
    return { futureLabel: snapshotNode.label, futureObservedAt: null };
  }

  const snapshotEdge = snapshot?.edges.find(e => e.id === selected);
  if (snapshotEdge) {
    const backedEvent = snapshotEdge.evidence_ref
      ? ordered.find(e => e.event_id === snapshotEdge.evidence_ref)
      : undefined;
    const link = snapshot?.links?.find(l => l.link_id === snapshotEdge.id);
    return {
      futureLabel: snapshotEdge.id,
      futureObservedAt: backedEvent?.observed_at ?? link?.valid_from ?? null,
    };
  }

  if (selected.startsWith('project:')) {
    const pid = selected.slice('project:'.length);
    const earliest = ordered.find(e => e.entity_json.project_id === pid);
    return { futureLabel: `项目 ${pid}`, futureObservedAt: earliest?.observed_at ?? null };
  }
  if (selected.startsWith('seat:')) {
    const sid = selected.slice('seat:'.length);
    const earliest = ordered.find(e => e.entity_json.agy_seat === sid);
    return { futureLabel: `seat:${sid}`, futureObservedAt: earliest?.observed_at ?? null };
  }
  if (selected.startsWith('item:')) {
    const parts = selected.split(':');
    if (parts.length >= 4) {
      const proj = parts[1] === '_' ? undefined : decodeURIComponent(parts[1]);
      const type = parts[2];
      const itemId = parts.slice(3).join(':');
      const earliest = ordered.find(e => {
        if (proj !== undefined && e.entity_json.project_id !== proj) return false;
        if (type === 'task') return e.entity_json.task_id === itemId;
        if (type === 'item') return e.entity_json.item_id === itemId;
        if (type === 'session') return e.entity_json.session_id === itemId;
        return false;
      });
      return { futureLabel: `${type}:${itemId}`, futureObservedAt: earliest?.observed_at ?? null };
    }
  }

  return { futureLabel: null, futureObservedAt: null };
}

export function resolveInspectorSubject(params: {
  selected: string | null;
  view: Snapshot | null;
  ordered: EventRow[];
  gapIntervals: GapInterval[];
  replayAt: number | null;
  snapshot?: Snapshot | null;
  atIso?: string;
}): InspectorSubject {
  const { selected, view, ordered, gapIntervals, replayAt, snapshot } = params;
  const viewNode = selected ? view?.nodes.find(n => n.id === selected) : undefined;
  const virtualSeatNode: GraphNode | undefined =
    !viewNode && selected && selected.startsWith('seat:') && isSeatId(selected.slice(5))
      ? {
          id: selected,
          label: selected.slice(5),
          kind: 'seat',
          seat: selected.slice(5) as SeatId,
          x: 0,
          y: 0,
        }
      : undefined;
  const node = viewNode ?? virtualSeatNode;

  const viewEdge = selected ? view?.edges.find(e => e.id === selected) : undefined;
  const backingLink =
    !viewEdge && selected ? snapshot?.links?.find(l => l.link_id === selected) : undefined;
  const virtualEdge: GraphEdge | undefined = backingLink
    ? {
        id: backingLink.link_id,
        from: `${backingLink.from_type}:${backingLink.from_id}`,
        to: `${backingLink.to_type}:${backingLink.to_id}`,
        kind:
          backingLink.confidence !== 'exact' || !backingLink.evidence_ref
            ? 'inferred'
            : backingLink.relation === 'message'
              ? 'message'
              : 'dependency',
        confidence: backingLink.confidence,
        evidence_ref: backingLink.evidence_ref,
      }
    : undefined;
  const edge = viewEdge ?? virtualEdge;
  const foundInView = selected ? view?.events.find(e => e.event_id === selected) : undefined;
  const foundGapFallback =
    !foundInView && selected
      ? (gapIntervals.find(g => g.event.event_id === selected)?.event ??
        ordered.find(e => e.event_id === selected && isGapEvent(e)))
      : undefined;
  const found = foundInView ?? foundGapFallback;

  const activeGaps = findActiveGaps(gapIntervals, replayAt);
  const linkedEventId = node?.event_id ?? edge?.evidence_ref ?? undefined;
  const linkedEvent = linkedEventId
    ? (view?.events.find(e => e.event_id === linkedEventId) ??
      gapIntervals.find(g => g.event.event_id === linkedEventId)?.event ??
      ordered.find(e => e.event_id === linkedEventId && isGapEvent(e)))
    : undefined;

  // Never mask an explicitly selected future node/event with an active gap event.
  const evidence = found ?? linkedEvent ?? (!selected ? activeGaps[0]?.event : undefined);
  const primaryGap =
    evidence && isGapEvent(evidence)
      ? (gapIntervals.find(g => g.event.event_id === evidence.event_id) ?? null)
      : null;
  const secondaryActiveGaps = activeGaps.filter(g => g.event.event_id !== evidence?.event_id);
  const hasSubject = Boolean(selected || evidence || activeGaps.length > 0);
  const notOccurredYet = Boolean(selected && replayAt !== null && !node && !edge && !evidence);
  const futureMeta =
    notOccurredYet && selected
      ? findFutureSubjectMeta(selected, ordered, snapshot)
      : { futureLabel: null, futureObservedAt: null };

  return {
    node,
    edge,
    found,
    evidence,
    activeGaps,
    primaryGap,
    secondaryActiveGaps,
    hasSubject,
    notOccurredYet,
    futureLabel: futureMeta.futureLabel,
    futureObservedAt: futureMeta.futureObservedAt,
  };
}

function collectSeedKeys(
  evidence?: EventRow,
  node?: GraphNode,
): {
  allKeys: Set<string>;
  traversalKeys: Set<string>;
  identityRefs: { type: string; id: string }[];
  evidenceIdentityRefs: { type: string; id: string }[];
  entityTags: string[];
} {
  const allKeys = new Set<string>();
  const traversalKeys = new Set<string>();
  const identityRefs: { type: string; id: string }[] = [];
  const evidenceIdentityRefs: { type: string; id: string }[] = [];
  const entityTags: string[] = [];

  const addTag = (
    type: string,
    id: string,
    label: string,
    isIdentity: boolean,
    fromEvidence: boolean,
  ) => {
    const key = entityKey(type, id);
    if (!allKeys.has(key)) {
      allKeys.add(key);
      entityTags.push(label);
      if (isIdentity) identityRefs.push({ type, id });
    }
    if (fromEvidence) {
      traversalKeys.add(key);
      if (isIdentity && !evidenceIdentityRefs.some(r => r.type === type && r.id === id)) {
        evidenceIdentityRefs.push({ type, id });
      }
    }
  };

  const ent = evidence?.entity_json;
  if (ent) {
    if (ent.project_id) addTag('project', ent.project_id, `project:${ent.project_id}`, false, true);
    if (ent.task_id) addTag('task', ent.task_id, `task:${ent.task_id}`, false, true);
    if (ent.item_id) addTag('item', ent.item_id, `item:${ent.item_id}`, false, true);
    if (ent.dispatch_id)
      addTag('dispatch', ent.dispatch_id, `dispatch:${ent.dispatch_id}`, false, true);
    if (ent.bot_id) addTag('bot', ent.bot_id, `bot:${ent.bot_id}`, true, true);
    if (ent.session_id) addTag('session', ent.session_id, `session:${ent.session_id}`, true, true);
    if (ent.agy_seat) addTag('seat', ent.agy_seat, `seat:${ent.agy_seat}`, true, true);
  }

  const preferEvidenceTraversal = evidenceIdentityRefs.length > 0;
  if (node) {
    if (node.seat) {
      addTag('seat', node.seat, `seat:${node.seat}`, true, !preferEvidenceTraversal);
    }
    if (node.project_id) {
      addTag('project', node.project_id, `project:${node.project_id}`, false, true);
    }
    if (node.id.startsWith('project:')) {
      const pid = node.id.slice('project:'.length);
      if (pid) addTag('project', pid, `project:${pid}`, false, true);
    } else if (node.id.startsWith('seat:')) {
      const sid = node.id.slice('seat:'.length);
      if (sid) addTag('seat', sid, `seat:${sid}`, true, !preferEvidenceTraversal);
    } else if (node.id.startsWith('item:')) {
      const parts = node.id.split(':');
      if (parts.length >= 4) {
        const type = parts[2];
        const id = parts.slice(3).join(':');
        if (type && id) {
          addTag(type, id, `${type}:${id}`, type === 'session' || type === 'bot', true);
        }
      }
    }
  }

  if (traversalKeys.size === 0) {
    for (const key of allKeys) traversalKeys.add(key);
  }

  return { allKeys, traversalKeys, identityRefs, evidenceIdentityRefs, entityTags };
}

function isLinkActiveAt(link: LinkRow, atIso: string): boolean {
  return link.valid_from <= atIso && (!link.valid_to || link.valid_to > atIso);
}

function isRejectedIdentityLink(link: LinkRow): boolean {
  return IDENTITY_DENY_RE.test(link.from_type) || IDENTITY_DENY_RE.test(link.to_type);
}

function collectMultiHopLinks(
  allLinks: LinkRow[],
  traversalSeeds: Set<string>,
  evidence?: EventRow,
  edge?: GraphEdge,
  hasEvidenceIdentityRefs = false,
): {
  links: LinkRow[];
  rejectedLinks: LinkRow[];
} {
  const chosen = new Map<string, LinkRow>();
  const rejected = new Map<string, LinkRow>();

  const edgeBacking = edge ? allLinks.find(l => l.link_id === edge.id) : undefined;
  const effectiveSeeds = new Set(traversalSeeds);
  if (edgeBacking) {
    chosen.set(edgeBacking.link_id, edgeBacking);
    const fromKey = entityKey(edgeBacking.from_type, edgeBacking.from_id);
    const toKey = entityKey(edgeBacking.to_type, edgeBacking.to_id);
    if (!hasEvidenceIdentityRefs || !fromKey.startsWith('seat:')) effectiveSeeds.add(fromKey);
    if (!hasEvidenceIdentityRefs || !toKey.startsWith('seat:')) effectiveSeeds.add(toKey);
  }

  if (evidence) {
    for (const l of allLinks) {
      if (l.evidence_ref === evidence.event_id) {
        chosen.set(l.link_id, l);
      }
    }
  }

  // Record direct non-binding association edges touching initial seeds.
  for (const l of allLinks) {
    const a = entityKey(l.from_type, l.from_id);
    const b = entityKey(l.to_type, l.to_id);
    if (!effectiveSeeds.has(a) && !effectiveSeeds.has(b)) continue;
    if (isRejectedIdentityLink(l)) {
      rejected.set(l.link_id, l);
      chosen.set(l.link_id, l);
    } else if (l.relation !== 'binding') {
      chosen.set(l.link_id, l);
    }
  }

  // Multi-hop BFS strictly across binding edges (never traversing shared account/credential nodes).
  // Treat seat:* as a BFS sink at depth > 0 so inspecting one session/bot event does not pull sibling sessions.
  const bindingAdj = new Map<string, { nextKey: string; link: LinkRow }[]>();
  for (const l of allLinks) {
    if (l.relation !== 'binding' || isRejectedIdentityLink(l)) continue;
    const a = entityKey(l.from_type, l.from_id);
    const b = entityKey(l.to_type, l.to_id);
    const listA = bindingAdj.get(a) ?? [];
    listA.push({ nextKey: b, link: l });
    bindingAdj.set(a, listA);
    const listB = bindingAdj.get(b) ?? [];
    listB.push({ nextKey: a, link: l });
    bindingAdj.set(b, listB);
  }

  const queue = [...effectiveSeeds].map(k => ({ key: k, depth: 0 }));
  const visited = new Set<string>(effectiveSeeds);
  while (queue.length > 0 && visited.size < 64) {
    const current = queue.shift()!;
    if (current.depth >= 6) continue;
    if (current.depth > 0 && current.key.startsWith('seat:')) continue;
    for (const step of bindingAdj.get(current.key) ?? []) {
      chosen.set(step.link.link_id, step.link);
      if (!visited.has(step.nextKey)) {
        visited.add(step.nextKey);
        if (!step.nextKey.startsWith('seat:')) {
          queue.push({ key: step.nextKey, depth: current.depth + 1 });
        }
      }
    }
  }

  return {
    links: [...chosen.values()],
    rejectedLinks: [...rejected.values()],
  };
}

function findReachableSeats(
  identityRefs: { type: string; id: string }[],
  allLinks: LinkRow[],
  atIso: string,
): SeatId[] {
  const adj = new Map<string, string[]>();
  for (const l of allLinks) {
    if (
      l.confidence !== 'exact' ||
      l.relation !== 'binding' ||
      !l.evidence_ref ||
      !isLinkActiveAt(l, atIso) ||
      isRejectedIdentityLink(l)
    ) {
      continue;
    }
    const a = entityKey(l.from_type, l.from_id);
    const b = entityKey(l.to_type, l.to_id);
    adj.set(a, [...(adj.get(a) ?? []), b]);
    adj.set(b, [...(adj.get(b) ?? []), a]);
  }
  const seats = new Set<SeatId>();
  const queue = identityRefs.map(r => entityKey(r.type, r.id));
  const seen = new Set<string>();
  while (queue.length > 0 && seen.size < 200) {
    const current = queue.shift()!;
    if (seen.has(current)) continue;
    seen.add(current);
    if (current.startsWith('seat:')) {
      const candidate = current.slice(5);
      if (isSeatId(candidate)) seats.add(candidate);
    }
    for (const next of adj.get(current) ?? []) {
      if (!seen.has(next)) queue.push(next);
    }
  }
  return [...seats];
}

export function resolveEventSeatLabels(
  ordered: EventRow[],
  links: LinkRow[],
  atIso: string,
  isReplay: boolean,
): Map<string, string> {
  const labels = new Map<string, string>();
  const cache = new Map<string, { seat: SeatId | null; reason: string }>();

  for (const event of ordered) {
    if (isGapEvent(event)) {
      labels.set(event.event_id, isOpenGapEvent(event) ? '进行中缺口' : '全局缺口');
      continue;
    }
    const ent = event.entity_json;
    if (event.confidence === 'exact') {
      const refs: { type: string; id: string }[] = [];
      if (ent.bot_id) refs.push({ type: 'bot', id: ent.bot_id });
      if (ent.session_id) refs.push({ type: 'session', id: ent.session_id });
      if (ent.agy_seat) refs.push({ type: 'seat', id: ent.agy_seat });

      if (refs.length > 0) {
        const effectiveAt = isReplay ? atIso : atIso >= event.observed_at ? atIso : event.observed_at;
        const cacheKey = `${effectiveAt}|${ent.bot_id ?? ''}|${ent.session_id ?? ''}|${ent.agy_seat ?? ''}`;
        let resolved = cache.get(cacheKey);
        if (!resolved) {
          const out = resolveSeat(refs, links, effectiveAt);
          resolved = { seat: out.seat, reason: out.reason };
          cache.set(cacheKey, resolved);
        }
        if (resolved.seat) {
          labels.set(
            event.event_id,
            ent.agy_seat === resolved.seat ? resolved.seat : `${resolved.seat} · 绑定`,
          );
          continue;
        }
        if (resolved.reason === '绑定冲突') {
          labels.set(event.event_id, '绑定冲突');
          continue;
        }
      }
    }

    labels.set(event.event_id, ent.agy_seat ?? '未关联');
  }

  return labels;
}

export function buildEvidenceChain(params: {
  selected: string | null;
  evidence?: EventRow;
  node?: GraphNode;
  edge?: GraphEdge;
  primaryGap: GapInterval | null;
  view: Snapshot | null;
  snapshot: Snapshot | null;
  atIso: string;
  isReplay: boolean;
  notOccurredYet?: boolean;
  futureLabel?: string | null;
  futureObservedAt?: string | null;
}): EvidenceChainModel {
  const {
    selected,
    evidence,
    node,
    edge,
    primaryGap,
    view,
    snapshot,
    atIso,
    isReplay,
    notOccurredYet = false,
    futureLabel = null,
    futureObservedAt = null,
  } = params;

  if (notOccurredYet) {
    const atLocal = formatLocalDateTime(atIso) || atIso;
    const futureLocal = futureObservedAt
      ? formatLocalDateTime(futureObservedAt) || futureObservedAt
      : null;
    return {
      sourceStage: {
        hasSource: false,
        summary: futureLocal
          ? `所选对象在当前回放时刻尚未产生记录（首次观测于 ${futureLocal}）`
          : '所选对象在当前回放时刻尚未产生记录',
        instanceLabel: '实例: 尚未产生',
        eventMeta: futureLabel ? `对象: ${futureLabel}` : `选择项: ${selected ?? '未知'}`,
        evidenceTypeLabel: '当前回放时刻尚无生效事件',
        versionLabel: '版本指纹: —',
        healthLabel: '历史回放时刻来源健康不可重建',
        timeNote: `当前回放时刻: ${atLocal}`,
      },
      bindingStage: {
        entityTags: [],
        seatPath: '所选对象在当前回放时刻尚未生效（待后续观测记录产生）',
        relatedLinks: [],
        summaryText: '当前回放时刻无生效绑定边',
      },
      confidenceStage: {
        effective: 'unknown',
        badgeLabel: '未知（回放时刻尚未发生）',
        basisText: '回放游标早于所选节点或事件的首次观测时间，当前时刻尚无生效证据。',
        isUncertain: true,
      },
      conflictStage: {
        severity: 'unlinked',
        headline: '所选对象在当前回放时刻尚未产生记录',
        reasons: [
          futureLocal
            ? `首次记录产生于 ${futureLocal}，晚于当前回放时刻 ${atLocal}。`
            : `截至回放时刻 ${atLocal} 尚未观测到该对象记录。`,
          '向后拖动回放时间轴或点击 LIVE 可查看其生效后的完整关联证据链。',
        ],
        conflictingSeats: [],
        rejectedCredentialNote: null,
      },
    };
  }

  const allLinks = snapshot?.links ?? view?.links ?? [];
  const { traversalKeys, identityRefs, evidenceIdentityRefs, entityTags } = collectSeedKeys(
    evidence,
    node,
  );
  const { links: collectedLinks, rejectedLinks } = collectMultiHopLinks(
    allLinks,
    traversalKeys,
    evidence,
    edge,
    evidenceIdentityRefs.length > 0,
  );

  const relatedLinks: RelatedLink[] = collectedLinks.map(link => ({
    link,
    activeAtReplay: isLinkActiveAt(link, atIso),
    rejectedIdentity: isRejectedIdentityLink(link),
    relationLabel: RELATION_LABELS[link.relation] ?? '其他关联',
    confidenceLabel: CONFIDENCE_LABELS[link.confidence] ?? '未知',
    isEdgeBacking: Boolean(edge && link.link_id === edge.id),
    isDirectEvidence: Boolean(evidence && link.evidence_ref === evidence.event_id),
  }));

  // Stage 1: Source (intentionally avoids duplicating exact evidence.source / source_key tokens).
  const sourceHealth = evidence
    ? view?.sources.find(s => s.id === evidence.source_instance)
    : undefined;
  const healthLabel = isReplay
    ? '历史回放时刻来源健康不可重建'
    : sourceHealth
      ? sourceHealth.stale
        ? `当前健康: ${sourceHealth.message}（已过期）`
        : `当前健康: ${sourceHealth.message}`
      : '未登记来源健康条目';

  const sourceStage = evidence
    ? {
        hasSource: true,
        summary: primaryGap
          ? primaryGap.isOpen
            ? `进行中开放缺口来自实例 ${evidence.source_instance}`
            : `缺口记录来自实例 ${evidence.source_instance}`
          : `观测记录来自实例 ${evidence.source_instance}`,
        instanceLabel: `实例: ${evidence.source_instance}`,
        eventMeta: `事件 #${evidence.event_id} · seq ${evidence.seq ?? '未分配'}`,
        evidenceTypeLabel: EVIDENCE_TYPE_LABELS[evidence.evidence_type] ?? evidence.evidence_type,
        versionLabel: `版本指纹: ${evidence.source_version ?? '未标记'}`,
        healthLabel,
        timeNote: `观测于 ${formatLocalDateTime(evidence.observed_at) || evidence.observed_at}${evidence.source_time ? ` · 源时间 ${formatLocalDateTime(evidence.source_time) || evidence.source_time}` : ' · 源时间未知'}`,
      }
    : {
        hasSource: false,
        summary: edge?.evidence_ref
          ? `关联证据 #${edge.evidence_ref} 在当前快照窗口内缺失`
          : '无底层源事件（evidence_ref 为空）',
        instanceLabel: '实例: 未知',
        eventMeta: edge?.evidence_ref ? `引用 #${edge.evidence_ref}` : '无事件编号',
        evidenceTypeLabel: edge?.kind === 'inferred' ? '无直接观测事件（推断关系）' : '无直接观测事件',
        versionLabel: '版本指纹: 未知',
        healthLabel: isReplay ? '历史回放时刻来源健康不可重建' : '见当前来源健康列表',
        timeNote: edge ? `关联边 ID: ${edge.id}` : '无时间戳记录',
      };

  // Stage 2: Binding resolution (multi-hop; prefer event's own identity refs over node.seat).
  const resolutionRefs = evidenceIdentityRefs.length > 0 ? evidenceIdentityRefs : identityRefs;
  const resolution =
    evidence && !primaryGap
      ? evidence.confidence === 'exact'
        ? resolveSeat(resolutionRefs, allLinks, atIso)
        : { seat: null, confidence: 'unknown' as const, reason: '事件并非精确证据', evidence: [] }
      : node?.seat
        ? resolveSeat([{ type: 'seat', id: node.seat }], allLinks, atIso)
        : null;

  const seatPath = primaryGap
    ? primaryGap.isOpen
      ? '全局进行中开放缺口（不绑定单一席位）'
      : '全局时间窗口覆盖记录（不绑定单一席位）'
    : resolution?.seat
      ? resolution.evidence.length > 0
        ? `多跳绑定 → seat:${resolution.seat}（经由 ${resolution.evidence.map(id => `#${id}`).join(' → ')}）`
        : `源记录直连 → seat:${resolution.seat}`
      : '未闭合到唯一席位（不猜测归属）';

  const bindingStage = {
    entityTags,
    seatPath,
    relatedLinks,
    summaryText:
      relatedLinks.length > 0
        ? `追踪到 ${relatedLinks.length} 条关联/绑定边`
        : primaryGap
          ? '缺口记录无席位绑定边'
          : '未找到已记录的绑定边',
  };

  // Stage 3: Confidence.
  const effective: Confidence = evidence?.confidence ?? edge?.confidence ?? 'unknown';
  const confidenceStage = {
    effective,
    badgeLabel:
      effective === 'exact'
        ? '精确（可核验）'
        : effective === 'inferred'
          ? '推断（非确定因果）'
          : '未知（未证实/缺口）',
    basisText: primaryGap
      ? primaryGap.isOpen
        ? '该记录代表尚未恢复的开放态采集/容量缺口，区间内事实不可验证，置信度保持未知。'
        : '该记录代表采集或保留覆盖缺口，区间内事实不可验证，置信度保持未知。'
      : effective === 'exact'
        ? edge?.kind === 'inferred'
          ? '底层事件为精确观测，但当前所选拓扑边为推断关系，需单独核验。'
          : resolution?.seat
            ? '底层源事件与席位绑定链路均为精确证据。'
            : '源事件本身为精确观测，但当前未闭合到唯一席位绑定。'
        : effective === 'inferred'
          ? '关系或状态基于启发式/非精确关联推导，仅作排查线索，不能当作确定因果。'
          : '缺乏精确证据或位于未关联/缺口窗口内，保持未知状态，不猜测补全。',
    isUncertain: effective !== 'exact' || Boolean(primaryGap) || edge?.kind === 'inferred',
  };

  // Stage 4: Conflict / unlinked reasons.
  const unlinkedMap = new Map<string, string>();
  const targetEventIds = new Set<string>();
  if (evidence?.event_id) targetEventIds.add(evidence.event_id);
  if (edge?.evidence_ref) targetEventIds.add(edge.evidence_ref);
  if (selected && !node && !edge) targetEventIds.add(selected);

  for (const list of [view?.unlinked ?? [], snapshot?.unlinked ?? []]) {
    for (const entry of list) {
      if (targetEventIds.has(entry.event_id)) {
        unlinkedMap.set(`${entry.event_id}::${entry.reason}`, entry.reason);
      }
    }
  }
  const unlinkedReasons = [...unlinkedMap.values()];
  const conflictingSeats =
    !primaryGap && resolutionRefs.length > 0 && resolution?.reason === '绑定冲突'
      ? findReachableSeats(resolutionRefs, allLinks, atIso)
      : [];
  const rejectedCredentialNote =
    rejectedLinks.length > 0
      ? `已排除 ${rejectedLinks.length} 条共享账号/Keychain 边（不作为席位身份证据）`
      : null;

  let conflictStage: EvidenceChainModel['conflictStage'];
  if (primaryGap) {
    conflictStage = {
      severity: 'gap',
      headline: primaryGap.isOpen
        ? `${primaryGap.badgeLabel} · 尚未恢复`
        : `${primaryGap.badgeLabel} · 数据缺失`,
      reasons: [
        `区间: ${formatLocalDateTime(primaryGap.fromIso) || primaryGap.fromIso} → ${primaryGap.isOpen ? `${formatLocalDateTime(primaryGap.toIso) || primaryGap.toIso}（持续中）` : formatLocalDateTime(primaryGap.toIso) || primaryGap.toIso} (${formatDuration(primaryGap.durationMs)})`,
        ...(primaryGap.seqRange ? [`裁剪序号范围: ${primaryGap.seqRange}`] : []),
        primaryGap.detailLabel,
      ],
      conflictingSeats: [],
      rejectedCredentialNote,
    };
  } else if (conflictingSeats.length > 1 || unlinkedReasons.includes('绑定冲突')) {
    conflictStage = {
      severity: 'conflict',
      headline: '绑定冲突 · 保持未关联',
      reasons: [
        ...(conflictingSeats.length > 1
          ? [`候选席位冲突: ${conflictingSeats.join(' vs ')}`]
          : []),
        ...unlinkedReasons,
        '存在多条相互矛盾的精确席位绑定，拒绝猜测归属。',
      ],
      conflictingSeats,
      rejectedCredentialNote,
    };
  } else if (unlinkedReasons.length > 0) {
    conflictStage = {
      severity: 'unlinked',
      headline: `未关联 / 关联受限（${unlinkedReasons.length} 项）`,
      reasons: unlinkedReasons,
      conflictingSeats: [],
      rejectedCredentialNote,
    };
  } else if (edge && (edge.kind === 'inferred' || !edge.evidence_ref)) {
    conflictStage = {
      severity: 'inferred',
      headline: '推断关系 · 缺少直接确定性证据',
      reasons: [
        edge.evidence_ref
          ? `关联边引用证据 #${edge.evidence_ref}，但关系本身为推断级别。`
          : '推断边缺少底层 evidence_ref，并非确定因果关系。',
      ],
      conflictingSeats: [],
      rejectedCredentialNote,
    };
  } else if (resolution && !resolution.seat && evidence) {
    conflictStage = {
      severity: 'unlinked',
      headline: '未关联 · 尚未绑定唯一席位',
      reasons: [resolution.reason],
      conflictingSeats: [],
      rejectedCredentialNote,
    };
  } else {
    conflictStage = {
      severity: 'clean',
      headline: '无冲突 · 关联证据链闭合',
      reasons: [
        relatedLinks.length > 0
          ? '未检测到绑定冲突或未关联告警。'
          : '当前记录未见冲突告警（若需关系证明，请检查是否存在对应绑定边）。',
      ],
      conflictingSeats: [],
      rejectedCredentialNote,
    };
  }

  return {
    sourceStage,
    bindingStage,
    confidenceStage,
    conflictStage,
  };
}
