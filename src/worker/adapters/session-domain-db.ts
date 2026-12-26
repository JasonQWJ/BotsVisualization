import { createHash } from 'node:crypto';
import path from 'node:path';
import { SEATS, type Entities, type EventRow, type JsonValue, type LinkRow, type SeatId } from '../../protocol';
import { agySessionHashDir } from '../security/runtime-roots';
import {
  openReadOnly,
  probe,
  verifyScopedSchema,
  type ScopedTableSpec,
} from './schema-probe';
import { withPage, type BaseProfile, type Cursor } from './paged-sqlite';

export const ORCA_SESSION_DOMAIN_TABLES = [
  'agent_session_records',
  'journal_chat_state',
  'journal_events',
] as const;
export type SessionDomainTableName = (typeof ORCA_SESSION_DOMAIN_TABLES)[number];

export interface SessionDomainMultiCursor {
  kind: 'sdom_v1';
  agentSessionRecords?: { updatedAt: number; sessionId: string } | null;
  journalChatState?: Cursor | null;
  journalEvents?: { savedAt: number; sessionId: string; epoch: string; sequence: number } | null;
}

export interface SessionProfile extends BaseProfile {
  file?: string;
  sessionColumn: string;
  botColumn?: string;
  projectColumn?: string;
}

export interface OrcaSessionDomainProfile {
  mode: 'orca_v1';
  fingerprint: string;
  file?: string;
  tables?: readonly SessionDomainTableName[];
  launchDirSeatMap?: Record<string, SeatId>;
  workspaceProjectMap?: Record<string, string>;
  corroboratedSessionSeats?: Record<string, SeatId>;
}

export type AnySessionProfile = SessionProfile | OrcaSessionDomainProfile;

export interface ProjectedSessionRecord {
  sessionId: string;
  provider: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  updatedAtMs: number;
  launchDirKey: string | null;
  launchDirInBotsDir: boolean;
  nativeIds: string[];
  transports: string[];
}

export interface LegacySessionDomainScanResult {
  fingerprint: string;
  rows: EventRow[];
  events: EventRow[];
  links: LinkRow[];
  nextCursor: Cursor | null;
  hasMore: boolean;
}

export interface OrcaSessionDomainScanResult {
  fingerprint: string;
  rows: EventRow[];
  events: EventRow[];
  links: LinkRow[];
  nextCursor: SessionDomainMultiCursor | null;
  hasMore: boolean;
}

export interface SessionDomainScanResult {
  fingerprint: string;
  rows: EventRow[];
  events: EventRow[];
  links: LinkRow[];
  nextCursor: Cursor | SessionDomainMultiCursor | null;
  hasMore: boolean;
}

const SAFE_ID_RE = /^[\w.:-]{1,160}$/;
const SAFE_PROVIDER_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SAFE_TRANSPORT_RE = /^[a-z0-9_-]{1,32}$/i;
const SAFE_DIR_KEY_RE = /^[\w.-]{1,64}$/;
const MAX_HANDLE_CHAIN = 64;
const MAX_BATCH_EVENTS = 500;
const MAX_BATCH_BYTES = 200 * 1024;
const MAX_RECORD_JSON_BYTES = 128 * 1024;
const MAX_SAFE_EPOCH_MS = 8.64e15;
const SEAT_SET = new Set<string>(SEATS);
const TABLE_SET = new Set<string>(ORCA_SESSION_DOMAIN_TABLES);
const ALLOWED_LIFECYCLE_ENUMS = new Set(['running', 'completed', 'failed', 'interrupted']);

const safe = (v: unknown): string | undefined =>
  typeof v === 'string' && SAFE_ID_RE.test(v) ? v : undefined;

function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeEpochMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_SAFE_EPOCH_MS) {
    return Math.floor(value);
  }
  return null;
}

function isoFromMs(value: unknown): string | null {
  const ms = safeEpochMs(value);
  return ms !== null ? new Date(ms).toISOString() : null;
}

function isSdomCursor(
  cursor: Cursor | SessionDomainMultiCursor | null | undefined,
): cursor is SessionDomainMultiCursor {
  return Boolean(cursor && typeof cursor === 'object' && 'kind' in cursor && cursor.kind === 'sdom_v1');
}

export function computeAgySessionHash(sessionId: string): string {
  return agySessionHashDir(sessionId);
}

export function normalizeLifecycleState(raw: unknown): 'working' | 'done' | 'failed' | 'idle' | null {
  if (typeof raw !== 'string') return null;
  const lowered = raw.trim().toLowerCase();
  if (lowered === 'running') return 'working';
  if (lowered === 'completed') return 'done';
  if (lowered === 'failed') return 'failed';
  if (lowered === 'interrupted') return 'idle';
  return null;
}

function safeLifecycleEnum(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const lowered = raw.trim().toLowerCase();
  return ALLOWED_LIFECYCLE_ENUMS.has(lowered) ? lowered : null;
}

/**
 * Strictly projects ONLY allowlisted metadata from `agent_session_records.record_json`.
 * Never reads or returns `launchedAccount`, `acquiredAccount`, `accountHome`, `resumeCursor`,
 * `providerConversationTitle`, `conversationName`, or raw filesystem paths.
 */
export function projectAllowlistedSessionRecord(rawJson: string): ProjectedSessionRecord | null {
  if (typeof rawJson !== 'string' || rawJson.length === 0 || Buffer.byteLength(rawJson, 'utf8') > MAX_RECORD_JSON_BYTES) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;

  const sessionId = safe(parsed.sessionId);
  if (!sessionId) return null;

  const provider =
    typeof parsed.provider === 'string' && SAFE_PROVIDER_RE.test(parsed.provider)
      ? parsed.provider
      : null;

  const createdAt = isoFromMs(parsed.createdAt);
  const updatedAtMs = safeEpochMs(parsed.updatedAt) ?? 0;
  const updatedAt = updatedAtMs > 0 ? new Date(updatedAtMs).toISOString() : null;

  let launchDirKey: string | null = null;
  let launchDirInBotsDir = false;
  if (typeof parsed.launchDirectory === 'string' && parsed.launchDirectory.length > 0 && parsed.launchDirectory.length <= 1024) {
    const normalizedDir = parsed.launchDirectory.replace(/\\/g, '/').replace(/\/+$/, '');
    const base = path.posix.basename(normalizedDir);
    const parentBase = path.posix.basename(path.posix.dirname(normalizedDir));
    if (SAFE_DIR_KEY_RE.test(base)) {
      launchDirKey = base;
      launchDirInBotsDir = parentBase.toLowerCase() === 'bots';
    }
  }

  const nativeIds: string[] = [];
  const transports: string[] = [];
  if (Array.isArray(parsed.providerHandleChain)) {
    for (const item of parsed.providerHandleChain.slice(0, MAX_HANDLE_CHAIN)) {
      if (!isPlainObject(item) || !isPlainObject(item.handle)) continue;
      const handle = item.handle;
      const nativeId = safe(handle.nativeId);
      if (nativeId && !nativeIds.includes(nativeId)) {
        nativeIds.push(nativeId);
      }
      if (typeof handle.transport === 'string' && SAFE_TRANSPORT_RE.test(handle.transport)) {
        const lower = handle.transport.toLowerCase();
        if (!transports.includes(lower)) transports.push(lower);
      }
    }
  }

  return {
    sessionId,
    provider,
    createdAt,
    updatedAt,
    updatedAtMs,
    launchDirKey,
    launchDirInBotsDir,
    nativeIds,
    transports,
  };
}

export function classifyLaunchDir(
  dirKey: string | null,
  inBotsDir: boolean,
  launchDirSeatMap?: Record<string, SeatId>,
): { kind: 'canonical'; seat: SeatId } | { kind: 'variant'; seat: null } | { kind: 'unknown'; seat: null } {
  if (!dirKey || !launchDirSeatMap) return { kind: 'unknown', seat: null };
  const lowerKey = dirKey.toLowerCase();
  const normalizedMap = new Map<string, SeatId>();
  for (const [rawName, seat] of Object.entries(launchDirSeatMap)) {
    if (typeof seat === 'string' && SEAT_SET.has(seat)) {
      normalizedMap.set(rawName.toLowerCase(), seat as SeatId);
    }
  }
  if (inBotsDir && normalizedMap.has(lowerKey)) {
    return { kind: 'canonical', seat: normalizedMap.get(lowerKey)! };
  }
  if (inBotsDir) {
    for (const canonical of normalizedMap.keys()) {
      if (lowerKey.startsWith(`${canonical}-`) || lowerKey.startsWith(`${canonical}_`)) {
        return { kind: 'variant', seat: null };
      }
    }
    if (/(?:-\d+|_\d+)$/.test(lowerKey)) {
      return { kind: 'variant', seat: null };
    }
  }
  return { kind: 'unknown', seat: null };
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

function mapWorkspaceProject(
  workspaceId: unknown,
  workspaceProjectMap?: Record<string, string>,
): { projectId?: string; safeWorkspaceId?: string } {
  if (typeof workspaceId !== 'string' || workspaceId.length === 0) return {};
  const mapped =
    workspaceProjectMap && Object.prototype.hasOwnProperty.call(workspaceProjectMap, workspaceId)
      ? workspaceProjectMap[workspaceId]
      : undefined;
  let projectId =
    typeof mapped === 'string' && SAFE_ID_RE.test(mapped) && !mapped.includes('/') && !mapped.includes('\\')
      ? mapped
      : undefined;
  if (!projectId) {
    const sep = workspaceId.indexOf('::');
    if (sep > 0) {
      const prefix = workspaceId.slice(0, sep);
      const prefixMapped =
        workspaceProjectMap && Object.prototype.hasOwnProperty.call(workspaceProjectMap, prefix)
          ? workspaceProjectMap[prefix]
          : undefined;
      if (
        typeof prefixMapped === 'string' &&
        SAFE_ID_RE.test(prefixMapped) &&
        !prefixMapped.includes('/') &&
        !prefixMapped.includes('\\')
      ) {
        projectId = prefixMapped;
      } else if (
        !prefix.startsWith('folder:') &&
        SAFE_ID_RE.test(prefix) &&
        !prefix.includes('/') &&
        !prefix.includes('\\')
      ) {
        projectId = prefix;
      }
    }
  }
  const safeWorkspaceId =
    SAFE_ID_RE.test(workspaceId) && !workspaceId.includes('/') && !workspaceId.includes('\\')
      ? workspaceId
      : undefined;
  return {
    ...(projectId ? { projectId } : {}),
    ...(safeWorkspaceId ? { safeWorkspaceId } : {}),
  };
}

const REQUIRED_COLUMNS_BY_TABLE: Record<SessionDomainTableName, readonly string[]> = {
  agent_session_records: ['session_id', 'record_json'],
  journal_chat_state: ['session_id', 'workspace_id', 'epoch', 'last_sequence', 'last_activity_at'],
  journal_events: ['session_id', 'epoch', 'sequence', 'saved_at'],
};

export const ORCA_SESSION_DOMAIN_SCHEMA_ALLOWLIST: Record<string, ScopedTableSpec> = {
  agent_session_records: {
    required: REQUIRED_COLUMNS_BY_TABLE.agent_session_records,
  },
  journal_chat_state: {
    required: REQUIRED_COLUMNS_BY_TABLE.journal_chat_state,
  },
  journal_events: {
    required: REQUIRED_COLUMNS_BY_TABLE.journal_events,
  },
  journal_items: {
    optional: ['session_id', 'epoch', 'sequence', 'ordinal', 'lifecycle_state'],
  },
};

export async function scanSessionDomainOrcaV1(
  file: string,
  roots: string[],
  profile: OrcaSessionDomainProfile,
  cursor: SessionDomainMultiCursor | Cursor | null = null,
): Promise<OrcaSessionDomainScanResult> {
  const requestedTables = profile.tables ?? ORCA_SESSION_DOMAIN_TABLES;
  for (const t of requestedTables) {
    if (!TABLE_SET.has(t)) {
      throw Object.assign(new Error('未批准的会话域表'), {
        code: 'SCHEMA_MISMATCH',
        reasonCode: 'unapproved_table',
      });
    }
  }

  const db = await openReadOnly(file, roots);
  try {
    const schema = probe(db);
    for (const tableName of requestedTables) {
      if (!hasColumns(schema.tables, tableName, REQUIRED_COLUMNS_BY_TABLE[tableName])) {
        throw Object.assign(new Error('映射字段缺失'), {
          code: 'SCHEMA_MISMATCH',
          reasonCode: 'missing_required_column',
        });
      }
    }
    const { scopedFingerprint } = verifyScopedSchema(
      schema,
      profile.fingerprint,
      ORCA_SESSION_DOMAIN_SCHEMA_ALLOWLIST,
    );

    const hasJournalLifecycleBySession = hasColumns(schema.tables, 'journal_items', [
      'session_id',
      'lifecycle_state',
      'sequence',
      'ordinal',
    ]);
    const hasJournalLifecycleByEvent = hasColumns(schema.tables, 'journal_items', [
      'session_id',
      'epoch',
      'sequence',
      'lifecycle_state',
    ]);

    const latestLifecycleStmt = hasJournalLifecycleBySession
      ? db.prepare(
          'SELECT "lifecycle_state" FROM "journal_items" WHERE "session_id" = ? AND "lifecycle_state" IS NOT NULL ORDER BY "sequence" DESC, "ordinal" DESC LIMIT 1',
        )
      : null;
    const eventLifecycleStmt = hasJournalLifecycleByEvent
      ? db.prepare(
          'SELECT "lifecycle_state" FROM "journal_items" WHERE "session_id" = ? AND "epoch" = ? AND "sequence" = ? AND "lifecycle_state" IS NOT NULL LIMIT 1',
        )
      : null;

    const botHomeSessionIds = new Set<string>();
    if (
      requestedTables.includes('journal_chat_state') &&
      hasColumns(schema.tables, 'agent_session_records', ['session_id', 'record_json'])
    ) {
      const recRows = db
        .prepare('SELECT "session_id", "record_json" FROM "agent_session_records"')
        .all() as { session_id: unknown; record_json: unknown }[];
      for (const r of recRows) {
        if (typeof r.record_json !== 'string') continue;
        const projected = projectAllowlistedSessionRecord(r.record_json);
        if (projected && projected.launchDirInBotsDir) {
          botHomeSessionIds.add(projected.sessionId);
        }
      }
    }

    const at = new Date().toISOString();
    const prev: SessionDomainMultiCursor = isSdomCursor(cursor)
      ? cursor
      : { kind: 'sdom_v1' };
    const nextCursor: SessionDomainMultiCursor = {
      kind: 'sdom_v1',
      agentSessionRecords: prev.agentSessionRecords ?? null,
      journalChatState: prev.journalChatState ?? null,
      journalEvents: prev.journalEvents ?? null,
    };

    const events: EventRow[] = [];
    const links: LinkRow[] = [];
    let accumulatedBytes = 0;
    let hasMore = false;

    const tryPush = (event: EventRow, rowLinks: LinkRow[]): boolean => {
      if (events.length >= MAX_BATCH_EVENTS) return false;
      const eventBytes = Buffer.byteLength(JSON.stringify(event), 'utf8');
      const nextBytes = events.length === 0 ? eventBytes : accumulatedBytes + 1 + eventBytes;
      if (events.length > 0 && nextBytes > MAX_BATCH_BYTES) return false;
      if (events.length === 0 && eventBytes > MAX_BATCH_BYTES) {
        throw new Error('单条会话域事件超过批次字节上限');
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

      if (table === 'agent_session_records') {
        const tblCur = prev.agentSessionRecords ?? null;
        const sql = tblCur
          ? `SELECT "session_id", "record_json", COALESCE(CAST(json_extract("record_json", '$.updatedAt') AS INTEGER), 0) AS updated_at_ms
             FROM "agent_session_records"
             WHERE (COALESCE(CAST(json_extract("record_json", '$.updatedAt') AS INTEGER), 0) > ?
               OR (COALESCE(CAST(json_extract("record_json", '$.updatedAt') AS INTEGER), 0) = ? AND "session_id" > ?))
             ORDER BY updated_at_ms ASC, "session_id" ASC LIMIT ?`
          : `SELECT "session_id", "record_json", COALESCE(CAST(json_extract("record_json", '$.updatedAt') AS INTEGER), 0) AS updated_at_ms
             FROM "agent_session_records"
             ORDER BY updated_at_ms ASC, "session_id" ASC LIMIT ?`;
        const rows = (
          tblCur
            ? db.prepare(sql).all(tblCur.updatedAt, tblCur.updatedAt, tblCur.sessionId, remaining + 1)
            : db.prepare(sql).all(remaining + 1)
        ) as { session_id: unknown; record_json: unknown; updated_at_ms: unknown }[];
        const hasMoreInTable = rows.length > remaining;
        const batch = rows.slice(0, remaining);
        let stoppedEarly = false;
        let lastAccepted = tblCur;

        for (const row of batch) {
          const rowSessionId = safe(row.session_id);
          if (!rowSessionId) throw new Error('无效 session ID；不推进游标');
          const updatedAtMs =
            typeof row.updated_at_ms === 'number' && Number.isSafeInteger(row.updated_at_ms)
              ? row.updated_at_ms
              : 0;
          const projected =
            typeof row.record_json === 'string' ? projectAllowlistedSessionRecord(row.record_json) : null;
          if (!projected || projected.sessionId !== rowSessionId) {
            // Skip malformed or mismatched records without exposing raw JSON.
            lastAccepted = { updatedAt: updatedAtMs, sessionId: rowSessionId };
            continue;
          }

          const agyHash = computeAgySessionHash(projected.sessionId);
          const classification = classifyLaunchDir(
            projected.launchDirKey,
            projected.launchDirInBotsDir,
            profile.launchDirSeatMap,
          );
          const rawCorroborated =
            profile.corroboratedSessionSeats &&
            Object.prototype.hasOwnProperty.call(profile.corroboratedSessionSeats, projected.sessionId)
              ? profile.corroboratedSessionSeats[projected.sessionId]
              : undefined;
          const corroboratedSeat =
            typeof rawCorroborated === 'string' && SEAT_SET.has(rawCorroborated)
              ? (rawCorroborated as SeatId)
              : undefined;

          let resolvedSeat: SeatId | undefined;
          let confidence: 'exact' | 'inferred' | 'unknown' = 'exact';
          let basis = 'session_record_only';
          let conflict = false;

          if (classification.kind === 'canonical') {
            if (corroboratedSeat && corroboratedSeat !== classification.seat) {
              // Contradictory seat attribution fails closed with zero exact seat binding.
              confidence = 'unknown';
              basis = 'seat_conflict';
              conflict = true;
            } else if (corroboratedSeat === classification.seat) {
              resolvedSeat = classification.seat;
              confidence = 'exact';
              basis = projected.nativeIds.length > 0 ? '3way_corroborated' : 'corroborated_launch_dir';
            } else if (projected.nativeIds.length > 0) {
              resolvedSeat = classification.seat;
              confidence = 'exact';
              basis = 'canonical_launch_dir_with_agy_handle';
            } else {
              confidence = 'inferred';
              basis = 'launch_dir_only';
            }
          } else if (classification.kind === 'variant') {
            if (corroboratedSeat) {
              resolvedSeat = corroboratedSeat;
              confidence = 'exact';
              basis = 'corroborated_variant_dir';
            } else {
              confidence = 'inferred';
              basis = 'launch_dir_variant_unlinked';
            }
          } else if (corroboratedSeat) {
            resolvedSeat = corroboratedSeat;
            confidence = 'exact';
            basis = 'corroborated_session_seat';
          }

          const key = sha256(
            JSON.stringify([scopedFingerprint, 'agent_session_records', projected.sessionId, updatedAtMs]),
          );
          const eventId = `session:${key}`;
          const entities: Entities = {
            session_id: projected.sessionId,
            ...(resolvedSeat ? { agy_seat: resolvedSeat } : {}),
          };
          const payload: Record<string, JsonValue> = {
            table: 'agent_session_records',
            provider: projected.provider,
            agy_session_hash: agyHash,
            native_ids: projected.nativeIds,
            agy_db_relpaths: projected.nativeIds.map(nid => `${agyHash}/conversations/${nid}.db`),
            transports: projected.transports,
            launch_dir_kind: classification.kind,
            basis,
            ...(conflict ? { conflict: true } : {}),
            ...(projected.launchDirKey ? { launch_dir_key: projected.launchDirKey } : {}),
            ...(classification.kind === 'canonical' && !resolvedSeat && !conflict
              ? { inferred_seat: classification.seat }
              : {}),
          };

          const rowLinks: LinkRow[] = [
            {
              link_id: `binding:${key}:agy_hash_dir`,
              from_type: 'session',
              from_id: projected.sessionId,
              to_type: 'agy_hash_dir',
              to_id: agyHash,
              relation: 'binding',
              evidence_ref: eventId,
              confidence: 'exact',
              valid_from: at,
              valid_to: null,
            },
          ];
          for (const nativeId of projected.nativeIds) {
            rowLinks.push({
              link_id: `binding:${key}:agy_conv:${sha256(nativeId).slice(0, 12)}`,
              from_type: 'session',
              from_id: projected.sessionId,
              to_type: 'agy_conversation',
              to_id: nativeId,
              relation: 'binding',
              evidence_ref: eventId,
              confidence: 'exact',
              valid_from: at,
              valid_to: null,
            });
          }
          if (resolvedSeat && confidence === 'exact') {
            rowLinks.push({
              link_id: `binding:${key}:seat`,
              from_type: 'session',
              from_id: projected.sessionId,
              to_type: 'seat',
              to_id: resolvedSeat,
              relation: 'binding',
              evidence_ref: eventId,
              confidence: 'exact',
              valid_from: at,
              valid_to: null,
            });
          }

          const event: EventRow = {
            event_id: eventId,
            source: 'session_domain',
            source_instance: 'session_domain',
            source_key: sha256(projected.sessionId),
            type: 'session_observed',
            source_time: projected.updatedAt ?? projected.createdAt,
            observed_at: at,
            entity_json: entities,
            payload_redacted: payload,
            evidence_type: 'observed_snapshot',
            confidence,
            source_version: scopedFingerprint,
          };
          if (!tryPush(event, rowLinks)) {
            stoppedEarly = true;
            break;
          }
          lastAccepted = { updatedAt: updatedAtMs, sessionId: rowSessionId };
        }
        nextCursor.agentSessionRecords = lastAccepted;
        if (hasMoreInTable || stoppedEarly) hasMore = true;
        if (stoppedEarly) break;
      } else if (table === 'journal_chat_state') {
        const tblCur = prev.journalChatState ?? null;
        const sql = tblCur
          ? `SELECT "session_id", "workspace_id", "epoch", "last_sequence", "last_activity_at"
             FROM "journal_chat_state"
             WHERE ("last_activity_at" > ? OR ("last_activity_at" = ? AND "session_id" > ?))
             ORDER BY "last_activity_at" ASC, "session_id" ASC LIMIT ?`
          : `SELECT "session_id", "workspace_id", "epoch", "last_sequence", "last_activity_at"
             FROM "journal_chat_state"
             ORDER BY "last_activity_at" ASC, "session_id" ASC LIMIT ?`;
        const rows = (
          tblCur
            ? db.prepare(sql).all(tblCur.revision, tblCur.revision, tblCur.id, remaining + 1)
            : db.prepare(sql).all(remaining + 1)
        ) as {
          session_id: unknown;
          workspace_id: unknown;
          epoch: unknown;
          last_sequence: unknown;
          last_activity_at: unknown;
        }[];
        const hasMoreInTable = rows.length > remaining;
        const batch = rows.slice(0, remaining);
        let stoppedEarly = false;
        let lastAccepted = tblCur;

        for (const row of batch) {
          const sessionId = safe(row.session_id);
          const lastActivityAt =
            typeof row.last_activity_at === 'number' && Number.isSafeInteger(row.last_activity_at)
              ? row.last_activity_at
              : null;
          if (!sessionId || lastActivityAt === null) {
            throw new Error('无效 journal_chat_state 游标；不推进游标');
          }
          const lastSeq =
            typeof row.last_sequence === 'number' && Number.isSafeInteger(row.last_sequence)
              ? row.last_sequence
              : null;
          const ws = mapWorkspaceProject(row.workspace_id, profile.workspaceProjectMap);
          const isBotHomeFolder =
            typeof row.workspace_id === 'string' &&
            row.workspace_id.startsWith('folder:') &&
            botHomeSessionIds.has(sessionId);
          let rawLifecycle: string | null = null;
          let mappedState: 'working' | 'done' | 'failed' | 'idle' | null = null;
          if (latestLifecycleStmt) {
            const lcRow = latestLifecycleStmt.get(sessionId) as { lifecycle_state?: unknown } | undefined;
            rawLifecycle = safeLifecycleEnum(lcRow?.lifecycle_state);
            mappedState = normalizeLifecycleState(lcRow?.lifecycle_state);
          }

          const key = sha256(
            JSON.stringify([scopedFingerprint, 'journal_chat_state', sessionId, lastActivityAt, lastSeq]),
          );
          const event: EventRow = {
            event_id: `session:${key}`,
            source: 'session_domain',
            source_instance: 'session_domain',
            source_key: sha256(sessionId),
            type: 'session_observed',
            source_time: isoFromMs(lastActivityAt),
            observed_at: at,
            entity_json: {
              session_id: sessionId,
              ...(ws.projectId && !isBotHomeFolder ? { project_id: ws.projectId } : {}),
            },
            payload_redacted: {
              table: 'journal_chat_state',
              ...(lastSeq !== null ? { last_sequence: lastSeq } : {}),
              ...(rawLifecycle ? { lifecycle_state: rawLifecycle } : {}),
              ...(mappedState ? { state: mappedState } : {}),
              ...(ws.safeWorkspaceId ? { workspace_id: ws.safeWorkspaceId } : {}),
              ...(isBotHomeFolder ? { workspace_kind: 'bot_home' } : {}),
            },
            evidence_type: 'observed_snapshot',
            confidence: 'exact',
            source_version: scopedFingerprint,
          };
          if (!tryPush(event, [])) {
            stoppedEarly = true;
            break;
          }
          lastAccepted = { revision: lastActivityAt, id: sessionId };
        }
        nextCursor.journalChatState = lastAccepted;
        if (hasMoreInTable || stoppedEarly) hasMore = true;
        if (stoppedEarly) break;
      } else if (table === 'journal_events') {
        const tblCur = prev.journalEvents ?? null;
        const sql = tblCur
          ? `SELECT "session_id", "epoch", "sequence", "saved_at"
             FROM "journal_events"
             WHERE ("saved_at" > ?
               OR ("saved_at" = ? AND ("session_id" > ?
                 OR ("session_id" = ? AND ("epoch" > ?
                   OR ("epoch" = ? AND "sequence" > ?))))))
             ORDER BY "saved_at" ASC, "session_id" ASC, "epoch" ASC, "sequence" ASC LIMIT ?`
          : `SELECT "session_id", "epoch", "sequence", "saved_at"
             FROM "journal_events"
             ORDER BY "saved_at" ASC, "session_id" ASC, "epoch" ASC, "sequence" ASC LIMIT ?`;
        const rows = (
          tblCur
            ? db
                .prepare(sql)
                .all(
                  tblCur.savedAt,
                  tblCur.savedAt,
                  tblCur.sessionId,
                  tblCur.sessionId,
                  tblCur.epoch,
                  tblCur.epoch,
                  tblCur.sequence,
                  remaining + 1,
                )
            : db.prepare(sql).all(remaining + 1)
        ) as { session_id: unknown; epoch: unknown; sequence: unknown; saved_at: unknown }[];
        const hasMoreInTable = rows.length > remaining;
        const batch = rows.slice(0, remaining);
        let stoppedEarly = false;
        let lastAccepted = tblCur;

        for (const row of batch) {
          const sessionId = safe(row.session_id);
          const epoch = typeof row.epoch === 'string' && row.epoch.length <= 128 ? row.epoch : null;
          const sequence =
            typeof row.sequence === 'number' && Number.isSafeInteger(row.sequence) ? row.sequence : null;
          const savedAt =
            typeof row.saved_at === 'number' && Number.isSafeInteger(row.saved_at) ? row.saved_at : null;
          if (!sessionId || epoch === null || sequence === null || savedAt === null) {
            throw new Error('无效 journal_events 游标；不推进游标');
          }
          let rawLifecycle: string | null = null;
          let mappedState: 'working' | 'done' | 'failed' | 'idle' | null = null;
          if (eventLifecycleStmt) {
            const lcRow = eventLifecycleStmt.get(sessionId, epoch, sequence) as
              | { lifecycle_state?: unknown }
              | undefined;
            rawLifecycle = safeLifecycleEnum(lcRow?.lifecycle_state);
            mappedState = normalizeLifecycleState(lcRow?.lifecycle_state);
          }

          const key = sha256(
            JSON.stringify([scopedFingerprint, 'journal_events', sessionId, epoch, sequence]),
          );
          const event: EventRow = {
            event_id: `session:${key}`,
            source: 'session_domain',
            source_instance: 'session_domain',
            source_key: sha256(sessionId),
            type: 'journal_event',
            source_time: isoFromMs(savedAt),
            observed_at: at,
            entity_json: { session_id: sessionId },
            payload_redacted: {
              table: 'journal_events',
              sequence,
              ...(rawLifecycle ? { lifecycle_state: rawLifecycle } : {}),
              ...(mappedState ? { state: mappedState } : {}),
            },
            evidence_type: 'observed_snapshot',
            confidence: 'exact',
            source_version: scopedFingerprint,
          };
          if (!tryPush(event, [])) {
            stoppedEarly = true;
            break;
          }
          lastAccepted = { savedAt, sessionId, epoch, sequence };
        }
        nextCursor.journalEvents = lastAccepted;
        if (hasMoreInTable || stoppedEarly) hasMore = true;
        if (stoppedEarly) break;
      }
    }

    return {
      fingerprint: scopedFingerprint,
      rows: events,
      events,
      links,
      nextCursor,
      hasMore,
    };
  } finally {
    db.close();
  }
}

export function scanSessionDomain(
  file: string,
  roots: string[],
  profile: SessionProfile,
  cursor?: Cursor | null,
): Promise<LegacySessionDomainScanResult>;
export function scanSessionDomain(
  file: string,
  roots: string[],
  profile: OrcaSessionDomainProfile,
  cursor?: SessionDomainMultiCursor | Cursor | null,
): Promise<OrcaSessionDomainScanResult>;
export function scanSessionDomain(
  file: string,
  roots: string[],
  profile: AnySessionProfile,
  cursor?: Cursor | SessionDomainMultiCursor | null,
): Promise<SessionDomainScanResult>;
export async function scanSessionDomain(
  file: string,
  roots: string[],
  profile: AnySessionProfile,
  cursor: Cursor | SessionDomainMultiCursor | null = null,
): Promise<SessionDomainScanResult> {
  if ('mode' in profile && profile.mode === 'orca_v1') {
    return scanSessionDomainOrcaV1(file, roots, profile, cursor);
  }
  const legacyProfile = profile as SessionProfile;
  const legacyCursor = isSdomCursor(cursor) ? null : cursor;
  const at = new Date().toISOString();
  const columns = [
    legacyProfile.sessionColumn,
    ...(legacyProfile.botColumn ? [legacyProfile.botColumn] : []),
    ...(legacyProfile.projectColumn ? [legacyProfile.projectColumn] : []),
  ];
  const page = await withPage(file, roots, legacyProfile, columns, legacyCursor, row => {
    const session = safe(row[legacyProfile.sessionColumn]);
    if (!session) throw new Error('无效 session ID；不推进游标');
    const bot = legacyProfile.botColumn ? safe(row[legacyProfile.botColumn]) : undefined;
    const project = legacyProfile.projectColumn ? safe(row[legacyProfile.projectColumn]) : undefined;
    const id = sha256(
      JSON.stringify([legacyProfile.fingerprint, row[legacyProfile.idColumn], row[legacyProfile.revisionColumn]]),
    );
    return {
      event_id: `session:${id}`,
      source: 'session_domain',
      source_instance: 'session_domain',
      source_key: id,
      type: 'session_observed',
      source_time: null,
      observed_at: at,
      entity_json: {
        session_id: session,
        ...(bot ? { bot_id: bot } : {}),
        ...(project ? { project_id: project } : {}),
      },
      payload_redacted: {},
      evidence_type: 'observed_snapshot',
      confidence: 'exact',
      source_version: legacyProfile.fingerprint,
    } satisfies EventRow;
  });
  return { ...page, events: page.rows, links: [] };
}
