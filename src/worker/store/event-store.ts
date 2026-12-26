import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, mkdirSync, statSync, lstatSync, statfsSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  SNAPSHOT_LIMIT_BYTES,
  type CheckpointRow,
  type EventRow,
  type GapPayload,
  type LinkRow,
} from '../../protocol';
import { bindingsForEvents, deduplicateLinks } from '../domain/links';
import { applyEventDisplayFields } from '../domain/display';
import { redact } from '../security/allowlist-and-redact';
import {
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  MIN_PAGE_BYTES,
  decodeEventCursor,
  encodeEventCursor,
  type EventPageRequest,
  type EventPageResult,
} from './event-pagination';

const MIB = 1024 * 1024;
const SAFE_PROJECT_RE = /^[\w.:-]{1,160}$/;
export interface Quota { trim:number; soft:number; stop:number; reserve:number; days:number; }
const DEFAULT_QUOTA: Quota = {trim:48*MIB, soft:56*MIB, stop:64*MIB, reserve:512*1024, days:7};

export interface BaselineQuota {
  maxBaselines: number;
  maxBaselineBytes: number;
  maxTotalBaselineBytes: number;
}
const DEFAULT_BASELINE_QUOTA: BaselineQuota = {
  maxBaselines: 24,
  maxBaselineBytes: 256 * 1024,
  maxTotalBaselineBytes: 4 * 1024 * 1024,
};

export interface BaselineSummary {
  baseline_id: string;
  as_of_seq: number;
  generated_at: string;
  state_hash: string;
  byte_length: number;
}

export interface BaselineRecord extends BaselineSummary {
  snapshot: Record<string, unknown>;
}

export class EventStore {
  readonly db: DatabaseSync;
  private readonly quota: Quota;
  private readonly baselineQuota: BaselineQuota;
  private pendingGap: string | null = null;
  private botHomeProjCache: { maxSeq: number | null; ids: string[] } | null = null;
  private readonly gapFile: string;
  private markGap(): void {
    if (this.pendingGap) return;
    const started = new Date().toISOString();
    // Write a marker before acknowledging the pause; never overwrite a source checkpoint.
    const tmp = this.gapFile + '.tmp';
    writeFileSync(tmp, JSON.stringify({started}), {mode:0o600});
    renameSync(tmp, this.gapFile);
    this.pendingGap = started;
  }
  constructor(
    readonly file: string,
    quota: Partial<Quota> = {},
    baselineQuota: Partial<BaselineQuota> = {},
  ) {
    this.quota = {...DEFAULT_QUOTA,...quota};
    this.baselineQuota = {...DEFAULT_BASELINE_QUOTA, ...baselineQuota};
    this.gapFile = file + '.open-gap.json';
    mkdirSync(dirname(file),{recursive:true,mode:0o700});
    if (lstatSync(dirname(file)).isSymbolicLink() || (existsSync(file) && lstatSync(file).isSymbolicLink())) throw new Error('私有目录或数据库不能是符号链接');
    chmodSync(dirname(file),0o700);
    if (existsSync(this.gapFile)) {
      if (lstatSync(this.gapFile).isSymbolicLink()) throw new Error('缺口标记不能是符号链接');
      const marker = JSON.parse(readFileSync(this.gapFile, 'utf8')) as {started?:unknown};
      if (typeof marker.started !== 'string' || !Number.isFinite(Date.parse(marker.started))) throw new Error('缺口标记无效');
      this.pendingGap = marker.started;
    }
    this.db = new DatabaseSync(file); chmodSync(file,0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=50; PRAGMA wal_autocheckpoint=100; PRAGMA journal_size_limit=1048576;
CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,event_id TEXT NOT NULL UNIQUE,source TEXT NOT NULL,source_instance TEXT NOT NULL,source_key TEXT NOT NULL,type TEXT NOT NULL,source_time TEXT,observed_at TEXT NOT NULL,entity_json TEXT NOT NULL,payload_redacted TEXT NOT NULL,evidence_type TEXT NOT NULL,confidence TEXT NOT NULL,source_version TEXT);
CREATE TABLE IF NOT EXISTS links_or_bindings(link_id TEXT PRIMARY KEY,from_type TEXT NOT NULL,from_id TEXT NOT NULL,to_type TEXT NOT NULL,to_id TEXT NOT NULL,relation TEXT NOT NULL,evidence_ref TEXT,confidence TEXT NOT NULL,valid_from TEXT NOT NULL,valid_to TEXT);
CREATE TABLE IF NOT EXISTS checkpoints_and_gaps(source_instance TEXT PRIMARY KEY,generation INTEGER NOT NULL,cursor_json TEXT NOT NULL,last_state_hash TEXT,last_success_at TEXT,last_error_code TEXT,open_gap_since TEXT,gap_reason TEXT);
CREATE TABLE IF NOT EXISTS baselines(baseline_id TEXT PRIMARY KEY,as_of_seq INTEGER NOT NULL,generated_at TEXT NOT NULL,state_hash TEXT NOT NULL,byte_length INTEGER NOT NULL,snapshot_json TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_baselines_seq ON baselines(as_of_seq DESC);
CREATE INDEX IF NOT EXISTS idx_events_type_source_time ON events(type, source_time);`);
  }
  private parseJsonRecord<T extends object>(raw: unknown): T {
    try {
      const parsed = JSON.parse(String(raw)) as unknown;
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as T;
      }
    } catch {}
    return {} as T;
  }
  private parseRow(r: Record<string, unknown>): EventRow {
    const seqNum = Number(r.seq);
    const out: EventRow = {
      event_id: String(r.event_id),
      source: String(r.source),
      source_instance: String(r.source_instance),
      source_key: String(r.source_key),
      type: String(r.type),
      source_time: typeof r.source_time === 'string' ? r.source_time : null,
      observed_at: String(r.observed_at),
      entity_json: this.parseJsonRecord<EventRow['entity_json']>(r.entity_json),
      payload_redacted: this.parseJsonRecord<EventRow['payload_redacted']>(r.payload_redacted),
      evidence_type: String(r.evidence_type) as EventRow['evidence_type'],
      confidence: String(r.confidence) as EventRow['confidence'],
      source_version: typeof r.source_version === 'string' ? r.source_version : null,
    };
    if (Number.isSafeInteger(seqNum)) out.seq = seqNum;
    return applyEventDisplayFields(out);
  }
  private parseCheckpointRow(r: Record<string, unknown>): CheckpointRow {
    const gen = Number(r.generation);
    return {
      source_instance: String(r.source_instance),
      generation: Number.isSafeInteger(gen) ? gen : 0,
      cursor_json: this.parseJsonRecord<CheckpointRow['cursor_json']>(r.cursor_json),
      last_state_hash: typeof r.last_state_hash === 'string' ? r.last_state_hash : null,
      last_success_at: typeof r.last_success_at === 'string' ? r.last_success_at : null,
      last_error_code: typeof r.last_error_code === 'string' ? r.last_error_code : null,
      open_gap_since: typeof r.open_gap_since === 'string' ? r.open_gap_since : null,
      gap_reason: typeof r.gap_reason === 'string' ? r.gap_reason : null,
    };
  }
  bytes(): number { return [this.file,this.file+'-wal',this.file+'-shm'].reduce((sum,p)=>sum+(existsSync(p)?statSync(p).size:0),0); }
  private checkpointWal():void { try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {} }
  private prune(where:string, params:(string|number)[], now:string):number {
    const rows=this.db.prepare(`SELECT seq, observed_at FROM events e WHERE type NOT IN ('gap','baseline') AND ${where} ORDER BY seq LIMIT 250`).all(...params) as {seq:number;observed_at:string}[];
    if(!rows.length) return 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const del=this.db.prepare('DELETE FROM events WHERE seq=?'); for(const r of rows) del.run(r.seq);
      // Gap and deletion are one transaction: a crash cannot erase history without recording it.
      const payload=JSON.stringify({reason:'retention_trim',from:rows[0].observed_at,to:rows.at(-1)!.observed_at,first_seq:rows[0].seq,last_seq:rows.at(-1)!.seq});
      this.db.prepare(`INSERT INTO events(event_id,source,source_instance,source_key,type,source_time,observed_at,entity_json,payload_redacted,evidence_type,confidence,source_version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(`gap:retention:${randomUUID()}`,'observer','retention','retention','gap',null,now,'{}',payload,'gap','unknown',null);
      this.db.exec('COMMIT'); this.botHomeProjCache = null; return rows.length;
    } catch(e) { this.db.exec('ROLLBACK'); throw e; }
  }
  maintain(now=Date.now()):{bytes:number;mode:'normal'|'limited'|'paused'} {
    let size=this.bytes();
    if(size>=this.quota.trim) {
      const at=new Date(now).toISOString(); const cutoff=new Date(now-this.quota.days*86400000).toISOString();
      let removed=0;
      removed += this.pruneBaselines(
        Math.max(1, Math.floor(this.baselineQuota.maxBaselines / 2)),
        Math.max(1, Math.floor(this.baselineQuota.maxTotalBaselineBytes / 2)),
      );
      // Bound work per pass. If more remains the next pass continues.
      removed+=this.prune('observed_at < ?', [cutoff], at);
      this.checkpointWal();
      if(this.bytes()>=this.quota.trim) removed+=this.prune('1=1', [], at);
      this.checkpointWal();
      if(removed) {
        // SQLite DELETE does not shrink the main file. Only compact our private DB,
        // and only with spare disk space. Otherwise stay in limited/paused mode.
        try {
          const fs=statfsSync(dirname(this.file)); const available=Number(fs.bavail)*Number(fs.bsize);
          if(available > this.bytes()*2 + 1024*1024) { this.db.exec('VACUUM'); this.checkpointWal(); }
        } catch { /* safe degradation: do not pretend capacity was recovered */ }
      }
      size=this.bytes();
    }
    return {bytes:size,mode:size+this.quota.reserve>=this.quota.stop?'paused':size>=this.quota.soft?'limited':'normal'};
  }
  baselineStats(): { count: number; totalBytes: number } {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(byte_length), 0) AS total_bytes FROM baselines')
      .get() as { cnt: number; total_bytes: number };
    return { count: Number(row.cnt), totalBytes: Number(row.total_bytes) };
  }
  private pruneBaselinesInTx(maxCount: number, maxTotalBytes: number, preserveId?: string): number {
    const rows = this.db
      .prepare('SELECT baseline_id, byte_length FROM baselines ORDER BY as_of_seq ASC, baseline_id ASC')
      .all() as { baseline_id: string; byte_length: number }[];
    let count = rows.length;
    let totalBytes = rows.reduce((sum, r) => sum + Number(r.byte_length), 0);
    if (count <= maxCount && totalBytes <= maxTotalBytes) return 0;
    const del = this.db.prepare('DELETE FROM baselines WHERE baseline_id = ?');
    let pruned = 0;
    for (const row of rows) {
      if (count <= maxCount && totalBytes <= maxTotalBytes) break;
      if (preserveId && row.baseline_id === preserveId) continue;
      del.run(row.baseline_id);
      count--;
      totalBytes -= Number(row.byte_length);
      pruned++;
    }
    return pruned;
  }
  pruneBaselines(
    maxCount = this.baselineQuota.maxBaselines,
    maxTotalBytes = this.baselineQuota.maxTotalBaselineBytes,
  ): number {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const pruned = this.pruneBaselinesInTx(maxCount, maxTotalBytes);
      this.db.exec('COMMIT');
      return pruned;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  saveBaseline(input: {
    as_of_seq: number;
    generated_at: string;
    snapshot: Record<string, unknown>;
  }): { saved: boolean; baseline_id: string | null; byte_length: number; pruned: number; mode: string } {
    const status = this.maintain();
    if (status.mode === 'paused') {
      this.markGap();
      return { saved: false, baseline_id: null, byte_length: 0, pruned: 0, mode: status.mode };
    }
    if (!Number.isSafeInteger(input.as_of_seq) || input.as_of_seq < 0) {
      throw new Error('无效基线序列号');
    }
    if (!input.generated_at || !Number.isFinite(Date.parse(input.generated_at))) {
      throw new Error('无效基线时间戳');
    }
    const sanitized = redact(input.snapshot) as Record<string, unknown>;
    const snapshotJson = JSON.stringify(sanitized);
    const byteLength = Buffer.byteLength(snapshotJson, 'utf8');
    if (byteLength > this.baselineQuota.maxBaselineBytes) {
      throw new Error('基线快照超过单条上限');
    }
    if (byteLength > this.baselineQuota.maxTotalBaselineBytes) {
      throw new Error('基线快照超过总容量上限');
    }
    const stateHash = createHash('sha256').update(snapshotJson).digest('hex');
    const baselineId = `baseline:${input.as_of_seq}:${stateHash.slice(0, 12)}`;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          'INSERT OR REPLACE INTO baselines(baseline_id,as_of_seq,generated_at,state_hash,byte_length,snapshot_json) VALUES (?,?,?,?,?,?)',
        )
        .run(baselineId, input.as_of_seq, input.generated_at, stateHash, byteLength, snapshotJson);
      const pruned = this.pruneBaselinesInTx(
        this.baselineQuota.maxBaselines,
        this.baselineQuota.maxTotalBaselineBytes,
        baselineId,
      );
      this.db.exec('COMMIT');
      return { saved: true, baseline_id: baselineId, byte_length: byteLength, pruned, mode: status.mode };
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  latestBaseline(atOrBeforeSeq?: number): BaselineRecord | null {
    const row =
      atOrBeforeSeq !== undefined
        ? (this.db
            .prepare(
              'SELECT baseline_id,as_of_seq,generated_at,state_hash,byte_length,snapshot_json FROM baselines WHERE as_of_seq <= ? ORDER BY as_of_seq DESC, baseline_id DESC LIMIT 1',
            )
            .get(atOrBeforeSeq) as Record<string, unknown> | undefined)
        : (this.db
            .prepare(
              'SELECT baseline_id,as_of_seq,generated_at,state_hash,byte_length,snapshot_json FROM baselines ORDER BY as_of_seq DESC, baseline_id DESC LIMIT 1',
            )
            .get() as Record<string, unknown> | undefined);
    if (!row) return null;
    return {
      baseline_id: String(row.baseline_id),
      as_of_seq: Number(row.as_of_seq),
      generated_at: String(row.generated_at),
      state_hash: String(row.state_hash),
      byte_length: Number(row.byte_length),
      snapshot: JSON.parse(String(row.snapshot_json)) as Record<string, unknown>,
    };
  }
  listBaselines(limit = 24): BaselineSummary[] {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = this.db
      .prepare(
        'SELECT baseline_id,as_of_seq,generated_at,state_hash,byte_length FROM baselines ORDER BY as_of_seq DESC, baseline_id DESC LIMIT ?',
      )
      .all(safeLimit) as Record<string, unknown>[];
    return rows.map(row => ({
      baseline_id: String(row.baseline_id),
      as_of_seq: Number(row.as_of_seq),
      generated_at: String(row.generated_at),
      state_hash: String(row.state_hash),
      byte_length: Number(row.byte_length),
    }));
  }
  openGaps(limit = 50): GapPayload[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const result: GapPayload[] = [];
    const seen = new Set<string>();
    const pushUnique = (gap: GapPayload) => {
      const key = JSON.stringify([gap.reason, gap.from ?? null, gap.to ?? null, gap.first_seq ?? null, gap.last_seq ?? null]);
      if (seen.has(key)) return;
      seen.add(key);
      result.push(gap);
    };
    if (this.pendingGap) {
      pushUnique({
        from: this.pendingGap,
        to: null,
        reason: 'capacity_pause',
        first_seq: null,
        last_seq: null,
      });
    }
    const cpRows = this.db
      .prepare('SELECT open_gap_since, gap_reason FROM checkpoints_and_gaps WHERE open_gap_since IS NOT NULL')
      .all() as { open_gap_since: unknown; gap_reason: unknown }[];
    for (const row of cpRows) {
      const from = typeof row.open_gap_since === 'string' ? row.open_gap_since : null;
      const reason = typeof row.gap_reason === 'string' && row.gap_reason.length > 0 ? row.gap_reason : 'source_gap';
      pushUnique({ from, to: null, reason, first_seq: null, last_seq: null });
    }
    const gapEvents = this.db
      .prepare("SELECT payload_redacted, observed_at FROM events WHERE type = 'gap' ORDER BY seq DESC LIMIT ?")
      .all(safeLimit) as { payload_redacted: string; observed_at: string }[];
    for (const row of gapEvents.reverse()) {
      const payload = JSON.parse(String(row.payload_redacted)) as Record<string, unknown>;
      const reason =
        typeof payload.reason === 'string' && payload.reason.length > 0 ? payload.reason : 'unknown_gap';
      const from = typeof payload.from === 'string' ? payload.from : null;
      const to =
        typeof payload.to === 'string'
          ? payload.to
          : typeof row.observed_at === 'string'
            ? row.observed_at
            : null;
      const firstSeq =
        typeof payload.first_seq === 'number' && Number.isSafeInteger(payload.first_seq)
          ? payload.first_seq
          : null;
      const lastSeq =
        typeof payload.last_seq === 'number' && Number.isSafeInteger(payload.last_seq)
          ? payload.last_seq
          : null;
      pushUnique({ from, to, reason, first_seq: firstSeq, last_seq: lastSeq });
    }
    return result.slice(-safeLimit);
  }
  append(events:EventRow[], checkpoint:CheckpointRow, essential=false, links:LinkRow[]=[]):{inserted:number;mode:string} {
    const status=this.maintain();
    if(status.mode==='paused'||(status.mode==='limited'&&!essential)){this.markGap();return {inserted:0,mode:status.mode};}
    if(events.length>500) throw new Error('事件批次超过 500');
    const input=events.map(e=>({...e,entity_json:redact(e.entity_json) as EventRow['entity_json'],payload_redacted:redact(e.payload_redacted) as EventRow['payload_redacted']}));
    if(Buffer.byteLength(JSON.stringify(input),'utf8')>256*1024) throw new Error('事件批次超过 256 KiB');
    let inserted=0; this.db.exec('BEGIN IMMEDIATE');
    try {
      const insert=this.db.prepare('INSERT INTO events(event_id,source,source_instance,source_key,type,source_time,observed_at,entity_json,payload_redacted,evidence_type,confidence,source_version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(event_id) DO NOTHING');
      for(const e of input) { const r=insert.run(e.event_id,e.source,e.source_instance,e.source_key,e.type,e.source_time,e.observed_at,JSON.stringify(e.entity_json),JSON.stringify(e.payload_redacted),e.evidence_type,e.confidence,e.source_version); inserted+=Number(r.changes); }
      if (this.pendingGap) {
        const start = this.pendingGap, end = new Date().toISOString();
        insert.run(`gap:capacity:${start}`,'observer','capacity','capacity','gap',null,end,'{}',JSON.stringify({from:start,to:end,reason:'capacity_pause'}),'gap','unknown',null);
      }
      const putLink = this.db.prepare(`INSERT INTO links_or_bindings(link_id,from_type,from_id,to_type,to_id,relation,evidence_ref,confidence,valid_from,valid_to)
VALUES(?,?,?,?,?,?,?,?,?,?)
ON CONFLICT(link_id) DO UPDATE SET
  evidence_ref = CASE
    WHEN excluded.evidence_ref IS NOT NULL
      AND (links_or_bindings.evidence_ref IS NULL OR excluded.valid_from >= links_or_bindings.valid_from)
    THEN excluded.evidence_ref
    ELSE links_or_bindings.evidence_ref
  END,
  valid_from = CASE
    WHEN excluded.valid_from < links_or_bindings.valid_from THEN excluded.valid_from
    ELSE links_or_bindings.valid_from
  END,
  valid_to = CASE
    WHEN links_or_bindings.valid_to IS NULL OR excluded.valid_to IS NULL THEN NULL
    WHEN excluded.valid_to > links_or_bindings.valid_to THEN excluded.valid_to
    ELSE links_or_bindings.valid_to
  END`);
      for (const l of deduplicateLinks([...bindingsForEvents(input), ...links])) {
        putLink.run(l.link_id, l.from_type, l.from_id, l.to_type, l.to_id, l.relation, l.evidence_ref, l.confidence, l.valid_from, l.valid_to);
      }
      const cp=checkpoint;
      this.db.prepare(`INSERT INTO checkpoints_and_gaps(source_instance,generation,cursor_json,last_state_hash,last_success_at,last_error_code,open_gap_since,gap_reason) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(source_instance) DO UPDATE SET generation=excluded.generation,cursor_json=excluded.cursor_json,last_state_hash=excluded.last_state_hash,last_success_at=excluded.last_success_at,last_error_code=excluded.last_error_code,open_gap_since=excluded.open_gap_since,gap_reason=excluded.gap_reason`).run(cp.source_instance,cp.generation,JSON.stringify(cp.cursor_json),cp.last_state_hash,cp.last_success_at,cp.last_error_code,cp.open_gap_since,cp.gap_reason);
      this.db.exec('COMMIT'); this.botHomeProjCache = null; if(this.pendingGap){try{unlinkSync(this.gapFile);}catch{ /* duplicate-safe marker will replay */ } this.pendingGap=null;} return {inserted,mode:status.mode};
    } catch(e) { this.db.exec('ROLLBACK'); throw e; }
  }
  /**
   * Persists `last_error_code` (and optionally opens a source gap) without modifying
   * `generation`, `cursor_json`, `last_state_hash`, or `last_success_at`.
   */
  recordSourceError(
    source: string,
    errorCode: string,
    options?: { openGap?: boolean; gapReason?: string; at?: string },
  ): void {
    const safeCode =
      typeof errorCode === 'string' && /^[\w.:-]{1,64}$/.test(errorCode)
        ? errorCode
        : 'SCAN_ERROR';
    const at =
      options?.at && Number.isFinite(Date.parse(options.at))
        ? options.at
        : new Date().toISOString();
    const openGap = options?.openGap === true;
    const gapReason =
      typeof options?.gapReason === 'string' &&
      options.gapReason.length > 0 &&
      options.gapReason.length <= 64
        ? options.gapReason
        : safeCode;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db
        .prepare(
          'SELECT open_gap_since, gap_reason FROM checkpoints_and_gaps WHERE source_instance = ?',
        )
        .get(source) as Record<string, unknown> | undefined;
      if (existing) {
        const nextOpenGapSince = openGap
          ? (typeof existing.open_gap_since === 'string' ? existing.open_gap_since : at)
          : (typeof existing.open_gap_since === 'string' ? existing.open_gap_since : null);
        const nextGapReason = openGap
          ? (typeof existing.gap_reason === 'string' && existing.gap_reason.length > 0
              ? existing.gap_reason
              : gapReason)
          : (typeof existing.gap_reason === 'string' ? existing.gap_reason : null);
        this.db
          .prepare(
            'UPDATE checkpoints_and_gaps SET last_error_code = ?, open_gap_since = ?, gap_reason = ? WHERE source_instance = ?',
          )
          .run(safeCode, nextOpenGapSince, nextGapReason, source);
      } else {
        this.db
          .prepare(
            'INSERT INTO checkpoints_and_gaps(source_instance,generation,cursor_json,last_state_hash,last_success_at,last_error_code,open_gap_since,gap_reason) VALUES (?,?,?,?,?,?,?,?)',
          )
          .run(
            source,
            0,
            '{}',
            null,
            null,
            safeCode,
            openGap ? at : null,
            openGap ? gapReason : null,
          );
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  seqBounds(): { minSeq: number | null; maxSeq: number | null; prunedThroughSeq: number } {
    const bounds = this.db
      .prepare('SELECT MIN(seq) AS min_seq, MAX(seq) AS max_seq FROM events')
      .get() as { min_seq: number | null; max_seq: number | null };
    const gapRows = this.db
      .prepare("SELECT payload_redacted FROM events WHERE type = 'gap' AND source_instance = 'retention'")
      .all() as { payload_redacted: string }[];
    let prunedThroughSeq = 0;
    for (const row of gapRows) {
      const payload = JSON.parse(String(row.payload_redacted)) as Record<string, unknown>;
      if (
        payload?.reason === 'retention_trim' &&
        typeof payload.last_seq === 'number' &&
        Number.isSafeInteger(payload.last_seq) &&
        payload.last_seq > prunedThroughSeq
      ) {
        prunedThroughSeq = payload.last_seq;
      }
    }
    return {
      minSeq: bounds.min_seq === null || bounds.min_seq === undefined ? null : Number(bounds.min_seq),
      maxSeq: bounds.max_seq === null || bounds.max_seq === undefined ? null : Number(bounds.max_seq),
      prunedThroughSeq,
    };
  }
  retentionGapsAfter(afterSeq: number, limit = 50): EventRow[] {
    const safeLimit = Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.floor(limit)));
    const rows = this.db
      .prepare("SELECT * FROM events WHERE type = 'gap' AND source_instance = 'retention' ORDER BY seq ASC")
      .all() as Record<string, unknown>[];
    const matched: EventRow[] = [];
    for (const raw of rows) {
      const event = this.parseRow(raw);
      const lastSeq = event.payload_redacted.last_seq;
      if (
        event.payload_redacted.reason === 'retention_trim' &&
        typeof lastSeq === 'number' &&
        Number.isSafeInteger(lastSeq) &&
        lastSeq > afterSeq
      ) {
        matched.push(event);
        if (matched.length >= safeLimit) break;
      }
    }
    return matched;
  }
  readPage(request: EventPageRequest = {}): EventPageResult {
    const hasCursor = request.cursor !== undefined && request.cursor !== null;
    const hasAfterSeq = request.afterSeq !== undefined && request.afterSeq !== null;
    const decoded = hasCursor ? decodeEventCursor(request.cursor!) : null;

    if (hasAfterSeq && (typeof request.afterSeq !== 'number' || !Number.isSafeInteger(request.afterSeq) || request.afterSeq < 0)) {
      throw new Error('无效 afterSeq 参数');
    }
    if (decoded && hasAfterSeq && decoded.seq !== request.afterSeq) {
      throw new Error('分页游标与 afterSeq 冲突');
    }
    if (request.project_id !== undefined && !SAFE_PROJECT_RE.test(request.project_id)) {
      throw new Error('无效项目筛选标识');
    }
    if (decoded?.projectId !== undefined && request.project_id !== undefined && decoded.projectId !== request.project_id) {
      throw new Error('分页游标与项目筛选不匹配');
    }

    const rawLimit = request.limit ?? DEFAULT_PAGE_LIMIT;
    if (typeof rawLimit !== 'number' || !Number.isFinite(rawLimit) || !Number.isInteger(rawLimit) || rawLimit < 1) {
      throw new Error('无效分页大小');
    }
    const effectiveLimit = Math.min(MAX_PAGE_LIMIT, rawLimit);

    let effectiveMaxBytes = SNAPSHOT_LIMIT_BYTES;
    if (request.maxBytes !== undefined) {
      if (typeof request.maxBytes !== 'number' || !Number.isFinite(request.maxBytes) || request.maxBytes < MIN_PAGE_BYTES) {
        throw new Error('无效分页字节上限');
      }
      effectiveMaxBytes = Math.min(SNAPSHOT_LIMIT_BYTES, Math.floor(request.maxBytes));
    }

    const startAfterSeq = hasAfterSeq ? request.afterSeq! : (decoded?.seq ?? 0);
    const effectiveProjectId = request.project_id ?? decoded?.projectId;
    const bounds = this.seqBounds();

    if (
      startAfterSeq > 0 &&
      (startAfterSeq < bounds.prunedThroughSeq ||
        (bounds.minSeq !== null && startAfterSeq < bounds.minSeq - 1) ||
        startAfterSeq > (bounds.maxSeq ?? 0))
    ) {
      const hasMore = (bounds.maxSeq ?? 0) > 0;
      const gaps = this.retentionGapsAfter(startAfterSeq, effectiveLimit);
      const boundedGaps: EventRow[] = [];
      const gapEnvelopeBytes = Buffer.byteLength(
        JSON.stringify({ events: [], nextCursor: null, hasMore, resetRequired: true }),
        'utf8',
      );
      let gapAccumBytes = 0;
      for (const gap of gaps) {
        const eventBytes = Buffer.byteLength(JSON.stringify(gap), 'utf8');
        const addedBytes = boundedGaps.length === 0 ? eventBytes : 1 + eventBytes;
        if (gapEnvelopeBytes + gapAccumBytes + addedBytes > effectiveMaxBytes) {
          break;
        }
        boundedGaps.push(gap);
        gapAccumBytes += addedBytes;
      }
      return { events: boundedGaps, nextCursor: null, hasMore, resetRequired: true };
    }

    let rows: Record<string, unknown>[];
    if (effectiveProjectId !== undefined) {
      if (request.includeGaps === true) {
        rows = this.db
          .prepare("SELECT * FROM events WHERE seq > ? AND (json_extract(entity_json, '$.project_id') = ? OR type = 'gap') ORDER BY seq ASC LIMIT ?")
          .all(startAfterSeq, effectiveProjectId, effectiveLimit + 1) as Record<string, unknown>[];
      } else {
        rows = this.db
          .prepare("SELECT * FROM events WHERE seq > ? AND json_extract(entity_json, '$.project_id') = ? ORDER BY seq ASC LIMIT ?")
          .all(startAfterSeq, effectiveProjectId, effectiveLimit + 1) as Record<string, unknown>[];
      }
    } else {
      rows = this.db
        .prepare('SELECT * FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?')
        .all(startAfterSeq, effectiveLimit + 1) as Record<string, unknown>[];
    }

    const pageEvents: EventRow[] = [];
    let accumulatedEventsBytes = 0;
    let hasMore = false;
    for (const raw of rows) {
      if (pageEvents.length >= effectiveLimit) {
        hasMore = true;
        break;
      }
      const event = this.parseRow(raw);
      const candidateCursor = encodeEventCursor(event.seq!, effectiveProjectId);
      const envelopeBytes = Buffer.byteLength(
        JSON.stringify({ events: [], nextCursor: candidateCursor, hasMore: false, resetRequired: false }),
        'utf8',
      );
      const eventBytes = Buffer.byteLength(JSON.stringify(event), 'utf8');
      const addedBytes = pageEvents.length === 0 ? eventBytes : 1 + eventBytes;
      if (envelopeBytes + accumulatedEventsBytes + addedBytes > effectiveMaxBytes) {
        if (pageEvents.length === 0) {
          throw new Error('单条事件超过分页字节上限');
        }
        hasMore = true;
        break;
      }
      pageEvents.push(event);
      accumulatedEventsBytes += addedBytes;
    }

    const lastSeq =
      pageEvents.length > 0
        ? pageEvents[pageEvents.length - 1].seq!
        : startAfterSeq > 0
          ? startAfterSeq
          : null;
    const nextCursor =
      lastSeq !== null ? encodeEventCursor(lastSeq, effectiveProjectId) : null;

    return {
      events: pageEvents,
      nextCursor,
      hasMore,
      resetRequired: false,
    };
  }
  addLink(link:LinkRow) { this.db.prepare('INSERT OR REPLACE INTO links_or_bindings(link_id,from_type,from_id,to_type,to_id,relation,evidence_ref,confidence,valid_from,valid_to) VALUES(?,?,?,?,?,?,?,?,?,?)').run(link.link_id,link.from_type,link.from_id,link.to_type,link.to_id,link.relation,link.evidence_ref,link.confidence,link.valid_from,link.valid_to); }
  links():LinkRow[] {
    const rows = this.db.prepare('SELECT * FROM links_or_bindings ORDER BY valid_from,link_id').all() as unknown as LinkRow[];
    return deduplicateLinks(rows);
  }
  checkpoints():CheckpointRow[] { const rows=this.db.prepare('SELECT * FROM checkpoints_and_gaps').all() as Record<string,unknown>[];return rows.map(r=>this.parseCheckpointRow(r)); }
  checkpoint(source:string):CheckpointRow|null {const r=this.db.prepare('SELECT * FROM checkpoints_and_gaps WHERE source_instance=?').get(source) as Record<string,unknown>|undefined;return r?this.parseCheckpointRow(r):null;}
  recent(limit=100):EventRow[] {const rows=this.db.prepare('SELECT * FROM events ORDER BY seq DESC LIMIT ?').all(Math.min(20000,Math.max(1,limit))) as Record<string,unknown>[];return rows.reverse().map(r=>this.parseRow(r));}
  recentMilestones(limit = 600, projectId?: string): EventRow[] {
    const safeLimit = Math.min(2000, Math.max(1, Math.floor(limit)));
    let rows: Record<string, unknown>[];
    if (projectId !== undefined) {
      if (!SAFE_PROJECT_RE.test(projectId)) {
        throw new Error('无效项目筛选标识');
      }
      rows = this.db
        .prepare(
          "SELECT * FROM events WHERE type NOT IN ('journal_event', 'usage', 'session_observed', 'agent_status') AND (json_extract(entity_json, '$.project_id') = ? OR type = 'gap') ORDER BY seq DESC LIMIT ?",
        )
        .all(projectId, safeLimit) as Record<string, unknown>[];
    } else {
      rows = this.db
        .prepare(
          "SELECT * FROM events WHERE type NOT IN ('journal_event', 'usage', 'session_observed', 'agent_status') ORDER BY seq DESC LIMIT ?",
        )
        .all(safeLimit) as Record<string, unknown>[];
    }
    return rows.reverse().map(r => this.parseRow(r));
  }
  botHomeProjectIds(): string[] {
    const row = this.db.prepare('SELECT MAX(seq) AS max_seq FROM events').get() as { max_seq: number | null };
    const maxSeq = row.max_seq === null || row.max_seq === undefined ? null : Number(row.max_seq);
    if (this.botHomeProjCache && this.botHomeProjCache.maxSeq === maxSeq) {
      return [...this.botHomeProjCache.ids];
    }
    const obsRows = this.db
      .prepare("SELECT entity_json, payload_redacted FROM events WHERE source = 'session_domain' AND type = 'session_observed'")
      .all() as { entity_json: unknown; payload_redacted: unknown }[];
    const botHomeSessions = new Set<string>();
    const nonBotSessions = new Set<string>();
    const journalRows: { pid: string; sid: string | null; wid: string | null }[] = [];
    for (const r of obsRows) {
      const ent = this.parseJsonRecord<Record<string, unknown>>(r.entity_json);
      const payload = this.parseJsonRecord<Record<string, unknown>>(r.payload_redacted);
      const table = payload.table;
      const sid = typeof ent.session_id === 'string' && ent.session_id.length > 0 ? ent.session_id : null;
      if (table === 'agent_session_records' && sid) {
        const kind = payload.launch_dir_kind;
        if (kind === 'canonical' || kind === 'variant') botHomeSessions.add(sid);
        else if (kind === 'unknown') nonBotSessions.add(sid);
      } else if (table === 'journal_chat_state') {
        const pid = typeof ent.project_id === 'string' && ent.project_id.length > 0 ? ent.project_id : null;
        if (!pid) continue;
        const wid = typeof payload.workspace_id === 'string' && payload.workspace_id.length > 0 ? payload.workspace_id : null;
        journalRows.push({ pid, sid, wid });
      }
    }
    const stats = new Map<string, { botHits: number; nonBotHits: number; nonFolderHits: number }>();
    for (const jr of journalRows) {
      let s = stats.get(jr.pid);
      if (!s) {
        s = { botHits: 0, nonBotHits: 0, nonFolderHits: 0 };
        stats.set(jr.pid, s);
      }
      if (!jr.wid || !jr.wid.startsWith('folder:')) s.nonFolderHits++;
      if (jr.sid && botHomeSessions.has(jr.sid)) s.botHits++;
      else if (jr.sid && nonBotSessions.has(jr.sid)) s.nonBotHits++;
    }
    const ids: string[] = [];
    for (const [pid, s] of stats) {
      if (s.botHits > 0 && s.nonBotHits === 0 && s.nonFolderHits === 0) {
        ids.push(pid);
      }
    }
    ids.sort();
    this.botHomeProjCache = { maxSeq, ids };
    return [...ids];
  }
  usageEventsSince(sinceIso:string, upToObservedAtIso?:string, limit=5000):EventRow[] {
    const safeLimit = Math.max(1, Math.min(10000, Math.floor(limit)));
    const rows = upToObservedAtIso
      ? (this.db
          .prepare("SELECT * FROM events WHERE type = 'usage' AND source_time >= ? AND observed_at <= ? ORDER BY seq DESC LIMIT ?")
          .all(sinceIso, upToObservedAtIso, safeLimit) as Record<string, unknown>[])
      : (this.db
          .prepare("SELECT * FROM events WHERE type = 'usage' AND source_time >= ? ORDER BY seq DESC LIMIT ?")
          .all(sinceIso, safeLimit) as Record<string, unknown>[]);
    return rows.reverse().map(r => this.parseRow(r));
  }
  activityBuckets(
    atIso: string,
    options?: { bucketCount?: number; bucketMs?: number; projectId?: string },
  ): number[] {
    const rawCount = options?.bucketCount;
    const count =
      typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 1 && rawCount <= 64
        ? Math.floor(rawCount)
        : 16;
    const rawStep = options?.bucketMs;
    const stepMs =
      typeof rawStep === 'number' && Number.isFinite(rawStep) && rawStep >= 1000
        ? Math.floor(rawStep)
        : 2 * 60 * 1000;
    const buckets = Array<number>(count).fill(0);
    const atMs = Date.parse(atIso);
    if (!Number.isFinite(atMs)) return buckets;
    const projectId = options?.projectId;
    if (projectId !== undefined && !SAFE_PROJECT_RE.test(projectId)) {
      throw new Error('无效项目筛选标识');
    }
    const windowStartMs = atMs - count * stepMs;
    const windowStartIso = new Date(windowStartMs).toISOString();
    const atUtcIso = new Date(atMs).toISOString();
    const rows =
      projectId !== undefined
        ? (this.db
            .prepare(
              "SELECT source_time, observed_at FROM events WHERE type NOT IN ('gap', 'baseline') AND json_extract(entity_json, '$.project_id') = ? AND observed_at <= ? AND ((source_time IS NOT NULL AND source_time != '' AND source_time >= ? AND source_time <= ?) OR ((source_time IS NULL OR source_time = '' OR source_time > ?) AND observed_at >= ?))",
            )
            .all(projectId, atUtcIso, windowStartIso, atUtcIso, atUtcIso, windowStartIso) as {
            source_time: string | null;
            observed_at: string;
          }[])
        : (this.db
            .prepare(
              "SELECT source_time, observed_at FROM events WHERE type NOT IN ('gap', 'baseline') AND observed_at <= ? AND ((source_time IS NOT NULL AND source_time != '' AND source_time >= ? AND source_time <= ?) OR ((source_time IS NULL OR source_time = '' OR source_time > ?) AND observed_at >= ?))",
            )
            .all(atUtcIso, windowStartIso, atUtcIso, atUtcIso, windowStartIso) as {
            source_time: string | null;
            observed_at: string;
          }[]);
    for (const r of rows) {
      const obsMs = Date.parse(r.observed_at);
      if (!Number.isFinite(obsMs) || obsMs > atMs) continue;
      const srcMs = typeof r.source_time === 'string' ? Date.parse(r.source_time) : Number.NaN;
      const tsMs = Number.isFinite(srcMs) && srcMs <= atMs ? srcMs : obsMs;
      if (tsMs < windowStartMs || tsMs > atMs) continue;
      const idx =
        tsMs === atMs
          ? count - 1
          : Math.min(count - 1, Math.floor((tsMs - windowStartMs) / stepMs));
      buckets[idx] += 1;
    }
    return buckets;
  }
  close(){this.db.close();}
}
