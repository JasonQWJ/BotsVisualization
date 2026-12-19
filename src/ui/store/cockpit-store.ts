import { create } from 'zustand';
import type { EventRow, IpcRequests, Snapshot } from '../../protocol';

interface OrcaBridge {
  plugin: {
    request: (name: string, input: unknown, opts?: unknown) => Promise<unknown>;
    on: (name: string, handler: (payload: { version: number }) => void) => { dispose: () => void };
  };
}

declare global {
  interface Window {
    orca?: OrcaBridge;
  }
}

const SAFE_PROJECT_RE = /^[\w.:-]{1,160}$/;
const DEFAULT_EVENTS_PAGE_LIMIT = 250;
const MAX_RETAINED_EVENTS = 20_000;
const UNSUPPORTED_IPC_RE = /unhandled|not registered|unknown|unsupported|no handler|method.*events\.page/i;

function isGapLike(row: EventRow): boolean {
  return row.evidence_type === 'gap' || row.type === 'gap';
}

function compareEvents(a: EventRow, b: EventRow): number {
  return (
    a.observed_at.localeCompare(b.observed_at) ||
    (a.seq ?? 0) - (b.seq ?? 0) ||
    a.event_id.localeCompare(b.event_id)
  );
}

export function mergeEventRows(existing: EventRow[], incoming: EventRow[]): EventRow[] {
  const seenIds = new Set<string>();
  const seenSeqs = new Set<number>();
  const merged: EventRow[] = [];

  for (const row of existing) {
    if (!row || typeof row.event_id !== 'string') continue;
    const hasSeq = typeof row.seq === 'number' && Number.isFinite(row.seq);
    if (seenIds.has(row.event_id) || (hasSeq && seenSeqs.has(row.seq!))) continue;
    seenIds.add(row.event_id);
    if (hasSeq) seenSeqs.add(row.seq!);
    merged.push(row);
  }

  for (const row of incoming) {
    if (!row || typeof row.event_id !== 'string') continue;
    const hasSeq = typeof row.seq === 'number' && Number.isFinite(row.seq);
    if (seenIds.has(row.event_id) || (hasSeq && seenSeqs.has(row.seq!))) continue;
    seenIds.add(row.event_id);
    if (hasSeq) seenSeqs.add(row.seq!);
    merged.push(row);
  }

  merged.sort(compareEvents);

  if (merged.length <= MAX_RETAINED_EVENTS) {
    return merged;
  }

  // Keep all gap rows plus the newest non-gap rows so coverage gaps are never silently dropped.
  const gaps: EventRow[] = [];
  const nonGaps: EventRow[] = [];
  for (const row of merged) {
    if (isGapLike(row)) gaps.push(row);
    else nonGaps.push(row);
  }
  const keepNonGaps = Math.max(0, MAX_RETAINED_EVENTS - gaps.length);
  const capped = [...gaps, ...nonGaps.slice(nonGaps.length - keepNonGaps)];
  capped.sort(compareEvents);
  return capped;
}

function computeSeqBounds(events: EventRow[]): { minSeq: number | null; maxSeq: number | null } {
  let minSeq: number | null = null;
  let maxSeq: number | null = null;
  for (const event of events) {
    if (typeof event.seq === 'number' && Number.isSafeInteger(event.seq) && event.seq > 0) {
      if (minSeq === null || event.seq < minSeq) minSeq = event.seq;
      if (maxSeq === null || event.seq > maxSeq) maxSeq = event.seq;
    }
  }
  return { minSeq, maxSeq };
}

function extractProjects(
  snap: Snapshot | null,
  events: EventRow[],
  prev: string[],
): string[] {
  const found = new Set<string>();
  for (const p of prev) {
    if (SAFE_PROJECT_RE.test(p)) found.add(p);
  }
  for (const e of events) {
    const pid = e.entity_json.project_id;
    if (typeof pid === 'string' && SAFE_PROJECT_RE.test(pid)) found.add(pid);
  }
  for (const n of snap?.nodes ?? []) {
    if (typeof n.project_id === 'string' && SAFE_PROJECT_RE.test(n.project_id)) {
      found.add(n.project_id);
    }
    for (const pid of n.project_ids ?? []) {
      if (typeof pid === 'string' && SAFE_PROJECT_RE.test(pid)) found.add(pid);
    }
  }
  return [...found].sort();
}

function normalizeProjectScope(raw: string | undefined): { valid: boolean; value: string | undefined } {
  if (raw === undefined || raw === '') return { valid: true, value: undefined };
  if (SAFE_PROJECT_RE.test(raw)) return { valid: true, value: raw };
  return { valid: false, value: undefined };
}

interface RefreshOptions {
  projectId?: string;
  resetHistory?: boolean;
  preserveResetNotice?: boolean;
}

interface LoadMoreOptions {
  projectId?: string;
  limit?: number;
}

interface CockpitState {
  snapshot: Snapshot | null;
  selected: string | null;
  error: string | null;
  busy: boolean;
  loadingMore: boolean;
  pageCursor: string | null;
  cursorProjectId: string | undefined;
  lastSeq: number | null;
  hasMoreEvents: boolean;
  paginationSupported: boolean;
  paginationNotice: string | null;
  resetNotice: string | null;
  knownProjects: string[];
  serverProjectId: string;
  setSelected: (id: string | null) => void;
  dismissResetNotice: () => void;
  setServerProjectScope: (projectId: string) => Promise<void>;
  refresh: (opts?: RefreshOptions) => Promise<void>;
  loadMoreEvents: (opts?: LoadMoreOptions) => Promise<void>;
  open: () => Promise<string>;
}

const mock =
  import.meta.env.VITE_BUILD_MOCK === '1' &&
  new URLSearchParams(location.search).get('mock') === '1';

export const useCockpit = create<CockpitState>((set, get) => ({
  snapshot: null,
  selected: null,
  error: null,
  busy: false,
  loadingMore: false,
  pageCursor: null,
  cursorProjectId: undefined,
  lastSeq: null,
  hasMoreEvents: false,
  paginationSupported: true,
  paginationNotice: null,
  resetNotice: null,
  knownProjects: [],
  serverProjectId: '',
  setSelected: id => set({ selected: id }),
  dismissResetNotice: () => set({ resetNotice: null }),
  setServerProjectScope: async (projectId: string) => {
    const normalized = normalizeProjectScope(projectId);
    if (!normalized.valid) {
      set({ error: '无效项目筛选标识' });
      return;
    }
    set({
      serverProjectId: normalized.value ?? '',
      pageCursor: null,
      cursorProjectId: undefined,
      lastSeq: null,
      paginationNotice: null,
    });
    await get().refresh({ projectId: normalized.value ?? '', resetHistory: true });
  },
  refresh: async (opts?: RefreshOptions) => {
    if (get().busy) return;
    set({ busy: true });
    try {
      if (import.meta.env.VITE_BUILD_MOCK === '1' && mock && !window.orca) {
        const { syntheticSnapshot } = await import('../../../tests/fixtures/synthetic');
        const snap = syntheticSnapshot();
        const bounds = computeSeqBounds(snap.events);
        set(state => ({
          snapshot: snap,
          error: null,
          pageCursor: null,
          cursorProjectId: undefined,
          lastSeq: bounds.maxSeq,
          hasMoreEvents: false,
          paginationSupported: false,
          paginationNotice: '当前为演示/离线快照模式，服务端 events.page 未连接',
          resetNotice: opts?.preserveResetNotice ? state.resetNotice : null,
          knownProjects: extractProjects(snap, snap.events, state.knownProjects),
        }));
        return;
      }

      if (!window.orca?.plugin?.request) {
        throw new Error('未连接 Orca；请在 Orca 主区打开此视图。');
      }

      const rawProject = opts?.projectId !== undefined ? opts.projectId : get().serverProjectId;
      const scope = normalizeProjectScope(rawProject);
      if (!scope.valid) {
        throw new Error('无效项目筛选标识');
      }
      const effectiveProjectId = scope.value;
      const reqInput: IpcRequests['snapshot.get']['input'] = effectiveProjectId
        ? { project_id: effectiveProjectId }
        : {};
      const data = (await window.orca.plugin.request(
        'snapshot.get',
        reqInput,
      )) as IpcRequests['snapshot.get']['output'];

      const state = get();
      const scopeChanged =
        (state.serverProjectId || undefined) !== effectiveProjectId;
      const resetRequired = data.reset_required === true;
      const shouldReplace = resetRequired || Boolean(opts?.resetHistory) || scopeChanged;
      const incomingEvents = Array.isArray(data.events) ? data.events : [];
      const existingEvents =
        !shouldReplace && state.snapshot?.events ? state.snapshot.events : [];
      const mergedEvents = shouldReplace
        ? mergeEventRows([], incomingEvents)
        : mergeEventRows(existingEvents, incomingEvents);

      const bounds = computeSeqBounds(mergedEvents);
      const nextCursor =
        data.next_cursor !== undefined && data.next_cursor !== null
          ? data.next_cursor
          : shouldReplace
            ? null
            : state.cursorProjectId === effectiveProjectId
              ? state.pageCursor
              : null;
      const nextHasMore =
        Boolean(data.has_more) ||
        (bounds.minSeq !== null && bounds.minSeq > 1) ||
        (!shouldReplace && state.hasMoreEvents);
      const nextResetNotice = resetRequired
        ? '检测到事件仓保留期裁剪或序号重置（reset_required），已重同步至最新快照基线。'
        : opts?.preserveResetNotice
          ? state.resetNotice
          : null;

      set({
        snapshot: {
          ...data,
          events: mergedEvents,
          next_cursor: nextCursor,
          has_more: nextHasMore,
          reset_required: resetRequired,
        },
        error: null,
        pageCursor: nextCursor,
        cursorProjectId: nextCursor !== null ? effectiveProjectId : shouldReplace ? undefined : state.cursorProjectId,
        lastSeq: bounds.maxSeq,
        hasMoreEvents: nextHasMore,
        resetNotice: nextResetNotice,
        serverProjectId: effectiveProjectId ?? '',
        knownProjects: extractProjects(data, mergedEvents, state.knownProjects),
      });
    } catch (e) {
      set({ error: String(e) });
    } finally {
      set({ busy: false });
    }
  },
  loadMoreEvents: async (opts?: LoadMoreOptions) => {
    if (get().loadingMore) return;
    if (!window.orca?.plugin?.request) {
      set({
        paginationSupported: false,
        hasMoreEvents: false,
        paginationNotice: '当前为演示/离线快照模式，服务端 events.page 未连接',
      });
      return;
    }

    const rawProject = opts?.projectId !== undefined ? opts.projectId : get().serverProjectId;
    const scope = normalizeProjectScope(rawProject);
    if (!scope.valid) {
      set({ paginationNotice: '项目筛选标识无效，已跳过分页请求' });
      return;
    }
    const effectiveProjectId = scope.value;
    const limit = Math.max(1, Math.min(1000, Math.floor(opts?.limit ?? DEFAULT_EVENTS_PAGE_LIMIT)));

    set({ loadingMore: true });
    try {
      const current = get();
      const currentEvents = current.snapshot?.events ?? [];
      const bounds = computeSeqBounds(currentEvents);
      const baseProject = effectiveProjectId ? { project_id: effectiveProjectId } : {};
      // Never send both cursor and after_seq together so the worker never rejects a mismatch.
      let reqInput: IpcRequests['events.page']['input'];
      if (current.pageCursor && current.cursorProjectId === effectiveProjectId) {
        reqInput = { ...baseProject, cursor: current.pageCursor, limit };
      } else if (bounds.minSeq !== null && bounds.minSeq > 1) {
        reqInput = { ...baseProject, after_seq: 0, limit };
      } else {
        reqInput = { ...baseProject, after_seq: current.lastSeq ?? bounds.maxSeq ?? 0, limit };
      }

      const res = (await window.orca.plugin.request(
        'events.page',
        reqInput,
      )) as IpcRequests['events.page']['output'];
      const pageEvents = Array.isArray(res?.events) ? res.events : [];

      if (res?.reset_required) {
        const notice =
          '历史分页游标跨越保留裁剪或序号重置边界（reset_required），已自动刷新基线快照并合并裁剪缺口。';
        set({
          pageCursor: null,
          cursorProjectId: undefined,
          resetNotice: notice,
          paginationSupported: true,
        });

        try {
          const snapInput: IpcRequests['snapshot.get']['input'] = effectiveProjectId
            ? { project_id: effectiveProjectId }
            : {};
          const fresh = (await window.orca.plugin.request(
            'snapshot.get',
            snapInput,
          )) as IpcRequests['snapshot.get']['output'];
          const merged = mergeEventRows(Array.isArray(fresh.events) ? fresh.events : [], pageEvents);
          const mergedBounds = computeSeqBounds(merged);
          set(state => ({
            snapshot: {
              ...fresh,
              events: merged,
              next_cursor: fresh.next_cursor ?? null,
              has_more: Boolean(fresh.has_more),
              reset_required: true,
            },
            error: null,
            pageCursor: fresh.next_cursor ?? null,
            cursorProjectId: fresh.next_cursor ? effectiveProjectId : undefined,
            lastSeq: mergedBounds.maxSeq,
            hasMoreEvents: Boolean(fresh.has_more) || (mergedBounds.minSeq !== null && mergedBounds.minSeq > 1),
            paginationNotice: '已因 reset_required 重同步快照基线',
            resetNotice: notice,
            knownProjects: extractProjects(fresh, merged, state.knownProjects),
          }));
        } catch (refreshErr) {
          set(state => {
            const merged = state.snapshot
              ? mergeEventRows(state.snapshot.events, pageEvents)
              : pageEvents;
            return {
              snapshot: state.snapshot
                ? { ...state.snapshot, events: merged, reset_required: true }
                : state.snapshot,
              hasMoreEvents: Boolean(res.has_more),
              paginationNotice: `基线刷新失败：${String(refreshErr)}`,
              resetNotice: notice,
            };
          });
        }
        return;
      }

      const latestState = get();
      const latestSnap = latestState.snapshot;
      const baseEvents = latestSnap?.events ?? [];
      const merged = mergeEventRows(baseEvents, pageEvents);
      const addedCount = merged.length - baseEvents.length;
      const mergedBounds = computeSeqBounds(merged);
      const nextLastSeq =
        typeof res?.last_seq === 'number' && Number.isSafeInteger(res.last_seq)
          ? res.last_seq
          : mergedBounds.maxSeq;
      const nextCursor = res?.next_cursor ?? null;
      const hasMore = Boolean(res?.has_more);

      set({
        snapshot: latestSnap
          ? {
              ...latestSnap,
              events: merged,
              next_cursor: nextCursor,
              has_more: hasMore,
              reset_required: false,
            }
          : null,
        pageCursor: nextCursor,
        cursorProjectId: effectiveProjectId,
        lastSeq: nextLastSeq,
        hasMoreEvents: hasMore,
        paginationSupported: true,
        paginationNotice:
          addedCount > 0
            ? `已追加 ${addedCount} 条事件（共 ${merged.length} 条）`
            : hasMore
              ? '本页事件已合并去重，可继续加载后续分页'
              : '已同步全部可用分页记录',
        knownProjects: extractProjects(latestSnap, merged, latestState.knownProjects),
      });
    } catch (e) {
      const errText = String(e);
      if (UNSUPPORTED_IPC_RE.test(errText)) {
        set({
          paginationSupported: false,
          hasMoreEvents: false,
          paginationNotice: '宿主当前未启用 events.page 分页接口，已回退为快照窗口模式',
        });
      } else {
        set({ paginationNotice: `分页请求提示：${errText}` });
      }
    } finally {
      set({ loadingMore: false });
    }
  },
  open: async () => {
    if (!window.orca?.plugin?.request) {
      return '当前为浏览器预览，请在 Orca 中手动打开 .seatview 文件。';
    }
    try {
      return (
        (await window.orca.plugin.request('cockpit.open', {})) as IpcRequests['cockpit.open']['output']
      ).reason;
    } catch {
      return '请在 Orca 中手动打开已批准的 .seatview 锚点文件。';
    }
  },
}));

let started = false;
export function connect(view: 'editor' | 'panel') {
  if (started) return;
  started = true;
  void useCockpit.getState().refresh();
  if (window.orca) {
    const pulse = () =>
      void window.orca?.plugin.request('ui.heartbeat', { view, active_task: false }).catch(() => {});
    pulse();
    setInterval(pulse, 5000);
    window.orca.plugin.on('snapshot.changed', ({ version }) => {
      if (version !== useCockpit.getState().snapshot?.version) {
        void useCockpit.getState().refresh({ preserveResetNotice: true });
      }
    });
    setInterval(() => void useCockpit.getState().refresh({ preserveResetNotice: true }), 15000);
  }
}
