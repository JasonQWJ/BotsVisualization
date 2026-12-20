import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import path, { join } from 'node:path';
import type { EventRow, SeatId } from '../../protocol';
import {
  agySessionHashDir,
  resolveAgyAllowedRoots,
  type ResolveAgyRootsOptions,
} from '../security/runtime-roots';
import {
  AGY_PB_LIMITS,
  parseAgyGenMetadata,
  parseAgyStepMetadataTimestamps,
} from './agy-protobuf';
import { openReadOnly, probe } from './schema-probe';
import { withPage, type BaseProfile, type Cursor } from './paged-sqlite';

export { AGY_PB_LIMITS, parseAgyGenMetadata, parseAgyStepMetadataTimestamps };

export interface AgyProfile extends BaseProfile {
  file?: string;
  allowedRoot?: string;
  allowedRoots?: string[];
  modelColumn: string;
  inputColumn: string;
  outputColumn: string;
  cacheReadColumn?: string;
  cacheWriteColumn?: string;
  ttftColumn?: string;
  durationColumn?: string;
  sessionColumn?: string;
  inputIsUncached?: boolean;
}

export interface AgyProtobufProfile {
  mode: 'protobuf_v1';
  fingerprint: string;
  file?: string;
  allowedRoot?: string;
  allowedRoots?: string[];
  acpSessionsRoot?: string;
  sessionId?: string;
  sessionIds?: string[];
}

export type AnyAgyProfile = AgyProfile | AgyProtobufProfile;

export interface AgyDirCursor {
  kind: 'agy_dir_v1';
  files: Record<string, Cursor | null>;
}

const MAX_BATCH_EVENTS = 500;
const MAX_BATCH_BYTES = 200 * 1024;
const SAFE_ID_RE = /^[\w.:-]{1,160}$/;

function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function num(x: unknown): number | null {
  const n = Number(x);
  return x !== null && x !== undefined && Number.isFinite(n) && n >= 0 ? n : null;
}

function isDirCursor(cursor: Cursor | AgyDirCursor | null | undefined): cursor is AgyDirCursor {
  return Boolean(cursor && typeof cursor === 'object' && 'kind' in cursor && cursor.kind === 'agy_dir_v1');
}

function asBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return null;
}

function safeNativeIdFromPath(filePath: string): string {
  const base = path.basename(filePath, path.extname(filePath));
  return SAFE_ID_RE.test(base) ? base : sha256(base).slice(0, 32);
}

function hasColumns(
  tables: Record<string, { name: string; type: string }[]>,
  tableName: string,
  required: readonly string[],
): boolean {
  const cols = tables[tableName];
  if (!cols) return false;
  const set = new Set(cols.map(c => c.name));
  return required.every(col => set.has(col));
}

export interface ScanAgyProtobufOptions {
  sourceInstance?: string;
  seat?: SeatId;
  maxEvents?: number;
  maxBytes?: number;
  allowZeroOnBudgetExceeded?: boolean;
}

export async function scanAgyProtobuf(
  file: string,
  roots: string[],
  profile: AgyProtobufProfile,
  cursor: Cursor | null = null,
  options?: ScanAgyProtobufOptions,
) {
  const db = await openReadOnly(file, roots);
  try {
    const schema = probe(db);
    if (schema.fingerprint !== profile.fingerprint) {
      throw Object.assign(new Error('schema 指纹不匹配'), { code: 'SCHEMA_MISMATCH' });
    }
    if (!hasColumns(schema.tables, 'gen_metadata', ['idx', 'data'])) {
      throw Object.assign(new Error('映射字段缺失'), { code: 'SCHEMA_MISMATCH' });
    }

    const effectiveMaxEvents = Math.min(
      MAX_BATCH_EVENTS,
      Math.max(1, Math.floor(options?.maxEvents ?? MAX_BATCH_EVENTS)),
    );
    const effectiveMaxBytes = Math.min(
      MAX_BATCH_BYTES,
      Math.max(1, Math.floor(options?.maxBytes ?? MAX_BATCH_BYTES)),
    );
    const startIdx =
      cursor && typeof cursor.revision === 'number' && Number.isSafeInteger(cursor.revision)
        ? cursor.revision
        : null;
    const stmt =
      startIdx !== null
        ? db.prepare('SELECT "idx", "data" FROM "gen_metadata" WHERE "idx" > ? ORDER BY "idx" ASC LIMIT ?')
        : db.prepare('SELECT "idx", "data" FROM "gen_metadata" ORDER BY "idx" ASC LIMIT ?');
    const rawRows = (
      startIdx !== null ? stmt.all(startIdx, effectiveMaxEvents + 1) : stmt.all(effectiveMaxEvents + 1)
    ) as {
      idx: unknown;
      data: unknown;
    }[];

    const batch = rawRows.slice(0, effectiveMaxEvents);
    for (const row of batch) {
      if (typeof row.idx !== 'number' || !Number.isSafeInteger(row.idx)) {
        throw new Error('无效游标值；已停止且不推进游标');
      }
    }
    for (let i = 1; i < rawRows.length; i++) {
      if (rawRows[i].idx === rawRows[i - 1].idx) {
        throw new Error('游标键不唯一；已停止且不推进游标');
      }
    }

    const parsedEntries: {
      idx: number;
      parsed: NonNullable<ReturnType<typeof parseAgyGenMetadata>>;
      dedupKey: string;
    }[] = [];
    const wantedResponseHashes = new Set<string>();
    const seenDedup = new Set<string>();
    const nativeId = safeNativeIdFromPath(file);
    let lastScannedIdx: number | null = startIdx;

    for (const row of batch) {
      const idx = Number(row.idx);
      const blob = asBytes(row.data);
      const parsed = blob ? parseAgyGenMetadata(blob) : null;
      if (!parsed) {
        // Fail-closed per malformed/oversized row while advancing cursor cleanly.
        lastScannedIdx = idx;
        continue;
      }
      const dedupKey =
        parsed.responseIdHash ??
        parsed.requestIdHash ??
        sha256(JSON.stringify([nativeId, 'gen', idx]));
      if (seenDedup.has(dedupKey)) {
        lastScannedIdx = idx;
        continue;
      }
      seenDedup.add(dedupKey);
      if (parsed.responseIdHash) wantedResponseHashes.add(parsed.responseIdHash);
      parsedEntries.push({ idx, parsed, dedupKey });
      lastScannedIdx = idx;
    }

    // Optional wall-clock join from steps.metadata (step_type = 15 only; NEVER reads step_payload).
    const stepTimeMap = new Map<string, { createdAt: string | null; finishedAt: string | null }>();
    if (
      wantedResponseHashes.size > 0 &&
      hasColumns(schema.tables, 'steps', ['step_type', 'metadata'])
    ) {
      const stepRows = db
        .prepare('SELECT "metadata" FROM "steps" WHERE "step_type" = 15 AND "metadata" IS NOT NULL')
        .all() as { metadata: unknown }[];
      for (const sr of stepRows) {
        const metaBytes = asBytes(sr.metadata);
        if (!metaBytes) continue;
        const ts = parseAgyStepMetadataTimestamps(metaBytes);
        if (!ts?.responseIdHash || !wantedResponseHashes.has(ts.responseIdHash)) continue;
        stepTimeMap.set(ts.responseIdHash, {
          createdAt: ts.createdAt,
          finishedAt: ts.finishedAt,
        });
      }
    }

    const at = new Date().toISOString();
    const events: EventRow[] = [];
    let accumulatedBytes = 0;
    let stoppedEarly = false;
    let nextCursor: Cursor | null = cursor;
    const sessionId =
      typeof profile.sessionId === 'string' && SAFE_ID_RE.test(profile.sessionId)
        ? profile.sessionId
        : undefined;
    const sourceInstance = options?.sourceInstance ?? 'agy';
    const seat = options?.seat;

    for (const entry of parsedEntries) {
      const { idx, parsed, dedupKey } = entry;
      const stepTimes = parsed.responseIdHash ? stepTimeMap.get(parsed.responseIdHash) : undefined;
      const event: EventRow = {
        event_id: `agy:pb:${dedupKey}`,
        source: 'agy',
        source_instance: sourceInstance,
        source_key: dedupKey,
        type: 'usage',
        source_time: stepTimes?.finishedAt ?? stepTimes?.createdAt ?? null,
        observed_at: at,
        entity_json: {
          ...(sessionId ? { session_id: sessionId } : {}),
          ...(seat ? { agy_seat: seat } : {}),
        },
        payload_redacted: {
          model: parsed.model,
          input_tokens: parsed.inputTokens,
          cache_read_tokens: parsed.cacheReadTokens,
          cache_creation_tokens: null,
          cache_hit_rate: parsed.cacheHitRate,
          output_tokens: parsed.outputTokens,
          thinking_tokens: parsed.thinkingTokens,
          visible_output_tokens: parsed.visibleOutputTokens,
          ttft_ms: parsed.ttftMs,
          stream_duration_ms: parsed.streamDurationMs,
          duration_ms: parsed.durationMs,
          tokens_per_sec: parsed.tokensPerSec,
          speed_tps: parsed.tokensPerSec,
          quota_fraction: null,
          ...(parsed.contextTokensUsed !== null ? { context_tokens_used: parsed.contextTokensUsed } : {}),
          ...(parsed.contextWindowMax !== null ? { context_window_max: parsed.contextWindowMax } : {}),
          ...(parsed.retryCount !== null ? { retry_count: parsed.retryCount } : {}),
        },
        evidence_type: 'observed_snapshot',
        confidence: 'exact',
        source_version: profile.fingerprint,
      };
      const eventBytes = Buffer.byteLength(JSON.stringify(event), 'utf8');
      const nextBytes = events.length === 0 ? eventBytes : accumulatedBytes + 1 + eventBytes;
      if (nextBytes > effectiveMaxBytes && (events.length > 0 || options?.allowZeroOnBudgetExceeded)) {
        stoppedEarly = true;
        break;
      }
      events.push(event);
      accumulatedBytes = nextBytes;
      nextCursor = { revision: idx, id: idx };
    }

    if (!stoppedEarly && lastScannedIdx !== null) {
      nextCursor = { revision: lastScannedIdx, id: lastScannedIdx };
    }

    return {
      fingerprint: schema.fingerprint,
      rows: events,
      events,
      nextCursor,
      hasMore: rawRows.length > effectiveMaxEvents || stoppedEarly,
      byteLength: accumulatedBytes,
      byteCapped: stoppedEarly,
    };
  } finally {
    db.close();
  }
}

export async function scanAgy(
  file: string,
  roots: string[],
  profile: AnyAgyProfile,
  cursor: Cursor | null = null,
) {
  if ('mode' in profile && profile.mode === 'protobuf_v1') {
    return scanAgyProtobuf(file, roots, profile, cursor);
  }
  const flat = profile as AgyProfile;
  const at = new Date().toISOString();
  const optional = [
    flat.cacheReadColumn,
    flat.cacheWriteColumn,
    flat.ttftColumn,
    flat.durationColumn,
    flat.sessionColumn,
  ].filter((x): x is string => !!x);
  const page = await withPage(
    file,
    roots,
    flat,
    [flat.modelColumn, flat.inputColumn, flat.outputColumn, ...optional],
    cursor,
    row => {
      const id = createHash('sha256')
        .update(JSON.stringify([flat.fingerprint, row[flat.idColumn], row[flat.revisionColumn]]))
        .digest('hex');
      const model =
        typeof row[flat.modelColumn] === 'string' &&
        /^[\w.:-]{1,160}$/.test(row[flat.modelColumn] as string)
          ? String(row[flat.modelColumn])
          : null;
      const input = num(row[flat.inputColumn]);
      const output = num(row[flat.outputColumn]);
      const read = flat.cacheReadColumn ? num(row[flat.cacheReadColumn]) : null;
      const write = flat.cacheWriteColumn ? num(row[flat.cacheWriteColumn]) : null;
      const ttft = flat.ttftColumn ? num(row[flat.ttftColumn]) : null;
      const duration = flat.durationColumn ? num(row[flat.durationColumn]) : null;
      const denominator =
        flat.inputIsUncached === true && input !== null && read !== null && write !== null
          ? input + read + write
          : null;
      const session =
        flat.sessionColumn &&
        typeof row[flat.sessionColumn] === 'string' &&
        /^[\w.:-]{1,160}$/.test(row[flat.sessionColumn] as string)
          ? String(row[flat.sessionColumn])
          : undefined;
      const rawCacheHitRate = denominator && read !== null ? read / denominator : null;
      const rawSpeedTps = duration && output !== null ? output / (duration / 1000) : null;
      const cacheHitRate = rawCacheHitRate !== null && Number.isFinite(rawCacheHitRate) ? rawCacheHitRate : null;
      const speedTps = rawSpeedTps !== null && Number.isFinite(rawSpeedTps) ? rawSpeedTps : null;
      return {
        event_id: `agy:${id}`,
        source: 'agy',
        source_instance: 'agy',
        source_key: createHash('sha256')
          .update(JSON.stringify([flat.fingerprint, row[flat.idColumn]]))
          .digest('hex'),
        type: 'usage',
        source_time: null,
        observed_at: at,
        entity_json: session ? { session_id: session } : {},
        payload_redacted: {
          model,
          input_tokens: input,
          output_tokens: output,
          cache_hit_rate: cacheHitRate,
          ttft_ms: ttft,
          speed_tps: speedTps,
          quota_fraction: null,
        },
        evidence_type: 'observed_snapshot',
        confidence: 'exact',
        source_version: flat.fingerprint,
      } satisfies EventRow;
    },
  );
  return { ...page, events: page.rows };
}

function mergeSeatRootOptions(
  profile: AnyAgyProfile,
  options?: ResolveAgyRootsOptions,
): {
  profileAllowedRoots: string[] | undefined;
  acpSessionsRoots: string[] | undefined;
  sessionIds: string[] | undefined;
  combinedSessionIds: string[];
  hasExplicitSessionIds: boolean;
} {
  const explicitEmptyProfileRoots =
    (profile.allowedRoots !== undefined && profile.allowedRoots.length === 0 && !profile.allowedRoot) ||
    (options?.profileAllowedRoots !== undefined && options.profileAllowedRoots.length === 0);
  const hasExplicitProfileRoots =
    profile.allowedRoot !== undefined ||
    profile.allowedRoots !== undefined ||
    options?.profileAllowedRoots !== undefined;
  const combinedProfileRoots = explicitEmptyProfileRoots
    ? []
    : [
        ...(profile.allowedRoot ? [profile.allowedRoot] : []),
        ...(profile.allowedRoots ?? []),
        ...(options?.profileAllowedRoots ?? []),
      ];

  const hasProfileAcpRoot = 'acpSessionsRoot' in profile && profile.acpSessionsRoot !== undefined;
  const explicitEmptyAcpRoots =
    options?.acpSessionsRoots !== undefined && options.acpSessionsRoots.length === 0;
  const hasExplicitAcpRoots = hasProfileAcpRoot || options?.acpSessionsRoots !== undefined;
  const combinedAcpRoots = explicitEmptyAcpRoots
    ? []
    : [
        ...('acpSessionsRoot' in profile && profile.acpSessionsRoot ? [profile.acpSessionsRoot] : []),
        ...(options?.acpSessionsRoots ?? []),
      ];

  const hasProfileSessionId = 'sessionId' in profile && profile.sessionId !== undefined;
  const hasProfileSessionIds = 'sessionIds' in profile && profile.sessionIds !== undefined;
  const explicitEmptySessionIds =
    (hasProfileSessionIds && profile.sessionIds!.length === 0 && !hasProfileSessionId) ||
    (options?.sessionIds !== undefined && options.sessionIds.length === 0);
  const hasExplicitSessionIds =
    hasProfileSessionId || hasProfileSessionIds || options?.sessionIds !== undefined;
  const combinedSessionIds = explicitEmptySessionIds
    ? []
    : [
        ...new Set([
          ...('sessionId' in profile && profile.sessionId ? [profile.sessionId] : []),
          ...('sessionIds' in profile && profile.sessionIds ? profile.sessionIds : []),
          ...(options?.sessionIds ?? []),
        ]),
      ];

  return {
    profileAllowedRoots: hasExplicitProfileRoots ? combinedProfileRoots : undefined,
    acpSessionsRoots: hasExplicitAcpRoots ? combinedAcpRoots : undefined,
    sessionIds: hasExplicitSessionIds ? combinedSessionIds : undefined,
    combinedSessionIds,
    hasExplicitSessionIds,
  };
}

export async function scanAgyForSeat(
  seat: SeatId,
  file: string,
  profile: AnyAgyProfile,
  options?: ResolveAgyRootsOptions & { cursor?: Cursor | null },
) {
  const merged = mergeSeatRootOptions(profile, options);
  const roots = await resolveAgyAllowedRoots(seat, {
    ...options,
    profileAllowedRoots: merged.profileAllowedRoots,
    acpSessionsRoots: merged.acpSessionsRoots,
    sessionIds: merged.sessionIds,
  });
  if (roots.length === 0) {
    throw new Error('AGY 白名单根目录未就绪或路径被拒绝');
  }
  if ('mode' in profile && profile.mode === 'protobuf_v1') {
    const page = await scanAgyProtobuf(file, roots, profile, options?.cursor ?? null, {
      sourceInstance: `agy-${seat}`,
      seat,
    });
    return { ...page, rows: page.events };
  }
  const page = await scanAgy(file, roots, profile, options?.cursor ?? null);
  const events = page.events.map(e => ({
    ...e,
    source_instance: `agy-${seat}`,
    entity_json: { ...e.entity_json, agy_seat: seat },
  }));
  return { ...page, rows: events, events };
}

export async function scanAgySessionsForSeat(
  seat: SeatId,
  profile: AgyProtobufProfile,
  options?: ResolveAgyRootsOptions & { cursor?: AgyDirCursor | Cursor | null },
): Promise<{
  fingerprint: string;
  rows: EventRow[];
  events: EventRow[];
  nextCursor: AgyDirCursor;
  hasMore: boolean;
}> {
  const merged = mergeSeatRootOptions(profile, options);
  const roots = await resolveAgyAllowedRoots(seat, {
    ...options,
    profileAllowedRoots: merged.profileAllowedRoots,
    acpSessionsRoots: merged.acpSessionsRoots,
    sessionIds: merged.sessionIds,
  });
  if (roots.length === 0) {
    throw new Error('AGY 白名单根目录未就绪或路径被拒绝');
  }

  const uniqueSids = merged.hasExplicitSessionIds
    ? merged.combinedSessionIds
    : [...new Set(options?.policy?.perSeatSessionIds?.[seat] ?? [])];
  const hashToSessionId = new Map<string, string>();
  for (const sid of uniqueSids) {
    hashToSessionId.set(agySessionHashDir(sid), sid);
  }

  const prevFiles: Record<string, Cursor | null> = isDirCursor(options?.cursor)
    ? { ...options!.cursor!.files }
    : {};
  const nextFiles: Record<string, Cursor | null> = { ...prevFiles };
  const events: EventRow[] = [];
  let accumulatedBytes = 0;
  let hasMore = false;
  let budgetExhausted = false;
  let lastFingerprint = profile.fingerprint;

  for (const sessionRoot of [...roots].sort()) {
    if (budgetExhausted) break;
    const convDir = join(sessionRoot, 'conversations');
    let dirStat;
    try {
      dirStat = await lstat(convDir);
    } catch {
      continue;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
    const entries = (await readdir(convDir)).filter(name => name.endsWith('.db')).sort();
    const sid = hashToSessionId.get(path.basename(sessionRoot));

    for (const fileName of entries) {
      const remainingEvents = MAX_BATCH_EVENTS - events.length;
      const remainingBytes =
        events.length === 0 ? MAX_BATCH_BYTES : MAX_BATCH_BYTES - accumulatedBytes - 1;
      if (remainingEvents <= 0 || remainingBytes <= 0) {
        hasMore = true;
        budgetExhausted = true;
        break;
      }
      const dbFile = join(convDir, fileName);
      let fileStat;
      try {
        fileStat = await lstat(dbFile);
      } catch {
        continue;
      }
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) continue;

      const fileKey = sha256(dbFile).slice(0, 24);
      const fileCursor = prevFiles[fileKey] ?? null;
      const page = await scanAgyProtobuf(
        dbFile,
        roots,
        { ...profile, sessionId: sid },
        fileCursor,
        {
          sourceInstance: `agy-${seat}`,
          seat,
          maxEvents: remainingEvents,
          maxBytes: remainingBytes,
          allowZeroOnBudgetExceeded: events.length > 0,
        },
      );
      lastFingerprint = page.fingerprint;

      if (page.events.length > 0) {
        const hadEvents = events.length > 0;
        events.push(...page.events);
        accumulatedBytes = hadEvents
          ? accumulatedBytes + 1 + page.byteLength
          : page.byteLength;
      }
      nextFiles[fileKey] = page.nextCursor;
      if (page.hasMore) hasMore = true;
      if (page.byteCapped || events.length >= MAX_BATCH_EVENTS || accumulatedBytes >= MAX_BATCH_BYTES) {
        hasMore = true;
        budgetExhausted = true;
        break;
      }
    }
    if (budgetExhausted) break;
  }

  return {
    fingerprint: lastFingerprint,
    rows: events,
    events,
    nextCursor: { kind: 'agy_dir_v1', files: nextFiles },
    hasMore,
  };
}
