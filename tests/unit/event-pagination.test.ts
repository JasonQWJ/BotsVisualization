import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SNAPSHOT_LIMIT_BYTES, type CheckpointRow, type EventRow } from '../../src/protocol';
import { EventStore } from '../../src/worker/store/event-store';
import {
  EventPaginationService,
  MIN_PAGE_BYTES,
  decodeEventCursor,
  encodeEventCursor,
  readEventPage,
} from '../../src/worker/store/event-pagination';
import { phase1StressSnapshot } from '../fixtures/phase1-stress';

const temp = () => mkdtempSync(join(tmpdir(), 'observer-page-'));
const cp: CheckpointRow = {
  source_instance: 'fixture-stress',
  generation: 1,
  cursor_json: {},
  last_state_hash: null,
  last_success_at: null,
  last_error_code: null,
  open_gap_since: null,
  gap_reason: null,
};

function appendInBatches(store: EventStore, events: EventRow[]): void {
  let batch: EventRow[] = [];
  let bytes = 2;
  for (const event of events) {
    const size = Buffer.byteLength(JSON.stringify(event), 'utf8') + 1;
    if (batch.length > 0 && (batch.length >= 200 || bytes + size > 240 * 1024)) {
      const res = store.append(batch, cp);
      assert.equal(res.mode, 'normal');
      batch = [];
      bytes = 2;
    }
    batch.push(event);
    bytes += size;
  }
  if (batch.length > 0) {
    const res = store.append(batch, cp);
    assert.equal(res.mode, 'normal');
  }
}

test('phase1-stress (>512 KiB) traverses completely via cursor and afterSeq with 0 skips and 0 dups', () => {
  const stress = phase1StressSnapshot();
  assert.ok(
    Buffer.byteLength(JSON.stringify(stress), 'utf8') > SNAPSHOT_LIMIT_BYTES,
    'stress fixture must exceed SNAPSHOT_LIMIT_BYTES (512 KiB)',
  );

  const dir = temp();
  const dbPath = join(dir, 'events.db');
  const store = new EventStore(dbPath);
  try {
    appendInBatches(store, stress.events);
    const total = stress.events.length;

    // 1. Default 512 KiB byte cap using opaque cursor
    const seenCursorIds: string[] = [];
    let prevSeq = 0;
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = readEventPage(store, cursor ? { cursor, limit: 1000 } : { limit: 1000 });
      pages++;
      assert.equal(page.resetRequired, false);
      assert.ok(
        Buffer.byteLength(JSON.stringify(page), 'utf8') <= SNAPSHOT_LIMIT_BYTES,
        'page serialized size must stay <= 512 KiB',
      );
      for (const ev of page.events) {
        assert.ok((ev.seq ?? 0) > prevSeq, 'seq must strictly increase');
        prevSeq = ev.seq!;
        seenCursorIds.push(ev.event_id);
      }
      cursor = page.nextCursor;
      if (!page.hasMore) break;
    } while (pages < 20);

    assert.ok(pages >= 2, 'must split >512 KiB dataset into multiple pages');
    assert.equal(seenCursorIds.length, total);
    assert.equal(new Set(seenCursorIds).size, total);
    assert.deepEqual(seenCursorIds, stress.events.map(e => e.event_id));

    // 2. Narrow maxBytes using afterSeq
    const seenAfterSeqIds: string[] = [];
    let afterSeq = 0;
    let smallPages = 0;
    while (smallPages < 200) {
      const page = store.readPage({ afterSeq, limit: 500, maxBytes: 16 * 1024 });
      smallPages++;
      assert.equal(page.resetRequired, false);
      assert.ok(Buffer.byteLength(JSON.stringify(page), 'utf8') <= 16 * 1024);
      for (const ev of page.events) {
        assert.ok((ev.seq ?? 0) > afterSeq);
        afterSeq = ev.seq!;
        seenAfterSeqIds.push(ev.event_id);
      }
      if (!page.hasMore) break;
    }
    assert.ok(smallPages > pages);
    assert.equal(seenAfterSeqIds.length, total);
    assert.deepEqual(seenAfterSeqIds, seenCursorIds);

    // 3. Project filter with and without gaps
    const alphaNoGaps = store.readPage({ project_id: 'proj-alpha', limit: 1000 });
    assert.ok(alphaNoGaps.events.every(e => e.entity_json.project_id === 'proj-alpha'));
    assert.equal(alphaNoGaps.events.some(e => e.type === 'gap'), false);

    const alphaWithGaps = store.readPage({ project_id: 'proj-alpha', includeGaps: true, limit: 1000 });
    assert.ok(alphaWithGaps.events.some(e => e.type === 'gap'));
    assert.ok(
      alphaWithGaps.events.every(
        e => e.type === 'gap' || e.entity_json.project_id === 'proj-alpha',
      ),
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cursor codec and readPage parameter validation reject malformed or conflicting requests', () => {
  const encoded = encodeEventCursor(42, 'proj-alpha');
  assert.deepEqual(decodeEventCursor(encoded), { v: 1, seq: 42, projectId: 'proj-alpha' });
  assert.deepEqual(decodeEventCursor(encodeEventCursor(0)), { v: 1, seq: 0 });

  assert.throws(() => encodeEventCursor(-1));
  assert.throws(() => encodeEventCursor(1.5));
  assert.throws(() => encodeEventCursor(1, 'bad id with spaces'));
  assert.throws(() => decodeEventCursor(''));
  assert.throws(() => decodeEventCursor('!not-base64!'));
  assert.throws(() => decodeEventCursor('a'.repeat(513)));
  assert.throws(() => decodeEventCursor(Buffer.from(JSON.stringify({ v: 2, seq: 1 })).toString('base64url')));
  assert.throws(() => decodeEventCursor(Buffer.from(JSON.stringify({ v: 1, seq: 1, extra: true })).toString('base64url')));

  const dir = temp();
  const store = new EventStore(join(dir, 'events.db'));
  try {
    const c = encodeEventCursor(1, 'proj-alpha');
    assert.throws(() => store.readPage({ cursor: c, afterSeq: 2 }), /冲突/);
    assert.throws(() => store.readPage({ cursor: c, project_id: 'proj-beta' }), /不匹配/);
    assert.throws(() => store.readPage({ afterSeq: -1 }), /无效 afterSeq/);
    assert.throws(() => store.readPage({ limit: 0 }), /无效分页大小/);
    assert.throws(() => store.readPage({ maxBytes: MIN_PAGE_BYTES - 1 }), /无效分页字节上限/);
    assert.throws(() => store.readPage({ project_id: 'bad/id' }), /无效项目筛选标识/);

    // Single oversized event > maxBytes fails loudly instead of looping
    const sample = phase1StressSnapshot().events[0];
    store.append(
      [{ ...sample, event_id: 'oversized-single', payload_redacted: { pad: 'x'.repeat(6000) } }],
      cp,
    );
    assert.throws(() => store.readPage({ maxBytes: MIN_PAGE_BYTES }), /单条事件超过分页字节上限/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('retention_trim and store reset return resetRequired: true with bounded retention gap events', () => {
  const dir = temp();
  const file = join(dir, 'events.db');
  try {
    let db = new EventStore(file, { trim: 99_000_000, soft: 100_000_000, stop: 101_000_000, reserve: 0 });
    const sample = phase1StressSnapshot().events[0];
    const fresh = new Date().toISOString();
    for (let batch = 0; batch < 8; batch++) {
      const rows = Array.from({ length: 50 }, (_, i) => ({
        ...sample,
        event_id: `trim-row-${batch * 50 + i}`,
        observed_at: fresh,
        payload_redacted: { pad: 'y'.repeat(2700) },
      }));
      db.append(rows, cp);
    }
    db.close();

    db = new EventStore(file, { trim: 600_000, soft: 800_000, stop: 1_000_000, reserve: 0 });
    let result = db.maintain();
    for (let i = 0; i < 8 && result.mode !== 'normal'; i++) {
      result = db.maintain();
    }
    const bounds = db.seqBounds();
    assert.ok(bounds.prunedThroughSeq > 0, 'expected retention_trim to prune oldest seqs');

    // Stale cursor pointing inside pruned range triggers resetRequired
    const stalePage = db.readPage({ afterSeq: 1, limit: 100 });
    assert.equal(stalePage.resetRequired, true);
    assert.equal(stalePage.nextCursor, null);
    assert.equal(stalePage.hasMore, true);
    assert.ok(stalePage.events.length >= 1);
    assert.ok(
      stalePage.events.every(e => e.type === 'gap' && e.payload_redacted.reason === 'retention_trim'),
    );

    // Cursor beyond maxSeq (simulated store reset) triggers resetRequired
    const resetPage = db.readPage({ afterSeq: (bounds.maxSeq ?? 0) + 100 });
    assert.equal(resetPage.resetRequired, true);
    assert.equal(resetPage.nextCursor, null);

    // Cursor at/after prunedThroughSeq resumes cleanly
    const resumed = db.readPage({ afterSeq: bounds.prunedThroughSeq, limit: 50 });
    assert.equal(resumed.resetRequired, false);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('EventPaginationService returns empty page when store is null and delegates when active', () => {
  let activeStore: EventStore | null = null;
  const service = new EventPaginationService(() => activeStore);
  assert.deepEqual(service.readPage({ limit: 10 }), {
    events: [],
    nextCursor: null,
    hasMore: false,
    resetRequired: false,
  });

  const dir = temp();
  try {
    activeStore = new EventStore(join(dir, 'events.db'));
    activeStore.append([phase1StressSnapshot().events[0]], cp);
    const page = service.readPage({ limit: 10 });
    assert.equal(page.events.length, 1);
    assert.equal(page.resetRequired, false);
    assert.equal(page.hasMore, false);
    assert.ok(page.nextCursor);
  } finally {
    activeStore?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
