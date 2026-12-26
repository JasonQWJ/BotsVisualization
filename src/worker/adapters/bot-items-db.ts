import { createHash } from 'node:crypto';
import {
  SEATS,
  type Entities,
  type EventRow,
  type JsonValue,
  type LinkRow,
  type SeatId,
} from '../../protocol';
import { applyEventDisplayFields, sanitizeDisplayText, sanitizeProjectName } from '../domain/display';
import {
  openReadOnly,
  probe,
  verifyScopedSchema,
  type ScopedTableSpec,
} from './schema-probe';
import { safeIdentifier, type Cursor } from './paged-sqlite';

export const ORCA_BOT_ITEMS_TABLES = ['item_events', 'items'] as const;
export type BotItemsTableName = (typeof ORCA_BOT_ITEMS_TABLES)[number];

export interface BotItemsMultiCursor {
  kind: 'bot_items_v1';
  tables: Partial<Record<BotItemsTableName, Cursor | null>>;
}

export interface OrcaBotItemsProfile {
  mode: 'orca_v1';
  fingerprint: string;
  file?: string;
  tables?: readonly BotItemsTableName[];
  botSeatMap?: Partial<Record<string, SeatId>>;
  dispatchProjectMap?: Record<string, string>;
}

export interface BotItemProjectRef {
  projectId: string;
  projectName?: string;
}

export interface BotItemsScanResult {
  fingerprint: string;
  events: EventRow[];
  reason: string;
  links: LinkRow[];
  nextCursor: BotItemsMultiCursor | null;
  hasMore: boolean;
  itemProjects?: Record<string, BotItemProjectRef>;
}

const SAFE_ID_RE = /^[\w.:-]{1,160}$/;
const SAFE_ENUM_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const PR_REF_RE = /^[A-Za-z0-9_.-]{1,100}\/([A-Za-z0-9_.-]{1,80})#\d+$/;
const FORGE_URL_PATH_RE =
  /^\/[A-Za-z0-9_.-]{1,100}\/([A-Za-z0-9_.-]{2,80}?)(?:\.git)?\/(?:-\/)?(?:pull|pulls|issues|merge_requests|commit|commits|tree|blob|compare)(?:\/|$)/i;
const MAX_BATCH_EVENTS = 500;
const MAX_BATCH_BYTES = 200 * 1024;
const MIN_PLAUSIBLE_EPOCH_MS = Date.UTC(2020, 0, 1);
const MAX_SAFE_EPOCH_MS = 8.64e15;
const SEAT_SET = new Set<string>(SEATS);
const TABLE_SET = new Set<string>(ORCA_BOT_ITEMS_TABLES);

const ALLOWED_STATUS_EVENTS = new Set(['status', 'made', 'wait_ended']);

const STATUS_CANONICAL_MAP: Record<
  string,
  { status: string; eventType: string; state: string }
> = {
  planned: { status: 'planned', eventType: 'item_status', state: 'idle' },
  working: { status: 'working', eventType: 'item_status', state: 'working' },
  in_progress: { status: 'working', eventType: 'item_status', state: 'working' },
  waiting: { status: 'waiting', eventType: 'item_status', state: 'idle' },
  needs_you: { status: 'needs_you', eventType: 'needs_you', state: 'waiting_human' },
  'needs-you': { status: 'needs_you', eventType: 'needs_you', state: 'waiting_human' },
  blocked: { status: 'blocked', eventType: 'item_status', state: 'blocked' },
  done: { status: 'done', eventType: 'done', state: 'done' },
  completed: { status: 'done', eventType: 'done', state: 'done' },
  canceled: { status: 'cancelled', eventType: 'item_status', state: 'idle' },
  cancelled: { status: 'cancelled', eventType: 'item_status', state: 'idle' },
};

const ITEMS_OPTIONAL_COLUMNS = [
  'number',
  'question_event',
  'wait_event',
  'version',
  'last_event_id',
  'last_activity_at',
  'closed_at',
  'snoozed_until',
  'assignee_kind',
] as const;

export const ORCA_BOT_ITEMS_SCHEMA_ALLOWLIST: Record<string, ScopedTableSpec> = {
  items: {
    required: ['owner_bot_id', 'title', 'status', 'created_at', 'updated_at'],
    optional: ['uid', 'id', ...ITEMS_OPTIONAL_COLUMNS],
  },
  item_events: {
    required: ['id', 'item_uid', 'kind', 'created_at'],
    optional: ['data'],
  },
  item_links: {
    optional: ['item_uid', 'kind', 'ref', 'added_event'],
  },
  item_waiting_asks: {
    optional: ['item_uid', 'ask', 'at'],
  },
};

function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function safeId(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_ID_RE.test(value) ? value : undefined;
}

function safeEnumToken(value: unknown): string | null {
  return typeof value === 'string' && SAFE_ENUM_RE.test(value) ? value : null;
}

function safeIsoTime(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_SAFE_EPOCH_MS) {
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

function safeWaitingAskTime(eventCreatedAt: unknown, rawAt: unknown): string | null {
  const joined = safeIsoTime(eventCreatedAt);
  if (joined) {
    const ms = Date.parse(joined);
    if (Number.isFinite(ms) && ms >= MIN_PLAUSIBLE_EPOCH_MS) return joined;
  }
  if (typeof rawAt === 'number') {
    if (Number.isFinite(rawAt) && rawAt >= MIN_PLAUSIBLE_EPOCH_MS && rawAt <= MAX_SAFE_EPOCH_MS) {
      return new Date(rawAt).toISOString();
    }
    return null;
  }
  if (typeof rawAt === 'string') {
    if (/^\d+$/.test(rawAt.trim())) return null;
    const parsed = safeIsoTime(rawAt);
    if (parsed) {
      const ms = Date.parse(parsed);
      if (Number.isFinite(ms) && ms >= MIN_PLAUSIBLE_EPOCH_MS) return parsed;
    }
  }
  return null;
}

function safeNonNegInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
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

function findColumnType(
  tables: Record<string, { name: string; type: string }[]>,
  tableName: string,
  colName: string,
): string {
  const col = tables[tableName]?.find(c => c.name === colName);
  return (col?.type ?? '').toUpperCase();
}

function checkCursorVal(
  value: unknown,
  expectedType: 'integer' | 'text',
): value is string | number {
  if (expectedType === 'integer') {
    return typeof value === 'number' && Number.isSafeInteger(value);
  }
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

function isBotItemsCursor(
  cursor: Cursor | BotItemsMultiCursor | null | undefined,
): cursor is BotItemsMultiCursor {
  return Boolean(
    cursor && typeof cursor === 'object' && 'kind' in cursor && cursor.kind === 'bot_items_v1',
  );
}

function validBotSeat(
  botId: string | undefined,
  botSeatMap?: Partial<Record<string, SeatId>>,
): SeatId | undefined {
  if (!botId || !botSeatMap || !Object.prototype.hasOwnProperty.call(botSeatMap, botId)) {
    return undefined;
  }
  const seat = botSeatMap[botId];
  return typeof seat === 'string' && SEAT_SET.has(seat) ? (seat as SeatId) : undefined;
}

function normalizeBotItemStatus(
  raw: unknown,
): { status: string; eventType: string; state: string } | null {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  return STATUS_CANONICAL_MAP[key] ?? null;
}

function parseStatusTransition(raw: unknown): { fromStatus: string | null; toStatus: string | null } {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 8192) {
    return { fromStatus: null, toStatus: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { fromStatus: null, toStatus: null };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { fromStatus: null, toStatus: null };
  }
  const obj = parsed as Record<string, unknown>;
  const fromNorm = normalizeBotItemStatus(obj.from);
  const toNorm = normalizeBotItemStatus(obj.to);
  return {
    fromStatus: fromNorm?.status ?? null,
    toStatus: toNorm?.status ?? null,
  };
}

function safeProjectIdForDispatch(
  dispatchId: string | undefined,
  map?: Record<string, string>,
): string | undefined {
  if (!dispatchId || !map || !Object.prototype.hasOwnProperty.call(map, dispatchId)) {
    return undefined;
  }
  const mapped = map[dispatchId];
  if (
    typeof mapped === 'string' &&
    SAFE_ID_RE.test(mapped) &&
    !mapped.includes('/') &&
    !mapped.includes('\\')
  ) {
    return mapped;
  }
  return undefined;
}

interface ItemMeta {
  ownerBotId: string | undefined;
  title: string | null;
  number: number | null;
  status: string | null;
}

function extractRepoFromPrRef(ref: unknown): string | null {
  if (typeof ref !== 'string' || ref.length === 0 || ref.length > 256) return null;
  const match = PR_REF_RE.exec(ref.trim());
  if (!match) return null;
  const clean = sanitizeProjectName(match[1]);
  if (!clean || clean.length < 2 || !SAFE_ID_RE.test(clean)) return null;
  return clean;
}

function extractRepoFromForgeUrl(ref: unknown): string | null {
  if (typeof ref !== 'string' || ref.length === 0 || ref.length > 1024) return null;
  let parsed: URL;
  try {
    parsed = new URL(ref.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  const match = FORGE_URL_PATH_RE.exec(parsed.pathname);
  if (!match) return null;
  const clean = sanitizeProjectName(match[1]);
  if (!clean || !SAFE_ID_RE.test(clean)) return null;
  return clean;
}

interface ItemLinksSummary {
  dispatchIds: string[];
  prCount: number;
  automationCount: number;
  urlCount: number;
  prRepo: string | null;
  urlRepo: string | null;
}

interface ItemWaitingSummary {
  count: number;
  latestAt: string | null;
}

export async function scanBotItems(
  file: string,
  roots: string[],
  profile: OrcaBotItemsProfile,
  cursor: BotItemsMultiCursor | Cursor | null = null,
): Promise<BotItemsScanResult> {
  const requestedTables = profile.tables ?? ORCA_BOT_ITEMS_TABLES;
  for (const t of requestedTables) {
    if (!TABLE_SET.has(t)) {
      throw Object.assign(new Error('未批准的单据表'), {
        code: 'SCHEMA_MISMATCH',
        reasonCode: 'unapproved_table',
      });
    }
  }

  const db = await openReadOnly(file, roots);
  try {
    const schema = probe(db);
    const itemsIdCol = hasColumns(schema.tables, 'items', ['uid'])
      ? 'uid'
      : hasColumns(schema.tables, 'items', ['id'])
        ? 'id'
        : null;
    if (
      requestedTables.includes('items') &&
      (!itemsIdCol ||
        !hasColumns(schema.tables, 'items', [
          itemsIdCol,
          'owner_bot_id',
          'title',
          'status',
          'created_at',
          'updated_at',
        ]))
    ) {
      throw Object.assign(new Error('映射字段缺失'), {
        code: 'SCHEMA_MISMATCH',
        reasonCode: 'missing_required_column',
      });
    }
    if (
      requestedTables.includes('item_events') &&
      !hasColumns(schema.tables, 'item_events', ['id', 'item_uid', 'kind', 'created_at'])
    ) {
      throw Object.assign(new Error('映射字段缺失'), {
        code: 'SCHEMA_MISMATCH',
        reasonCode: 'missing_required_column',
      });
    }
    const { scopedFingerprint } = verifyScopedSchema(
      schema,
      profile.fingerprint,
      ORCA_BOT_ITEMS_SCHEMA_ALLOWLIST,
    );

    const at = new Date().toISOString();
    const prevTables: Partial<Record<BotItemsTableName, Cursor | null>> = isBotItemsCursor(cursor)
      ? cursor.tables
      : {};
    const nextTables: Partial<Record<BotItemsTableName, Cursor | null>> = { ...prevTables };

    // Lightweight metadata lookup from items (strictly allowlisted non-sensitive columns).
    const itemMetaMap = new Map<string, ItemMeta>();
    if (
      itemsIdCol &&
      hasColumns(schema.tables, 'items', [itemsIdCol, 'owner_bot_id', 'title', 'status'])
    ) {
      const hasNumber = hasColumns(schema.tables, 'items', ['number']);
      const selectCols = [
        safeIdentifier(itemsIdCol),
        safeIdentifier('owner_bot_id'),
        safeIdentifier('title'),
        safeIdentifier('status'),
        ...(hasNumber ? [safeIdentifier('number')] : []),
      ].join(', ');
      const metaRows = db.prepare(`SELECT ${selectCols} FROM "items"`).all() as Record<
        string,
        unknown
      >[];
      for (const r of metaRows) {
        const uid = safeId(r[itemsIdCol]);
        if (!uid) continue;
        const norm = normalizeBotItemStatus(r.status);
        itemMetaMap.set(uid, {
          ownerBotId: safeId(r.owner_bot_id),
          title: sanitizeDisplayText(r.title),
          number: hasNumber ? safeNonNegInt(r.number) : null,
          status: norm?.status ?? null,
        });
      }
    }

    // Read allowlisted link metadata (dispatch refs + aggregate counts only; never raw URLs/PR text).
    const itemLinksMap = new Map<string, ItemLinksSummary>();
    if (hasColumns(schema.tables, 'item_links', ['item_uid', 'kind', 'ref', 'added_event'])) {
      const linkRows = db
        .prepare('SELECT "item_uid", "kind", "ref", "added_event" FROM "item_links"')
        .all() as { item_uid: unknown; kind: unknown; ref: unknown; added_event: unknown }[];
      for (const r of linkRows) {
        const uid = safeId(r.item_uid);
        if (!uid) continue;
        let summary = itemLinksMap.get(uid);
        if (!summary) {
          summary = {
            dispatchIds: [],
            prCount: 0,
            automationCount: 0,
            urlCount: 0,
            prRepo: null,
            urlRepo: null,
          };
          itemLinksMap.set(uid, summary);
        }
        const kind = typeof r.kind === 'string' ? r.kind.trim().toLowerCase() : '';
        if (kind === 'dispatch') {
          const refId = safeId(r.ref);
          if (refId && !summary.dispatchIds.includes(refId)) {
            summary.dispatchIds.push(refId);
          }
        } else if (kind === 'pr') {
          summary.prCount += 1;
          if (!summary.prRepo) summary.prRepo = extractRepoFromPrRef(r.ref);
        } else if (kind === 'automation') {
          summary.automationCount += 1;
        } else if (kind === 'url') {
          summary.urlCount += 1;
          if (!summary.urlRepo) summary.urlRepo = extractRepoFromForgeUrl(r.ref);
        }
      }
    }

    const itemProjects: Record<string, BotItemProjectRef> = {};
    for (const [uid, summary] of itemLinksMap) {
      const dispatchProj = safeProjectIdForDispatch(
        summary.dispatchIds[0],
        profile.dispatchProjectMap,
      );
      const repoName = summary.prRepo ?? summary.urlRepo;
      if (dispatchProj) {
        const cleanProjName = repoName ?? sanitizeProjectName(dispatchProj);
        itemProjects[uid] = cleanProjName
          ? { projectId: dispatchProj, projectName: cleanProjName }
          : { projectId: dispatchProj };
      } else if (repoName) {
        itemProjects[uid] = { projectId: repoName, projectName: repoName };
      }
    }

    // Read waiting ask counts and latest timestamps only (never read rules text).
    // Note: in Orca's bot-items.sqlite, item_waiting_asks.at is an item_events.id integer FK.
    const waitingAsksMap = new Map<string, ItemWaitingSummary>();
    if (hasColumns(schema.tables, 'item_waiting_asks', ['item_uid', 'ask', 'at'])) {
      const canJoinEvents = hasColumns(schema.tables, 'item_events', ['id', 'created_at']);
      const askRows = (
        canJoinEvents
          ? db
              .prepare(
                'SELECT a."item_uid", a."ask", a."at", e."created_at" AS "event_created_at" FROM "item_waiting_asks" a LEFT JOIN "item_events" e ON e."id" = a."at"',
              )
              .all()
          : db.prepare('SELECT "item_uid", "ask", "at" FROM "item_waiting_asks"').all()
      ) as { item_uid: unknown; ask: unknown; at: unknown; event_created_at?: unknown }[];
      for (const r of askRows) {
        const uid = safeId(r.item_uid);
        if (!uid) continue;
        const isoAt = safeWaitingAskTime(r.event_created_at, r.at);
        const existing = waitingAsksMap.get(uid);
        if (!existing) {
          waitingAsksMap.set(uid, { count: 1, latestAt: isoAt });
        } else {
          existing.count += 1;
          if (isoAt && (!existing.latestAt || isoAt > existing.latestAt)) {
            existing.latestAt = isoAt;
          }
        }
      }
    }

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
        throw new Error('单条单据事件超过批次字节上限');
      }
      events.push(event);
      links.push(...rowLinks);
      accumulatedBytes = nextBytes;
      return true;
    };

    const appendBotSeatLinks = (
      rowLinks: LinkRow[],
      key: string,
      eventId: string,
      ownerBotId: string | undefined,
      seat: SeatId | undefined,
    ) => {
      if (ownerBotId && seat) {
        rowLinks.push({
          link_id: `binding:${key}:bot_seat`,
          from_type: 'bot',
          from_id: ownerBotId,
          to_type: 'seat',
          to_id: seat,
          relation: 'binding',
          evidence_ref: eventId,
          confidence: 'exact',
          valid_from: at,
          valid_to: null,
        });
      }
    };

    for (const table of requestedTables) {
      const remaining = MAX_BATCH_EVENTS - events.length;
      if (remaining <= 0) {
        hasMore = true;
        break;
      }
      const tblCursor = prevTables[table] ?? null;

      if (table === 'item_events') {
        const hasDataCol = hasColumns(schema.tables, 'item_events', ['data']);
        const statusDataExpr = hasDataCol
          ? 'CASE WHEN "kind" = \'status\' THEN "data" ELSE NULL END AS "status_data"'
          : 'NULL AS "status_data"';
        const where = tblCursor
          ? 'WHERE "kind" IN (\'status\', \'made\', \'wait_ended\') AND "id" > ?'
          : 'WHERE "kind" IN (\'status\', \'made\', \'wait_ended\')';
        const stmt = db.prepare(
          `SELECT "id", "item_uid", "kind", "created_at", ${statusDataExpr} FROM "item_events" ${where} ORDER BY "id" ASC LIMIT ?`,
        );
        const fetchLimit = remaining + 1;
        const rows = (
          tblCursor ? stmt.all(tblCursor.revision, fetchLimit) : stmt.all(fetchLimit)
        ) as Record<string, unknown>[];

        for (const row of rows.slice(0, remaining)) {
          if (!checkCursorVal(row.id, 'integer')) {
            throw new Error('无效游标值；已停止且不推进游标');
          }
        }
        for (let i = 1; i < rows.length; i++) {
          if (rows[i].id === rows[i - 1].id) {
            throw new Error('游标键不唯一；已停止且不推进游标');
          }
        }

        const hasMoreInTable = rows.length > remaining;
        let stoppedEarly = false;
        let lastAccepted: Cursor | null = tblCursor;

        for (const row of rows.slice(0, remaining)) {
          const id = Number(row.id);
          const itemUid = safeId(row.item_uid);
          const kind = typeof row.kind === 'string' ? row.kind.trim().toLowerCase() : '';
          if (!itemUid || !ALLOWED_STATUS_EVENTS.has(kind)) {
            lastAccepted = { revision: id, id };
            continue;
          }

          const meta = itemMetaMap.get(itemUid);
          const ownerBotId = meta?.ownerBotId;
          const seat = validBotSeat(ownerBotId, profile.botSeatMap);
          const linkSummary = itemLinksMap.get(itemUid);
          const dispatchId = linkSummary?.dispatchIds[0];
          const dispatchProjectId = safeProjectIdForDispatch(dispatchId, profile.dispatchProjectMap);
          const linkRepoName = linkSummary?.prRepo ?? linkSummary?.urlRepo ?? null;
          const projectId = dispatchProjectId ?? (linkRepoName ?? undefined);
          const projectName = linkRepoName;
          const taskTitle = meta?.title ?? null;

          const transition =
            kind === 'status'
              ? parseStatusTransition(row.status_data)
              : { fromStatus: null, toStatus: null };
          const toNorm = transition.toStatus
            ? normalizeBotItemStatus(transition.toStatus)
            : null;

          const key = sha256(JSON.stringify([scopedFingerprint, 'item_events', id, itemUid]));
          const eventId = `bot_items:${key}`;
          const entities: Entities = {
            item_id: itemUid,
            ...(ownerBotId ? { bot_id: ownerBotId } : {}),
            ...(seat ? { agy_seat: seat } : {}),
            ...(dispatchId ? { dispatch_id: dispatchId } : {}),
            ...(projectId ? { project_id: projectId } : {}),
          };

          const payload: Record<string, JsonValue> = {
            table: 'item_events',
            item_event_kind: kind,
            ...(meta?.number !== null && meta?.number !== undefined ? { item_number: meta.number } : {}),
            ...(kind === 'wait_ended'
              ? { from_status: 'waiting', to_status: 'working', item_status: 'working', state: 'working' }
              : {
                  ...(transition.fromStatus ? { from_status: transition.fromStatus } : {}),
                  ...(transition.toStatus ? { to_status: transition.toStatus, item_status: transition.toStatus } : {}),
                  ...(kind === 'status' && toNorm ? { state: toNorm.state } : {}),
                }),
            ...(taskTitle ? { task_title: taskTitle } : {}),
            ...(projectName ? { project_name: projectName } : {}),
          };

          const eventType =
            kind === 'made'
              ? 'item_created'
              : kind === 'wait_ended'
                ? 'item_status'
                : kind === 'status' && toNorm
                  ? toNorm.eventType
                  : 'item_event';

          const rowLinks: LinkRow[] = [];
          appendBotSeatLinks(rowLinks, key, eventId, ownerBotId, seat);

          const event = applyEventDisplayFields(
            {
              event_id: eventId,
              source: 'bot_items',
              source_instance: 'bot_items',
              source_key: sha256(itemUid),
              type: eventType,
              source_time: safeIsoTime(row.created_at),
              observed_at: at,
              entity_json: entities,
              payload_redacted: payload,
              evidence_type: 'observed_snapshot',
              confidence: 'exact',
              source_version: scopedFingerprint,
            },
            { taskTitle, ...(projectName ? { projectName } : {}) },
          );

          if (!tryPush(event, rowLinks)) {
            stoppedEarly = true;
            break;
          }
          lastAccepted = { revision: id, id };
        }
        nextTables.item_events = lastAccepted;
        if (hasMoreInTable || stoppedEarly) hasMore = true;
        if (stoppedEarly) break;
      } else if (table === 'items' && itemsIdCol) {
        const optionalCols = ITEMS_OPTIONAL_COLUMNS.filter(col =>
          hasColumns(schema.tables, 'items', [col]),
        );
        const selectCols = [
          itemsIdCol,
          'owner_bot_id',
          'title',
          'status',
          'created_at',
          'updated_at',
          ...optionalCols,
        ];
        const revType: 'integer' | 'text' = findColumnType(
          schema.tables,
          'items',
          'updated_at',
        ).includes('INT')
          ? 'integer'
          : 'text';
        const safeIdCol = safeIdentifier(itemsIdCol);
        const safeRevCol = safeIdentifier('updated_at');
        const selectList = selectCols.map(safeIdentifier).join(', ');
        const where = tblCursor
          ? `WHERE (${safeRevCol} > ? OR (${safeRevCol} = ? AND ${safeIdCol} > ?))`
          : '';
        const stmt = db.prepare(
          `SELECT ${selectList} FROM "items" ${where} ORDER BY ${safeRevCol} ASC, ${safeIdCol} ASC LIMIT ?`,
        );
        const fetchLimit = remaining + 1;
        const rows = (
          tblCursor
            ? stmt.all(tblCursor.revision, tblCursor.revision, tblCursor.id, fetchLimit)
            : stmt.all(fetchLimit)
        ) as Record<string, unknown>[];

        for (const row of rows.slice(0, remaining)) {
          if (!checkCursorVal(row.updated_at, revType) || !checkCursorVal(row[itemsIdCol], 'text')) {
            throw new Error('无效游标值；已停止且不推进游标');
          }
        }
        for (let i = 1; i < rows.length; i++) {
          if (
            rows[i].updated_at === rows[i - 1].updated_at &&
            rows[i][itemsIdCol] === rows[i - 1][itemsIdCol]
          ) {
            throw new Error('游标键不唯一；已停止且不推进游标');
          }
        }

        const hasMoreInTable = rows.length > remaining;
        let stoppedEarly = false;
        let lastAccepted: Cursor | null = tblCursor;

        for (const row of rows.slice(0, remaining)) {
          const itemUid = String(row[itemsIdCol]);
          const updatedAt = row.updated_at as string | number;
          const safeItemId = safeId(itemUid);
          if (!safeItemId) {
            lastAccepted = { revision: updatedAt, id: itemUid };
            continue;
          }

          const ownerBotId = safeId(row.owner_bot_id);
          const seat = validBotSeat(ownerBotId, profile.botSeatMap);
          const norm = normalizeBotItemStatus(row.status);
          const status = norm?.status ?? 'unknown';
          const taskTitle = sanitizeDisplayText(row.title);
          const linkSummary = itemLinksMap.get(safeItemId);
          const dispatchId = linkSummary?.dispatchIds[0];
          const dispatchProjectId = safeProjectIdForDispatch(dispatchId, profile.dispatchProjectMap);
          const linkRepoName = linkSummary?.prRepo ?? linkSummary?.urlRepo ?? null;
          const projectId = dispatchProjectId ?? (linkRepoName ?? undefined);
          const projectName = linkRepoName;
          const waitSummary = waitingAsksMap.get(safeItemId);
          const itemNumber = safeNonNegInt(row.number);
          const version = safeNonNegInt(row.version);
          const assigneeKind = safeEnumToken(row.assignee_kind);
          const hasQuestionEvent =
            row.question_event !== null && row.question_event !== undefined && Number(row.question_event) > 0;
          const hasWaitEvent =
            row.wait_event !== null && row.wait_event !== undefined && Number(row.wait_event) > 0;

          const key = sha256(
            JSON.stringify([scopedFingerprint, 'items', safeItemId, updatedAt, status]),
          );
          const eventId = `bot_items:${key}`;
          const entities: Entities = {
            item_id: safeItemId,
            ...(ownerBotId ? { bot_id: ownerBotId } : {}),
            ...(seat ? { agy_seat: seat } : {}),
            ...(dispatchId ? { dispatch_id: dispatchId } : {}),
            ...(projectId ? { project_id: projectId } : {}),
          };

          const payload: Record<string, JsonValue> = {
            table: 'items',
            status,
            ...(status !== 'unknown' ? { item_status: status } : {}),
            ...(norm ? { state: norm.state } : {}),
            ...(itemNumber !== null ? { item_number: itemNumber } : {}),
            ...(version !== null ? { version } : {}),
            ...(hasQuestionEvent ? { has_question_event: true } : {}),
            ...(hasWaitEvent ? { has_wait_event: true } : {}),
            ...(waitSummary && waitSummary.count > 0 ? { waiting_ask_count: waitSummary.count } : {}),
            ...(waitSummary?.latestAt ? { waiting_ask_at: waitSummary.latestAt } : {}),
            ...(linkSummary && linkSummary.prCount > 0 ? { pr_link_count: linkSummary.prCount } : {}),
            ...(linkSummary && linkSummary.automationCount > 0
              ? { automation_link_count: linkSummary.automationCount }
              : {}),
            ...(linkSummary && linkSummary.urlCount > 0 ? { url_link_count: linkSummary.urlCount } : {}),
            ...(assigneeKind ? { assignee_kind: assigneeKind } : {}),
            ...(taskTitle ? { task_title: taskTitle } : {}),
            ...(projectName ? { project_name: projectName } : {}),
          };

          const sourceTime =
            safeIsoTime(row.last_activity_at) ??
            safeIsoTime(row.closed_at) ??
            safeIsoTime(updatedAt) ??
            safeIsoTime(row.created_at);

          const rowLinks: LinkRow[] = [];
          appendBotSeatLinks(rowLinks, key, eventId, ownerBotId, seat);

          const event = applyEventDisplayFields(
            {
              event_id: eventId,
              source: 'bot_items',
              source_instance: 'bot_items',
              source_key: sha256(safeItemId),
              type: norm?.eventType ?? 'item_status',
              source_time: sourceTime,
              observed_at: at,
              entity_json: entities,
              payload_redacted: payload,
              evidence_type: 'observed_snapshot',
              confidence: 'exact',
              source_version: scopedFingerprint,
            },
            { taskTitle, ...(projectName ? { projectName } : {}) },
          );

          if (!tryPush(event, rowLinks)) {
            stoppedEarly = true;
            break;
          }
          lastAccepted = { revision: updatedAt, id: itemUid };
        }
        nextTables.items = lastAccepted;
        if (hasMoreInTable || stoppedEarly) hasMore = true;
        if (stoppedEarly) break;
      }
    }

    return {
      fingerprint: scopedFingerprint,
      events,
      links,
      reason: 'ok',
      nextCursor: { kind: 'bot_items_v1', tables: nextTables },
      hasMore,
      ...(Object.keys(itemProjects).length > 0 ? { itemProjects } : {}),
    };
  } finally {
    db.close();
  }
}
