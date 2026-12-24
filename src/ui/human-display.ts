import {
  SEATS,
  type Confidence,
  type EventRow,
  type GraphEdge,
  type GraphNode,
  type LinkRow,
  type SeatId,
  type SeatState,
  type SeatView,
  type Snapshot,
  type TimelineKind,
} from '../protocol';
import { resolveSeat } from '../worker/domain/links';
import {
  formatCompactTokens,
  formatTps,
  type SeatTelemetrySummary,
} from './telemetry';

export type AvatarTone = 'gold' | 'purple' | 'blue' | 'teal' | 'pink' | 'gray';
export type DisplaySeatState = SeatState | 'waiting';
export type StatusTone = 'working' | 'waiting' | 'external_wait' | 'review' | 'muted';
export type PrimaryStatusBucket = 'working' | 'attention' | 'idle' | 'gap';
export type LiveStatusSource = 'live_agents' | 'host_event' | 'historical' | null;

export interface SeatMeta {
  id: SeatId;
  roleName: string;
  roleSub: string;
  mark: string;
  tone: AvatarTone;
  stage: 1 | 2 | 3;
}

export const SEAT_META: Record<SeatId, SeatMeta> = {
  assistant: {
    id: 'assistant',
    roleName: '主秘书',
    roleSub: '范围与决策汇总',
    mark: 'A',
    tone: 'gold',
    stage: 1,
  },
  coordinator: {
    id: 'coordinator',
    roleName: '协调者',
    roleSub: '任务拆分与调度',
    mark: 'C',
    tone: 'purple',
    stage: 1,
  },
  'worker-a': {
    id: 'worker-a',
    roleName: 'Worker A',
    roleSub: '并行实现与推进',
    mark: 'WA',
    tone: 'blue',
    stage: 2,
  },
  'worker-b': {
    id: 'worker-b',
    roleName: 'Worker B',
    roleSub: '并行实现与推进',
    mark: 'WB',
    tone: 'teal',
    stage: 2,
  },
  qa: {
    id: 'qa',
    roleName: '只读盲审 QA',
    roleSub: '独立验收与回归',
    mark: 'QA',
    tone: 'pink',
    stage: 3,
  },
  scout: {
    id: 'scout',
    roleName: '侦察与限额替补',
    roleSub: '只读探查与替补',
    mark: 'SC',
    tone: 'gray',
    stage: 3,
  },
};

export const SEAT_STAGE_GROUPS: readonly {
  stage: 1 | 2 | 3;
  code: string;
  title: string;
  seats: readonly SeatId[];
}[] = [
  { stage: 1, code: '01', title: '协调与决定', seats: ['assistant', 'coordinator'] },
  { stage: 2, code: '02', title: '并行推进', seats: ['worker-a', 'worker-b'] },
  { stage: 3, code: '03', title: '审核与侦察', seats: ['qa', 'scout'] },
];

export interface ParallelWorkItem {
  key: string;
  projectId: string | null;
  projectName: string;
  taskTitle: string;
  stateLabel: string;
  selectId: string;
}

export interface RoleCardModel {
  id: SeatId;
  meta: SeatMeta;
  state: DisplaySeatState;
  statusLabel: string;
  statusTone: StatusTone;
  primaryBucket: PrimaryStatusBucket;
  primaryStatusLabel: string;
  secondaryNote: string | null;
  recentCompletedTitle: string | null;
  liveActiveSessions: number | null;
  stateStartedAt: string | null;
  liveStatusSource: LiveStatusSource;
  vitalityLabel: string | null;
  taskTitle: string;
  hasExplicitTask: boolean;
  summary: string | null;
  projectLabel: string | null;
  projectIds: string[];
  projectNames: string[];
  parallelItems: ParallelWorkItem[];
  parallelCount: number;
  tagLabel: string | null;
  tagTone: 'waiting' | 'review' | 'neutral' | null;
  needsYouCount: number;
  qaRound: number | null;
  qaApplicable: boolean;
  selectId: string;
  telemetryText: string | null;
}

export interface ProjectMemberRow {
  seatId: SeatId;
  meta: SeatMeta;
  taskTitle: string;
  stateLabel: string;
  statusTone: StatusTone;
  primaryBucket: PrimaryStatusBucket;
  primaryStatusLabel: string;
  selectId: string;
}

export interface ProjectCardModel {
  key: string;
  projectId: string | null;
  projectName: string;
  subtitle: string;
  members: ProjectMemberRow[];
  footerText: string;
  needsYouCount: number;
  qaRound: number | null;
  hasBlocked: boolean;
  selectId: string;
}

export interface PanoramaConnector {
  id: string;
  fromSeat: SeatId;
  toSeat: SeatId;
  kind: 'dependency' | 'message' | 'inferred';
  confidence: Confidence;
  selectId: string;
  title: string;
  summary: string;
  timeLabel: string;
}

export interface MilestoneItem {
  id: string;
  event: EventRow;
  kind: TimelineKind;
  label: string;
  subLabel: string | null;
  seatId: SeatId | null;
  roleName: string | null;
  timeMs: number;
  timeLabel: string;
  positionPct: number;
}

export interface AttentionItem {
  id: string;
  seatId: SeatId;
  meta: SeatMeta;
  kind: 'decision' | 'blocked';
  title: string;
  summary: string;
  timeLabel: string;
  selectId: string;
}

export interface HandoffItem {
  id: string;
  fromSeat: SeatId | null;
  toSeat: SeatId | null;
  fromLabel: string;
  toLabel: string;
  title: string;
  summary: string | null;
  timeLabel: string;
  selectId: string;
  isQaFeedback: boolean;
}

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const WS_TOKEN_RE = /\bws-[0-9a-z_-]{4,}\b/i;
const HEX_HASH_RE = /(?:\b(?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{12,64}\b|\b[0-9a-f]{24,64}\b)/i;
const PREFIXED_ID_RE = /\b(?:msg|item|task|sess|session|bot|ev|link|dispatch|src|proj|w1)[_-][0-9a-z_-]+\b/i;
const PROTOCOL_NOISE_RE = /\b(?:seq|source_key|source_version|reset_required|events\.page|orca_session_id|open-gap|seq-hole)\b/i;
const LOCAL_PATH_RE = /(?:\/Users\/|\/home\/|[A-Za-z]:\\)/;
const RAW_GENERATED_LABEL_RE = /^(?:项目|任务|单据|会话)\s+(?:ws-|proj-|task-|item-|s-|bot-|src-|[0-9a-f-]{6,}|[\w-]+[_-]\w+)/i;

const MILESTONE_DEFAULT_LABELS: Record<Exclude<TimelineKind, 'other' | 'gap'>, string> = {
  assignment: '任务分派',
  handoff: '协作交接',
  decision: '等待确认',
  qa_feedback: 'QA 反馈',
  blocked: '推进受阻',
  completed: '阶段完成',
};

const VALID_TIMELINE_KINDS = new Set<TimelineKind>([
  'assignment',
  'handoff',
  'decision',
  'qa_feedback',
  'blocked',
  'completed',
  'gap',
  'other',
]);

export function getSeatMeta(seatId: SeatId): SeatMeta {
  return SEAT_META[seatId];
}

export function isSeatId(value: string): value is SeatId {
  return (SEATS as readonly string[]).includes(value);
}

export function containsMachineNoise(text: string): boolean {
  return (
    UUID_RE.test(text) ||
    WS_TOKEN_RE.test(text) ||
    HEX_HASH_RE.test(text) ||
    PREFIXED_ID_RE.test(text) ||
    PROTOCOL_NOISE_RE.test(text) ||
    LOCAL_PATH_RE.test(text)
  );
}

export function cleanHumanText(value: unknown, maxLen = 140): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  if (containsMachineNoise(normalized)) return null;
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function cleanHumanNodeLabel(
  label: string | null | undefined,
  _kind: GraphNode['kind'],
): string | null {
  const cleaned = cleanHumanText(label, 80);
  if (!cleaned) return null;
  if (RAW_GENERATED_LABEL_RE.test(cleaned)) return null;
  return cleaned;
}

let localDateTimeFormatter: Intl.DateTimeFormat | null | undefined;

function getLocalDateTimeParts(
  iso: string | null | undefined,
): {
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
  second: string;
} | null {
  if (!iso || typeof iso !== 'string') return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);

  if (localDateTimeFormatter === undefined) {
    try {
      localDateTimeFormatter = new Intl.DateTimeFormat(undefined, {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      });
    } catch {
      localDateTimeFormatter = null;
    }
  }

  if (localDateTimeFormatter) {
    try {
      const parts = localDateTimeFormatter.formatToParts(date);
      const map: Record<string, string> = {};
      for (const part of parts) {
        if (part.type !== 'literal') map[part.type] = part.value;
      }
      if (map.year && map.month && map.day && map.hour && map.minute && map.second) {
        const hour = map.hour === '24' ? '00' : map.hour.padStart(2, '0');
        return {
          year: map.year,
          month: map.month.padStart(2, '0'),
          day: map.day.padStart(2, '0'),
          hour,
          minute: map.minute.padStart(2, '0'),
          second: map.second.padStart(2, '0'),
        };
      }
    } catch {
      // Fallback to local Date getters below.
    }
  }

  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    year: String(date.getFullYear()),
    month: pad(date.getMonth() + 1),
    day: pad(date.getDate()),
    hour: pad(date.getHours()),
    minute: pad(date.getMinutes()),
    second: pad(date.getSeconds()),
  };
}

export function formatClockTime(iso: string | null | undefined): string {
  const p = getLocalDateTimeParts(iso);
  return p ? `${p.hour}:${p.minute}` : '';
}

export function formatClockTimeWithSeconds(iso: string | null | undefined): string {
  const p = getLocalDateTimeParts(iso);
  return p ? `${p.hour}:${p.minute}:${p.second}` : '';
}

export function formatLocalDateTime(iso: string | null | undefined): string {
  const p = getLocalDateTimeParts(iso);
  return p ? `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}` : '';
}

function compareEventsAsc(a: EventRow, b: EventRow): number {
  return (
    a.observed_at.localeCompare(b.observed_at) ||
    (a.seq ?? 0) - (b.seq ?? 0) ||
    a.event_id.localeCompare(b.event_id)
  );
}

function isGapLikeEvent(event: EventRow): boolean {
  return event.evidence_type === 'gap' || event.type === 'gap' || event.event_kind === 'gap';
}

export function isHumanNeedsYouEvent(ev: EventRow): boolean {
  if (isGapLikeEvent(ev)) return false;
  const payload = ev.payload_redacted ?? {};
  return (
    ev.type === 'needs_you' ||
    payload.state === 'waiting_human' ||
    payload.status === 'needs_you' ||
    payload.status === 'needs-you' ||
    payload.to_status === 'needs_you' ||
    payload.to_status === 'needs-you' ||
    payload.item_status === 'needs_you' ||
    payload.item_status === 'needs-you' ||
    payload.has_question_event === true ||
    ev.event_label === '等待你的决定' ||
    (ev.type === 'decision' &&
      payload.state !== 'waiting' &&
      ev.event_label !== '等待外部条件')
  );
}

export function isExternalWaitingEvent(ev: EventRow): boolean {
  if (isGapLikeEvent(ev) || isHumanNeedsYouEvent(ev)) return false;
  const payload = ev.payload_redacted ?? {};
  const terminalOrActive = new Set([
    'done',
    'completed',
    'cancelled',
    'canceled',
    'working',
    'in_progress',
    'blocked',
  ]);
  const statusStr = String(payload.status ?? payload.to_status ?? payload.item_status ?? '');
  return (
    payload.state === 'waiting' ||
    payload.status === 'waiting' ||
    payload.to_status === 'waiting' ||
    payload.item_status === 'waiting' ||
    ev.type === 'waiting' ||
    ev.event_label === '等待外部条件' ||
    (payload.table === 'decision_gates' && payload.state !== 'done') ||
    (payload.has_wait_event === true && !terminalOrActive.has(statusStr))
  );
}

export function deriveEventDisplayState(
  ev: EventRow,
  fallback: DisplaySeatState = 'unknown',
): DisplaySeatState {
  if (isHumanNeedsYouEvent(ev)) return 'waiting_human';
  if (isExternalWaitingEvent(ev)) return 'waiting';
  const payload = ev.payload_redacted ?? {};
  if (
    payload.state === 'blocked' ||
    payload.state === 'failed' ||
    payload.status === 'blocked' ||
    payload.to_status === 'blocked' ||
    payload.item_status === 'blocked' ||
    ev.type === 'failure' ||
    ev.type === 'blocked'
  ) {
    return 'blocked';
  }
  if (
    payload.state === 'working' ||
    payload.status === 'working' ||
    payload.status === 'in_progress' ||
    payload.to_status === 'working' ||
    payload.item_status === 'working' ||
    payload.item_event_kind === 'wait_ended' ||
    ev.type === 'dispatch' ||
    ev.type === 'retry'
  ) {
    return 'working';
  }
  if (
    payload.state === 'done' ||
    payload.status === 'done' ||
    payload.status === 'completed' ||
    payload.to_status === 'done' ||
    payload.item_status === 'done' ||
    ev.type === 'done' ||
    ev.type === 'completed'
  ) {
    return 'done';
  }
  if (
    payload.state === 'idle' ||
    payload.status === 'planned' ||
    payload.status === 'cancelled' ||
    payload.status === 'canceled' ||
    payload.to_status === 'cancelled' ||
    payload.to_status === 'canceled' ||
    payload.item_status === 'cancelled'
  ) {
    return 'idle';
  }
  return fallback;
}

export function classifyTimelineKind(event: EventRow): TimelineKind {
  if (event.event_kind && VALID_TIMELINE_KINDS.has(event.event_kind)) {
    return event.event_kind;
  }
  if (isGapLikeEvent(event)) return 'gap';
  switch (event.type) {
    case 'dispatch':
    case 'retry':
      return 'assignment';
    case 'handoff':
    case 'message':
      return 'handoff';
    case 'needs_you':
    case 'decision':
      return 'decision';
    case 'qa_reject':
    case 'qa_pass':
    case 'qa_feedback':
      return 'qa_feedback';
    case 'failure':
    case 'blocked':
      return 'blocked';
    case 'done':
    case 'completed':
      return 'completed';
    default:
      return 'other';
  }
}

function resolveEventSeat(
  event: EventRow,
  links: LinkRow[],
  atIso: string,
  cache: Map<string, SeatId | null>,
): SeatId | null {
  if (isGapLikeEvent(event) || event.confidence !== 'exact') return null;
  const ent = event.entity_json;
  const refs: { type: string; id: string }[] = [];
  if (ent.bot_id) refs.push({ type: 'bot', id: ent.bot_id });
  if (ent.session_id) refs.push({ type: 'session', id: ent.session_id });
  if (ent.agy_seat) refs.push({ type: 'seat', id: ent.agy_seat });
  if (refs.length === 0) return null;

  const key = `${atIso}|${ent.bot_id ?? ''}|${ent.session_id ?? ''}|${ent.agy_seat ?? ''}`;
  if (cache.has(key)) return cache.get(key)!;
  const resolved = resolveSeat(refs, links, atIso).seat;
  cache.set(key, resolved);
  return resolved;
}

function eventMatchesNodeId(event: EventRow, nodeId: string): boolean {
  const ent = event.entity_json;
  if (nodeId.startsWith('project:')) {
    return ent.project_id === nodeId.slice('project:'.length);
  }
  if (nodeId.startsWith('item:')) {
    const parts = nodeId.split(':');
    if (parts.length < 4) return false;
    const proj = parts[1] === '_' ? undefined : decodeURIComponent(parts[1]);
    const type = parts[2];
    const id = parts.slice(3).join(':');
    if (proj !== undefined && ent.project_id !== proj) return false;
    if (type === 'task') return ent.task_id === id;
    if (type === 'item') return ent.item_id === id;
    if (type === 'session') return ent.session_id === id;
  }
  return false;
}

/**
 * Re-attaches optional display fields from `snapshot` onto `project()` output
 * while guaranteeing zero future-state leakage during historical replay.
 */
export function buildDisplaySnapshot(
  projected: Snapshot,
  snapshot: Snapshot | null,
  atIso: string,
  isReplay: boolean,
): Snapshot {
  if (!snapshot) return projected;

  const rawEventById = new Map<string, EventRow>();
  for (const ev of snapshot.events) {
    rawEventById.set(ev.event_id, ev);
  }

  const enrichedEvents: EventRow[] = projected.events.map(ev => {
    const raw = rawEventById.get(ev.event_id);
    if (!raw) return ev;
    const out: EventRow = { ...ev };
    if (out.seq === undefined && typeof raw.seq === 'number') out.seq = raw.seq;
    if (raw.event_kind !== undefined) out.event_kind = raw.event_kind;
    if (raw.event_label !== undefined) out.event_label = raw.event_label;
    if (raw.task_title !== undefined) out.task_title = raw.task_title;
    if (raw.summary !== undefined) out.summary = raw.summary;
    if (raw.project_name !== undefined) out.project_name = raw.project_name;
    return out;
  });

  const observedEventIds = new Set(enrichedEvents.map(e => e.event_id));
  const rawNodeById = new Map<string, GraphNode>();
  const rawNodeByEventId = new Map<string, GraphNode[]>();
  for (const n of snapshot.nodes) {
    rawNodeById.set(n.id, n);
    if (n.event_id) {
      const list = rawNodeByEventId.get(n.event_id) ?? [];
      list.push(n);
      rawNodeByEventId.set(n.event_id, list);
    }
  }

  const enrichedNodes: GraphNode[] = projected.nodes.map(node => {
    const direct = rawNodeById.get(node.id);
    const eventMatches =
      node.event_id && (!isReplay || observedEventIds.has(node.event_id))
        ? (rawNodeByEventId.get(node.event_id) ?? [])
        : [];
    const kindMatch = eventMatches.find(m => m.kind === node.kind);
    const src = direct && (!isReplay || !direct.event_id || observedEventIds.has(direct.event_id))
      ? direct
      : kindMatch;

    const ev = node.event_id ? rawEventById.get(node.event_id) : undefined;
    const evAllowed = ev && (!isReplay || observedEventIds.has(ev.event_id));

    const out: GraphNode = { ...node };
    const projectName = src?.project_name ?? (evAllowed ? ev.project_name : undefined);
    const taskTitle = src?.task_title ?? (evAllowed ? ev.task_title : undefined);
    const summary = src?.summary ?? (evAllowed ? ev.summary : undefined);
    if (projectName !== undefined) out.project_name = projectName;
    if (taskTitle !== undefined) out.task_title = taskTitle;
    if (summary !== undefined) out.summary = summary;
    if (
      src?.label &&
      (node.kind === 'task' || node.kind === 'project') &&
      !cleanHumanNodeLabel(node.label, node.kind) &&
      cleanHumanNodeLabel(src.label, src.kind)
    ) {
      out.label = src.label;
    }
    return out;
  });

  // In live mode, preserve raw seat display fields & live vitality aggregates (never in replay).
  const snapSeatById = new Map<SeatId, SeatView>(snapshot.seats.map(s => [s.id, s]));
  const enrichedSeats: SeatView[] = projected.seats.map(projSeat => {
    if (isReplay) {
      const {
        live_active_sessions: _sessions,
        state_started_at: _startedAt,
        live_status_source: _source,
        ...replaySeat
      } = projSeat;
      return replaySeat;
    }
    const snapSeat = snapSeatById.get(projSeat.id);
    if (!snapSeat) return projSeat;
    const {
      live_active_sessions: projLiveSessions,
      state_started_at: projStartedAt,
      live_status_source: projStatusSource,
      ...baseSeat
    } = projSeat;
    const useSnapState =
      (snapSeat.state as string) !== 'unknown' || (projSeat.state as string) === 'unknown';
    const authoritativeNoNeedsYou =
      !isReplay &&
      snapSeat.needs_you === 0 &&
      (snapSeat.state as string) !== 'waiting_human' &&
      (snapSeat.state as string) !== 'blocked';
    const suppressStaleNeedsYouFallback =
      authoritativeNoNeedsYou &&
      ((projSeat.needs_you ?? 0) > 0 || (projSeat.state as string) === 'waiting_human');
    const liveSeat: SeatView = {
      ...baseSeat,
      state: useSnapState ? snapSeat.state : projSeat.state,
      needs_you: snapSeat.needs_you ?? projSeat.needs_you,
      sessions: snapSeat.sessions ?? projSeat.sessions,
      qa_round: snapSeat.qa_round ?? projSeat.qa_round,
      qa_applicable: projSeat.qa_applicable || snapSeat.qa_applicable,
      usage_tokens: snapSeat.usage_tokens ?? projSeat.usage_tokens,
      quota_fraction: snapSeat.quota_fraction ?? projSeat.quota_fraction,
      project_name:
        snapSeat.project_name !== undefined
          ? snapSeat.project_name
          : suppressStaleNeedsYouFallback
            ? null
            : (projSeat.project_name ?? null),
      task_title:
        snapSeat.task_title !== undefined
          ? snapSeat.task_title
          : suppressStaleNeedsYouFallback
            ? null
            : (projSeat.task_title ?? null),
      summary:
        snapSeat.summary !== undefined
          ? snapSeat.summary
          : suppressStaleNeedsYouFallback
            ? null
            : (projSeat.summary ?? null),
      usage_today: snapSeat.usage_today ?? projSeat.usage_today ?? null,
    };

    const rawLiveSessions =
      snapSeat.live_active_sessions !== undefined ? snapSeat.live_active_sessions : projLiveSessions;
    if (typeof rawLiveSessions === 'number' && Number.isFinite(rawLiveSessions) && rawLiveSessions >= 0) {
      liveSeat.live_active_sessions = Math.floor(rawLiveSessions);
    }

    const rawStartedAt =
      snapSeat.state_started_at !== undefined ? snapSeat.state_started_at : projStartedAt;
    if (rawStartedAt === null || typeof rawStartedAt === 'string') {
      liveSeat.state_started_at = rawStartedAt;
    }

    const rawStatusSource =
      snapSeat.live_status_source !== undefined ? snapSeat.live_status_source : projStatusSource;
    if (
      rawStatusSource === null ||
      rawStatusSource === 'live_agents' ||
      rawStatusSource === 'host_event' ||
      rawStatusSource === 'historical'
    ) {
      liveSeat.live_status_source = rawStatusSource;
    }

    return liveSeat;
  });

  // Merge extra snapshot edges when absent from projection (only active / observed in replay).
  const edgeIds = new Set(projected.edges.map(e => e.id));
  const mergedEdges: GraphEdge[] = [...projected.edges];
  if (!isReplay) {
    for (const e of snapshot.edges) {
      if (!edgeIds.has(e.id)) {
        edgeIds.add(e.id);
        mergedEdges.push(e);
      }
    }
  } else {
    for (const e of snapshot.edges) {
      if (edgeIds.has(e.id)) continue;
      if (e.evidence_ref && observedEventIds.has(e.evidence_ref)) {
        edgeIds.add(e.id);
        mergedEdges.push(e);
      }
    }
  }

  const {
    activity_buckets: _projBuckets,
    open_gaps: _projOpenGaps,
    ...baseProjected
  } = projected;
  const outSnapshot: Snapshot = {
    ...baseProjected,
    generated_at: isReplay ? atIso : projected.generated_at,
    mode: snapshot.mode,
    seats: enrichedSeats,
    nodes: enrichedNodes,
    edges: mergedEdges,
    events: enrichedEvents,
    links: snapshot.links ?? projected.links,
  };
  if (snapshot.open_gaps !== undefined) {
    outSnapshot.open_gaps = snapshot.open_gaps;
  }

  if (!isReplay && Array.isArray(snapshot.activity_buckets)) {
    const buckets = snapshot.activity_buckets
      .filter(n => typeof n === 'number' && Number.isFinite(n) && n >= 0)
      .map(n => Math.floor(n));
    if (buckets.length > 0) {
      outSnapshot.activity_buckets = buckets;
    }
  }

  return outSnapshot;
}

export function formatPrimaryBucket(
  state: DisplaySeatState,
  needsYouCount: number,
  inReplayGap: boolean,
): { bucket: PrimaryStatusBucket; label: string } {
  if (inReplayGap) return { bucket: 'gap', label: '覆盖不足' };
  if (state === 'waiting_human' || state === 'blocked' || needsYouCount > 0) {
    return { bucket: 'attention', label: '等你拍板' };
  }
  if (state === 'working') {
    return { bucket: 'working', label: '工作中' };
  }
  return { bucket: 'idle', label: '空闲' };
}

export function formatElapsedDuration(
  startedAtIso: string | null | undefined,
  referenceMs: number,
): string | null {
  if (!startedAtIso || !Number.isFinite(referenceMs)) return null;
  const startMs = Date.parse(startedAtIso);
  if (!Number.isFinite(startMs)) return null;
  const diffSec = Math.max(0, Math.floor((referenceMs - startMs) / 1000));
  if (diffSec < 60) return '<1m';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86_400) {
    const hours = Math.floor(diffSec / 3600);
    const mins = Math.floor((diffSec % 3600) / 60);
    return mins > 0 ? `${hours}h${mins}m` : `${hours}h`;
  }
  return `${Math.floor(diffSec / 86_400)}d`;
}

export function formatSeatVitalityLabel(params: {
  bucket: PrimaryStatusBucket;
  liveActiveSessions: number | null;
  stateStartedAt: string | null;
  liveStatusSource: LiveStatusSource;
  referenceMs: number;
  isReplay: boolean;
  inReplayGap: boolean;
}): string | null {
  const {
    bucket,
    liveActiveSessions,
    stateStartedAt,
    liveStatusSource,
    referenceMs,
    isReplay,
    inReplayGap,
  } = params;
  if (bucket !== 'working' || isReplay || inReplayGap) return null;
  const parts: string[] = [];
  if (liveActiveSessions !== null && liveActiveSessions > 0) {
    parts.push(`${liveActiveSessions} 个活跃会话`);
  }
  if (liveStatusSource === 'live_agents' || liveStatusSource === 'host_event') {
    parts.push('实时');
  }
  const elapsed = formatElapsedDuration(stateStartedAt, referenceMs);
  if (elapsed) {
    parts.push(`已运行 ${elapsed}`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function formatSeatStatus(
  seatId: SeatId,
  state: DisplaySeatState,
  inReplayGap: boolean,
): { label: string; tone: StatusTone } {
  if (inReplayGap) return { label: '覆盖不足', tone: 'muted' };
  switch (state) {
    case 'waiting_human':
      return { label: '等待你', tone: 'waiting' };
    case 'waiting':
      return { label: '等待中', tone: 'external_wait' };
    case 'blocked':
      return { label: '受阻', tone: 'waiting' };
    case 'source_error':
      return { label: '来源受限', tone: 'waiting' };
    case 'suspected_stall':
      return { label: '疑似停滞', tone: 'waiting' };
    case 'working':
      if (seatId === 'qa') return { label: '审核中', tone: 'review' };
      if (seatId === 'assistant' || seatId === 'coordinator') {
        return { label: '协调中', tone: 'working' };
      }
      return { label: '进行中', tone: 'working' };
    case 'done':
      return { label: '已完成', tone: 'review' };
    case 'idle':
      return { label: '空闲', tone: 'muted' };
    default:
      return { label: '待观测', tone: 'muted' };
  }
}

function fallbackTaskTitle(
  seatId: SeatId,
  state: DisplaySeatState,
  inReplayGap: boolean,
): string {
  if (inReplayGap) return '最后已知状态待覆盖补齐';
  switch (state) {
    case 'waiting_human':
      return '待确认事项';
    case 'waiting':
      return '等待外部条件推进';
    case 'working':
      if (seatId === 'assistant') return '正在汇总范围与决策';
      if (seatId === 'coordinator') return '正在拆分与调度任务';
      if (seatId === 'qa') return '正在执行独立验收';
      if (seatId === 'scout') return '正在执行只读探查';
      return '正在推进当前分派工作';
    case 'blocked':
      return '当前推进受阻';
    case 'suspected_stall':
      return '近期暂无新进展记录';
    case 'source_error':
      return '数据源状态受限';
    case 'done':
    case 'idle':
    case 'unknown':
    default:
      return '暂无进行中任务';
  }
}

function formatRoleTelemetryCompact(summary: SeatTelemetrySummary | undefined): string | null {
  if (!summary) return null;
  const parts: string[] = [];
  if (summary.totalTokens !== null && summary.totalTokens >= 0) {
    parts.push(`${formatCompactTokens(summary.totalTokens)} tokens`);
  }
  if (summary.tokensPerSec !== null && summary.tokensPerSec >= 0) {
    parts.push(formatTps(summary.tokensPerSec));
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function buildProjectNameMap(
  view: Snapshot,
  isReplay: boolean,
): Map<string, string> {
  const candidates = new Map<string, string>();
  const allProjectIds = new Set<string>();

  for (const node of view.nodes) {
    if (node.project_id) {
      allProjectIds.add(node.project_id);
      const pn = cleanHumanText(node.project_name, 48);
      if (pn && !candidates.has(node.project_id)) {
        candidates.set(node.project_id, pn);
      }
      if (node.kind === 'project' && !candidates.has(node.project_id)) {
        const cleanLabel = cleanHumanNodeLabel(node.label, 'project');
        if (cleanLabel) candidates.set(node.project_id, cleanLabel);
      }
    }
    for (const pid of node.project_ids ?? []) {
      allProjectIds.add(pid);
    }
  }

  for (const ev of view.events) {
    const pid = ev.entity_json.project_id;
    if (!pid) continue;
    allProjectIds.add(pid);
    const pn = cleanHumanText(ev.project_name, 48);
    if (pn) candidates.set(pid, pn);
  }

  if (!isReplay) {
    for (const seat of view.seats) {
      const pn = cleanHumanText(seat.project_name, 48);
      if (!pn) continue;
      const seatNode = view.nodes.find(n => n.seat === seat.id);
      const seatPids = seatNode?.project_ids ?? [];
      if (seatPids.length === 1 && !candidates.has(seatPids[0])) {
        candidates.set(seatPids[0], pn);
      }
    }
  }

  const unnamed = [...allProjectIds].filter(pid => !candidates.has(pid)).sort();
  const result = new Map<string, string>();
  for (const pid of allProjectIds) {
    const found = candidates.get(pid);
    if (found) {
      result.set(pid, found);
    } else if (unnamed.length === 1) {
      result.set(pid, '未命名项目');
    } else {
      result.set(pid, `未命名项目 ${unnamed.indexOf(pid) + 1}`);
    }
  }
  return result;
}

export function buildRoleCardModels(params: {
  view: Snapshot;
  links: LinkRow[];
  telemetryMap: Map<SeatId, SeatTelemetrySummary>;
  atIso: string;
  isReplay: boolean;
  inReplayGap: boolean;
  nowMs?: number;
}): RoleCardModel[] {
  const { view, links, telemetryMap, atIso, isReplay, inReplayGap, nowMs } = params;
  const atMs = Date.parse(atIso);
  const referenceMs =
    nowMs !== undefined && Number.isFinite(nowMs) && Number.isFinite(atMs) && Math.abs(nowMs - atMs) < 5 * 60_000
      ? Math.max(atMs, nowMs)
      : atMs;
  const projectNames = buildProjectNameMap(view, isReplay);
  const orderedEvents = [...view.events].sort(compareEventsAsc);
  const resolveCache = new Map<string, SeatId | null>();

  const eventsBySeat = new Map<SeatId, EventRow[]>();
  for (const seatId of SEATS) eventsBySeat.set(seatId, []);
  for (const ev of orderedEvents) {
    const seatId = resolveEventSeat(ev, links, atIso, resolveCache);
    if (seatId) eventsBySeat.get(seatId)!.push(ev);
  }

  const taskNodesById = new Map<string, GraphNode>();
  for (const node of view.nodes) {
    if (node.kind === 'task') taskNodesById.set(node.id, node);
  }

  return SEATS.map(seatId => {
    const meta = SEAT_META[seatId];
    const seatView = view.seats.find(s => s.id === seatId) ?? {
      id: seatId,
      role: meta.roleName,
      state: 'unknown' as const,
      needs_you: null,
      sessions: null,
      qa_round: null,
      qa_applicable: seatId === 'qa',
      usage_tokens: null,
      quota_fraction: null,
    };
    const seatNode = view.nodes.find(n => n.seat === seatId);
    const rawSeatState = seatView.state as string;
    const seatItemStatus = (seatView as unknown as Record<string, unknown>).item_status;
    // In live mode, trust the worker's authoritative needs_you === 0 so truncated
    // packed event windows cannot resurrect closed items into waiting_human / 需要你.
    const authoritativeNoNeedsYou =
      !isReplay &&
      seatView.needs_you === 0 &&
      rawSeatState !== 'waiting_human' &&
      rawSeatState !== 'blocked';
    const rawSeatEvents = eventsBySeat.get(seatId) ?? [];
    const seatEvents = authoritativeNoNeedsYou
      ? rawSeatEvents.filter(
          ev =>
            !isHumanNeedsYouEvent(ev) &&
            deriveEventDisplayState(ev, 'unknown') !== 'waiting_human',
        )
      : rawSeatEvents;

    // Track per-entity latest state to cleanly distinguish external waits from human needs_you.
    const entityStates = new Map<string, DisplaySeatState>();
    for (const ev of seatEvents) {
      if (isGapLikeEvent(ev) || ev.type === 'usage') continue;
      const ent = ev.entity_json;
      const entityKey = ent.item_id ?? ent.session_id ?? ent.task_id ?? ev.source_key;
      const derived = deriveEventDisplayState(ev, 'unknown');
      if (derived !== 'unknown') {
        entityStates.set(entityKey, derived);
      }
    }
    let humanNeedsEntityCount = 0;
    let externalWaitEntityCount = 0;
    let activeWorkOrBlockCount = 0;
    for (const st of entityStates.values()) {
      if (st === 'waiting_human') humanNeedsEntityCount += 1;
      else if (st === 'waiting') externalWaitEntityCount += 1;
      else if (st === 'working' || st === 'blocked') activeWorkOrBlockCount += 1;
    }

    let effectiveState: DisplaySeatState;
    let effectiveNeedsYouCount: number;
    if (
      rawSeatState === 'waiting' ||
      (seatItemStatus === 'waiting' &&
        rawSeatState !== 'waiting_human' &&
        (seatView.needs_you ?? 0) === 0)
    ) {
      effectiveState = 'waiting';
      effectiveNeedsYouCount = 0;
    } else if (rawSeatState === 'waiting_human') {
      if (externalWaitEntityCount > 0 && humanNeedsEntityCount === 0) {
        effectiveState = 'waiting';
        effectiveNeedsYouCount = 0;
      } else {
        effectiveState = 'waiting_human';
        effectiveNeedsYouCount =
          humanNeedsEntityCount > 0 ? humanNeedsEntityCount : Math.max(1, seatView.needs_you ?? 0);
      }
    } else if (
      externalWaitEntityCount > 0 &&
      activeWorkOrBlockCount === 0 &&
      !['working', 'blocked', 'source_error', 'suspected_stall'].includes(rawSeatState)
    ) {
      effectiveState = 'waiting';
      effectiveNeedsYouCount = authoritativeNoNeedsYou ? 0 : humanNeedsEntityCount;
    } else {
      effectiveState = seatView.state;
      effectiveNeedsYouCount = authoritativeNoNeedsYou
        ? 0
        : humanNeedsEntityCount > 0
          ? humanNeedsEntityCount
          : externalWaitEntityCount > 0
            ? 0
            : (seatView.needs_you ?? 0);
    }

    const { label: statusLabel, tone: statusTone } = formatSeatStatus(
      seatId,
      effectiveState,
      inReplayGap,
    );
    const { bucket: primaryBucket, label: primaryStatusLabel } = formatPrimaryBucket(
      effectiveState,
      effectiveNeedsYouCount,
      inReplayGap,
    );

    const projectIdSet = new Set<string>();
    for (const pid of seatNode?.project_ids ?? []) {
      if (pid) projectIdSet.add(pid);
    }
    for (const ev of seatEvents) {
      if (ev.entity_json.project_id) projectIdSet.add(ev.entity_json.project_id);
    }
    const projectIds = [...projectIdSet].sort();
    const resolvedProjectNames = projectIds.map(pid => projectNames.get(pid) ?? '未命名项目');

    // Collect distinct parallel work items bound to this seat.
    // Skip non-task telemetry/other events without a task_id/item_id so one task never double-counts.
    const itemMap = new Map<string, ParallelWorkItem>();
    const projectIdsWithTask = new Set<string>();
    for (const ev of seatEvents) {
      if (isGapLikeEvent(ev)) continue;
      if (ev.entity_json.project_id && (ev.entity_json.task_id || ev.entity_json.item_id)) {
        projectIdsWithTask.add(ev.entity_json.project_id);
      }
    }
    for (const ev of seatEvents) {
      if (isGapLikeEvent(ev)) continue;
      const evKind = classifyTimelineKind(ev);
      const ent = ev.entity_json;
      const itemId = ent.task_id ?? ent.item_id;
      const pid = ent.project_id ?? null;
      if (!itemId && (ev.type === 'usage' || (evKind === 'other' && pid && projectIdsWithTask.has(pid)))) {
        continue;
      }
      if (!itemId && pid && projectIdsWithTask.has(pid)) {
        continue;
      }
      const key = itemId ? `${pid ?? '_'}:${itemId}` : pid ? `proj:${pid}` : '';
      if (!key) continue;

      const nodeMatch = [...taskNodesById.values()].find(n => eventMatchesNodeId(ev, n.id));
      const title =
        cleanHumanText(ev.task_title, 100) ??
        cleanHumanText(nodeMatch?.task_title, 100) ??
        cleanHumanNodeLabel(nodeMatch?.label, 'task') ??
        (pid ? projectNames.get(pid) ?? '未命名项目' : meta.roleSub);
      const pName = pid ? (projectNames.get(pid) ?? '未命名项目') : (cleanHumanText(ev.project_name, 48) ?? '未命名项目');
      const itemState = deriveEventDisplayState(ev, effectiveState);
      const itemStatus = formatSeatStatus(seatId, itemState, inReplayGap);

      itemMap.set(key, {
        key,
        projectId: pid,
        projectName: pName,
        taskTitle: title,
        stateLabel: itemStatus.label,
        selectId: nodeMatch?.id ?? ev.event_id,
      });
    }

    const parallelItems = [...itemMap.values()];
    const parallelCount = inReplayGap
      ? 0
      : Math.max(
          parallelItems.length,
          seatView.sessions !== null && seatView.sessions > 1 ? seatView.sessions : 0,
          projectIds.length,
        );

    const STALE_COMPLETED_SUMMARY_RE = /^(?:任务已完成|单据已完成|阶段完成|执行实例已完成|分派已完成)/;
    const latestExternalWaitEvent =
      effectiveState === 'waiting'
        ? ([...seatEvents].reverse().find(e => {
            if (!isExternalWaitingEvent(e)) return false;
            const ent = e.entity_json;
            const ek = ent.item_id ?? ent.session_id ?? ent.task_id ?? e.source_key;
            return entityStates.get(ek) === 'waiting';
          }) ?? [...seatEvents].reverse().find(e => isExternalWaitingEvent(e)))
        : undefined;
    const waitTaskNode = latestExternalWaitEvent
      ? [...taskNodesById.values()].find(n => eventMatchesNodeId(latestExternalWaitEvent, n.id))
      : undefined;

    const latestEventWithTitle = [...seatEvents]
      .reverse()
      .find(e => cleanHumanText(e.task_title, 110) !== null);
    const latestEventWithSummary = [...seatEvents]
      .reverse()
      .find(e => cleanHumanText(e.summary, 140) !== null);
    const latestNonCompletedSummaryEvent = [...seatEvents]
      .reverse()
      .find(e => {
        const s = cleanHumanText(e.summary, 140);
        return s !== null && !STALE_COMPLETED_SUMMARY_RE.test(s);
      });
    const latestTaskNode = [...seatEvents]
      .reverse()
      .map(e => [...taskNodesById.values()].find(n => eventMatchesNodeId(e, n.id)))
      .find(Boolean);

    const waitTaskTitle =
      cleanHumanText(latestExternalWaitEvent?.task_title, 110) ??
      cleanHumanText(latestExternalWaitEvent?.payload_redacted?.task_title, 110) ??
      cleanHumanText(waitTaskNode?.task_title, 110) ??
      cleanHumanNodeLabel(waitTaskNode?.label, 'task');
    const waitSummary =
      cleanHumanText(latestExternalWaitEvent?.summary, 140) ??
      cleanHumanText(waitTaskNode?.summary, 140) ??
      (waitTaskTitle
        ? `等待外部条件：${waitTaskTitle}`
        : latestExternalWaitEvent
          ? '当前正在等待外部条件推进。'
          : null);

    const liveTaskTitle = !isReplay ? cleanHumanText(seatView.task_title, 110) : null;
    const explicitTaskTitle =
      effectiveState === 'waiting' && rawSeatState !== 'waiting'
        ? (waitTaskTitle ??
          liveTaskTitle ??
          cleanHumanText(latestEventWithTitle?.task_title, 110) ??
          cleanHumanText(latestTaskNode?.task_title, 110) ??
          cleanHumanNodeLabel(latestTaskNode?.label, 'task'))
        : (liveTaskTitle ??
          cleanHumanText(latestEventWithTitle?.task_title, 110) ??
          cleanHumanText(latestTaskNode?.task_title, 110) ??
          cleanHumanNodeLabel(latestTaskNode?.label, 'task'));
    const isRecentlyDone = !inReplayGap && effectiveState === 'done';
    const recentCompletedTitle = isRecentlyDone ? explicitTaskTitle : null;
    const hasExplicitTask = !isRecentlyDone && explicitTaskTitle !== null;
    const taskTitle = isRecentlyDone
      ? fallbackTaskTitle(seatId, 'done', false)
      : (explicitTaskTitle ?? fallbackTaskTitle(seatId, effectiveState, inReplayGap));

    let secondaryNote: string | null = null;
    if (!inReplayGap) {
      if (effectiveState === 'waiting') {
        secondaryNote = '有外部等待项 · 等待中';
      } else if (effectiveState === 'done') {
        secondaryNote = explicitTaskTitle ? `刚完成：${explicitTaskTitle}` : '近期已完成任务';
      } else if (effectiveState === 'source_error') {
        secondaryNote = '数据源状态受限';
      } else if (effectiveState === 'suspected_stall') {
        secondaryNote = '近期暂无新进展';
      }
    }

    const liveActiveSessions =
      !isReplay &&
      !inReplayGap &&
      typeof seatView.live_active_sessions === 'number' &&
      Number.isFinite(seatView.live_active_sessions) &&
      seatView.live_active_sessions >= 0
        ? Math.floor(seatView.live_active_sessions)
        : null;
    const stateStartedAt =
      !isReplay && !inReplayGap && typeof seatView.state_started_at === 'string'
        ? seatView.state_started_at
        : null;
    const liveStatusSource: LiveStatusSource =
      !isReplay &&
      !inReplayGap &&
      (seatView.live_status_source === 'live_agents' ||
        seatView.live_status_source === 'host_event' ||
        seatView.live_status_source === 'historical')
        ? seatView.live_status_source
        : null;
    const vitalityLabel = formatSeatVitalityLabel({
      bucket: primaryBucket,
      liveActiveSessions,
      stateStartedAt,
      liveStatusSource,
      referenceMs,
      isReplay,
      inReplayGap,
    });

    const rawLiveSummary = !isReplay ? cleanHumanText(seatView.summary, 140) : null;
    const nonStaleLiveSummary =
      rawLiveSummary && !STALE_COMPLETED_SUMMARY_RE.test(rawLiveSummary)
        ? rawLiveSummary
        : null;
    const summary =
      effectiveState === 'waiting'
        ? (rawSeatState !== 'waiting'
            ? (waitSummary ??
              nonStaleLiveSummary ??
              cleanHumanText(latestNonCompletedSummaryEvent?.summary, 140) ??
              '当前正在等待外部条件推进。')
            : (nonStaleLiveSummary ?? waitSummary ?? '当前正在等待外部条件推进。'))
        : (rawLiveSummary ??
          cleanHumanText(latestEventWithSummary?.summary, 140) ??
          cleanHumanText(latestTaskNode?.summary, 140) ??
          null);

    const liveProjectName = !isReplay ? cleanHumanText(seatView.project_name, 48) : null;
    let projectLabel: string | null = null;
    if (liveProjectName) {
      projectLabel =
        projectIds.length > 1
          ? `${liveProjectName} · 另有 ${projectIds.length - 1} 个项目`
          : liveProjectName;
    } else if (resolvedProjectNames.length === 1) {
      projectLabel = resolvedProjectNames[0];
    } else if (resolvedProjectNames.length > 1) {
      projectLabel = `${resolvedProjectNames[0]} · 另有 ${resolvedProjectNames.length - 1} 个项目`;
    }

    const qaRoundValid =
      seatView.qa_applicable && (seatView.qa_round === 1 || seatView.qa_round === 2)
        ? seatView.qa_round
        : null;

    // Enforce single primary status indicator per card (PR #21 rule).
    const tagLabel: string | null = null;
    const tagTone: RoleCardModel['tagTone'] = null;

    const selectId = seatNode?.id ?? seatEvents.at(-1)?.event_id ?? `seat:${seatId}`;

    return {
      id: seatId,
      meta,
      state: effectiveState,
      statusLabel,
      statusTone,
      primaryBucket,
      primaryStatusLabel,
      secondaryNote,
      recentCompletedTitle,
      liveActiveSessions,
      stateStartedAt,
      liveStatusSource,
      vitalityLabel,
      taskTitle,
      hasExplicitTask,
      summary,
      projectLabel,
      projectIds,
      projectNames: resolvedProjectNames,
      parallelItems,
      parallelCount,
      tagLabel,
      tagTone,
      needsYouCount: effectiveNeedsYouCount,
      qaRound: qaRoundValid,
      qaApplicable: seatView.qa_applicable,
      selectId,
      telemetryText: inReplayGap ? null : formatRoleTelemetryCompact(telemetryMap.get(seatId)),
    };
  });
}

export function buildProjectModels(params: {
  view: Snapshot;
  roleModels: RoleCardModel[];
  links: LinkRow[];
  atIso: string;
  isReplay: boolean;
  inReplayGap: boolean;
  filterSeatId?: SeatId | null;
}): ProjectCardModel[] {
  const { view, roleModels, links, atIso, isReplay, inReplayGap, filterSeatId } = params;
  const projectNames = buildProjectNameMap(view, isReplay);
  const roleById = new Map(roleModels.map(r => [r.id, r]));
  const orderedEvents = [...view.events].sort(compareEventsAsc);
  const resolveCache = new Map<string, SeatId | null>();

  const projectMap = new Map<
    string,
    {
      projectId: string | null;
      projectName: string;
      subtitle: string | null;
      memberMap: Map<SeatId, ProjectMemberRow>;
      needsYouCount: number;
      qaRound: number | null;
      hasBlocked: boolean;
      selectId: string;
    }
  >();

  const ensureProject = (pid: string | null, fallbackName: string, selectId: string) => {
    const key = pid ? `id:${pid}` : `name:${fallbackName}`;
    let entry = projectMap.get(key);
    if (!entry) {
      entry = {
        projectId: pid,
        projectName: pid ? (projectNames.get(pid) ?? fallbackName) : fallbackName,
        subtitle: null,
        memberMap: new Map(),
        needsYouCount: 0,
        qaRound: null,
        hasBlocked: false,
        selectId,
      };
      projectMap.set(key, entry);
    }
    return entry;
  };

  for (const node of view.nodes) {
    if (node.kind === 'project' && node.project_id) {
      const entry = ensureProject(
        node.project_id,
        projectNames.get(node.project_id) ?? '未命名项目',
        node.id,
      );
      const sub = cleanHumanText(node.summary, 60);
      if (sub && !entry.subtitle) entry.subtitle = sub;
    }
  }

  for (const ev of orderedEvents) {
    if (isGapLikeEvent(ev)) continue;
    const pid = ev.entity_json.project_id ?? null;
    const explicitName = cleanHumanText(ev.project_name, 48);
    if (!pid && !explicitName) continue;

    const entry = ensureProject(pid, explicitName ?? '未命名项目', pid ? `project:${pid}` : ev.event_id);
    const evSeat = resolveEventSeat(ev, links, atIso, resolveCache);
    if (!evSeat) continue;
    const role = roleById.get(evSeat)!;

    const rowState = deriveEventDisplayState(ev, role.state);
    const { label, tone } = formatSeatStatus(evSeat, rowState, inReplayGap);
    const rowNeedsYouCount = rowState === 'waiting_human' || isHumanNeedsYouEvent(ev) ? 1 : 0;
    const { bucket: primaryBucket, label: primaryStatusLabel } = formatPrimaryBucket(
      rowState,
      rowNeedsYouCount,
      inReplayGap,
    );

    const taskNode = view.nodes.find(n => n.kind === 'task' && eventMatchesNodeId(ev, n.id));
    const taskTitle =
      cleanHumanText(ev.task_title, 100) ??
      cleanHumanText(taskNode?.task_title, 100) ??
      cleanHumanNodeLabel(taskNode?.label, 'task') ??
      role.taskTitle;

    if (rowNeedsYouCount > 0) entry.needsYouCount += 1;
    if (rowState === 'blocked') entry.hasBlocked = true;
    if (evSeat === 'qa' && role.qaRound !== null) entry.qaRound = role.qaRound;

    entry.memberMap.set(evSeat, {
      seatId: evSeat,
      meta: role.meta,
      taskTitle,
      stateLabel: label,
      statusTone: tone,
      primaryBucket,
      primaryStatusLabel,
      selectId: taskNode?.id ?? ev.event_id,
    });
  }

  // Attach live seat.project_name assignments when events lacked explicit project_id.
  if (!isReplay) {
    for (const role of roleModels) {
      if (role.projectIds.length === 0 && role.projectLabel) {
        const entry = ensureProject(null, role.projectLabel, role.selectId);
        if (!entry.memberMap.has(role.id)) {
          entry.memberMap.set(role.id, {
            seatId: role.id,
            meta: role.meta,
            taskTitle: role.recentCompletedTitle ?? role.taskTitle,
            stateLabel: role.statusLabel,
            statusTone: role.statusTone,
            primaryBucket: role.primaryBucket,
            primaryStatusLabel: role.primaryStatusLabel,
            selectId: role.selectId,
          });
          if (role.needsYouCount > 0 || role.state === 'waiting_human') {
            entry.needsYouCount += Math.max(1, role.needsYouCount);
          }
          if (role.state === 'blocked') entry.hasBlocked = true;
          if (role.id === 'qa' && role.qaRound !== null) entry.qaRound = role.qaRound;
        }
      } else {
        for (const pid of role.projectIds) {
          const entry = ensureProject(pid, projectNames.get(pid) ?? '未命名项目', `project:${pid}`);
          if (!entry.memberMap.has(role.id)) {
            entry.memberMap.set(role.id, {
              seatId: role.id,
              meta: role.meta,
              taskTitle: role.recentCompletedTitle ?? role.taskTitle,
              stateLabel: role.statusLabel,
              statusTone: role.statusTone,
              primaryBucket: role.primaryBucket,
              primaryStatusLabel: role.primaryStatusLabel,
              selectId: role.selectId,
            });
          }
        }
      }
    }
  }

  const models: ProjectCardModel[] = [];
  for (const [key, entry] of projectMap.entries()) {
    const members = [...entry.memberMap.values()].sort(
      (a, b) => SEATS.indexOf(a.seatId) - SEATS.indexOf(b.seatId),
    );
    if (filterSeatId && !members.some(m => m.seatId === filterSeatId)) {
      continue;
    }
    const footerText = inReplayGap
      ? '该时段覆盖不完整'
      : entry.needsYouCount > 0
        ? `${entry.needsYouCount} 项决定等待你`
        : entry.hasBlocked
          ? '存在受阻推进项'
          : entry.qaRound !== null
            ? `QA 反馈 · 第 ${entry.qaRound} / 2 轮`
            : '查看项目内可观测进展';

    models.push({
      key,
      projectId: entry.projectId,
      projectName: entry.projectName,
      subtitle: entry.subtitle ?? `${members.length} 位成员参与`,
      members,
      footerText,
      needsYouCount: entry.needsYouCount,
      qaRound: entry.qaRound,
      hasBlocked: entry.hasBlocked,
      selectId: entry.selectId,
    });
  }

  return models.sort(
    (a, b) =>
      b.needsYouCount - a.needsYouCount ||
      Number(b.hasBlocked) - Number(a.hasBlocked) ||
      b.members.length - a.members.length ||
      a.projectName.localeCompare(b.projectName, 'zh-CN'),
  );
}

function resolveEntityEndpointSeat(
  type: string,
  id: string,
  links: LinkRow[],
  atIso: string,
  cache: Map<string, { seat: SeatId | null; confidence: Confidence }>,
): { seat: SeatId | null; confidence: Confidence } {
  if (!type || !id) return { seat: null, confidence: 'unknown' };
  if (type === 'seat' && isSeatId(id)) {
    return { seat: id, confidence: 'exact' };
  }
  if (type !== 'session' && type !== 'bot') {
    return { seat: null, confidence: 'unknown' };
  }
  const key = `${atIso}|${type}:${id}`;
  const cached = cache.get(key);
  if (cached) return cached;
  const resolved = resolveSeat([{ type, id }], links, atIso);
  const out = { seat: resolved.seat, confidence: resolved.confidence };
  cache.set(key, out);
  return out;
}

function resolveGraphNodeEndpointSeat(
  nodeId: string,
  nodeById: Map<string, GraphNode>,
  links: LinkRow[],
  atIso: string,
  cache: Map<string, { seat: SeatId | null; confidence: Confidence }>,
): { seat: SeatId | null; confidence: Confidence } {
  const node = nodeById.get(nodeId);
  if (node?.seat && isSeatId(node.seat)) {
    return { seat: node.seat, confidence: 'exact' };
  }
  if (nodeId.startsWith('seat:')) {
    const sid = nodeId.slice(5);
    if (isSeatId(sid)) return { seat: sid, confidence: 'exact' };
  }
  if (nodeId.startsWith('item:')) {
    const parts = nodeId.split(':');
    if (parts.length >= 4) {
      const entType = parts[2];
      const entId = parts.slice(3).join(':');
      if (entType === 'session' || entType === 'bot') {
        return resolveEntityEndpointSeat(entType, entId, links, atIso, cache);
      }
    }
  }
  return { seat: null, confidence: 'unknown' };
}

export function buildPanoramaConnectors(params: {
  view: Snapshot;
  links: LinkRow[];
  atIso: string;
  showInferred: boolean;
  inReplayGap: boolean;
}): PanoramaConnector[] {
  const { view, links, atIso, showInferred, inReplayGap } = params;
  if (inReplayGap) return [];

  const activeLinks = links.filter(
    l =>
      (l.relation === 'dependency' || l.relation === 'message') &&
      l.valid_from <= atIso &&
      (!l.valid_to || l.valid_to > atIso),
  );
  const eventById = new Map(view.events.map(e => [e.event_id, e]));
  const nodeById = new Map(view.nodes.map(n => [n.id, n]));
  const endpointCache = new Map<string, { seat: SeatId | null; confidence: Confidence }>();

  // Map task/item/project entities to seats linked via active edges so task-mediated links draw cleanly.
  const entityToSeats = new Map<string, { seat: SeatId; link: LinkRow }[]>();
  const addEntitySeat = (entityKey: string, seat: SeatId, link: LinkRow) => {
    const list = entityToSeats.get(entityKey) ?? [];
    if (!list.some(x => x.seat === seat && x.link.link_id === link.link_id)) {
      list.push({ seat, link });
      entityToSeats.set(entityKey, list);
    }
  };

  const connectors = new Map<string, PanoramaConnector>();
  const connectorMeta = new Map<string, { hasEvent: boolean; sortIso: string }>();
  const upsertConnector = (
    conn: PanoramaConnector,
    meta: { hasEvent: boolean; sortIso: string },
  ) => {
    if (conn.fromSeat === conn.toSeat) return;
    if (!showInferred && conn.kind === 'inferred') return;
    const key = `${conn.fromSeat}->${conn.toSeat}`;
    const existing = connectors.get(key);
    if (!existing) {
      connectors.set(key, conn);
      connectorMeta.set(key, meta);
      return;
    }
    const prevMeta = connectorMeta.get(key) ?? { hasEvent: false, sortIso: '' };
    const rank = (k: PanoramaConnector['kind']) =>
      k === 'message' ? 3 : k === 'dependency' ? 2 : 1;
    const newRank = rank(conn.kind);
    const oldRank = rank(existing.kind);
    if (
      newRank > oldRank ||
      (newRank === oldRank &&
        ((meta.hasEvent && !prevMeta.hasEvent) ||
          (meta.hasEvent === prevMeta.hasEvent && meta.sortIso >= prevMeta.sortIso)))
    ) {
      connectors.set(key, conn);
      connectorMeta.set(key, meta);
    }
  };

  // 1. Direct seat/session/bot -> seat/session/bot links (resolved via binding graph)
  for (const l of activeLinks) {
    const fromRes = resolveEntityEndpointSeat(
      l.from_type,
      l.from_id,
      links,
      atIso,
      endpointCache,
    );
    const toRes = resolveEntityEndpointSeat(
      l.to_type,
      l.to_id,
      links,
      atIso,
      endpointCache,
    );
    if (fromRes.seat && !toRes.seat && l.to_type !== 'seat') {
      addEntitySeat(`${l.to_type}:${l.to_id}`, fromRes.seat, l);
    }
    if (toRes.seat && !fromRes.seat && l.from_type !== 'seat') {
      addEntitySeat(`${l.from_type}:${l.from_id}`, toRes.seat, l);
    }
    if (!fromRes.seat || !toRes.seat || fromRes.seat === toRes.seat) continue;

    const ev = l.evidence_ref ? eventById.get(l.evidence_ref) : undefined;
    const isInferred =
      l.confidence !== 'exact' ||
      !l.evidence_ref ||
      fromRes.confidence !== 'exact' ||
      toRes.confidence !== 'exact';
    const kind: PanoramaConnector['kind'] = isInferred
      ? 'inferred'
      : l.relation === 'message'
        ? 'message'
        : 'dependency';
    const fromMeta = SEAT_META[fromRes.seat];
    const toMeta = SEAT_META[toRes.seat];
    const summary =
      cleanHumanText(ev?.summary, 120) ??
      cleanHumanText(ev?.event_label, 80) ??
      (kind === 'inferred'
        ? '两条记录存在关联线索，但尚无直接交接证据。'
        : kind === 'message'
          ? `${fromMeta.roleName} 向 ${toMeta.roleName} 发起已观测交接。`
          : `${fromMeta.roleName} 与 ${toMeta.roleName} 存在确定依赖关系。`);

    upsertConnector(
      {
        id: l.link_id,
        fromSeat: fromRes.seat,
        toSeat: toRes.seat,
        kind,
        confidence: isInferred ? 'inferred' : 'exact',
        selectId: l.link_id,
        title: `${fromMeta.roleName} → ${toMeta.roleName}`,
        summary,
        timeLabel: formatClockTime(ev?.source_time ?? ev?.observed_at ?? l.valid_from),
      },
      { hasEvent: Boolean(ev), sortIso: ev?.observed_at ?? l.valid_from },
    );
  }

  // 2. Graph edges (resolve seat nodes and item:*:session|bot:* nodes via binding graph)
  for (const e of view.edges) {
    const fromRes = resolveGraphNodeEndpointSeat(
      e.from,
      nodeById,
      links,
      atIso,
      endpointCache,
    );
    const toRes = resolveGraphNodeEndpointSeat(
      e.to,
      nodeById,
      links,
      atIso,
      endpointCache,
    );
    if (!fromRes.seat || !toRes.seat || fromRes.seat === toRes.seat) continue;
    const ev = e.evidence_ref ? eventById.get(e.evidence_ref) : undefined;
    const fromMeta = SEAT_META[fromRes.seat];
    const toMeta = SEAT_META[toRes.seat];
    const isInferred =
      e.kind === 'inferred' ||
      e.confidence !== 'exact' ||
      fromRes.confidence !== 'exact' ||
      toRes.confidence !== 'exact';
    const kind: PanoramaConnector['kind'] = isInferred ? 'inferred' : e.kind;
    upsertConnector(
      {
        id: e.id,
        fromSeat: fromRes.seat,
        toSeat: toRes.seat,
        kind,
        confidence: isInferred ? 'inferred' : e.confidence,
        selectId: e.id,
        title: `${fromMeta.roleName} → ${toMeta.roleName}`,
        summary:
          cleanHumanText(ev?.summary, 120) ??
          cleanHumanText(ev?.event_label, 80) ??
          (kind === 'inferred'
            ? '推断协作关联，需在技术证据中核验。'
            : `${fromMeta.roleName} 与 ${toMeta.roleName} 的已观测协作。`),
        timeLabel: formatClockTime(ev?.source_time ?? ev?.observed_at),
      },
      { hasEvent: Boolean(ev), sortIso: ev?.observed_at ?? '' },
    );
  }

  // 3. Task-mediated seat-to-seat collaboration (coordinator -> worker via shared task, worker-a || worker-b -> qa)
  for (const [entityKey, entries] of entityToSeats.entries()) {
    if (entries.length < 2) continue;
    const sorted = [...entries].sort(
      (a, b) => SEAT_META[a.seat].stage - SEAT_META[b.seat].stage || SEATS.indexOf(a.seat) - SEATS.indexOf(b.seat),
    );
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        const a = sorted[i];
        const b = sorted[j];
        if (a.seat === b.seat) continue;
        // Connect across adjacent stages or assistant -> coordinator inside stage 1
        const stageDiff = SEAT_META[b.seat].stage - SEAT_META[a.seat].stage;
        if (stageDiff === 0 && !(a.seat === 'assistant' && b.seat === 'coordinator')) continue;
        if (stageDiff > 1) continue;
        const inferred =
          a.link.confidence !== 'exact' ||
          b.link.confidence !== 'exact' ||
          !a.link.evidence_ref ||
          !b.link.evidence_ref;
        const ev = b.link.evidence_ref ? eventById.get(b.link.evidence_ref) : undefined;
        const fromMeta = SEAT_META[a.seat];
        const toMeta = SEAT_META[b.seat];
        const kind: PanoramaConnector['kind'] = inferred
          ? 'inferred'
          : a.link.relation === 'message' || b.link.relation === 'message'
            ? 'message'
            : 'dependency';
        const linkId = b.link.link_id;
        upsertConnector(
          {
            id: `via:${entityKey}:${a.seat}:${b.seat}`,
            fromSeat: a.seat,
            toSeat: b.seat,
            kind,
            confidence: inferred ? 'inferred' : 'exact',
            selectId: linkId,
            title: `${fromMeta.roleName} → ${toMeta.roleName}`,
            summary:
              cleanHumanText(ev?.summary, 120) ??
              (inferred
                ? '两条记录共享关联线索，但尚无直接交接证据。'
                : '基于同一任务记录的协作依赖。'),
            timeLabel: formatClockTime(ev?.source_time ?? ev?.observed_at ?? b.link.valid_from),
          },
          { hasEvent: Boolean(ev), sortIso: ev?.observed_at ?? b.link.valid_from },
        );
      }
    }
  }

  // 4. Fallback: include observed exact cross-seat handoffs resolved via bot_requests/payload parties.
  const observedHandoffs = buildRecentHandoffs({
    view,
    links,
    connectors: [...connectors.values()],
    atIso,
    inReplayGap,
  });
  for (const item of observedHandoffs) {
    if (!item.fromSeat || !item.toSeat || item.fromSeat === item.toSeat) continue;
    const pairKey = `${item.fromSeat}->${item.toSeat}`;
    if (connectors.has(pairKey)) continue;
    const ev = eventById.get(item.selectId);
    if (!ev || ev.confidence !== 'exact') continue;
    const evKind = classifyTimelineKind(ev);
    if (evKind !== 'handoff' && evKind !== 'qa_feedback') continue;
    const fromMeta = SEAT_META[item.fromSeat];
    const toMeta = SEAT_META[item.toSeat];
    upsertConnector(
      {
        id: `handoff:${item.id}`,
        fromSeat: item.fromSeat,
        toSeat: item.toSeat,
        kind: 'message',
        confidence: 'exact',
        selectId: item.selectId,
        title: `${fromMeta.roleName} → ${toMeta.roleName}`,
        summary:
          item.summary ??
          cleanHumanText(item.title, 80) ??
          `${fromMeta.roleName} 向 ${toMeta.roleName} 发起已观测交接。`,
        timeLabel: item.timeLabel,
      },
      { hasEvent: true, sortIso: ev.observed_at },
    );
  }

  return [...connectors.values()];
}

export function computeConnectedPath(
  connectors: PanoramaConnector[],
  hoveredSeat: SeatId | null,
  hoveredConnectorId: string | null,
): { activeSeatIds: Set<SeatId>; activeConnectorIds: Set<string> } {
  const activeSeatIds = new Set<SeatId>();
  const activeConnectorIds = new Set<string>();

  if (hoveredConnectorId) {
    const conn = connectors.find(c => c.id === hoveredConnectorId);
    if (conn) {
      activeConnectorIds.add(conn.id);
      activeSeatIds.add(conn.fromSeat);
      activeSeatIds.add(conn.toSeat);
    }
    return { activeSeatIds, activeConnectorIds };
  }

  if (!hoveredSeat) {
    return { activeSeatIds, activeConnectorIds };
  }

  activeSeatIds.add(hoveredSeat);

  // Walk downstream edges
  const downQueue: SeatId[] = [hoveredSeat];
  const downVisited = new Set<SeatId>([hoveredSeat]);
  while (downQueue.length > 0) {
    const curr = downQueue.shift()!;
    for (const conn of connectors) {
      if (conn.fromSeat === curr) {
        activeConnectorIds.add(conn.id);
        activeSeatIds.add(conn.toSeat);
        if (!downVisited.has(conn.toSeat)) {
          downVisited.add(conn.toSeat);
          downQueue.push(conn.toSeat);
        }
      }
    }
  }

  // Walk upstream edges
  const upQueue: SeatId[] = [hoveredSeat];
  const upVisited = new Set<SeatId>([hoveredSeat]);
  while (upQueue.length > 0) {
    const curr = upQueue.shift()!;
    for (const conn of connectors) {
      if (conn.toSeat === curr) {
        activeConnectorIds.add(conn.id);
        activeSeatIds.add(conn.fromSeat);
        if (!upVisited.has(conn.fromSeat)) {
          upVisited.add(conn.fromSeat);
          upQueue.push(conn.fromSeat);
        }
      }
    }
  }

  return { activeSeatIds, activeConnectorIds };
}

export function buildMilestones(params: {
  orderedEvents: EventRow[];
  links: LinkRow[];
  startMs: number;
  endMs: number;
  atIso: string;
}): MilestoneItem[] {
  const { orderedEvents, links, startMs, endMs, atIso } = params;
  const span = Math.max(endMs - startMs, 1);
  const resolveCache = new Map<string, SeatId | null>();
  interface MilestoneCandidate {
    item: MilestoneItem;
    localMinute: string;
    cleanTaskTitle: string | null;
  }
  const candidates: MilestoneCandidate[] = [];
  const titledCompletedMinutes = new Set<string>();
  const titledCompletedMinuteSeats = new Set<string>();

  for (const ev of orderedEvents) {
    const kind = classifyTimelineKind(ev);
    if (kind === 'other' || kind === 'gap') continue;

    const timeMs = Date.parse(ev.observed_at);
    if (!Number.isFinite(timeMs)) continue;

    const seatId = resolveEventSeat(ev, links, atIso, resolveCache);
    const roleName = seatId ? SEAT_META[seatId].roleName : null;

    let label = cleanHumanText(ev.event_label, 32);
    if (!label) {
      if (kind === 'qa_feedback') {
        const round = ev.payload_redacted?.round;
        label = round === 1 || round === 2 || round === '1' || round === '2'
          ? `QA 反馈 ${round}/2`
          : 'QA 反馈';
      } else {
        label = MILESTONE_DEFAULT_LABELS[kind];
      }
    }

    const cleanTaskTitle = cleanHumanText(ev.task_title, 80);
    const cleanProjectName = cleanHumanText(ev.project_name, 40);
    const subLabel = cleanTaskTitle ?? roleName ?? cleanProjectName;
    if (kind === 'completed' && !subLabel) continue;

    const sourceOrObserved = ev.source_time ?? ev.observed_at;
    const timeLabel = formatClockTime(sourceOrObserved);
    const localMinute = formatLocalDateTime(sourceOrObserved).slice(0, 16) || timeLabel;
    const pct = Math.min(100, Math.max(0, ((timeMs - startMs) / span) * 100));

    if (kind === 'completed' && cleanTaskTitle !== null) {
      titledCompletedMinutes.add(localMinute);
      if (seatId) titledCompletedMinuteSeats.add(`${localMinute}|${seatId}`);
    }

    candidates.push({
      item: {
        id: ev.event_id,
        event: ev,
        kind,
        label,
        subLabel,
        seatId,
        roleName,
        timeMs,
        timeLabel,
        positionPct: pct,
      },
      localMinute,
      cleanTaskTitle,
    });
  }

  const items: MilestoneItem[] = [];
  const indexByDedupKey = new Map<string, number>();

  for (const candidate of candidates) {
    const { item, localMinute, cleanTaskTitle } = candidate;
    if (item.kind === 'completed' && cleanTaskTitle === null) {
      if (item.seatId && titledCompletedMinuteSeats.has(`${localMinute}|${item.seatId}`)) {
        continue;
      }
      if (!item.seatId && titledCompletedMinutes.has(localMinute)) {
        continue;
      }
    }

    const dedupTitle = (cleanTaskTitle ?? `${item.label}|${item.subLabel ?? ''}`)
      .trim()
      .toLowerCase();
    const dedupKey = `${localMinute}|${item.kind}|${dedupTitle}`;
    const existingIdx = indexByDedupKey.get(dedupKey);
    if (existingIdx !== undefined) {
      items[existingIdx] = item;
    } else {
      indexByDedupKey.set(dedupKey, items.length);
      items.push(item);
    }
  }

  return items;
}

export function buildAttentionItems(params: {
  roleModels: RoleCardModel[];
  view: Snapshot;
  links: LinkRow[];
  atIso: string;
  inReplayGap: boolean;
  isReplay?: boolean;
}): AttentionItem[] {
  const { roleModels, view, links, atIso, inReplayGap, isReplay = false } = params;
  if (inReplayGap) return [];

  const orderedEvents = [...view.events].sort(compareEventsAsc);
  const resolveCache = new Map<string, SeatId | null>();
  const seatViewById = new Map<SeatId, SeatView>(view.seats.map(s => [s.id, s]));
  const items: AttentionItem[] = [];

  for (const role of roleModels) {
    const rawSeat = seatViewById.get(role.id);
    const rawSeatState = rawSeat?.state as string | undefined;
    const authoritativeNoNeedsYou =
      !isReplay &&
      rawSeat !== undefined &&
      rawSeat.needs_you === 0 &&
      rawSeatState !== 'waiting_human' &&
      rawSeatState !== 'blocked';

    const isDecision =
      !authoritativeNoNeedsYou && (role.state === 'waiting_human' || role.needsYouCount > 0);
    const isBlocked = role.state === 'blocked';
    if (!isDecision && !isBlocked) continue;

    const seatEvent = [...orderedEvents]
      .reverse()
      .find(
        ev =>
          !isGapLikeEvent(ev) &&
          resolveEventSeat(ev, links, atIso, resolveCache) === role.id &&
          (isDecision ? isHumanNeedsYouEvent(ev) : classifyTimelineKind(ev) === 'blocked'),
      );

    items.push({
      id: `${role.id}:${seatEvent?.event_id ?? role.selectId}`,
      seatId: role.id,
      meta: role.meta,
      kind: isDecision ? 'decision' : 'blocked',
      title:
        cleanHumanText(seatEvent?.task_title, 60) ??
        role.taskTitle,
      summary:
        cleanHumanText(seatEvent?.summary, 140) ??
        role.summary ??
        (isDecision ? '正在等待你的确认或范围决定。' : '当前推进遇到明确阻塞，需要处理。'),
      timeLabel: formatClockTime(seatEvent?.source_time ?? seatEvent?.observed_at ?? atIso),
      selectId: seatEvent?.event_id ?? role.selectId,
    });
  }

  return items.sort((a, b) => Number(b.kind === 'decision') - Number(a.kind === 'decision'));
}

export function buildRecentHandoffs(params: {
  view: Snapshot;
  links: LinkRow[];
  connectors: PanoramaConnector[];
  atIso: string;
  inReplayGap: boolean;
}): HandoffItem[] {
  const { view, links, connectors, atIso, inReplayGap } = params;
  if (inReplayGap) return [];

  const seenIds = new Set<string>();
  const resolveCache = new Map<string, SeatId | null>();
  const endpointCache = new Map<string, { seat: SeatId | null; confidence: Confidence }>();

  const linksByEvidenceRef = new Map<string, LinkRow[]>();
  for (const l of links) {
    if (
      (l.relation !== 'message' && l.relation !== 'dependency') ||
      l.confidence !== 'exact' ||
      !l.evidence_ref ||
      l.valid_from > atIso ||
      (l.valid_to && l.valid_to <= atIso)
    ) {
      continue;
    }
    const list = linksByEvidenceRef.get(l.evidence_ref) ?? [];
    list.push(l);
    linksByEvidenceRef.set(l.evidence_ref, list);
  }

  const resolvePayloadPartySeat = (botId: unknown, sessionId: unknown): SeatId | null => {
    const refs: { type: string; id: string }[] = [];
    if (typeof botId === 'string' && botId.length > 0) refs.push({ type: 'bot', id: botId });
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      refs.push({ type: 'session', id: sessionId });
    }
    if (refs.length === 0) return null;
    const key = `${atIso}|party|${typeof botId === 'string' ? botId : ''}|${typeof sessionId === 'string' ? sessionId : ''}`;
    const cached = resolveCache.get(key);
    if (cached !== undefined) return cached;
    const seat = resolveSeat(refs, links, atIso).seat;
    resolveCache.set(key, seat);
    return seat;
  };

  // Prefer explicit handoff and qa_feedback events over plain assignments; never attribute inferred edges as handoff senders.
  const exactConnectors = connectors.filter(c => c.kind === 'message' || c.kind === 'dependency');
  const allRelevant = [...view.events]
    .sort(compareEventsAsc)
    .reverse()
    .filter(ev => {
      const k = classifyTimelineKind(ev);
      return k === 'handoff' || k === 'qa_feedback' || k === 'assignment';
    });

  const primaryEvents = allRelevant.filter(ev => {
    const k = classifyTimelineKind(ev);
    return k === 'handoff' || k === 'qa_feedback';
  });
  const candidateEvents = primaryEvents.length > 0 ? primaryEvents : allRelevant;

  const collected: HandoffItem[] = [];
  for (const ev of candidateEvents) {
    const kind = classifyTimelineKind(ev);
    let fromSeat: SeatId | null = null;
    let toSeat: SeatId | null = null;

    // 1. Resolve direction from active exact message/dependency link referencing this event.
    const evLinks = linksByEvidenceRef.get(ev.event_id) ?? [];
    for (const l of evLinks) {
      const fromRes = resolveEntityEndpointSeat(l.from_type, l.from_id, links, atIso, endpointCache);
      const toRes = resolveEntityEndpointSeat(l.to_type, l.to_id, links, atIso, endpointCache);
      if (fromRes.seat && toRes.seat && fromRes.seat !== toRes.seat) {
        fromSeat = fromRes.seat;
        toSeat = toRes.seat;
        break;
      }
      if (!fromSeat && fromRes.seat) fromSeat = fromRes.seat;
      if (!toSeat && toRes.seat) toSeat = toRes.seat;
    }

    // 2. Fill missing side from event payload sender/recipient fields when exact.
    if (ev.confidence === 'exact') {
      const p = ev.payload_redacted ?? {};
      if (!fromSeat) fromSeat = resolvePayloadPartySeat(p.from_bot_id, p.from_session_id);
      if (!toSeat) toSeat = resolvePayloadPartySeat(p.to_bot_id, p.to_session_id);
    }

    // 3. Fallback to event seat binding (never inventing a cross-seat self-loop).
    const seatId = resolveEventSeat(ev, links, atIso, resolveCache);
    if (!fromSeat && !toSeat && seatId) {
      if (kind === 'assignment' && seatId !== 'coordinator') {
        fromSeat = 'coordinator';
        toSeat = seatId;
      } else {
        const exactConn = exactConnectors.find(c => c.selectId === ev.event_id);
        if (exactConn) {
          fromSeat = exactConn.fromSeat;
          toSeat = exactConn.toSeat;
        } else {
          fromSeat = seatId;
          toSeat = null;
        }
      }
    } else if (fromSeat && !toSeat && seatId && seatId !== fromSeat) {
      toSeat = seatId;
    } else if (!fromSeat && toSeat && seatId && seatId !== toSeat) {
      fromSeat = seatId;
    }

    // 4. Hard self-loop normalization: never allow X -> X.
    if (fromSeat && toSeat && fromSeat === toSeat) {
      toSeat = null;
    }

    const fromLabel = fromSeat ? SEAT_META[fromSeat].roleName : '团队成员';
    const toLabel = toSeat
      ? SEAT_META[toSeat].roleName
      : fromSeat
        ? SEAT_META[fromSeat].roleName
        : '协作成员';
    const title =
      cleanHumanText(ev.event_label, 48) ??
      cleanHumanText(ev.task_title, 48) ??
      (kind === 'qa_feedback'
        ? 'QA 反馈结果'
        : kind === 'handoff'
          ? '已观测交接'
          : '任务分派');
    const summary = cleanHumanText(ev.summary, 110);

    seenIds.add(ev.event_id);
    collected.push({
      id: ev.event_id,
      fromSeat,
      toSeat,
      fromLabel,
      toLabel,
      title,
      summary,
      timeLabel: formatClockTime(ev.source_time ?? ev.observed_at),
      selectId: ev.event_id,
      isQaFeedback: kind === 'qa_feedback',
    });
  }

  // Also include observed message connectors whose backing event wasn't already listed.
  for (const conn of exactConnectors) {
    if (conn.kind !== 'message') continue;
    if (seenIds.has(conn.selectId)) continue;
    collected.push({
      id: conn.id,
      fromSeat: conn.fromSeat,
      toSeat: conn.toSeat,
      fromLabel: SEAT_META[conn.fromSeat].roleName,
      toLabel: SEAT_META[conn.toSeat].roleName,
      title: '已观测交接',
      summary: cleanHumanText(conn.summary, 110),
      timeLabel: conn.timeLabel,
      selectId: conn.selectId,
      isQaFeedback: false,
    });
  }

  // Prioritize genuine cross-seat handoffs (newest-first) before single-seat fallbacks.
  const crossSeat = collected.filter(
    item => item.fromSeat && item.toSeat && item.fromSeat !== item.toSeat,
  );
  const singleSeat = collected.filter(
    item => !item.fromSeat || !item.toSeat || item.fromSeat === item.toSeat,
  );
  return [...crossSeat, ...singleSeat].slice(0, 4);
}
