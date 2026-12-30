import { homedir } from 'node:os';
import path, { join } from 'node:path';
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { isDeniedPath, safeReadSqlitePath } from './security/allowlist-and-redact';
import {
  BotActionError,
  executeOpenBotChat,
  executeSendBotMessage,
  resolveBotTarget,
  validateActionMessage,
} from './security/bot-actions';
import {
  loadRuntimeRootsConfig,
  resolveAgyAllowedRoots,
  resolveSessionDomainRoots,
  type AgyRootsPolicy,
} from './security/runtime-roots';
import { EventStore } from './store/event-store';
import { EventPaginationService, encodeEventCursor } from './store/event-pagination';
import { Scheduler, MemoryGuard, CpuGuard, busyRetry, type Activity } from './scheduler';
import {
  ORCA_ORCHESTRATION_TABLES,
  scanOrchestration,
  type MultiTableCursor,
  type OrchestrationProfile,
} from './adapters/orchestration-db';
import {
  ORCA_BOT_ITEMS_TABLES,
  scanBotItems,
  type BotItemsMultiCursor,
  type OrcaBotItemsProfile,
} from './adapters/bot-items-db';
import {
  ORCA_SESSION_DOMAIN_TABLES,
  scanSessionDomain,
  type AnySessionProfile,
  type SessionDomainMultiCursor,
} from './adapters/session-domain-db';
import {
  scanAgy,
  scanAgySessionsForSeat,
  type AgyDirCursor,
  type AgyProtobufProfile,
  type AnyAgyProfile,
} from './adapters/agy-sqlite';
import {
  HostActivityTracker,
  HOST_HEALTH_POLL_MS,
  createInitialHostHealth,
  extractLiveAgentFromHostEvent,
  recordHostStatusEvent,
} from './adapters/host-events';
import { profileSignature, safeIdentifier, type Cursor } from './adapters/paged-sqlite';
import { RecoveryGate } from './adapters/recovery-gate';
import {
  extractStructuredSessionIdFromPaneKey,
  project,
  type LiveAgentRecord,
  type LiveAgentState,
  type LiveTruthOrigin,
  type ProjectionMetadata,
} from './domain/projection';
import { sanitizeDisplayText, sanitizeProjectName } from './domain/display';
import { toStrictJsonValue } from './domain/json-value';
import { linkTupleKey } from './domain/links';

export type HostMetadataSnapshot = ProjectionMetadata;
export { toStrictJsonValue };
import {
  SEATS,
  SNAPSHOT_LIMIT_BYTES,
  assertSnapshotSize,
  type BotJumpRequest,
  type BotJumpResult,
  type BotSendRequest,
  type BotSendResult,
  type CheckpointRow,
  type EventRow,
  type EventsPageRequest,
  type GapPayload,
  type GraphEdge,
  type LinkRow,
  type SeatId,
  type SeatView,
  type Snapshot,
  type SnapshotRequest,
  type SourceHealth,
} from '../protocol';

interface Host {
  api: { major: number; minor: number };
  grantedCapabilities: readonly string[];
  host: { has: (s: string) => boolean; call: (name: string, payload: unknown) => Promise<unknown> };
  commands: { register: (id: string, handler: () => unknown) => unknown };
  events: { on: (name: string, handler: (event: Record<string, unknown>) => void) => unknown };
  panels: {
    handle: (name: string, handler: (input: any) => unknown) => unknown;
    post: (name: string, value: unknown) => unknown;
  };
  log: (s: string) => void;
}

type AgySourceName = `agy-${SeatId}`;
type SourceName = 'orchestration' | 'bot_items' | 'session_domain' | AgySourceName;

const AGY_SOURCES: readonly AgySourceName[] = SEATS.map(seat => `agy-${seat}` as AgySourceName);
const ALL_SOURCES: readonly SourceName[] = ['orchestration', 'bot_items', 'session_domain', ...AGY_SOURCES];
const SAFE_TEXT_RE = /^[\w.:-]{1,160}$/;
const CONTROL_CHAR = /[\u0000-\u001F\u007F]/;
const MAX_PROFILE_BYTES = 16384;
const MAX_MAP_ENTRIES = 128;
const BASELINE_INTERVAL_MS = 5 * 60 * 1000;
const HOST_METADATA_REFRESH_MS = 15_000;
const HOST_METADATA_ACTIVE_REFRESH_MS = 5_000;
const LIVE_REFRESH_DEBOUNCE_MS = 250;
const LIVE_REFRESH_COOLDOWN_MS = 1000;
const MAX_AGENT_WORKSPACES = 128;
const HARD_MAX_AGENT_WORKSPACES = 256;
const AGENTS_LIST_BATCH_SIZE = 6;
const MAX_LIVE_HOST_OVERLAY = 512;
const MAX_RECENT_HOST_WORKSPACES = 64;
const MAX_SAFE_EPOCH_MS = 8.64e15;
const LIVE_AGENT_STATE_SET = new Set<string>(['working', 'blocked', 'waiting', 'done']);
const WORKSPACE_NOT_FOUND_RE =
  /\bno\s+workspace\s+has\s+this\s+id\b|\bworkspace\s+(?:not\s+found|does\s+not\s+exist|doesn't\s+exist|missing|unknown|deleted|removed)\b|\b(?:unknown|missing|invalid)\s+workspace(?:\s+id)?\b|\bworkspace_not_found\b/i;
const USAGE_LOOKBACK_MS = 48 * 3600 * 1000;
const SNAPSHOT_PAGE_MARGIN_BYTES = 32 * 1024;
const MIN_EVENTS_BUDGET_BYTES = 128 * 1024;
const MAX_UNLINKED_BUDGET_BYTES = 16 * 1024;
const IDENTITY_DENY_RE = /(?:account|keychain|credential|oauth|auth)/i;
const BOT_HOME_PATH_RE = /(?:^|[\\/])\.orca[\\/]bots(?:[\\/]|$)/i;
const BOT_HOMES_ROOT = join(homedir(), '.orca', 'bots')
  .replace(/\\/g, '/')
  .replace(/\/+$/, '')
  .toLowerCase();
const SEAT_SET = new Set<string>(SEATS);
const ORCH_TABLE_SET = new Set<string>(ORCA_ORCHESTRATION_TABLES);
const BOT_ITEMS_TABLE_SET = new Set<string>(ORCA_BOT_ITEMS_TABLES);
const SDOM_TABLE_SET = new Set<string>(ORCA_SESSION_DOMAIN_TABLES);

let store: EventStore | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let stopping = false;
let lastHeartbeat = 0;
let lastBaselineAt = 0;
let lastBaselineSeq = -1;
let lastHostMetadataAt = 0;
let lastHostMetadataSig = '';
let hostMetadataCache: HostMetadataSnapshot = {};
let workspaceToProjectIdCache = new Map<string, string>();
let rawWorkspaceSeatCache = new Map<string, SeatId>();
let workspaceSeatsByWorkspaceIdCache: Record<string, SeatId> = {};
let polledAgentsByWorkspace = new Map<string, LiveAgentRecord[]>();
let hasAnyLiveAgentsPoll = false;
let hasFullLiveCoverage = false;
let liveHostOverlay = new Map<string, LiveAgentRecord>();
let liveHostOverlayMeta = new Map<string, { rawWorkspaceIds: string[] }>();
let recentHostWorkspaceIds = new Set<string>();
let liveRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let liveRefreshInFlight = false;
let liveRefreshQueued = false;
let fullRefreshInFlight = false;
let fullRefreshQueued = false;
let fullRefreshQueuedForcePublish = false;
let lastFullRefreshAt = 0;
let lastUiHeartbeatAt = 0;
let hostBaseMetadataFields: Omit<
  HostMetadataSnapshot,
  | 'capturedAt'
  | 'liveAgents'
  | 'liveTruthAvailable'
  | 'liveTruthSource'
  | 'liveTruthGlobalCoverage'
  | 'workspaceSeatsByWorkspaceId'
> = {};
let botItemProjectsCache: Record<string, { projectId: string; projectName?: string }> = {};
let lastBotItemProjectsSig = '';
let version = 0;
let activity: Activity = 'unknown';

const scheduler = new Scheduler();
const memory = new MemoryGuard();
const cpu = new CpuGuard();
const hostActivity = new HostActivityTracker();
const gates = new Map<string, RecoveryGate>();
const lastLoggedErrorSig = new Map<string, string>();
const health = new Map<string, SourceHealth>();

function safeErrorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_.-]{1,64}$/i.test(code) ? code : 'SCAN_ERROR';
}

function safeReasonCode(err: unknown): string | null {
  const reason = (err as { reasonCode?: unknown } | null)?.reasonCode;
  return typeof reason === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(reason) ? reason : null;
}

function safeEnvDir(name: string): string | null {
  const value = process.env[name];
  if (!value || CONTROL_CHAR.test(value) || !path.isAbsolute(value) || isDeniedPath(value)) {
    return null;
  }
  return value;
}

const base =
  process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Application Support')
    : (safeEnvDir('XDG_DATA_HOME') ?? join(homedir(), '.local', 'share'));
const privateDir = join(base, 'seat-observer');
const orcaRoot =
  process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Application Support', 'orca')
    : join(safeEnvDir('XDG_CONFIG_HOME') ?? join(homedir(), '.config'), 'orca');
const now = () => new Date().toISOString();

function cp(source: string): CheckpointRow {
  return (
    store?.checkpoint(source) ?? {
      source_instance: source,
      generation: 0,
      cursor_json: {},
      last_state_hash: null,
      last_success_at: null,
      last_error_code: null,
      open_gap_since: null,
      gap_reason: null,
    }
  );
}

function safeText(x: unknown): string | null {
  return typeof x === 'string' && SAFE_TEXT_RE.test(x) ? x : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function publish(orca: Host) {
  version++;
  try {
    void Promise.resolve(orca.panels.post('snapshot.changed', toStrictJsonValue({ version }))).catch(() => {});
  } catch {}
}

function collectEventEntityKeys(events: readonly EventRow[]): Set<string> {
  const keys = new Set<string>();
  for (const e of events) {
    const ent = e.entity_json;
    if (ent.project_id) keys.add(`project:${ent.project_id}`);
    if (ent.task_id) keys.add(`task:${ent.task_id}`);
    if (ent.item_id) keys.add(`item:${ent.item_id}`);
    if (ent.dispatch_id) keys.add(`dispatch:${ent.dispatch_id}`);
    if (ent.bot_id) keys.add(`bot:${ent.bot_id}`);
    if (ent.session_id) {
      keys.add(`session:${ent.session_id}`);
      keys.add(`agy_conversation:${ent.session_id}`);
    }
    const paneSid = extractStructuredSessionIdFromPaneKey(e.payload_redacted?.pane_key);
    if (paneSid) keys.add(`session:${paneSid}`);
    if (ent.agy_seat) keys.add(`seat:${ent.agy_seat}`);
  }
  return keys;
}

function scopeLinksForProject(
  links: readonly LinkRow[],
  events: readonly EventRow[],
  projectId: string,
): LinkRow[] {
  const seedEventIds = new Set<string>();
  for (const e of events) seedEventIds.add(e.event_id);
  const seedKeys = collectEventEntityKeys(events);
  seedKeys.add(`project:${projectId}`);

  const bindingAdj = new Map<string, { nextKey: string; linkIdx: number }[]>();
  for (let i = 0; i < links.length; i++) {
    const l = links[i];
    if (l.relation !== 'binding') continue;
    if (IDENTITY_DENY_RE.test(l.from_type) || IDENTITY_DENY_RE.test(l.to_type)) continue;
    const a = `${l.from_type}:${l.from_id}`;
    const b = `${l.to_type}:${l.to_id}`;
    let listA = bindingAdj.get(a);
    if (!listA) {
      listA = [];
      bindingAdj.set(a, listA);
    }
    listA.push({ nextKey: b, linkIdx: i });
    if (a !== b) {
      let listB = bindingAdj.get(b);
      if (!listB) {
        listB = [];
        bindingAdj.set(b, listB);
      }
      listB.push({ nextKey: a, linkIdx: i });
    }
  }

  // Traverse binding edges only from non-seat seeds; treat `seat:*` as terminal sinks
  // so multi-hop bindings for this project resolve without pulling in other projects' sessions.
  const reachableKeys = new Set<string>(seedKeys);
  const bfsLinkIndices = new Set<number>();
  const nonSeatVisited = new Set<string>();
  const queue: { key: string; depth: number }[] = [];
  for (const k of seedKeys) {
    if (k.startsWith('seat:')) continue;
    nonSeatVisited.add(k);
    queue.push({ key: k, depth: 0 });
  }
  let head = 0;
  while (head < queue.length && reachableKeys.size < 2000) {
    const cur = queue[head++];
    if (cur.depth >= 6) continue;
    const neighbors = bindingAdj.get(cur.key);
    if (!neighbors) continue;
    for (const step of neighbors) {
      bfsLinkIndices.add(step.linkIdx);
      reachableKeys.add(step.nextKey);
      if (step.nextKey.startsWith('seat:')) continue;
      if (!nonSeatVisited.has(step.nextKey)) {
        nonSeatVisited.add(step.nextKey);
        queue.push({ key: step.nextKey, depth: cur.depth + 1 });
      }
    }
  }

  const scoped: LinkRow[] = [];
  for (let i = 0; i < links.length; i++) {
    const l = links[i];
    if (l.evidence_ref !== null && seedEventIds.has(l.evidence_ref)) {
      scoped.push(l);
      continue;
    }
    if (bfsLinkIndices.has(i)) {
      scoped.push(l);
      continue;
    }
    const fromKey = `${l.from_type}:${l.from_id}`;
    const toKey = `${l.to_type}:${l.to_id}`;
    if (l.relation === 'binding') {
      const fromDenied = IDENTITY_DENY_RE.test(l.from_type);
      const toDenied = IDENTITY_DENY_RE.test(l.to_type);
      if (
        (reachableKeys.has(fromKey) && reachableKeys.has(toKey)) ||
        (fromDenied && !toKey.startsWith('seat:') && nonSeatVisited.has(toKey)) ||
        (toDenied && !fromKey.startsWith('seat:') && nonSeatVisited.has(fromKey))
      ) {
        scoped.push(l);
      }
    } else if (reachableKeys.has(fromKey) && reachableKeys.has(toKey)) {
      scoped.push(l);
    }
  }
  return scoped;
}

function scoreAndBudgetLinks(
  allLinks: readonly LinkRow[],
  keptEvents: readonly EventRow[],
  edges: readonly GraphEdge[],
  seats: readonly SeatView[],
  budgetBytes: number,
  liveAgents?: readonly LiveAgentRecord[],
): LinkRow[] {
  if (allLinks.length === 0 || budgetBytes <= 0) return [];

  const keptEventIds = new Set<string>();
  for (const e of keptEvents) keptEventIds.add(e.event_id);
  const keptEntityKeys = collectEventEntityKeys(keptEvents);
  if (liveAgents) {
    for (const rec of liveAgents) {
      if (rec.session_id) {
        keptEntityKeys.add(`session:${rec.session_id}`);
        keptEntityKeys.add(`agy_conversation:${rec.session_id}`);
      }
      const paneSid = extractStructuredSessionIdFromPaneKey(rec.pane_key);
      if (paneSid) keptEntityKeys.add(`session:${paneSid}`);
    }
  }
  const activeSeats = new Set<string>();
  for (const s of seats) {
    if (s.state !== 'unknown') activeSeats.add(`seat:${s.id}`);
  }
  const edgeIds = new Set<string>();
  for (const edge of edges) edgeIds.add(edge.id);

  // Expand keptEntityKeys up to 2 hops across exact non-denied binding edges (stopping at seat:*).
  const bindingAdj = new Map<string, string[]>();
  for (const l of allLinks) {
    if (l.confidence !== 'exact' || l.relation !== 'binding' || !l.evidence_ref) continue;
    if (IDENTITY_DENY_RE.test(l.from_type) || IDENTITY_DENY_RE.test(l.to_type)) continue;
    const a = `${l.from_type}:${l.from_id}`;
    const b = `${l.to_type}:${l.to_id}`;
    let listA = bindingAdj.get(a);
    if (!listA) {
      listA = [];
      bindingAdj.set(a, listA);
    }
    listA.push(b);
    if (a !== b) {
      let listB = bindingAdj.get(b);
      if (!listB) {
        listB = [];
        bindingAdj.set(b, listB);
      }
      listB.push(a);
    }
  }
  const expandQueue: { key: string; depth: number }[] = [];
  const expandedVisited = new Set<string>();
  for (const k of keptEntityKeys) {
    if (k.startsWith('seat:')) continue;
    expandedVisited.add(k);
    expandQueue.push({ key: k, depth: 0 });
  }
  let head = 0;
  while (head < expandQueue.length && keptEntityKeys.size < 2000) {
    const cur = expandQueue[head++];
    if (cur.depth >= 2) continue;
    const neighbors = bindingAdj.get(cur.key);
    if (!neighbors) continue;
    for (const next of neighbors) {
      keptEntityKeys.add(next);
      if (next.startsWith('seat:')) continue;
      if (!expandedVisited.has(next)) {
        expandedVisited.add(next);
        expandQueue.push({ key: next, depth: cur.depth + 1 });
      }
    }
  }

  const scored = allLinks.map(link => {
    let score = 0;
    if (link.confidence === 'exact') score += 100;
    else if (link.confidence === 'inferred') score += 20;
    if (link.evidence_ref && keptEventIds.has(link.evidence_ref)) score += 80;
    if (edgeIds.has(link.link_id)) score += 70;
    const fromKey = `${link.from_type}:${link.from_id}`;
    const toKey = `${link.to_type}:${link.to_id}`;
    const fromSeat = link.from_type === 'seat';
    const toSeat = link.to_type === 'seat';
    const isDiagnosticAgyBinding =
      link.relation === 'binding' &&
      (link.to_type === 'agy_hash_dir' || link.from_type === 'agy_hash_dir');
    const isSeatChainBinding =
      link.confidence === 'exact' &&
      link.relation === 'binding' &&
      Boolean(link.evidence_ref) &&
      (fromSeat ||
        toSeat ||
        (link.from_type === 'bot' && link.to_type === 'session') ||
        (link.from_type === 'session' && link.to_type === 'bot') ||
        (link.from_type === 'session' && link.to_type === 'agy_conversation') ||
        (link.from_type === 'agy_conversation' && link.to_type === 'session'));
    const isActiveRelation =
      link.confidence === 'exact' &&
      (link.relation === 'message' || link.relation === 'dependency') &&
      Boolean(link.evidence_ref);
    const fromInKept = keptEntityKeys.has(fromKey);
    const toInKept = keptEntityKeys.has(toKey);
    if (isSeatChainBinding) {
      score += 80;
    }
    if (isActiveRelation) {
      score += 70;
    }
    if (isDiagnosticAgyBinding) {
      score -= 50;
    }
    if (fromInKept && toInKept) score += 50;
    else if (fromInKept || toInKept) score += 25;
    if (link.relation === 'binding') score += 30;
    else if (link.relation === 'dependency' || link.relation === 'message') score += 15;
    if (activeSeats.has(fromKey) || activeSeats.has(toKey)) score += 20;
    return { link, score };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.link.valid_from !== b.link.valid_from) {
      return a.link.valid_from > b.link.valid_from ? -1 : 1;
    }
    return a.link.link_id < b.link.link_id ? -1 : a.link.link_id > b.link.link_id ? 1 : 0;
  });

  const kept: LinkRow[] = [];
  let usedBytes = 0;
  for (const item of scored) {
    const remaining = budgetBytes - usedBytes;
    if (remaining < 80) break;
    const entryBytes = Buffer.byteLength(JSON.stringify(item.link), 'utf8');
    const added = kept.length === 0 ? entryBytes : 1 + entryBytes;
    if (usedBytes + added > budgetBytes) continue;
    kept.push(item.link);
    usedBytes += added;
  }

  kept.sort((a, b) =>
    a.valid_from < b.valid_from
      ? -1
      : a.valid_from > b.valid_from
        ? 1
        : a.link_id < b.link_id
          ? -1
          : a.link_id > b.link_id
            ? 1
            : 0,
  );
  return kept;
}

const BOT_ITEM_SUPERSEDING_STATUS_SET = new Set([
  'planned',
  'working',
  'in_progress',
  'waiting',
  'blocked',
  'done',
  'completed',
  'canceled',
  'cancelled',
  'idle',
  'failed',
]);

function isBotItemNeedsYouEvent(ev: EventRow): boolean {
  if (ev.source !== 'bot_items') return false;
  if (ev.type === 'needs_you') return true;
  const p = ev.payload_redacted;
  return (
    p.state === 'waiting_human' ||
    p.item_status === 'needs_you' ||
    p.status === 'needs_you' ||
    p.to_status === 'needs_you'
  );
}

function isBotItemBlockedEvent(ev: EventRow): boolean {
  if (ev.source !== 'bot_items') return false;
  const p = ev.payload_redacted;
  return (
    p.state === 'blocked' ||
    p.item_status === 'blocked' ||
    p.status === 'blocked' ||
    p.to_status === 'blocked'
  );
}

function isBotItemStateTransition(ev: EventRow): boolean {
  if (ev.source !== 'bot_items') return false;
  if (ev.type === 'needs_you' || ev.type === 'done') return true;
  const p = ev.payload_redacted;
  if (typeof p.state === 'string' && p.state !== 'unknown') return true;
  for (const field of [p.item_status, p.status, p.to_status]) {
    if (
      typeof field === 'string' &&
      (field === 'needs_you' || field === 'needs-you' || BOT_ITEM_SUPERSEDING_STATUS_SET.has(field))
    ) {
      return true;
    }
  }
  return false;
}

function packEvents(
  events: readonly EventRow[],
  keepMode: 'tail' | 'head',
  budgetBytes: number,
): EventRow[] {
  if (events.length === 0 || budgetBytes <= 0) return [];
  if (keepMode === 'head') {
    const kept: EventRow[] = [];
    let usedBytes = 0;
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      const evBytes = Buffer.byteLength(JSON.stringify(ev), 'utf8');
      const next = kept.length === 0 ? evBytes : usedBytes + 1 + evBytes;
      if (next > budgetBytes) break;
      kept.push(ev);
      usedBytes = next;
    }
    return kept;
  }

  const byteLens = new Array<number>(events.length);
  let totalBytes = 0;
  for (let i = 0; i < events.length; i++) {
    const b = Buffer.byteLength(JSON.stringify(events[i]), 'utf8');
    byteLens[i] = b;
    totalBytes += i === 0 ? b : 1 + b;
  }
  if (totalBytes <= budgetBytes) {
    return [...events];
  }

  const selected = new Set<number>();
  let usedBytes = 0;
  const trySelect = (idx: number, capBytes: number): boolean => {
    if (selected.has(idx)) return true;
    const evBytes = byteLens[idx];
    const next = selected.size === 0 ? evBytes : usedBytes + 1 + evBytes;
    if (next > capBytes) return false;
    selected.add(idx);
    usedBytes = next;
    return true;
  };

  // Pass 0: always anchor the newest event so next_cursor tracks the true tail seq.
  trySelect(events.length - 1, budgetBytes);

  // Pass 1a: retain newest handoff & QA feedback milestones (up to 25% of budget).
  const cap1a = Math.max(usedBytes, Math.floor(budgetBytes * 0.25));
  for (let i = events.length - 1; i >= 0; i--) {
    const kind = events[i].event_kind;
    if (kind === 'handoff' || kind === 'qa_feedback') {
      trySelect(i, cap1a);
    }
  }

  // Track the latest state transition per bot_items entity so Pass 1b/2 never resurrect
  // superseded needs_you/decision or blocked events without their newer transition.
  const latestBotItemTransitionIdx = new Map<string, number>();
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev.source !== 'bot_items') continue;
    const itemId = ev.entity_json.item_id;
    if (typeof itemId !== 'string' || !itemId) continue;
    if (isBotItemStateTransition(ev)) {
      latestBotItemTransitionIdx.set(itemId, i);
    }
  }
  const isSupersededBotItemPriorityEvent = (idx: number): boolean => {
    const ev = events[idx];
    if (ev.source !== 'bot_items') return false;
    const itemId = ev.entity_json.item_id;
    if (typeof itemId !== 'string' || !itemId) return false;
    const latestIdx = latestBotItemTransitionIdx.get(itemId);
    if (latestIdx === undefined || latestIdx <= idx) return false;
    return isBotItemNeedsYouEvent(ev) || isBotItemBlockedEvent(ev);
  };

  // Pass 1b: retain newest decision, blocked, and gap milestones (up to 45% of budget).
  const cap1b = Math.max(usedBytes, Math.floor(budgetBytes * 0.45));
  for (let i = events.length - 1; i >= 0; i--) {
    if (isSupersededBotItemPriorityEvent(i)) continue;
    const kind = events[i].event_kind;
    if (kind === 'decision' || kind === 'blocked' || kind === 'gap') {
      trySelect(i, cap1b);
    }
  }

  // Pass 2: retain remaining classified milestones (up to 70% of budget).
  const cap2 = Math.max(usedBytes, Math.floor(budgetBytes * 0.7));
  for (let i = events.length - 1; i >= 0; i--) {
    if (isSupersededBotItemPriorityEvent(i)) continue;
    const kind = events[i].event_kind;
    if (kind !== undefined && kind !== 'other') {
      trySelect(i, cap2);
    }
  }

  // Pass 3: fill remaining budget with the newest contiguous tail.
  for (let i = events.length - 1; i >= 0; i--) {
    if (selected.has(i)) continue;
    if (!trySelect(i, budgetBytes)) break;
  }

  return [...selected].sort((a, b) => a - b).map(i => events[i]);
}

function packUnlinked(
  unlinked: readonly { event_id: string; reason: string }[],
  keptEvents: readonly EventRow[],
  budgetBytes: number,
): { event_id: string; reason: string }[] {
  if (unlinked.length === 0 || budgetBytes <= 0) return [];
  const keptEventIds = new Set<string>();
  for (const e of keptEvents) keptEventIds.add(e.event_id);
  const preferred: { event_id: string; reason: string }[] = [];
  const rest: { event_id: string; reason: string }[] = [];
  for (let i = unlinked.length - 1; i >= 0; i--) {
    const entry = unlinked[i];
    if (keptEventIds.has(entry.event_id)) preferred.push(entry);
    else rest.push(entry);
  }
  const ordered = [...preferred, ...rest];
  const kept: { event_id: string; reason: string }[] = [];
  let usedBytes = 0;
  for (const entry of ordered) {
    const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8');
    const next = kept.length === 0 ? entryBytes : usedBytes + 1 + entryBytes;
    if (next > budgetBytes) continue;
    kept.push(entry);
    usedBytes = next;
  }
  return kept;
}

function fitSnapshotEvents(
  projected: Snapshot,
  openGaps: GapPayload[],
  keepMode: 'tail' | 'head',
  projectFilter: string | null,
  initialHasMore: boolean,
  resetRequired: boolean,
  fallbackTailSeq: number | null,
  liveAgents?: readonly LiveAgentRecord[],
): Snapshot {
  const encodeNextCursor = (events: EventRow[]): string | null => {
    if (resetRequired) return null;
    const seq = events.at(-1)?.seq ?? fallbackTailSeq;
    return seq !== null && Number.isSafeInteger(seq) && seq > 0
      ? encodeEventCursor(seq, projectFilter ?? undefined)
      : null;
  };

  const full = toStrictJsonValue({
    ...projected,
    open_gaps: openGaps,
    next_cursor: encodeNextCursor(projected.events),
    has_more: initialHasMore,
    reset_required: resetRequired,
  }) as unknown as Snapshot;
  if (Buffer.byteLength(JSON.stringify(full), 'utf8') <= SNAPSHOT_LIMIT_BYTES) {
    return assertSnapshotSize(full);
  }

  // `false` is 1 byte longer than `true` in JSON, so using `false` + worstCursor gives a strict upper bound.
  const worstCursor = resetRequired
    ? null
    : encodeEventCursor(Number.MAX_SAFE_INTEGER, projectFilter ?? undefined);
  const allLinks = projected.links ?? [];
  const allUnlinked = projected.unlinked ?? [];
  const eventsArrayBytes = Math.max(
    0,
    Buffer.byteLength(JSON.stringify(projected.events), 'utf8') - 2,
  );

  // Case A: full links & unlinked fit while still leaving healthy headroom for events.
  const baseWithFullLinks: Snapshot = {
    ...projected,
    events: [],
    open_gaps: openGaps,
    next_cursor: worstCursor,
    has_more: false,
    reset_required: resetRequired,
  };
  const baseFullBytes = Buffer.byteLength(JSON.stringify(baseWithFullLinks), 'utf8');
  const minWantedEventsBytes = Math.min(eventsArrayBytes, MIN_EVENTS_BUDGET_BYTES);
  if (
    baseFullBytes <= SNAPSHOT_LIMIT_BYTES &&
    (projected.events.length === 0 || SNAPSHOT_LIMIT_BYTES - baseFullBytes >= minWantedEventsBytes)
  ) {
    const budget = Math.max(0, SNAPSHOT_LIMIT_BYTES - baseFullBytes);
    const keptEvents = packEvents(projected.events, keepMode, budget);
    const hasMore = keptEvents.length < projected.events.length ? true : initialHasMore;
    const fitted = toStrictJsonValue({
      ...baseWithFullLinks,
      events: keptEvents,
      next_cursor: encodeNextCursor(keptEvents),
      has_more: hasMore,
      reset_required: resetRequired,
    }) as unknown as Snapshot;
    return assertSnapshotSize(fitted);
  }

  // Case B: links/unlinked/skeleton would overflow or starve events.
  const skeleton: Snapshot = {
    ...projected,
    events: [],
    links: [],
    unlinked: [],
    open_gaps: [...openGaps],
    next_cursor: worstCursor,
    has_more: false,
    reset_required: resetRequired,
  };
  const skeletonLimit = SNAPSHOT_LIMIT_BYTES - MAX_UNLINKED_BUDGET_BYTES;
  if (Buffer.byteLength(JSON.stringify(skeleton), 'utf8') > skeletonLimit && skeleton.edges.length > 0) {
    const orderedEdges = [
      ...skeleton.edges.filter(e => e.confidence === 'exact').reverse(),
      ...skeleton.edges.filter(e => e.confidence !== 'exact').reverse(),
    ];
    const emptyEdgesBytes = Buffer.byteLength(JSON.stringify({ ...skeleton, edges: [] }), 'utf8');
    const edgeBudget = Math.max(0, skeletonLimit - emptyEdgesBytes);
    const keptEdges: GraphEdge[] = [];
    let used = 0;
    for (const edge of orderedEdges) {
      const b = Buffer.byteLength(JSON.stringify(edge), 'utf8');
      const next = keptEdges.length === 0 ? b : used + 1 + b;
      if (next > edgeBudget) continue;
      keptEdges.push(edge);
      used = next;
    }
    skeleton.edges = keptEdges.reverse();
  }
  if (Buffer.byteLength(JSON.stringify(skeleton), 'utf8') > skeletonLimit && skeleton.nodes.length > 0) {
    const priorityNodes = skeleton.nodes.filter(n => n.kind === 'seat' || n.kind === 'project');
    const otherNodes = skeleton.nodes.filter(n => n.kind !== 'seat' && n.kind !== 'project');
    const orderedNodes = [...priorityNodes, ...otherNodes];
    const emptyNodesBytes = Buffer.byteLength(JSON.stringify({ ...skeleton, nodes: [] }), 'utf8');
    const nodeBudget = Math.max(0, skeletonLimit - emptyNodesBytes);
    const keptNodes = [];
    let used = 0;
    for (const node of orderedNodes) {
      const b = Buffer.byteLength(JSON.stringify(node), 'utf8');
      const next = keptNodes.length === 0 ? b : used + 1 + b;
      if (next > nodeBudget) continue;
      keptNodes.push(node);
      used = next;
    }
    skeleton.nodes = keptNodes;
  }
  if (
    Buffer.byteLength(JSON.stringify(skeleton), 'utf8') > skeletonLimit &&
    skeleton.open_gaps &&
    skeleton.open_gaps.length > 0
  ) {
    const emptyGapsBytes = Buffer.byteLength(JSON.stringify({ ...skeleton, open_gaps: [] }), 'utf8');
    const gapBudget = Math.max(0, skeletonLimit - emptyGapsBytes);
    const keptGaps: GapPayload[] = [];
    let used = 0;
    for (let i = skeleton.open_gaps.length - 1; i >= 0; i--) {
      const gap = skeleton.open_gaps[i];
      const b = Buffer.byteLength(JSON.stringify(gap), 'utf8');
      const next = keptGaps.length === 0 ? b : used + 1 + b;
      if (next > gapBudget) break;
      keptGaps.push(gap);
      used = next;
    }
    skeleton.open_gaps = keptGaps.reverse();
  }

  const skeletonBytes = Buffer.byteLength(JSON.stringify(skeleton), 'utf8');
  const avail = Math.max(0, SNAPSHOT_LIMIT_BYTES - skeletonBytes);
  const eventsBudget =
    projected.events.length === 0
      ? 0
      : allLinks.length === 0 && allUnlinked.length === 0
        ? avail
        : Math.min(
            eventsArrayBytes,
            Math.max(Math.min(MIN_EVENTS_BUDGET_BYTES, Math.floor(avail * 0.5)), Math.floor(avail * 0.45)),
          );
  const keptEvents = packEvents(projected.events, keepMode, eventsBudget);
  const afterEventsBytes = Buffer.byteLength(
    JSON.stringify({ ...skeleton, events: keptEvents }),
    'utf8',
  );
  const remAfterEvents = Math.max(0, SNAPSHOT_LIMIT_BYTES - afterEventsBytes);
  const unlinkedFullBytes =
    allUnlinked.length === 0 ? 0 : Math.max(0, Buffer.byteLength(JSON.stringify(allUnlinked), 'utf8') - 2);
  const unlinkedReserve =
    allUnlinked.length === 0
      ? 0
      : Math.min(unlinkedFullBytes, Math.floor(remAfterEvents * 0.1), MAX_UNLINKED_BUDGET_BYTES);
  const linksBudget = Math.max(0, remAfterEvents - unlinkedReserve);
  const keptLinks = scoreAndBudgetLinks(
    allLinks,
    keptEvents,
    skeleton.edges,
    skeleton.seats,
    linksBudget,
    liveAgents,
  );
  const afterLinksBytes = Buffer.byteLength(
    JSON.stringify({ ...skeleton, events: keptEvents, links: keptLinks }),
    'utf8',
  );
  const unlinkedBudget = Math.max(0, SNAPSHOT_LIMIT_BYTES - afterLinksBytes);
  const keptUnlinked = packUnlinked(allUnlinked, keptEvents, unlinkedBudget);
  const hasMore = keptEvents.length < projected.events.length ? true : initialHasMore;

  const fitted = toStrictJsonValue({
    ...skeleton,
    events: keptEvents,
    links: keptLinks,
    unlinked: keptUnlinked,
    next_cursor: encodeNextCursor(keptEvents),
    has_more: hasMore,
    reset_required: resetRequired,
  }) as unknown as Snapshot;
  return assertSnapshotSize(fitted);
}

function loadDefaultWindowEvents(
  eventStore: EventStore,
  projectFilter: string | null,
): { events: EventRow[]; rawRecent: EventRow[] } {
  const rawRecent = eventStore.recent(1500);
  const filteredRecent = projectFilter
    ? rawRecent.filter(e => e.entity_json.project_id === projectFilter || e.type === 'gap')
    : rawRecent;
  const milestones = eventStore.recentMilestones(600, projectFilter ?? undefined);
  const mergedMap = new Map<string, EventRow>();
  for (const e of milestones) mergedMap.set(e.event_id, e);
  for (const e of filteredRecent) mergedMap.set(e.event_id, e);
  const events = [...mergedMap.values()].sort(
    (a, b) =>
      (a.seq ?? 0) - (b.seq ?? 0) ||
      (a.observed_at < b.observed_at ? -1 : a.observed_at > b.observed_at ? 1 : 0),
  );
  return { events, rawRecent };
}

function mergeIgnoredProjectMetadata(
  baseMetadata: HostMetadataSnapshot | undefined,
  eventStore: EventStore | null,
): HostMetadataSnapshot | undefined {
  if (!eventStore) return baseMetadata;
  const storeIgnored = eventStore.botHomeProjectIds();
  if (storeIgnored.length === 0) return baseMetadata;
  const merged = new Set<string>([...(baseMetadata?.ignoredProjectIds ?? []), ...storeIgnored]);
  return {
    ...(baseMetadata ?? {}),
    ignoredProjectIds: [...merged].sort(),
  };
}

export function buildSnapshot(
  eventStore: EventStore | null,
  sources: SourceHealth[],
  snapshotVersion: number,
  at: string,
  input?: SnapshotRequest,
  options?: { metadata?: HostMetadataSnapshot; timezone?: string },
): Snapshot {
  const rawProjectId = input?.project_id;
  let projectFilter: string | null = null;
  if (rawProjectId !== undefined && rawProjectId !== '') {
    projectFilter = safeText(rawProjectId);
    if (!projectFilter) throw new Error('无效项目筛选标识');
  }

  const usesPagination =
    input?.cursor !== undefined || input?.after_seq !== undefined || input?.limit !== undefined;
  const links = eventStore?.links() ?? [];
  const openGaps = eventStore?.openGaps() ?? [];
  const atMs = Date.parse(at);
  const usageEvents =
    eventStore && Number.isFinite(atMs)
      ? eventStore.usageEventsSince(new Date(atMs - USAGE_LOOKBACK_MS).toISOString(), at)
      : undefined;
  const activityBuckets =
    eventStore && Number.isFinite(atMs)
      ? eventStore.activityBuckets(at, { projectId: projectFilter ?? undefined })
      : undefined;
  const effectiveMetadata = mergeIgnoredProjectMetadata(options?.metadata, eventStore);
  const projectOptions = {
    metadata: effectiveMetadata,
    usageEvents,
    timezone: options?.timezone,
    ...(activityBuckets !== undefined ? { activityBuckets } : {}),
  };

  if (eventStore && usesPagination) {
    const page = eventStore.readPage({
      cursor: input?.cursor,
      afterSeq: input?.after_seq,
      limit: input?.limit,
      project_id: projectFilter ?? undefined,
      includeGaps: true,
      maxBytes: SNAPSHOT_LIMIT_BYTES - SNAPSHOT_PAGE_MARGIN_BYTES,
    });
    const scopedLinks = projectFilter
      ? scopeLinksForProject(links, page.events, projectFilter)
      : links;
    const projected = project(
      page.events,
      scopedLinks,
      sources,
      at,
      snapshotVersion,
      projectOptions,
    );
    const fallbackSeq = page.nextCursor ? null : (input?.after_seq ?? null);
    return fitSnapshotEvents(
      projected,
      openGaps,
      'head',
      projectFilter,
      page.hasMore,
      page.resetRequired,
      fallbackSeq,
      effectiveMetadata?.liveAgents,
    );
  }

  const { events, rawRecent } = eventStore
    ? loadDefaultWindowEvents(eventStore, projectFilter)
    : { events: [], rawRecent: [] };
  const scopedLinks = projectFilter
    ? scopeLinksForProject(links, events, projectFilter)
    : links;
  const projected = project(events, scopedLinks, sources, at, snapshotVersion, projectOptions);
  const bounds = eventStore?.seqBounds() ?? { minSeq: null, maxSeq: null, prunedThroughSeq: 0 };
  const truncatedByRecentCap =
    rawRecent.length === 1500 &&
    bounds.minSeq !== null &&
    (rawRecent[0]?.seq ?? 0) > bounds.minSeq;
  const lastEventSeq = rawRecent.at(-1)?.seq ?? events.at(-1)?.seq ?? null;
  const tailSeq = lastEventSeq ?? bounds.maxSeq;

  return fitSnapshotEvents(
    projected,
    openGaps,
    'tail',
    projectFilter,
    truncatedByRecentCap,
    false,
    tailSeq,
    effectiveMetadata?.liveAgents,
  );
}

function snapshot(input?: SnapshotRequest) {
  const effectiveMeta: HostMetadataSnapshot =
    Object.keys(botItemProjectsCache).length > 0
      ? { ...hostMetadataCache, itemProjectsByItemId: botItemProjectsCache }
      : hostMetadataCache;
  return buildSnapshot(store, [...health.values()], version, now(), input, {
    metadata: effectiveMeta,
  });
}

export function saveCompactBaseline(
  eventStore: EventStore,
  sources: SourceHealth[],
  snapshotVersion: number,
  at: string,
): { saved: boolean; baseline_id: string | null; byte_length: number; pruned: number; mode: string; as_of_seq: number | null } {
  const maxSeq = eventStore.seqBounds().maxSeq;
  if (maxSeq === null) {
    return { saved: false, baseline_id: null, byte_length: 0, pruned: 0, mode: 'normal', as_of_seq: null };
  }
  const { events: rawEvents } = loadDefaultWindowEvents(eventStore, null);
  const links = eventStore.links();
  const openGaps = eventStore.openGaps();
  const atMs = Date.parse(at);
  const usageEvents = Number.isFinite(atMs)
    ? eventStore.usageEventsSince(new Date(atMs - USAGE_LOOKBACK_MS).toISOString(), at)
    : undefined;
  const effectiveMeta: HostMetadataSnapshot =
    Object.keys(botItemProjectsCache).length > 0
      ? { ...hostMetadataCache, itemProjectsByItemId: botItemProjectsCache }
      : hostMetadataCache;
  const activityBuckets = Number.isFinite(atMs) ? eventStore.activityBuckets(at) : undefined;
  const projected = project(rawEvents, links, sources, at, snapshotVersion, {
    metadata: mergeIgnoredProjectMetadata(effectiveMeta, eventStore),
    usageEvents,
    ...(activityBuckets !== undefined ? { activityBuckets } : {}),
  });
  const compact = {
    version: projected.version,
    generated_at: projected.generated_at,
    mode: projected.mode,
    as_of_seq: maxSeq,
    event_count: rawEvents.length,
    seats: projected.seats,
    nodes: projected.nodes.slice(0, 100),
    edges: projected.edges.slice(0, 100),
    sources: projected.sources,
    open_gaps: openGaps,
  };
  const saved = eventStore.saveBaseline({
    as_of_seq: maxSeq,
    generated_at: at,
    snapshot: compact as unknown as Record<string, unknown>,
  });
  return { ...saved, as_of_seq: maxSeq };
}

function maybeSaveBaseline(force = false) {
  if (!store) return;
  const ts = Date.now();
  if (!force && ts - lastBaselineAt < BASELINE_INTERVAL_MS) return;
  const maxSeq = store.seqBounds().maxSeq;
  if (maxSeq === null || maxSeq <= lastBaselineSeq) return;
  try {
    const saved = saveCompactBaseline(store, [...health.values()], version, now());
    if (saved.saved && saved.as_of_seq !== null) {
      lastBaselineAt = ts;
      lastBaselineSeq = saved.as_of_seq;
    }
  } catch {
    // Baseline errors must never abort collector ticks or shutdown heartbeat writes.
  }
}

function saveHeartbeat(force = false) {
  if (!store || (!force && Date.now() - lastHeartbeat < 30_000)) return;
  const t = now();
  const old = cp('collector');
  const result = store.append([], { ...old, last_success_at: t }, true);
  if (result.mode !== 'paused') lastHeartbeat = Date.now();
}

function clearHostMetadataCache() {
  if (liveRefreshTimer) {
    clearTimeout(liveRefreshTimer);
    liveRefreshTimer = null;
  }
  liveRefreshInFlight = false;
  liveRefreshQueued = false;
  fullRefreshInFlight = false;
  fullRefreshQueued = false;
  fullRefreshQueuedForcePublish = false;
  lastFullRefreshAt = 0;
  lastHostMetadataAt = 0;
  lastHostMetadataSig = '';
  lastUiHeartbeatAt = 0;
  hostMetadataCache = {};
  hostBaseMetadataFields = {};
  workspaceToProjectIdCache = new Map<string, string>();
  rawWorkspaceSeatCache = new Map<string, SeatId>();
  workspaceSeatsByWorkspaceIdCache = {};
  polledAgentsByWorkspace = new Map<string, LiveAgentRecord[]>();
  hasAnyLiveAgentsPoll = false;
  hasFullLiveCoverage = false;
  liveHostOverlay = new Map<string, LiveAgentRecord>();
  liveHostOverlayMeta = new Map<string, { rawWorkspaceIds: string[] }>();
  recentHostWorkspaceIds = new Set<string>();
  botItemProjectsCache = {};
  lastBotItemProjectsSig = '';
}

function isRawWorkspaceId(x: unknown): x is string {
  return typeof x === 'string' && x.length > 0 && x.length <= 1024 && !CONTROL_CHAR.test(x);
}

function extractWorkspaceProjectPrefix(rawId: unknown): string | null {
  if (typeof rawId !== 'string') return null;
  const sep = rawId.indexOf('::');
  if (sep <= 0) return null;
  const prefix = rawId.slice(0, sep);
  if (prefix.startsWith('folder:')) return null;
  return safeText(prefix);
}

function sortedEntries(map: Readonly<Record<string, string>> | undefined): [string, string][] {
  if (!map) return [];
  return Object.keys(map)
    .sort()
    .map(k => [k, map[k]]);
}

function canonicalLiveAgentEntries(
  agents: readonly LiveAgentRecord[] | undefined,
): (string | null)[][] {
  if (!agents || agents.length === 0) return [];
  return agents
    .map(r => [
      r.key,
      r.state,
      r.state_started_at ?? null,
      r.origin,
      r.session_id ?? null,
      r.terminal_id ?? null,
      r.pane_key ?? null,
      r.workspace_id ?? null,
      r.seat ?? null,
      r.task_title ?? null,
    ])
    .sort((a, b) => {
      for (let i = 0; i < a.length; i++) {
        const av = a[i] ?? '';
        const bv = b[i] ?? '';
        if (av < bv) return -1;
        if (av > bv) return 1;
      }
      return 0;
    });
}

function hostMetadataSignature(meta: HostMetadataSnapshot): string {
  return JSON.stringify([
    sortedEntries(meta.projectNamesById),
    sortedEntries(meta.projectNamesByWorkspaceId),
    sortedEntries(meta.liveTaskTitlesBySessionId),
    sortedEntries(meta.liveTaskTitlesByTerminalId),
    meta.ignoredProjectIds ?? [],
    meta.ignoredWorkspaceIds ?? [],
    meta.liveTruthAvailable === true,
    meta.liveTruthSource ?? null,
    meta.liveTruthGlobalCoverage === true,
    sortedEntries(meta.workspaceSeatsByWorkspaceId),
    canonicalLiveAgentEntries(meta.liveAgents),
  ]);
}

function buildUniqueCanonicalProjectByName(
  projectNamesById: Readonly<Record<string, string>> | undefined,
): Map<string, { projectId: string; projectName: string }> {
  const result = new Map<string, { projectId: string; projectName: string }>();
  if (!projectNamesById) return result;
  const groups = new Map<string, { projectId: string; projectName: string }[]>();
  for (const [pid, rawName] of Object.entries(projectNamesById)) {
    if (!pid || !SAFE_TEXT_RE.test(pid) || pid.includes('/') || pid.includes('\\')) continue;
    const clean = sanitizeProjectName(rawName);
    if (!clean) continue;
    const key = clean.toLowerCase();
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push({ projectId: pid, projectName: clean });
  }
  for (const [key, list] of groups) {
    const primary = list.filter(item => !item.projectId.startsWith('ws-'));
    if (primary.length === 1) {
      result.set(key, primary[0]);
    } else if (primary.length === 0 && list.length === 1) {
      result.set(key, list[0]);
    }
  }
  return result;
}

function isBotHomePath(rawPath: unknown): boolean {
  if (typeof rawPath !== 'string' || rawPath.length === 0) return false;
  if (BOT_HOME_PATH_RE.test(rawPath)) return true;
  const normalized = rawPath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return normalized === BOT_HOMES_ROOT || normalized.startsWith(`${BOT_HOMES_ROOT}/`);
}

function loadConfiguredBotDirNames(): Set<string> {
  const names = new Set<string>();
  const addMapKeys = (source: 'session_domain' | 'orchestration' | 'bot_items', key: string) => {
    try {
      const cfg = readConfig(source);
      const map = cfg?.[key];
      if (!isPlainObject(map)) return;
      for (const k of Object.keys(map)) {
        const lower = k.trim().toLowerCase();
        if (lower) names.add(lower);
      }
    } catch {
      // Missing or invalid profile config never blocks host metadata refresh.
    }
  };
  addMapKeys('session_domain', 'launchDirSeatMap');
  addMapKeys('orchestration', 'botSeatMap');
  addMapKeys('bot_items', 'botSeatMap');
  return names;
}

function loadConfiguredBotSeatMap(): Map<string, SeatId> {
  const resolved = new Map<string, SeatId>();
  const conflicts = new Set<string>();
  const addSeatEntries = (source: 'session_domain' | 'orchestration' | 'bot_items', key: string) => {
    try {
      const cfg = readConfig(source);
      const map = cfg?.[key];
      if (!isPlainObject(map)) return;
      for (const [rawKey, rawSeat] of Object.entries(map)) {
        if (typeof rawSeat !== 'string' || !SEAT_SET.has(rawSeat)) continue;
        const lower = rawKey.trim().toLowerCase();
        if (!lower || conflicts.has(lower)) continue;
        const prev = resolved.get(lower);
        if (prev && prev !== rawSeat) {
          resolved.delete(lower);
          conflicts.add(lower);
          continue;
        }
        resolved.set(lower, rawSeat as SeatId);
      }
    } catch {
      // Missing or invalid profile config never blocks live seat mapping.
    }
  };
  addSeatEntries('session_domain', 'launchDirSeatMap');
  addSeatEntries('orchestration', 'botSeatMap');
  addSeatEntries('bot_items', 'botSeatMap');
  return resolved;
}

function extractBotHomeDirName(rawPath: unknown): string | null {
  if (typeof rawPath !== 'string' || rawPath.length === 0) return null;
  const normalized = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const match = /(?:^|\/)\.orca\/bots\/([^/]+)$/i.exec(normalized);
  if (match) return match[1].trim().toLowerCase();
  if (normalized.toLowerCase().startsWith(`${BOT_HOMES_ROOT}/`)) {
    const rest = normalized.slice(BOT_HOMES_ROOT.length + 1);
    if (rest && !rest.includes('/')) return rest.trim().toLowerCase();
  }
  return null;
}

const LIVE_STATE_RANK: Readonly<Record<LiveAgentState, number>> = {
  working: 4,
  waiting: 3,
  blocked: 2,
  done: 1,
};

function canonicalLiveKey(record: LiveAgentRecord): string {
  const paneSid = extractStructuredSessionIdFromPaneKey(record.pane_key);
  const effSid = record.session_id ?? paneSid;
  if (effSid) return `session:${effSid}`;
  if (record.terminal_id) return `terminal:${record.terminal_id}`;
  if (record.pane_key) return `pane:${record.pane_key}`;
  return record.key;
}

function isNewerMergedLiveRecord(candidate: LiveAgentRecord, existing: LiveAgentRecord): boolean {
  const candObs = Date.parse(candidate.observed_at) || 0;
  const existObs = Date.parse(existing.observed_at) || 0;
  if (candObs !== existObs) return candObs > existObs;
  if (candidate.origin !== existing.origin) return candidate.origin === 'host_event';
  const candStart = Date.parse(candidate.state_started_at ?? '') || 0;
  const existStart = Date.parse(existing.state_started_at ?? '') || 0;
  if (candStart !== existStart) return candStart > existStart;
  return LIVE_STATE_RANK[candidate.state] > LIVE_STATE_RANK[existing.state];
}

function mergeLiveRecord(existing: LiveAgentRecord, incoming: LiveAgentRecord): LiveAgentRecord {
  const winner = isNewerMergedLiveRecord(incoming, existing) ? incoming : existing;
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

function findMatchingLiveRecordKeys(
  map: ReadonlyMap<string, LiveAgentRecord>,
  record: LiveAgentRecord,
): string[] {
  const matches = new Set<string>();
  const recPaneSid = extractStructuredSessionIdFromPaneKey(record.pane_key);
  const recEffSid = record.session_id ?? recPaneSid;
  const recCanon = canonicalLiveKey(record);
  if (map.has(record.key)) matches.add(record.key);
  if (map.has(recCanon)) matches.add(recCanon);
  for (const [k, existing] of map) {
    const exPaneSid = extractStructuredSessionIdFromPaneKey(existing.pane_key);
    const exEffSid = existing.session_id ?? exPaneSid;
    if (recEffSid && exEffSid === recEffSid) matches.add(k);
    if (record.session_id && exPaneSid === record.session_id) matches.add(k);
    if (recPaneSid && existing.session_id === recPaneSid) matches.add(k);
    if (record.terminal_id && existing.terminal_id === record.terminal_id) matches.add(k);
    if (record.pane_key && existing.pane_key === record.pane_key) matches.add(k);
  }
  return [...matches];
}

function upsertLiveRecord(map: Map<string, LiveAgentRecord>, record: LiveAgentRecord): LiveAgentRecord {
  const normalized: LiveAgentRecord = { ...record, key: canonicalLiveKey(record) };
  const matchKeys = findMatchingLiveRecordKeys(map, normalized);
  let merged = normalized;
  for (const k of matchKeys) {
    const existing = map.get(k);
    if (existing) {
      merged = mergeLiveRecord(existing, merged);
      map.delete(k);
    }
  }
  map.set(merged.key, merged);
  return merged;
}

function trackRecentHostWorkspace(rawWsId: string): void {
  if (recentHostWorkspaceIds.has(rawWsId)) {
    recentHostWorkspaceIds.delete(rawWsId);
  } else if (recentHostWorkspaceIds.size >= MAX_RECENT_HOST_WORKSPACES) {
    const oldest = recentHostWorkspaceIds.values().next().value;
    if (oldest !== undefined) recentHostWorkspaceIds.delete(oldest);
  }
  recentHostWorkspaceIds.add(rawWsId);
}

function isWorkspaceNotFoundError(err: unknown, depth = 0): boolean {
  if (depth > 3 || err === null || err === undefined) return false;
  if (typeof err === 'string') return WORKSPACE_NOT_FOUND_RE.test(err);
  if (typeof err !== 'object') return false;
  const obj = err as Record<string, unknown>;
  for (const key of ['message', 'code', 'error'] as const) {
    const val = obj[key];
    if (typeof val === 'string' && WORKSPACE_NOT_FOUND_RE.test(val)) return true;
  }
  return (
    isWorkspaceNotFoundError(obj.cause, depth + 1) ||
    isWorkspaceNotFoundError(obj.data, depth + 1) ||
    (isPlainObject(obj.error) && isWorkspaceNotFoundError(obj.error, depth + 1))
  );
}

function updateOverlayWorkspaceRef(
  key: string,
  entry: LiveAgentRecord,
  remainingRawIds: string[],
  dropEntryWsId: boolean,
): void {
  if (liveHostOverlayMeta.has(key)) {
    liveHostOverlayMeta.set(key, { rawWorkspaceIds: remainingRawIds });
  }
  if (!dropEntryWsId) return;
  const nextSafeWsId = remainingRawIds.map(id => safeText(id)).find((id): id is string => id !== null);
  if (nextSafeWsId) {
    liveHostOverlay.set(key, { ...entry, workspace_id: nextSafeWsId });
  } else {
    const { workspace_id: _removed, ...rest } = entry;
    liveHostOverlay.set(key, rest);
  }
}

function pruneRemovedWorkspaces(seenWorkspaceIds: ReadonlySet<string>, startedAtMs: number): void {
  for (const id of [...recentHostWorkspaceIds]) {
    if (!seenWorkspaceIds.has(id)) recentHostWorkspaceIds.delete(id);
  }
  for (const wsId of [...polledAgentsByWorkspace.keys()]) {
    if (wsId !== '__focused__' && !seenWorkspaceIds.has(wsId)) {
      polledAgentsByWorkspace.delete(wsId);
    }
  }
  for (const [key, entry] of [...liveHostOverlay.entries()]) {
    const entryObsMs = Date.parse(entry.observed_at);
    if (Number.isFinite(entryObsMs) && entryObsMs > startedAtMs) continue;
    const meta = liveHostOverlayMeta.get(key);
    const rawIds = meta?.rawWorkspaceIds ?? [];
    if (rawIds.length === 0 && !entry.workspace_id) continue;
    const remainingRawIds = rawIds.filter(id => seenWorkspaceIds.has(id));
    const entryWsAlive = Boolean(entry.workspace_id && seenWorkspaceIds.has(entry.workspace_id));
    if (remainingRawIds.length === 0 && !entryWsAlive) {
      liveHostOverlay.delete(key);
      liveHostOverlayMeta.delete(key);
    } else if (remainingRawIds.length !== rawIds.length || (entry.workspace_id && !entryWsAlive)) {
      updateOverlayWorkspaceRef(key, entry, remainingRawIds, Boolean(entry.workspace_id && !entryWsAlive));
    }
  }
}

function evictWorkspaceId(wsId: string, liveWorkspaceIds: ReadonlySet<string>): void {
  recentHostWorkspaceIds.delete(wsId);
  polledAgentsByWorkspace.delete(wsId);
  for (const [key, entry] of [...liveHostOverlay.entries()]) {
    const meta = liveHostOverlayMeta.get(key);
    const rawIds = meta?.rawWorkspaceIds ?? [];
    const matchedRaw = rawIds.includes(wsId);
    const matchedEntryWs = entry.workspace_id === wsId;
    if (!matchedRaw && !matchedEntryWs) continue;
    const remainingRawIds = rawIds.filter(id => id !== wsId);
    const hasKnownLiveWs =
      remainingRawIds.some(id => liveWorkspaceIds.has(id)) ||
      Boolean(!matchedEntryWs && entry.workspace_id && liveWorkspaceIds.has(entry.workspace_id));
    if (!hasKnownLiveWs) {
      liveHostOverlay.delete(key);
      liveHostOverlayMeta.delete(key);
    } else {
      updateOverlayWorkspaceRef(key, entry, remainingRawIds, matchedEntryWs);
    }
  }
}

function upsertLiveHostOverlay(record: LiveAgentRecord, rawWorkspaceIds: readonly string[] = []): void {
  const normalized: LiveAgentRecord = { ...record, key: canonicalLiveKey(record) };
  const matchKeys = findMatchingLiveRecordKeys(liveHostOverlay, normalized);
  let merged = normalized;
  const mergedWsIds = new Set<string>(rawWorkspaceIds);
  for (const k of matchKeys) {
    const existing = liveHostOverlay.get(k);
    if (existing) {
      merged = mergeLiveRecord(existing, merged);
      liveHostOverlay.delete(k);
    }
    const meta = liveHostOverlayMeta.get(k);
    if (meta) {
      for (const wsId of meta.rawWorkspaceIds) mergedWsIds.add(wsId);
      liveHostOverlayMeta.delete(k);
    }
  }
  if (liveHostOverlay.size >= MAX_LIVE_HOST_OVERLAY) {
    const oldest = liveHostOverlay.keys().next().value;
    if (oldest !== undefined) {
      liveHostOverlay.delete(oldest);
      liveHostOverlayMeta.delete(oldest);
    }
  }
  liveHostOverlay.set(merged.key, merged);
  liveHostOverlayMeta.set(merged.key, { rawWorkspaceIds: [...mergedWsIds] });
}

function ingestAgentsListResponse(
  raw: unknown,
  context: {
    workspaceId: string | null;
    observedAt: string;
    rawWorkspaceSeatMap: ReadonlyMap<string, SeatId>;
    polledAgentsMap: Map<string, LiveAgentRecord>;
    liveTaskTitlesBySessionId: Record<string, string>;
    liveTaskTitlesByTerminalId: Record<string, string>;
    matchedSessionIds?: Set<string>;
    matchedTerminalIds?: Set<string>;
    matchedPaneKeys?: Set<string>;
  },
): void {
  if (!isPlainObject(raw) || !Array.isArray(raw.agents)) return;
  const rawWsId = context.workspaceId;
  const safeWsId = rawWsId ? safeText(rawWsId) : null;
  const wsSeat = rawWsId ? (context.rawWorkspaceSeatMap.get(rawWsId) ?? null) : null;
  let idx = 0;
  for (const agent of raw.agents) {
    const agentIdx = idx++;
    if (!isPlainObject(agent)) continue;
    const taskObj = isPlainObject(agent.task) ? agent.task : null;
    const liveTitle =
      sanitizeDisplayText(taskObj?.title) ?? sanitizeDisplayText(agent.title);
    const sessionId = safeText(agent.sessionId);
    const terminalId = safeText(agent.terminalId);
    const paneKey = safeText(agent.paneKey);
    const structuredPaneSessionId = extractStructuredSessionIdFromPaneKey(paneKey);
    const effectiveSessionId = sessionId ?? structuredPaneSessionId;
    if (liveTitle) {
      if (sessionId) context.liveTaskTitlesBySessionId[sessionId] = liveTitle;
      if (structuredPaneSessionId && structuredPaneSessionId !== sessionId) {
        context.liveTaskTitlesBySessionId[structuredPaneSessionId] = liveTitle;
      }
      if (terminalId) context.liveTaskTitlesByTerminalId[terminalId] = liveTitle;
    }
    if (sessionId) context.matchedSessionIds?.add(sessionId);
    if (structuredPaneSessionId) context.matchedSessionIds?.add(structuredPaneSessionId);
    if (terminalId) context.matchedTerminalIds?.add(terminalId);
    if (paneKey) context.matchedPaneKeys?.add(paneKey);
    const rawState = typeof agent.state === 'string' ? agent.state : '';
    if (!LIVE_AGENT_STATE_SET.has(rawState)) continue;
    const state = rawState as LiveAgentState;
    const rawStarted = agent.stateStartedAt;
    const stateStartedAt =
      typeof rawStarted === 'number' &&
      Number.isFinite(rawStarted) &&
      rawStarted >= 0 &&
      rawStarted <= MAX_SAFE_EPOCH_MS
        ? new Date(rawStarted).toISOString()
        : null;
    const key = effectiveSessionId
      ? `session:${effectiveSessionId}`
      : terminalId
        ? `terminal:${terminalId}`
        : paneKey
          ? `pane:${paneKey}`
          : `ws:${safeWsId ?? 'focused'}:idx:${agentIdx}`;
    const record: LiveAgentRecord = {
      key,
      state,
      state_started_at: stateStartedAt,
      observed_at: context.observedAt,
      origin: 'live_agents',
    };
    if (effectiveSessionId) record.session_id = effectiveSessionId;
    if (terminalId) record.terminal_id = terminalId;
    if (paneKey) record.pane_key = paneKey;
    if (safeWsId) record.workspace_id = safeWsId;
    if (wsSeat) record.seat = wsSeat;
    if (liveTitle) record.task_title = liveTitle;
    upsertLiveRecord(context.polledAgentsMap, record);
  }
}

function composeHostMetadata(): { meta: HostMetadataSnapshot; changed: boolean } {
  const mergedLiveMap = new Map<string, LiveAgentRecord>();
  for (const records of polledAgentsByWorkspace.values()) {
    for (const polled of records) {
      upsertLiveRecord(mergedLiveMap, polled);
    }
  }
  for (const overlay of liveHostOverlay.values()) {
    upsertLiveRecord(mergedLiveMap, overlay);
  }
  const mergedLiveAgents = [...mergedLiveMap.values()];

  const liveTitlesBySession: Record<string, string> = {
    ...(hostBaseMetadataFields.liveTaskTitlesBySessionId ?? {}),
  };
  const liveTitlesByTerminal: Record<string, string> = {
    ...(hostBaseMetadataFields.liveTaskTitlesByTerminalId ?? {}),
  };
  for (const rec of mergedLiveAgents) {
    if (!rec.task_title) continue;
    if (rec.session_id) liveTitlesBySession[rec.session_id] = rec.task_title;
    const paneSid = extractStructuredSessionIdFromPaneKey(rec.pane_key);
    if (paneSid) liveTitlesBySession[paneSid] = rec.task_title;
    if (rec.terminal_id) liveTitlesByTerminal[rec.terminal_id] = rec.task_title;
  }

  const nextMeta: HostMetadataSnapshot = {};
  if (hostBaseMetadataFields.projectNamesById) {
    nextMeta.projectNamesById = hostBaseMetadataFields.projectNamesById;
  }
  if (hostBaseMetadataFields.projectNamesByWorkspaceId) {
    nextMeta.projectNamesByWorkspaceId = hostBaseMetadataFields.projectNamesByWorkspaceId;
  }
  if (Object.keys(liveTitlesBySession).length > 0) {
    nextMeta.liveTaskTitlesBySessionId = liveTitlesBySession;
  }
  if (Object.keys(liveTitlesByTerminal).length > 0) {
    nextMeta.liveTaskTitlesByTerminalId = liveTitlesByTerminal;
  }
  if (hostBaseMetadataFields.ignoredProjectIds) {
    nextMeta.ignoredProjectIds = hostBaseMetadataFields.ignoredProjectIds;
  }
  if (hostBaseMetadataFields.ignoredWorkspaceIds) {
    nextMeta.ignoredWorkspaceIds = hostBaseMetadataFields.ignoredWorkspaceIds;
  }
  if (Object.keys(workspaceSeatsByWorkspaceIdCache).length > 0) {
    nextMeta.workspaceSeatsByWorkspaceId = workspaceSeatsByWorkspaceIdCache;
  }
  const liveTruthAvailable = hasAnyLiveAgentsPoll || liveHostOverlay.size > 0;
  if (liveTruthAvailable) {
    nextMeta.liveTruthAvailable = true;
    const liveTruthSource: LiveTruthOrigin = hasFullLiveCoverage
      ? 'live_agents'
      : liveHostOverlay.size > 0
        ? 'host_event'
        : 'live_agents';
    nextMeta.liveTruthSource = liveTruthSource;
    nextMeta.liveTruthGlobalCoverage = hasFullLiveCoverage;
    nextMeta.liveAgents = mergedLiveAgents;
  }

  const nextSig = hostMetadataSignature(nextMeta);
  const changed = nextSig !== lastHostMetadataSig;
  nextMeta.capturedAt = now();
  hostMetadataCache = nextMeta;
  lastHostMetadataSig = nextSig;
  return { meta: nextMeta, changed };
}

function scheduleFastLiveRefresh(orca: Host, delayMs = LIVE_REFRESH_DEBOUNCE_MS): void {
  if (stopping || !orca.host.has('agents.list')) return;
  if (liveRefreshInFlight) {
    liveRefreshQueued = true;
    return;
  }
  if (liveRefreshTimer) clearTimeout(liveRefreshTimer);
  liveRefreshTimer = setTimeout(() => {
    liveRefreshTimer = null;
    if (stopping) return;
    liveRefreshInFlight = true;
    void refreshHostMetadata(orca, true)
      .then(changed => {
        if (!stopping && changed) publish(orca);
      })
      .catch(() => {})
      .finally(() => {
        liveRefreshInFlight = false;
        if (liveRefreshQueued && !stopping) {
          liveRefreshQueued = false;
          scheduleFastLiveRefresh(orca, 0);
        }
      });
  }, Math.max(0, delayMs));
}

function isBotHomeFolderName(name: string, configuredBotNames: ReadonlySet<string>): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower) return false;
  if (configuredBotNames.has(lower)) return true;
  for (const key of configuredBotNames) {
    if (lower.startsWith(`${key}-`) || lower.startsWith(`${key}_`)) return true;
  }
  return false;
}

function isBotHomeEntry(
  entry: Record<string, unknown>,
  configuredBotNames: ReadonlySet<string>,
): boolean {
  if (isBotHomePath(entry.path ?? entry.rootPath ?? entry.directory)) return true;
  const isFolder =
    entry.kind === 'folder' || (typeof entry.id === 'string' && entry.id.startsWith('folder:'));
  if (!isFolder || configuredBotNames.size === 0) return false;
  if (typeof entry.name === 'string' && isBotHomeFolderName(entry.name, configuredBotNames)) {
    return true;
  }
  if (typeof entry.project === 'string' && isBotHomeFolderName(entry.project, configuredBotNames)) {
    return true;
  }
  return false;
}

function recordAgentsIntoMap(
  raw: unknown,
  liveTaskTitlesBySessionId: Record<string, string>,
  liveTaskTitlesByTerminalId: Record<string, string>,
): void {
  if (!isPlainObject(raw) || !Array.isArray(raw.agents)) return;
  for (const agent of raw.agents) {
    if (!isPlainObject(agent)) continue;
    const taskObj = isPlainObject(agent.task) ? agent.task : null;
    const liveTitle =
      sanitizeDisplayText(taskObj?.title) ?? sanitizeDisplayText(agent.title);
    if (!liveTitle) continue;
    const sessionId = safeText(agent.sessionId);
    const terminalId = safeText(agent.terminalId);
    if (sessionId) liveTaskTitlesBySessionId[sessionId] = liveTitle;
    if (terminalId) liveTaskTitlesByTerminalId[terminalId] = liveTitle;
  }
}

function crossMapProfileProjectNames(
  source: 'orchestration' | 'session_domain',
  mapKey: 'worktreeProjectMap' | 'workspaceProjectMap',
  projectNamesById: Record<string, string>,
  projectNamesByWorkspaceId: Record<string, string>,
  botHomeProjectIds: Set<string>,
  botHomeWorkspaceIds: ReadonlySet<string>,
  botHomeRawWorkspaceIds: ReadonlySet<string>,
): void {
  try {
    const cfg = readConfig(source);
    const rawMap = cfg?.[mapKey];
    if (!isPlainObject(rawMap)) return;
    for (const [wsOrWorktreeId, logicalProjectId] of Object.entries(rawMap)) {
      if (typeof logicalProjectId !== 'string' || !SAFE_TEXT_RE.test(logicalProjectId)) continue;
      const prefix = wsOrWorktreeId.includes('::')
        ? wsOrWorktreeId.slice(0, wsOrWorktreeId.indexOf('::'))
        : null;
      if (
        botHomeRawWorkspaceIds.has(wsOrWorktreeId) ||
        botHomeWorkspaceIds.has(wsOrWorktreeId) ||
        (prefix !== null &&
          (botHomeRawWorkspaceIds.has(prefix) ||
            botHomeWorkspaceIds.has(prefix) ||
            botHomeProjectIds.has(prefix)))
      ) {
        botHomeProjectIds.add(logicalProjectId);
        continue;
      }
      const candidate =
        projectNamesByWorkspaceId[wsOrWorktreeId] ??
        (prefix !== null
          ? (projectNamesById[prefix] ?? projectNamesByWorkspaceId[prefix])
          : undefined);
      if (candidate) {
        if (!Object.prototype.hasOwnProperty.call(projectNamesById, logicalProjectId)) {
          projectNamesById[logicalProjectId] = candidate;
        }
        if (
          prefix !== null &&
          !prefix.startsWith('folder:') &&
          SAFE_TEXT_RE.test(prefix) &&
          !botHomeProjectIds.has(prefix) &&
          !Object.prototype.hasOwnProperty.call(projectNamesById, prefix)
        ) {
          projectNamesById[prefix] = candidate;
        }
      }
    }
  } catch {
    // Missing or invalid profile config never blocks host metadata refresh.
  }
}

async function refreshHostMetadata(orca: Host, force = false): Promise<boolean> {
  if (stopping) return false;
  const ts = Date.now();
  const isUiActive = activity === 'active' || ts - lastUiHeartbeatAt <= 15_000;
  const refreshIntervalMs = isUiActive ? HOST_METADATA_ACTIVE_REFRESH_MS : HOST_METADATA_REFRESH_MS;
  if (!force && lastHostMetadataAt > 0 && ts - lastHostMetadataAt < refreshIntervalMs) {
    return false;
  }
  const hasProjectList = orca.host.has('project.list');
  const hasWorkspaceList = orca.host.has('workspace.list');
  const hasAgentsList = orca.host.has('agents.list');
  if (!hasProjectList && !hasWorkspaceList && !hasAgentsList) {
    lastHostMetadataAt = ts;
    return false;
  }
  lastHostMetadataAt = ts;

  const projectNamesById: Record<string, string> = {};
  const projectNamesByWorkspaceId: Record<string, string> = {};
  const liveTaskTitlesBySessionId: Record<string, string> = {};
  const liveTaskTitlesByTerminalId: Record<string, string> = {};
  const botHomeProjectIds = new Set<string>();
  const botHomeWorkspaceIds = new Set<string>();
  const botHomeRawWorkspaceIds = new Set<string>();
  const configuredBotNames = loadConfiguredBotDirNames();
  const configuredBotSeatMap = loadConfiguredBotSeatMap();
  const wsToProjId = new Map<string, string>();
  const nextRawWsSeatMap = new Map<string, SeatId>();
  const nextSafeWsSeatMap: Record<string, SeatId> = {};
  const workspaceIds: string[] = [];

  if (hasProjectList) {
    try {
      const raw = await orca.host.call('project.list', toStrictJsonValue({}));
      if (stopping) return false;
      if (isPlainObject(raw) && Array.isArray(raw.projects)) {
        for (const proj of raw.projects) {
          if (!isPlainObject(proj)) continue;
          const id = safeText(proj.id);
          if (isBotHomeEntry(proj, configuredBotNames)) {
            if (id) botHomeProjectIds.add(id);
            continue;
          }
          const name = sanitizeProjectName(proj.name);
          if (id && name) projectNamesById[id] = name;
        }
      }
    } catch {
      if (stopping) return false;
    }
  }

  let workspaceListSucceeded = false;
  let workspaceListTruncated = false;
  let droppedWorkspaceCount = 0;
  const seenWorkspaceIds = new Set<string>();
  let workspaceListStartedMs = ts;

  if (hasWorkspaceList) {
    if (stopping) return false;
    try {
      workspaceListStartedMs = Date.now();
      const supportsStatus = orca.api.major > 1 || (orca.api.major === 1 && orca.api.minor >= 7);
      let raw: unknown;
      if (supportsStatus) {
        try {
          raw = await orca.host.call('workspace.list', toStrictJsonValue({ includeStatus: true }));
        } catch {
          if (stopping) return false;
          raw = await orca.host.call('workspace.list', toStrictJsonValue({ includeStatus: false }));
        }
      } else {
        raw = await orca.host.call('workspace.list', toStrictJsonValue({ includeStatus: false }));
      }
      if (stopping) return false;
      if (isPlainObject(raw) && Array.isArray(raw.workspaces)) {
        workspaceListSucceeded = true;
        workspaceListTruncated = raw.truncated === true;
        const botHomeWorkspaceIdsList: string[] = [];
        const activeWorkspaceEntries: { id: string; lastActivityAt: number }[] = [];
        const otherWorkspaceEntries: { id: string; lastActivityAt: number }[] = [];
        for (const ws of raw.workspaces) {
          if (!isPlainObject(ws)) continue;
          const rawWsId = isRawWorkspaceId(ws.id) ? ws.id : null;
          const safeWsId = safeText(ws.id);
          const projId = safeText(ws.projectId) ?? extractWorkspaceProjectPrefix(rawWsId);
          const wsPath = ws.path ?? ws.rootPath ?? ws.directory;
          const isBotHome = Boolean(
            (projId && botHomeProjectIds.has(projId)) || isBotHomeEntry(ws, configuredBotNames),
          );
          const statusObj = isPlainObject(ws.status) ? ws.status : null;
          const statusState = typeof statusObj?.state === 'string' ? statusObj.state : '';
          const terminalCount =
            typeof statusObj?.terminalCount === 'number' && Number.isFinite(statusObj.terminalCount)
              ? statusObj.terminalCount
              : 0;
          const lastActivityAt =
            typeof statusObj?.lastActivityAt === 'number' && Number.isFinite(statusObj.lastActivityAt)
              ? statusObj.lastActivityAt
              : 0;
          const isActive =
            statusState === 'working' ||
            statusState === 'permission' ||
            statusState === 'active' ||
            terminalCount > 0 ||
            ws.active === true ||
            ws.isActive === true ||
            ws.isCurrent === true ||
            ws.open === true;

          if (rawWsId && !seenWorkspaceIds.has(rawWsId)) {
            seenWorkspaceIds.add(rawWsId);
            if (isBotHome) {
              botHomeWorkspaceIdsList.push(rawWsId);
            } else if (isActive) {
              activeWorkspaceEntries.push({ id: rawWsId, lastActivityAt });
            } else {
              otherWorkspaceEntries.push({ id: rawWsId, lastActivityAt });
            }
          }
          if (isBotHome) {
            if (rawWsId) botHomeRawWorkspaceIds.add(rawWsId);
            if (safeWsId) botHomeWorkspaceIds.add(safeWsId);
            if (projId) botHomeProjectIds.add(projId);
            if (isBotHomePath(wsPath)) {
              const dirName = extractBotHomeDirName(wsPath);
              const mappedSeat = dirName ? configuredBotSeatMap.get(dirName) : undefined;
              if (mappedSeat) {
                if (rawWsId) nextRawWsSeatMap.set(rawWsId, mappedSeat);
                if (safeWsId) nextSafeWsSeatMap[safeWsId] = mappedSeat;
              }
            }
            continue;
          }
          const wsProjectName = sanitizeProjectName(ws.project);
          const wsName = sanitizeProjectName(ws.name);
          if (rawWsId && projId) wsToProjId.set(rawWsId, projId);
          if (safeWsId && projId) wsToProjId.set(safeWsId, projId);
          const resolvedName =
            (projId && Object.prototype.hasOwnProperty.call(projectNamesById, projId)
              ? projectNamesById[projId]
              : null) ??
            wsProjectName ??
            wsName;
          if (safeWsId && resolvedName) projectNamesByWorkspaceId[safeWsId] = resolvedName;
          if (projId && resolvedName && !Object.prototype.hasOwnProperty.call(projectNamesById, projId)) {
            projectNamesById[projId] = resolvedName;
          }
        }
        activeWorkspaceEntries.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
        otherWorkspaceEntries.sort((a, b) => b.lastActivityAt - a.lastActivityAt);

        const pushUnique = (id: string, limit: number) => {
          if (workspaceIds.length >= limit || workspaceIds.includes(id)) return;
          workspaceIds.push(id);
        };
        for (const id of botHomeWorkspaceIdsList) pushUnique(id, HARD_MAX_AGENT_WORKSPACES);
        for (const entry of activeWorkspaceEntries) pushUnique(entry.id, HARD_MAX_AGENT_WORKSPACES);
        for (const entry of otherWorkspaceEntries) pushUnique(entry.id, MAX_AGENT_WORKSPACES);
      }
    } catch {
      if (stopping) return false;
    }
  }

  const authoritativeWorkspaceList = workspaceListSucceeded && !workspaceListTruncated;
  if (authoritativeWorkspaceList) {
    pruneRemovedWorkspaces(seenWorkspaceIds, workspaceListStartedMs);
  }

  // Include recently observed host workspaces unless authoritative workspace.list confirms removal.
  for (const id of recentHostWorkspaceIds) {
    if (workspaceIds.length >= HARD_MAX_AGENT_WORKSPACES) break;
    if (authoritativeWorkspaceList && !seenWorkspaceIds.has(id)) continue;
    if (!workspaceIds.includes(id)) workspaceIds.push(id);
  }
  if (workspaceListSucceeded) {
    let includedFromList = 0;
    for (const id of workspaceIds) {
      if (seenWorkspaceIds.has(id)) includedFromList++;
    }
    droppedWorkspaceCount = Math.max(0, seenWorkspaceIds.size - includedFromList);
  }

  crossMapProfileProjectNames(
    'orchestration',
    'worktreeProjectMap',
    projectNamesById,
    projectNamesByWorkspaceId,
    botHomeProjectIds,
    botHomeWorkspaceIds,
    botHomeRawWorkspaceIds,
  );
  crossMapProfileProjectNames(
    'session_domain',
    'workspaceProjectMap',
    projectNamesById,
    projectNamesByWorkspaceId,
    botHomeProjectIds,
    botHomeWorkspaceIds,
    botHomeRawWorkspaceIds,
  );

  for (const pid of botHomeProjectIds) delete projectNamesById[pid];
  for (const wid of botHomeWorkspaceIds) delete projectNamesByWorkspaceId[wid];

  const supportsWorkspaceAgents =
    orca.api.major > 1 || (orca.api.major === 1 && orca.api.minor >= 10);
  let focusedPollSucceeded = false;
  const succeededWorkspaceIds = new Set<string>();
  const failedWorkspaceIds = new Set<string>();
  const notFoundWorkspaceIds = new Set<string>();
  const freshByWorkspace = new Map<string, LiveAgentRecord[]>();
  const freshMatchedSessionIds = new Set<string>();
  const freshMatchedTerminalIds = new Set<string>();
  const freshMatchedPaneKeys = new Set<string>();
  const pollStartedAt = now();

  if (hasAgentsList) {
    if (stopping) return false;
    try {
      const raw = await orca.host.call('agents.list', toStrictJsonValue({}));
      if (stopping) return false;
      focusedPollSucceeded = true;
      const focusedMap = new Map<string, LiveAgentRecord>();
      ingestAgentsListResponse(raw, {
        workspaceId: null,
        observedAt: pollStartedAt,
        rawWorkspaceSeatMap: nextRawWsSeatMap,
        polledAgentsMap: focusedMap,
        liveTaskTitlesBySessionId,
        liveTaskTitlesByTerminalId,
        matchedSessionIds: freshMatchedSessionIds,
        matchedTerminalIds: freshMatchedTerminalIds,
        matchedPaneKeys: freshMatchedPaneKeys,
      });
      freshByWorkspace.set('__focused__', [...focusedMap.values()]);
    } catch {
      if (stopping) return false;
    }

    if (supportsWorkspaceAgents && workspaceIds.length > 0) {
      for (let i = 0; i < workspaceIds.length; i += AGENTS_LIST_BATCH_SIZE) {
        if (stopping) return false;
        const batch = workspaceIds.slice(i, i + AGENTS_LIST_BATCH_SIZE);
        const results = await Promise.all(
          batch.map(async wsId => {
            try {
              const raw = await orca.host.call('agents.list', toStrictJsonValue({ workspaceId: wsId }));
              return { wsId, ok: true as const, raw };
            } catch (err) {
              return {
                wsId,
                ok: false as const,
                raw: null,
                notFound: isWorkspaceNotFoundError(err),
              };
            }
          }),
        );
        if (stopping) return false;
        for (const res of results) {
          if (!res.ok) {
            if (res.notFound) {
              notFoundWorkspaceIds.add(res.wsId);
            } else {
              failedWorkspaceIds.add(res.wsId);
            }
            continue;
          }
          succeededWorkspaceIds.add(res.wsId);
          const wsMap = new Map<string, LiveAgentRecord>();
          ingestAgentsListResponse(res.raw, {
            workspaceId: res.wsId,
            observedAt: pollStartedAt,
            rawWorkspaceSeatMap: nextRawWsSeatMap,
            polledAgentsMap: wsMap,
            liveTaskTitlesBySessionId,
            liveTaskTitlesByTerminalId,
            matchedSessionIds: freshMatchedSessionIds,
            matchedTerminalIds: freshMatchedTerminalIds,
            matchedPaneKeys: freshMatchedPaneKeys,
          });
          freshByWorkspace.set(res.wsId, [...wsMap.values()]);
        }
      }
      if (notFoundWorkspaceIds.size > 0) {
        for (const wsId of notFoundWorkspaceIds) seenWorkspaceIds.delete(wsId);
        const liveWorkspaceIds = new Set<string>([...seenWorkspaceIds, ...succeededWorkspaceIds]);
        for (const wsId of notFoundWorkspaceIds) {
          evictWorkspaceId(wsId, liveWorkspaceIds);
        }
      }
    }
  }

  if (stopping) return false;
  const nextBase: typeof hostBaseMetadataFields = {};
  if (Object.keys(projectNamesById).length > 0) nextBase.projectNamesById = projectNamesById;
  if (Object.keys(projectNamesByWorkspaceId).length > 0) {
    nextBase.projectNamesByWorkspaceId = projectNamesByWorkspaceId;
  }
  if (Object.keys(liveTaskTitlesBySessionId).length > 0) {
    nextBase.liveTaskTitlesBySessionId = liveTaskTitlesBySessionId;
  }
  if (Object.keys(liveTaskTitlesByTerminalId).length > 0) {
    nextBase.liveTaskTitlesByTerminalId = liveTaskTitlesByTerminalId;
  }
  if (botHomeProjectIds.size > 0) {
    nextBase.ignoredProjectIds = [...botHomeProjectIds].sort();
  }
  if (botHomeWorkspaceIds.size > 0) {
    const safeIgnored = [...botHomeWorkspaceIds].filter(id => safeText(id) !== null).sort();
    if (safeIgnored.length > 0) {
      nextBase.ignoredWorkspaceIds = safeIgnored;
    }
  }

  hostBaseMetadataFields = nextBase;
  workspaceToProjectIdCache = wsToProjId;
  rawWorkspaceSeatCache = nextRawWsSeatMap;
  workspaceSeatsByWorkspaceIdCache = nextSafeWsSeatMap;

  const anyPollSucceeded = focusedPollSucceeded || succeededWorkspaceIds.size > 0;
  if (anyPollSucceeded) {
    hasAnyLiveAgentsPoll = true;
    const fullCoverageThisPoll =
      hasWorkspaceList &&
      workspaceListSucceeded &&
      !workspaceListTruncated &&
      droppedWorkspaceCount === 0 &&
      supportsWorkspaceAgents &&
      failedWorkspaceIds.size === 0 &&
      (workspaceIds.length > 0 || focusedPollSucceeded);

    const pollStartedMs = Date.parse(pollStartedAt);
    if (fullCoverageThisPoll) {
      polledAgentsByWorkspace = freshByWorkspace;
      hasFullLiveCoverage = true;
      for (const [key, entry] of [...liveHostOverlay.entries()]) {
        const entryObsMs = Date.parse(entry.observed_at);
        if (Number.isFinite(entryObsMs) && Number.isFinite(pollStartedMs) && entryObsMs <= pollStartedMs) {
          liveHostOverlay.delete(key);
          liveHostOverlayMeta.delete(key);
        }
      }
    } else {
      hasFullLiveCoverage = false;
      if (focusedPollSucceeded && freshByWorkspace.has('__focused__')) {
        polledAgentsByWorkspace.set('__focused__', freshByWorkspace.get('__focused__')!);
      }
      for (const wsId of succeededWorkspaceIds) {
        if (freshByWorkspace.has(wsId)) {
          polledAgentsByWorkspace.set(wsId, freshByWorkspace.get(wsId)!);
        }
      }
      for (const [key, entry] of [...liveHostOverlay.entries()]) {
        const entryObsMs = Date.parse(entry.observed_at);
        if (!Number.isFinite(entryObsMs) || !Number.isFinite(pollStartedMs) || entryObsMs > pollStartedMs) {
          continue;
        }
        const metaWsIds = liveHostOverlayMeta.get(key)?.rawWorkspaceIds ?? [];
        const wsCandidates = metaWsIds.length > 0 ? metaWsIds : (entry.workspace_id ? [entry.workspace_id] : []);
        const coveredBySucceededWs =
          wsCandidates.length > 0 &&
          wsCandidates.some(id => succeededWorkspaceIds.has(id)) &&
          wsCandidates.every(id => !failedWorkspaceIds.has(id));
        const paneSid = extractStructuredSessionIdFromPaneKey(entry.pane_key);
        const directlyReturned = Boolean(
          (entry.session_id && freshMatchedSessionIds.has(entry.session_id)) ||
            (paneSid && freshMatchedSessionIds.has(paneSid)) ||
            (entry.terminal_id && freshMatchedTerminalIds.has(entry.terminal_id)) ||
            (entry.pane_key && freshMatchedPaneKeys.has(entry.pane_key)),
        );
        if (coveredBySucceededWs || directlyReturned) {
          liveHostOverlay.delete(key);
          liveHostOverlayMeta.delete(key);
        }
      }
    }
  }

  const { changed } = composeHostMetadata();
  return changed;
}

function recordHostEvent(orca: Host, p: Record<string, unknown>) {
  if (!store) return;
  const observedAt = now();
  const result = recordHostStatusEvent(store, hostActivity, health, p, {
    observedAt,
    workspaceProjectMap: workspaceToProjectIdCache,
  });
  activity = result.activity;

  let overlayChanged = false;
  const extracted = extractLiveAgentFromHostEvent(p, {
    observedAt,
    workspaceSeatMap: rawWorkspaceSeatCache,
  });
  if (extracted) {
    const preferredWsId = isRawWorkspaceId(p.workspaceListId)
      ? p.workspaceListId
      : isRawWorkspaceId(p.workspaceId)
        ? p.workspaceId
        : null;
    if (preferredWsId) {
      trackRecentHostWorkspace(preferredWsId);
    }
    upsertLiveHostOverlay(extracted.record, extracted.rawWorkspaceIds);
    overlayChanged = composeHostMetadata().changed;
  }

  if (result.inserted || overlayChanged) publish(orca);
  if (result.recorded && orca.host.has('agents.list')) {
    scheduleFastLiveRefresh(orca);
  }
}

function isValidConfigPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 1024 &&
    !CONTROL_CHAR.test(value) &&
    path.isAbsolute(value)
  );
}

function validateSeatMap(value: unknown): void {
  if (!isPlainObject(value)) throw new Error('映射配置无效');
  const entries = Object.entries(value);
  if (entries.length > MAX_MAP_ENTRIES) throw new Error('映射配置无效');
  for (const [k, v] of entries) {
    if (!SAFE_TEXT_RE.test(k) || typeof v !== 'string' || !SEAT_SET.has(v)) {
      throw new Error('映射配置无效');
    }
  }
}

function validateProjectMap(value: unknown): void {
  if (!isPlainObject(value)) throw new Error('映射配置无效');
  const entries = Object.entries(value);
  if (entries.length > MAX_MAP_ENTRIES) throw new Error('映射配置无效');
  for (const [k, v] of entries) {
    if (
      k.length === 0 ||
      k.length > 512 ||
      CONTROL_CHAR.test(k) ||
      typeof v !== 'string' ||
      !SAFE_TEXT_RE.test(v) ||
      v.includes('/') ||
      v.includes('\\')
    ) {
      throw new Error('映射配置无效');
    }
  }
}

function validateTablesList(value: unknown, allowed: Set<string>): void {
  if (!Array.isArray(value) || value.length === 0 || value.length > allowed.size) {
    throw new Error('映射表配置无效');
  }
  for (const t of value) {
    if (typeof t !== 'string' || !allowed.has(t)) {
      throw new Error('映射表配置无效');
    }
  }
}

function readConfig(name: SourceName): Record<string, unknown> | null {
  if (existsSync(privateDir) && lstatSync(privateDir).isSymbolicLink()) {
    throw new Error('私有目录不能是符号链接');
  }
  const file = join(privateDir, `${name}-profile.json`);
  if (!existsSync(file)) return null;
  if (lstatSync(file).isSymbolicLink()) throw new Error('映射配置不能是符号链接');
  const raw = readFileSync(file, 'utf8');
  if (Buffer.byteLength(raw) > MAX_PROFILE_BYTES) throw new Error('映射配置过大');
  const value = JSON.parse(raw) as Record<string, unknown>;
  if (!isPlainObject(value)) throw new Error('映射配置无效');
  if (typeof value.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(value.fingerprint)) {
    throw new Error('映射指纹无效');
  }
  for (const [key, v] of Object.entries(value)) {
    if (key.endsWith('Column') || key === 'table') {
      if (typeof v !== 'string') throw new Error('映射字段无效');
      safeIdentifier(v);
    }
  }
  if (value.mode !== undefined) {
    if (name === 'orchestration' || name === 'bot_items' || name === 'session_domain') {
      if (value.mode !== 'orca_v1') throw new Error('映射模式无效');
    } else if (value.mode !== 'protobuf_v1') {
      throw new Error('映射模式无效');
    }
  }
  if (value.tables !== undefined) {
    if (name === 'orchestration') validateTablesList(value.tables, ORCH_TABLE_SET);
    else if (name === 'bot_items') validateTablesList(value.tables, BOT_ITEMS_TABLE_SET);
    else if (name === 'session_domain') validateTablesList(value.tables, SDOM_TABLE_SET);
    else throw new Error('映射表配置无效');
  }
  if (value.botSeatMap !== undefined) validateSeatMap(value.botSeatMap);
  if (value.launchDirSeatMap !== undefined) validateSeatMap(value.launchDirSeatMap);
  if (value.corroboratedSessionSeats !== undefined) validateSeatMap(value.corroboratedSessionSeats);
  if (value.worktreeProjectMap !== undefined) validateProjectMap(value.worktreeProjectMap);
  if (value.workspaceProjectMap !== undefined) validateProjectMap(value.workspaceProjectMap);
  if (value.dispatchProjectMap !== undefined) validateProjectMap(value.dispatchProjectMap);
  if (value.file !== undefined && !isValidConfigPath(value.file)) {
    throw new Error('映射路径无效');
  }
  if (value.allowedRoot !== undefined && !isValidConfigPath(value.allowedRoot)) {
    throw new Error('映射路径无效');
  }
  if (value.acpSessionsRoot !== undefined && !isValidConfigPath(value.acpSessionsRoot)) {
    throw new Error('映射路径无效');
  }
  if (value.sessionId !== undefined && !safeText(value.sessionId)) {
    throw new Error('映射会话无效');
  }
  if (value.sessionIds !== undefined) {
    if (
      !Array.isArray(value.sessionIds) ||
      value.sessionIds.length > MAX_MAP_ENTRIES ||
      !value.sessionIds.every(s => safeText(s) !== null)
    ) {
      throw new Error('映射会话无效');
    }
  }
  if (value.allowedRoots !== undefined) {
    if (
      !Array.isArray(value.allowedRoots) ||
      value.allowedRoots.length > 16 ||
      !value.allowedRoots.every(isValidConfigPath)
    ) {
      throw new Error('映射路径无效');
    }
  }
  return value;
}

function profileAllowedRoots(cfg: Record<string, unknown>): string[] | undefined {
  if (cfg.allowedRoot === undefined && cfg.allowedRoots === undefined) return undefined;
  const roots: string[] = [];
  if (typeof cfg.allowedRoot === 'string') roots.push(cfg.allowedRoot);
  if (Array.isArray(cfg.allowedRoots)) roots.push(...(cfg.allowedRoots as string[]));
  return roots;
}

function profileSessionIds(cfg: Record<string, unknown>): string[] | undefined {
  if (cfg.sessionId === undefined && cfg.sessionIds === undefined) return undefined;
  const sids: string[] = [];
  if (typeof cfg.sessionId === 'string') sids.push(cfg.sessionId);
  if (Array.isArray(cfg.sessionIds)) sids.push(...(cfg.sessionIds as string[]));
  return [...new Set(sids)];
}

async function scanOne(
  name: SourceName,
  delay: number,
  orca: Host,
  policy: AgyRootsPolicy | null,
  otherSeatRoots: Partial<Record<SeatId, readonly string[]>>,
  otherSeatSessionIds: Partial<Record<SeatId, readonly string[]>>,
  prefetchedCfg?: Record<string, unknown> | null,
) {
  if (!store || !scheduler.canRun(name)) return;
  const cfg = prefetchedCfg !== undefined ? prefetchedCfg : readConfig(name);
  if (!cfg) {
    health.set(name, {
      id: name,
      last_success_at: null,
      poll_ms: delay,
      state: 'disabled',
      message: '未配置经批准的 schema 映射',
    });
    return;
  }

  let file = '';
  let roots: string[] = [];
  let isAgyDirMode = false;

  if (name === 'orchestration') {
    file = typeof cfg.file === 'string' ? cfg.file : join(orcaRoot, 'orchestration.db');
    roots = [orcaRoot];
  } else if (name === 'bot_items') {
    file = typeof cfg.file === 'string' ? cfg.file : join(orcaRoot, 'bot-items.sqlite');
    roots = [orcaRoot];
  } else if (name === 'session_domain') {
    file = typeof cfg.file === 'string' ? cfg.file : join(orcaRoot, 'agent-session-domain.db');
    roots = await resolveSessionDomainRoots(orcaRoot, policy);
  } else {
    const seat = name.slice(4) as SeatId;
    const customRoots = profileAllowedRoots(cfg);
    const cfgSessionIds = profileSessionIds(cfg);
    const cfgAcpRoots =
      typeof cfg.acpSessionsRoot === 'string' ? [cfg.acpSessionsRoot] : undefined;
    if (cfg.mode === 'protobuf_v1' && !cfg.file) {
      isAgyDirMode = true;
      roots = await resolveAgyAllowedRoots(seat, {
        policy,
        profileAllowedRoots: customRoots,
        acpSessionsRoots: cfgAcpRoots,
        sessionIds: cfgSessionIds,
        otherSeatRoots,
        otherSeatSessionIds,
      });
      if (roots.length === 0) {
        throw new Error('AGY 白名单根目录未就绪或路径被拒绝');
      }
    } else {
      file = typeof cfg.file === 'string' ? cfg.file : '';
      if (!file) throw new Error('AGY 文件未配置');
      roots = await resolveAgyAllowedRoots(seat, {
        policy,
        profileAllowedRoots: customRoots,
        acpSessionsRoots: cfgAcpRoots,
        sessionIds: cfgSessionIds,
        otherSeatRoots,
        otherSeatSessionIds,
      });
    }
  }

  const configHash = profileSignature(cfg);
  let identity: string;
  let signature: string;
  if (isAgyDirMode) {
    identity = `dir:${profileSignature([...roots].sort())}`;
    signature = `${configHash}:${identity}`;
  } else {
    const validatedFile = await safeReadSqlitePath(file, roots);
    const stat = statSync(validatedFile);
    file = validatedFile;
    identity = `${stat.dev}:${stat.ino}`;
    signature = `${configHash}:${identity}:${stat.size}:${stat.mtimeMs}`;
  }

  const gate = gates.get(name) ?? new RecoveryGate();
  gates.set(name, gate);
  if (!gate.allows(signature)) return;

  const old = cp(name);
  const same = old.cursor_json.configHash === configHash && old.cursor_json.identity === identity;
  const cursor = same
    ? ((old.cursor_json.cursor as unknown as
        | Cursor
        | MultiTableCursor
        | BotItemsMultiCursor
        | SessionDomainMultiCursor
        | AgyDirCursor
        | null) ?? null)
    : null;

  try {
    const result = await busyRetry(async () => {
      if (name === 'orchestration') {
        return scanOrchestration(
          file,
          roots,
          cfg as unknown as OrchestrationProfile,
          cursor as Cursor | MultiTableCursor | null,
        );
      }
      if (name === 'bot_items') {
        return scanBotItems(
          file,
          roots,
          cfg as unknown as OrcaBotItemsProfile,
          cursor as Cursor | BotItemsMultiCursor | null,
        );
      }
      if (name === 'session_domain') {
        return scanSessionDomain(
          file,
          roots,
          cfg as unknown as AnySessionProfile,
          cursor as Cursor | SessionDomainMultiCursor | null,
        );
      }
      if (isAgyDirMode) {
        const seat = name.slice(4) as SeatId;
        return scanAgySessionsForSeat(seat, cfg as unknown as AgyProtobufProfile, {
          policy,
          profileAllowedRoots: profileAllowedRoots(cfg),
          acpSessionsRoots:
            typeof cfg.acpSessionsRoot === 'string' ? [cfg.acpSessionsRoot] : undefined,
          sessionIds: profileSessionIds(cfg),
          otherSeatRoots,
          otherSeatSessionIds,
          cursor: cursor as AgyDirCursor | Cursor | null,
        });
      }
      return scanAgy(file, roots, cfg as unknown as AnyAgyProfile, cursor as Cursor | null);
    });
    const generation = same ? old.generation : old.generation + 1;
    const canonicalByName =
      name === 'bot_items'
        ? buildUniqueCanonicalProjectByName(hostMetadataCache.projectNamesById)
        : null;
    const events: EventRow[] = result.events.map(e => {
      const baseEvent = e as EventRow;
      let entityJson: EventRow['entity_json'] = baseEvent.entity_json;
      let payloadRedacted: EventRow['payload_redacted'] = baseEvent.payload_redacted;
      let projectName = baseEvent.project_name;
      if (name.startsWith('agy-')) {
        entityJson = { ...entityJson, agy_seat: name.slice(4) as SeatId };
      } else if (canonicalByName && canonicalByName.size > 0) {
        const pid = typeof entityJson.project_id === 'string' ? entityJson.project_id : '';
        const isKnownMetaId = Boolean(
          pid &&
            hostMetadataCache.projectNamesById &&
            Object.prototype.hasOwnProperty.call(hostMetadataCache.projectNamesById, pid),
        );
        if (pid && !isKnownMetaId) {
          const canonical =
            canonicalByName.get(pid.toLowerCase()) ??
            (typeof projectName === 'string'
              ? canonicalByName.get(projectName.toLowerCase())
              : undefined);
          if (canonical) {
            entityJson = { ...entityJson, project_id: canonical.projectId };
            projectName = canonical.projectName;
            if (typeof payloadRedacted.project_name === 'string') {
              payloadRedacted = { ...payloadRedacted, project_name: canonical.projectName };
            }
          }
        }
      }
      return {
        ...baseEvent,
        event_id: `g${generation}:${baseEvent.event_id}`,
        source_instance: name,
        entity_json: entityJson,
        payload_redacted: payloadRedacted,
        ...(projectName !== undefined ? { project_name: projectName } : {}),
      };
    });
    const relations: LinkRow[] =
      'links' in result
        ? result.links.map(l => ({
            ...l,
            link_id: linkTupleKey(l),
            evidence_ref: l.evidence_ref ? `g${generation}:${l.evidence_ref}` : null,
          }))
        : [];
    const clearSchemaGap =
      old.gap_reason === 'SCHEMA_MISMATCH' || old.last_error_code === 'SCHEMA_MISMATCH';
    const out = store.append(
      events,
      {
        ...old,
        generation,
        cursor_json: { configHash, identity, cursor: result.nextCursor as any },
        last_success_at: now(),
        last_error_code: null,
        ...(clearSchemaGap ? { open_gap_since: null, gap_reason: null } : {}),
      },
      false,
      relations,
    );
    health.set(name, {
      id: name,
      last_success_at: out.mode === 'normal' ? now() : old.last_success_at,
      poll_ms: delay,
      state: out.mode === 'normal' ? 'ok' : 'degraded',
      message: out.mode === 'normal' ? (result.hasMore ? '增量追赶中' : '只读采集正常') : '容量保护中',
    });
    if (out.mode === 'normal') {
      gate.accept();
      lastLoggedErrorSig.delete(name);
      scheduler.success(name);
    }
    let itemProjectsChanged = false;
    if (name === 'bot_items') {
      const rawProjects = 'itemProjects' in result && result.itemProjects ? result.itemProjects : {};
      const nextProjects: Record<string, { projectId: string; projectName?: string }> = {};
      for (const [itemUid, ref] of Object.entries(rawProjects)) {
        if (!ref || typeof ref.projectId !== 'string' || !ref.projectId) continue;
        const alreadyKnown = Boolean(
          hostMetadataCache.projectNamesById &&
            Object.prototype.hasOwnProperty.call(hostMetadataCache.projectNamesById, ref.projectId),
        );
        const canonical =
          !alreadyKnown && canonicalByName && canonicalByName.size > 0
            ? (canonicalByName.get(ref.projectId.toLowerCase()) ??
              (typeof ref.projectName === 'string'
                ? canonicalByName.get(ref.projectName.toLowerCase())
                : undefined))
            : undefined;
        if (canonical) {
          nextProjects[itemUid] = {
            projectId: canonical.projectId,
            projectName: canonical.projectName,
          };
        } else if (ref.projectName !== undefined) {
          nextProjects[itemUid] = { projectId: ref.projectId, projectName: ref.projectName };
        } else {
          nextProjects[itemUid] = { projectId: ref.projectId };
        }
      }
      const nextEntries = Object.keys(nextProjects)
        .sort()
        .map(k => [k, nextProjects[k].projectId, nextProjects[k].projectName ?? null]);
      const nextSig = nextEntries.length === 0 ? '' : JSON.stringify(nextEntries);
      if (nextSig !== lastBotItemProjectsSig) {
        botItemProjectsCache = nextProjects;
        lastBotItemProjectsSig = nextSig;
        itemProjectsChanged = true;
      }
    }
    if (out.inserted || itemProjectsChanged) publish(orca);
  } catch (e) {
    const errCode = safeErrorCode(e);
    if (errCode === 'SCHEMA_MISMATCH') {
      const newlyRejected = gate.reject(signature);
      try {
        store.recordSourceError(name, errCode, { openGap: true });
      } catch {}
      if (newlyRejected) {
        const reason = safeReasonCode(e);
        const detail = reason ? ` reason=${reason}` : '';
        try {
          orca.log(`seat-observer: source=${name} error=${errCode}${detail}`);
        } catch {}
      }
      health.set(name, {
        id: name,
        last_success_at: old.last_success_at,
        poll_ms: delay,
        state: 'incompatible',
        message: 'schema 指纹不匹配，等待配置或文件变化',
      });
    } else {
      try {
        store.recordSourceError(name, errCode);
      } catch {}
      const logSig = `${errCode}:${signature}`;
      if (lastLoggedErrorSig.get(name) !== logSig) {
        lastLoggedErrorSig.set(name, logSig);
        try {
          orca.log(`seat-observer: source=${name} error=${errCode}`);
        } catch {}
      }
      health.set(name, {
        id: name,
        last_success_at: old.last_success_at,
        poll_ms: delay,
        state: 'degraded',
        message: '采集失败；敏感详情已隐藏',
      });
    }
    scheduler.failure(name);
  }
}

async function scanConfiguredSources(orca: Host, delay: number): Promise<void> {
  if (stopping || !store) return;
  let policy: AgyRootsPolicy | null = null;
  let policyError = false;
  try {
    const runtimeCfg = loadRuntimeRootsConfig(privateDir);
    policy = runtimeCfg
      ? {
          seatBaseDirs: runtimeCfg.agyAllowedRoots?.seatBaseDirs,
          perSeatRoots: runtimeCfg.agyAllowedRoots?.perSeatRoots,
          acpSessionsRoots: runtimeCfg.agyAllowedRoots?.acpSessionsRoots,
          perSeatSessionIds: runtimeCfg.agyAllowedRoots?.perSeatSessionIds,
          sessionDomainRoots: runtimeCfg.sessionDomainRoots,
        }
      : null;
  } catch {
    policyError = true;
  }

  const agyConfigs = new Map<AgySourceName, Record<string, unknown> | null>();
  const agyConfigErrors = new Set<AgySourceName>();
  const allProfileRoots: Partial<Record<SeatId, string[]>> = {};
  const allProfileSessionIds: Partial<Record<SeatId, string[]>> = {};

  if (!policyError) {
    for (const name of AGY_SOURCES) {
      try {
        const cfg = readConfig(name);
        agyConfigs.set(name, cfg);
        if (cfg) {
          const seat = name.slice(4) as SeatId;
          const roots = profileAllowedRoots(cfg);
          if (roots && roots.length > 0) allProfileRoots[seat] = roots;
          const sids = profileSessionIds(cfg);
          if (sids && sids.length > 0) allProfileSessionIds[seat] = sids;
        }
      } catch {
        agyConfigErrors.add(name);
      }
    }
  }

  for (const name of ALL_SOURCES) {
    if (stopping || !store) return;
    if (policyError && name !== 'orchestration' && name !== 'bot_items') {
      scheduler.failure(name);
      health.set(name, {
        id: name,
        last_success_at: cp(name).last_success_at,
        poll_ms: delay,
        state: 'degraded',
        message: '运行时根目录配置无效',
      });
      continue;
    }
    if (name.startsWith('agy-') && agyConfigErrors.has(name as AgySourceName)) {
      scheduler.failure(name);
      health.set(name, {
        id: name,
        last_success_at: cp(name).last_success_at,
        poll_ms: delay,
        state: 'degraded',
        message: '配置或来源不可用',
      });
      continue;
    }
    try {
      const prefetched = name.startsWith('agy-') ? agyConfigs.get(name as AgySourceName) : undefined;
      await scanOne(name, delay, orca, policy, allProfileRoots, allProfileSessionIds, prefetched);
    } catch {
      scheduler.failure(name);
      health.set(name, {
        id: name,
        last_success_at: cp(name).last_success_at,
        poll_ms: delay,
        state: 'degraded',
        message: '配置或来源不可用',
      });
    }
  }
  maybeSaveBaseline();
}

function drainQueuedFullRefresh(orca: Host): void {
  if (fullRefreshQueued && !stopping && store) {
    const nextForce = fullRefreshQueuedForcePublish;
    fullRefreshQueued = false;
    fullRefreshQueuedForcePublish = false;
    runCoalescedLiveRefresh(orca, { bypassCooldown: true, forcePublish: nextForce });
  }
}

function runCoalescedLiveRefresh(
  orca: Host,
  opts: { bypassCooldown: boolean; forcePublish: boolean },
): void {
  if (stopping || !store) return;
  const ts = Date.now();
  if (!opts.bypassCooldown && lastFullRefreshAt > 0 && ts - lastFullRefreshAt < LIVE_REFRESH_COOLDOWN_MS) {
    return;
  }
  if (fullRefreshInFlight) {
    fullRefreshQueued = true;
    if (opts.forcePublish) fullRefreshQueuedForcePublish = true;
    return;
  }
  fullRefreshInFlight = true;
  lastFullRefreshAt = ts;
  const versionBefore = version;
  void (async () => {
    let metadataChanged = false;
    try {
      if (stopping || !store) return;
      try {
        metadataChanged = await refreshHostMetadata(orca, true);
      } catch {}
      if (stopping || !store) return;
      const m = memory.evaluate(process.memoryUsage().rss);
      const usage = process.cpuUsage();
      const baseDelay = scheduler.interval(activity);
      const delay = cpu.sample(usage.user + usage.system) || m !== 'ok' ? 30_000 : baseDelay;
      if (m !== 'pause') {
        await scanConfiguredSources(orca, delay);
      }
      if (!stopping && (opts.forcePublish || metadataChanged) && version === versionBefore) {
        publish(orca);
      }
    } catch {
      try {
        orca.log('seat-observer: live refresh error; details suppressed');
      } catch {}
    } finally {
      fullRefreshInFlight = false;
      drainQueuedFullRefresh(orca);
    }
  })();
}

async function tick(orca: Host) {
  if (stopping || !store) return;
  let delay = scheduler.interval(activity);
  const m = memory.evaluate(process.memoryUsage().rss);
  const usage = process.cpuUsage();
  if (cpu.sample(usage.user + usage.system) || m !== 'ok') delay = 30_000;

  try {
    saveHeartbeat();
    if (fullRefreshInFlight) {
      fullRefreshQueued = true;
    } else {
      fullRefreshInFlight = true;
      lastFullRefreshAt = Date.now();
      try {
        try {
          const metadataChanged = await refreshHostMetadata(orca);
          if (stopping || !store) return;
          if (metadataChanged) publish(orca);
        } catch {}
        if (stopping || !store) return;
        if (m !== 'pause') {
          await scanConfiguredSources(orca, delay);
        }
      } finally {
        fullRefreshInFlight = false;
        drainQueuedFullRefresh(orca);
      }
    }
  } catch {
    try {
      orca.log('seat-observer: collector error; details suppressed');
    } catch {}
  }

  const bad = [...health.values()].some(x => x.state === 'degraded' || x.state === 'incompatible');
  try {
    if (orca.host.has('statusBar.update')) {
      await orca.host.call(
        'statusBar.update',
        toStrictJsonValue({
          id: 'collector',
          text: bad ? '席位采集 · 异常' : '席位采集',
          tone: bad ? 'warning' : 'neutral',
          tooltip: bad ? '存在来源异常' : '查看采集状态',
        }),
      );
    }
  } catch {}
  if (!stopping) timer = setTimeout(() => void tick(orca), delay);
}

/** Pagination service bound to the active private EventStore. */
export function createEventPaginationService(): EventPaginationService {
  return new EventPaginationService(() => store);
}

export default async function activate(orca: Host) {
  stopping = false;
  hostActivity.clear();
  clearHostMetadataCache();
  activity = 'unknown';
  store = new EventStore(join(privateDir, 'events.db'));
  const latest = store.latestBaseline();
  lastBaselineSeq = latest ? latest.as_of_seq : -1;
  lastBaselineAt = latest ? Date.parse(latest.generated_at) || 0 : 0;

  health.set('orca_host', createInitialHostHealth(cp('orca_host').last_success_at));
  const previous = cp('collector');
  if (previous.last_success_at && Date.now() - Date.parse(previous.last_success_at) > 45_000) {
    const t = now();
    const event: EventRow = {
      event_id: `gap:collector:${previous.last_success_at}`,
      source: 'observer',
      source_instance: 'collector',
      source_key: 'collector',
      type: 'gap',
      source_time: null,
      observed_at: t,
      entity_json: {},
      payload_redacted: { from: previous.last_success_at, to: t, reason: 'collector_unobserved' },
      evidence_type: 'gap',
      confidence: 'unknown',
      source_version: null,
    };
    store.append([event], { ...previous, last_success_at: t }, true);
  }
  const pagination = createEventPaginationService();
  orca.panels.handle('snapshot.get', (input?: SnapshotRequest) => {
    if (!input?.cursor && input?.after_seq === undefined) {
      runCoalescedLiveRefresh(orca, { bypassCooldown: false, forcePublish: false });
    }
    return toStrictJsonValue(snapshot(input));
  });
  orca.panels.handle('events.page', (input?: EventsPageRequest) => toStrictJsonValue(pagination.readIpcPage(input)));
  orca.panels.handle('ui.heartbeat', (input: { view?: string }) => {
    if (input?.view === 'editor' || input?.view === 'panel') {
      scheduler.heartbeat(input.view);
      lastUiHeartbeatAt = Date.now();
    }
    return toStrictJsonValue({ ok: true });
  });
function buildBotIdBySeatMap(): Map<SeatId, string> {
  const bySeat = new Map<SeatId, string>();
  const conflicts = new Set<SeatId>();
  const addFrom = (source: 'orchestration' | 'bot_items') => {
    try {
      const cfg = readConfig(source);
      const map = cfg?.botSeatMap;
      if (!isPlainObject(map)) return;
      for (const [rawBotId, rawSeat] of Object.entries(map)) {
        if (typeof rawSeat !== 'string' || !SEAT_SET.has(rawSeat)) continue;
        const seat = rawSeat as SeatId;
        const botId = rawBotId.trim().toLowerCase();
        if (!botId || conflicts.has(seat)) continue;
        const prev = bySeat.get(seat);
        if (prev && prev !== botId) {
          bySeat.delete(seat);
          conflicts.add(seat);
          continue;
        }
        bySeat.set(seat, botId);
      }
    } catch {
      // Missing or invalid profile never blocks lookup.
    }
  };
  addFrom('bot_items');
  addFrom('orchestration');
  return bySeat;
}

function buildLiveSessionMaps(): {
  liveSessionIdsBySeat: Map<SeatId, string[]>;
  liveChatHintsBySeat: Map<SeatId, string>;
} {
  const liveSessionIdsBySeat = new Map<SeatId, string[]>();
  const liveChatHintsBySeat = new Map<SeatId, string>();
  const records = hostMetadataCache.liveAgents ?? [];
  const sorted = [...records].sort((a, b) => {
    const aWorking = a.state === 'working' ? 1 : 0;
    const bWorking = b.state === 'working' ? 1 : 0;
    if (aWorking !== bWorking) return bWorking - aWorking;
    return (Date.parse(b.observed_at) || 0) - (Date.parse(a.observed_at) || 0);
  });
  for (const rec of sorted) {
    if (!rec.seat) continue;
    const sid = rec.session_id ?? extractStructuredSessionIdFromPaneKey(rec.pane_key);
    if (!sid) continue;
    const list = liveSessionIdsBySeat.get(rec.seat) ?? [];
    if (!list.includes(sid)) {
      list.push(sid);
      liveSessionIdsBySeat.set(rec.seat, list);
    }
    if (!liveChatHintsBySeat.has(rec.seat)) {
      liveChatHintsBySeat.set(rec.seat, sid);
    }
  }
  return { liveSessionIdsBySeat, liveChatHintsBySeat };
}

function readActionSeat(raw: unknown): SeatId | null {
  return typeof raw === 'string' && SEAT_SET.has(raw) ? (raw as SeatId) : null;
}

function toSafeActionFailureCode(err: unknown): string {
  return err instanceof BotActionError ? err.code : 'command_failed';
}

function toSafeActionFailureMessage(err: unknown, fallback: string): string {
  return err instanceof BotActionError ? err.message : fallback;
}

/** Handles `bot.jump` by opening and focusing the seat's best matching Orca chat tab. */
async function handleBotJump(input: BotJumpRequest | undefined): Promise<BotJumpResult> {
  const seat = readActionSeat(input?.seat);
  if (!seat) {
    return {
      ok: false,
      seat: 'assistant',
      bot_name: null,
      chat_id: null,
      reason: '无效的席位标识',
      code: 'invalid_argument',
    };
  }
  try {
    const { liveSessionIdsBySeat, liveChatHintsBySeat } = buildLiveSessionMaps();
    const target = await resolveBotTarget({
      seat,
      preferredSessionId: typeof input?.session_id === 'string' ? input.session_id : null,
      preferredBotId: typeof input?.bot_id === 'string' ? input.bot_id : null,
      botIdBySeat: buildBotIdBySeatMap(),
      liveSessionIdsBySeat,
      liveChatHintsBySeat,
    });
    const res = await executeOpenBotChat(target);
    return {
      ok: res.ok,
      seat,
      bot_name: res.botName,
      chat_id: res.chatId,
      reason: res.reason,
    };
  } catch (err) {
    return {
      ok: false,
      seat,
      bot_name: null,
      chat_id: null,
      reason: toSafeActionFailureMessage(err, '暂时无法跳转该 Bot 会话'),
      code: toSafeActionFailureCode(err),
    };
  }
}

/** Handles `bot.send` by dispatching a validated message to the seat's active Orca chat session. */
async function handleBotSend(input: BotSendRequest | undefined): Promise<BotSendResult> {
  const seat = readActionSeat(input?.seat);
  if (!seat) {
    return {
      ok: false,
      seat: 'assistant',
      bot_name: null,
      reason: '无效的席位标识',
      code: 'invalid_argument',
    };
  }
  let targetFallbackChatId: string | null = null;
  let targetBotName: string | null = null;
  try {
    validateActionMessage(typeof input?.message === 'string' ? input.message : '');
    const { liveSessionIdsBySeat, liveChatHintsBySeat } = buildLiveSessionMaps();
    const target = await resolveBotTarget({
      seat,
      preferredSessionId: typeof input?.session_id === 'string' ? input.session_id : null,
      preferredBotId: typeof input?.bot_id === 'string' ? input.bot_id : null,
      botIdBySeat: buildBotIdBySeatMap(),
      liveSessionIdsBySeat,
      liveChatHintsBySeat,
    });
    targetFallbackChatId = target.chatId;
    targetBotName = target.botName;
    const res = await executeSendBotMessage(seat, target, input?.message ?? '', {
      itemId: typeof input?.item_id === 'string' ? input.item_id : null,
    });
    return {
      ok: res.ok,
      seat,
      bot_name: res.botName,
      reason: res.reason,
    };
  } catch (err) {
    return {
      ok: false,
      seat,
      bot_name: targetBotName,
      reason: toSafeActionFailureMessage(err, '暂时无法发送消息到该 Bot 会话'),
      code: toSafeActionFailureCode(err),
      ...(targetFallbackChatId ? { fallback_chat_id: targetFallbackChatId } : {}),
    };
  }
}

  orca.panels.handle('cockpit.open', () =>
    toStrictJsonValue({
      opened: false,
      reason: '未申请 workspace:write。请在 Orca 中手动打开用户批准的 .seatview 锚点文件。',
    }),
  );
  orca.panels.handle('bot.jump', async (input?: BotJumpRequest) =>
    toStrictJsonValue(await handleBotJump(input)),
  );
  orca.panels.handle('bot.send', async (input?: BotSendRequest) =>
    toStrictJsonValue(await handleBotSend(input)),
  );
  orca.commands.register('refresh', () => {
    publish(orca);
    runCoalescedLiveRefresh(orca, { bypassCooldown: true, forcePublish: true });
    return toStrictJsonValue({ ok: true });
  });
  orca.events.on('agent.status.changed', p => {
    try {
      recordHostEvent(orca, p);
    } catch {
      health.set('orca_host', {
        id: 'orca_host',
        last_success_at: cp('orca_host').last_success_at,
        poll_ms: HOST_HEALTH_POLL_MS,
        state: 'degraded',
        message: '宿主事件处理失败',
      });
      try {
        orca.log('seat-observer: host event was not stored');
      } catch {}
    }
  });
  void tick(orca);
}

export async function deactivate() {
  stopping = true;
  clearHostMetadataCache();
  if (timer) clearTimeout(timer);
  if (store) {
    try {
      try {
        maybeSaveBaseline(true);
      } catch {}
      try {
        saveHeartbeat(true);
      } catch {}
    } finally {
      store.close();
      store = null;
    }
  }
}
