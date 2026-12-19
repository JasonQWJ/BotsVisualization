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

export async function scanAgyProtobuf(
  file: string,
  roots: string[],
  profile: AgyProtobufProfile,
  cursor: Cursor | null = null,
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

    const startIdx =
      cursor && typeof cursor.revision === 'number' && Number.isSafeInteger(cursor.revision)
        ? cursor.revision
        : null;
    const stmt =
      startIdx !== null
        ? db.prepare('SELECT "idx", "data" FROM "gen_metadata" WHERE "idx" > ? ORDER BY "idx" ASC LIMIT 501')
        : db.prepare('SELECT "idx", "data" FROM "gen_metadata" ORDER BY "idx" ASC LIMIT 501');
    const rawRows = (startIdx !== null ? stmt.all(startIdx) : stmt.all()) as {
      idx: unknown;
      data: unknown;
    }[];

    const batch = rawRows.slice(0, MAX_BATCH_EVENTS);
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

    for (const entry of parsedEntries) {
      const { idx, parsed, dedupKey } = entry;
      const stepTimes = parsed.responseIdHash ? stepTimeMap.get(parsed.responseIdHash) : undefined;
      const event: EventRow = {
        event_id: `agy:pb:${dedupKey}`,
        source: 'agy',
        source_instance: 'agy',
        source_key: dedupKey,
        type: 'usage',
        source_time: stepTimes?.finishedAt ?? stepTimes?.createdAt ?? null,
        observed_at: at,
        entity_json: sessionId ? { session_id: sessionId } : {},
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
      if (events.length > 0 && nextBytes > MAX_BATCH_BYTES) {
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
      hasMore: rawRows.length > MAX_BATCH_EVENTS || stoppedEarly,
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
          cache_hit_rate: denominator && read !== null ? read / denominator : null,
          ttft_ms: ttft,
          speed_tps: duration && output !== null ? output / (duration / 1000) : null,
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

export async function scanAgyForSeat(
  seat: SeatId,
  file: string,
  profile: AnyAgyProfile,
  options?: ResolveAgyRootsOptions & { cursor?: Cursor | null },
) {
  const combinedProfileRoots = [
    ...(profile.allowedRoot ? [profile.allowedRoot] : []),
    ...(profile.allowedRoots ?? []),
    ...(options?.profileAllowedRoots ?? []),
  ];
  const acpRoots =
    'acpSessionsRoot' in profile && profile.acpSessionsRoot
      ? [profile.acpSessionsRoot, ...(options?.acpSessionsRoots ?? [])]
      : options?.acpSessionsRoots;
  const sessionIds =
    'mode' in profile && profile.mode === 'protobuf_v1'
      ? [
          ...(profile.sessionId ? [profile.sessionId] : []),
          ...(profile.sessionIds ?? []),
          ...(options?.sessionIds ?? []),
        ]
      : options?.sessionIds;
  const hasExplicitProfileRoots =
    profile.allowedRoot !== undefined ||
    profile.allowedRoots !== undefined ||
    options?.profileAllowedRoots !== undefined;

  const roots = await resolveAgyAllowedRoots(seat, {
    ...options,
    profileAllowedRoots: hasExplicitProfileRoots ? combinedProfileRoots : undefined,
    acpSessionsRoots: acpRoots,
    sessionIds,
  });
  if (roots.length === 0) {
    throw new Error('AGY 白名单根目录未就绪或路径被拒绝');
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
  const profileSids = [
    ...(profile.sessionId ? [profile.sessionId] : []),
    ...(profile.sessionIds ?? []),
    ...(options?.sessionIds ?? []),
  ];
  const acpRoots = [
    ...(profile.acpSessionsRoot ? [profile.acpSessionsRoot] : []),
    ...(options?.acpSessionsRoots ?? []),
  ];
  const uniqueSids = [...new Set(profileSids.length > 0 ? profileSids : (options?.policy?.perSeatSessionIds?.[seat] ?? []))];
  const roots = await resolveAgyAllowedRoots(seat, {
    ...options,
    acpSessionsRoots: acpRoots.length > 0 ? acpRoots : undefined,
    sessionIds: uniqueSids.length > 0 ? uniqueSids : undefined,
  });
  if (roots.length === 0) {
    throw new Error('AGY 白名单根目录未就绪或路径被拒绝');
  }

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
  let lastFingerprint = profile.fingerprint;

  for (const sessionRoot of [...roots].sort()) {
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
      if (events.length >= MAX_BATCH_EVENTS) {
        hasMore = true;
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
      );
      lastFingerprint = page.fingerprint;

      let stoppedEarly = false;
      for (const e of page.events) {
        const tagged: EventRow = {
          ...e,
          source_instance: `agy-${seat}`,
          entity_json: { ...e.entity_json, agy_seat: seat },
        };
        const eventBytes = Buffer.byteLength(JSON.stringify(tagged), 'utf8');
        const nextBytes = events.length === 0 ? eventBytes : accumulatedBytes + 1 + eventBytes;
        if (events.length >= MAX_BATCH_EVENTS || (events.length > 0 && nextBytes > MAX_BATCH_BYTES)) {
          stoppedEarly = true;
          hasMore = true;
          break;
        }
        events.push(tagged);
        accumulatedBytes = nextBytes;
      }
      if (stoppedEarly) {
        break;
      }
      nextFiles[fileKey] = page.nextCursor;
      if (page.hasMore) hasMore = true;
    }
    if (hasMore && events.length >= MAX_BATCH_EVENTS) break;
  }

  return {
    fingerprint: lastFingerprint,
    rows: events,
    events,
    nextCursor: { kind: 'agy_dir_v1', files: nextFiles },
    hasMore,
  };
}
