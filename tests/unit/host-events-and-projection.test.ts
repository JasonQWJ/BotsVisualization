import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventRow, LinkRow, SourceHealth } from '../../src/protocol';
import {
  HOST_HEALTH_POLL_MS,
  HostActivityTracker,
  createInitialHostHealth,
  normalizeHostEvent,
  recordHostStatusEvent,
} from '../../src/worker/adapters/host-events';
import { project } from '../../src/worker/domain/projection';
import { EventStore } from '../../src/worker/store/event-store';

const temp = () => mkdtempSync(join(tmpdir(), 'observer-host-'));

test('normalizeHostEvent: state validation, stable source_key, paneKey disambiguation, workspaceId isolation', () => {
  assert.equal(normalizeHostEvent({ state: 'invalid' }), null);
  assert.equal(normalizeHostEvent({ state: 42 }), null);
  assert.equal(normalizeHostEvent({}), null);

  const t = 1797638400000;
  const obs = '2026-12-19T00:00:00.000Z';

  // Sessionless waiting -> done shares stable source_key via paneKey
  const waiting = normalizeHostEvent(
    {
      state: 'waiting',
      paneKey: 'pane-alpha',
      workspaceId: 'ws-local-1',
      workspaceListId: 'list-1',
      receivedAt: t,
      mainAgent: { outcome: 'unconfirmed', stateStartedAt: t - 5000 },
    },
    { observedAt: obs },
  )!;
  const done = normalizeHostEvent(
    {
      state: 'done',
      paneKey: 'pane-alpha',
      workspaceId: 'ws-local-1',
      workspaceListId: 'list-1',
      receivedAt: t + 1000,
      mainAgent: { outcome: 'success', stateStartedAt: t + 1000 },
    },
    { observedAt: '2026-12-19T00:00:01.000Z' },
  )!;
  assert.equal(waiting.sourceKey, done.sourceKey);
  assert.equal(waiting.event.source_key, done.event.source_key);
  assert.notEqual(waiting.event.event_id, done.event.event_id);
  assert.equal(waiting.event.entity_json.project_id, undefined);
  assert.equal(waiting.event.payload_redacted.workspace_id, 'ws-local-1');
  assert.equal(waiting.event.payload_redacted.workspace_list_id, 'list-1');
  assert.equal(waiting.event.payload_redacted.pane_key, 'pane-alpha');
  assert.equal(done.event.payload_redacted.outcome, 'success');

  // Same millisecond across two panes produces distinct event_id & source_key
  const paneB = normalizeHostEvent(
    {
      state: 'waiting',
      paneKey: 'pane-beta',
      workspaceId: 'ws-local-1',
      receivedAt: t,
    },
    { observedAt: obs },
  )!;
  assert.notEqual(waiting.event.event_id, paneB.event.event_id);
  assert.notEqual(waiting.sourceKey, paneB.sourceKey);

  // Unknown outcome / bad characters / oversized strings safely ignored
  const sanitized = normalizeHostEvent(
    {
      state: 'working',
      sessionId: 'bad id with spaces!',
      paneKey: 'x'.repeat(200),
      workspaceId: 'ws-mapped',
      receivedAt: -10,
      mainAgent: { outcome: 'bogus', stateStartedAt: Number.NaN },
    },
    {
      observedAt: obs,
      nowMs: t,
      workspaceProjectMap: new Map([['ws-mapped', 'repo-proj-1']]),
    },
  )!;
  assert.equal(sanitized.event.entity_json.session_id, undefined);
  assert.equal(sanitized.event.entity_json.project_id, 'repo-proj-1');
  assert.equal(sanitized.event.payload_redacted.pane_key, undefined);
  assert.equal(sanitized.event.payload_redacted.outcome, undefined);
  assert.equal(sanitized.event.payload_redacted.state_started_at, undefined);
  assert.equal(sanitized.event.source_time, new Date(t).toISOString());
});

test('HostActivityTracker preserves active state across multiple panes and bounds tracked entries', () => {
  const tracker = new HostActivityTracker();
  assert.equal(tracker.activity(), 'unknown');
  assert.equal(tracker.record('pane-a', 'working'), 'active');
  assert.equal(tracker.record('pane-b', 'working'), 'active');
  assert.equal(tracker.activeCount(), 2);

  // One pane finishing must NOT drop global activity while another is working
  assert.equal(tracker.record('pane-b', 'done'), 'active');
  assert.equal(tracker.activeCount(), 1);

  assert.equal(tracker.record('pane-a', 'done'), 'unknown');
  assert.equal(tracker.activeCount(), 0);

  // Bounded eviction at 2000 panes
  for (let i = 0; i < 2005; i++) {
    tracker.record(`p-${i}`, 'done', i);
  }
  tracker.clear();
  assert.equal(tracker.activity(), 'unknown');
});

test('recordHostStatusEvent updates orca_host health, deduplicates replays, and degrades on capacity pause', () => {
  const initEmpty = createInitialHostHealth(null);
  assert.equal(initEmpty.state, 'unknown');
  assert.equal(initEmpty.poll_ms, HOST_HEALTH_POLL_MS);

  const initReady = createInitialHostHealth('2026-12-19T00:00:00.000Z');
  assert.equal(initReady.state, 'ok');

  const dir = temp();
  const store = new EventStore(join(dir, 'events.db'));
  const tracker = new HostActivityTracker();
  const health = new Map<string, SourceHealth>([['orca_host', initEmpty]]);
  try {
    const ignored = recordHostStatusEvent(store, tracker, health, { state: 'unknown' });
    assert.equal(ignored.recorded, false);
    assert.equal(health.get('orca_host')?.state, 'unknown');

    const payload = { state: 'working', paneKey: 'pane-1', receivedAt: 1797638400000 };
    const first = recordHostStatusEvent(store, tracker, health, payload, {
      observedAt: '2026-12-19T00:00:00.000Z',
    });
    assert.equal(first.recorded, true);
    assert.equal(first.inserted, true);
    assert.equal(first.activity, 'active');
    assert.equal(health.get('orca_host')?.state, 'ok');

    // Replaying identical payload is idempotent
    const replay = recordHostStatusEvent(store, tracker, health, payload, {
      observedAt: '2026-12-19T00:00:00.000Z',
    });
    assert.equal(replay.recorded, true);
    assert.equal(replay.inserted, false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // Capacity pause degrades orca_host health without clobbering last_success_at
  const pausedDir = temp();
  const pausedStore = new EventStore(join(pausedDir, 'events.db'), { trim: 0, soft: 0, stop: 1, reserve: 0 });
  const pausedHealth = new Map<string, SourceHealth>();
  try {
    const res = recordHostStatusEvent(
      pausedStore,
      new HostActivityTracker(),
      pausedHealth,
      { state: 'working', paneKey: 'pane-cap', receivedAt: 1797638400000 },
      { observedAt: '2026-12-19T00:00:00.000Z' },
    );
    assert.equal(res.recorded, true);
    assert.equal(res.inserted, false);
    assert.equal(pausedHealth.get('orca_host')?.state, 'degraded');
    assert.equal(pausedHealth.get('orca_host')?.last_success_at, null);
  } finally {
    pausedStore.close();
    rmSync(pausedDir, { recursive: true, force: true });
  }
});

test('projection converges sessionless waiting -> done using stable source_key and keeps orca_host health', () => {
  const waitingNorm = normalizeHostEvent(
    { state: 'waiting', paneKey: 'pane-conv', receivedAt: 1797638400000 },
    { observedAt: '2026-12-19T00:00:01.000Z' },
  )!;
  const doneNorm = normalizeHostEvent(
    { state: 'done', paneKey: 'pane-conv', receivedAt: 1797638405000 },
    { observedAt: '2026-12-19T00:00:05.000Z' },
  )!;
  const waitingEvent: EventRow = {
    ...waitingNorm.event,
    seq: 1,
    entity_json: { agy_seat: 'worker-a' },
  };
  const doneEvent: EventRow = {
    ...doneNorm.event,
    seq: 2,
    entity_json: { agy_seat: 'worker-a' },
  };
  const hostHealth: SourceHealth = {
    id: 'orca_host',
    last_success_at: '2026-12-19T00:00:05.000Z',
    poll_ms: HOST_HEALTH_POLL_MS,
    state: 'ok',
    message: '宿主被动事件流正常',
  };
  const links: LinkRow[] = [];

  const atWaiting = project([waitingEvent, doneEvent], links, [hostHealth], '2026-12-19T00:00:02.000Z');
  assert.equal(atWaiting.seats.find(s => s.id === 'worker-a')?.state, 'waiting_human');
  assert.equal(atWaiting.seats.find(s => s.id === 'worker-a')?.needs_you, 1);
  assert.equal(atWaiting.sources.find(s => s.id === 'orca_host')?.stale, false);

  const atDone = project([waitingEvent, doneEvent], links, [hostHealth], '2026-12-19T00:00:06.000Z');
  assert.equal(atDone.seats.find(s => s.id === 'worker-a')?.state, 'done');
  assert.equal(atDone.seats.find(s => s.id === 'worker-a')?.needs_you, 0);
  assert.equal(atDone.sources.find(s => s.id === 'orca_host')?.stale, false);
});

test('projection retains gap events when replay timestamp falls inside [gap.from, gap.to)', () => {
  const gapEvent: EventRow = {
    seq: 5,
    event_id: 'gap-interval-1',
    source: 'observer',
    source_instance: 'collector',
    source_key: 'collector',
    type: 'gap',
    source_time: null,
    observed_at: '2026-12-19T01:00:00.000Z',
    entity_json: {},
    payload_redacted: {
      from: '2026-12-19T00:10:00.000Z',
      to: '2026-12-19T01:00:00.000Z',
      reason: 'collector_unobserved',
    },
    evidence_type: 'gap',
    confidence: 'unknown',
    source_version: null,
  };

  // Before gap.from: excluded
  const before = project([gapEvent], [], [], '2026-12-19T00:09:59.999Z');
  assert.equal(before.events.length, 0);

  // At gap.from: included
  const atFrom = project([gapEvent], [], [], '2026-12-19T00:10:00.000Z');
  assert.equal(atFrom.events.length, 1);
  assert.equal(atFrom.events[0].event_id, 'gap-interval-1');

  // Strictly inside [gap.from, gap.to) before observed_at: retained
  const inside = project([gapEvent], [], [], '2026-12-19T00:35:00.000Z');
  assert.equal(inside.events.length, 1);
  assert.equal(inside.events[0].confidence, 'unknown');

  // After observed_at: retained
  const after = project([gapEvent], [], [], '2026-12-19T01:30:00.000Z');
  assert.equal(after.events.length, 1);
});
