import { homedir } from 'node:os';
import path, { join } from 'node:path';
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { isDeniedPath, safeReadSqlitePath } from './security/allowlist-and-redact';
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
  recordHostStatusEvent,
} from './adapters/host-events';
import { profileSignature, safeIdentifier, type Cursor } from './adapters/paged-sqlite';
import { RecoveryGate } from './adapters/recovery-gate';
import { project } from './domain/projection';
import {
  SEATS,
  SNAPSHOT_LIMIT_BYTES,
  assertSnapshotSize,
  type CheckpointRow,
  type EventRow,
  type EventsPageRequest,
  type GapPayload,
  type LinkRow,
  type SeatId,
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
type SourceName = 'orchestration' | 'session_domain' | AgySourceName;

const AGY_SOURCES: readonly AgySourceName[] = SEATS.map(seat => `agy-${seat}` as AgySourceName);
const ALL_SOURCES: readonly SourceName[] = ['orchestration', 'session_domain', ...AGY_SOURCES];
const SAFE_TEXT_RE = /^[\w.:-]{1,160}$/;
const CONTROL_CHAR = /[\u0000-\u001F\u007F]/;
const MAX_PROFILE_BYTES = 16384;
const MAX_MAP_ENTRIES = 128;
const BASELINE_INTERVAL_MS = 5 * 60 * 1000;
const SNAPSHOT_PAGE_MARGIN_BYTES = 32 * 1024;
const SEAT_SET = new Set<string>(SEATS);
const ORCH_TABLE_SET = new Set<string>(ORCA_ORCHESTRATION_TABLES);
const SDOM_TABLE_SET = new Set<string>(ORCA_SESSION_DOMAIN_TABLES);

let store: EventStore | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let stopping = false;
let lastHeartbeat = 0;
let lastBaselineAt = 0;
let lastBaselineSeq = -1;
let version = 0;
let activity: Activity = 'unknown';

const scheduler = new Scheduler();
const memory = new MemoryGuard();
const cpu = new CpuGuard();
const hostActivity = new HostActivityTracker();
const gates = new Map<string, RecoveryGate>();
const health = new Map<string, SourceHealth>();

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
    void Promise.resolve(orca.panels.post('snapshot.changed', { version })).catch(() => {});
  } catch {}
}

function fitSnapshotEvents(
  projected: Snapshot,
  openGaps: GapPayload[],
  keepMode: 'tail' | 'head',
  projectFilter: string | null,
  initialHasMore: boolean,
  resetRequired: boolean,
  fallbackTailSeq: number | null,
): Snapshot {
  const encodeNextCursor = (events: EventRow[]): string | null => {
    if (resetRequired) return null;
    const seq = events.at(-1)?.seq ?? fallbackTailSeq;
    return seq !== null && Number.isSafeInteger(seq) && seq > 0
      ? encodeEventCursor(seq, projectFilter ?? undefined)
      : null;
  };

  const full: Snapshot = {
    ...projected,
    open_gaps: openGaps,
    next_cursor: encodeNextCursor(projected.events),
    has_more: initialHasMore,
    reset_required: resetRequired,
  };
  if (Buffer.byteLength(JSON.stringify(full), 'utf8') <= SNAPSHOT_LIMIT_BYTES) {
    return assertSnapshotSize(full);
  }

  const worstCursor = resetRequired
    ? null
    : encodeEventCursor(Number.MAX_SAFE_INTEGER, projectFilter ?? undefined);
  const baseObj: Snapshot = {
    ...projected,
    events: [],
    open_gaps: openGaps,
    next_cursor: worstCursor,
    has_more: true,
    reset_required: resetRequired,
  };
  if (
    baseObj.unlinked &&
    baseObj.unlinked.length > 0 &&
    Buffer.byteLength(JSON.stringify(baseObj), 'utf8') > SNAPSHOT_LIMIT_BYTES
  ) {
    const emptyUnlinkedBytes = Buffer.byteLength(
      JSON.stringify({ ...baseObj, unlinked: [] }),
      'utf8',
    );
    const unlinkedBudget = Math.max(0, SNAPSHOT_LIMIT_BYTES - emptyUnlinkedBytes);
    const keptUnlinked: NonNullable<Snapshot['unlinked']> = [];
    let unlinkedBytes = 0;
    for (let i = baseObj.unlinked.length - 1; i >= 0; i--) {
      const entry = baseObj.unlinked[i];
      const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8');
      const next = keptUnlinked.length === 0 ? entryBytes : unlinkedBytes + 1 + entryBytes;
      if (next > unlinkedBudget) break;
      keptUnlinked.push(entry);
      unlinkedBytes = next;
    }
    baseObj.unlinked = keptUnlinked.reverse();
  }

  const baseBytes = Buffer.byteLength(JSON.stringify(baseObj), 'utf8');
  const budget = Math.max(0, SNAPSHOT_LIMIT_BYTES - baseBytes);
  const kept: EventRow[] = [];
  let usedBytes = 0;

  if (keepMode === 'tail') {
    for (let i = projected.events.length - 1; i >= 0; i--) {
      const ev = projected.events[i];
      const evBytes = Buffer.byteLength(JSON.stringify(ev), 'utf8');
      const next = kept.length === 0 ? evBytes : usedBytes + 1 + evBytes;
      if (next > budget) break;
      kept.push(ev);
      usedBytes = next;
    }
    kept.reverse();
  } else {
    for (let i = 0; i < projected.events.length; i++) {
      const ev = projected.events[i];
      const evBytes = Buffer.byteLength(JSON.stringify(ev), 'utf8');
      const next = kept.length === 0 ? evBytes : usedBytes + 1 + evBytes;
      if (next > budget) break;
      kept.push(ev);
      usedBytes = next;
    }
  }

  const bounded: Snapshot = {
    ...baseObj,
    events: kept,
    next_cursor: encodeNextCursor(kept),
    has_more: true,
    reset_required: resetRequired,
  };
  return assertSnapshotSize(bounded);
}

export function buildSnapshot(
  eventStore: EventStore | null,
  sources: SourceHealth[],
  snapshotVersion: number,
  at: string,
  input?: SnapshotRequest,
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

  if (eventStore && usesPagination) {
    const page = eventStore.readPage({
      cursor: input?.cursor,
      afterSeq: input?.after_seq,
      limit: input?.limit,
      project_id: projectFilter ?? undefined,
      includeGaps: true,
      maxBytes: SNAPSHOT_LIMIT_BYTES - SNAPSHOT_PAGE_MARGIN_BYTES,
    });
    const projected = project(page.events, links, sources, at, snapshotVersion);
    const fallbackSeq = page.nextCursor ? null : (input?.after_seq ?? null);
    return fitSnapshotEvents(
      projected,
      openGaps,
      'head',
      projectFilter,
      page.hasMore,
      page.resetRequired,
      fallbackSeq,
    );
  }

  const rawEvents = eventStore?.recent(1500) ?? [];
  const events = projectFilter
    ? rawEvents.filter(e => e.entity_json.project_id === projectFilter || e.type === 'gap')
    : rawEvents;
  const projected = project(events, links, sources, at, snapshotVersion);
  const bounds = eventStore?.seqBounds() ?? { minSeq: null, maxSeq: null, prunedThroughSeq: 0 };
  const truncatedByRecentCap =
    rawEvents.length === 1500 &&
    bounds.minSeq !== null &&
    (rawEvents[0]?.seq ?? 0) > bounds.minSeq;
  const lastEventSeq = rawEvents.at(-1)?.seq ?? null;
  const tailSeq = lastEventSeq ?? bounds.maxSeq;

  return fitSnapshotEvents(
    projected,
    openGaps,
    'tail',
    projectFilter,
    truncatedByRecentCap,
    false,
    tailSeq,
  );
}

function snapshot(input?: SnapshotRequest) {
  return buildSnapshot(store, [...health.values()], version, now(), input);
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
  const rawEvents = eventStore.recent(1500);
  const links = eventStore.links();
  const openGaps = eventStore.openGaps();
  const projected = project(rawEvents, links, sources, at, snapshotVersion);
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

function recordHostEvent(orca: Host, p: Record<string, unknown>) {
  if (!store) return;
  const result = recordHostStatusEvent(store, hostActivity, health, p, { observedAt: now() });
  activity = result.activity;
  if (result.inserted) publish(orca);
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
    if (name === 'orchestration' || name === 'session_domain') {
      if (value.mode !== 'orca_v1') throw new Error('映射模式无效');
    } else if (value.mode !== 'protobuf_v1') {
      throw new Error('映射模式无效');
    }
  }
  if (value.tables !== undefined) {
    if (name === 'orchestration') validateTablesList(value.tables, ORCH_TABLE_SET);
    else if (name === 'session_domain') validateTablesList(value.tables, SDOM_TABLE_SET);
    else throw new Error('映射表配置无效');
  }
  if (value.botSeatMap !== undefined) validateSeatMap(value.botSeatMap);
  if (value.launchDirSeatMap !== undefined) validateSeatMap(value.launchDirSeatMap);
  if (value.corroboratedSessionSeats !== undefined) validateSeatMap(value.corroboratedSessionSeats);
  if (value.worktreeProjectMap !== undefined) validateProjectMap(value.worktreeProjectMap);
  if (value.workspaceProjectMap !== undefined) validateProjectMap(value.workspaceProjectMap);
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
    const events = result.events.map(e => ({
      ...e,
      event_id: `g${generation}:${e.event_id}`,
      source_instance: name,
      ...(name.startsWith('agy-')
        ? { entity_json: { ...e.entity_json, agy_seat: name.slice(4) as SeatId } }
        : {}),
    }));
    const relations: LinkRow[] =
      'links' in result
        ? result.links.map(l => ({
            ...l,
            link_id: `g${generation}:${l.link_id}`,
            evidence_ref: l.evidence_ref ? `g${generation}:${l.evidence_ref}` : null,
          }))
        : [];
    const out = store.append(
      events,
      {
        ...old,
        generation,
        cursor_json: { configHash, identity, cursor: result.nextCursor as any },
        last_success_at: now(),
        last_error_code: null,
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
      scheduler.success(name);
    }
    if (out.inserted) publish(orca);
  } catch (e) {
    if ((e as { code?: string }).code === 'SCHEMA_MISMATCH') {
      gate.reject(signature);
      health.set(name, {
        id: name,
        last_success_at: old.last_success_at,
        poll_ms: delay,
        state: 'incompatible',
        message: 'schema 指纹不匹配，等待配置或文件变化',
      });
    } else {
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

async function tick(orca: Host) {
  if (stopping || !store) return;
  let delay = scheduler.interval(activity);
  const m = memory.evaluate(process.memoryUsage().rss);
  const usage = process.cpuUsage();
  if (cpu.sample(usage.user + usage.system) || m !== 'ok') delay = 30_000;

  try {
    saveHeartbeat();
    if (m !== 'pause') {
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
        if (policyError && name !== 'orchestration') {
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
  } catch {
    try {
      orca.log('seat-observer: collector error; details suppressed');
    } catch {}
  }

  const bad = [...health.values()].some(x => x.state === 'degraded' || x.state === 'incompatible');
  try {
    if (orca.host.has('statusBar.update')) {
      await orca.host.call('statusBar.update', {
        id: 'collector',
        text: bad ? '席位采集 · 异常' : '席位采集',
        tone: bad ? 'warning' : 'neutral',
        tooltip: bad ? '存在来源异常' : '查看采集状态',
      });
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
  orca.panels.handle('snapshot.get', (input?: SnapshotRequest) => snapshot(input));
  orca.panels.handle('events.page', (input?: EventsPageRequest) => pagination.readIpcPage(input));
  orca.panels.handle('ui.heartbeat', (input: { view?: string }) => {
    if (input?.view === 'editor' || input?.view === 'panel') scheduler.heartbeat(input.view);
    return { ok: true };
  });
  orca.panels.handle('cockpit.open', () => ({
    opened: false,
    reason: '未申请 workspace:write。请在 Orca 中手动打开用户批准的 .seatview 锚点文件。',
  }));
  orca.commands.register('refresh', () => {
    publish(orca);
    return { ok: true };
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
