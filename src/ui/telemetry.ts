import {
  SEATS,
  type EventRow,
  type LinkRow,
  type SeatId,
  type SeatView,
} from '../protocol';
import { resolveSeat } from '../worker/domain/links';

export interface EventTelemetryDetails {
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  cacheHitRate: number | null;
  ttftMs: number | null;
  durationMs: number | null;
  tokensPerSec: number | null;
  quotaFraction: number | null;
}

export interface SeatTelemetrySummary {
  seatId: SeatId;
  hasDetailedTelemetry: boolean;
  sampleCount: number;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  totalTokens: number | null;
  cacheHitRate: number | null;
  ttftMs: number | null;
  durationMs: number | null;
  tokensPerSec: number | null;
  quotaFraction: number | null;
  lastObservedAt: string | null;
  windowDate: string | null;
  timezone: string | null;
  requests: number | null;
  fromUsageToday: boolean;
}

const TELEMETRY_KEYS = [
  'model',
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'cache_hit_rate',
  'ttft_ms',
  'duration_ms',
  'tokens_per_sec',
  'speed_tps',
  'quota_fraction',
] as const;

function finiteNonNeg(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function validFraction(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
    ? value
    : null;
}

function safeModel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === '[已脱敏]') return null;
  return trimmed;
}

function hasAnyTelemetryValue(details: EventTelemetryDetails): boolean {
  return (
    details.model !== null ||
    details.inputTokens !== null ||
    details.outputTokens !== null ||
    details.cacheReadTokens !== null ||
    details.cacheWriteTokens !== null ||
    details.cacheHitRate !== null ||
    details.ttftMs !== null ||
    details.durationMs !== null ||
    details.tokensPerSec !== null ||
    details.quotaFraction !== null
  );
}

export function extractEventTelemetry(event: EventRow): EventTelemetryDetails | null {
  const payload = event.payload_redacted ?? {};
  const isTelemetrySource =
    event.type === 'usage' ||
    event.source === 'agy' ||
    event.source_instance.startsWith('agy-');
  const hasTelemetryKey = TELEMETRY_KEYS.some(key => key in payload);
  if (!isTelemetrySource && !hasTelemetryKey) return null;

  return {
    model: safeModel(payload.model),
    inputTokens: finiteNonNeg(payload.input_tokens),
    outputTokens: finiteNonNeg(payload.output_tokens),
    cacheReadTokens: finiteNonNeg(payload.cache_read_tokens),
    cacheWriteTokens: finiteNonNeg(payload.cache_write_tokens),
    cacheHitRate: validFraction(payload.cache_hit_rate),
    ttftMs: finiteNonNeg(payload.ttft_ms),
    durationMs: finiteNonNeg(payload.duration_ms),
    tokensPerSec: finiteNonNeg(payload.tokens_per_sec) ?? finiteNonNeg(payload.speed_tps),
    // Never infer or estimate quota_fraction from usage tokens; keep null unless explicitly provided.
    quotaFraction: validFraction(payload.quota_fraction),
  };
}

interface SeatAccumulator {
  sampleCount: number;
  hasDetailedTelemetry: boolean;
  streams: Map<string, EventTelemetryDetails>;
  model: string | null;
  cacheHitRate: number | null;
  ttftMs: number | null;
  durationMs: number | null;
  tokensPerSec: number | null;
  latestQuotaFraction: number | null;
  lastObservedAt: string | null;
}

export function buildSeatTelemetryMap(params: {
  events: EventRow[];
  links: LinkRow[];
  seats: SeatView[];
  fallbackSeats?: SeatView[];
  atIso: string;
  isReplay: boolean;
}): Map<SeatId, SeatTelemetrySummary> {
  const { events, links, seats, fallbackSeats, atIso, isReplay } = params;
  const accumulators = new Map<SeatId, SeatAccumulator>();
  const resolutionCache = new Map<string, SeatId | null>();

  const ordered = [...events]
    .filter(e => e.observed_at <= atIso)
    .sort(
      (a, b) =>
        a.observed_at.localeCompare(b.observed_at) ||
        (a.seq ?? 0) - (b.seq ?? 0) ||
        a.event_id.localeCompare(b.event_id),
    );

  for (const event of ordered) {
    if (event.confidence !== 'exact') continue;
    const details = extractEventTelemetry(event);
    if (!details) continue;

    const ent = event.entity_json;
    const refs: { type: string; id: string }[] = [];
    if (ent.bot_id) refs.push({ type: 'bot', id: ent.bot_id });
    if (ent.session_id) refs.push({ type: 'session', id: ent.session_id });
    if (ent.agy_seat) refs.push({ type: 'seat', id: ent.agy_seat });
    if (refs.length === 0) continue;

    const cacheKey = `${ent.bot_id ?? ''}|${ent.session_id ?? ''}|${ent.agy_seat ?? ''}`;
    let seatId: SeatId | null;
    if (resolutionCache.has(cacheKey)) {
      seatId = resolutionCache.get(cacheKey)!;
    } else {
      const resolution = resolveSeat(refs, links, atIso);
      seatId = resolution.seat;
      resolutionCache.set(cacheKey, seatId);
    }
    if (!seatId) continue;

    const acc: SeatAccumulator = accumulators.get(seatId) ?? {
      sampleCount: 0,
      hasDetailedTelemetry: false,
      streams: new Map<string, EventTelemetryDetails>(),
      model: null,
      cacheHitRate: null,
      ttftMs: null,
      durationMs: null,
      tokensPerSec: null,
      latestQuotaFraction: null,
      lastObservedAt: null,
    };

    acc.sampleCount += 1;
    if (hasAnyTelemetryValue(details)) {
      acc.hasDetailedTelemetry = true;
    }
    acc.streams.set(`${event.source_instance}:${event.source_key}`, details);
    acc.lastObservedAt = event.observed_at;
    if (details.model !== null) acc.model = details.model;
    if (details.cacheHitRate !== null) acc.cacheHitRate = details.cacheHitRate;
    if (details.ttftMs !== null) acc.ttftMs = details.ttftMs;
    if (details.durationMs !== null) acc.durationMs = details.durationMs;
    if (details.tokensPerSec !== null) acc.tokensPerSec = details.tokensPerSec;
    if (details.quotaFraction !== null) acc.latestQuotaFraction = details.quotaFraction;

    accumulators.set(seatId, acc);
  }

  const seatViewMap = new Map(seats.map(s => [s.id, s]));
  const fallbackMap = new Map((fallbackSeats ?? []).map(s => [s.id, s]));
  const result = new Map<SeatId, SeatTelemetrySummary>();

  for (const seatId of SEATS) {
    const seatView = seatViewMap.get(seatId);
    const fallbackSeat = fallbackMap.get(seatId);
    const acc = accumulators.get(seatId);

    let inputSum = 0;
    let hasInput = false;
    let outputSum = 0;
    let hasOutput = false;
    let cacheReadSum = 0;
    let hasCacheRead = false;
    let streamTotalSum = 0;
    let hasStreamTotal = false;

    if (acc) {
      for (const stream of acc.streams.values()) {
        if (stream.inputTokens !== null) {
          inputSum += stream.inputTokens;
          hasInput = true;
        }
        if (stream.outputTokens !== null) {
          outputSum += stream.outputTokens;
          hasOutput = true;
        }
        if (stream.cacheReadTokens !== null) {
          cacheReadSum += stream.cacheReadTokens;
          hasCacheRead = true;
        }
        if (stream.inputTokens !== null || stream.outputTokens !== null) {
          streamTotalSum += (stream.inputTokens ?? 0) + (stream.outputTokens ?? 0);
          hasStreamTotal = true;
        }
      }
    }

    const usageToday = !isReplay
      ? (seatView?.usage_today ?? fallbackSeat?.usage_today ?? null)
      : null;

    const todayModel = usageToday ? safeModel(usageToday.model) : null;
    const todayInput = usageToday ? finiteNonNeg(usageToday.input_tokens) : null;
    const todayOutput = usageToday ? finiteNonNeg(usageToday.output_tokens) : null;
    const todayCacheRead = usageToday ? finiteNonNeg(usageToday.cache_read_tokens) : null;
    const todayCacheHitRate = usageToday ? validFraction(usageToday.cache_hit_rate) : null;
    const todayTtftMs = usageToday ? finiteNonNeg(usageToday.ttft_ms) : null;
    const todaySpeedTps = usageToday ? finiteNonNeg(usageToday.speed_tps) : null;
    const todayRequests =
      usageToday && typeof usageToday.requests === 'number' && Number.isFinite(usageToday.requests) && usageToday.requests >= 0
        ? Math.floor(usageToday.requests)
        : null;
    const todayHasTotal = todayInput !== null || todayOutput !== null;
    const todayTotal = todayHasTotal ? (todayInput ?? 0) + (todayOutput ?? 0) : null;
    const hasUsageTodayValues = Boolean(
      usageToday &&
        (todayModel !== null ||
          todayInput !== null ||
          todayOutput !== null ||
          todayCacheRead !== null ||
          todayCacheHitRate !== null ||
          todayTtftMs !== null ||
          todaySpeedTps !== null),
    );

    const totalTokens =
      seatView?.usage_tokens ??
      todayTotal ??
      (hasStreamTotal ? streamTotalSum : null) ??
      (!isReplay ? (fallbackSeat?.usage_tokens ?? null) : null);

    // Strictly never estimate or fabricate quota_fraction when absent/null/out of range.
    const quotaFraction =
      validFraction(seatView?.quota_fraction) ??
      (!isReplay ? validFraction(fallbackSeat?.quota_fraction) : null) ??
      acc?.latestQuotaFraction ??
      null;

    result.set(seatId, {
      seatId,
      hasDetailedTelemetry: Boolean(acc?.hasDetailedTelemetry || hasUsageTodayValues),
      sampleCount: acc?.sampleCount ?? todayRequests ?? 0,
      model: todayModel ?? acc?.model ?? null,
      inputTokens: todayInput ?? (hasInput ? inputSum : null),
      outputTokens: todayOutput ?? (hasOutput ? outputSum : null),
      cacheReadTokens: todayCacheRead ?? (hasCacheRead ? cacheReadSum : null),
      totalTokens,
      cacheHitRate: todayCacheHitRate ?? acc?.cacheHitRate ?? null,
      ttftMs: todayTtftMs ?? acc?.ttftMs ?? null,
      durationMs: acc?.durationMs ?? null,
      tokensPerSec: todaySpeedTps ?? acc?.tokensPerSec ?? null,
      quotaFraction,
      lastObservedAt: acc?.lastObservedAt ?? null,
      windowDate: usageToday?.window_date ?? null,
      timezone: usageToday?.timezone ?? null,
      requests: todayRequests,
      fromUsageToday: hasUsageTodayValues,
    });
  }

  return result;
}

function roundPctTenths(fraction: number): number {
  return Math.round(fraction * 1000) / 10;
}

export function formatQuotaFraction(
  q: number | null | undefined,
  style: 'short' | 'full' = 'short',
): string {
  if (q === null || q === undefined || !Number.isFinite(q) || q < 0 || q > 1) {
    return style === 'full' ? '—（未提供）' : '未提供';
  }
  const pct = roundPctTenths(q);
  return `${Number.isInteger(pct) ? pct.toFixed(0) : pct.toFixed(1)}%`;
}

export function formatCompactTokens(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n) || n < 0) return '—';
  if (n < 1000) return Math.round(n).toLocaleString();
  if (n < 1_000_000) {
    const val = (n / 1000).toFixed(n >= 10_000 ? 1 : 2).replace(/\.0+$/, '').replace(/(\.\d)0$/, '$1');
    return `${val}k`;
  }
  return `${(n / 1_000_000).toFixed(2)}M`;
}

export function formatRatePct(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate) || rate < 0 || rate > 1) {
    return '—';
  }
  const pct = roundPctTenths(rate);
  return `${Number.isInteger(pct) ? pct.toFixed(0) : pct.toFixed(1)}%`;
}

export function formatMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms >= 10_000 ? 1 : 2).replace(/\.0+$/, '').replace(/(\.\d)0$/, '$1')} s`;
}

export function formatTps(tps: number | null | undefined): string {
  if (tps === null || tps === undefined || !Number.isFinite(tps) || tps < 0) return '—';
  const rounded = tps >= 100 ? Math.round(tps) : Number(tps.toFixed(1));
  return `${rounded} tok/s`;
}
