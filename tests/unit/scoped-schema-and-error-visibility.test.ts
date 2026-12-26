import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CheckpointRow, EventRow, Snapshot } from '../../src/protocol';
import {
  ORCA_BOT_ITEMS_SCHEMA_ALLOWLIST,
  scanBotItems,
  type BotItemsTableName,
} from '../../src/worker/adapters/bot-items-db';
import {
  ORCA_ORCHESTRATION_SCHEMA_ALLOWLIST,
  scanOrchestrationOrcaV1,
  type OrchestrationTableName,
} from '../../src/worker/adapters/orchestration-db';
import {
  ORCA_SESSION_DOMAIN_SCHEMA_ALLOWLIST,
  scanSessionDomainOrcaV1,
  type SessionDomainTableName,
} from '../../src/worker/adapters/session-domain-db';
import { RecoveryGate } from '../../src/worker/adapters/recovery-gate';
import {
  computeScopedFingerprint,
  normalizeColumnType,
  openReadOnly,
  probe,
  verifyScopedSchema,
  type ScopedTableSpec,
} from '../../src/worker/adapters/schema-probe';
import { EventStore } from '../../src/worker/store/event-store';

const T0_MS = Date.parse('2026-12-26T02:00:00.000Z');
const T0_ISO = new Date(T0_MS).toISOString();

const tempDir = (prefix = 'observer-scoped-schema-') => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const waitFor = async (predicate: () => boolean, label: string, timeoutMs = 5000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(20);
  }
  assert.fail(`timed out waiting for: ${label}`);
};

const baseCp = (overrides: Partial<CheckpointRow> & Pick<CheckpointRow, 'source_instance'>): CheckpointRow => ({
  generation: 1,
  cursor_json: {},
  last_state_hash: null,
  last_success_at: null,
  last_error_code: null,
  open_gap_since: null,
  gap_reason: null,
  ...overrides,
});

const makeEvent = (overrides: Partial<EventRow> & Pick<EventRow, 'event_id' | 'observed_at'>): EventRow => ({
  source: 'bot_items',
  source_instance: 'bot_items',
  source_key: overrides.event_id,
  type: 'item_status',
  source_time: overrides.observed_at,
  entity_json: { item_id: 'item-synth-1' },
  payload_redacted: { status: 'working' },
  evidence_type: 'observed_snapshot',
  confidence: 'exact',
  source_version: 'v1',
  ...overrides,
});

/**
 * Recursively asserts that `value` is a strict, browser-safe plain JsonValue.
 */
function assertStrictJsonValue(value: unknown, path = '$', seen = new Set<object>()): void {
  if (value === null) return;
  const t = typeof value;
  if (t === 'boolean' || t === 'string') return;
  if (t === 'number') {
    if (!Number.isFinite(value as number)) {
      throw new Error(`non-finite number at ${path}: ${String(value)}`);
    }
    if (Object.is(value, -0)) {
      throw new Error(`negative zero (-0) at ${path}`);
    }
    return;
  }
  if (t !== 'object') {
    throw new Error(`disallowed primitive type "${t}" at ${path}`);
  }
  const obj = value as object;
  if (seen.has(obj)) throw new Error(`circular reference at ${path}`);
  const enumSymbols = Object.getOwnPropertySymbols(obj).filter(sym =>
    Object.prototype.propertyIsEnumerable.call(obj, sym),
  );
  if (enumSymbols.length > 0) throw new Error(`own enumerable symbol key at ${path}`);

  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      if (Object.getPrototypeOf(obj) !== Array.prototype) {
        throw new Error(`non-plain array prototype at ${path}`);
      }
      for (let i = 0; i < obj.length; i++) {
        if (!Object.prototype.hasOwnProperty.call(obj, i)) {
          throw new Error(`sparse array hole at ${path}[${i}]`);
        }
        const desc = Object.getOwnPropertyDescriptor(obj, i);
        if (!desc || !('value' in desc)) {
          throw new Error(`non-data descriptor at ${path}[${i}]`);
        }
        assertStrictJsonValue(desc.value, `${path}[${i}]`, seen);
      }
      return;
    }
    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error(`non-plain object prototype at ${path}`);
    }
    for (const key of Object.keys(obj)) {
      const desc = Object.getOwnPropertyDescriptor(obj, key);
      if (!desc || !('value' in desc)) {
        throw new Error(`non-data descriptor at ${path}.${key}`);
      }
      assertStrictJsonValue(desc.value, `${path}.${key}`, seen);
    }
  } finally {
    seen.delete(obj);
  }
}

function assertSchemaMismatch(err: unknown, expectedReason: string): boolean {
  assert.ok(err && typeof err === 'object', `expected error object, got ${String(err)}`);
  const rec = err as { code?: unknown; reasonCode?: unknown };
  assert.equal(rec.code, 'SCHEMA_MISMATCH');
  assert.equal(rec.reasonCode, expectedReason);
  return true;
}

async function probeFile(filePath: string, rootDir: string) {
  const ro = await openReadOnly(filePath, [rootDir]);
  try {
    return probe(ro);
  } finally {
    ro.close();
  }
}

function eventIds(events: readonly EventRow[]): string[] {
  return events.map(e => e.event_id).sort();
}

function createOrchestrationDb(
  filePath: string,
  opts: {
    drift?: boolean;
    changeType?: boolean;
    dropRequired?: boolean;
  } = {},
): void {
  const db = new DatabaseSync(filePath);
  try {
    const textType = opts.drift ? '  tExT  ' : 'TEXT';
    const intType = opts.drift ? '  iNtEgEr ' : 'INTEGER';
    const extraCol = opts.drift ? ', extra_non_allowlisted TEXT' : '';
    const taskStatusCol = opts.changeType ? 'status INTEGER NOT NULL' : `status ${textType} NOT NULL`;
    const msgIdCol = opts.dropRequired ? '' : `id ${textType} PRIMARY KEY,`;
    db.exec(`
      CREATE TABLE messages (
        ${msgIdCol}
        run_id ${textType},
        from_handle ${textType},
        to_handle ${textType},
        type ${textType} NOT NULL,
        thread_id ${textType},
        read ${intType},
        sequence ${intType} NOT NULL,
        created_at ${textType} NOT NULL,
        delivered_at ${textType},
        reply_to ${textType},
        subject ${textType}${extraCol}
      );
      CREATE TABLE bot_requests (
        message_id ${textType} PRIMARY KEY,
        root_key ${textType},
        from_bot_id ${textType},
        to_bot_id ${textType},
        purpose ${textType},
        depth ${intType},
        created_at ${textType} NOT NULL,
        taken_by ${textType},
        awaiting ${intType}${extraCol}
      );
      CREATE TABLE dispatch_contexts (
        id ${textType} PRIMARY KEY,
        run_id ${textType},
        task_id ${textType},
        status ${textType},
        failure_count ${intType},
        depth ${intType},
        dispatched_at ${textType},
        completed_at ${textType},
        created_at ${textType} NOT NULL,
        last_heartbeat_at ${textType},
        retry_of_dispatch_id ${textType},
        creator_dispatch_id ${textType},
        assignee_orca_session_id ${textType},
        creator_orca_session_id ${textType},
        for_message_id ${textType},
        follow_up_of_dispatch_id ${textType}${extraCol}
      );
      CREATE TABLE worker_dispatches (
        dispatch_id ${textType} PRIMARY KEY,
        runtime_epoch ${intType},
        state ${textType} NOT NULL,
        stage ${textType},
        worktree_id ${textType},
        created_at ${textType} NOT NULL,
        updated_at ${textType} NOT NULL${extraCol}
      );
      CREATE TABLE worker_dock_facts (
        dispatch_id ${textType} NOT NULL,
        source ${textType},
        home ${textType},
        state ${textType},
        changed_at ${textType} NOT NULL,
        report_id ${textType},
        model ${textType}${extraCol}
      );
      CREATE TABLE tasks (
        id ${textType} PRIMARY KEY,
        run_id ${textType},
        parent_id ${textType},
        ${taskStatusCol},
        deps ${textType},
        created_at ${textType} NOT NULL,
        completed_at ${textType},
        task_title ${textType},
        display_name ${textType}${extraCol}
      );
    `);
    if (opts.drift) {
      db.exec(`
        CREATE TABLE unrelated_orch_meta (k TEXT PRIMARY KEY, v TEXT);
        CREATE VIEW v_unrelated_orch AS SELECT id, sequence FROM messages;
      `);
    }
    if (!opts.dropRequired) {
      db.prepare(
        `INSERT INTO messages (id, run_id, from_handle, to_handle, type, thread_id, read, sequence, created_at, delivered_at, reply_to, subject)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('msg-synth-1', 'run-1', 'bot-a', 'bot-b', 'handoff', 'thr-1', 0, 1, T0_ISO, T0_ISO, null, 'Synthetic handoff');
    }
    db.prepare(
      `INSERT INTO tasks (id, run_id, parent_id, status, deps, created_at, completed_at, task_title, display_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('task-synth-1', 'run-1', null, opts.changeType ? 1 : 'working', '[]', T0_ISO, null, 'Synth task', 'Synth task');
  } finally {
    db.close();
  }
}

function createSessionDomainDb(
  filePath: string,
  opts: {
    drift?: boolean;
    changeType?: boolean;
    dropRequired?: boolean;
  } = {},
): void {
  const db = new DatabaseSync(filePath);
  try {
    const textType = opts.drift ? '  varchar(64)  ' : 'VARCHAR(64)';
    const rawTextType = opts.drift ? '  tExT  ' : 'TEXT';
    const intType = opts.drift ? '  iNtEgEr ' : 'INTEGER';
    const extraCol = opts.drift ? ', extra_non_allowlisted TEXT' : '';
    const recordJsonCol = opts.dropRequired ? '' : `record_json ${rawTextType} NOT NULL,`;
    const seqCol = opts.changeType ? 'sequence TEXT NOT NULL' : `sequence ${intType} NOT NULL`;
    db.exec(`
      CREATE TABLE agent_session_records (
        session_id ${textType} PRIMARY KEY,
        ${recordJsonCol}
        unused_col ${rawTextType}${extraCol}
      );
      CREATE TABLE journal_chat_state (
        session_id ${textType} NOT NULL,
        workspace_id ${textType} NOT NULL,
        epoch ${rawTextType} NOT NULL,
        last_sequence ${intType} NOT NULL,
        last_activity_at ${intType} NOT NULL${extraCol}
      );
      CREATE TABLE journal_events (
        session_id ${textType} NOT NULL,
        epoch ${rawTextType} NOT NULL,
        ${seqCol},
        saved_at ${intType} NOT NULL${extraCol}
      );
    `);
    if (opts.drift) {
      db.exec(`
        CREATE TABLE unrelated_sdom_meta (k TEXT PRIMARY KEY, v TEXT);
        CREATE VIEW v_unrelated_sdom AS SELECT session_id FROM agent_session_records;
      `);
    }
    if (!opts.dropRequired) {
      const record = JSON.stringify({
        sessionId: 'sess-synth-1',
        provider: 'synthetic',
        createdAt: T0_MS,
        updatedAt: T0_MS + 1000,
        launchDirectory: '/synth/bots/assistant',
        providerHandleChain: [],
      });
      db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)').run(
        'sess-synth-1',
        record,
      );
    }
    db.prepare(
      'INSERT INTO journal_chat_state (session_id, workspace_id, epoch, last_sequence, last_activity_at) VALUES (?, ?, ?, ?, ?)',
    ).run('sess-synth-1', 'ws-synth-1', 'epoch-1', 2, T0_MS + 2000);
    db.prepare(
      'INSERT INTO journal_events (session_id, epoch, sequence, saved_at) VALUES (?, ?, ?, ?)',
    ).run('sess-synth-1', 'epoch-1', opts.changeType ? '3' : 3, T0_MS + 3000);
  } finally {
    db.close();
  }
}

function createBotItemsDb(
  filePath: string,
  opts: {
    drift?: boolean;
    changeType?: boolean;
    dropRequired?: boolean;
    itemUid?: string;
    itemTitle?: string;
  } = {},
): void {
  const db = new DatabaseSync(filePath);
  try {
    const textType = opts.drift ? '  tExT  ' : 'TEXT';
    const intType = opts.drift ? '  iNtEgEr ' : 'INTEGER';
    const extraCol = opts.drift ? ', extra_non_allowlisted TEXT' : '';
    const statusCol = opts.changeType ? 'status INTEGER NOT NULL' : `status ${textType} NOT NULL`;
    const titleCol = opts.dropRequired ? '' : `title ${textType} NOT NULL,`;
    db.exec(`
      CREATE TABLE items (
        uid ${textType} PRIMARY KEY,
        number ${intType},
        owner_bot_id ${textType} NOT NULL,
        ${titleCol}
        ${statusCol},
        question_event ${intType},
        wait_event ${intType},
        version ${intType},
        last_event_id ${intType},
        created_at ${intType} NOT NULL,
        updated_at ${intType} NOT NULL,
        last_activity_at ${intType},
        closed_at ${intType},
        snoozed_until ${intType},
        assignee_kind ${textType}${extraCol}
      );
      CREATE TABLE item_events (
        id ${intType} PRIMARY KEY AUTOINCREMENT,
        item_uid ${textType} NOT NULL,
        kind ${textType} NOT NULL,
        data ${textType},
        created_at ${intType} NOT NULL${extraCol}
      );
    `);
    if (opts.drift) {
      db.exec(`
        CREATE TABLE unrelated_items_meta (k TEXT PRIMARY KEY, v TEXT);
        CREATE VIEW v_unrelated_items AS SELECT uid FROM items;
      `);
    }
    const uid = opts.itemUid ?? 'item-synth-1';
    const title = opts.itemTitle ?? 'Synthetic item';
    if (!opts.dropRequired) {
      db.prepare(
        `INSERT INTO items (uid, number, owner_bot_id, title, status, created_at, updated_at, last_activity_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(uid, 1, 'bot-asst', title, opts.changeType ? 1 : 'working', T0_MS, T0_MS + 1000, T0_MS + 1000);
    }
    db.prepare(
      'INSERT INTO item_events (id, item_uid, kind, data, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(1, uid, 'status', '{"to":"working"}', T0_MS + 1000);
  } finally {
    db.close();
  }
}

function addUnrelatedTable(filePath: string, tableName: string): void {
  const db = new DatabaseSync(filePath);
  try {
    db.exec(`CREATE TABLE "${tableName}" (id INTEGER PRIMARY KEY, note TEXT);`);
  } finally {
    db.close();
  }
}

interface AdapterCase {
  name: string;
  allowlist: Record<string, ScopedTableSpec>;
  createDb: (
    filePath: string,
    opts?: { drift?: boolean; changeType?: boolean; dropRequired?: boolean },
  ) => void;
  scan: (
    filePath: string,
    rootDir: string,
    fingerprint: string,
    tables?: string[],
  ) => Promise<{ fingerprint: string; events: EventRow[] }>;
}

const ADAPTER_CASES: readonly AdapterCase[] = [
  {
    name: 'orchestration',
    allowlist: ORCA_ORCHESTRATION_SCHEMA_ALLOWLIST,
    createDb: createOrchestrationDb,
    scan: (filePath, rootDir, fingerprint, tables) =>
      scanOrchestrationOrcaV1(filePath, [rootDir], {
        mode: 'orca_v1',
        fingerprint,
        ...(tables ? { tables: tables as OrchestrationTableName[] } : {}),
      }),
  },
  {
    name: 'session_domain',
    allowlist: ORCA_SESSION_DOMAIN_SCHEMA_ALLOWLIST,
    createDb: createSessionDomainDb,
    scan: (filePath, rootDir, fingerprint, tables) =>
      scanSessionDomainOrcaV1(filePath, [rootDir], {
        mode: 'orca_v1',
        fingerprint,
        ...(tables ? { tables: tables as SessionDomainTableName[] } : {}),
      }),
  },
  {
    name: 'bot_items',
    allowlist: ORCA_BOT_ITEMS_SCHEMA_ALLOWLIST,
    createDb: createBotItemsDb,
    scan: (filePath, rootDir, fingerprint, tables) =>
      scanBotItems(filePath, [rootDir], {
        mode: 'orca_v1',
        fingerprint,
        botSeatMap: { 'bot-asst': 'assistant' },
        ...(tables ? { tables: tables as BotItemsTableName[] } : {}),
      }),
  },
];

let isolatedHome: string | null = null;
let savedEnv: { HOME?: string; XDG_DATA_HOME?: string; XDG_CONFIG_HOME?: string } | null = null;
let isolatedWorkerPromise: Promise<typeof import('../../src/worker/index')> | null = null;

function ensureIsolatedHome(): string {
  if (isolatedHome) return isolatedHome;
  isolatedHome = tempDir('observer-scoped-home-');
  savedEnv = {
    HOME: process.env.HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  };
  process.env.HOME = isolatedHome;
  process.env.XDG_DATA_HOME = join(isolatedHome, 'xdg-data');
  process.env.XDG_CONFIG_HOME = join(isolatedHome, 'xdg-config');
  return isolatedHome;
}

function loadIsolatedWorker(): Promise<typeof import('../../src/worker/index')> {
  ensureIsolatedHome();
  if (!isolatedWorkerPromise) {
    isolatedWorkerPromise = import('../../src/worker/index');
  }
  return isolatedWorkerPromise;
}

after(() => {
  if (savedEnv) {
    if (savedEnv.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = savedEnv.HOME;
    if (savedEnv.XDG_DATA_HOME === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = savedEnv.XDG_DATA_HOME;
    if (savedEnv.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedEnv.XDG_CONFIG_HOME;
    savedEnv = null;
  }
  if (isolatedHome) {
    rmSync(isolatedHome, { recursive: true, force: true });
    isolatedHome = null;
  }
});

test('1. normalizeColumnType and scoped fingerprint invariance across orchestration, session_domain, and bot_items', async () => {
  assert.equal(normalizeColumnType('  text  '), 'TEXT');
  assert.equal(normalizeColumnType('InTeGeR'), 'INTEGER');
  assert.equal(normalizeColumnType('  varchar(   64 ) '), 'VARCHAR( 64 )');
  assert.equal(normalizeColumnType('varchar( 64 )'), normalizeColumnType('VARCHAR(  64\t)'));

  const dir = tempDir('observer-scoped-invariance-');
  try {
    for (const ac of ADAPTER_CASES) {
      const basePath = join(dir, `${ac.name}-base.db`);
      const driftPath = join(dir, `${ac.name}-drift.db`);
      const typeChangePath = join(dir, `${ac.name}-typechange.db`);
      ac.createDb(basePath);
      ac.createDb(driftPath, { drift: true });
      ac.createDb(typeChangePath, { changeType: true });

      const baseSchema = await probeFile(basePath, dir);
      const driftSchema = await probeFile(driftPath, dir);
      const typeChangeSchema = await probeFile(typeChangePath, dir);

      const baseScopedFp = computeScopedFingerprint(baseSchema.tables, ac.allowlist);
      const driftScopedFp = computeScopedFingerprint(driftSchema.tables, ac.allowlist);
      const typeChangeScopedFp = computeScopedFingerprint(typeChangeSchema.tables, ac.allowlist);

      assert.notEqual(
        driftSchema.fingerprint,
        baseSchema.fingerprint,
        `${ac.name}: full DB fingerprint must change after adding unrelated table/view/columns`,
      );
      assert.equal(
        driftScopedFp,
        baseScopedFp,
        `${ac.name}: scoped fingerprint must ignore unrelated tables, views, extra columns, and type case/whitespace`,
      );
      assert.notEqual(
        typeChangeScopedFp,
        baseScopedFp,
        `${ac.name}: actual allowlisted column type change must alter scoped fingerprint`,
      );

      const baseRes = await ac.scan(basePath, dir, baseScopedFp);
      const driftRes = await ac.scan(driftPath, dir, baseScopedFp);

      assert.ok(baseRes.events.length > 0, `${ac.name}: expected baseline synthetic events`);
      assert.equal(baseRes.fingerprint, baseScopedFp);
      assert.equal(driftRes.fingerprint, baseScopedFp);
      assert.deepEqual(
        eventIds(driftRes.events),
        eventIds(baseRes.events),
        `${ac.name}: event_id must stay identical under non-allowlisted drift`,
      );
      assert.ok(
        baseRes.events.every(e => e.source_version === baseScopedFp),
        `${ac.name}: baseline source_version must equal scopedFingerprint`,
      );
      assert.ok(
        driftRes.events.every(e => e.source_version === baseScopedFp),
        `${ac.name}: drifted source_version must equal scopedFingerprint`,
      );

      await assert.rejects(
        ac.scan(typeChangePath, dir, baseScopedFp),
        err => assertSchemaMismatch(err, 'fingerprint_mismatch'),
        `${ac.name}: actual column type change must throw SCHEMA_MISMATCH/fingerprint_mismatch`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('2. validation and fail-closed checks: missing_required_column, unapproved_table, invalid_fingerprint', async () => {
  const dir = tempDir('observer-scoped-validation-');
  try {
    for (const ac of ADAPTER_CASES) {
      const validPath = join(dir, `${ac.name}-valid.db`);
      const missingPath = join(dir, `${ac.name}-missing.db`);
      ac.createDb(validPath);
      ac.createDb(missingPath, { dropRequired: true });

      const validSchema = await probeFile(validPath, dir);
      const missingSchema = await probeFile(missingPath, dir);
      const missingScopedFp = computeScopedFingerprint(missingSchema.tables, ac.allowlist);

      await assert.rejects(
        ac.scan(missingPath, dir, missingScopedFp),
        err => assertSchemaMismatch(err, 'missing_required_column'),
        `${ac.name}: missing required allowlisted column must fail closed`,
      );

      const validScopedFp = computeScopedFingerprint(validSchema.tables, ac.allowlist);
      await assert.rejects(
        ac.scan(validPath, dir, validScopedFp, ['unapproved_table_xyz']),
        err => assertSchemaMismatch(err, 'unapproved_table'),
        `${ac.name}: unapproved table must fail closed`,
      );

      for (const badFp of ['', 'short', 'Z'.repeat(64), 'A'.repeat(64), 'a'.repeat(63), 123 as unknown as string]) {
        assert.throws(
          () => verifyScopedSchema(validSchema, badFp, ac.allowlist),
          err => assertSchemaMismatch(err, 'invalid_fingerprint'),
          `${ac.name}: verifyScopedSchema must reject invalid fingerprint ${JSON.stringify(badFp)}`,
        );
        await assert.rejects(
          ac.scan(validPath, dir, badFp),
          err => assertSchemaMismatch(err, 'invalid_fingerprint'),
          `${ac.name}: adapter must reject invalid fingerprint ${JSON.stringify(badFp)}`,
        );
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3. legacy_full compatibility matches unchanged DB identically and rejects once unrelated table is added', async () => {
  const dir = tempDir('observer-scoped-legacy-');
  try {
    for (const ac of ADAPTER_CASES) {
      const dbPath = join(dir, `${ac.name}-legacy.db`);
      ac.createDb(dbPath);

      const schemaBefore = await probeFile(dbPath, dir);
      const scopedFp = computeScopedFingerprint(schemaBefore.tables, ac.allowlist);
      assert.notEqual(
        schemaBefore.fingerprint,
        scopedFp,
        `${ac.name}: precondition requires legacy full-DB fingerprint to differ from scoped fingerprint`,
      );

      const scopedVerify = verifyScopedSchema(schemaBefore, scopedFp, ac.allowlist);
      assert.deepEqual(scopedVerify, { scopedFingerprint: scopedFp, matchedMode: 'scoped' });

      const legacyVerify = verifyScopedSchema(schemaBefore, schemaBefore.fingerprint, ac.allowlist);
      assert.deepEqual(legacyVerify, { scopedFingerprint: scopedFp, matchedMode: 'legacy_full' });

      const scopedRes = await ac.scan(dbPath, dir, scopedFp);
      const legacyRes = await ac.scan(dbPath, dir, schemaBefore.fingerprint);
      assert.ok(scopedRes.events.length > 0);
      assert.equal(legacyRes.fingerprint, scopedFp);
      assert.deepEqual(eventIds(legacyRes.events), eventIds(scopedRes.events));
      assert.ok(legacyRes.events.every(e => e.source_version === scopedFp));

      addUnrelatedTable(dbPath, 'legacy_compat_extra_table');
      const schemaAfter = await probeFile(dbPath, dir);
      assert.notEqual(schemaAfter.fingerprint, schemaBefore.fingerprint);
      assert.equal(computeScopedFingerprint(schemaAfter.tables, ac.allowlist), scopedFp);

      await assert.rejects(
        ac.scan(dbPath, dir, schemaBefore.fingerprint),
        err => assertSchemaMismatch(err, 'fingerprint_mismatch'),
        `${ac.name}: legacy_full pin must reject once an unrelated table is added`,
      );
      const stillOk = await ac.scan(dbPath, dir, scopedFp);
      assert.equal(stillOk.fingerprint, scopedFp);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('4a. EventStore.recordSourceError preserves checkpoint state, sanitizes codes, emits strict JSON gaps, and clears on append', () => {
  const dir = tempDir('observer-record-error-');
  const store = new EventStore(join(dir, 'events.db'));
  try {
    const initialCp = baseCp({
      source_instance: 'bot_items',
      generation: 7,
      cursor_json: { configHash: 'cfg-h7', identity: '10:20', cursor: { table: 'items' } },
      last_state_hash: 'state-hash-7',
      last_success_at: '2026-12-25T10:00:00.000Z',
    });
    store.append([], initialCp);

    const gapAt = '2026-12-25T11:00:00.000Z';
    store.recordSourceError('bot_items', 'SCHEMA_MISMATCH', {
      openGap: true,
      gapReason: 'SCHEMA_MISMATCH',
      at: gapAt,
    });
    const afterErr = store.checkpoint('bot_items')!;
    assert.equal(afterErr.generation, 7);
    assert.deepEqual(afterErr.cursor_json, initialCp.cursor_json);
    assert.equal(afterErr.last_state_hash, 'state-hash-7');
    assert.equal(afterErr.last_success_at, '2026-12-25T10:00:00.000Z');
    assert.equal(afterErr.last_error_code, 'SCHEMA_MISMATCH');
    assert.equal(afterErr.open_gap_since, gapAt);
    assert.equal(afterErr.gap_reason, 'SCHEMA_MISMATCH');

    // Repeated error must retain the original open_gap_since / gap_reason.
    store.recordSourceError('bot_items', 'SQLITE_BUSY', {
      openGap: true,
      gapReason: 'SQLITE_BUSY',
      at: '2026-12-25T11:05:00.000Z',
    });
    const afterSecond = store.checkpoint('bot_items')!;
    assert.equal(afterSecond.last_error_code, 'SQLITE_BUSY');
    assert.equal(afterSecond.open_gap_since, gapAt);
    assert.equal(afterSecond.gap_reason, 'SCHEMA_MISMATCH');

    // Invalid error codes must sanitize to SCAN_ERROR.
    for (const badCode of ['', 'BAD CODE!', '../escape', 'err\nline', 'x'.repeat(65)]) {
      store.recordSourceError('bot_items', badCode);
      assert.equal(store.checkpoint('bot_items')?.last_error_code, 'SCAN_ERROR');
    }

    // Open gaps must carry valid ISO `from`, `to: null`, and satisfy strict JSON checks.
    const gaps = store.openGaps();
    const mismatchGap = gaps.find(g => g.reason === 'SCHEMA_MISMATCH');
    assert.ok(mismatchGap, 'openGaps() must include the open SCHEMA_MISMATCH gap');
    assert.equal(mismatchGap.from, gapAt);
    assert.ok(Number.isFinite(Date.parse(mismatchGap.from!)));
    assert.equal(mismatchGap.to, null);
    assertStrictJsonValue(gaps);

    // Brand-new source row initializes safe defaults without fake success metadata.
    store.recordSourceError('new_source', 'bad code with spaces', {
      openGap: true,
      at: '2026-12-25T12:00:00.000Z',
    });
    const newCp = store.checkpoint('new_source')!;
    assert.equal(newCp.generation, 0);
    assert.deepEqual(newCp.cursor_json, {});
    assert.equal(newCp.last_state_hash, null);
    assert.equal(newCp.last_success_at, null);
    assert.equal(newCp.last_error_code, 'SCAN_ERROR');
    assert.equal(newCp.open_gap_since, '2026-12-25T12:00:00.000Z');
    assert.equal(newCp.gap_reason, 'SCAN_ERROR');

    // Clearing error fields on next successful append removes open gap cleanly.
    const recoveredAt = '2026-12-25T12:30:00.000Z';
    store.append(
      [makeEvent({ event_id: 'bot_items:recovered:1', observed_at: recoveredAt })],
      baseCp({
        source_instance: 'bot_items',
        generation: 7,
        cursor_json: initialCp.cursor_json,
        last_state_hash: 'state-hash-8',
        last_success_at: recoveredAt,
        last_error_code: null,
        open_gap_since: null,
        gap_reason: null,
      }),
    );
    const cleared = store.checkpoint('bot_items')!;
    assert.equal(cleared.last_error_code, null);
    assert.equal(cleared.open_gap_since, null);
    assert.equal(cleared.gap_reason, null);
    assert.equal(
      store.openGaps().some(g => g.reason === 'SCHEMA_MISMATCH'),
      false,
      'cleared schema gap must no longer appear in openGaps()',
    );

    // RecoveryGate.reject returns true only when rejecting a new signature.
    const gate = new RecoveryGate();
    assert.equal(gate.reject('sig-1'), true);
    assert.equal(gate.reject('sig-1'), false);
    assert.equal(gate.allows('sig-1'), false);
    assert.equal(gate.reject('sig-2'), true);
    assert.equal(gate.reject('sig-2'), false);
    gate.accept();
    assert.equal(gate.allows('sig-2'), true);
    assert.equal(gate.reject('sig-2'), true);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('4b. activate(mockOrca) exposes scanOne SCHEMA_MISMATCH once per signature, preserves checkpoint, and clears on valid DB recovery', async () => {
  const home = ensureIsolatedHome();
  const privateDir =
    process.platform === 'darwin'
      ? join(home, 'Library', 'Application Support', 'seat-observer')
      : join(home, 'xdg-data', 'seat-observer');
  const orcaRoot =
    process.platform === 'darwin'
      ? join(home, 'Library', 'Application Support', 'orca')
      : join(home, 'xdg-config', 'orca');
  mkdirSync(privateDir, { recursive: true });
  mkdirSync(orcaRoot, { recursive: true });

  const fixtureDir = tempDir('observer-scoped-e2e-fixture-');
  const validRefDb = join(fixtureDir, 'valid-ref.sqlite');
  createBotItemsDb(validRefDb);
  const refSchema = await probeFile(validRefDb, fixtureDir);
  const validScopedFp = computeScopedFingerprint(refSchema.tables, ORCA_BOT_ITEMS_SCHEMA_ALLOWLIST);
  rmSync(fixtureDir, { recursive: true, force: true });

  const seededCp = baseCp({
    source_instance: 'bot_items',
    generation: 3,
    cursor_json: { configHash: 'old-hash', identity: '11:22', cursor: { table: 'items' } },
    last_state_hash: 'prev-state-hash-3',
    last_success_at: '2026-12-25T09:30:00.000Z',
  });
  const eventsDbPath = join(privateDir, 'events.db');
  const seedStore = new EventStore(eventsDbPath);
  seedStore.append([], seededCp);
  seedStore.close();

  writeFileSync(
    join(privateDir, 'bot_items-profile.json'),
    JSON.stringify({
      mode: 'orca_v1',
      fingerprint: validScopedFp,
      botSeatMap: { 'bot-asst': 'assistant' },
    }),
  );

  const botItemsPath = join(orcaRoot, 'bot-items.sqlite');
  createBotItemsDb(botItemsPath, { changeType: true });

  const logs: string[] = [];
  const panelHandlers = new Map<string, (input: unknown) => unknown>();
  const commandHandlers = new Map<string, () => unknown>();
  const mockOrca = {
    api: { major: 1, minor: 10 },
    grantedCapabilities: [] as const,
    host: {
      has: () => false,
      call: async () => ({}),
    },
    commands: {
      register: (id: string, handler: () => unknown) => {
        commandHandlers.set(id, handler);
      },
    },
    events: { on: () => {} },
    panels: {
      handle: (name: string, handler: (input: unknown) => unknown) => {
        panelHandlers.set(name, handler);
      },
      post: () => {},
    },
    log: (msg: string) => {
      logs.push(msg);
    },
  };

  const readBotItemsCheckpoint = (): CheckpointRow | null => {
    const ro = new DatabaseSync(eventsDbPath, { readOnly: true, timeout: 50 });
    try {
      const row = ro
        .prepare('SELECT * FROM checkpoints_and_gaps WHERE source_instance = ?')
        .get('bot_items') as Record<string, unknown> | undefined;
      if (!row) return null;
      return {
        source_instance: String(row.source_instance),
        generation: Number(row.generation),
        cursor_json: JSON.parse(String(row.cursor_json)) as CheckpointRow['cursor_json'],
        last_state_hash: typeof row.last_state_hash === 'string' ? row.last_state_hash : null,
        last_success_at: typeof row.last_success_at === 'string' ? row.last_success_at : null,
        last_error_code: typeof row.last_error_code === 'string' ? row.last_error_code : null,
        open_gap_since: typeof row.open_gap_since === 'string' ? row.open_gap_since : null,
        gap_reason: typeof row.gap_reason === 'string' ? row.gap_reason : null,
      };
    } finally {
      ro.close();
    }
  };

  let worker: typeof import('../../src/worker/index') | null = null;
  try {
    worker = await loadIsolatedWorker();
    await worker.default(mockOrca);

    await waitFor(
      () => readBotItemsCheckpoint()?.last_error_code === 'SCHEMA_MISMATCH',
      'scanOne records SCHEMA_MISMATCH checkpoint',
    );

    const mismatchCp = readBotItemsCheckpoint()!;
    assert.equal(mismatchCp.generation, 3);
    assert.deepEqual(mismatchCp.cursor_json, seededCp.cursor_json);
    assert.equal(mismatchCp.last_state_hash, 'prev-state-hash-3');
    assert.equal(mismatchCp.last_success_at, '2026-12-25T09:30:00.000Z');
    assert.equal(mismatchCp.last_error_code, 'SCHEMA_MISMATCH');
    assert.equal(mismatchCp.gap_reason, 'SCHEMA_MISMATCH');
    assert.ok(mismatchCp.open_gap_since && Number.isFinite(Date.parse(mismatchCp.open_gap_since)));

    const mismatchLogs = () =>
      logs.filter(line => line.includes('source=bot_items') && line.includes('error=SCHEMA_MISMATCH'));
    assert.equal(mismatchLogs().length, 1, 'SCHEMA_MISMATCH must log exactly once for initial rejected signature');
    assert.match(mismatchLogs()[0], /reason=fingerprint_mismatch/);

    const snapDuringGap = panelHandlers.get('snapshot.get')!(undefined) as Snapshot;
    assertStrictJsonValue(snapDuringGap);
    assert.ok(Array.isArray(snapDuringGap.open_gaps), 'snapshot.open_gaps must be an array');
    const openGap = snapDuringGap.open_gaps.find(g => g.reason === 'SCHEMA_MISMATCH');
    assert.ok(openGap, 'snapshot.open_gaps must expose open SCHEMA_MISMATCH gap');
    assert.equal(openGap.from, mismatchCp.open_gap_since);
    assert.ok(Number.isFinite(Date.parse(openGap.from!)));
    assert.equal(openGap.to, null);

    // Wait past the 2s scheduler failure backoff and trigger repeated refreshes with unchanged mismatched DB.
    await sleep(2150);
    commandHandlers.get('refresh')!();
    await sleep(120);
    commandHandlers.get('refresh')!();
    await sleep(120);
    assert.equal(
      mismatchLogs().length,
      1,
      'repeated retries of the same rejected signature must not emit duplicate orca.log entries',
    );

    // Atomically swap in a valid DB (new inode + matching scoped fingerprint) and verify clean recovery.
    const nextDbPath = join(orcaRoot, 'bot-items.sqlite.next');
    createBotItemsDb(nextDbPath, { itemUid: 'item-recovered-1', itemTitle: 'Recovered synthetic item' });
    renameSync(nextDbPath, botItemsPath);

    commandHandlers.get('refresh')!();
    await waitFor(
      () => readBotItemsCheckpoint()?.last_error_code === null,
      'scanOne clears SCHEMA_MISMATCH on valid DB recovery',
    );

    const recoveredCp = readBotItemsCheckpoint()!;
    assert.equal(recoveredCp.last_error_code, null);
    assert.equal(recoveredCp.open_gap_since, null);
    assert.equal(recoveredCp.gap_reason, null);
    assert.notEqual(recoveredCp.last_success_at, '2026-12-25T09:30:00.000Z');
    assert.ok(recoveredCp.last_success_at && Number.isFinite(Date.parse(recoveredCp.last_success_at)));

    const snapAfterRecovery = panelHandlers.get('snapshot.get')!(undefined) as Snapshot;
    assertStrictJsonValue(snapAfterRecovery);
    assert.ok(Array.isArray(snapAfterRecovery.open_gaps), 'snapshot.open_gaps must be an array');
    assert.equal(
      snapAfterRecovery.open_gaps.some(g => g.reason === 'SCHEMA_MISMATCH'),
      false,
      'recovered snapshot must clear SCHEMA_MISMATCH from open_gaps',
    );
    assert.ok(
      snapAfterRecovery.events.some(e => e.entity_json.item_id === 'item-recovered-1'),
      'recovered valid DB scan must append new events',
    );
  } finally {
    if (worker) await worker.deactivate();
  }
});
