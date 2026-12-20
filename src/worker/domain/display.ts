import type { EventRow, JsonValue, TimelineKind } from '../../protocol';

export const MAX_DISPLAY_TEXT_LEN = 140;
const MAX_PROJECT_NAME_LEN = 80;

export const VALID_TIMELINE_KINDS: ReadonlySet<TimelineKind> = new Set<TimelineKind>([
  'assignment',
  'handoff',
  'decision',
  'qa_feedback',
  'blocked',
  'completed',
  'gap',
  'other',
]);

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/g;
const REPLY_PREFIX_RE = /^(?:re|fw|fwd)\s*[:：]\s*/i;
const INLINE_SECRET_RE =
  /(bearer\s+)[A-Za-z0-9._~+\/-]+=*|((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|auth[_-]?token)\s*[:=]\s*)[^\s,;]+|\b(?:gh[opusr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]+)\b/gi;
const PROJECT_SECRET_RE =
  /(?:bearer\s+|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|auth[_-]?token)\s*[:=]|gh[opusr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]+)/i;
const MD_FILE_LINK_RE = /\[([^\]]+)\]\(\s*file:\/\/[^)]*\)/gi;
const FILE_URI_RE =
  /file:\/\/(?:(?:localhost)?\/*[A-Za-z]:[\\/])?[^\s,;:'")\]}>，；：）】]*/gi;
const UNIX_ROOT_PATH_RE =
  /\/+(?:Users|home|private|var|tmp|opt|etc|Applications|Volumes|Library|System)\/[^\s,;:'")\]}>，；：）】]*/g;
const UNIX_MULTI_PATH_RE =
  /(^|[\s([{"'`:=,（【\u4e00-\u9fff])(\/+(?:[\w.-]+\/){2,}[\w.-]*)/g;
const HOME_PATH_RE =
  /(^|[\s([{"'`:=,\/（【\u4e00-\u9fff])(~\/[^\s,;:'")\]}>，；：）】]*)/g;
const WIN_PATH_RE =
  /(?<![A-Za-z0-9_])[A-Za-z]:[\\/][^\s,;:'")\]}>，；：）】]+/g;
const UUID_RE =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const EXACT_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PURE_HEX_HASH_RE = /^[0-9a-f]{16,}$/i;
const ORCA_HANDLE_RE =
  /(?<![A-Za-z0-9_])(?:orca_session_id:[\w.:-]*|dispatch:[\w.:-]+|msg_[0-9a-f]{8,})/gi;
const PROJECT_REJECT_PREFIX_RE = /^(?:\/|~|[A-Za-z]:[\\/]|file:\/\/)/i;
const TOKEN_BOUNDARY_RE = /[\s([{"'`=,（【\u4e00-\u9fff]/;
const EMPTY_BRACKETS_RE = /\(\s*\)|\[\s*\]|（\s*）|【\s*】/g;
const ORPHAN_EDGE_SEPS_RE = /^[\s·\-—–:：,;，；/\\|]+|[\s·\-—–:：,;，；/\\|]+$/g;
const MULTI_SPACE_RE = /\s{2,}/g;
const SAFE_MODEL_RE = /^[A-Za-z0-9._:/-]{1,64}$/;

const STATUS_LABELS: Record<string, string> = {
  planned: '规划中',
  working: '进行中',
  waiting: '等待中',
  waiting_human: '等待你的决定',
  needs_you: '需要你决定',
  blocked: '已受阻',
  failed: '执行失败',
  done: '已完成',
  cancelled: '已取消',
  canceled: '已取消',
  idle: '空闲',
  unknown: '未知',
};

const TABLE_LABELS: Record<string, string> = {
  tasks: '任务',
  dispatch_contexts: '分派',
  worker_dispatches: '执行实例',
  worker_dock_facts: '席位状态',
  messages: '消息',
  bot_requests: '交接请求',
  decision_gates: '决策门',
  items: '单据',
  item_events: '单据变更',
};

const GAP_REASON_LABELS: Record<string, string> = {
  collector_unobserved: '采集器离线或未运行',
  retention_trim: '容量裁剪',
  capacity_pause: '容量保护暂停',
  transient_pause: '短暂暂停',
  source_offline: '来源离线',
  source_gap: '来源缺口',
  unknown_gap: '未知缺口',
};

const dateFormatterCache = new Map<string, Intl.DateTimeFormat>();

export function normalizeFiniteNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Object.is(value, -0) ? 0 : value;
}

export function finiteNonNeg(value: unknown): number | null {
  const n = normalizeFiniteNumber(value);
  return n !== null && n >= 0 ? n : null;
}

export function finiteFraction(value: unknown): number | null {
  const n = finiteNonNeg(value);
  return n !== null && n <= 1 ? n : null;
}

export function isSafeModelName(value: unknown): string | null {
  return typeof value === 'string' && SAFE_MODEL_RE.test(value) ? value : null;
}

function capText(text: string, maxLen: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxLen) return text;
  if (maxLen <= 1) return '…';
  return `${chars.slice(0, maxLen - 1).join('').trimEnd()}…`;
}

function tokenPrefixBefore(str: string, index: number): string {
  let start = index;
  while (start > 0 && !TOKEN_BOUNDARY_RE.test(str[start - 1])) {
    start -= 1;
  }
  return str.slice(start, index);
}

function stripSensitiveLocationsAndIds(input: string): string {
  let text = input
    .replace(MD_FILE_LINK_RE, '$1')
    .replace(FILE_URI_RE, ' ')
    .replace(WIN_PATH_RE, ' ')
    .replace(UNIX_ROOT_PATH_RE, (match, offset: number, source: string) => {
      const prefix = tokenPrefixBefore(source, offset);
      if (/^https?:\/\//i.test(prefix)) return match;
      return ' ';
    })
    .replace(UNIX_MULTI_PATH_RE, (match, lead: string, _pathPart: string, offset: number, source: string) => {
      const prefix = tokenPrefixBefore(source, offset + lead.length);
      if (/^https?:$/i.test(prefix) || /^https?:\/\//i.test(prefix)) return match;
      return `${lead} `;
    })
    .replace(HOME_PATH_RE, '$1 ')
    .replace(ORCA_HANDLE_RE, ' ')
    .replace(UUID_RE, ' ');

  for (let i = 0; i < 3; i++) {
    const collapsed = text.replace(EMPTY_BRACKETS_RE, ' ');
    if (collapsed === text) break;
    text = collapsed;
  }

  return text.replace(MULTI_SPACE_RE, ' ').replace(ORPHAN_EDGE_SEPS_RE, '').trim();
}

export function sanitizeDisplayText(
  raw: unknown,
  opts?: { stripReplyPrefix?: boolean; maxLen?: number },
): string | null {
  if (typeof raw !== 'string') return null;
  const maxLen =
    opts?.maxLen !== undefined && Number.isFinite(opts.maxLen) && opts.maxLen >= 1
      ? Math.floor(opts.maxLen)
      : MAX_DISPLAY_TEXT_LEN;

  let text = raw.replace(CONTROL_CHAR_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return null;

  if (opts?.stripReplyPrefix) {
    while (REPLY_PREFIX_RE.test(text)) {
      text = text.replace(REPLY_PREFIX_RE, '').trim();
    }
  }

  text = text.replace(INLINE_SECRET_RE, (_match, bearerPrefix, kvPrefix) => {
    if (bearerPrefix) return `${bearerPrefix}[已脱敏]`;
    if (kvPrefix) return `${kvPrefix}[已脱敏]`;
    return '[已脱敏]';
  });

  text = stripSensitiveLocationsAndIds(text);
  if (!text) return null;

  return capText(text, maxLen);
}

export function sanitizeProjectName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(CONTROL_CHAR_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  if (PROJECT_REJECT_PREFIX_RE.test(cleaned)) {
    return null;
  }
  if (EXACT_UUID_RE.test(cleaned) || PURE_HEX_HASH_RE.test(cleaned)) {
    return null;
  }
  if (PROJECT_SECRET_RE.test(cleaned)) {
    return null;
  }
  const scrubbed = stripSensitiveLocationsAndIds(cleaned);
  if (!scrubbed) return null;
  if (EXACT_UUID_RE.test(scrubbed) || PURE_HEX_HASH_RE.test(scrubbed)) {
    return null;
  }
  if (PROJECT_SECRET_RE.test(scrubbed)) {
    return null;
  }
  return capText(scrubbed, MAX_PROJECT_NAME_LEN);
}

function parseQaRound(value: unknown): 1 | 2 | null {
  if (value === 1 || value === '1') return 1;
  if (value === 2 || value === '2') return 2;
  return null;
}

function readStatusLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  return STATUS_LABELS[raw] ?? null;
}

export function classifyEvent(
  event: Pick<EventRow, 'source' | 'type' | 'payload_redacted'>,
): { event_kind: TimelineKind; event_label: string | null } {
  const payload = event.payload_redacted ?? {};
  const status = typeof payload.status === 'string' ? payload.status : null;
  const toStatus = typeof payload.to_status === 'string' ? payload.to_status : null;
  const itemStatus = typeof payload.item_status === 'string' ? payload.item_status : null;
  const state = typeof payload.state === 'string' ? payload.state : null;
  const table = typeof payload.table === 'string' ? payload.table : null;
  const msgType = typeof payload.msg_type === 'string' ? payload.msg_type : null;
  const outcome = typeof payload.outcome === 'string' ? payload.outcome : null;
  const itemEventKind =
    typeof payload.item_event_kind === 'string' ? payload.item_event_kind : null;

  if (event.type === 'gap') {
    return { event_kind: 'gap', event_label: '采集覆盖缺口' };
  }

  if (
    event.type === 'needs_you' ||
    status === 'needs_you' ||
    toStatus === 'needs_you' ||
    state === 'waiting_human'
  ) {
    return { event_kind: 'decision', event_label: '等待你的决定' };
  }

  if (
    (event.source === 'orca_host' && state === 'waiting') ||
    (table === 'decision_gates' && state !== 'done') ||
    (event.source === 'bot_items' &&
      (status === 'waiting' || toStatus === 'waiting' || itemStatus === 'waiting'))
  ) {
    return { event_kind: 'decision', event_label: '等待外部条件' };
  }

  if (state === 'blocked' || status === 'blocked' || toStatus === 'blocked') {
    return { event_kind: 'blocked', event_label: '任务受阻' };
  }

  if (
    event.type === 'failure' ||
    state === 'failed' ||
    (event.source === 'orca_host' && outcome === 'failure')
  ) {
    return { event_kind: 'blocked', event_label: '执行失败' };
  }

  if (event.type === 'qa_reject' || event.type === 'qa_feedback') {
    const round = parseQaRound(payload.round);
    return {
      event_kind: 'qa_feedback',
      event_label: round !== null ? `QA 反馈 ${round}/2` : 'QA 反馈',
    };
  }

  if (event.type === 'dispatch') {
    return { event_kind: 'assignment', event_label: '分派任务' };
  }
  if (event.type === 'retry') {
    return { event_kind: 'assignment', event_label: '重试分派' };
  }
  if (event.source === 'bot_items') {
    if (itemEventKind === 'made' || event.type === 'item_created') {
      return { event_kind: 'assignment', event_label: '新建单据' };
    }
    if (itemEventKind === 'wait_ended') {
      return { event_kind: 'assignment', event_label: '等待结束' };
    }
    if (status === 'working' || toStatus === 'working') {
      return { event_kind: 'assignment', event_label: '推进处理' };
    }
    if (status === 'planned' || toStatus === 'planned') {
      return { event_kind: 'assignment', event_label: '单据规划' };
    }
  }

  if (
    event.type === 'handoff' ||
    event.type === 'bot_request' ||
    (table === 'messages' && msgType === 'handoff')
  ) {
    if (outcome === 'answered') {
      return { event_kind: 'handoff', event_label: '交接已回复' };
    }
    if (payload.open_request === true || payload.awaiting === true) {
      return { event_kind: 'handoff', event_label: '待处理交接' };
    }
    return { event_kind: 'handoff', event_label: '发起交接' };
  }

  if (
    event.type === 'done' ||
    (event.source === 'orca_host' && state === 'done') ||
    (table === 'tasks' && state === 'done') ||
    (table === 'worker_dispatches' && state === 'done') ||
    (event.source === 'bot_items' && (status === 'done' || toStatus === 'done'))
  ) {
    return { event_kind: 'completed', event_label: '任务完成' };
  }

  if (
    event.source === 'bot_items' &&
    (status === 'cancelled' ||
      status === 'canceled' ||
      toStatus === 'cancelled' ||
      toStatus === 'canceled')
  ) {
    return { event_kind: 'completed', event_label: '单据已取消' };
  }

  return { event_kind: 'other', event_label: null };
}

export function buildEventSummary(
  event: Pick<EventRow, 'source' | 'type' | 'payload_redacted'>,
  taskTitle: string | null,
  kind: TimelineKind,
): string | null {
  if (kind === 'other') return null;

  const payload = event.payload_redacted ?? {};
  const parts: string[] = [];

  if (kind === 'gap') {
    const reasonKey = typeof payload.reason === 'string' ? payload.reason : '';
    const reasonLabel = GAP_REASON_LABELS[reasonKey] ?? '存在采集覆盖缺口';
    parts.push(`采集缺口：${reasonLabel}`);
    const from = typeof payload.from === 'string' ? payload.from : null;
    const to = typeof payload.to === 'string' ? payload.to : null;
    if (from && to) {
      parts.push(`区间 ${from.slice(0, 16).replace('T', ' ')} 至 ${to.slice(0, 16).replace('T', ' ')}`);
    } else if (from) {
      parts.push(`起始 ${from.slice(0, 16).replace('T', ' ')}`);
    }
    return sanitizeDisplayText(parts.join('，'), { maxLen: MAX_DISPLAY_TEXT_LEN });
  }

  const fromStatusLabel = readStatusLabel(payload.from_status);
  const toStatusLabel = readStatusLabel(payload.to_status);
  const statusLabel = readStatusLabel(payload.status);
  const itemStatusLabel = readStatusLabel(payload.item_status);
  const stateLabel = readStatusLabel(payload.state);
  const tableKey = typeof payload.table === 'string' ? payload.table : null;
  const tableLabel = tableKey ? (TABLE_LABELS[tableKey] ?? null) : null;
  const outcome = typeof payload.outcome === 'string' ? payload.outcome : null;
  const stage = typeof payload.stage === 'string' ? payload.stage : null;
  const failureCount = finiteNonNeg(payload.failure_count);
  const depCount = finiteNonNeg(payload.dep_count);
  const waitingAskCount = finiteNonNeg(payload.waiting_ask_count);
  const round = parseQaRound(payload.round);

  if (event.source === 'bot_items') {
    if (payload.item_event_kind === 'made' || event.type === 'item_created') {
      parts.push('新建单据');
    } else if (payload.item_event_kind === 'wait_ended') {
      parts.push('单据等待条件结束');
    } else if (fromStatusLabel && toStatusLabel) {
      parts.push(`单据状态：${fromStatusLabel} → ${toStatusLabel}`);
    } else if (toStatusLabel) {
      parts.push(`单据状态：${toStatusLabel}`);
    } else if (statusLabel) {
      parts.push(`单据状态：${statusLabel}`);
    } else if (itemStatusLabel) {
      parts.push(`单据状态：${itemStatusLabel}`);
    }
    if (waitingAskCount !== null && waitingAskCount > 0) {
      parts.push(`等待项 ${Math.floor(waitingAskCount)}`);
    }
  } else if (kind === 'handoff') {
    if (outcome === 'answered') {
      parts.push('交接已收到回复');
    } else if (outcome === 'unanswered') {
      parts.push('交接已结束（未回复）');
    } else if (payload.open_request === true || payload.awaiting === true) {
      parts.push('交接等待对方响应');
    } else {
      parts.push('发起席位交接');
    }
  } else if (kind === 'qa_feedback') {
    parts.push(round !== null ? `QA 第 ${round}/2 轮反馈` : '收到 QA 反馈');
  } else if (kind === 'assignment') {
    if (event.type === 'retry') {
      parts.push('任务触发重试分派');
    } else {
      parts.push('已分派执行任务');
    }
  } else if (kind === 'decision') {
    parts.push(
      event.type === 'needs_you' || payload.state === 'waiting_human'
        ? '需要人工确认或决定'
        : '等待外部条件解除',
    );
  } else if (kind === 'blocked') {
    if (event.type === 'failure' || payload.state === 'failed' || outcome === 'failure') {
      parts.push(tableLabel ? `${tableLabel}执行失败` : '执行失败');
    } else {
      parts.push(tableLabel ? `${tableLabel}当前受阻` : '任务受阻');
    }
  } else if (kind === 'completed') {
    parts.push(tableLabel ? `${tableLabel}已完成` : '任务已完成');
  }

  if (parts.length === 0) {
    if (tableLabel && stateLabel) {
      parts.push(`${tableLabel}状态：${stateLabel}`);
    } else if (stateLabel) {
      parts.push(`状态：${stateLabel}`);
    }
  }

  if (failureCount !== null && failureCount > 0) {
    parts.push(`失败 ${Math.floor(failureCount)} 次`);
  }
  if (depCount !== null && depCount > 0) {
    parts.push(`依赖 ${Math.floor(depCount)} 项`);
  }
  if (stage && /^[A-Za-z0-9_.-]{1,32}$/.test(stage)) {
    parts.push(`阶段 ${stage}`);
  }

  const head = parts.join('，');
  if (taskTitle && head) {
    return sanitizeDisplayText(`${head}：${taskTitle}`, { maxLen: MAX_DISPLAY_TEXT_LEN });
  }
  if (taskTitle) {
    return sanitizeDisplayText(taskTitle, { maxLen: MAX_DISPLAY_TEXT_LEN });
  }
  return head ? sanitizeDisplayText(head, { maxLen: MAX_DISPLAY_TEXT_LEN }) : null;
}

export function applyEventDisplayFields(
  event: EventRow,
  overrides?: { projectName?: string | null; taskTitle?: string | null },
): EventRow {
  const payload = (event.payload_redacted ?? {}) as Record<string, JsonValue>;
  const { event_kind, event_label } = classifyEvent(event);

  const rawTitle =
    overrides?.taskTitle !== undefined
      ? overrides.taskTitle
      : typeof event.task_title === 'string'
        ? event.task_title
        : typeof payload.task_title === 'string'
          ? payload.task_title
          : null;
  const taskTitle = sanitizeDisplayText(rawTitle, {
    stripReplyPrefix: event_kind === 'handoff' || payload.table === 'messages',
    maxLen: MAX_DISPLAY_TEXT_LEN,
  });

  const rawProject =
    overrides?.projectName !== undefined
      ? overrides.projectName
      : typeof event.project_name === 'string'
        ? event.project_name
        : typeof payload.project_name === 'string'
          ? payload.project_name
          : null;
  const projectName = sanitizeProjectName(rawProject);

  const summary =
    event_kind === 'other'
      ? null
      : buildEventSummary(event, taskTitle, event_kind) ??
        (typeof event.summary === 'string'
          ? sanitizeDisplayText(event.summary, { maxLen: MAX_DISPLAY_TEXT_LEN })
          : null);

  const out: EventRow = {
    event_id: event.event_id,
    source: event.source,
    source_instance: event.source_instance,
    source_key: event.source_key,
    type: event.type,
    source_time: typeof event.source_time === 'string' ? event.source_time : null,
    observed_at: event.observed_at,
    entity_json: event.entity_json,
    payload_redacted: payload,
    evidence_type: event.evidence_type,
    confidence: event.confidence,
    source_version: typeof event.source_version === 'string' ? event.source_version : null,
    event_kind,
  };
  if (typeof event.seq === 'number' && Number.isFinite(event.seq)) out.seq = event.seq;
  if (event_label !== null) out.event_label = event_label;
  if (taskTitle !== null) out.task_title = taskTitle;
  if (summary !== null) out.summary = summary;
  if (projectName !== null) out.project_name = projectName;
  return out;
}

export function defaultLocalTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof tz === 'string' && tz.length > 0 ? tz : 'UTC';
  } catch {
    return 'UTC';
  }
}

function getDateFormatter(timeZone: string): { formatter: Intl.DateTimeFormat; resolvedTz: string } {
  const cached = dateFormatterCache.get(timeZone);
  if (cached) return { formatter: cached, resolvedTz: timeZone };
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    dateFormatterCache.set(timeZone, fmt);
    return { formatter: fmt, resolvedTz: timeZone };
  } catch {
    const fallback = dateFormatterCache.get('UTC') ?? new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    dateFormatterCache.set('UTC', fallback);
    return { formatter: fallback, resolvedTz: 'UTC' };
  }
}

export function resolveEffectiveTimeZone(timeZone?: string | null): string {
  const candidate =
    typeof timeZone === 'string' && timeZone.trim().length > 0
      ? timeZone.trim()
      : defaultLocalTimeZone();
  return getDateFormatter(candidate).resolvedTz;
}

export function resolveLocalDateKey(
  iso: string | null | undefined,
  timeZone: string,
): string | null {
  if (typeof iso !== 'string' || iso.length === 0) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const { formatter } = getDateFormatter(timeZone);
  const parts = formatter.formatToParts(new Date(ms));
  let year = '';
  let month = '';
  let day = '';
  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
  }
  if (!year || !month || !day) return null;
  return `${year}-${month}-${day}`;
}

export function medianFinite(values: readonly number[]): number | null {
  const filtered: number[] = [];
  for (const v of values) {
    const clean = normalizeFiniteNumber(v);
    if (clean !== null) filtered.push(clean);
  }
  if (filtered.length === 0) return null;
  filtered.sort((a, b) => a - b);
  const mid = Math.floor(filtered.length / 2);
  const median =
    filtered.length % 2 === 1 ? filtered[mid] : (filtered[mid - 1] + filtered[mid]) / 2;
  return normalizeFiniteNumber(median);
}
