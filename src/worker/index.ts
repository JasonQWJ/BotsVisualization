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
import { EventPaginationService } from './store/event-pagination';
import { Scheduler, MemoryGuard, CpuGuard, busyRetry, type Activity } from './scheduler';
import { scanOrchestration, type ApprovedProfile } from './adapters/orchestration-db';
import { scanSessionDomain, type SessionProfile } from './adapters/session-domain-db';
import { scanAgy, type AgyProfile } from './adapters/agy-sqlite';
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
  assertSnapshotSize,
  type CheckpointRow,
  type EventRow,
  type LinkRow,
  type SeatId,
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

let store: EventStore | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let stopping = false;
let lastHeartbeat = 0;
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

function publish(orca: Host) {
  version++;
  try {
    void Promise.resolve(orca.panels.post('snapshot.changed', { version })).catch(() => {});
  } catch {}
}

function snapshot(input?: SnapshotRequest) {
  const rawProjectId = input?.project_id;
  let projectFilter: string | null = null;
  if (rawProjectId !== undefined && rawProjectId !== '') {
    projectFilter = safeText(rawProjectId);
    if (!projectFilter) throw new Error('无效项目筛选标识');
  }
  const rawEvents = store?.recent(1500) ?? [];
  const events = projectFilter
    ? rawEvents.filter(e => e.entity_json.project_id === projectFilter || e.type === 'gap')
    : rawEvents;
  const links = store?.links() ?? [];
  return assertSnapshotSize(project(events, links, [...health.values()], now(), version));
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

function readConfig(name: SourceName): Record<string, unknown> | null {
  if (existsSync(privateDir) && lstatSync(privateDir).isSymbolicLink()) {
    throw new Error('私有目录不能是符号链接');
  }
  const file = join(privateDir, `${name}-profile.json`);
  if (!existsSync(file)) return null;
  if (lstatSync(file).isSymbolicLink()) throw new Error('映射配置不能是符号链接');
  const raw = readFileSync(file, 'utf8');
  if (Buffer.byteLength(raw) > 8192) throw new Error('映射配置过大');
  const value = JSON.parse(raw) as Record<string, unknown>;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('映射配置无效');
  if (typeof value.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(value.fingerprint)) {
    throw new Error('映射指纹无效');
  }
  for (const [key, v] of Object.entries(value)) {
    if (key.endsWith('Column') || key === 'table') {
      if (typeof v !== 'string') throw new Error('映射字段无效');
      safeIdentifier(v);
    }
  }
  if (value.file !== undefined && !isValidConfigPath(value.file)) {
    throw new Error('映射路径无效');
  }
  if (value.allowedRoot !== undefined && !isValidConfigPath(value.allowedRoot)) {
    throw new Error('映射路径无效');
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

function profileAllowedRoots(cfg: Record<string, unknown>): string[] {
  const roots: string[] = [];
  if (typeof cfg.allowedRoot === 'string') roots.push(cfg.allowedRoot);
  if (Array.isArray(cfg.allowedRoots)) roots.push(...(cfg.allowedRoots as string[]));
  return roots;
}

async function scanOne(
  name: SourceName,
  delay: number,
  orca: Host,
  policy: AgyRootsPolicy | null,
  otherSeatRoots: Partial<Record<SeatId, readonly string[]>>,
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

  let file: string;
  let roots: string[];
  if (name === 'orchestration') {
    file = join(orcaRoot, 'orchestration.db');
    roots = [orcaRoot];
  } else if (name === 'session_domain') {
    file = typeof cfg.file === 'string' ? cfg.file : join(orcaRoot, 'agent-session-domain.db');
    roots = await resolveSessionDomainRoots(orcaRoot, policy);
  } else {
    const seat = name.slice(4) as SeatId;
    file = typeof cfg.file === 'string' ? cfg.file : '';
    if (!file) throw new Error('AGY 文件未配置');
    const customRoots = profileAllowedRoots(cfg);
    roots = await resolveAgyAllowedRoots(seat, {
      policy,
      profileAllowedRoots: customRoots.length > 0 ? customRoots : undefined,
      otherSeatRoots,
    });
  }

  const validatedFile = await safeReadSqlitePath(file, roots);
  const stat = statSync(validatedFile);
  const identity = `${stat.dev}:${stat.ino}`;
  const configHash = profileSignature(cfg);
  const signature = `${configHash}:${identity}:${stat.size}:${stat.mtimeMs}`;
  const gate = gates.get(name) ?? new RecoveryGate();
  gates.set(name, gate);
  if (!gate.allows(signature)) return;

  const old = cp(name);
  const same = old.cursor_json.configHash === configHash && old.cursor_json.identity === identity;
  const cursor = same ? ((old.cursor_json.cursor as unknown as Cursor | null) ?? null) : null;

  try {
    const result = await busyRetry(async () =>
      name === 'orchestration'
        ? scanOrchestration(validatedFile, roots, cfg as unknown as ApprovedProfile, cursor)
        : name === 'session_domain'
          ? scanSessionDomain(validatedFile, roots, cfg as unknown as SessionProfile, cursor)
          : scanAgy(validatedFile, roots, cfg as unknown as AgyProfile, cursor),
    );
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
              sessionDomainRoots: runtimeCfg.sessionDomainRoots,
            }
          : null;
      } catch {
        policyError = true;
      }

      const agyConfigs = new Map<AgySourceName, Record<string, unknown> | null>();
      const agyConfigErrors = new Set<AgySourceName>();
      const allProfileRoots: Partial<Record<SeatId, string[]>> = {};

      if (!policyError) {
        for (const name of AGY_SOURCES) {
          try {
            const cfg = readConfig(name);
            agyConfigs.set(name, cfg);
            if (cfg) {
              const roots = profileAllowedRoots(cfg);
              if (roots.length > 0) allProfileRoots[name.slice(4) as SeatId] = roots;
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
          await scanOne(name, delay, orca, policy, allProfileRoots, prefetched);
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

/** Ready-to-wire pagination service facade (IPC registration awaits src/protocol.ts update). */
export function createEventPaginationService(): EventPaginationService {
  return new EventPaginationService(() => store);
}

export default async function activate(orca: Host) {
  stopping = false;
  hostActivity.clear();
  activity = 'unknown';
  store = new EventStore(join(privateDir, 'events.db'));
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
  orca.panels.handle('snapshot.get', (input?: SnapshotRequest) => snapshot(input));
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
      saveHeartbeat(true);
    } finally {
      store.close();
      store = null;
    }
  }
}
