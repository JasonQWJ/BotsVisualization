import {
  SEATS,
  stale,
  type Entities,
  type EventRow,
  type GraphEdge,
  type GraphNode,
  type JsonValue,
  type LinkRow,
  type SeatId,
  type SeatState,
  type SeatView,
  type Snapshot,
  type SourceHealth,
  type TimelineKind,
  type UsageToday,
} from '../../protocol';
import {
  applyEventDisplayFields,
  finiteFraction,
  finiteNonNeg,
  isSafeModelName,
  medianFinite,
  normalizeFiniteNumber,
  resolveEffectiveTimeZone,
  resolveLocalDateKey,
  sanitizeDisplayText,
  sanitizeProjectName,
} from './display';
import { createSeatResolver } from './links';
import { toStrictJsonValue } from './json-value';

export const ACTIVITY_BUCKET_COUNT = 16;
export const ACTIVITY_BUCKET_MS = 2 * 60 * 1000;

export type LiveAgentState = 'working' | 'blocked' | 'waiting' | 'done';
export type LiveTruthOrigin = 'live_agents' | 'host_event';

export interface LiveAgentRecord {
  key: string;
  state: LiveAgentState;
  state_started_at: string | null;
  observed_at: string;
  origin: LiveTruthOrigin;
  session_id?: string;
  terminal_id?: string;
  pane_key?: string;
  workspace_id?: string;
  seat?: SeatId;
  task_title?: string;
}

export interface ProjectionMetadata {
  capturedAt?: string;
  projectNamesById?: Readonly<Record<string, string>>;
  projectNamesByWorkspaceId?: Readonly<Record<string, string>>;
  itemProjectsByItemId?: Readonly<Record<string, { projectId: string; projectName?: string }>>;
  liveTaskTitlesBySessionId?: Readonly<Record<string, string>>;
  liveTaskTitlesByTerminalId?: Readonly<Record<string, string>>;
  ignoredProjectIds?: readonly string[];
  ignoredWorkspaceIds?: readonly string[];
  liveAgents?: readonly LiveAgentRecord[];
  liveTruthAvailable?: boolean;
  liveTruthSource?: LiveTruthOrigin;
  liveTruthGlobalCoverage?: boolean;
  workspaceSeatsByWorkspaceId?: Readonly<Record<string, SeatId>>;
}

const STRUCTURED_PANE_SESSION_RE =
  /^structured-agent-session-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:$|:)/i;

/** Browser-safe extractor for `structured-agent-session-<uuid>` prefixes inside host `pane_key` values. */
export function extractStructuredSessionIdFromPaneKey(paneKey: unknown): string | null {
  if (typeof paneKey !== 'string' || paneKey.length === 0) return null;
  const match = STRUCTURED_PANE_SESSION_RE.exec(paneKey);
  return match ? match[1] : null;
}

export interface ProjectOptions {
  metadata?: ProjectionMetadata;
  usageEvents?: readonly EventRow[];
  timezone?: string;
  isReplay?: boolean;
  now?: string;
  activityBuckets?: readonly number[];
}

const roles = ['主秘书', '协调者', 'Worker A', 'Worker B', '只读盲审 QA', '侦察与限额替补'];
const roleBySeat = new Map<SeatId, string>(SEATS.map((id, i) => [id, roles[i]]));
const SEAT_ID_SET = new Set<string>(SEATS);
const LIVE_STATE_RANK: Readonly<Record<LiveAgentState, number>> = {
  working: 4,
  waiting: 3,
  blocked: 2,
  done: 1,
};

function parseIsoMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function validIsoString(value: unknown): string | null {
  const ms = parseIsoMs(value);
  return ms !== null ? new Date(ms).toISOString() : null;
}

function earliestValidIso(values: readonly (string | null | undefined)[]): string | null {
  let bestMs = Number.POSITIVE_INFINITY;
  let bestIso: string | null = null;
  for (const v of values) {
    const ms = parseIsoMs(v);
    if (ms !== null && ms < bestMs) {
      bestMs = ms;
      bestIso = new Date(ms).toISOString();
    }
  }
  return bestIso;
}

function latestValidIso(values: readonly (string | null | undefined)[]): string | null {
  let bestMs = Number.NEGATIVE_INFINITY;
  let bestIso: string | null = null;
  for (const v of values) {
    const ms = parseIsoMs(v);
    if (ms !== null && ms > bestMs) {
      bestMs = ms;
      bestIso = new Date(ms).toISOString();
    }
  }
  return bestIso;
}

function formatPrefixedSummary(prefix: string, detail: string | null | undefined): string | null {
  const clean = typeof detail === 'string' ? sanitizeDisplayText(detail) : null;
  if (!clean) return null;
  const text = clean.startsWith(prefix) ? clean : `${prefix}${clean}`;
  return sanitizeDisplayText(text);
}

/** Browser-safe bucket counter across real events in `[atMs - bucketCount * bucketMs, atMs]`. */
export function computeActivityBuckets(
  events: readonly EventRow[],
  atMs: number,
  bucketCount = ACTIVITY_BUCKET_COUNT,
  bucketMs = ACTIVITY_BUCKET_MS,
): number[] {
  const count =
    Number.isFinite(bucketCount) && bucketCount >= 1 && bucketCount <= 64
      ? Math.floor(bucketCount)
      : ACTIVITY_BUCKET_COUNT;
  const stepMs =
    Number.isFinite(bucketMs) && bucketMs >= 1000 ? Math.floor(bucketMs) : ACTIVITY_BUCKET_MS;
  const buckets = Array<number>(count).fill(0);
  if (!Number.isFinite(atMs)) return buckets;
  const windowStartMs = atMs - count * stepMs;
  for (const e of events) {
    if (e.type === 'gap' || e.type === 'baseline') continue;
    const obsMs = parseIsoMs(e.observed_at);
    if (obsMs === null || obsMs > atMs) continue;
    const srcMs = parseIsoMs(e.source_time);
    const tsMs = srcMs !== null && srcMs <= atMs ? srcMs : obsMs;
    if (tsMs < windowStartMs || tsMs > atMs) continue;
    const idx =
      tsMs === atMs
        ? count - 1
        : Math.min(count - 1, Math.floor((tsMs - windowStartMs) / stepMs));
    buckets[idx] += 1;
  }
  return buckets;
}

/** Normalizes any candidate bucket array into exact finite non-negative integers. */
export function normalizeActivityBuckets(
  raw: readonly number[],
  expectedLen = ACTIVITY_BUCKET_COUNT,
): number[] {
  const len =
    Number.isFinite(expectedLen) && expectedLen >= 1 && expectedLen <= 64
      ? Math.floor(expectedLen)
      : ACTIVITY_BUCKET_COUNT;
  const out = Array<number>(len).fill(0);
  for (let i = 0; i < len && i < raw.length; i++) {
    const val = raw[i];
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      const floored = Math.floor(val);
      out[i] = Object.is(floored, -0) ? 0 : floored;
    }
  }
  return out;
}

function isValidLiveAgentState(value: unknown): value is LiveAgentState {
  return value === 'working' || value === 'blocked' || value === 'waiting' || value === 'done';
}

function isNewerLiveRecord(candidate: LiveAgentRecord, existing: LiveAgentRecord): boolean {
  const candObs = parseIsoMs(candidate.observed_at) ?? 0;
  const existObs = parseIsoMs(existing.observed_at) ?? 0;
  if (candObs !== existObs) return candObs > existObs;
  if (candidate.origin !== existing.origin) return candidate.origin === 'host_event';
  const candStart = parseIsoMs(candidate.state_started_at) ?? 0;
  const existStart = parseIsoMs(existing.state_started_at) ?? 0;
  if (candStart !== existStart) return candStart > existStart;
  return LIVE_STATE_RANK[candidate.state] > LIVE_STATE_RANK[existing.state];
}

function canonicalLiveKey(record: LiveAgentRecord): string {
  const paneSid = extractStructuredSessionIdFromPaneKey(record.pane_key);
  const effSid = record.session_id ?? paneSid;
  if (effSid) return `session:${effSid}`;
  if (record.terminal_id) return `terminal:${record.terminal_id}`;
  if (record.pane_key) return `pane:${record.pane_key}`;
  return record.key;
}

function mergeLiveAgentRecords(existing: LiveAgentRecord, incoming: LiveAgentRecord): LiveAgentRecord {
  const winner = isNewerLiveRecord(incoming, existing) ? incoming : existing;
  const loser = winner === incoming ? existing : incoming;
  const merged: LiveAgentRecord = {
    key: winner.key,
    state: winner.state,
    state_started_at: winner.state_started_at ?? loser.state_started_at,
    observed_at: winner.observed_at || loser.observed_at,
    origin: winner.origin,
  };
  const sid = winner.session_id ?? loser.session_id;
  const tid = winner.terminal_id ?? loser.terminal_id;
  const pk = winner.pane_key ?? loser.pane_key;
  const wid = winner.workspace_id ?? loser.workspace_id;
  const seat = winner.seat ?? loser.seat;
  const title = winner.task_title ?? loser.task_title;
  if (sid) merged.session_id = sid;
  if (tid) merged.terminal_id = tid;
  if (pk) merged.pane_key = pk;
  if (wid) merged.workspace_id = wid;
  if (seat) merged.seat = seat;
  if (title) merged.task_title = title;
  merged.key = canonicalLiveKey(merged);
  return merged;
}

interface SessionAliasMaps {
  nativeConvBySessionId: ReadonlyMap<string, ReadonlySet<string>>;
  sessionIdsByNativeConv: ReadonlyMap<string, ReadonlySet<string>>;
}

function collectLinkedSessionIds(
  seeds: readonly (string | null | undefined)[],
  aliases?: SessionAliasMaps,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const add = (id: string | null | undefined) => {
    if (typeof id !== 'string' || id.length === 0 || seen.has(id) || seen.size >= 32) return;
    seen.add(id);
    result.push(id);
  };
  for (const seed of seeds) add(seed);
  if (aliases) {
    for (let i = 0; i < result.length && seen.size < 32; i++) {
      const id = result[i];
      for (const convId of aliases.nativeConvBySessionId.get(id) ?? []) add(convId);
      for (const sid of aliases.sessionIdsByNativeConv.get(id) ?? []) add(sid);
    }
  }
  return result;
}

function deduplicateLiveAgents(
  records: readonly LiveAgentRecord[],
  sessionAliases?: SessionAliasMaps,
): LiveAgentRecord[] {
  const byCanonicalKey = new Map<string, LiveAgentRecord>();
  const keyBySessionId = new Map<string, string>();
  const keyByTerminalId = new Map<string, string>();
  const keyByPaneKey = new Map<string, string>();

  const registerIndices = (key: string, rec: LiveAgentRecord) => {
    const paneSid = extractStructuredSessionIdFromPaneKey(rec.pane_key);
    for (const sid of collectLinkedSessionIds([rec.session_id, paneSid], sessionAliases)) {
      keyBySessionId.set(sid, key);
    }
    if (rec.terminal_id) keyByTerminalId.set(rec.terminal_id, key);
    if (rec.pane_key) keyByPaneKey.set(rec.pane_key, key);
  };

  for (const raw of records) {
    if (!raw || !isValidLiveAgentState(raw.state)) continue;
    const candidate: LiveAgentRecord = {
      key: raw.key || '',
      state: raw.state,
      state_started_at: validIsoString(raw.state_started_at),
      observed_at: validIsoString(raw.observed_at) ?? '',
      origin: raw.origin === 'host_event' ? 'host_event' : 'live_agents',
    };
    if (typeof raw.session_id === 'string' && raw.session_id.length > 0) {
      candidate.session_id = raw.session_id;
    }
    if (typeof raw.terminal_id === 'string' && raw.terminal_id.length > 0) {
      candidate.terminal_id = raw.terminal_id;
    }
    if (typeof raw.pane_key === 'string' && raw.pane_key.length > 0) {
      candidate.pane_key = raw.pane_key;
    }
    if (typeof raw.workspace_id === 'string' && raw.workspace_id.length > 0) {
      candidate.workspace_id = raw.workspace_id;
    }
    if (typeof raw.seat === 'string' && SEAT_ID_SET.has(raw.seat)) {
      candidate.seat = raw.seat;
    }
    const cleanTitle = typeof raw.task_title === 'string' ? sanitizeDisplayText(raw.task_title) : null;
    if (cleanTitle) candidate.task_title = cleanTitle;
    candidate.key = canonicalLiveKey(candidate);
    if (!candidate.key) continue;

    const matchedKeys = new Set<string>();
    if (byCanonicalKey.has(candidate.key)) matchedKeys.add(candidate.key);
    const paneSid = extractStructuredSessionIdFromPaneKey(candidate.pane_key);
    for (const sid of collectLinkedSessionIds([candidate.session_id, paneSid], sessionAliases)) {
      const hit = keyBySessionId.get(sid);
      if (hit && byCanonicalKey.has(hit)) matchedKeys.add(hit);
    }
    if (candidate.terminal_id) {
      const hit = keyByTerminalId.get(candidate.terminal_id);
      if (hit && byCanonicalKey.has(hit)) matchedKeys.add(hit);
    }
    if (candidate.pane_key) {
      const hit = keyByPaneKey.get(candidate.pane_key);
      if (hit && byCanonicalKey.has(hit)) matchedKeys.add(hit);
    }

    let merged = candidate;
    if (matchedKeys.size > 0) {
      for (const oldKey of matchedKeys) {
        const existing = byCanonicalKey.get(oldKey);
        if (existing) {
          merged = mergeLiveAgentRecords(existing, merged);
          byCanonicalKey.delete(oldKey);
        }
      }
      // Clear stale secondary index pointers to deleted keys before re-indexing merged key.
      for (const [sid, target] of keyBySessionId) {
        if (matchedKeys.has(target)) keyBySessionId.set(sid, merged.key);
      }
      for (const [tid, target] of keyByTerminalId) {
        if (matchedKeys.has(target)) keyByTerminalId.set(tid, merged.key);
      }
      for (const [pk, target] of keyByPaneKey) {
        if (matchedKeys.has(target)) keyByPaneKey.set(pk, merged.key);
      }
    }
    byCanonicalKey.set(merged.key, merged);
    registerIndices(merged.key, merged);
  }
  return [...byCanonicalKey.values()];
}

function status(value: unknown): SeatState {
  if (value === 'waiting' || value === 'waiting_human') return 'waiting_human';
  if (value === 'blocked') return 'blocked';
  if (value === 'working') return 'working';
  if (value === 'done') return 'done';
  if (value === 'idle') return 'idle';
  return 'unknown';
}

function recordGet(map: Readonly<Record<string, string>> | undefined, key: unknown): string | null {
  if (!map || typeof key !== 'string' || key.length === 0) return null;
  if (!Object.prototype.hasOwnProperty.call(map, key)) return null;
  const val = map[key];
  return typeof val === 'string' && val.length > 0 ? val : null;
}

function setNodeOptionalText(
  target: GraphNode,
  projectName: string | null,
  taskTitle: string | null,
  summary: string | null,
): void {
  if (projectName !== null) target.project_name = projectName;
  if (taskTitle !== null) target.task_title = taskTitle;
  if (summary !== null) target.summary = summary;
}

/** Only exact dependency edges affect layout; cycles are placed in the first column. */
export function layout(nodes: GraphNode[], edges: GraphEdge[]): GraphNode[] {
  const degree = new Map(nodes.map(n => [n.id, 0]));
  const children = new Map<string, string[]>();
  const level = new Map<string, number>();
  for (const edge of edges) {
    if (edge.kind !== 'dependency' || edge.confidence !== 'exact' || !degree.has(edge.from) || !degree.has(edge.to)) continue;
    degree.set(edge.to, degree.get(edge.to)! + 1);
    let list = children.get(edge.from);
    if (!list) {
      list = [];
      children.set(edge.from, list);
    }
    list.push(edge.to);
  }
  const queue = [...degree].filter(([, n]) => n === 0).map(([id]) => id).sort();
  let head = 0;
  while (head < queue.length) {
    const id = queue[head++];
    const nextList = children.get(id);
    if (!nextList) continue;
    const nextLevel = (level.get(id) ?? 0) + 1;
    for (const next of nextList) {
      level.set(next, Math.max(level.get(next) ?? 0, nextLevel));
      const rem = degree.get(next)! - 1;
      degree.set(next, rem);
      if (rem === 0) queue.push(next);
    }
  }
  const counts = new Map<number, number>();
  return nodes.map(n => {
    const col = level.get(n.id) ?? 0, row = counts.get(col) ?? 0;
    counts.set(col, row + 1);
    const out: GraphNode = {
      id: n.id,
      label: n.label,
      kind: n.kind,
      x: col * 250,
      y: row * 100,
    };
    if (n.seat !== undefined) out.seat = n.seat;
    if (n.status !== undefined) out.status = n.status;
    if (n.event_id !== undefined) out.event_id = n.event_id;
    if (typeof n.project_id === 'string' && n.project_id.length > 0) out.project_id = n.project_id;
    if (Array.isArray(n.project_ids)) out.project_ids = [...n.project_ids];
    if (typeof n.project_name === 'string' && n.project_name.length > 0) out.project_name = n.project_name;
    if (typeof n.task_title === 'string' && n.task_title.length > 0) out.task_title = n.task_title;
    if (typeof n.summary === 'string' && n.summary.length > 0) out.summary = n.summary;
    return out;
  });
}

function sanitizePlainRecord<T extends object>(value: unknown): T {
  const clean = toStrictJsonValue(value);
  if (clean !== null && typeof clean === 'object' && !Array.isArray(clean)) {
    return clean as unknown as T;
  }
  return {} as T;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sanitizeEventRow(
  e: EventRow,
  overrides?: {
    projectName?: string | null;
    taskTitle?: string | null;
    stripProjectId?: boolean;
    resolvedProjectId?: string | null;
  },
): EventRow {
  const rawEntity = sanitizePlainRecord<Entities>(e.entity_json);
  let entityJson: Entities = rawEntity;
  if (overrides?.stripProjectId && Object.prototype.hasOwnProperty.call(rawEntity, 'project_id')) {
    const copied: Entities = {};
    for (const [k, v] of Object.entries(rawEntity)) {
      if (k === 'project_id') continue;
      (copied as Record<string, unknown>)[k] = v;
    }
    entityJson = copied;
  } else if (
    !overrides?.stripProjectId &&
    typeof overrides?.resolvedProjectId === 'string' &&
    overrides.resolvedProjectId.length > 0 &&
    overrides.resolvedProjectId !== rawEntity.project_id
  ) {
    entityJson = {
      ...rawEntity,
      project_id: overrides.resolvedProjectId,
    };
  }
  const payloadRedacted = sanitizePlainRecord<Record<string, JsonValue>>(e.payload_redacted);
  if (
    e.source === 'bot_items' &&
    !Object.prototype.hasOwnProperty.call(payloadRedacted, 'item_status')
  ) {
    const inferredItemStatus =
      typeof payloadRedacted.status === 'string'
        ? payloadRedacted.status
        : typeof payloadRedacted.to_status === 'string'
          ? payloadRedacted.to_status
          : null;
    if (inferredItemStatus && inferredItemStatus !== 'unknown') {
      payloadRedacted.item_status = inferredItemStatus;
    }
  }
  const base: EventRow = {
    event_id: e.event_id,
    source: e.source,
    source_instance: e.source_instance,
    source_key: e.source_key,
    type: e.type,
    source_time: typeof e.source_time === 'string' ? e.source_time : null,
    observed_at: e.observed_at,
    entity_json: entityJson,
    payload_redacted: payloadRedacted,
    evidence_type: e.evidence_type,
    confidence: e.confidence,
    source_version: typeof e.source_version === 'string' ? e.source_version : null,
  };
  if (typeof e.seq === 'number' && Number.isFinite(e.seq)) base.seq = e.seq;
  if (typeof e.task_title === 'string') base.task_title = e.task_title;
  if (typeof e.summary === 'string') base.summary = e.summary;
  if (typeof e.project_name === 'string') base.project_name = e.project_name;
  return applyEventDisplayFields(base, overrides);
}

function sanitizeLinkRow(l: LinkRow): LinkRow {
  return {
    link_id: l.link_id,
    from_type: l.from_type,
    from_id: l.from_id,
    to_type: l.to_type,
    to_id: l.to_id,
    relation: l.relation,
    evidence_ref: typeof l.evidence_ref === 'string' ? l.evidence_ref : null,
    confidence: l.confidence,
    valid_from: l.valid_from,
    valid_to: typeof l.valid_to === 'string' ? l.valid_to : null,
  };
}

interface UsageEntry {
  source: string;
  sourceTime: string;
  observedAt: string;
  seq: number;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheHitRate: number | null;
  ttftMs: number | null;
  speedTps: number | null;
}

function isNewerUsageEntry(candidate: UsageEntry, existing: UsageEntry): boolean {
  if (candidate.sourceTime !== existing.sourceTime) {
    return candidate.sourceTime > existing.sourceTime;
  }
  if (candidate.observedAt !== existing.observedAt) {
    return candidate.observedAt > existing.observedAt;
  }
  return candidate.seq >= existing.seq;
}

function computeUsageToday(
  candidates: readonly EventRow[],
  seatResolver: ReturnType<typeof createSeatResolver>,
  at: string,
  timezone: string,
): Map<SeatId, UsageToday> {
  const windowDate = resolveLocalDateKey(at, timezone);
  const result = new Map<SeatId, UsageToday>();
  if (!windowDate) return result;

  const seenEventIds = new Set<string>();
  const bySeatAndKey = new Map<SeatId, Map<string, UsageEntry>>();

  for (const e of candidates) {
    if (e.type !== 'usage' || e.confidence !== 'exact' || e.observed_at > at) continue;
    if (seenEventIds.has(e.event_id)) continue;
    seenEventIds.add(e.event_id);

    const sourceTime = typeof e.source_time === 'string' ? e.source_time : null;
    if (!sourceTime || resolveLocalDateKey(sourceTime, timezone) !== windowDate) continue;

    const ent = e.entity_json ?? {};
    const refs: { type: string; id: string }[] = [];
    if (ent.bot_id) refs.push({ type: 'bot', id: ent.bot_id });
    if (ent.session_id) refs.push({ type: 'session', id: ent.session_id });
    if (ent.agy_seat) refs.push({ type: 'seat', id: ent.agy_seat });
    if (refs.length === 0) continue;

    const resolution = seatResolver.resolve(refs, false);
    if (!resolution.seat) continue;

    const payload = e.payload_redacted ?? {};
    const entry: UsageEntry = {
      source: e.source,
      sourceTime,
      observedAt: e.observed_at,
      seq: typeof e.seq === 'number' && Number.isFinite(e.seq) ? e.seq : 0,
      model: isSafeModelName(payload.model),
      inputTokens: finiteNonNeg(payload.input_tokens),
      outputTokens: finiteNonNeg(payload.output_tokens),
      cacheReadTokens: finiteNonNeg(payload.cache_read_tokens),
      cacheHitRate: finiteFraction(payload.cache_hit_rate),
      ttftMs: finiteNonNeg(payload.ttft_ms),
      speedTps: finiteNonNeg(payload.speed_tps) ?? finiteNonNeg(payload.tokens_per_sec),
    };

    let seatMap = bySeatAndKey.get(resolution.seat);
    if (!seatMap) {
      seatMap = new Map<string, UsageEntry>();
      bySeatAndKey.set(resolution.seat, seatMap);
    }
    const existing = seatMap.get(e.source_key);
    if (!existing || isNewerUsageEntry(entry, existing)) {
      seatMap.set(e.source_key, entry);
    }
  }

  for (const [seatId, seatMap] of bySeatAndKey) {
    const entries = [...seatMap.values()].sort((a, b) =>
      a.sourceTime < b.sourceTime
        ? -1
        : a.sourceTime > b.sourceTime
          ? 1
          : a.observedAt < b.observedAt
            ? -1
            : a.observedAt > b.observedAt
              ? 1
              : a.seq - b.seq,
    );
    if (entries.length === 0) continue;

    let inputSum = 0;
    let hasInput = false;
    let outputSum = 0;
    let hasOutput = false;
    let cacheReadSum = 0;
    let hasCacheRead = false;
    let allTokenRowsFromAgy = true;
    const hitRates: number[] = [];
    const ttfts: number[] = [];
    const speeds: number[] = [];
    let latestModel: string | null = null;

    for (const entry of entries) {
      if (entry.model !== null) latestModel = entry.model;
      if (entry.inputTokens !== null) {
        inputSum += entry.inputTokens;
        hasInput = true;
        if (entry.source !== 'agy') allTokenRowsFromAgy = false;
      }
      if (entry.outputTokens !== null) {
        outputSum += entry.outputTokens;
        hasOutput = true;
      }
      if (entry.cacheReadTokens !== null) {
        cacheReadSum += entry.cacheReadTokens;
        hasCacheRead = true;
        if (entry.source !== 'agy') allTokenRowsFromAgy = false;
      }
      if (entry.cacheHitRate !== null) hitRates.push(entry.cacheHitRate);
      if (entry.ttftMs !== null) ttfts.push(entry.ttftMs);
      if (entry.speedTps !== null) speeds.push(entry.speedTps);
    }

    const inputTokens = hasInput ? normalizeFiniteNumber(inputSum) : null;
    const outputTokens = hasOutput ? normalizeFiniteNumber(outputSum) : null;
    const cacheReadTokens = hasCacheRead ? normalizeFiniteNumber(cacheReadSum) : null;

    let cacheHitRate: number | null = null;
    if (
      allTokenRowsFromAgy &&
      inputTokens !== null &&
      cacheReadTokens !== null &&
      inputTokens + cacheReadTokens > 0
    ) {
      cacheHitRate = finiteFraction(cacheReadTokens / (inputTokens + cacheReadTokens));
    }
    if (cacheHitRate === null && hitRates.length > 0) {
      cacheHitRate = finiteFraction(medianFinite(hitRates));
    }

    const latestEntryModel = entries.at(-1)?.model ?? latestModel;

    result.set(seatId, {
      window_date: windowDate,
      timezone,
      requests: entries.length,
      model: latestEntryModel,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_read_tokens: cacheReadTokens,
      cache_hit_rate: cacheHitRate,
      ttft_ms: medianFinite(ttfts),
      speed_tps: medianFinite(speeds),
      quota_fraction: null,
    });
  }

  return result;
}

/** Projection is based on observed_at, not speculative source chronology. */
export function project(
  events: EventRow[],
  links: LinkRow[],
  sources: SourceHealth[],
  at: string,
  version = 0,
  options?: ProjectOptions,
): Snapshot {
  const metadata = options?.metadata;
  const timezone = resolveEffectiveTimeZone(options?.timezone);
  const atMs = Date.parse(at);
  let latestEventObservedAt: string | null = null;
  for (const ev of events) {
    if (latestEventObservedAt === null || ev.observed_at > latestEventObservedAt) {
      latestEventObservedAt = ev.observed_at;
    }
  }
  const capturedAtMs =
    typeof metadata?.capturedAt === 'string' ? Date.parse(metadata.capturedAt) : Number.NaN;
  const nowMs =
    typeof options?.now === 'string' && Number.isFinite(Date.parse(options.now))
      ? Date.parse(options.now)
      : Date.now();
  const isHistoricalReplay =
    options?.isReplay === true ||
    (latestEventObservedAt !== null && at < latestEventObservedAt) ||
    (Number.isFinite(capturedAtMs) && Number.isFinite(atMs) && atMs < capturedAtMs - 1000) ||
    (options?.isReplay === undefined && Number.isFinite(atMs) && nowMs - atMs > 5 * 60 * 1000);
  const allowLiveTitles = !isHistoricalReplay;

  const filteredRaw = events
    .filter(e => {
      if (e.observed_at <= at) return true;
      if (
        e.type === 'gap' &&
        typeof e.payload_redacted.from === 'string' &&
        Number.isFinite(Date.parse(e.payload_redacted.from))
      ) {
        return e.payload_redacted.from <= at;
      }
      return false;
    })
    .sort((a, b) =>
      a.observed_at < b.observed_at ? -1 : a.observed_at > b.observed_at ? 1 : (a.seq ?? 0) - (b.seq ?? 0),
    );

  // Deduplicate historical orchestration handoffs when both messages & bot_requests exist.
  const botRequestHandoffKeys = new Set<string>();
  for (const e of filteredRaw) {
    if (
      e.source === 'orchestration' &&
      e.type === 'handoff' &&
      e.payload_redacted?.table === 'bot_requests' &&
      typeof e.source_key === 'string' &&
      e.source_key.length > 0
    ) {
      botRequestHandoffKeys.add(e.source_key);
    }
  }
  const filtered =
    botRequestHandoffKeys.size === 0
      ? filteredRaw
      : filteredRaw.filter(
          e =>
            !(
              e.source === 'orchestration' &&
              e.type === 'handoff' &&
              e.payload_redacted?.table === 'messages' &&
              typeof e.source_key === 'string' &&
              botRequestHandoffKeys.has(e.source_key)
            ),
        );

  // Detect bot-home projects/workspaces from metadata and observed session records.
  const botHomeProjectIds = new Set<string>(metadata?.ignoredProjectIds ?? []);
  const botHomeWorkspaceIds = new Set<string>(metadata?.ignoredWorkspaceIds ?? []);
  const botHomeSessions = new Set<string>();
  const nonBotSessions = new Set<string>();
  const botHomeDirNames = new Set<string>();
  for (const e of filtered) {
    if (e.source !== 'session_domain') continue;
    const ent = e.entity_json ?? {};
    const payload = e.payload_redacted ?? {};
    if (payload.table !== 'agent_session_records') continue;
    const sid = typeof ent.session_id === 'string' && ent.session_id.length > 0 ? ent.session_id : null;
    const kind = payload.launch_dir_kind;
    if (kind === 'canonical' || kind === 'variant') {
      if (sid) botHomeSessions.add(sid);
      if (typeof payload.launch_dir_key === 'string' && payload.launch_dir_key.length > 0) {
        botHomeDirNames.add(payload.launch_dir_key.toLowerCase());
      }
    } else if (kind === 'unknown' && sid) {
      nonBotSessions.add(sid);
    }
  }
  const projWsStats = new Map<string, { botHits: number; nonBotHits: number; nonFolderHits: number }>();
  const wsFolderStats = new Map<string, { botHits: number; nonBotHits: number }>();
  for (const e of filtered) {
    if (e.source !== 'session_domain') continue;
    const ent = e.entity_json ?? {};
    const payload = e.payload_redacted ?? {};
    if (payload.table !== 'journal_chat_state') continue;
    const sid = typeof ent.session_id === 'string' && ent.session_id.length > 0 ? ent.session_id : null;
    const pid = typeof ent.project_id === 'string' && ent.project_id.length > 0 ? ent.project_id : null;
    const wid = typeof payload.workspace_id === 'string' && payload.workspace_id.length > 0 ? payload.workspace_id : null;
    if (payload.workspace_kind === 'bot_home') {
      if (wid) botHomeWorkspaceIds.add(wid);
      if (pid) botHomeProjectIds.add(pid);
    }
    const isBot = sid !== null && botHomeSessions.has(sid);
    const isNonBot = sid !== null && nonBotSessions.has(sid);
    if (pid) {
      let s = projWsStats.get(pid);
      if (!s) {
        s = { botHits: 0, nonBotHits: 0, nonFolderHits: 0 };
        projWsStats.set(pid, s);
      }
      if (!wid || !wid.startsWith('folder:')) s.nonFolderHits++;
      if (isBot) s.botHits++;
      else if (isNonBot) s.nonBotHits++;
    }
    if (wid && wid.startsWith('folder:')) {
      let s = wsFolderStats.get(wid);
      if (!s) {
        s = { botHits: 0, nonBotHits: 0 };
        wsFolderStats.set(wid, s);
      }
      if (isBot) s.botHits++;
      else if (isNonBot) s.nonBotHits++;
    }
  }
  for (const [pid, s] of projWsStats) {
    if (s.botHits > 0 && s.nonBotHits === 0 && s.nonFolderHits === 0) {
      botHomeProjectIds.add(pid);
    }
  }
  for (const [wid, s] of wsFolderStats) {
    if (s.botHits > 0 && s.nonBotHits === 0) {
      botHomeWorkspaceIds.add(wid);
    }
  }

  // Pre-collect sanitized task/item/dispatch titles so related events inherit human-readable titles.
  const taskTitlesByTaskId = new Map<string, string>();
  const taskTitlesByItemId = new Map<string, string>();
  const taskTitlesByDispatchId = new Map<string, string>();
  for (const e of filtered) {
    const ent = e.entity_json ?? {};
    const payload = e.payload_redacted ?? {};
    const rawTitle =
      typeof e.task_title === 'string'
        ? e.task_title
        : typeof payload.task_title === 'string'
          ? payload.task_title
          : null;
    const cleanTitle = sanitizeDisplayText(rawTitle, {
      stripReplyPrefix: e.type === 'handoff' || payload.table === 'messages',
    });
    if (!cleanTitle) continue;
    if (ent.task_id) taskTitlesByTaskId.set(ent.task_id, cleanTitle);
    if (ent.item_id) taskTitlesByItemId.set(ent.item_id, cleanTitle);
    if (ent.dispatch_id) taskTitlesByDispatchId.set(ent.dispatch_id, cleanTitle);
  }

  // Build deterministic non-bot project catalog for canonicalizing item-link & title project refs.
  const knownNamesById = new Map<string, string>();
  const canonicalByNameLower = new Map<string, { projectId: string; projectName: string }>();
  const metadataProjectIds = new Set<string>();
  const ambiguousMetaNames = new Set<string>();
  const registerCatalogEntry = (pid: string, rawName: unknown, fromMetadata = false) => {
    if (!pid || botHomeProjectIds.has(pid) || pid.includes('/') || pid.includes('\\')) return;
    const clean = sanitizeProjectName(rawName);
    if (!clean || botHomeDirNames.has(clean.toLowerCase())) return;
    if (fromMetadata) metadataProjectIds.add(pid);
    if (!knownNamesById.has(pid)) knownNamesById.set(pid, clean);
    const key = clean.toLowerCase();
    const existing = canonicalByNameLower.get(key);
    if (!existing) {
      canonicalByNameLower.set(key, { projectId: pid, projectName: clean });
    } else if (
      fromMetadata &&
      !pid.startsWith('ws-') &&
      !existing.projectId.startsWith('ws-') &&
      existing.projectId !== pid
    ) {
      ambiguousMetaNames.add(key);
    } else if (
      !fromMetadata &&
      !metadataProjectIds.has(existing.projectId) &&
      existing.projectId.toLowerCase() === key &&
      pid.toLowerCase() !== key
    ) {
      canonicalByNameLower.set(key, { projectId: pid, projectName: clean });
    }
  };
  if (metadata?.projectNamesById) {
    const metaIds = Object.keys(metadata.projectNamesById).sort((a, b) => {
      const aWs = a.startsWith('ws-') ? 1 : 0;
      const bWs = b.startsWith('ws-') ? 1 : 0;
      return aWs - bWs || (a < b ? -1 : a > b ? 1 : 0);
    });
    for (const pid of metaIds) {
      registerCatalogEntry(pid, metadata.projectNamesById[pid], true);
    }
  }
  for (const e of filtered) {
    const ent = e.entity_json ?? {};
    const payload = e.payload_redacted ?? {};
    if (typeof ent.project_id !== 'string' || !ent.project_id || botHomeProjectIds.has(ent.project_id)) continue;
    if (typeof payload.workspace_id === 'string' && botHomeWorkspaceIds.has(payload.workspace_id)) continue;
    if (typeof payload.workspace_list_id === 'string' && botHomeWorkspaceIds.has(payload.workspace_list_id)) continue;
    const rawName =
      (typeof e.project_name === 'string' ? e.project_name : null) ??
      (typeof payload.project_name === 'string' ? payload.project_name : null) ??
      recordGet(metadata?.projectNamesById, ent.project_id);
    if (rawName) registerCatalogEntry(ent.project_id, rawName);
  }
  const titleMatchers: { re: RegExp; entry: { projectId: string; projectName: string } }[] = [];
  const sortedCatalogEntries = [...canonicalByNameLower.values()].sort(
    (a, b) =>
      b.projectName.length - a.projectName.length ||
      (a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0),
  );
  for (const entry of sortedCatalogEntries) {
    if (botHomeDirNames.has(entry.projectName.toLowerCase())) continue;
    if (ambiguousMetaNames.has(entry.projectName.toLowerCase())) continue;
    const isAscii = /^[\x00-\x7F]+$/.test(entry.projectName);
    const escaped = escapeRegExp(entry.projectName);
    if (isAscii) {
      if (entry.projectName.length < 3) continue;
      titleMatchers.push({
        re: new RegExp(
          `(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`,
          entry.projectName.length >= 4 ? 'i' : '',
        ),
        entry,
      });
    } else {
      if (Array.from(entry.projectName).length < 2) continue;
      titleMatchers.push({ re: new RegExp(escaped), entry });
    }
  }

  const lookupProjectName = (
    event: EventRow,
    ent: Entities,
    payload: Record<string, JsonValue>,
  ): string | null => {
    if (ent.project_id && botHomeProjectIds.has(ent.project_id)) return null;
    if (typeof payload.workspace_id === 'string' && botHomeWorkspaceIds.has(payload.workspace_id)) {
      return null;
    }
    if (
      typeof payload.workspace_list_id === 'string' &&
      botHomeWorkspaceIds.has(payload.workspace_list_id)
    ) {
      return null;
    }
    const candidates = [
      typeof event.project_name === 'string' ? event.project_name : null,
      typeof payload.project_name === 'string' ? payload.project_name : null,
      recordGet(metadata?.projectNamesById, ent.project_id),
      ent.project_id ? (knownNamesById.get(ent.project_id) ?? null) : null,
      recordGet(metadata?.projectNamesByWorkspaceId, payload.workspace_id),
      recordGet(metadata?.projectNamesByWorkspaceId, payload.workspace_list_id),
    ];
    const isFolderOrWs =
      (typeof ent.project_id === 'string' && ent.project_id.startsWith('ws-')) ||
      (typeof payload.workspace_id === 'string' && payload.workspace_id.startsWith('folder:'));
    for (const c of candidates) {
      const clean = sanitizeProjectName(c);
      if (clean === null) continue;
      if (isFolderOrWs && botHomeDirNames.has(clean.toLowerCase())) continue;
      return clean;
    }
    return null;
  };

  const resolveInferredProject = (
    event: EventRow,
    ent: Entities,
    payload: Record<string, JsonValue>,
    stableTitle: string | null,
  ): { projectId: string; projectName: string | null } | null => {
    if (ent.project_id) return null;
    if (event.type === 'gap' || event.type === 'usage') return null;
    if (payload.workspace_kind === 'bot_home') return null;
    if (typeof payload.workspace_id === 'string' && botHomeWorkspaceIds.has(payload.workspace_id)) {
      return null;
    }
    if (
      typeof payload.workspace_list_id === 'string' &&
      botHomeWorkspaceIds.has(payload.workspace_list_id)
    ) {
      return null;
    }
    if (
      event.source !== 'bot_items' &&
      event.source !== 'orchestration' &&
      !ent.item_id &&
      !ent.task_id &&
      !ent.dispatch_id
    ) {
      return null;
    }

    const itemProjects = metadata?.itemProjectsByItemId;
    if (
      ent.item_id &&
      itemProjects &&
      Object.prototype.hasOwnProperty.call(itemProjects, ent.item_id)
    ) {
      const ref = itemProjects[ent.item_id];
      if (
        ref &&
        typeof ref.projectId === 'string' &&
        ref.projectId.length > 0 &&
        !ref.projectId.includes('/') &&
        !ref.projectId.includes('\\') &&
        !botHomeProjectIds.has(ref.projectId)
      ) {
        const refName =
          sanitizeProjectName(ref.projectName) ?? knownNamesById.get(ref.projectId) ?? null;
        if (!refName || !botHomeDirNames.has(refName.toLowerCase())) {
          const lowerLookup = (refName ?? ref.projectId).toLowerCase();
          const canonical = !ambiguousMetaNames.has(lowerLookup)
            ? canonicalByNameLower.get(lowerLookup)
            : undefined;
          return {
            projectId: canonical?.projectId ?? ref.projectId,
            projectName: canonical?.projectName ?? refName,
          };
        }
      }
    }

    if (stableTitle) {
      for (const matcher of titleMatchers) {
        if (matcher.re.test(stableTitle)) {
          return {
            projectId: matcher.entry.projectId,
            projectName: matcher.entry.projectName,
          };
        }
      }
    }
    return null;
  };

  const foldCanonicalProject = (
    event: EventRow,
    ent: Entities,
    payload: Record<string, JsonValue>,
  ): { projectId: string; projectName: string } | null => {
    const pid = typeof ent.project_id === 'string' ? ent.project_id : '';
    if (!pid || botHomeProjectIds.has(pid)) return null;
    if (payload.workspace_kind === 'bot_home') return null;
    if (typeof payload.workspace_id === 'string' && botHomeWorkspaceIds.has(payload.workspace_id)) {
      return null;
    }
    if (
      typeof payload.workspace_list_id === 'string' &&
      botHomeWorkspaceIds.has(payload.workspace_list_id)
    ) {
      return null;
    }
    if (
      metadata?.projectNamesById &&
      Object.prototype.hasOwnProperty.call(metadata.projectNamesById, pid)
    ) {
      return null;
    }
    const lookupCandidate = (rawKey: string | null) => {
      if (!rawKey) return null;
      const lower = rawKey.toLowerCase();
      if (ambiguousMetaNames.has(lower)) return null;
      const hit = canonicalByNameLower.get(lower);
      if (!hit || hit.projectId === pid) return null;
      return hit;
    };
    const byId = lookupCandidate(pid);
    if (byId) return byId;
    const eventProjectName = lookupProjectName(event, ent, payload);
    const byName = lookupCandidate(eventProjectName);
    if (
      byName &&
      (metadataProjectIds.has(byName.projectId) ||
        pid.toLowerCase() === byName.projectName.toLowerCase())
    ) {
      return byName;
    }
    return null;
  };

  // Build bidirectional exact session <-> agy_conversation maps for active links at `at`.
  const nativeConvBySessionId = new Map<string, Set<string>>();
  const sessionIdsByNativeConv = new Map<string, Set<string>>();
  const addLinkPair = (map: Map<string, Set<string>>, from: string, to: string) => {
    let set = map.get(from);
    if (!set) {
      set = new Set<string>();
      map.set(from, set);
    }
    set.add(to);
  };
  for (const l of links) {
    if (
      l.confidence !== 'exact' ||
      l.relation !== 'binding' ||
      !l.evidence_ref ||
      l.valid_from > at ||
      (l.valid_to && l.valid_to <= at)
    ) {
      continue;
    }
    if (l.from_type === 'session' && l.to_type === 'agy_conversation') {
      addLinkPair(nativeConvBySessionId, l.from_id, l.to_id);
      addLinkPair(sessionIdsByNativeConv, l.to_id, l.from_id);
    } else if (l.from_type === 'agy_conversation' && l.to_type === 'session') {
      addLinkPair(nativeConvBySessionId, l.to_id, l.from_id);
      addLinkPair(sessionIdsByNativeConv, l.from_id, l.to_id);
    }
  }
  const sessionAliases: SessionAliasMaps = { nativeConvBySessionId, sessionIdsByNativeConv };

  const lookupLiveTaskTitle = (
    sessionId: unknown,
    paneKey: unknown,
    terminalId: unknown,
  ): string | null => {
    const candidates: string[] = [];
    const seen = new Set<string>();
    const pushCandidate = (id: unknown) => {
      if (typeof id !== 'string' || id.length === 0 || seen.has(id)) return;
      seen.add(id);
      candidates.push(id);
    };
    const paneSid = extractStructuredSessionIdFromPaneKey(paneKey);
    pushCandidate(sessionId);
    pushCandidate(paneSid);
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      for (const convId of nativeConvBySessionId.get(sessionId) ?? []) pushCandidate(convId);
      for (const linkedSid of sessionIdsByNativeConv.get(sessionId) ?? []) pushCandidate(linkedSid);
    }
    if (paneSid) {
      for (const convId of nativeConvBySessionId.get(paneSid) ?? []) pushCandidate(convId);
    }
    for (const id of candidates) {
      const hit = sanitizeDisplayText(recordGet(metadata?.liveTaskTitlesBySessionId, id));
      if (hit !== null) return hit;
    }
    return sanitizeDisplayText(recordGet(metadata?.liveTaskTitlesByTerminalId, terminalId));
  };

  const lookupTaskTitle = (
    event: EventRow,
    ent: Entities,
    payload: Record<string, JsonValue>,
  ): { title: string | null; fromLive: boolean } => {
    const stripRe = event.type === 'handoff' || payload.table === 'messages';
    const direct =
      (typeof event.task_title === 'string'
        ? sanitizeDisplayText(event.task_title, { stripReplyPrefix: stripRe })
        : null) ??
      (typeof payload.task_title === 'string'
        ? sanitizeDisplayText(payload.task_title, { stripReplyPrefix: stripRe })
        : null);
    if (direct !== null) return { title: direct, fromLive: false };
    if (ent.task_id && taskTitlesByTaskId.has(ent.task_id)) {
      return { title: taskTitlesByTaskId.get(ent.task_id)!, fromLive: false };
    }
    if (ent.item_id && taskTitlesByItemId.has(ent.item_id)) {
      return { title: taskTitlesByItemId.get(ent.item_id)!, fromLive: false };
    }
    if (ent.dispatch_id && taskTitlesByDispatchId.has(ent.dispatch_id)) {
      return { title: taskTitlesByDispatchId.get(ent.dispatch_id)!, fromLive: false };
    }
    if (allowLiveTitles && (event.source === 'orca_host' || event.type === 'session_observed')) {
      const liveTitle = lookupLiveTaskTitle(ent.session_id, payload.pane_key, payload.terminal_id);
      if (liveTitle !== null) return { title: liveTitle, fromLive: true };
    }
    return { title: null, fromLive: false };
  };

  const seats: SeatView[] = SEATS.map((id, i) => ({
    id,
    role: roles[i],
    state: 'unknown',
    needs_you: null,
    sessions: null,
    qa_round: null,
    qa_applicable: id === 'qa',
    usage_tokens: null,
    quota_fraction: null,
  }));

  type Aggregate = {
    sessions: Map<string, SeatState>;
    needs: Set<string>;
    botItemNeeds: Map<string, { at: string; title: string | null; summary: string | null; sessionId: string | null }>;
    botItemBlocked: Map<string, { at: string; title: string | null; summary: string | null; sessionId: string | null }>;
    externalWaiting: Map<string, { title: string | null; summary: string | null }>;
    states: Map<string, SeatState>;
    lastAt: string;
    lastStateChangeAt: string | null;
    lastCompleted: { title: string | null; summary: string | null; at: string } | null;
    source: string;
    latestTaskTitle: string | null;
    latestSummary: string | null;
    latestSummaryKind: TimelineKind | null;
    latestProjectName: string | null;
  };

  const assigned = new Map<SeatId, Aggregate>();
  const latestUsage = new Map<string, { seat: SeatId; tokens: number }>();
  const nodes = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const eventUnlinkedMap = new Map<string, { event_id: string; reason: string }>();
  const linkUnlinked: { event_id: string; reason: string }[] = [];
  const linkUnlinkedSeen = new Set<string>();
  const itemIndex = new Map<string, Set<string>>();
  const seatProjectIds = new Map<SeatId, Set<string>>();
  const seatResolver = createSeatResolver(links, at);
  const usageTodayBySeat = computeUsageToday(
    options?.usageEvents ? [...options.usageEvents, ...filtered] : filtered,
    seatResolver,
    at,
    timezone,
  );
  const sourcesById = new Map(sources.map(s => [s.id, s]));
  const projectedEvents: EventRow[] = [];

  for (const rawEvent of filtered) {
    const rawEnt = rawEvent.entity_json ?? {};
    const rawPayload = rawEvent.payload_redacted ?? {};
    const stripProjectId = Boolean(rawEnt.project_id && botHomeProjectIds.has(rawEnt.project_id));
    const resolvedTitleInfo = lookupTaskTitle(rawEvent, rawEnt, rawPayload);
    const foldedProject =
      !stripProjectId && rawEnt.project_id
        ? foldCanonicalProject(rawEvent, rawEnt, rawPayload)
        : null;
    const inferredProject =
      !stripProjectId && !rawEnt.project_id
        ? resolveInferredProject(
            rawEvent,
            rawEnt,
            rawPayload,
            resolvedTitleInfo.fromLive ? null : resolvedTitleInfo.title,
          )
        : null;
    const resolvedProjectId = foldedProject?.projectId ?? inferredProject?.projectId ?? null;
    const resolvedProjectName = stripProjectId
      ? null
      : (foldedProject?.projectName ??
        inferredProject?.projectName ??
        lookupProjectName(rawEvent, rawEnt, rawPayload));
    const e = sanitizeEventRow(rawEvent, {
      projectName: resolvedProjectName,
      taskTitle: resolvedTitleInfo.title,
      stripProjectId,
      resolvedProjectId,
    });
    projectedEvents.push(e);

    const ent = e.entity_json;
    const refs: { type: string; id: string }[] = [];
    if (ent.bot_id) refs.push({ type: 'bot', id: ent.bot_id });
    if (ent.session_id) {
      refs.push({ type: 'session', id: ent.session_id });
      refs.push({ type: 'agy_conversation', id: ent.session_id });
    }
    const eventPaneSid = extractStructuredSessionIdFromPaneKey(e.payload_redacted.pane_key);
    if (eventPaneSid && eventPaneSid !== ent.session_id) {
      refs.push({ type: 'session', id: eventPaneSid });
    }
    if (ent.agy_seat) refs.push({ type: 'seat', id: ent.agy_seat });
    const resolution =
      e.confidence === 'exact'
        ? seatResolver.resolve(refs, false)
        : { seat: null, confidence: 'unknown' as const, reason: '事件并非精确证据', evidence: [] };
    if (!resolution.seat && e.type !== 'gap') {
      if (resolution.reason === '绑定冲突') {
        eventUnlinkedMap.set(`conflict:${e.event_id}`, {
          event_id: e.event_id,
          reason: resolution.reason,
        });
      } else if (e.event_kind !== 'other') {
        eventUnlinkedMap.set(`${e.source_instance}\0${e.source_key}\0${resolution.reason}`, {
          event_id: e.event_id,
          reason: resolution.reason,
        });
      }
    }
    if (resolution.seat) {
      let a = assigned.get(resolution.seat);
      if (!a) {
        a = {
          sessions: new Map(),
          needs: new Set(),
          botItemNeeds: new Map(),
          botItemBlocked: new Map(),
          externalWaiting: new Map(),
          states: new Map(),
          lastAt: e.observed_at,
          lastStateChangeAt: null,
          lastCompleted: null,
          source: e.source_instance,
          latestTaskTitle: null,
          latestSummary: null,
          latestSummaryKind: null,
          latestProjectName: null,
        };
        assigned.set(resolution.seat, a);
      }
      const state = status(e.payload_redacted.state);
      const item = ent.item_id ?? ent.session_id ?? e.source_key;
      const eventIso = validIsoString(e.source_time) ?? validIsoString(e.observed_at) ?? e.observed_at;
      if (ent.session_id && (state !== 'unknown' || !a.sessions.has(ent.session_id))) {
        a.sessions.set(ent.session_id, state);
      }
      if (state !== 'unknown') {
        a.states.set(item, state);
        a.lastAt = e.observed_at;
        a.lastStateChangeAt = eventIso;
        a.source = e.source_instance;
      }
      if (e.type === 'needs_you' || state === 'waiting_human') {
        a.needs.add(item);
      } else if (state !== 'unknown') {
        a.needs.delete(item);
      }
      const isExternalWaiting =
        e.source === 'bot_items' &&
        e.type !== 'needs_you' &&
        state !== 'waiting_human' &&
        (e.payload_redacted.status === 'waiting' ||
          e.payload_redacted.to_status === 'waiting' ||
          e.payload_redacted.item_status === 'waiting');
      if (isExternalWaiting) {
        a.externalWaiting.set(item, {
          title: e.task_title ?? null,
          summary: e.summary ?? null,
        });
        a.needs.delete(item);
      } else if (state !== 'unknown') {
        a.externalWaiting.delete(item);
      }
      if (e.source === 'bot_items') {
        const isBotItemNeedsYou =
          e.type === 'needs_you' ||
          state === 'waiting_human' ||
          e.payload_redacted.item_status === 'needs_you' ||
          e.payload_redacted.status === 'needs_you' ||
          e.payload_redacted.to_status === 'needs_you';
        const isBotItemBlocked =
          state === 'blocked' ||
          e.payload_redacted.item_status === 'blocked' ||
          e.payload_redacted.status === 'blocked' ||
          e.payload_redacted.to_status === 'blocked';
        if (isBotItemNeedsYou) {
          a.botItemNeeds.set(item, {
            at: eventIso,
            title: e.task_title ?? null,
            summary: e.summary ?? null,
            sessionId: ent.session_id ?? null,
          });
          a.botItemBlocked.delete(item);
        } else if (state !== 'unknown' || isExternalWaiting) {
          a.botItemNeeds.delete(item);
        }
        if (isBotItemBlocked) {
          a.botItemBlocked.set(item, {
            at: eventIso,
            title: e.task_title ?? null,
            summary: e.summary ?? null,
            sessionId: ent.session_id ?? null,
          });
        } else if (state !== 'unknown' || isExternalWaiting) {
          a.botItemBlocked.delete(item);
        }
      }
      if (
        (e.event_kind === 'completed' ||
          e.type === 'done' ||
          (state === 'done' && e.source !== 'orca_host')) &&
        (e.task_title || e.summary)
      ) {
        a.lastCompleted = {
          title: e.task_title ?? null,
          summary: e.summary ?? null,
          at: eventIso,
        };
      }
      if (resolution.seat === 'qa' && e.type === 'qa_reject') {
        const round = e.payload_redacted.round;
        if (round === 1 || round === 2 || round === '1' || round === '2') {
          seats[4].qa_round = Number(round);
        }
      }
      if (e.type === 'usage') {
        const nVal = finiteNonNeg(e.payload_redacted.input_tokens);
        const oVal = finiteNonNeg(e.payload_redacted.output_tokens);
        if (nVal !== null || oVal !== null) {
          const sum = (nVal ?? 0) + (oVal ?? 0);
          if (Number.isFinite(sum)) {
            latestUsage.set(`${e.source_instance}:${e.source_key}`, {
              seat: resolution.seat,
              tokens: Object.is(sum, -0) ? 0 : sum,
            });
          }
        }
      }
      let projSet = seatProjectIds.get(resolution.seat);
      if (!projSet) {
        projSet = new Set<string>();
        seatProjectIds.set(resolution.seat, projSet);
      }
      if (ent.project_id) projSet.add(ent.project_id);

      const hasSummary = typeof e.summary === 'string' && e.summary.length > 0;
      const hasTitle = typeof e.task_title === 'string' && e.task_title.length > 0;
      if (hasSummary) {
        if (!hasTitle && a.latestSummaryKind === 'completed' && e.event_kind !== 'completed') {
          a.latestTaskTitle = null;
        }
        a.latestSummary = e.summary!;
        a.latestSummaryKind = e.event_kind ?? null;
        if (hasTitle) {
          a.latestTaskTitle = e.task_title!;
        }
      } else if (hasTitle) {
        const canAdvanceWithLive =
          resolvedTitleInfo.fromLive &&
          (a.latestSummary === null ||
            (a.latestSummaryKind === 'completed' && state === 'working'));
        if (!resolvedTitleInfo.fromLive || canAdvanceWithLive) {
          if (
            e.task_title !== a.latestTaskTitle ||
            (a.latestSummaryKind === 'completed' && state === 'working')
          ) {
            a.latestSummary = null;
            a.latestSummaryKind = null;
          }
          a.latestTaskTitle = e.task_title!;
        }
      }
      if (typeof e.project_name === 'string' && e.project_name.length > 0) {
        a.latestProjectName = e.project_name;
      }

      const seatNodeId = `seat:${resolution.seat}`;
      const seatNode: GraphNode = {
        id: seatNodeId,
        label: `${resolution.seat} · ${roleBySeat.get(resolution.seat) ?? ''}`,
        kind: 'seat',
        seat: resolution.seat,
        x: 0,
        y: 0,
        event_id: e.event_id,
        project_ids: [],
      };
      setNodeOptionalText(
        seatNode,
        a.latestProjectName,
        a.latestTaskTitle,
        a.latestSummary,
      );
      nodes.set(seatNodeId, seatNode);
    }
    if (ent.project_id) {
      const id = `project:${ent.project_id}`;
      const projectNode: GraphNode = {
        id,
        label: `项目 ${ent.project_id}`,
        kind: 'project',
        project_id: ent.project_id,
        x: 0,
        y: 0,
        event_id: e.event_id,
      };
      if (typeof e.project_name === 'string' && e.project_name.length > 0) {
        projectNode.project_name = e.project_name;
      }
      nodes.set(id, projectNode);
    }
    const item = ent.task_id ?? ent.item_id ?? ent.session_id;
    if (item) {
      const type = ent.task_id ? 'task' : ent.item_id ? 'item' : 'session';
      const id = `item:${encodeURIComponent(ent.project_id ?? '_')}:${type}:${item}`;
      const itemNode: GraphNode = {
        id,
        label: `${ent.task_id ? '任务' : ent.item_id ? '单据' : '会话'} ${item}`,
        kind: type === 'session' ? 'session' : 'task',
        ...(typeof ent.project_id === 'string' && ent.project_id.length > 0 ? { project_id: ent.project_id } : {}),
        x: 0,
        y: 0,
        event_id: e.event_id,
      };
      setNodeOptionalText(
        itemNode,
        typeof e.project_name === 'string' && e.project_name.length > 0 ? e.project_name : null,
        typeof e.task_title === 'string' && e.task_title.length > 0 ? e.task_title : null,
        typeof e.summary === 'string' && e.summary.length > 0 ? e.summary : null,
      );
      nodes.set(id, itemNode);
      const key = `${type}:${item}`;
      let choices = itemIndex.get(key);
      if (!choices) {
        choices = new Set<string>();
        itemIndex.set(key, choices);
      }
      choices.add(id);
    }
  }

  for (const [seatId, projSet] of seatProjectIds) {
    const node = nodes.get(`seat:${seatId}`);
    if (node) node.project_ids = [...projSet];
  }

  // Resolve and deduplicate live agent truth ONLY when not replaying history.
  const hasLiveAgentsArray = Array.isArray(metadata?.liveAgents);
  const liveTruthAvailable =
    !isHistoricalReplay && (metadata?.liveTruthAvailable === true || hasLiveAgentsArray);
  const liveTruthSource: LiveTruthOrigin | null = !liveTruthAvailable
    ? null
    : (metadata?.liveTruthSource ??
      (hasLiveAgentsArray &&
      metadata!.liveAgents!.length > 0 &&
      metadata!.liveAgents!.every(r => r.origin === 'host_event')
        ? 'host_event'
        : 'live_agents'));
  const hasGlobalLiveCoverage =
    liveTruthAvailable &&
    liveTruthSource === 'live_agents' &&
    metadata?.liveTruthGlobalCoverage !== false;

  const liveRecordsBySeat = new Map<SeatId, LiveAgentRecord[]>();
  if (liveTruthAvailable && hasLiveAgentsArray) {
    const dedupedLive = deduplicateLiveAgents(metadata!.liveAgents!, sessionAliases);
    for (const rec of dedupedLive) {
      let resolvedSeat: SeatId | null = null;
      let conflict = false;
      const refs: { type: string; id: string }[] = [];
      if (rec.session_id) {
        refs.push({ type: 'session', id: rec.session_id });
        refs.push({ type: 'agy_conversation', id: rec.session_id });
      }
      const paneSid = extractStructuredSessionIdFromPaneKey(rec.pane_key);
      if (paneSid && paneSid !== rec.session_id) {
        refs.push({ type: 'session', id: paneSid });
      }
      if (refs.length > 0) {
        const res = seatResolver.resolve(refs, false);
        if (res.seat) {
          resolvedSeat = res.seat;
        } else if (res.reason === '绑定冲突') {
          conflict = true;
        }
      }
      if (!resolvedSeat && !conflict) {
        if (rec.seat && SEAT_ID_SET.has(rec.seat)) {
          resolvedSeat = rec.seat;
        } else if (rec.workspace_id && metadata?.workspaceSeatsByWorkspaceId) {
          if (
            Object.prototype.hasOwnProperty.call(
              metadata.workspaceSeatsByWorkspaceId,
              rec.workspace_id,
            )
          ) {
            const wsSeat = metadata.workspaceSeatsByWorkspaceId[rec.workspace_id];
            if (typeof wsSeat === 'string' && SEAT_ID_SET.has(wsSeat)) {
              resolvedSeat = wsSeat;
            }
          }
        }
      }
      if (!resolvedSeat) continue;
      let list = liveRecordsBySeat.get(resolvedSeat);
      if (!list) {
        list = [];
        liveRecordsBySeat.set(resolvedSeat, list);
      }
      list.push(rec);
    }
  }

  for (const seat of seats) {
    const usageToday = usageTodayBySeat.get(seat.id);
    if (usageToday && usageToday.requests > 0) {
      seat.usage_today = usageToday;
    }

    const a = assigned.get(seat.id);
    const seatLiveRecords = liveRecordsBySeat.get(seat.id) ?? [];
    const seatHasLiveTruth =
      liveTruthAvailable && (hasGlobalLiveCoverage || seatLiveRecords.length > 0);

    if (a) {
      const tokens = [...latestUsage.values()].filter(u => u.seat === seat.id);
      const totalTokens = tokens.length ? tokens.reduce((sum, u) => sum + u.tokens, 0) : null;
      seat.usage_tokens =
        totalTokens !== null && Number.isFinite(totalTokens)
          ? Object.is(totalTokens, -0)
            ? 0
            : totalTokens
          : null;
    }

    if (seatHasLiveTruth) {
      const workingRecs = seatLiveRecords.filter(r => r.state === 'working');
      const waitingRecs = seatLiveRecords.filter(r => r.state === 'waiting');
      const blockedRecs = seatLiveRecords.filter(r => r.state === 'blocked');
      const doneRecs = seatLiveRecords.filter(r => r.state === 'done');
      const seatOrigin: LiveTruthOrigin = seatLiveRecords.some(r => r.origin === 'host_event')
        ? 'host_event'
        : (liveTruthSource ?? 'live_agents');

      seat.live_active_sessions = workingRecs.length;
      seat.live_status_source = seatOrigin;
      seat.sessions = workingRecs.length + waitingRecs.length + blockedRecs.length;

      let taskTitle: string | null = a?.latestTaskTitle ?? null;
      let summary: string | null = a?.latestSummary ?? null;
      let summaryKind: TimelineKind | null = a?.latestSummaryKind ?? null;
      const projectName: string | null = a?.latestProjectName ?? null;
      let stateStartedAt: string | null = null;

      const pickLiveTitle = (recs: readonly LiveAgentRecord[]): string | null => {
        for (const rec of recs) {
          if (rec.task_title) return rec.task_title;
          const byLookup = lookupLiveTaskTitle(rec.session_id, rec.pane_key, rec.terminal_id);
          if (byLookup) return byLookup;
        }
        return null;
      };

      const recordNeedKey = (rec: LiveAgentRecord): string => {
        const paneSid = extractStructuredSessionIdFromPaneKey(rec.pane_key);
        const effSid = rec.session_id ?? paneSid;
        return effSid ? `session:${effSid}` : rec.key;
      };

      const liveResolvedNonWaitingSessionIds = new Set<string>();
      for (const rec of [...workingRecs, ...doneRecs]) {
        const paneSid = extractStructuredSessionIdFromPaneKey(rec.pane_key);
        for (const sid of collectLinkedSessionIds([rec.session_id, paneSid], sessionAliases)) {
          liveResolvedNonWaitingSessionIds.add(sid);
        }
      }

      const activeBotItemNeeds: [
        string,
        { at: string; title: string | null; summary: string | null; sessionId: string | null },
      ][] = [];
      if (a) {
        for (const [itemKey, entry] of a.botItemNeeds) {
          if (entry.sessionId && liveResolvedNonWaitingSessionIds.has(entry.sessionId)) continue;
          activeBotItemNeeds.push([itemKey, entry]);
        }
      }
      const activeBotItemBlocked: [
        string,
        { at: string; title: string | null; summary: string | null; sessionId: string | null },
      ][] = [];
      if (a) {
        for (const [itemKey, entry] of a.botItemBlocked) {
          if (entry.sessionId && liveResolvedNonWaitingSessionIds.has(entry.sessionId)) continue;
          activeBotItemBlocked.push([itemKey, entry]);
        }
      }

      const waitingNeedKeys = new Set<string>();
      const liveWaitingSessionIds = new Set<string>();
      for (const rec of waitingRecs) {
        waitingNeedKeys.add(recordNeedKey(rec));
        const paneSid = extractStructuredSessionIdFromPaneKey(rec.pane_key);
        for (const sid of collectLinkedSessionIds([rec.session_id, paneSid], sessionAliases)) {
          liveWaitingSessionIds.add(sid);
        }
      }
      for (const [itemKey, entry] of activeBotItemNeeds) {
        if (entry.sessionId && liveWaitingSessionIds.has(entry.sessionId)) continue;
        waitingNeedKeys.add(`bot_item:${itemKey}`);
      }
      const workingNeedKeys = new Set<string>(waitingNeedKeys);
      for (const rec of blockedRecs) workingNeedKeys.add(recordNeedKey(rec));

      const botItemNeedsCount = activeBotItemNeeds.length;
      const botItemBlockedCount = activeBotItemBlocked.length;
      const states = a ? [...a.states.values()] : [];

      if (workingRecs.length > 0) {
        // Bucket 1: live working overrides stale waiting/done/handoff/suspected_stall.
        seat.state = 'working';
        seat.needs_you = workingNeedKeys.size;
        stateStartedAt =
          earliestValidIso(workingRecs.map(r => r.state_started_at)) ??
          earliestValidIso(workingRecs.map(r => r.observed_at));
        const liveTitle = pickLiveTitle(workingRecs);
        if (liveTitle) {
          taskTitle = liveTitle;
          if (summaryKind !== 'assignment') {
            summary = null;
            summaryKind = null;
          }
        } else if (
          summaryKind === 'completed' ||
          summaryKind === 'handoff' ||
          summaryKind === 'decision'
        ) {
          summary = null;
          summaryKind = null;
        }
      } else if (
        waitingRecs.length > 0 ||
        botItemNeedsCount > 0 ||
        blockedRecs.length > 0 ||
        botItemBlockedCount > 0
      ) {
        // Bucket 2: waiting_human / blocked when not live working.
        if (waitingRecs.length > 0 || botItemNeedsCount > 0) {
          seat.state = 'waiting_human';
          seat.needs_you = waitingNeedKeys.size;
          stateStartedAt =
            earliestValidIso(waitingRecs.map(r => r.state_started_at)) ??
            earliestValidIso(activeBotItemNeeds.map(([, x]) => x.at)) ??
            earliestValidIso(waitingRecs.map(r => r.observed_at));
          if (botItemNeedsCount > 0) {
            const needEntry = activeBotItemNeeds.at(-1)?.[1];
            if (needEntry && (summary === null || summaryKind === 'completed')) {
              if (needEntry.title) taskTitle = needEntry.title;
              if (needEntry.summary) {
                summary = needEntry.summary;
                summaryKind = 'decision';
              }
            }
          } else {
            const liveTitle = pickLiveTitle(waitingRecs);
            if (liveTitle) {
              taskTitle = liveTitle;
              if (summaryKind === 'completed') {
                summary = null;
                summaryKind = null;
              }
            }
          }
        } else {
          seat.state = 'blocked';
          const blockedNeedKeys = new Set<string>();
          for (const rec of blockedRecs) blockedNeedKeys.add(recordNeedKey(rec));
          seat.needs_you = blockedNeedKeys.size;
          stateStartedAt =
            earliestValidIso(blockedRecs.map(r => r.state_started_at)) ??
            earliestValidIso(activeBotItemBlocked.map(([, x]) => x.at)) ??
            earliestValidIso(blockedRecs.map(r => r.observed_at));
          if (botItemBlockedCount > 0) {
            const blockEntry = activeBotItemBlocked.at(-1)?.[1];
            if (blockEntry && (summary === null || summaryKind === 'completed')) {
              if (blockEntry.title) taskTitle = blockEntry.title;
              if (blockEntry.summary) {
                summary = blockEntry.summary;
                summaryKind = 'blocked';
              }
            }
          } else {
            const liveTitle = pickLiveTitle(blockedRecs);
            if (liveTitle) {
              taskTitle = liveTitle;
              if (summaryKind === 'completed') {
                summary = null;
                summaryKind = null;
              }
            }
          }
        }
      } else {
        // Bucket 3: idle; external waits and recent completions stay strictly secondary.
        seat.state = 'idle';
        seat.needs_you = 0;
        seat.sessions = 0;
        stateStartedAt =
          latestValidIso(doneRecs.map(r => r.state_started_at)) ??
          validIsoString(a?.lastStateChangeAt ?? null);
        if (a && a.externalWaiting.size > 0) {
          const waitEntry = [...a.externalWaiting.values()].at(-1);
          if (waitEntry?.title) taskTitle = waitEntry.title;
          summary = formatPrefixedSummary('有外部等待项：', waitEntry?.title ?? waitEntry?.summary);
          summaryKind = 'decision';
        } else if (
          a &&
          (a.lastCompleted !== null || summaryKind === 'completed' || states.includes('done'))
        ) {
          const compTitle = a.lastCompleted?.title ?? a.latestTaskTitle;
          const compDetail = compTitle ?? a.lastCompleted?.summary ?? a.latestSummary;
          if (compTitle) taskTitle = compTitle;
          summary = compDetail ? formatPrefixedSummary('刚完成：', compDetail) : a.latestSummary;
          summaryKind = 'completed';
        } else if (summaryKind === 'assignment') {
          summary = null;
          summaryKind = null;
        }
      }

      if (stateStartedAt !== null) {
        seat.state_started_at = stateStartedAt;
      }
      if (projectName !== null) seat.project_name = projectName;
      if (taskTitle !== null) seat.task_title = taskTitle;
      if (summary !== null) seat.summary = summary;

      let finalSeatNode = nodes.get(`seat:${seat.id}`);
      if (!finalSeatNode && seatLiveRecords.length > 0) {
        finalSeatNode = {
          id: `seat:${seat.id}`,
          label: `${seat.id} · ${roleBySeat.get(seat.id) ?? ''}`,
          kind: 'seat',
          seat: seat.id,
          x: 0,
          y: 0,
          project_ids: [...(seatProjectIds.get(seat.id) ?? [])],
        };
        nodes.set(finalSeatNode.id, finalSeatNode);
      }
      if (finalSeatNode) {
        delete finalSeatNode.project_name;
        delete finalSeatNode.task_title;
        delete finalSeatNode.summary;
        setNodeOptionalText(finalSeatNode, projectName, taskTitle, summary);
      }
      continue;
    }

    // Historical / no-live-truth fallback: preserve existing projection semantics verbatim.
    seat.live_status_source = 'historical';
    if (!a) continue;

    seat.sessions = [...a.sessions.values()].includes('unknown')
      ? null
      : [...a.sessions.values()].filter(s => ['working', 'waiting_human', 'blocked'].includes(s)).length;
    seat.needs_you = a.needs.size || a.states.size ? a.needs.size : null;

    if (a.lastStateChangeAt !== null) {
      seat.state_started_at = a.lastStateChangeAt;
    }

    const states = [...a.states.values()];
    const health = sourcesById.get(a.source);
    const error = health && ['incompatible', 'degraded'].includes(health.state) && (!health.last_success_at || health.last_success_at <= at);
    const suspected =
      states.includes('working') &&
      health?.state === 'ok' &&
      !stale(health.last_success_at, health.poll_ms, atMs) &&
      atMs - Date.parse(a.lastAt) > 300_000;
    seat.state = a.needs.size
      ? 'waiting_human'
      : error
        ? 'source_error'
        : suspected
          ? 'suspected_stall'
          : states.includes('blocked')
            ? 'blocked'
            : states.includes('working')
              ? 'working'
              : a.externalWaiting.size > 0
                ? 'idle'
                : states.includes('done')
                  ? 'done'
                  : states.includes('idle')
                    ? 'idle'
                    : 'unknown';

    if (
      a.externalWaiting.size > 0 &&
      seat.state === 'idle' &&
      (a.latestSummaryKind === 'completed' || a.latestSummary === null)
    ) {
      const waitEntry = [...a.externalWaiting.values()].at(-1);
      if (waitEntry?.summary) {
        a.latestSummary = waitEntry.summary;
        a.latestSummaryKind = 'decision';
      }
      if (waitEntry?.title) {
        a.latestTaskTitle = waitEntry.title;
      }
    }

    if (
      allowLiveTitles &&
      ((a.latestTaskTitle === null && a.latestSummary === null) ||
        (a.latestSummaryKind === 'completed' && seat.state === 'working'))
    ) {
      for (const [sid, st] of a.sessions) {
        if (st !== 'working' && st !== 'waiting_human' && st !== 'blocked') continue;
        const fallbackLive = lookupLiveTaskTitle(sid, null, null);
        if (fallbackLive !== null) {
          a.latestTaskTitle = fallbackLive;
          if (a.latestSummaryKind === 'completed') {
            a.latestSummary = null;
            a.latestSummaryKind = null;
          }
          break;
        }
      }
    }
    if (a.latestProjectName !== null) seat.project_name = a.latestProjectName;
    if (a.latestTaskTitle !== null) seat.task_title = a.latestTaskTitle;
    if (a.latestSummary !== null) seat.summary = a.latestSummary;

    const finalSeatNode = nodes.get(`seat:${seat.id}`);
    if (finalSeatNode) {
      delete finalSeatNode.project_name;
      delete finalSeatNode.task_title;
      delete finalSeatNode.summary;
      setNodeOptionalText(
        finalSeatNode,
        a.latestProjectName,
        a.latestTaskTitle,
        a.latestSummary,
      );
    }
  }

  const active = links.filter(l => l.valid_from <= at && (!l.valid_to || l.valid_to > at));
  const projectedEventIds = new Set(projectedEvents.map(e => e.event_id));
  const projectedEventProjectById = new Map<string, string>();
  for (const ev of projectedEvents) {
    if (typeof ev.entity_json.project_id === 'string' && ev.entity_json.project_id.length > 0) {
      projectedEventProjectById.set(ev.event_id, ev.entity_json.project_id);
    }
  }
  const idFor = (
    type: string,
    id: string,
    allowSeatFallback = false,
    preferredProjectId?: string,
  ): string | null => {
    if (type === 'project') return `project:${id}`;
    if (type === 'seat') return `seat:${id}`;
    const choices = itemIndex.get(`${type}:${id}`);
    if (!choices || choices.size === 0) {
      if (allowSeatFallback && type === 'session') {
        const resolved = seatResolver.resolve([{ type: 'session', id }], false);
        if (resolved.seat && nodes.has(`seat:${resolved.seat}`)) {
          return `seat:${resolved.seat}`;
        }
      }
      return null;
    }
    if (choices.size === 1) return [...choices][0];
    // Unscoped ('_') + a single real project is not a cross-project conflict;
    // two or more distinct real projects remain ambiguous (null) unless message seat fallback applies.
    const scoped = [...choices].filter(nodeId => !nodeId.startsWith('item:_:'));
    if (scoped.length === 1) return scoped[0];
    if (allowSeatFallback && type === 'session') {
      if (preferredProjectId) {
        const preferred = `item:${encodeURIComponent(preferredProjectId)}:session:${id}`;
        if (choices.has(preferred) && nodes.has(preferred)) {
          return preferred;
        }
      }
      const resolved = seatResolver.resolve([{ type: 'session', id }], false);
      if (resolved.seat && nodes.has(`seat:${resolved.seat}`)) {
        return `seat:${resolved.seat}`;
      }
    }
    return null;
  };
  for (const l of active) {
    if (l.relation !== 'dependency' && l.relation !== 'message') continue;
    const allowSeatFallback =
      l.relation === 'message' &&
      l.confidence === 'exact' &&
      Boolean(l.evidence_ref && projectedEventIds.has(l.evidence_ref));
    const preferredProjectId = l.evidence_ref
      ? projectedEventProjectById.get(l.evidence_ref)
      : undefined;
    const from = idFor(l.from_type, l.from_id, allowSeatFallback, preferredProjectId);
    const to = idFor(l.to_type, l.to_id, allowSeatFallback, preferredProjectId);
    if (!from || !to || !nodes.has(from) || !nodes.has(to)) {
      if (l.evidence_ref && projectedEventIds.has(l.evidence_ref)) {
        const k = `${l.evidence_ref}\0关系端点缺失或跨项目存在歧义`;
        if (!linkUnlinkedSeen.has(k)) {
          linkUnlinkedSeen.add(k);
          linkUnlinked.push({ event_id: l.evidence_ref, reason: '关系端点缺失或跨项目存在歧义' });
        }
      }
      continue;
    }
    if (from === to) continue;
    edges.push({
      id: l.link_id,
      from,
      to,
      kind: l.confidence === 'exact' ? l.relation : 'inferred',
      confidence: l.confidence,
      evidence_ref: typeof l.evidence_ref === 'string' ? l.evidence_ref : null,
    });
  }
  const unlinked = [...eventUnlinkedMap.values(), ...linkUnlinked];
  const health: SourceHealth[] = sources.map(s => {
    const pollMs = typeof s.poll_ms === 'number' && Number.isFinite(s.poll_ms) ? s.poll_ms : 0;
    const lastSuccessAt = typeof s.last_success_at === 'string' ? s.last_success_at : null;
    return {
      id: s.id,
      last_success_at: lastSuccessAt,
      poll_ms: pollMs,
      state: s.state,
      message: s.message,
      stale: stale(lastSuccessAt, pollMs, atMs),
    };
  });
  const safeVersion = typeof version === 'number' && Number.isFinite(version) ? version : 0;
  const activityBuckets =
    options?.activityBuckets !== undefined
      ? normalizeActivityBuckets(options.activityBuckets)
      : Number.isFinite(atMs)
        ? computeActivityBuckets(filtered, atMs)
        : null;
  const snapshot: Snapshot = {
    version: safeVersion,
    generated_at: at,
    mode: 'live',
    seats,
    nodes: layout([...nodes.values()], edges),
    edges,
    events: projectedEvents,
    sources: health,
    links: links.map(sanitizeLinkRow),
    unlinked,
  };
  if (activityBuckets !== null) {
    snapshot.activity_buckets = activityBuckets;
  }
  return snapshot;
}
