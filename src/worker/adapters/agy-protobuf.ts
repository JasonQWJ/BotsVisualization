import { createHash } from 'node:crypto';

export const AGY_PB_LIMITS = {
  maxGenBlobBytes: 4 * 1024 * 1024,
  maxStepBlobBytes: 512 * 1024,
  maxFieldsPerMessage: 20_000,
  maxRecursionDepth: 4,
  maxScalarStringBytes: 128,
} as const;

export interface ParsedGenMetadata {
  model: string | null;
  modelEnum: number | null;
  modelPlaceholder: string | null;
  providerApiEnum: number | null;
  inputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: null;
  cacheHitRate: number | null;
  outputTokens: number | null;
  thinkingTokens: number | null;
  visibleOutputTokens: number | null;
  responseIdHash: string | null;
  requestIdHash: string | null;
  ttftMs: number | null;
  streamDurationMs: number | null;
  durationMs: number | null;
  tokensPerSec: number | null;
  contextTokensUsed: number | null;
  contextWindowMax: number | null;
  retryCount: number | null;
  quotaFraction: null;
}

export interface ParsedStepMetadataTimestamps {
  responseIdHash: string | null;
  createdAt: string | null;
  finishedAt: string | null;
}

const SAFE_MODEL_RE = /^[A-Za-z0-9._:/-]{1,64}$/;
const SAFE_PLACEHOLDER_RE = /^[A-Z0-9_]{1,64}$/;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_STREAM_SPEED_MS = 50;
const MAX_SAFE_EPOCH_MS = 8.64e15;
const utf8 = new TextDecoder('utf-8', { fatal: true });

interface VarintResult {
  value: bigint;
  next: number;
}

function readVarint(buf: Uint8Array, pos: number, end: number): VarintResult | null {
  let result = 0n;
  let shift = 0n;
  for (let i = 0; i < 10; i++) {
    if (pos >= end) return null;
    const byte = buf[pos++];
    if (i === 9 && (byte & 0xfe) !== 0) return null;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, next: pos };
    }
    shift += 7n;
  }
  return null;
}

function toSafeNonNegInt(v: bigint): number | null {
  if (v < 0n || v > MAX_SAFE_BIGINT) return null;
  return Number(v);
}

function toSafeUint32(v: bigint): number | null {
  if (v < 0n || v > 0xffff_ffffn) return null;
  return Number(v);
}

function readTag(
  buf: Uint8Array,
  pos: number,
  end: number,
): { field: number; wireType: number; next: number } | null {
  const vr = readVarint(buf, pos, end);
  if (!vr || vr.value === 0n) return null;
  const fieldBig = vr.value >> 3n;
  if (fieldBig <= 0n || fieldBig > 0x1fff_ffffn) return null;
  const wireType = Number(vr.value & 0x7n);
  if (wireType !== 0 && wireType !== 1 && wireType !== 2 && wireType !== 5) return null;
  return { field: Number(fieldBig), wireType, next: vr.next };
}

function readLengthDelimitedBounds(
  buf: Uint8Array,
  pos: number,
  end: number,
): { start: number; subEnd: number } | null {
  const lenRes = readVarint(buf, pos, end);
  if (!lenRes) return null;
  const len = toSafeNonNegInt(lenRes.value);
  if (len === null) return null;
  const start = lenRes.next;
  const subEnd = start + len;
  if (subEnd > end || subEnd < start) return null;
  return { start, subEnd };
}

/** O(1) zero-copy skip for any non-allowlisted protobuf field. */
function skipField(buf: Uint8Array, pos: number, end: number, wireType: number): number | null {
  if (wireType === 0) {
    const vr = readVarint(buf, pos, end);
    return vr ? vr.next : null;
  }
  if (wireType === 1) {
    return pos + 8 <= end ? pos + 8 : null;
  }
  if (wireType === 5) {
    return pos + 4 <= end ? pos + 4 : null;
  }
  if (wireType === 2) {
    const bounds = readLengthDelimitedBounds(buf, pos, end);
    return bounds ? bounds.subEnd : null;
  }
  return null;
}

function isPrintableAscii(buf: Uint8Array, start: number, end: number): boolean {
  if (end <= start) return false;
  for (let i = start; i < end; i++) {
    const b = buf[i];
    if (b < 0x21 || b > 0x7e) return false;
  }
  return true;
}

function hashAsciiBytes(buf: Uint8Array, start: number, end: number): string | null {
  const len = end - start;
  if (len <= 0 || len > AGY_PB_LIMITS.maxScalarStringBytes) return null;
  if (!isPrintableAscii(buf, start, end)) return null;
  return createHash('sha256').update(buf.subarray(start, end)).digest('hex');
}

function decodeSafeAscii(buf: Uint8Array, start: number, end: number, pattern: RegExp): string | null {
  const len = end - start;
  if (len <= 0 || len > AGY_PB_LIMITS.maxScalarStringBytes) return null;
  if (!isPrintableAscii(buf, start, end)) return null;
  try {
    const str = utf8.decode(buf.subarray(start, end));
    return pattern.test(str) ? str : null;
  } catch {
    return null;
  }
}

function parseDurationMs(buf: Uint8Array, start: number, end: number, depth: number): number | null {
  if (depth > AGY_PB_LIMITS.maxRecursionDepth) return null;
  let pos = start;
  let fields = 0;
  let seconds = 0;
  let nanos = 0;
  while (pos < end) {
    if (++fields > AGY_PB_LIMITS.maxFieldsPerMessage) return null;
    const tag = readTag(buf, pos, end);
    if (!tag) return null;
    pos = tag.next;
    if (tag.field === 1 && tag.wireType === 0) {
      const vr = readVarint(buf, pos, end);
      if (!vr) return null;
      const s = toSafeNonNegInt(vr.value);
      if (s === null) return null;
      seconds = s;
      pos = vr.next;
    } else if (tag.field === 2 && tag.wireType === 0) {
      const vr = readVarint(buf, pos, end);
      if (!vr) return null;
      const n = toSafeNonNegInt(vr.value);
      if (n === null || n >= 1_000_000_000) return null;
      nanos = n;
      pos = vr.next;
    } else {
      const next = skipField(buf, pos, end, tag.wireType);
      if (next === null) return null;
      pos = next;
    }
  }
  const ms = seconds * 1000 + nanos / 1e6;
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

function parseTimestampIso(buf: Uint8Array, start: number, end: number, depth: number): string | null {
  if (depth > AGY_PB_LIMITS.maxRecursionDepth) return null;
  let pos = start;
  let fields = 0;
  let seconds: number | null = null;
  let nanos = 0;
  while (pos < end) {
    if (++fields > AGY_PB_LIMITS.maxFieldsPerMessage) return null;
    const tag = readTag(buf, pos, end);
    if (!tag) return null;
    pos = tag.next;
    if (tag.field === 1 && tag.wireType === 0) {
      const vr = readVarint(buf, pos, end);
      if (!vr) return null;
      const s = toSafeNonNegInt(vr.value);
      if (s === null) return null;
      seconds = s;
      pos = vr.next;
    } else if (tag.field === 2 && tag.wireType === 0) {
      const vr = readVarint(buf, pos, end);
      if (!vr) return null;
      const n = toSafeNonNegInt(vr.value);
      if (n === null || n >= 1_000_000_000) return null;
      nanos = n;
      pos = vr.next;
    } else {
      const next = skipField(buf, pos, end, tag.wireType);
      if (next === null) return null;
      pos = next;
    }
  }
  if (seconds === null) return null;
  const ms = seconds * 1000 + Math.floor(nanos / 1e6);
  if (!Number.isFinite(ms) || ms < 0 || ms > MAX_SAFE_EPOCH_MS) return null;
  return new Date(ms).toISOString();
}

function parseUsageSubmessage(
  buf: Uint8Array,
  start: number,
  end: number,
  depth: number,
): {
  modelEnum: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  providerApiEnum: number | null;
  responseIdHash: string | null;
  thinkingTokens: number | null;
  visibleOutputTokens: number | null;
} | null {
  if (depth > AGY_PB_LIMITS.maxRecursionDepth) return null;
  let pos = start;
  let fields = 0;
  let modelEnum: number | null = null;
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let cacheReadTokens: number | null = null;
  let providerApiEnum: number | null = null;
  let responseIdHash: string | null = null;
  let thinkingTokens: number | null = null;
  let visibleOutputTokens: number | null = null;

  while (pos < end) {
    if (++fields > AGY_PB_LIMITS.maxFieldsPerMessage) return null;
    const tag = readTag(buf, pos, end);
    if (!tag) return null;
    pos = tag.next;
    if (tag.wireType === 0 && (tag.field === 1 || tag.field === 2 || tag.field === 3 || tag.field === 5 || tag.field === 6 || tag.field === 9 || tag.field === 10)) {
      const vr = readVarint(buf, pos, end);
      if (!vr) return null;
      pos = vr.next;
      if (tag.field === 1) modelEnum = toSafeUint32(vr.value);
      else if (tag.field === 2) inputTokens = toSafeNonNegInt(vr.value);
      else if (tag.field === 3) outputTokens = toSafeNonNegInt(vr.value);
      else if (tag.field === 5) cacheReadTokens = toSafeNonNegInt(vr.value);
      else if (tag.field === 6) providerApiEnum = toSafeUint32(vr.value);
      else if (tag.field === 9) thinkingTokens = toSafeNonNegInt(vr.value);
      else if (tag.field === 10) visibleOutputTokens = toSafeNonNegInt(vr.value);
    } else if (tag.field === 7 && tag.wireType === 2) {
      const bounds = readLengthDelimitedBounds(buf, pos, end);
      if (!bounds) return null;
      responseIdHash = hashAsciiBytes(buf, bounds.start, bounds.subEnd);
      pos = bounds.subEnd;
    } else {
      // Zero-copy skip tags 4, 8, 11, 12 and all unknown fields.
      const next = skipField(buf, pos, end, tag.wireType);
      if (next === null) return null;
      pos = next;
    }
  }

  return {
    modelEnum,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    providerApiEnum,
    responseIdHash,
    thinkingTokens,
    visibleOutputTokens,
  };
}

function parseContextInfo(
  buf: Uint8Array,
  start: number,
  end: number,
  depth: number,
): { contextTokensUsed: number | null; contextWindowMax: number | null } | null {
  if (depth > AGY_PB_LIMITS.maxRecursionDepth) return null;
  let pos = start;
  let fields = 0;
  let contextTokensUsed: number | null = null;
  let contextWindowMax: number | null = null;
  while (pos < end) {
    if (++fields > AGY_PB_LIMITS.maxFieldsPerMessage) return null;
    const tag = readTag(buf, pos, end);
    if (!tag) return null;
    pos = tag.next;
    if (tag.field === 10 && tag.wireType === 2) {
      const bounds = readLengthDelimitedBounds(buf, pos, end);
      if (!bounds) return null;
      let innerPos = bounds.start;
      let innerFields = 0;
      if (depth + 1 > AGY_PB_LIMITS.maxRecursionDepth) return null;
      while (innerPos < bounds.subEnd) {
        if (++innerFields > AGY_PB_LIMITS.maxFieldsPerMessage) return null;
        const innerTag = readTag(buf, innerPos, bounds.subEnd);
        if (!innerTag) return null;
        innerPos = innerTag.next;
        if (innerTag.wireType === 0 && (innerTag.field === 1 || innerTag.field === 4)) {
          const vr = readVarint(buf, innerPos, bounds.subEnd);
          if (!vr) return null;
          innerPos = vr.next;
          if (innerTag.field === 1) contextTokensUsed = toSafeNonNegInt(vr.value);
          else if (innerTag.field === 4) contextWindowMax = toSafeNonNegInt(vr.value);
        } else {
          // Skip 1.9.10.3 and all non-allowlisted context subfields without decoding.
          const next = skipField(buf, innerPos, bounds.subEnd, innerTag.wireType);
          if (next === null) return null;
          innerPos = next;
        }
      }
      pos = bounds.subEnd;
    } else {
      const next = skipField(buf, pos, end, tag.wireType);
      if (next === null) return null;
      pos = next;
    }
  }
  return { contextTokensUsed, contextWindowMax };
}

function parseMapEntry(
  buf: Uint8Array,
  start: number,
  end: number,
  depth: number,
): { key: 'request_id' | 'model_enum'; requestIdHash?: string | null; modelPlaceholder?: string | null } | null {
  if (depth > AGY_PB_LIMITS.maxRecursionDepth) return null;
  let pos = start;
  let fields = 0;
  let key: 'request_id' | 'model_enum' | null = null;
  let valueBounds: { start: number; subEnd: number } | null = null;

  while (pos < end) {
    if (++fields > AGY_PB_LIMITS.maxFieldsPerMessage) return null;
    const tag = readTag(buf, pos, end);
    if (!tag) return null;
    pos = tag.next;
    if (tag.field === 1 && tag.wireType === 2) {
      const bounds = readLengthDelimitedBounds(buf, pos, end);
      if (!bounds) return null;
      const keyLen = bounds.subEnd - bounds.start;
      if (keyLen > 0 && keyLen <= 32 && isPrintableAscii(buf, bounds.start, bounds.subEnd)) {
        const rawKey = utf8.decode(buf.subarray(bounds.start, bounds.subEnd));
        if (rawKey === 'request_id' || rawKey === 'model_enum') {
          key = rawKey;
        } else {
          // Non-allowlisted map key: skip value without decoding.
          key = null;
        }
      }
      pos = bounds.subEnd;
    } else if (tag.field === 2 && tag.wireType === 2) {
      const bounds = readLengthDelimitedBounds(buf, pos, end);
      if (!bounds) return null;
      valueBounds = bounds;
      pos = bounds.subEnd;
    } else {
      const next = skipField(buf, pos, end, tag.wireType);
      if (next === null) return null;
      pos = next;
    }
  }

  if (!key || !valueBounds) return null;
  if (key === 'request_id') {
    return {
      key: 'request_id',
      requestIdHash: hashAsciiBytes(buf, valueBounds.start, valueBounds.subEnd),
    };
  }
  return {
    key: 'model_enum',
    modelPlaceholder: decodeSafeAscii(buf, valueBounds.start, valueBounds.subEnd, SAFE_PLACEHOLDER_RE),
  };
}

/**
 * Zero-dependency, bounded protobuf wire reader for `gen_metadata.data`.
 * Only decodes the Phase 0.5 allowlisted telemetry tags; skips all prompt/prose/tool/secret tags in O(1).
 */
export function parseAgyGenMetadata(blob: Uint8Array): ParsedGenMetadata | null {
  if (!(blob instanceof Uint8Array)) return null;
  if (blob.byteLength === 0 || blob.byteLength > AGY_PB_LIMITS.maxGenBlobBytes) return null;

  let pos = 0;
  const end = blob.byteLength;
  let topFields = 0;

  let model: string | null = null;
  let modelEnum: number | null = null;
  let modelPlaceholder: string | null = null;
  let providerApiEnum: number | null = null;
  let inputTokens: number | null = null;
  let cacheReadTokens: number | null = null;
  let outputTokens: number | null = null;
  let thinkingTokens: number | null = null;
  let visibleOutputTokens: number | null = null;
  let responseIdHash: string | null = null;
  let requestIdHash: string | null = null;
  let ttftMs: number | null = null;
  let streamDurationMs: number | null = null;
  let contextTokensUsed: number | null = null;
  let contextWindowMax: number | null = null;
  let retryCount: number | null = null;
  let sawTag1 = false;

  while (pos < end) {
    if (++topFields > AGY_PB_LIMITS.maxFieldsPerMessage) return null;
    const tag = readTag(blob, pos, end);
    if (!tag) return null;
    pos = tag.next;
    if (tag.field === 1 && tag.wireType === 2) {
      sawTag1 = true;
      const bounds = readLengthDelimitedBounds(blob, pos, end);
      if (!bounds) return null;
      let innerPos = bounds.start;
      let innerFields = 0;
      while (innerPos < bounds.subEnd) {
        if (++innerFields > AGY_PB_LIMITS.maxFieldsPerMessage) return null;
        const innerTag = readTag(blob, innerPos, bounds.subEnd);
        if (!innerTag) return null;
        innerPos = innerTag.next;
        if (innerTag.field === 3 && innerTag.wireType === 0) {
          const vr = readVarint(blob, innerPos, bounds.subEnd);
          if (!vr) return null;
          modelEnum = toSafeUint32(vr.value);
          innerPos = vr.next;
        } else if (innerTag.field === 4 && innerTag.wireType === 2) {
          const sub = readLengthDelimitedBounds(blob, innerPos, bounds.subEnd);
          if (!sub) return null;
          const usage = parseUsageSubmessage(blob, sub.start, sub.subEnd, 2);
          if (!usage) return null;
          if (modelEnum === null && usage.modelEnum !== null) modelEnum = usage.modelEnum;
          inputTokens = usage.inputTokens;
          outputTokens = usage.outputTokens;
          cacheReadTokens = usage.cacheReadTokens;
          providerApiEnum = usage.providerApiEnum;
          responseIdHash = usage.responseIdHash;
          thinkingTokens = usage.thinkingTokens;
          visibleOutputTokens = usage.visibleOutputTokens;
          innerPos = sub.subEnd;
        } else if (innerTag.field === 9 && innerTag.wireType === 2) {
          const sub = readLengthDelimitedBounds(blob, innerPos, bounds.subEnd);
          if (!sub) return null;
          const ctx = parseContextInfo(blob, sub.start, sub.subEnd, 2);
          if (!ctx) return null;
          contextTokensUsed = ctx.contextTokensUsed;
          contextWindowMax = ctx.contextWindowMax;
          innerPos = sub.subEnd;
        } else if (innerTag.field === 11 && innerTag.wireType === 2) {
          const sub = readLengthDelimitedBounds(blob, innerPos, bounds.subEnd);
          if (!sub) return null;
          ttftMs = parseDurationMs(blob, sub.start, sub.subEnd, 2);
          innerPos = sub.subEnd;
        } else if (innerTag.field === 12 && innerTag.wireType === 2) {
          const sub = readLengthDelimitedBounds(blob, innerPos, bounds.subEnd);
          if (!sub) return null;
          streamDurationMs = parseDurationMs(blob, sub.start, sub.subEnd, 2);
          innerPos = sub.subEnd;
        } else if (innerTag.field === 14 && innerTag.wireType === 0) {
          const vr = readVarint(blob, innerPos, bounds.subEnd);
          if (!vr) return null;
          retryCount = toSafeUint32(vr.value);
          innerPos = vr.next;
        } else if (innerTag.field === 19 && innerTag.wireType === 2) {
          const sub = readLengthDelimitedBounds(blob, innerPos, bounds.subEnd);
          if (!sub) return null;
          model = decodeSafeAscii(blob, sub.start, sub.subEnd, SAFE_MODEL_RE);
          innerPos = sub.subEnd;
        } else if (innerTag.field === 20 && innerTag.wireType === 2) {
          const sub = readLengthDelimitedBounds(blob, innerPos, bounds.subEnd);
          if (!sub) return null;
          const entry = parseMapEntry(blob, sub.start, sub.subEnd, 2);
          if (entry?.key === 'request_id' && entry.requestIdHash) {
            requestIdHash = entry.requestIdHash;
          } else if (entry?.key === 'model_enum' && entry.modelPlaceholder) {
            modelPlaceholder = entry.modelPlaceholder;
          }
          innerPos = sub.subEnd;
        } else {
          // Zero-copy skip 1.1 (system prompt), 1.2 (messages/prose), 1.8, 1.16, 1.17, 1.21, etc.
          const next = skipField(blob, innerPos, bounds.subEnd, innerTag.wireType);
          if (next === null) return null;
          innerPos = next;
        }
      }
      pos = bounds.subEnd;
    } else {
      // Zero-copy skip top-level tags 2, 3, 4, 5, 8, 10, etc.
      const next = skipField(blob, pos, end, tag.wireType);
      if (next === null) return null;
      pos = next;
    }
  }

  if (!sawTag1) return null;

  // Proto3 omits zero-valued numeric fields; treat omitted cache_read as 0 only when input_tokens is present.
  const effectiveCacheRead =
    cacheReadTokens !== null ? cacheReadTokens : inputTokens !== null ? 0 : null;
  const cacheDenom =
    inputTokens !== null && effectiveCacheRead !== null ? inputTokens + effectiveCacheRead : null;
  const rawCacheHitRate =
    cacheDenom !== null && cacheDenom > 0 && effectiveCacheRead !== null
      ? effectiveCacheRead / cacheDenom
      : null;
  const cacheHitRate = rawCacheHitRate !== null && Number.isFinite(rawCacheHitRate) ? rawCacheHitRate : null;

  const rawDurationMs =
    ttftMs !== null && streamDurationMs !== null ? ttftMs + streamDurationMs : null;
  const durationMs = rawDurationMs !== null && Number.isFinite(rawDurationMs) ? rawDurationMs : null;

  let tokensPerSec: number | null = null;
  if (outputTokens !== null && outputTokens > 0) {
    if (streamDurationMs !== null && streamDurationMs >= MIN_STREAM_SPEED_MS) {
      const candidate = outputTokens / (streamDurationMs / 1000);
      if (Number.isFinite(candidate)) tokensPerSec = candidate;
    } else if (durationMs !== null && durationMs >= MIN_STREAM_SPEED_MS) {
      const candidate = outputTokens / (durationMs / 1000);
      if (Number.isFinite(candidate)) tokensPerSec = candidate;
    }
  }

  return {
    model,
    modelEnum,
    modelPlaceholder,
    providerApiEnum,
    inputTokens,
    cacheReadTokens,
    cacheCreationTokens: null,
    cacheHitRate,
    outputTokens,
    thinkingTokens,
    visibleOutputTokens,
    responseIdHash,
    requestIdHash,
    ttftMs,
    streamDurationMs,
    durationMs,
    tokensPerSec,
    contextTokensUsed,
    contextWindowMax,
    retryCount,
    quotaFraction: null,
  };
}

/**
 * Extracts only wall-clock timestamps (tags 1, 8) and hashed response_id (tag 35) from `steps.metadata`.
 * Never reads `step_payload` or tool/prose tags (4, 12, 20, 29, 34, 40, etc.).
 */
export function parseAgyStepMetadataTimestamps(
  blob: Uint8Array,
): ParsedStepMetadataTimestamps | null {
  if (!(blob instanceof Uint8Array)) return null;
  if (blob.byteLength === 0 || blob.byteLength > AGY_PB_LIMITS.maxStepBlobBytes) return null;

  let pos = 0;
  const end = blob.byteLength;
  let fields = 0;
  let responseIdHash: string | null = null;
  let createdAt: string | null = null;
  let finishedAt: string | null = null;

  while (pos < end) {
    if (++fields > AGY_PB_LIMITS.maxFieldsPerMessage) return null;
    const tag = readTag(blob, pos, end);
    if (!tag) return null;
    pos = tag.next;
    if (tag.field === 1 && tag.wireType === 2) {
      const sub = readLengthDelimitedBounds(blob, pos, end);
      if (!sub) return null;
      createdAt = parseTimestampIso(blob, sub.start, sub.subEnd, 1);
      pos = sub.subEnd;
    } else if (tag.field === 8 && tag.wireType === 2) {
      const sub = readLengthDelimitedBounds(blob, pos, end);
      if (!sub) return null;
      finishedAt = parseTimestampIso(blob, sub.start, sub.subEnd, 1);
      pos = sub.subEnd;
    } else if (tag.field === 35 && tag.wireType === 2) {
      const sub = readLengthDelimitedBounds(blob, pos, end);
      if (!sub) return null;
      responseIdHash = hashAsciiBytes(blob, sub.start, sub.subEnd);
      pos = sub.subEnd;
    } else {
      const next = skipField(blob, pos, end, tag.wireType);
      if (next === null) return null;
      pos = next;
    }
  }

  return { responseIdHash, createdAt, finishedAt };
}
