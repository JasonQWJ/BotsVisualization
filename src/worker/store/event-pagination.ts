import {
  SNAPSHOT_LIMIT_BYTES,
  type EventRow,
  type EventsPageRequest,
  type EventsPageResponse,
} from '../../protocol';
import { toStrictJsonValue } from '../domain/json-value';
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
/** Reserve headroom below SNAPSHOT_LIMIT_BYTES so snake_case IPC wrapper fields stay <= 512 KiB. */
export const IPC_PAGE_WRAPPER_RESERVE_BYTES = 64;
export const IPC_MAX_PAGE_BYTES = SNAPSHOT_LIMIT_BYTES - IPC_PAGE_WRAPPER_RESERVE_BYTES;

const SAFE_ID_RE = /^[\w.:-]{1,160}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const ALLOWED_CURSOR_KEYS = new Set(['v', 'seq', 'p']);
const ALLOWED_IPC_PAGE_KEYS = new Set(['project_id', 'cursor', 'after_seq', 'limit']);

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

function validateIpcPageInput(input: unknown): EventPageRequest {
  if (input === undefined || input === null) {
    return { includeGaps: true, maxBytes: IPC_MAX_PAGE_BYTES };
  }
  if (!isPlainObject(input)) {
    throw new Error('无效分页请求');
  }
  for (const key of Object.keys(input)) {
    if (!ALLOWED_IPC_PAGE_KEYS.has(key)) {
      throw new Error('无效分页请求字段');
    }
  }
  const projectId =
    input.project_id === undefined || input.project_id === ''
      ? undefined
      : typeof input.project_id === 'string'
        ? input.project_id
        : (() => {
            throw new Error('无效项目筛选标识');
          })();
  return {
    project_id: projectId,
    cursor: input.cursor as string | null | undefined,
    afterSeq: input.after_seq as number | null | undefined,
    limit: input.limit as number | undefined,
    includeGaps: true,
    maxBytes: IPC_MAX_PAGE_BYTES,
  };
}

export function readIpcEventPage(store: EventStore, input?: EventsPageRequest): EventsPageResponse {
  const req = validateIpcPageInput(input);
  const result = store.readPage(req);
  const decodedProject = req.project_id ?? (req.cursor ? decodeEventCursor(req.cursor).projectId : undefined);
  const response: EventsPageResponse = {
    events: [...result.events],
    next_cursor: result.nextCursor,
    last_seq: result.resetRequired
      ? null
      : (result.events.at(-1)?.seq ?? (result.nextCursor ? decodeEventCursor(result.nextCursor).seq : null)),
    has_more: result.hasMore,
    reset_required: result.resetRequired,
  };

  while (Buffer.byteLength(JSON.stringify(response), 'utf8') > SNAPSHOT_LIMIT_BYTES) {
    if (response.events.length === 0) {
      throw new Error('单条事件超过分页字节上限');
    }
    response.events.pop();
    response.has_more = true;
    const tail = response.events.at(-1);
    if (response.reset_required) {
      response.next_cursor = null;
      response.last_seq = null;
    } else if (typeof tail?.seq === 'number' && Number.isSafeInteger(tail.seq)) {
      response.last_seq = tail.seq;
      response.next_cursor = encodeEventCursor(tail.seq, decodedProject);
    } else {
      const fallbackSeq = req.afterSeq ?? (req.cursor ? decodeEventCursor(req.cursor).seq : null);
      response.last_seq = fallbackSeq;
      response.next_cursor = fallbackSeq && fallbackSeq > 0 ? encodeEventCursor(fallbackSeq, decodedProject) : null;
    }
  }

  return toStrictJsonValue(response) as unknown as EventsPageResponse;
}

/**
 * Worker-side pagination service wired to the frozen `events.page` IPC contract.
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

  readIpcPage(input?: EventsPageRequest): EventsPageResponse {
    const store = this.getStore();
    if (!store) {
      validateIpcPageInput(input);
      return { events: [], next_cursor: null, last_seq: null, has_more: false, reset_required: false };
    }
    return readIpcEventPage(store, input);
  }
}
