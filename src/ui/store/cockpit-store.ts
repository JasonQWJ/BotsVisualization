import { create } from 'zustand';
import type {
  BotJumpRequest,
  BotJumpResult,
  BotSendRequest,
  BotSendResult,
  EventRow,
  IpcRequests,
  Snapshot,
} from '../../protocol';

interface OrcaBridge {
  document?: {
    get?: () => unknown;
    onDidChange?: (handler: (doc: unknown) => void) => { dispose: () => void };
  };
  plugin?: {
    request: (name: string, input: unknown, opts?: unknown) => Promise<unknown>;
    on: (name: string, handler: (payload: { version: number }) => void) => { dispose: () => void };
  };
}

declare global {
  interface Window {
    orca?: OrcaBridge;
  }
}

export function notifyEditorDocumentReady(): void {
  try {
    const maybePromise = window.orca?.document?.get?.();
    if (maybePromise && typeof (maybePromise as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(maybePromise).catch(() => {});
    }
  } catch {
    // Non-blocking custom editor document handshake for host readiness.
  }
}

export interface SeqRange {
  fromSeq: number;
  toSeq: number;
}

export interface PendingSeqHole {
  fromSeq: number;
  toSeq: number;
  fromIso: string;
  toIso: string;
}

const SAFE_PROJECT_RE = /^[\w.:-]{1,160}$/;
const DEFAULT_EVENTS_PAGE_LIMIT = 250;
const MAX_RETAINED_EVENTS = 20_000;
const UNSUPPORTED_IPC_RE = /unhandled|not registered|unknown|unsupported|no handler|method.*events\.page/i;

function isGapLike(row: EventRow): boolean {
  return row.evidence_type === 'gap' || row.type === 'gap';
}

function hasValidSeq(row: EventRow): row is EventRow & { seq: number } {
  return typeof row.seq === 'number' && Number.isSafeInteger(row.seq) && row.seq > 0;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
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
    const validSeq = hasValidSeq(row);
    if (seenIds.has(row.event_id) || (validSeq && seenSeqs.has(row.seq))) continue;
    seenIds.add(row.event_id);
    if (validSeq) seenSeqs.add(row.seq);
    merged.push(row);
  }

  for (const row of incoming) {
    if (!row || typeof row.event_id !== 'string') continue;
    const validSeq = hasValidSeq(row);
    if (seenIds.has(row.event_id) || (validSeq && seenSeqs.has(row.seq))) continue;
    seenIds.add(row.event_id);
    if (validSeq) seenSeqs.add(row.seq);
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
    if (hasValidSeq(event)) {
      if (minSeq === null || event.seq < minSeq) minSeq = event.seq;
      if (maxSeq === null || event.seq > maxSeq) maxSeq = event.seq;
    }
  }
  return { minSeq, maxSeq };
}

function collectRetentionRanges(events: EventRow[]): {
  ranges: SeqRange[];
  prunedThroughSeq: number;
} {
  const raw: SeqRange[] = [];
  let prunedThroughSeq = 0;
  for (const event of events) {
    if (!isGapLike(event)) continue;
    const payload = event.payload_redacted ?? {};
    if (payload.reason === 'pagination_unloaded') continue;
    const first = payload.first_seq;
    const last = payload.last_seq;
    if (isPositiveSafeInt(first) && isPositiveSafeInt(last)) {
      const fromSeq = Math.min(first, last);
      const toSeq = Math.max(first, last);
      raw.push({ fromSeq, toSeq });
      if (payload.reason === 'retention_trim' && toSeq > prunedThroughSeq) {
        prunedThroughSeq = toSeq;
      }
    } else if (payload.reason === 'retention_trim' && isPositiveSafeInt(last) && last > prunedThroughSeq) {
      prunedThroughSeq = last;
    }
  }
  raw.sort((a, b) => a.fromSeq - b.fromSeq || a.toSeq - b.toSeq);
  const merged: SeqRange[] = [];
  for (const r of raw) {
    const prev = merged.at(-1);
    if (prev && r.fromSeq <= prev.toSeq + 1) {
      prev.toSeq = Math.max(prev.toSeq, r.toSeq);
    } else {
      merged.push({ ...r });
    }
  }
  return { ranges: merged, prunedThroughSeq };
}

function isSeqRangeCovered(fromSeq: number, toSeq: number, ranges: SeqRange[]): boolean {
  if (fromSeq > toSeq) return true;
  return ranges.some(r => r.fromSeq <= fromSeq && r.toSeq >= toSeq);
}

function isPreWindowCovered(events: EventRow[]): boolean {
  const bounds = computeSeqBounds(events);
  if (bounds.minSeq === null || bounds.minSeq <= 1) return true;
  const { ranges, prunedThroughSeq } = collectRetentionRanges(events);
  if (bounds.minSeq <= prunedThroughSeq + 1) return true;
  return isSeqRangeCovered(1, bounds.minSeq - 1, ranges);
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
  refreshing: boolean;
  lastRefreshedAt: string | null;
  loadingMore: boolean;
  // Historical backfill state (decoupled from forward tail polling)
  backfillCursor: string | null;
  backfillTargetSeq: number | null;
  backfillLoadedSeq: number | null;
  backfillComplete: boolean;
  hasLoadedExtraPages: boolean;
  pendingSeqHole: PendingSeqHole | null;
  // Forward tail polling state
  tailCursor: string | null;
  tailCursorSeq: number | null;
  tailHasMore: boolean;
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
  jumpToBot: (input: BotJumpRequest) => Promise<BotJumpResult>;
  sendToBot: (input: BotSendRequest) => Promise<BotSendResult>;
}

const mock =
  import.meta.env.VITE_BUILD_MOCK === '1' &&
  new URLSearchParams(location.search).get('mock') === '1';

export const useCockpit = create<CockpitState>((set, get) => ({
  snapshot: null,
  selected: null,
  error: null,
  busy: false,
  refreshing: false,
  lastRefreshedAt: null,
  loadingMore: false,
  backfillCursor: null,
  backfillTargetSeq: null,
  backfillLoadedSeq: null,
  backfillComplete: true,
  hasLoadedExtraPages: false,
  pendingSeqHole: null,
  tailCursor: null,
  tailCursorSeq: null,
  tailHasMore: false,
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
      backfillCursor: null,
      backfillTargetSeq: null,
      backfillLoadedSeq: null,
      backfillComplete: true,
      hasLoadedExtraPages: false,
      pendingSeqHole: null,
      tailCursor: null,
      tailCursorSeq: null,
      tailHasMore: false,
      cursorProjectId: undefined,
      lastSeq: null,
      paginationNotice: null,
    });
    await get().refresh({ projectId: normalized.value ?? '', resetHistory: true });
  },
  refresh: async (opts?: RefreshOptions) => {
    if (get().busy) return;
    set({ busy: true, refreshing: true });
    try {
      if (import.meta.env.VITE_BUILD_MOCK === '1' && mock && !window.orca) {
        const { syntheticSnapshot } = await import('../../../tests/fixtures/synthetic');
        const snap = syntheticSnapshot();
        const bounds = computeSeqBounds(snap.events);
        const refreshedAt = new Date().toISOString();
        set(state => ({
          snapshot: snap,
          error: null,
          lastRefreshedAt: refreshedAt,
          backfillCursor: null,
          backfillTargetSeq: null,
          backfillLoadedSeq: null,
          backfillComplete: true,
          hasLoadedExtraPages: false,
          pendingSeqHole: null,
          tailCursor: null,
          tailCursorSeq: null,
          tailHasMore: false,
          cursorProjectId: undefined,
          lastSeq: bounds.maxSeq,
          hasMoreEvents: false,
          paginationSupported: false,
          paginationNotice: '当前为离线演示模式，仅展示已内置快照',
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
      const scopeChanged = (state.serverProjectId || undefined) !== effectiveProjectId;
      const resetRequired = data.reset_required === true;
      const isInitial = state.snapshot === null;
      const shouldResetHistory = isInitial || resetRequired || Boolean(opts?.resetHistory) || scopeChanged;
      const hasBackfillOrExtraPages = state.backfillLoadedSeq !== null || state.hasLoadedExtraPages;
      // Cleanly replace the default packed window on live refresh unless the user loaded extra pages.
      const shouldReplace = shouldResetHistory || !hasBackfillOrExtraPages;
      const incomingEvents = Array.isArray(data.events) ? data.events : [];
      const existingEvents =
        !shouldReplace && state.snapshot?.events ? state.snapshot.events : [];
      const mergedEvents = shouldReplace
        ? mergeEventRows([], incomingEvents)
        : mergeEventRows(existingEvents, incomingEvents);

      const incomingBounds = computeSeqBounds(incomingEvents);
      const mergedBounds = computeSeqBounds(mergedEvents);

      let nextBackfillCursor: string | null;
      let nextBackfillTargetSeq: number | null;
      let nextBackfillLoadedSeq: number | null;
      let nextBackfillComplete: boolean;
      let nextPendingSeqHole: PendingSeqHole | null;
      let nextTailCursor: string | null;
      let nextTailCursorSeq: number | null;
      let nextTailHasMore: boolean;

      if (shouldReplace) {
        const preCovered = isPreWindowCovered(mergedEvents);
        nextBackfillComplete = preCovered;
        nextBackfillCursor = null;
        nextBackfillLoadedSeq = null;
        nextBackfillTargetSeq = preCovered ? null : mergedBounds.minSeq;
        nextPendingSeqHole = null;
        nextTailCursor = data.next_cursor ?? null;
        nextTailCursorSeq = data.next_cursor ? mergedBounds.maxSeq : null;
        nextTailHasMore = Boolean(data.has_more);
      } else {
        // Keep mid-backfill state intact; never falsely mark complete just because minSeq became 1.
        const { ranges, prunedThroughSeq } = collectRetentionRanges(mergedEvents);
        const targetSeq = state.backfillTargetSeq ?? mergedBounds.minSeq;
        const retentionCoversTarget =
          targetSeq !== null &&
          (targetSeq <= prunedThroughSeq + 1 || isSeqRangeCovered(1, targetSeq - 1, ranges));
        const loadedClosesTarget =
          targetSeq !== null &&
          state.backfillLoadedSeq !== null &&
          (state.backfillLoadedSeq >= targetSeq - 1 ||
            isSeqRangeCovered(state.backfillLoadedSeq + 1, targetSeq - 1, ranges));

        nextBackfillComplete = state.backfillComplete || retentionCoversTarget || loadedClosesTarget;
        nextBackfillCursor = nextBackfillComplete ? null : state.backfillCursor;
        nextBackfillLoadedSeq = nextBackfillComplete ? null : state.backfillLoadedSeq;
        nextBackfillTargetSeq = nextBackfillComplete ? null : targetSeq;
        nextPendingSeqHole = nextBackfillComplete ? null : state.pendingSeqHole;

        // Never overwrite or regress an already-advanced forward pagination cursor.
        const hasTailCursor = state.tailCursor !== null && state.tailCursorSeq !== null;
        const keepAdvancedTail =
          hasTailCursor &&
          (incomingBounds.maxSeq === null || state.tailCursorSeq! > incomingBounds.maxSeq);
        const sameTailSeq =
          hasTailCursor &&
          incomingBounds.maxSeq !== null &&
          state.tailCursorSeq === incomingBounds.maxSeq;

        if (keepAdvancedTail) {
          nextTailCursor = state.tailCursor;
          nextTailCursorSeq = state.tailCursorSeq;
          nextTailHasMore = state.tailHasMore;
        } else if (sameTailSeq) {
          nextTailCursor = state.tailCursor;
          nextTailCursorSeq = state.tailCursorSeq;
          nextTailHasMore = state.tailHasMore || Boolean(data.has_more);
        } else {
          nextTailCursor = data.next_cursor ?? state.tailCursor;
          nextTailCursorSeq = data.next_cursor ? incomingBounds.maxSeq : state.tailCursorSeq;
          nextTailHasMore = Boolean(data.has_more);
        }
      }

      const nextHasMore = !nextBackfillComplete || nextTailHasMore;
      const nextResetNotice = resetRequired
        ? '历史记录发生保留裁剪或基线切换，已自动同步到最新可用快照。'
        : opts?.preserveResetNotice
          ? state.resetNotice
          : null;
      const refreshedAt = new Date().toISOString();

      set({
        snapshot: {
          ...data,
          events: mergedEvents,
          next_cursor: nextTailCursor,
          has_more: nextHasMore,
          reset_required: resetRequired,
        },
        error: null,
        lastRefreshedAt: refreshedAt,
        backfillCursor: nextBackfillCursor,
        backfillTargetSeq: nextBackfillTargetSeq,
        backfillLoadedSeq: nextBackfillLoadedSeq,
        backfillComplete: nextBackfillComplete,
        hasLoadedExtraPages: shouldReplace ? false : state.hasLoadedExtraPages,
        pendingSeqHole: nextPendingSeqHole,
        tailCursor: nextTailCursor,
        tailCursorSeq: nextTailCursorSeq,
        tailHasMore: nextTailHasMore,
        cursorProjectId: effectiveProjectId,
        lastSeq: mergedBounds.maxSeq,
        hasMoreEvents: nextHasMore,
        resetNotice: nextResetNotice,
        serverProjectId: effectiveProjectId ?? '',
        knownProjects: extractProjects(data, mergedEvents, state.knownProjects),
      });
    } catch (e) {
      set({ error: String(e) });
    } finally {
      set({ busy: false, refreshing: false });
    }
  },
  loadMoreEvents: async (opts?: LoadMoreOptions) => {
    if (get().loadingMore) return;
    if (!window.orca?.plugin?.request) {
      set({
        paginationSupported: false,
        hasMoreEvents: false,
        paginationNotice: '当前为演示或离线快照模式，仅展示当前窗口记录',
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
      const sameCursorScope = current.cursorProjectId === effectiveProjectId;
      const isBackfill = !current.backfillComplete;

      // Never send both cursor and after_seq together so the worker never rejects a mismatch.
      let reqInput: IpcRequests['events.page']['input'];
      if (isBackfill) {
        if (sameCursorScope && current.backfillCursor) {
          reqInput = { ...baseProject, cursor: current.backfillCursor, limit };
        } else {
          reqInput = { ...baseProject, after_seq: 0, limit };
        }
      } else if (sameCursorScope && current.tailCursor) {
        reqInput = { ...baseProject, cursor: current.tailCursor, limit };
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
          '历史记录跨越保留裁剪或基线切换边界，已自动刷新最新快照并保留覆盖提示。';
        set({
          backfillCursor: null,
          backfillTargetSeq: null,
          backfillLoadedSeq: null,
          backfillComplete: true,
          hasLoadedExtraPages: false,
          pendingSeqHole: null,
          tailCursor: null,
          tailCursorSeq: null,
          tailHasMore: false,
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
          const preCovered = isPreWindowCovered(merged);
          const freshTailHasMore = Boolean(fresh.has_more);
          const nextHasMore = !preCovered || freshTailHasMore;
          set(state => ({
            snapshot: {
              ...fresh,
              events: merged,
              next_cursor: fresh.next_cursor ?? null,
              has_more: nextHasMore,
              reset_required: true,
            },
            error: null,
            backfillCursor: null,
            backfillTargetSeq: preCovered ? null : mergedBounds.minSeq,
            backfillLoadedSeq: null,
            backfillComplete: preCovered,
            pendingSeqHole: null,
            tailCursor: fresh.next_cursor ?? null,
            tailCursorSeq: fresh.next_cursor ? mergedBounds.maxSeq : null,
            tailHasMore: freshTailHasMore,
            cursorProjectId: effectiveProjectId,
            lastSeq: mergedBounds.maxSeq,
            hasMoreEvents: nextHasMore,
            paginationNotice: '已重新同步最新快照基线',
            resetNotice: notice,
            knownProjects: extractProjects(fresh, merged, state.knownProjects),
          }));
        } catch {
          set(state => {
            const merged = state.snapshot
              ? mergeEventRows(state.snapshot.events, pageEvents)
              : pageEvents;
            const mergedBounds = computeSeqBounds(merged);
            const preCovered = isPreWindowCovered(merged);
            const nextHasMore = !preCovered || Boolean(res.has_more);
            return {
              snapshot: state.snapshot
                ? { ...state.snapshot, events: merged, has_more: nextHasMore, reset_required: true }
                : state.snapshot,
              backfillComplete: preCovered,
              backfillTargetSeq: preCovered ? null : mergedBounds.minSeq,
              hasMoreEvents: nextHasMore,
              paginationNotice: '最新快照同步未完成，请稍后点击刷新重试',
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
      const pageBounds = computeSeqBounds(pageEvents);
      const mergedBounds = computeSeqBounds(merged);
      const pageMaxSeq = isPositiveSafeInt(res?.last_seq) ? res.last_seq : pageBounds.maxSeq;

      if (isBackfill) {
        const { ranges, prunedThroughSeq } = collectRetentionRanges(merged);
        const targetSeq = latestState.backfillTargetSeq ?? bounds.minSeq;
        const nextLoadedSeq = Math.max(latestState.backfillLoadedSeq ?? 0, pageMaxSeq ?? 0);
        const reachedTarget =
          targetSeq !== null &&
          (nextLoadedSeq >= targetSeq - 1 ||
            targetSeq <= prunedThroughSeq + 1 ||
            isSeqRangeCovered(nextLoadedSeq + 1, targetSeq - 1, ranges));
        const exhausted = !res?.has_more || pageEvents.length === 0 || !res?.next_cursor;
        const doneBackfill = reachedTarget || exhausted;

        let nextPendingSeqHole: PendingSeqHole | null = null;
        if (!doneBackfill && nextLoadedSeq > 0 && targetSeq !== null && nextLoadedSeq < targetSeq - 1) {
          const leftCandidates = merged.filter(e => hasValidSeq(e) && e.seq <= nextLoadedSeq);
          const rightCandidates = merged.filter(e => hasValidSeq(e) && e.seq >= targetSeq);
          const leftEv = leftCandidates.at(-1);
          const rightEv = rightCandidates[0];
          const fallbackIso = latestSnap?.generated_at ?? new Date().toISOString();
          nextPendingSeqHole = {
            fromSeq: nextLoadedSeq + 1,
            toSeq: targetSeq - 1,
            fromIso: leftEv?.observed_at ?? rightEv?.observed_at ?? fallbackIso,
            toIso: rightEv?.observed_at ?? leftEv?.observed_at ?? fallbackIso,
          };
        }

        const nextHasMore = !doneBackfill || latestState.tailHasMore;
        set({
          snapshot: latestSnap
            ? {
                ...latestSnap,
                events: merged,
                next_cursor: latestState.tailCursor,
                has_more: nextHasMore,
                reset_required: false,
              }
            : null,
          backfillCursor: doneBackfill ? null : (res?.next_cursor ?? null),
          backfillTargetSeq: doneBackfill ? null : targetSeq,
          backfillLoadedSeq: doneBackfill ? null : nextLoadedSeq,
          backfillComplete: doneBackfill,
          hasLoadedExtraPages:
            merged.length > 0 &&
            (addedCount > 0 || !doneBackfill || latestState.hasLoadedExtraPages),
          pendingSeqHole: nextPendingSeqHole,
          cursorProjectId: effectiveProjectId,
          lastSeq: mergedBounds.maxSeq,
          hasMoreEvents: nextHasMore,
          paginationSupported: true,
          paginationNotice: doneBackfill
            ? `历史记录已补齐（共 ${merged.length} 条）`
            : nextPendingSeqHole
              ? `已加载 ${addedCount} 条历史记录（共 ${merged.length} 条），仍有未加载区间`
              : `已加载 ${addedCount} 条历史记录（共 ${merged.length} 条）`,
          knownProjects: extractProjects(latestSnap, merged, latestState.knownProjects),
        });
      } else {
        const nextTailCursor = res?.next_cursor ?? latestState.tailCursor;
        const nextTailCursorSeq =
          Math.max(latestState.tailCursorSeq ?? 0, pageMaxSeq ?? 0, mergedBounds.maxSeq ?? 0) || null;
        const nextTailHasMore = Boolean(res?.has_more);
        const nextLastSeq = Math.max(mergedBounds.maxSeq ?? 0, pageMaxSeq ?? 0) || mergedBounds.maxSeq;

        set({
          snapshot: latestSnap
            ? {
                ...latestSnap,
                events: merged,
                next_cursor: nextTailCursor,
                has_more: nextTailHasMore,
                reset_required: false,
              }
            : null,
          backfillComplete: true,
          hasLoadedExtraPages: addedCount > 0 || latestState.hasLoadedExtraPages,
          pendingSeqHole: null,
          tailCursor: nextTailCursor,
          tailCursorSeq: nextTailCursorSeq,
          tailHasMore: nextTailHasMore,
          cursorProjectId: effectiveProjectId,
          lastSeq: nextLastSeq,
          hasMoreEvents: nextTailHasMore,
          paginationSupported: true,
          paginationNotice:
            addedCount > 0
              ? `已追加 ${addedCount} 条事件（共 ${merged.length} 条）`
              : nextTailHasMore
                ? '本页事件已合并去重，可继续加载后续分页'
                : '已同步全部可用分页记录',
          knownProjects: extractProjects(latestSnap, merged, latestState.knownProjects),
        });
      }
    } catch (e) {
      const errText = String(e);
      if (UNSUPPORTED_IPC_RE.test(errText)) {
        set({
          paginationSupported: false,
          hasMoreEvents: false,
          paginationNotice: '当前宿主未启用历史分页，仅展示快照窗口记录',
        });
      } else {
        set({ paginationNotice: '暂时无法加载更多记录，请稍后重试' });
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
  jumpToBot: async (input: BotJumpRequest) => {
    if (!window.orca?.plugin?.request) {
      return {
        ok: false,
        seat: input.seat,
        bot_name: null,
        chat_id: null,
        reason: '当前为预览模式，请在 Orca 中点击跳转会话。',
        code: 'preview_mode',
      };
    }
    try {
      return (await window.orca.plugin.request(
        'bot.jump',
        input,
      )) as IpcRequests['bot.jump']['output'];
    } catch {
      return {
        ok: false,
        seat: input.seat,
        bot_name: null,
        chat_id: null,
        reason: '暂时无法跳转该 Bot 会话，请确认 Orca 正在运行。',
        code: 'ipc_error',
      };
    }
  },
  sendToBot: async (input: BotSendRequest) => {
    if (!window.orca?.plugin?.request) {
      return {
        ok: false,
        seat: input.seat,
        bot_name: null,
        reason: '当前为预览模式，请在 Orca 中发送消息。',
        code: 'preview_mode',
      };
    }
    try {
      return (await window.orca.plugin.request(
        'bot.send',
        input,
      )) as IpcRequests['bot.send']['output'];
    } catch {
      return {
        ok: false,
        seat: input.seat,
        bot_name: null,
        reason: '暂时无法发送消息，请稍后重试。',
        code: 'ipc_error',
      };
    }
  },
}));

let started = false;
export function connect(view: 'editor' | 'panel') {
  if (started) return;
  started = true;
  void useCockpit.getState().refresh();
  if (window.orca?.plugin) {
    const pulse = () =>
      void window.orca?.plugin?.request('ui.heartbeat', { view, active_task: false }).catch(() => {});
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
