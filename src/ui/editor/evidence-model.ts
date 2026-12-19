import {
  SEATS,
  type Confidence,
  type EventRow,
  type GraphEdge,
  type GraphNode,
  type JsonValue,
  type LinkRow,
  type SeatId,
  type Snapshot,
} from '../../protocol';
import { resolveSeat } from '../../worker/domain/links';

export type GapCategory = 'retention' | 'capacity' | 'collector' | 'other';

export interface GapInterval {
  event: EventRow;
  fromMs: number;
  toMs: number;
  fromIso: string;
  toIso: string;
  durationMs: number;
  isPointFallback: boolean;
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

export function parseRawGap(event: EventRow): RawGapBounds {
  const observedMs = parseFiniteTime(event.observed_at) ?? 0;
  const payload = event.payload_redacted ?? {};
  const parsedFrom = parseFiniteTime(payload.from);
  const parsedTo = parseFiniteTime(payload.to);
  const rawFrom = parsedFrom ?? observedMs;
  const rawTo = parsedTo ?? observedMs;
  const fromMs = Math.min(rawFrom, rawTo);
  const toMs = Math.max(rawFrom, rawTo);
  const durationMs = Math.max(0, toMs - fromMs);
  const rawReason = payload.reason;
  const reason = typeof rawReason === 'string' && rawReason.trim() ? rawReason.trim() : null;
  const { category, badgeLabel, detailLabel } = classifyGapReason(reason);
  const firstSeq = typeof payload.first_seq === 'number' && Number.isFinite(payload.first_seq) ? payload.first_seq : null;
  const lastSeq = typeof payload.last_seq === 'number' && Number.isFinite(payload.last_seq) ? payload.last_seq : null;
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
    reason,
    category,
    badgeLabel,
    detailLabel,
    seqRange,
  };
}

export function computeTimelineDomain(ordered: EventRow[], fallbackIso?: string): TimelineDomain {
  const fallbackMs = parseFiniteTime(fallbackIso) ?? Date.now();
  let minMs = Infinity;
  let maxMs = -Infinity;
  const stepSet = new Set<number>();

  for (const event of ordered) {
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

export function buildGapIntervals(ordered: EventRow[], start: number, end: number): GapInterval[] {
  const span = Math.max(end - start, 1);
  return ordered
    .filter(isGapEvent)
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
  if (replayAt === null) return [];
  return gaps.filter(gap => replayAt >= gap.fromMs && replayAt <= gap.toMs);
}

export function resolveInspectorSubject(params: {
  selected: string | null;
  view: Snapshot | null;
  ordered: EventRow[];
  gapIntervals: GapInterval[];
  replayAt: number | null;
}): InspectorSubject {
  const { selected, view, ordered, gapIntervals, replayAt } = params;
  const node = selected ? view?.nodes.find(n => n.id === selected) : undefined;
  const edge = selected ? view?.edges.find(e => e.id === selected) : undefined;
  const foundInView = selected ? view?.events.find(e => e.event_id === selected) : undefined;
  const foundGapFallback =
    !foundInView && selected
      ? ordered.find(e => e.event_id === selected && isGapEvent(e))
      : undefined;
  const found = foundInView ?? foundGapFallback;

  const activeGaps = findActiveGaps(gapIntervals, replayAt);
  const linkedEventId = node?.event_id ?? edge?.evidence_ref ?? undefined;
  const linkedEvent = linkedEventId
    ? (view?.events.find(e => e.event_id === linkedEventId) ??
      ordered.find(e => e.event_id === linkedEventId && isGapEvent(e)))
    : undefined;

  const evidence = found ?? linkedEvent ?? (!node && !edge ? activeGaps[0]?.event : undefined);
  const primaryGap =
    evidence && isGapEvent(evidence)
      ? (gapIntervals.find(g => g.event.event_id === evidence.event_id) ?? null)
      : null;
  const secondaryActiveGaps = activeGaps.filter(
    g => g.event.event_id !== evidence?.event_id,
  );
  const hasSubject = Boolean(selected || evidence || activeGaps.length > 0);

  return {
    node,
    edge,
    found,
    evidence,
    activeGaps,
    primaryGap,
    secondaryActiveGaps,
    hasSubject,
  };
}

function collectSeedKeys(evidence?: EventRow, node?: GraphNode): {
  allKeys: Set<string>;
  identityRefs: { type: string; id: string }[];
  entityTags: string[];
} {
  const allKeys = new Set<string>();
  const identityRefs: { type: string; id: string }[] = [];
  const entityTags: string[] = [];
  const addTag = (type: string, id: string, label: string, isIdentity: boolean) => {
    const key = entityKey(type, id);
    if (!allKeys.has(key)) {
      allKeys.add(key);
      entityTags.push(label);
      if (isIdentity) identityRefs.push({ type, id });
    }
  };

  const ent = evidence?.entity_json;
  if (ent) {
    if (ent.project_id) addTag('project', ent.project_id, `project:${ent.project_id}`, false);
    if (ent.task_id) addTag('task', ent.task_id, `task:${ent.task_id}`, false);
    if (ent.item_id) addTag('item', ent.item_id, `item:${ent.item_id}`, false);
    if (ent.dispatch_id) addTag('dispatch', ent.dispatch_id, `dispatch:${ent.dispatch_id}`, false);
    if (ent.bot_id) addTag('bot', ent.bot_id, `bot:${ent.bot_id}`, true);
    if (ent.session_id) addTag('session', ent.session_id, `session:${ent.session_id}`, true);
    if (ent.agy_seat) addTag('seat', ent.agy_seat, `seat:${ent.agy_seat}`, true);
  }

  if (node) {
    if (node.seat) addTag('seat', node.seat, `seat:${node.seat}`, true);
    if (node.project_id) addTag('project', node.project_id, `project:${node.project_id}`, false);
    if (node.id.startsWith('project:')) {
      const pid = node.id.slice('project:'.length);
      if (pid) addTag('project', pid, `project:${pid}`, false);
    } else if (node.id.startsWith('seat:')) {
      const sid = node.id.slice('seat:'.length);
      if (sid) addTag('seat', sid, `seat:${sid}`, true);
    } else if (node.id.startsWith('item:')) {
      const parts = node.id.split(':');
      if (parts.length >= 4) {
        const type = parts[2];
        const id = parts.slice(3).join(':');
        if (type && id) addTag(type, id, `${type}:${id}`, type === 'session' || type === 'bot');
      }
    }
  }

  return { allKeys, identityRefs, entityTags };
}

function isLinkActiveAt(link: LinkRow, atIso: string): boolean {
  return link.valid_from <= atIso && (!link.valid_to || link.valid_to > atIso);
}

function isRejectedIdentityLink(link: LinkRow): boolean {
  return IDENTITY_DENY_RE.test(link.from_type) || IDENTITY_DENY_RE.test(link.to_type);
}

function collectMultiHopLinks(
  allLinks: LinkRow[],
  seedKeys: Set<string>,
  evidence?: EventRow,
  edge?: GraphEdge,
): {
  links: LinkRow[];
  rejectedLinks: LinkRow[];
} {
  const chosen = new Map<string, LinkRow>();
  const rejected = new Map<string, LinkRow>();

  const edgeBacking = edge ? allLinks.find(l => l.link_id === edge.id) : undefined;
  const effectiveSeeds = new Set(seedKeys);
  if (edgeBacking) {
    chosen.set(edgeBacking.link_id, edgeBacking);
    effectiveSeeds.add(entityKey(edgeBacking.from_type, edgeBacking.from_id));
    effectiveSeeds.add(entityKey(edgeBacking.to_type, edgeBacking.to_id));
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
    for (const step of bindingAdj.get(current.key) ?? []) {
      chosen.set(step.link.link_id, step.link);
      if (!visited.has(step.nextKey)) {
        visited.add(step.nextKey);
        queue.push({ key: step.nextKey, depth: current.depth + 1 });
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
}): EvidenceChainModel {
  const { selected, evidence, node, edge, primaryGap, view, snapshot, atIso, isReplay } = params;
  const allLinks = snapshot?.links ?? view?.links ?? [];
  const { allKeys, identityRefs, entityTags } = collectSeedKeys(evidence, node);
  const { links: collectedLinks, rejectedLinks } = collectMultiHopLinks(
    allLinks,
    allKeys,
    evidence,
    edge,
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
          ? `缺口记录来自实例 ${evidence.source_instance}`
          : `观测记录来自实例 ${evidence.source_instance}`,
        instanceLabel: `实例: ${evidence.source_instance}`,
        eventMeta: `事件 #${evidence.event_id} · seq ${evidence.seq ?? '未分配'}`,
        evidenceTypeLabel: EVIDENCE_TYPE_LABELS[evidence.evidence_type] ?? evidence.evidence_type,
        versionLabel: `版本指纹: ${evidence.source_version ?? '未标记'}`,
        healthLabel,
        timeNote: `观测于 ${evidence.observed_at}${evidence.source_time ? ` · 源时间 ${evidence.source_time}` : ' · 源时间未知'}`,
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

  // Stage 2: Binding resolution (multi-hop).
  const resolution =
    evidence && !primaryGap
      ? evidence.confidence === 'exact'
        ? resolveSeat(identityRefs, allLinks, atIso)
        : { seat: null, confidence: 'unknown' as const, reason: '事件并非精确证据', evidence: [] }
      : node?.seat
        ? resolveSeat([{ type: 'seat', id: node.seat }], allLinks, atIso)
        : null;

  const seatPath = primaryGap
    ? '全局时间窗口覆盖记录（不绑定单一席位）'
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
      ? '该记录代表采集或保留覆盖缺口，区间内事实不可验证，置信度保持未知。'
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
    !primaryGap && identityRefs.length > 0 && resolution?.reason === '绑定冲突'
      ? findReachableSeats(identityRefs, allLinks, atIso)
      : [];
  const rejectedCredentialNote =
    rejectedLinks.length > 0
      ? `已排除 ${rejectedLinks.length} 条共享账号/Keychain 边（不作为席位身份证据）`
      : null;

  let conflictStage: EvidenceChainModel['conflictStage'];
  if (primaryGap) {
    conflictStage = {
      severity: 'gap',
      headline: `${primaryGap.badgeLabel} · 数据缺失`,
      reasons: [
        `区间: ${primaryGap.fromIso} → ${primaryGap.toIso} (${formatDuration(primaryGap.durationMs)})`,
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
