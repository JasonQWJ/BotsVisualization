import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  SEATS,
  type EventRow,
  type Entities,
  type JsonValue,
  type LinkRow,
  type SeatId,
} from '../../protocol';
import { applyEventDisplayFields, sanitizeDisplayText } from '../domain/display';
import {
  openReadOnly,
  probe,
  verifyScopedSchema,
  type ScopedTableSpec,
} from './schema-probe';
import { safeIdentifier, withPage, type BaseProfile, type Cursor } from './paged-sqlite';

export const ORCA_ORCHESTRATION_TABLES = [
  'messages',
  'bot_requests',
  'dispatch_contexts',
  'worker_dispatches',
  'worker_dock_facts',
  'tasks',
] as const;
export type OrchestrationTableName = (typeof ORCA_ORCHESTRATION_TABLES)[number];

export interface MultiTableCursor {
  kind: 'multi_v1';
  tables: Partial<Record<OrchestrationTableName, Cursor | null>>;
}

export interface ApprovedProfile extends BaseProfile {
  stateColumn: string;
  projectColumn?: string;
  botColumn?: string;
  sessionColumn?: string;
  itemColumn?: string;
  taskColumn?: string;
  dispatchColumn?: string;
  seatColumn?: string;
  dependencyFromTaskColumn?: string;
  dependencyToTaskColumn?: string;
  messageFromTaskColumn?: string;
  messageToTaskColumn?: string;
}

export interface OrcaOrchestrationProfile {
  mode: 'orca_v1';
  fingerprint: string;
  file?: string;
  tables?: readonly OrchestrationTableName[];
  botSeatMap?: Partial<Record<string, SeatId>>;
  worktreeProjectMap?: Record<string, string>;
}

export type OrchestrationProfile = ApprovedProfile | OrcaOrchestrationProfile;

export interface LegacyOrchestrationScanResult {
  fingerprint: string;
  events: EventRow[];
  reason: string;
  links: LinkRow[];
  nextCursor: Cursor | null;
  hasMore: boolean;
}

export interface OrcaOrchestrationScanResult {
  fingerprint: string;
  events: EventRow[];
  reason: string;
  links: LinkRow[];
  nextCursor: MultiTableCursor | null;
  hasMore: boolean;
}

export interface OrchestrationScanResult {
  fingerprint: string;
  events: EventRow[];
  reason: string;
  links: LinkRow[];
  nextCursor: Cursor | MultiTableCursor | null;
  hasMore: boolean;
}

const SAFE_ID_RE = /^[\w.:-]{1,160}$/;
const SAFE_PROJECT_RE = /^[\w.-]{4,128}$/;
const SAFE_MODEL_RE = /^[A-Za-z0-9._:/-]{1,64}$/;
const SAFE_ENUM_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const ORCA_SESSION_PREFIX_RE = /^orca_session_id:([\w.:-]{1,160})$/i;
const DISPATCH_PREFIX_RE = /^dispatch:([\w.:-]{1,160})$/i;
const MAX_BATCH_EVENTS = 500;
const MAX_BATCH_BYTES = 200 * 1024;
const MAX_DEP_ITEMS = 64;
const SEAT_SET = new Set<string>(SEATS);
const TABLE_SET = new Set<string>(ORCA_ORCHESTRATION_TABLES);

const STATE_WORKING = new Set([
  'working',
  'running',
  'active',
  'in_progress',
  'starting',
  'dispatched',
  'started',
]);
const STATE_WAITING = new Set([
  'waiting',
  'waiting_human',
  'pending',
  'queued',
  'paused',
  'awaiting',
  'open',
]);
const STATE_BLOCKED = new Set(['blocked', 'stuck']);
const STATE_DONE = new Set(['done', 'completed', 'succeeded', 'settled']);
const STATE_FAILED = new Set(['failed', 'error', 'errored', 'timed_out', 'aborted', 'interrupted']);
const STATE_IDLE = new Set(['idle', 'stopped', 'resting', 'cancelled', 'canceled', 'closed']);

const REQUIRED_COLUMNS: Record<OrchestrationTableName, readonly string[]> = {
  messages: [
    'id',
    'run_id',
    'from_handle',
    'to_handle',
    'type',
    'thread_id',
    'read',
    'sequence',
    'created_at',
    'delivered_at',
    'reply_to',
  ],
  bot_requests: [
    'message_id',
    'root_key',
    'from_bot_id',
    'to_bot_id',
    'purpose',
    'depth',
    'created_at',
    'taken_by',
    'awaiting',
  ],
  dispatch_contexts: [
    'id',
    'run_id',
    'task_id',
    'status',
    'failure_count',
    'depth',
    'dispatched_at',
    'completed_at',
    'created_at',
    'last_heartbeat_at',
    'retry_of_dispatch_id',
    'creator_dispatch_id',
    'assignee_orca_session_id',
    'creator_orca_session_id',
    'for_message_id',
    'follow_up_of_dispatch_id',
  ],
  worker_dispatches: [
    'dispatch_id',
    'runtime_epoch',
    'state',
    'stage',
    'worktree_id',
    'created_at',
    'updated_at',
  ],
  worker_dock_facts: ['dispatch_id', 'source', 'home', 'state', 'changed_at', 'report_id', 'model'],
  tasks: ['id', 'run_id', 'parent_id', 'status', 'deps', 'created_at', 'completed_at'],
};

export const ORCA_ORCHESTRATION_SCHEMA_ALLOWLIST: Record<string, ScopedTableSpec> = {
  messages: {
    required: REQUIRED_COLUMNS.messages,
    optional: ['subject'],
  },
  bot_requests: {
    required: REQUIRED_COLUMNS.bot_requests,
  },
  dispatch_contexts: {
    required: REQUIRED_COLUMNS.dispatch_contexts,
  },
  worker_dispatches: {
    required: REQUIRED_COLUMNS.worker_dispatches,
  },
  worker_dock_facts: {
    required: REQUIRED_COLUMNS.worker_dock_facts,
  },
  tasks: {
    required: REQUIRED_COLUMNS.tasks,
    optional: ['task_title', 'display_name'],
  },
  open_bot_requests: {
    optional: ['message_id'],
  },
  bot_request_outcomes: {
    optional: ['message_id', 'outcome', 'recorded_at'],
  },
};

function safeId(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_ID_RE.test(value) ? value : undefined;
}

function safeEnumToken(value: unknown): string | null {
  return typeof value === 'string' && SAFE_ENUM_RE.test(value) ? value : null;
}

function safeModel(value: unknown): string | null {
  return typeof value === 'string' && SAFE_MODEL_RE.test(value) ? value : null;
}

function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function safeIsoTime(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 8.64e15) {
    return new Date(value).toISOString();
  }
  if (typeof value === 'string' && value.length > 0 && value.length <= 64) {
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
      ? `${value.replace(' ', 'T')}Z`
      : value;
    const ms = Date.parse(normalized);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return null;
}

function checkCursorVal(value: unknown, expectedType: 'integer' | 'text'): value is string | number {
  if (expectedType === 'integer') {
    return typeof value === 'number' && Number.isSafeInteger(value);
  }
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

function isMultiTableCursor(cursor: Cursor | MultiTableCursor | null | undefined): cursor is MultiTableCursor {
  return Boolean(cursor && typeof cursor === 'object' && 'kind' in cursor && cursor.kind === 'multi_v1');
}

export function stripOrcaSessionPrefix(handle: unknown): string | null {
  if (typeof handle !== 'string') return null;
  const match = ORCA_SESSION_PREFIX_RE.exec(handle);
  return match ? match[1] : null;
}

export function extractDispatchHandleId(handle: unknown): string | null {
  if (typeof handle !== 'string') return null;
  const match = DISPATCH_PREFIX_RE.exec(handle);
  return match ? match[1] : null;
}

export function extractSafeWorktreeProjectId(
  worktreeId: unknown,
  map?: Record<string, string>,
): string | undefined {
  if (typeof worktreeId !== 'string' || worktreeId.length === 0) return undefined;
  if (map && Object.prototype.hasOwnProperty.call(map, worktreeId)) {
    const mapped = map[worktreeId];
    if (typeof mapped === 'string' && SAFE_ID_RE.test(mapped) && !mapped.includes('/') && !mapped.includes('\\')) {
      return mapped;
    }
  }
  const sep = worktreeId.indexOf('::');
  const candidate = sep >= 0 ? worktreeId.slice(0, sep) : worktreeId;
  if (
    candidate.includes('/') ||
    candidate.includes('\\') ||
    !SAFE_PROJECT_RE.test(candidate)
  ) {
    return undefined;
  }
  if (map && Object.prototype.hasOwnProperty.call(map, candidate)) {
    const mapped = map[candidate];
    if (typeof mapped === 'string' && SAFE_ID_RE.test(mapped) && !mapped.includes('/') && !mapped.includes('\\')) {
      return mapped;
    }
  }
  return candidate;
}

export function normalizeOrcaState(raw: unknown): string {
  if (typeof raw !== 'string') return 'unknown';
  const lowered = raw.trim().toLowerCase();
  if (STATE_WORKING.has(lowered)) return 'working';
  if (STATE_WAITING.has(lowered)) return 'waiting';
  if (STATE_BLOCKED.has(lowered)) return 'blocked';
  if (STATE_DONE.has(lowered)) return 'done';
  if (STATE_FAILED.has(lowered)) return 'failed';
  if (STATE_IDLE.has(lowered)) return 'idle';
  return 'unknown';
}

function hasColumns(
  tables: Record<string, { name: string; type: string }[]>,
  tableName: string,
  required: readonly string[],
): boolean {
  const cols = tables[tableName];
  if (!cols) return false;
  const colSet = new Set(cols.map(c => c.name));
  return required.every(col => colSet.has(col));
}

function safeParseDepIds(raw: unknown): string[] {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 8192) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const deps: string[] = [];
  for (const item of parsed) {
    if (deps.length >= MAX_DEP_ITEMS) break;
    const id = safeId(item);
    if (id) deps.push(id);
  }
  return [...new Set(deps)];
}

function validBotSeat(botId: string | undefined, botSeatMap?: Partial<Record<string, SeatId>>): SeatId | undefined {
  if (!botId || !botSeatMap || !Object.prototype.hasOwnProperty.call(botSeatMap, botId)) {
    return undefined;
  }
  const seat = botSeatMap[botId];
  return typeof seat === 'string' && SEAT_SET.has(seat) ? (seat as SeatId) : undefined;
}

function queryTableRows(
  db: DatabaseSync,
  table: OrchestrationTableName,
  columns: readonly string[],
  revCol: string,
  idCol: string,
  revType: 'integer' | 'text',
  cursor: Cursor | null,
  limit: number,
): { rows: Record<string, unknown>[]; hasMoreInTable: boolean } {
  const safeTable = safeIdentifier(table);
  const safeRev = safeIdentifier(revCol);
  const safeIdCol = safeIdentifier(idCol);
  const selectList = columns.map(safeIdentifier).join(', ');
  const where = cursor ? `WHERE (${safeRev} > ? OR (${safeRev} = ? AND ${safeIdCol} > ?))` : '';
  const stmt = db.prepare(
    `SELECT ${selectList} FROM ${safeTable} ${where} ORDER BY ${safeRev} ASC, ${safeIdCol} ASC LIMIT ?`,
  );
  const fetchLimit = limit + 1;
  const rows = (
    cursor ? stmt.all(cursor.revision, cursor.revision, cursor.id, fetchLimit) : stmt.all(fetchLimit)
  ) as Record<string, unknown>[];
  for (const row of rows.slice(0, limit)) {
    if (!checkCursorVal(row[revCol], revType) || !checkCursorVal(row[idCol], 'text')) {
      throw new Error('无效游标值；已停止且不推进游标');
    }
  }
  for (let i = 1; i < rows.length; i++) {
    if (rows[i][revCol] === rows[i - 1][revCol] && rows[i][idCol] === rows[i - 1][idCol]) {
      throw new Error('游标键不唯一；已停止且不推进游标');
    }
  }
  return { rows: rows.slice(0, limit), hasMoreInTable: rows.length > limit };
}

export async function scanOrchestrationOrcaV1(
  file: string,
  roots: string[],
  profile: OrcaOrchestrationProfile,
  cursor: MultiTableCursor | Cursor | null = null,
): Promise<OrcaOrchestrationScanResult> {
  const requestedTables = profile.tables ?? ORCA_ORCHESTRATION_TABLES;
  for (const t of requestedTables) {
    if (!TABLE_SET.has(t)) {
      throw Object.assign(new Error('未批准的编排表'), {
        code: 'SCHEMA_MISMATCH',
        reasonCode: 'unapproved_table',
      });
    }
  }

  const db = await openReadOnly(file, roots);
  try {
    const schema = probe(db);
    for (const tableName of requestedTables) {
      if (!hasColumns(schema.tables, tableName, REQUIRED_COLUMNS[tableName])) {
        throw Object.assign(new Error('映射字段缺失'), {
          code: 'SCHEMA_MISMATCH',
          reasonCode: 'missing_required_column',
        });
      }
    }
    const { scopedFingerprint } = verifyScopedSchema(
      schema,
      profile.fingerprint,
      ORCA_ORCHESTRATION_SCHEMA_ALLOWLIST,
    );

    const at = new Date().toISOString();
    const prevTables: Partial<Record<OrchestrationTableName, Cursor | null>> = isMultiTableCursor(cursor)
      ? cursor.tables
      : {};
    const nextTables: Partial<Record<OrchestrationTableName, Cursor | null>> = { ...prevTables };

    // Lightweight allowlisted lookup maps from the same read-only snapshot.
    const hasTaskTitle = hasColumns(schema.tables, 'tasks', ['task_title']);
    const hasTaskDisplayName = hasColumns(schema.tables, 'tasks', ['display_name']);
    const hasMessageSubject = hasColumns(schema.tables, 'messages', ['subject']);

    const dispatchProjectMap = new Map<string, string>();
    if (hasColumns(schema.tables, 'worker_dispatches', ['dispatch_id', 'worktree_id'])) {
      const wdRows = db
        .prepare('SELECT "dispatch_id", "worktree_id" FROM "worker_dispatches"')
        .all() as { dispatch_id: unknown; worktree_id: unknown }[];
      for (const r of wdRows) {
        const dispatchId = safeId(r.dispatch_id);
        const projectId = extractSafeWorktreeProjectId(r.worktree_id, profile.worktreeProjectMap);
        if (dispatchId && projectId) dispatchProjectMap.set(dispatchId, projectId);
      }
    }

    const dispatchTaskMap = new Map<string, string>();
    const taskProjectMap = new Map<string, string>();
    if (hasColumns(schema.tables, 'dispatch_contexts', ['id', 'task_id'])) {
      const dcRows = db
        .prepare('SELECT "id", "task_id" FROM "dispatch_contexts"')
        .all() as { id: unknown; task_id: unknown }[];
      for (const r of dcRows) {
        const dispatchId = safeId(r.id);
        const taskId = safeId(r.task_id);
        if (dispatchId && taskId) {
          dispatchTaskMap.set(dispatchId, taskId);
          const projectId = dispatchProjectMap.get(dispatchId);
          if (projectId && !taskProjectMap.has(taskId)) {
            taskProjectMap.set(taskId, projectId);
          }
        }
      }
    }

    const taskTitleMap = new Map<string, string>();
    if ((hasTaskTitle || hasTaskDisplayName) && hasColumns(schema.tables, 'tasks', ['id'])) {
      const taskCols = [
        '"id"',
        ...(hasTaskTitle ? ['"task_title"'] : []),
        ...(hasTaskDisplayName ? ['"display_name"'] : []),
      ].join(', ');
      const tRows = db.prepare(`SELECT ${taskCols} FROM "tasks"`).all() as {
        id: unknown;
        task_title?: unknown;
        display_name?: unknown;
      }[];
      for (const r of tRows) {
        const tid = safeId(r.id);
        if (!tid) continue;
        const title =
          (hasTaskTitle ? sanitizeDisplayText(r.task_title) : null) ??
          (hasTaskDisplayName ? sanitizeDisplayText(r.display_name) : null);
        if (title) taskTitleMap.set(tid, title);
      }
    }

    const outcomeMap = new Map<string, { outcome: string; recordedAt: string | null }>();
    if (hasColumns(schema.tables, 'bot_request_outcomes', ['message_id', 'outcome', 'recorded_at'])) {
      const outRows = db
        .prepare('SELECT "message_id", "outcome", "recorded_at" FROM "bot_request_outcomes"')
        .all() as { message_id: unknown; outcome: unknown; recorded_at: unknown }[];
      for (const r of outRows) {
        const msgId = safeId(r.message_id);
        const outcome = safeEnumToken(r.outcome);
        if (msgId && outcome) {
          outcomeMap.set(msgId, { outcome, recordedAt: safeIsoTime(r.recorded_at) });
        }
      }
    }

    const openBotRequestIds = new Set<string>();
    if (hasColumns(schema.tables, 'open_bot_requests', ['message_id'])) {
      const openRows = db
        .prepare('SELECT "message_id" FROM "open_bot_requests"')
        .all() as { message_id: unknown }[];
      for (const r of openRows) {
        const msgId = safeId(r.message_id);
        if (msgId) openBotRequestIds.add(msgId);
      }
    }

    const botRequestMsgIds = new Set<string>();
    const includeBotRequests = requestedTables.includes('bot_requests');
    if (includeBotRequests && hasColumns(schema.tables, 'bot_requests', ['message_id'])) {
      const brRows = db
        .prepare('SELECT "message_id" FROM "bot_requests"')
        .all() as { message_id: unknown }[];
      for (const r of brRows) {
        const msgId = safeId(r.message_id);
        if (msgId) botRequestMsgIds.add(msgId);
      }
    }

    const msgHandlesMap = new Map<
      string,
      {
        fromSession: string | null;
        toSession: string | null;
        type: string | null;
        sequence: number | null;
        subject: string | null;
      }
    >();
    if (hasColumns(schema.tables, 'messages', ['id', 'from_handle', 'to_handle', 'type', 'sequence'])) {
      const msgCols = [
        '"id"',
        '"from_handle"',
        '"to_handle"',
        '"type"',
        '"sequence"',
        ...(hasMessageSubject ? ['"subject"'] : []),
      ].join(', ');
      const mhRows = db
        .prepare(`SELECT ${msgCols} FROM "messages"`)
        .all() as {
        id: unknown;
        from_handle: unknown;
        to_handle: unknown;
        type: unknown;
        sequence: unknown;
        subject?: unknown;
      }[];
      for (const r of mhRows) {
        const msgId = safeId(r.id);
        if (!msgId) continue;
        msgHandlesMap.set(msgId, {
          fromSession: stripOrcaSessionPrefix(r.from_handle),
          toSession: stripOrcaSessionPrefix(r.to_handle),
          type: safeEnumToken(r.type),
          sequence: typeof r.sequence === 'number' && Number.isSafeInteger(r.sequence) ? r.sequence : null,
          subject: hasMessageSubject ? sanitizeDisplayText(r.subject, { stripReplyPrefix: true }) : null,
        });
      }
    }

    const events: EventRow[] = [];
    const links: LinkRow[] = [];
    const seenHandoffKeys = new Set<string>();
    let accumulatedBytes = 0;
    let hasMore = false;

    const tryPush = (event: EventRow, rowLinks: LinkRow[]): boolean => {
      if (events.length >= MAX_BATCH_EVENTS) return false;
      const eventBytes = Buffer.byteLength(JSON.stringify(event), 'utf8');
      const nextBytes = events.length === 0 ? eventBytes : accumulatedBytes + 1 + eventBytes;
      if (events.length > 0 && nextBytes > MAX_BATCH_BYTES) return false;
      if (events.length === 0 && eventBytes > MAX_BATCH_BYTES) {
        throw new Error('单条编排事件超过批次字节上限');
      }
      events.push(event);
      links.push(...rowLinks);
      accumulatedBytes = nextBytes;
      return true;
    };

    for (const table of requestedTables) {
      const remaining = MAX_BATCH_EVENTS - events.length;
      if (remaining <= 0) {
        hasMore = true;
        break;
      }
      const tblCursor = prevTables[table] ?? null;

      if (table === 'messages') {
        const messageCols = hasMessageSubject
          ? [...REQUIRED_COLUMNS.messages, 'subject']
          : REQUIRED_COLUMNS.messages;
        const { rows, hasMoreInTable } = queryTableRows(
          db,
          table,
          messageCols,
          'sequence',
          'id',
          'integer',
          tblCursor,
          remaining,
        );
        let stoppedEarly = false;
        let lastAccepted: Cursor | null = tblCursor;
        for (const row of rows) {
          const id = String(row.id);
          const seq = Number(row.sequence);
          const msgType = safeEnumToken(row.type) ?? 'message';
          // Deduplicate handoff events owned by bot_requests so the same handoff is not emitted twice.
          if (msgType === 'handoff' && includeBotRequests && botRequestMsgIds.has(id)) {
            lastAccepted = { revision: seq, id };
            continue;
          }
          const handoffDedupKey = msgType === 'handoff' ? `msg:${id}` : null;
          if (handoffDedupKey && seenHandoffKeys.has(handoffDedupKey)) {
            lastAccepted = { revision: seq, id };
            continue;
          }
          const key = sha256(JSON.stringify([scopedFingerprint, 'messages', id, seq]));
          const eventId = `orchestration:${key}`;
          const fromSession = stripOrcaSessionPrefix(row.from_handle);
          const toSession = stripOrcaSessionPrefix(row.to_handle);
          const fromDispatch = extractDispatchHandleId(row.from_handle);
          const toDispatch = extractDispatchHandleId(row.to_handle);
          const mappedType =
            msgType === 'handoff'
              ? 'handoff'
              : msgType === 'worker_done'
                ? 'done'
                : msgType === 'escalation'
                  ? 'failure'
                  : 'message';
          const dispatchId = toDispatch ?? fromDispatch;
          const projectId = dispatchId ? dispatchProjectMap.get(dispatchId) : undefined;
          const taskTitle = hasMessageSubject
            ? sanitizeDisplayText(row.subject, { stripReplyPrefix: true })
            : null;
          const entities: Entities = {
            ...(toSession ?? fromSession ? { session_id: (toSession ?? fromSession)! } : {}),
            ...(dispatchId ? { dispatch_id: dispatchId } : {}),
            ...(projectId ? { project_id: projectId } : {}),
          };
          const replyTo = safeId(row.reply_to);
          const payload: Record<string, JsonValue> = {
            table: 'messages',
            msg_type: msgType,
            message_id_hash: sha256(id).slice(0, 16),
            sequence: seq,
            read: Boolean(row.read),
            ...(fromSession ? { from_session_id: fromSession } : {}),
            ...(toSession ? { to_session_id: toSession } : {}),
            ...(fromDispatch ? { from_dispatch_id: fromDispatch } : {}),
            ...(toDispatch ? { to_dispatch_id: toDispatch } : {}),
            ...(replyTo ? { reply_to_hash: sha256(replyTo).slice(0, 16) } : {}),
            ...(taskTitle ? { task_title: taskTitle } : {}),
            ...(mappedType === 'done' ? { state: 'done' } : {}),
            ...(mappedType === 'failure' ? { state: 'failed' } : {}),
          };
          const rowLinks: LinkRow[] = [];
          if (fromSession && toSession && fromSession !== toSession) {
            rowLinks.push({
              link_id: `message:${key}`,
              from_type: 'session',
              from_id: fromSession,
              to_type: 'session',
              to_id: toSession,
              relation: 'message',
              evidence_ref: eventId,
              confidence: 'exact',
              valid_from: at,
              valid_to: null,
            });
          }
          const event = applyEventDisplayFields(
            {
              event_id: eventId,
              source: 'orchestration',
              source_instance: 'orchestration',
              source_key: sha256(id),
              type: mappedType,
              source_time: safeIsoTime(row.delivered_at) ?? safeIsoTime(row.created_at),
              observed_at: at,
              entity_json: entities,
              payload_redacted: payload,
              evidence_type: 'observed_snapshot',
              confidence: 'exact',
              source_version: scopedFingerprint,
            },
            { taskTitle },
          );
          if (!tryPush(event, rowLinks)) {
            stoppedEarly = true;
            break;
          }
          if (handoffDedupKey) seenHandoffKeys.add(handoffDedupKey);
          lastAccepted = { revision: seq, id };
        }
        nextTables.messages = lastAccepted;
        if (hasMoreInTable || stoppedEarly) hasMore = true;
        if (stoppedEarly) break;
      } else if (table === 'bot_requests') {
        const { rows, hasMoreInTable } = queryTableRows(
          db,
          table,
          REQUIRED_COLUMNS.bot_requests,
          'created_at',
          'message_id',
          'text',
          tblCursor,
          remaining,
        );
        let stoppedEarly = false;
        let lastAccepted: Cursor | null = tblCursor;
        for (const row of rows) {
          const messageId = String(row.message_id);
          const createdAt = String(row.created_at);
          const rootKeyHash =
            typeof row.root_key === 'string' && row.root_key.length > 0
              ? sha256(row.root_key).slice(0, 16)
              : null;
          const handoffDedupKey = messageId
            ? `msg:${messageId}`
            : rootKeyHash
              ? `rk:${rootKeyHash}`
              : null;
          if (handoffDedupKey && seenHandoffKeys.has(handoffDedupKey)) {
            lastAccepted = { revision: createdAt, id: messageId };
            continue;
          }
          const key = sha256(JSON.stringify([scopedFingerprint, 'bot_requests', messageId, createdAt]));
          const eventId = `orchestration:${key}`;
          const fromBotId = safeId(row.from_bot_id);
          const toBotId = safeId(row.to_bot_id);
          const fromSeat = validBotSeat(fromBotId, profile.botSeatMap);
          const toSeat = validBotSeat(toBotId, profile.botSeatMap);
          const msgInfo = msgHandlesMap.get(messageId);
          const outcomeInfo = outcomeMap.get(messageId);
          const fromSession = msgInfo?.fromSession ?? null;
          const toSession = msgInfo?.toSession ?? null;
          const purpose = safeEnumToken(row.purpose) ?? 'handoff';
          const explicitAwaiting = row.awaiting === 1 || row.awaiting === true;
          const isOpen = openBotRequestIds.has(messageId) || (explicitAwaiting && !outcomeInfo);
          const depth = typeof row.depth === 'number' && Number.isSafeInteger(row.depth) && row.depth >= 0 ? row.depth : null;
          const taskTitle = msgInfo?.subject ?? null;

          const entities: Entities = {
            ...(toBotId ? { bot_id: toBotId } : fromBotId ? { bot_id: fromBotId } : {}),
            ...(toSession ? { session_id: toSession } : fromSession ? { session_id: fromSession } : {}),
            ...(toSeat ? { agy_seat: toSeat } : {}),
          };
          const derivedState =
            outcomeInfo?.outcome === 'answered'
              ? 'done'
              : outcomeInfo?.outcome === 'unanswered'
                ? 'idle'
                : explicitAwaiting && !outcomeInfo
                  ? 'waiting'
                  : null;
          const payload: Record<string, JsonValue> = {
            table: 'bot_requests',
            purpose,
            message_id_hash: sha256(messageId).slice(0, 16),
            awaiting: isOpen,
            open_request: isOpen,
            ...(depth !== null ? { depth } : {}),
            ...(rootKeyHash ? { root_key_hash: rootKeyHash } : {}),
            ...(fromBotId ? { from_bot_id: fromBotId } : {}),
            ...(toBotId ? { to_bot_id: toBotId } : {}),
            ...(fromSession ? { from_session_id: fromSession } : {}),
            ...(toSession ? { to_session_id: toSession } : {}),
            ...(outcomeInfo ? { outcome: outcomeInfo.outcome } : {}),
            ...(derivedState ? { state: derivedState } : {}),
            ...(taskTitle ? { task_title: taskTitle } : {}),
          };
          const rowLinks: LinkRow[] = [];
          if (fromBotId && fromSession) {
            rowLinks.push({
              link_id: `binding:${key}:from_bot_session`,
              from_type: 'bot',
              from_id: fromBotId,
              to_type: 'session',
              to_id: fromSession,
              relation: 'binding',
              evidence_ref: eventId,
              confidence: 'exact',
              valid_from: at,
              valid_to: null,
            });
          }
          if (toBotId && toSession) {
            rowLinks.push({
              link_id: `binding:${key}:to_bot_session`,
              from_type: 'bot',
              from_id: toBotId,
              to_type: 'session',
              to_id: toSession,
              relation: 'binding',
              evidence_ref: eventId,
              confidence: 'exact',
              valid_from: at,
              valid_to: null,
            });
          }
          if (fromBotId && fromSeat) {
            rowLinks.push({
              link_id: `binding:${key}:from_bot_seat`,
              from_type: 'bot',
              from_id: fromBotId,
              to_type: 'seat',
              to_id: fromSeat,
              relation: 'binding',
              evidence_ref: eventId,
              confidence: 'exact',
              valid_from: at,
              valid_to: null,
            });
          }
          if (toBotId && toSeat) {
            rowLinks.push({
              link_id: `binding:${key}:to_bot_seat`,
              from_type: 'bot',
              from_id: toBotId,
              to_type: 'seat',
              to_id: toSeat,
              relation: 'binding',
              evidence_ref: eventId,
              confidence: 'exact',
              valid_from: at,
              valid_to: null,
            });
          }
          if (fromSession && toSession && fromSession !== toSession) {
            rowLinks.push({
              link_id: `message:${key}:bot_handoff`,
              from_type: 'session',
              from_id: fromSession,
              to_type: 'session',
              to_id: toSession,
              relation: 'message',
              evidence_ref: eventId,
              confidence: 'exact',
              valid_from: at,
              valid_to: null,
            });
          }
          const event = applyEventDisplayFields(
            {
              event_id: eventId,
              source: 'orchestration',
              source_instance: 'orchestration',
              source_key: sha256(messageId),
              type: purpose === 'handoff' ? 'handoff' : 'bot_request',
              source_time: safeIsoTime(createdAt),
              observed_at: at,
              entity_json: entities,
              payload_redacted: payload,
              evidence_type: 'observed_snapshot',
              confidence: 'exact',
              source_version: scopedFingerprint,
            },
            { taskTitle },
          );
          if (!tryPush(event, rowLinks)) {
            stoppedEarly = true;
            break;
          }
          if (handoffDedupKey) seenHandoffKeys.add(handoffDedupKey);
          lastAccepted = { revision: createdAt, id: messageId };
        }
        nextTables.bot_requests = lastAccepted;
        if (hasMoreInTable || stoppedEarly) hasMore = true;
        if (stoppedEarly) break;
      } else if (table === 'dispatch_contexts') {
        const { rows, hasMoreInTable } = queryTableRows(
          db,
          table,
          REQUIRED_COLUMNS.dispatch_contexts,
          'created_at',
          'id',
          'text',
          tblCursor,
          remaining,
        );
        let stoppedEarly = false;
        let lastAccepted: Cursor | null = tblCursor;
        for (const row of rows) {
          const id = String(row.id);
          const createdAt = String(row.created_at);
          const key = sha256(JSON.stringify([scopedFingerprint, 'dispatch_contexts', id, createdAt]));
          const eventId = `orchestration:${key}`;
          const taskId = safeId(row.task_id);
          const taskTitle = taskId ? (taskTitleMap.get(taskId) ?? null) : null;
          const assigneeSession = safeId(row.assignee_orca_session_id);
          const creatorSession = safeId(row.creator_orca_session_id);
          const retryOf = safeId(row.retry_of_dispatch_id);
          const projectId = dispatchProjectMap.get(id);
          const state = normalizeOrcaState(row.status);
          const failureCount =
            typeof row.failure_count === 'number' && Number.isSafeInteger(row.failure_count) && row.failure_count >= 0
              ? row.failure_count
              : 0;
          const depth =
            typeof row.depth === 'number' && Number.isSafeInteger(row.depth) && row.depth >= 0 ? row.depth : null;

          const entities: Entities = {
            dispatch_id: id,
            ...(taskId ? { task_id: taskId } : {}),
            ...(assigneeSession ? { session_id: assigneeSession } : {}),
            ...(projectId ? { project_id: projectId } : {}),
          };
          const payload: Record<string, JsonValue> = {
            table: 'dispatch_contexts',
            state,
            failure_count: failureCount,
            ...(depth !== null ? { depth } : {}),
            ...(retryOf ? { retry_of_dispatch_id: retryOf } : {}),
            ...(creatorSession ? { creator_session_id: creatorSession } : {}),
            ...(assigneeSession ? { assignee_session_id: assigneeSession } : {}),
            ...(taskTitle ? { task_title: taskTitle } : {}),
          };
          const rowLinks: LinkRow[] = [];
          if (creatorSession && assigneeSession && creatorSession !== assigneeSession) {
            rowLinks.push({
              link_id: `message:${key}:dispatch`,
              from_type: 'session',
              from_id: creatorSession,
              to_type: 'session',
              to_id: assigneeSession,
              relation: 'message',
              evidence_ref: eventId,
              confidence: 'exact',
              valid_from: at,
              valid_to: null,
            });
          }
          const event = applyEventDisplayFields(
            {
              event_id: eventId,
              source: 'orchestration',
              source_instance: 'orchestration',
              source_key: sha256(id),
              type: state === 'failed' ? 'failure' : retryOf ? 'retry' : 'dispatch',
              source_time: safeIsoTime(row.completed_at) ?? safeIsoTime(row.dispatched_at) ?? safeIsoTime(createdAt),
              observed_at: at,
              entity_json: entities,
              payload_redacted: payload,
              evidence_type: 'observed_snapshot',
              confidence: 'exact',
              source_version: scopedFingerprint,
            },
            { taskTitle },
          );
          if (!tryPush(event, rowLinks)) {
            stoppedEarly = true;
            break;
          }
          lastAccepted = { revision: createdAt, id };
        }
        nextTables.dispatch_contexts = lastAccepted;
        if (hasMoreInTable || stoppedEarly) hasMore = true;
        if (stoppedEarly) break;
      } else if (table === 'worker_dispatches') {
        const { rows, hasMoreInTable } = queryTableRows(
          db,
          table,
          REQUIRED_COLUMNS.worker_dispatches,
          'updated_at',
          'dispatch_id',
          'text',
          tblCursor,
          remaining,
        );
        let stoppedEarly = false;
        let lastAccepted: Cursor | null = tblCursor;
        for (const row of rows) {
          const dispatchId = String(row.dispatch_id);
          const updatedAt = String(row.updated_at);
          const key = sha256(JSON.stringify([scopedFingerprint, 'worker_dispatches', dispatchId, updatedAt]));
          const projectId = extractSafeWorktreeProjectId(row.worktree_id, profile.worktreeProjectMap);
          const taskId = dispatchTaskMap.get(dispatchId);
          const taskTitle = taskId ? (taskTitleMap.get(taskId) ?? null) : null;
          const state = normalizeOrcaState(row.state);
          const stage = safeEnumToken(row.stage);
          const event = applyEventDisplayFields(
            {
              event_id: `orchestration:${key}`,
              source: 'orchestration',
              source_instance: 'orchestration',
              source_key: sha256(dispatchId),
              type: 'state_observed',
              source_time: safeIsoTime(updatedAt) ?? safeIsoTime(row.created_at),
              observed_at: at,
              entity_json: {
                dispatch_id: dispatchId,
                ...(taskId ? { task_id: taskId } : {}),
                ...(projectId ? { project_id: projectId } : {}),
              },
              payload_redacted: {
                table: 'worker_dispatches',
                state,
                ...(stage ? { stage } : {}),
                ...(taskTitle ? { task_title: taskTitle } : {}),
              },
              evidence_type: 'observed_snapshot',
              confidence: 'exact',
              source_version: scopedFingerprint,
            },
            { taskTitle },
          );
          if (!tryPush(event, [])) {
            stoppedEarly = true;
            break;
          }
          lastAccepted = { revision: updatedAt, id: dispatchId };
        }
        nextTables.worker_dispatches = lastAccepted;
        if (hasMoreInTable || stoppedEarly) hasMore = true;
        if (stoppedEarly) break;
      } else if (table === 'worker_dock_facts') {
        const { rows, hasMoreInTable } = queryTableRows(
          db,
          table,
          REQUIRED_COLUMNS.worker_dock_facts,
          'changed_at',
          'dispatch_id',
          'integer',
          tblCursor,
          remaining,
        );
        let stoppedEarly = false;
        let lastAccepted: Cursor | null = tblCursor;
        for (const row of rows) {
          const dispatchId = String(row.dispatch_id);
          const changedAt = Number(row.changed_at);
          const key = sha256(JSON.stringify([scopedFingerprint, 'worker_dock_facts', dispatchId, changedAt]));
          const projectId = dispatchProjectMap.get(dispatchId);
          const taskId = dispatchTaskMap.get(dispatchId);
          const taskTitle = taskId ? (taskTitleMap.get(taskId) ?? null) : null;
          const state = normalizeOrcaState(row.state);
          const model = safeModel(row.model);
          const sourceSession = safeId(row.source);
          const reportId = safeId(row.report_id);
          const event = applyEventDisplayFields(
            {
              event_id: `orchestration:${key}`,
              source: 'orchestration',
              source_instance: 'orchestration',
              source_key: sha256(dispatchId),
              type: 'state_observed',
              source_time: safeIsoTime(changedAt),
              observed_at: at,
              entity_json: {
                dispatch_id: dispatchId,
                ...(taskId ? { task_id: taskId } : {}),
                ...(projectId ? { project_id: projectId } : {}),
              },
              payload_redacted: {
                table: 'worker_dock_facts',
                state,
                ...(model ? { model } : {}),
                ...(sourceSession ? { source_session_id: sourceSession } : {}),
                ...(reportId ? { report_id_hash: sha256(reportId).slice(0, 16) } : {}),
                ...(taskTitle ? { task_title: taskTitle } : {}),
              },
              evidence_type: 'observed_snapshot',
              confidence: 'exact',
              source_version: scopedFingerprint,
            },
            { taskTitle },
          );
          if (!tryPush(event, [])) {
            stoppedEarly = true;
            break;
          }
          lastAccepted = { revision: changedAt, id: dispatchId };
        }
        nextTables.worker_dock_facts = lastAccepted;
        if (hasMoreInTable || stoppedEarly) hasMore = true;
        if (stoppedEarly) break;
      } else if (table === 'tasks') {
        const taskCols = [
          ...REQUIRED_COLUMNS.tasks,
          ...(hasTaskTitle ? ['task_title'] : []),
          ...(hasTaskDisplayName ? ['display_name'] : []),
        ];
        const { rows, hasMoreInTable } = queryTableRows(
          db,
          table,
          taskCols,
          'created_at',
          'id',
          'text',
          tblCursor,
          remaining,
        );
        let stoppedEarly = false;
        let lastAccepted: Cursor | null = tblCursor;
        for (const row of rows) {
          const id = String(row.id);
          const createdAt = String(row.created_at);
          const key = sha256(JSON.stringify([scopedFingerprint, 'tasks', id, createdAt]));
          const eventId = `orchestration:${key}`;
          const projectId = taskProjectMap.get(id);
          const state = normalizeOrcaState(row.status);
          const parentId = safeId(row.parent_id);
          const depIds = safeParseDepIds(row.deps);
          const taskTitle =
            (hasTaskTitle ? sanitizeDisplayText(row.task_title) : null) ??
            (hasTaskDisplayName ? sanitizeDisplayText(row.display_name) : null);
          const rowLinks: LinkRow[] = [];
          for (const dep of depIds) {
            if (dep === id) continue;
            rowLinks.push({
              link_id: `dependency:${key}:${sha256(dep).slice(0, 12)}`,
              from_type: 'task',
              from_id: dep,
              to_type: 'task',
              to_id: id,
              relation: 'dependency',
              evidence_ref: eventId,
              confidence: 'exact',
              valid_from: at,
              valid_to: null,
            });
          }
          if (parentId && parentId !== id && !depIds.includes(parentId)) {
            rowLinks.push({
              link_id: `dependency:${key}:parent`,
              from_type: 'task',
              from_id: parentId,
              to_type: 'task',
              to_id: id,
              relation: 'dependency',
              evidence_ref: eventId,
              confidence: 'exact',
              valid_from: at,
              valid_to: null,
            });
          }
          const event = applyEventDisplayFields(
            {
              event_id: eventId,
              source: 'orchestration',
              source_instance: 'orchestration',
              source_key: sha256(id),
              type: 'state_observed',
              source_time: safeIsoTime(row.completed_at) ?? safeIsoTime(createdAt),
              observed_at: at,
              entity_json: {
                task_id: id,
                ...(projectId ? { project_id: projectId } : {}),
              },
              payload_redacted: {
                table: 'tasks',
                state,
                dep_count: depIds.length,
                ...(taskTitle ? { task_title: taskTitle } : {}),
              },
              evidence_type: 'observed_snapshot',
              confidence: 'exact',
              source_version: scopedFingerprint,
            },
            { taskTitle },
          );
          if (!tryPush(event, rowLinks)) {
            stoppedEarly = true;
            break;
          }
          lastAccepted = { revision: createdAt, id };
        }
        nextTables.tasks = lastAccepted;
        if (hasMoreInTable || stoppedEarly) hasMore = true;
        if (stoppedEarly) break;
      }
    }

    return {
      fingerprint: scopedFingerprint,
      events,
      links,
      reason: 'ok',
      nextCursor: { kind: 'multi_v1', tables: nextTables },
      hasMore,
    };
  } finally {
    db.close();
  }
}

export function scanOrchestration(
  file: string,
  roots: string[],
  profile: ApprovedProfile | null,
  cursor?: Cursor | null,
): Promise<LegacyOrchestrationScanResult>;
export function scanOrchestration(
  file: string,
  roots: string[],
  profile: OrcaOrchestrationProfile,
  cursor?: MultiTableCursor | Cursor | null,
): Promise<OrcaOrchestrationScanResult>;
export function scanOrchestration(
  file: string,
  roots: string[],
  profile: OrchestrationProfile | null,
  cursor?: Cursor | MultiTableCursor | null,
): Promise<OrchestrationScanResult>;
export async function scanOrchestration(
  file: string,
  roots: string[],
  profile: OrchestrationProfile | null,
  cursor: Cursor | MultiTableCursor | null = null,
): Promise<OrchestrationScanResult> {
  if (!profile) {
    return {
      fingerprint: '',
      events: [],
      reason: '未配置已批准的 schema 映射',
      links: [],
      nextCursor: cursor,
      hasMore: false,
    };
  }
  if ('mode' in profile && profile.mode === 'orca_v1') {
    return scanOrchestrationOrcaV1(file, roots, profile, cursor);
  }
  const legacyProfile = profile as ApprovedProfile;
  const legacyCursor = isMultiTableCursor(cursor) ? null : cursor;
  const at = new Date().toISOString();
  const allowed = new Set(['working', 'blocked', 'waiting', 'done', 'failed', 'idle']);
  const links: LinkRow[] = [];
  const page = await withPage(
    file,
    roots,
    legacyProfile,
    [
      legacyProfile.stateColumn,
      ...[
        legacyProfile.projectColumn,
        legacyProfile.botColumn,
        legacyProfile.sessionColumn,
        legacyProfile.itemColumn,
        legacyProfile.taskColumn,
        legacyProfile.dispatchColumn,
        legacyProfile.seatColumn,
        legacyProfile.dependencyFromTaskColumn,
        legacyProfile.dependencyToTaskColumn,
        legacyProfile.messageFromTaskColumn,
        legacyProfile.messageToTaskColumn,
      ].filter((v): v is string => !!v),
    ],
    legacyCursor,
    row => {
      const id = String(row[legacyProfile.idColumn]);
      const revision = String(row[legacyProfile.revisionColumn]);
      const state = String(row[legacyProfile.stateColumn] ?? '').toLowerCase();
      if (!allowed.has(state)) throw new Error('未识别的状态；停止并保留游标');
      const key = sha256(JSON.stringify([legacyProfile.fingerprint, id, revision]));
      const entities: Entities = {};
      const mappings: [keyof Entities, string | undefined][] = [
        ['project_id', legacyProfile.projectColumn],
        ['bot_id', legacyProfile.botColumn],
        ['session_id', legacyProfile.sessionColumn],
        ['item_id', legacyProfile.itemColumn],
        ['task_id', legacyProfile.taskColumn],
        ['dispatch_id', legacyProfile.dispatchColumn],
        ['agy_seat', legacyProfile.seatColumn],
      ];
      for (const [field, column] of mappings) {
        const value = column ? row[column] : undefined;
        if (typeof value === 'string' && SAFE_ID_RE.test(value)) {
          if (field === 'agy_seat') {
            if (SEAT_SET.has(value)) entities.agy_seat = value as SeatId;
          } else {
            entities[field] = value;
          }
        }
      }
      // A relation is emitted only for an explicitly approved pair of task-ID columns.
      for (const [relation, fromColumn, toColumn] of [
        ['dependency', legacyProfile.dependencyFromTaskColumn, legacyProfile.dependencyToTaskColumn],
        ['message', legacyProfile.messageFromTaskColumn, legacyProfile.messageToTaskColumn],
      ] as const) {
        const from = fromColumn ? row[fromColumn] : undefined;
        const to = toColumn ? row[toColumn] : undefined;
        if (typeof from === 'string' && typeof to === 'string' && SAFE_ID_RE.test(from) && SAFE_ID_RE.test(to)) {
          links.push({
            link_id: `${relation}:${key}`,
            from_type: 'task',
            from_id: from,
            to_type: 'task',
            to_id: to,
            relation,
            evidence_ref: `orchestration:${key}`,
            confidence: 'exact',
            valid_from: at,
            valid_to: null,
          });
        }
      }
      return applyEventDisplayFields({
        event_id: `orchestration:${key}`,
        source: 'orchestration',
        source_instance: 'orchestration',
        source_key: sha256(id),
        type: 'state_observed',
        source_time: null,
        observed_at: at,
        entity_json: entities,
        payload_redacted: { state },
        evidence_type: 'observed_snapshot',
        confidence: 'exact',
        source_version: legacyProfile.fingerprint,
      });
    },
  );
  return {
    fingerprint: page.fingerprint,
    events: page.rows,
    links,
    reason: 'ok',
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
  };
}
