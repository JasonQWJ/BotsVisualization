import {
  SNAPSHOT_LIMIT_BYTES,
  type EventRow,
  type GraphEdge,
  type GraphNode,
  type LinkRow,
  type SeatId,
  type SeatView,
  type Snapshot,
} from '../../src/protocol';

const BASE_TIME = Date.parse('2026-12-19T00:00:00.000Z');
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

function isoAt(offsetMs: number): string {
  return new Date(BASE_TIME + offsetMs).toISOString();
}

function makeEvent(
  seq: number,
  event_id: string,
  type: string,
  offsetMs: number,
  entity_json: EventRow['entity_json'],
  payload_redacted: EventRow['payload_redacted'],
  options?: {
    source?: string;
    source_instance?: string;
    evidence_type?: EventRow['evidence_type'];
    confidence?: EventRow['confidence'];
    source_time?: string | null;
  },
): EventRow {
  const observed_at = isoAt(offsetMs);
  return {
    seq,
    event_id,
    source: options?.source ?? 'synthetic-stress',
    source_instance: options?.source_instance ?? 'fixture-stress',
    source_key: event_id,
    type,
    source_time: options?.source_time === undefined ? observed_at : options.source_time,
    observed_at,
    entity_json,
    payload_redacted,
    evidence_type: options?.evidence_type ?? (type === 'gap' ? 'gap' : 'observed_event'),
    confidence: options?.confidence ?? (type === 'gap' ? 'unknown' : 'exact'),
    source_version: 'fixture-stress-v1',
  };
}

/**
 * Deterministic synthetic fixture for Phase 1 stress and UI/worker validation:
 * 1. Proportional time gaps (burst seconds, 15m pause, 2h15m collector gap).
 * 2. Multi-project records (proj-alpha, proj-beta, proj-gamma) including a
 *    cross-project duplicate task_id ("task-shared") and an unlinked event.
 * 3. Deterministic payload pressure guaranteed to exceed SNAPSHOT_LIMIT_BYTES (512 KiB).
 */
export function phase1StressSnapshot(): Snapshot {
  const seats: SeatView[] = [
    {
      id: 'assistant',
      role: '主秘书',
      state: 'waiting_human',
      needs_you: 1,
      sessions: 1,
      qa_round: null,
      qa_applicable: false,
      usage_tokens: null,
      quota_fraction: null,
    },
    {
      id: 'coordinator',
      role: '协调者',
      state: 'working',
      needs_you: 0,
      sessions: 3,
      qa_round: null,
      qa_applicable: false,
      usage_tokens: null,
      quota_fraction: null,
    },
    {
      id: 'worker-a',
      role: 'Worker A',
      state: 'working',
      needs_you: 0,
      sessions: 2,
      qa_round: null,
      qa_applicable: false,
      usage_tokens: 48200,
      quota_fraction: null,
    },
    {
      id: 'worker-b',
      role: 'Worker B',
      state: 'done',
      needs_you: 0,
      sessions: 1,
      qa_round: null,
      qa_applicable: false,
      usage_tokens: 31900,
      quota_fraction: null,
    },
    {
      id: 'qa',
      role: '只读盲审 QA',
      state: 'working',
      needs_you: 0,
      sessions: 1,
      qa_round: 2,
      qa_applicable: true,
      usage_tokens: null,
      quota_fraction: null,
    },
    {
      id: 'scout',
      role: '侦察与限额替补',
      state: 'idle',
      needs_you: 0,
      sessions: 1,
      qa_round: null,
      qa_applicable: false,
      usage_tokens: 14100,
      quota_fraction: null,
    },
  ];

  const projects = ['proj-alpha', 'proj-beta', 'proj-gamma'] as const;
  const events: EventRow[] = [
    // Burst window (0s - 12s)
    makeEvent(
      1,
      'stress-e1',
      'dispatch',
      0,
      { project_id: 'proj-alpha', task_id: 'task-shared', session_id: 'sess-alpha-1', agy_seat: 'worker-a' },
      { state: 'working', note: 'alpha-start' },
    ),
    makeEvent(
      2,
      'stress-e2',
      'dispatch',
      4 * SECOND,
      { project_id: 'proj-beta', task_id: 'task-shared', session_id: 'sess-beta-1', agy_seat: 'worker-b' },
      { state: 'working', note: 'beta-shared-task-id' },
    ),
    makeEvent(
      3,
      'stress-e3',
      'needs_you',
      12 * SECOND,
      { project_id: 'proj-gamma', task_id: 'task-gamma-approval', session_id: 'sess-gamma-1', agy_seat: 'assistant' },
      { state: 'waiting_human', reason: 'scope_check' },
    ),
    // Short collector gap (15m)
    makeEvent(
      4,
      'stress-gap-short',
      'gap',
      15 * MINUTE,
      {},
      { from: isoAt(12 * SECOND), to: isoAt(15 * MINUTE), reason: 'transient_pause', duration_ms: 15 * MINUTE - 12 * SECOND },
      { source: 'observer', source_instance: 'collector', source_time: null },
    ),
    // Mid-window events
    makeEvent(
      5,
      'stress-e5',
      'qa_reject',
      16 * MINUTE,
      { project_id: 'proj-alpha', task_id: 'task-alpha-review', session_id: 'sess-qa-1', agy_seat: 'qa' },
      { state: 'working', round: 2 },
    ),
    makeEvent(
      6,
      'stress-e6',
      'done',
      18 * MINUTE,
      { project_id: 'proj-beta', task_id: 'task-shared', session_id: 'sess-beta-1', agy_seat: 'worker-b' },
      { state: 'done' },
    ),
    // Long collector gap (2h15m) to test proportional timeline rendering
    makeEvent(
      7,
      'stress-gap-long',
      'gap',
      2 * HOUR + 33 * MINUTE,
      {},
      { from: isoAt(18 * MINUTE), to: isoAt(2 * HOUR + 33 * MINUTE), reason: 'collector_stopped', duration_ms: 2 * HOUR + 15 * MINUTE },
      { source: 'observer', source_instance: 'collector', source_time: null },
    ),
    // Post-gap unlinked event (no seat binding)
    makeEvent(
      8,
      'stress-e8-unlinked',
      'state_observed',
      2 * HOUR + 34 * MINUTE,
      { project_id: 'proj-gamma', task_id: 'task-gamma-orphan', session_id: 'sess-orphan' },
      { state: 'working' },
      { confidence: 'inferred', evidence_type: 'heuristic' },
    ),
  ];

  // Add deterministic bulk payload events so total snapshot strictly exceeds 512 KiB.
  const payloadChunk = 'SYNTHETIC-STRESS-PADDING-0123456789abcdef'.repeat(40); // ~1.6 KiB each
  const seatCycle: SeatId[] = ['worker-a', 'worker-b', 'qa', 'scout', 'coordinator'];
  const bulkCount = 360; // ~576 KiB of payload text before JSON overhead
  for (let i = 0; i < bulkCount; i++) {
    const seq = 9 + i;
    const project_id = projects[i % projects.length];
    const seat = seatCycle[i % seatCycle.length];
    const offsetMs = 2 * HOUR + 35 * MINUTE + i * 2 * SECOND;
    events.push(
      makeEvent(
        seq,
        `stress-bulk-${String(i + 1).padStart(4, '0')}`,
        'usage',
        offsetMs,
        {
          project_id,
          task_id: `task-bulk-${(i % 12) + 1}`,
          session_id: `sess-${project_id}-${seat}`,
          agy_seat: seat,
        },
        {
          model: 'synthetic-model-v1',
          input_tokens: 1000 + i * 10,
          output_tokens: 250 + (i % 50),
          cache_hit_rate: null,
          quota_fraction: null,
          padding: payloadChunk,
        },
        { evidence_type: 'observed_snapshot' },
      ),
    );
  }

  const links: LinkRow[] = [
    {
      link_id: 'stress-link-alpha',
      from_type: 'project',
      from_id: 'proj-alpha',
      to_type: 'task',
      to_id: 'task-shared',
      relation: 'dependency',
      evidence_ref: 'stress-e1',
      confidence: 'exact',
      valid_from: isoAt(0),
      valid_to: null,
    },
    {
      link_id: 'stress-link-qa',
      from_type: 'seat',
      from_id: 'worker-a',
      to_type: 'seat',
      to_id: 'qa',
      relation: 'message',
      evidence_ref: 'stress-e5',
      confidence: 'exact',
      valid_from: isoAt(16 * MINUTE),
      valid_to: null,
    },
    {
      link_id: 'stress-link-orphan',
      from_type: 'project',
      from_id: 'proj-gamma',
      to_type: 'task',
      to_id: 'task-gamma-orphan',
      relation: 'dependency',
      evidence_ref: null,
      confidence: 'inferred',
      valid_from: isoAt(2 * HOUR + 34 * MINUTE),
      valid_to: null,
    },
  ];

  const nodes: GraphNode[] = [
    { id: 'project:proj-alpha', label: '项目 proj-alpha', kind: 'project', project_id: 'proj-alpha', x: 0, y: 0 },
    { id: 'project:proj-beta', label: '项目 proj-beta', kind: 'project', project_id: 'proj-beta', x: 0, y: 120 },
    { id: 'project:proj-gamma', label: '项目 proj-gamma', kind: 'project', project_id: 'proj-gamma', x: 0, y: 240 },
    { id: 'seat:worker-a', label: 'worker-a · Worker A', kind: 'seat', seat: 'worker-a', project_ids: ['proj-alpha', 'proj-beta'], x: 260, y: 0, event_id: 'stress-e1' },
    { id: 'seat:worker-b', label: 'worker-b · Worker B', kind: 'seat', seat: 'worker-b', project_ids: ['proj-beta'], x: 260, y: 120, event_id: 'stress-e6' },
    { id: 'seat:qa', label: 'qa · 只读盲审 QA', kind: 'seat', seat: 'qa', project_ids: ['proj-alpha'], x: 520, y: 0, event_id: 'stress-e5' },
    { id: 'seat:assistant', label: 'assistant · 主秘书', kind: 'seat', seat: 'assistant', project_ids: ['proj-gamma'], x: 260, y: 240, event_id: 'stress-e3' },
  ];

  const edges: GraphEdge[] = [
    { id: 'stress-edge-alpha-wa', from: 'project:proj-alpha', to: 'seat:worker-a', kind: 'dependency', confidence: 'exact', evidence_ref: 'stress-e1' },
    { id: 'stress-edge-wa-qa', from: 'seat:worker-a', to: 'seat:qa', kind: 'message', confidence: 'exact', evidence_ref: 'stress-e5' },
    { id: 'stress-edge-gamma-asst', from: 'project:proj-gamma', to: 'seat:assistant', kind: 'inferred', confidence: 'inferred', evidence_ref: null },
  ];

  const lastOffset = 2 * HOUR + 35 * MINUTE + bulkCount * 2 * SECOND;
  return {
    version: 1,
    generated_at: isoAt(lastOffset),
    mode: 'mock',
    seats,
    nodes,
    edges,
    events,
    links,
    unlinked: [{ event_id: 'stress-e8-unlinked', reason: '缺少精确席位绑定' }],
    sources: [
      { id: 'fixture-stress', last_success_at: isoAt(lastOffset), poll_ms: 2000, state: 'ok', message: '合成压测数据（>512 KiB）' },
      { id: 'collector', last_success_at: isoAt(18 * MINUTE), poll_ms: 2000, state: 'degraded', message: '模拟采集缺口', stale: true },
    ],
  };
}

/** Convenience constant for verifying snapshot-limit overflow against protocol limit. */
export const EXPECTED_MIN_STRESS_BYTES = SNAPSHOT_LIMIT_BYTES + 1;
