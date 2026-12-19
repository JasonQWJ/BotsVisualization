import type { EventRow } from '../../protocol';
import type { EventStore } from './event-store';

export interface EventPageRequest {
  cursor?: string | null;
  afterSeq?: number | null;
  limit?: number;
  project_id?: string;
  includeGaps?: boolean;
  maxBytes?: number;
}

export interface EventPageResult {
  events: EventRow[];
  nextCursor: string | null;
  hasMore: boolean;
  resetRequired: boolean;
}

export interface DecodedEventCursor {
  v: 1;
  seq: number;
  projectId?: string;
}

export const DEFAULT_PAGE_LIMIT = 200;
export const MAX_PAGE_LIMIT = 1000;
export const MIN_PAGE_BYTES = 4096;

const SAFE_ID_RE = /^[\w.:-]{1,160}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const ALLOWED_CURSOR_KEYS = new Set(['v', 'seq', 'p']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function encodeEventCursor(seq: number, projectId?: string): string {
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new Error('无效分页游标');
  }
  if (projectId !== undefined && !SAFE_ID_RE.test(projectId)) {
    throw new Error('无效项目筛选标识');
  }
  const payload = projectId !== undefined ? { v: 1 as const, seq, p: projectId } : { v: 1 as const, seq };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeEventCursor(cursor: string): DecodedEventCursor {
  if (
    typeof cursor !== 'string' ||
    cursor.length === 0 ||
    cursor.length > 512 ||
    !BASE64URL_RE.test(cursor)
  ) {
    throw new Error('无效分页游标');
  }
  let parsed: unknown;
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('无效分页游标');
  }
  if (!isPlainObject(parsed)) throw new Error('无效分页游标');
  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_CURSOR_KEYS.has(key)) throw new Error('无效分页游标');
  }
  if (parsed.v !== 1 || typeof parsed.seq !== 'number' || !Number.isSafeInteger(parsed.seq) || parsed.seq < 0) {
    throw new Error('无效分页游标');
  }
  if (parsed.p !== undefined) {
    if (typeof parsed.p !== 'string' || !SAFE_ID_RE.test(parsed.p)) {
      throw new Error('无效分页游标');
    }
    return { v: 1, seq: parsed.seq, projectId: parsed.p };
  }
  return { v: 1, seq: parsed.seq };
}

export function readEventPage(store: EventStore, request: EventPageRequest = {}): EventPageResult {
  return store.readPage(request);
}

/**
 * Worker-side pagination facade ready for future IPC wiring once src/protocol.ts freezes the RPC.
 */
export class EventPaginationService {
  constructor(private readonly getStore: () => EventStore | null) {}

  readPage(request: EventPageRequest = {}): EventPageResult {
    const store = this.getStore();
    if (!store) {
      return { events: [], nextCursor: null, hasMore: false, resetRequired: false };
    }
    return store.readPage(request);
  }
}
