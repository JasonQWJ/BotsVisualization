import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { SEATS, type SeatId } from '../../protocol';
import { safeReadPath } from '../security/allowlist-and-redact';

export interface RouteHint {
  seat: string;
  value: string;
}

export type RouteRule =
  | { kind: 'seat'; seat: SeatId; value: string }
  | { kind: 'seat_wildcard'; value: string }
  | {
      kind: 'prefix';
      prefix: string;
      namePrefix: string;
      wildcard: boolean;
      rawKey: string;
      value: string;
    };

export interface RouteTargetMapping {
  pattern: string;
  seat: SeatId;
}

export interface RouteMappingConfig {
  seatTargets?: Partial<Record<SeatId, string | string[]>>;
  allowedPrefixes?: string[];
  mappings?: RouteTargetMapping[];
}

export interface RouteMatchQuery {
  seat?: SeatId;
  target?: string;
}

export interface RouteMatchResult {
  value: string;
  rule: RouteRule;
  specificity: 'exact_seat' | 'exact_target' | 'wildcard_target' | 'seat_wildcard';
  advisoryOnly: true;
}

export interface ParseRouteOptions {
  allowedPrefixes?: readonly string[];
}

const MAX_ROUTES_BYTES = 65536;
const MAX_MAPPING_BYTES = 16384;
const CONTROL_CHAR = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const SECRET =
  /(?:access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|id[_-]?token|oauth|password|passwd|secret|credential|api[_-]?key|private[_-]?key|bearer\s+|authorization|cookie|gh[opusr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|xox[bpars]-[A-Za-z0-9-]{10,}|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----)/i;

const SEAT_SET = new Set<string>(SEATS);
const VALUE_RE = /^[\w.:-]{1,160}$/;
const PREFIX_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const NAME_PATTERN_RE = /^(?:[A-Za-z0-9_.-]{1,127}\*?|\*)$/;
const TARGET_RE = /^([A-Za-z][A-Za-z0-9_.-]{0,63}):([A-Za-z0-9_.-]{1,127})$/;
const PATTERN_RE = /^([A-Za-z][A-Za-z0-9_.-]{0,63}):((?:[A-Za-z0-9_.-]{1,127}\*?|\*))$/;
const SEAT_LINE_RE = /^([a-z0-9-]+)\.route\s*=\s*([\w.:-]{1,160})$/;
const SEAT_WILDCARD_LINE_RE = /^\*\.route\s*=\s*([\w.:-]{1,160})$/;
const PREFIX_LINE_RE = /^([A-Za-z][A-Za-z0-9_.-]{0,63}):((?:[A-Za-z0-9_.-]{1,127}\*?|\*))\s*=\s*([\w.:-]{1,160})$/;
const ALLOWED_MAPPING_KEYS = new Set(['seatTargets', 'allowedPrefixes', 'mappings']);
const ALLOWED_ENTRY_KEYS = new Set(['pattern', 'seat']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeAllowedPrefixes(prefixes?: readonly string[]): Set<string> | null {
  if (!prefixes) return null;
  const set = new Set<string>();
  for (const prefix of prefixes) {
    if (typeof prefix !== 'string' || !PREFIX_RE.test(prefix) || SECRET.test(prefix)) {
      throw new Error('路由映射配置无效');
    }
    set.add(prefix);
  }
  return set;
}

/**
 * Parses an approved minimal KEY=VALUE subset of routes.conf.
 * Supports `<seat>.route=<value>`, `*.route=<value>`, and generic `<prefix>:<name>[*]=<value>`.
 * Never hardcodes internal prefixes/names and never echoes raw input on error.
 */
export function parseRouteRules(text: string, options?: ParseRouteOptions): RouteRule[] {
  if (
    typeof text !== 'string' ||
    Buffer.byteLength(text, 'utf8') > MAX_ROUTES_BYTES ||
    CONTROL_CHAR.test(text) ||
    SECRET.test(text)
  ) {
    throw new Error('路由配置不符合安全策略');
  }

  const allowedPrefixes = normalizeAllowedPrefixes(options?.allowedPrefixes);
  const rules: RouteRule[] = [];
  const seen = new Map<string, string>();

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;

    const seatMatch = SEAT_LINE_RE.exec(line);
    if (seatMatch) {
      const seat = seatMatch[1];
      const value = seatMatch[2];
      if (!SEAT_SET.has(seat) || !VALUE_RE.test(value)) {
        throw new Error('路由配置格式未获批准');
      }
      const canonicalKey = `${seat}.route`;
      const prev = seen.get(canonicalKey);
      if (prev !== undefined) {
        if (prev !== value) throw new Error('路由配置存在冲突规则');
        continue;
      }
      seen.set(canonicalKey, value);
      rules.push({ kind: 'seat', seat: seat as SeatId, value });
      continue;
    }

    const wildcardSeatMatch = SEAT_WILDCARD_LINE_RE.exec(line);
    if (wildcardSeatMatch) {
      const value = wildcardSeatMatch[1];
      if (!VALUE_RE.test(value)) {
        throw new Error('路由配置格式未获批准');
      }
      const canonicalKey = '*.route';
      const prev = seen.get(canonicalKey);
      if (prev !== undefined) {
        if (prev !== value) throw new Error('路由配置存在冲突规则');
        continue;
      }
      seen.set(canonicalKey, value);
      rules.push({ kind: 'seat_wildcard', value });
      continue;
    }

    const prefixMatch = PREFIX_LINE_RE.exec(line);
    if (prefixMatch) {
      const prefix = prefixMatch[1];
      const namePattern = prefixMatch[2];
      const value = prefixMatch[3];
      if (!PREFIX_RE.test(prefix) || !NAME_PATTERN_RE.test(namePattern) || !VALUE_RE.test(value)) {
        throw new Error('路由配置格式未获批准');
      }
      if (allowedPrefixes && !allowedPrefixes.has(prefix)) {
        throw new Error('路由配置格式未获批准');
      }
      const wildcard = namePattern.endsWith('*');
      const namePrefix = wildcard ? namePattern.slice(0, -1) : namePattern;
      const rawKey = `${prefix}:${namePattern}`;
      const prev = seen.get(rawKey);
      if (prev !== undefined) {
        if (prev !== value) throw new Error('路由配置存在冲突规则');
        continue;
      }
      seen.set(rawKey, value);
      rules.push({ kind: 'prefix', prefix, namePrefix, wildcard, rawKey, value });
      continue;
    }

    throw new Error('路由配置格式未获批准');
  }

  return rules;
}

export async function readRouteRules(
  file: string,
  roots: string[],
  options?: ParseRouteOptions,
): Promise<RouteRule[]> {
  const resolved = await safeReadPath(file, roots);
  if (path.basename(resolved) !== 'routes.conf') throw new Error('仅允许 routes.conf');
  const text = await readFile(resolved, 'utf8');
  return parseRouteRules(text, options);
}

export function validateRouteMappingConfig(raw: unknown): RouteMappingConfig {
  if (!isPlainObject(raw)) throw new Error('路由映射配置无效');
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_MAPPING_KEYS.has(key)) throw new Error('路由映射配置无效');
  }

  const out: RouteMappingConfig = {};

  if (raw.allowedPrefixes !== undefined) {
    if (!Array.isArray(raw.allowedPrefixes) || raw.allowedPrefixes.length > 64) {
      throw new Error('路由映射配置无效');
    }
    const list: string[] = [];
    for (const item of raw.allowedPrefixes) {
      if (typeof item !== 'string' || !PREFIX_RE.test(item) || SECRET.test(item)) {
        throw new Error('路由映射配置无效');
      }
      list.push(item);
    }
    out.allowedPrefixes = list;
  }

  if (raw.seatTargets !== undefined) {
    if (!isPlainObject(raw.seatTargets)) throw new Error('路由映射配置无效');
    const seatTargets: Partial<Record<SeatId, string | string[]>> = {};
    for (const [seatKey, entry] of Object.entries(raw.seatTargets)) {
      if (!SEAT_SET.has(seatKey)) throw new Error('路由映射配置无效');
      if (typeof entry === 'string') {
        if (!TARGET_RE.test(entry) || SECRET.test(entry)) throw new Error('路由映射配置无效');
        seatTargets[seatKey as SeatId] = entry;
      } else if (Array.isArray(entry) && entry.length <= 64) {
        const targets: string[] = [];
        for (const t of entry) {
          if (typeof t !== 'string' || !TARGET_RE.test(t) || SECRET.test(t)) {
            throw new Error('路由映射配置无效');
          }
          targets.push(t);
        }
        seatTargets[seatKey as SeatId] = targets;
      } else {
        throw new Error('路由映射配置无效');
      }
    }
    out.seatTargets = seatTargets;
  }

  if (raw.mappings !== undefined) {
    if (!Array.isArray(raw.mappings) || raw.mappings.length > 256) {
      throw new Error('路由映射配置无效');
    }
    const mappings: RouteTargetMapping[] = [];
    for (const item of raw.mappings) {
      if (!isPlainObject(item)) throw new Error('路由映射配置无效');
      for (const k of Object.keys(item)) {
        if (!ALLOWED_ENTRY_KEYS.has(k)) throw new Error('路由映射配置无效');
      }
      if (
        typeof item.pattern !== 'string' ||
        !PATTERN_RE.test(item.pattern) ||
        SECRET.test(item.pattern) ||
        typeof item.seat !== 'string' ||
        !SEAT_SET.has(item.seat)
      ) {
        throw new Error('路由映射配置无效');
      }
      mappings.push({ pattern: item.pattern, seat: item.seat as SeatId });
    }
    out.mappings = mappings;
  }

  return out;
}

export async function readRouteMappingConfig(
  file: string,
  roots: string[],
): Promise<RouteMappingConfig> {
  const resolved = await safeReadPath(file, roots);
  const rawText = await readFile(resolved, 'utf8');
  if (
    Buffer.byteLength(rawText, 'utf8') > MAX_MAPPING_BYTES ||
    CONTROL_CHAR.test(rawText) ||
    SECRET.test(rawText)
  ) {
    throw new Error('路由映射配置无效');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('路由映射配置无效');
  }
  return validateRouteMappingConfig(parsed);
}

function wildcardRuleMatchesPattern(
  rule: Extract<RouteRule, { kind: 'prefix' }>,
  candidate: string,
): boolean {
  if (!rule.wildcard) return false;
  if (candidate === rule.rawKey) return true;
  const fullPrefix = `${rule.prefix}:${rule.namePrefix}`;
  if (candidate.endsWith('*')) {
    return candidate.slice(0, -1).startsWith(fullPrefix);
  }
  return candidate.startsWith(fullPrefix);
}

/**
 * Matches route rules deterministically with precedence:
 * 1. exact_seat (`<seat>.route`)
 * 2. exact_target (`<prefix>:<name>`)
 * 3. wildcard_target (`<prefix>:<name>*` / `<prefix>:*`, longest prefix wins)
 * 4. seat_wildcard (`*.route`)
 * Ambiguous ties with differing values fail closed by returning null.
 */
export function matchRoute(
  rules: readonly RouteRule[],
  query: RouteMatchQuery,
  mapping?: RouteMappingConfig,
): RouteMatchResult | null {
  const validMapping = mapping ? validateRouteMappingConfig(mapping) : undefined;

  if (query.seat) {
    const exactSeat = rules.find(
      (r): r is Extract<RouteRule, { kind: 'seat' }> => r.kind === 'seat' && r.seat === query.seat,
    );
    if (exactSeat) {
      return { value: exactSeat.value, rule: exactSeat, specificity: 'exact_seat', advisoryOnly: true };
    }
  }

  const candidateTargets = new Set<string>();
  const candidatePatterns = new Set<string>();
  if (query.target) {
    candidateTargets.add(query.target);
    candidatePatterns.add(query.target);
  }
  if (query.seat && validMapping) {
    const bound = validMapping.seatTargets?.[query.seat];
    if (typeof bound === 'string') {
      candidateTargets.add(bound);
      candidatePatterns.add(bound);
    } else if (Array.isArray(bound)) {
      for (const t of bound) {
        candidateTargets.add(t);
        candidatePatterns.add(t);
      }
    }
    for (const m of validMapping.mappings ?? []) {
      if (m.seat === query.seat) {
        candidatePatterns.add(m.pattern);
        if (!m.pattern.endsWith('*')) candidateTargets.add(m.pattern);
      }
    }
  }

  const prefixRules = rules.filter(
    (r): r is Extract<RouteRule, { kind: 'prefix' }> => r.kind === 'prefix',
  );

  // Tier 2: exact_target
  const exactTargetMatches = prefixRules.filter(
    r => !r.wildcard && (candidateTargets.has(r.rawKey) || candidatePatterns.has(r.rawKey)),
  );
  if (exactTargetMatches.length > 0) {
    const values = new Set(exactTargetMatches.map(m => m.value));
    if (values.size > 1) return null;
    return {
      value: exactTargetMatches[0].value,
      rule: exactTargetMatches[0],
      specificity: 'exact_target',
      advisoryOnly: true,
    };
  }

  // Tier 3: wildcard_target (longest namePrefix wins; tie with differing values returns null)
  const wildcardMatches = prefixRules.filter(r => {
    if (!r.wildcard) return false;
    for (const candidate of candidatePatterns) {
      if (wildcardRuleMatchesPattern(r, candidate)) return true;
    }
    return false;
  });
  if (wildcardMatches.length > 0) {
    const maxLen = Math.max(...wildcardMatches.map(m => m.namePrefix.length));
    const best = wildcardMatches.filter(m => m.namePrefix.length === maxLen);
    const values = new Set(best.map(m => m.value));
    if (values.size > 1) return null;
    return {
      value: best[0].value,
      rule: best[0],
      specificity: 'wildcard_target',
      advisoryOnly: true,
    };
  }

  // Tier 4: seat_wildcard
  if (query.seat) {
    const seatWildcard = rules.find(
      (r): r is Extract<RouteRule, { kind: 'seat_wildcard' }> => r.kind === 'seat_wildcard',
    );
    if (seatWildcard) {
      return {
        value: seatWildcard.value,
        rule: seatWildcard,
        specificity: 'seat_wildcard',
        advisoryOnly: true,
      };
    }
  }

  return null;
}

/**
 * Backwards-compatible reader returning advisory `{ seat, value }` hints.
 * Without mapping, unmapped prefix rules are never guessed onto seats.
 */
export async function readRouteHints(
  file: string,
  roots: string[],
  mapping?: RouteMappingConfig,
): Promise<RouteHint[]> {
  const validMapping = mapping ? validateRouteMappingConfig(mapping) : undefined;
  const rules = await readRouteRules(
    file,
    roots,
    validMapping?.allowedPrefixes ? { allowedPrefixes: validMapping.allowedPrefixes } : undefined,
  );

  if (!validMapping) {
    const hints: RouteHint[] = [];
    for (const rule of rules) {
      if (rule.kind === 'seat') hints.push({ seat: rule.seat, value: rule.value });
      else if (rule.kind === 'seat_wildcard') hints.push({ seat: '*', value: rule.value });
    }
    return hints;
  }

  const candidateSeats = new Set<SeatId>();
  for (const rule of rules) {
    if (rule.kind === 'seat') candidateSeats.add(rule.seat);
  }
  for (const seat of Object.keys(validMapping.seatTargets ?? {}) as SeatId[]) {
    candidateSeats.add(seat);
  }
  for (const m of validMapping.mappings ?? []) {
    candidateSeats.add(m.seat);
  }

  const hints: RouteHint[] = [];
  for (const seat of SEATS) {
    if (!candidateSeats.has(seat)) continue;
    const matched = matchRoute(rules, { seat }, validMapping);
    if (matched) hints.push({ seat, value: matched.value });
  }

  const seatWildcard = rules.find(
    (r): r is Extract<RouteRule, { kind: 'seat_wildcard' }> => r.kind === 'seat_wildcard',
  );
  if (seatWildcard && SEATS.some(seat => !candidateSeats.has(seat))) {
    hints.push({ seat: '*', value: seatWildcard.value });
  }

  return hints;
}
