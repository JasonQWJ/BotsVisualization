import { createHash } from 'node:crypto';
import type { EventRow, JsonValue, SeatId, SourceHealth } from '../../protocol';
import { sanitizeDisplayText } from '../domain/display';
import {
  extractStructuredSessionIdFromPaneKey,
  type LiveAgentRecord,
  type LiveAgentState,
} from '../domain/projection';
import type { Activity } from '../scheduler';
import type { EventStore } from '../store/event-store';

export const ALLOWED_HOST_STATES = ['working', 'blocked', 'waiting', 'done'] as const;
export type HostAgentState = (typeof ALLOWED_HOST_STATES)[number];

export const ALLOWED_HOST_OUTCOMES = [
  'success',
  'failure',
  'cancellation',
  'superseded',
  'interruption',
  'unconfirmed',
] as const;
export type HostAgentOutcome = (typeof ALLOWED_HOST_OUTCOMES)[number];

export const HOST_HEALTH_POLL_MS = 30_000;
const MAX_TRACKED_PANES = 2000;
const MAX_SAFE_EPOCH_MS = 8.64e15;
const SAFE_TEXT_RE = /^[\w.:-]{1,160}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const STATE_SET = new Set<string>(ALLOWED_HOST_STATES);
const OUTCOME_SET = new Set<string>(ALLOWED_HOST_OUTCOMES);

function extractSafeWorkspaceProjectPrefix(rawWorkspaceId: unknown): string | null {
  if (typeof rawWorkspaceId !== 'string') return null;
  const sep = rawWorkspaceId.indexOf('::');
  if (sep <= 0) return null;
  const prefix = rawWorkspaceId.slice(0, sep);
  if (prefix.startsWith('folder:')) return null;
  return safeText(prefix);
}

export interface NormalizeHostEventOptions {
  observedAt?: string;
  nowMs?: number;
  workspaceProjectMap?: ReadonlyMap<string, string>;
}

export interface NormalizedHostEvent {
  event: EventRow;
  state: HostAgentState;
  sourceKey: string;
}

export interface RecordHostEventResult {
  recorded: boolean;
  inserted: boolean;
  event: EventRow | null;
  activity: Activity;
}

export interface ExtractLiveAgentOptions {
  observedAt?: string;
  nowMs?: number;
  workspaceSeatMap?: ReadonlyMap<string, SeatId>;
}

export interface ExtractedLiveAgent {
  record: LiveAgentRecord;
  rawWorkspaceIds: string[];
}

function safeText(x: unknown): string | null {
  return typeof x === 'string' && SAFE_TEXT_RE.test(x) ? x : null;
}

function sha256Json(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Normalizes an `agent.status.changed` host payload into a redacted EventRow.
 * - Uses a stable `source_key` (sessionId -> paneKey -> workspace+terminal -> workspace)
 *   so waiting/working states converge cleanly on subsequent done events.
 * - Includes paneKey/workspaceListId/mainAgent metadata in the event_id hash to avoid
 *   same-millisecond collisions across panes.
 * - Never promotes raw workspaceId directly into repository-level entity_json.project_id.
 */
export function normalizeHostEvent(
  payload: Record<string, unknown>,
  options?: NormalizeHostEventOptions,
): NormalizedHostEvent | null {
  const rawState = typeof payload.state === 'string' ? payload.state : '';
  if (!STATE_SET.has(rawState)) return null;
  const state = rawState as HostAgentState;

  const time =
    typeof payload.receivedAt === 'number' &&
    Number.isFinite(payload.receivedAt) &&
    payload.receivedAt >= 0 &&
    payload.receivedAt <= MAX_SAFE_EPOCH_MS
      ? payload.receivedAt
      : (options?.nowMs ?? Date.now());

  const session = safeText(payload.sessionId);
  const paneKey = safeText(payload.paneKey);
  const terminal = safeText(payload.terminalId);
  const rawWorkspace =
    typeof payload.workspaceId === 'string' &&
    payload.workspaceId.length > 0 &&
    payload.workspaceId.length <= 1024 &&
    !CONTROL_CHAR_RE.test(payload.workspaceId)
      ? payload.workspaceId
      : null;
  const workspace = safeText(payload.workspaceId);
  const workspaceListId = safeText(payload.workspaceListId);
  const explicitProject = safeText(payload.projectId);
  const mappedProject =
    (rawWorkspace ? safeText(options?.workspaceProjectMap?.get(rawWorkspace)) : null) ??
    (workspace ? safeText(options?.workspaceProjectMap?.get(workspace)) : null);
  const projectId =
    explicitProject ?? mappedProject ?? extractSafeWorkspaceProjectPrefix(rawWorkspace);

  let outcome: HostAgentOutcome | null = null;
  let stateStartedAtIso: string | null = null;
  if (isPlainObject(payload.mainAgent)) {
    const rawOutcome = payload.mainAgent.outcome;
    if (typeof rawOutcome === 'string' && OUTCOME_SET.has(rawOutcome)) {
      outcome = rawOutcome as HostAgentOutcome;
    }
    const rawStarted = payload.mainAgent.stateStartedAt;
    if (
      typeof rawStarted === 'number' &&
      Number.isFinite(rawStarted) &&
      rawStarted >= 0 &&
      rawStarted <= MAX_SAFE_EPOCH_MS
    ) {
      stateStartedAtIso = new Date(rawStarted).toISOString();
    }
  }

  const stableKeyParts = session
    ? ['session', session]
    : paneKey
      ? ['pane', paneKey]
      : terminal
        ? ['terminal', workspace ?? '', terminal]
        : ['workspace', workspace ?? 'unknown'];
  const sourceKey = sha256Json(stableKeyParts);

  const eventHash = sha256Json([
    workspace,
    workspaceListId,
    paneKey,
    session,
    terminal,
    state,
    outcome,
    stateStartedAtIso,
    time,
  ]);
  const at = options?.observedAt ?? new Date().toISOString();

  const payloadRedacted: Record<string, JsonValue> = { state };
  if (outcome) payloadRedacted.outcome = outcome;
  if (stateStartedAtIso) payloadRedacted.state_started_at = stateStartedAtIso;
  if (paneKey) payloadRedacted.pane_key = paneKey;
  if (workspace) payloadRedacted.workspace_id = workspace;
  if (workspaceListId) payloadRedacted.workspace_list_id = workspaceListId;
  if (terminal) payloadRedacted.terminal_id = terminal;

  const event: EventRow = {
    event_id: `host:${eventHash}`,
    source: 'orca_host',
    source_instance: 'orca_host',
    source_key: sourceKey,
    type: 'agent_status',
    source_time: new Date(time).toISOString(),
    observed_at: at,
    entity_json: {
      ...(session ? { session_id: session } : {}),
      ...(projectId ? { project_id: projectId } : {}),
    },
    payload_redacted: payloadRedacted,
    evidence_type: 'observed_event',
    confidence: 'exact',
    source_version: null,
  };

  return { event, state, sourceKey };
}

/**
 * Extracts a strict, redacted LiveAgentRecord from an `agent.status.changed` payload.
 * Resolves `seat` from `workspaceSeatMap` using raw workspace IDs before discarding
 * any non-safe workspace ID strings so filesystem paths never leak.
 */
export function extractLiveAgentFromHostEvent(
  payload: Record<string, unknown>,
  options?: ExtractLiveAgentOptions,
): ExtractedLiveAgent | null {
  const rawState = typeof payload.state === 'string' ? payload.state : '';
  if (!STATE_SET.has(rawState)) return null;
  const state = rawState as LiveAgentState;

  const observedAt = options?.observedAt ?? new Date(options?.nowMs ?? Date.now()).toISOString();
  const sessionId = safeText(payload.sessionId);
  const terminalId = safeText(payload.terminalId);
  const paneKey = safeText(payload.paneKey);
  const structuredPaneSessionId = extractStructuredSessionIdFromPaneKey(paneKey);
  const effectiveSessionId = sessionId ?? structuredPaneSessionId;

  const rawWorkspaceIds: string[] = [];
  for (const candidate of [payload.workspaceListId, payload.workspaceId]) {
    if (
      typeof candidate === 'string' &&
      candidate.length > 0 &&
      candidate.length <= 1024 &&
      !CONTROL_CHAR_RE.test(candidate) &&
      !rawWorkspaceIds.includes(candidate)
    ) {
      rawWorkspaceIds.push(candidate);
    }
  }

  let seat: SeatId | null = null;
  if (options?.workspaceSeatMap) {
    for (const rawWsId of rawWorkspaceIds) {
      const hit = options.workspaceSeatMap.get(rawWsId);
      if (hit) {
        seat = hit;
        break;
      }
    }
  }

  const safeWorkspaceId = safeText(payload.workspaceListId) ?? safeText(payload.workspaceId);

  let stateStartedAtIso: string | null = null;
  if (isPlainObject(payload.mainAgent)) {
    const rawStarted = payload.mainAgent.stateStartedAt;
    if (
      typeof rawStarted === 'number' &&
      Number.isFinite(rawStarted) &&
      rawStarted >= 0 &&
      rawStarted <= MAX_SAFE_EPOCH_MS
    ) {
      stateStartedAtIso = new Date(rawStarted).toISOString();
    }
  }
  if (stateStartedAtIso === null) {
    const receivedAt = payload.receivedAt;
    if (
      typeof receivedAt === 'number' &&
      Number.isFinite(receivedAt) &&
      receivedAt >= 0 &&
      receivedAt <= MAX_SAFE_EPOCH_MS
    ) {
      stateStartedAtIso = new Date(receivedAt).toISOString();
    } else {
      stateStartedAtIso = observedAt;
    }
  }

  const taskTitle = sanitizeDisplayText(payload.title);
  const stableWorkspace = safeText(payload.workspaceId) ?? '';
  const key = effectiveSessionId
    ? `session:${effectiveSessionId}`
    : terminalId
      ? `terminal:${terminalId}`
      : paneKey
        ? `pane:${paneKey}`
        : `host:${sha256Json(['workspace', stableWorkspace || 'unknown'])}`;

  const record: LiveAgentRecord = {
    key,
    state,
    state_started_at: stateStartedAtIso,
    observed_at: observedAt,
    origin: 'host_event',
  };
  if (effectiveSessionId) record.session_id = effectiveSessionId;
  if (terminalId) record.terminal_id = terminalId;
  if (paneKey) record.pane_key = paneKey;
  if (safeWorkspaceId) record.workspace_id = safeWorkspaceId;
  if (seat) record.seat = seat;
  if (taskTitle) record.task_title = taskTitle;

  return { record, rawWorkspaceIds };
}

/**
 * Tracks per-source host states so one pane reporting `done` never drops global
 * activity while another pane is still `working`.
 */
export class HostActivityTracker {
  private readonly states = new Map<string, { state: HostAgentState; updatedAt: number }>();

  record(sourceKey: string, state: HostAgentState, nowMs = Date.now()): Activity {
    if (this.states.has(sourceKey)) {
      this.states.delete(sourceKey);
    } else if (this.states.size >= MAX_TRACKED_PANES) {
      const oldest = this.states.keys().next().value;
      if (oldest !== undefined) this.states.delete(oldest);
    }
    this.states.set(sourceKey, { state, updatedAt: nowMs });
    return this.activity();
  }

  activity(): Activity {
    for (const entry of this.states.values()) {
      if (entry.state === 'working') return 'active';
    }
    return 'unknown';
  }

  activeCount(): number {
    let count = 0;
    for (const entry of this.states.values()) {
      if (entry.state === 'working') count++;
    }
    return count;
  }

  clear(): void {
    this.states.clear();
  }
}

export function createInitialHostHealth(lastSuccessAt: string | null): SourceHealth {
  return {
    id: 'orca_host',
    last_success_at: lastSuccessAt,
    poll_ms: HOST_HEALTH_POLL_MS,
    state: lastSuccessAt ? 'ok' : 'unknown',
    message: lastSuccessAt ? '宿主被动事件流已就绪' : '等待宿主状态事件',
  };
}

export function recordHostStatusEvent(
  store: EventStore,
  tracker: HostActivityTracker,
  health: Map<string, SourceHealth>,
  payload: Record<string, unknown>,
  options?: NormalizeHostEventOptions,
): RecordHostEventResult {
  const normalized = normalizeHostEvent(payload, options);
  if (!normalized) {
    return { recorded: false, inserted: false, event: null, activity: tracker.activity() };
  }

  const old = store.checkpoint('orca_host') ?? {
    source_instance: 'orca_host',
    generation: 0,
    cursor_json: {},
    last_state_hash: null,
    last_success_at: null,
    last_error_code: null,
    open_gap_since: null,
    gap_reason: null,
  };
  const at = normalized.event.observed_at;
  const out = store.append([normalized.event], { ...old, last_success_at: at }, true);
  const activity = tracker.record(normalized.sourceKey, normalized.state, options?.nowMs);

  if (out.mode === 'normal') {
    health.set('orca_host', {
      id: 'orca_host',
      last_success_at: at,
      poll_ms: HOST_HEALTH_POLL_MS,
      state: 'ok',
      message: '宿主被动事件流正常',
    });
  } else {
    health.set('orca_host', {
      id: 'orca_host',
      last_success_at: old.last_success_at,
      poll_ms: HOST_HEALTH_POLL_MS,
      state: 'degraded',
      message: '容量保护中',
    });
  }

  return {
    recorded: true,
    inserted: out.inserted > 0,
    event: normalized.event,
    activity,
  };
}
