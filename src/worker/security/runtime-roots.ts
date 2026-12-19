import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { SEATS, type SeatId } from '../../protocol';
import { isDeniedPath } from './allowlist-and-redact';

export interface AgyRootsPolicy {
  seatBaseDirs?: string[];
  perSeatRoots?: Partial<Record<SeatId, string[]>>;
  sessionDomainRoots?: string[];
}

export interface RuntimeRootsConfig {
  agyAllowedRoots?: {
    seatBaseDirs?: string[];
    perSeatRoots?: Partial<Record<SeatId, string[]>>;
  };
  sessionDomainRoots?: string[];
}

export interface ResolveAgyRootsOptions {
  policy?: AgyRootsPolicy | null;
  profileAllowedRoots?: readonly string[];
  otherSeatRoots?: Partial<Record<SeatId, readonly string[]>>;
  defaultBaseDir?: string;
}

const MAX_RUNTIME_CONFIG_BYTES = 16384;
const MAX_ROOT_ENTRIES = 16;
const CONTROL_CHAR = /[\u0000-\u001F\u007F]/;
const SECRET_PATTERN =
  /(?:access[_-]?token|refresh[_-]?token|auth[_-]?token|oauth|password|passwd|secret|credential|api[_-]?key|private[_-]?key|bearer\s+|gh[opusr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,})/i;
const SEAT_SET = new Set<string>(SEATS);
const ALLOWED_TOP_KEYS = new Set(['agyAllowedRoots', 'sessionDomainRoots']);
const ALLOWED_AGY_KEYS = new Set(['seatBaseDirs', 'perSeatRoots']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateRootStringArray(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_ROOT_ENTRIES) {
    throw new Error('运行时根目录配置无效');
  }
  const result: string[] = [];
  for (const item of value) {
    if (
      typeof item !== 'string' ||
      item.length === 0 ||
      item.length > 1024 ||
      CONTROL_CHAR.test(item) ||
      !path.isAbsolute(item)
    ) {
      throw new Error('运行时根目录配置无效');
    }
    result.push(item);
  }
  return result;
}

function rootsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
}

async function resolveBroadRoots(): Promise<Set<string>> {
  const broad = new Set<string>();
  for (const dir of [homedir(), tmpdir()]) {
    try {
      broad.add(await realpath(dir));
    } catch {
      broad.add(path.resolve(dir));
    }
  }
  return broad;
}

async function canonicalizeAllowedRoot(
  dirPath: string,
  options?: { allowMissing?: boolean },
): Promise<string | null> {
  if (
    typeof dirPath !== 'string' ||
    dirPath.length === 0 ||
    CONTROL_CHAR.test(dirPath) ||
    !path.isAbsolute(dirPath) ||
    isDeniedPath(dirPath)
  ) {
    throw new Error('AGY 根目录配置无效');
  }

  let resolved: string;
  try {
    resolved = await realpath(dirPath);
  } catch (e) {
    if (options?.allowMissing && (e as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw new Error('AGY 根目录配置无效');
  }

  if (isDeniedPath(resolved)) {
    throw new Error('AGY 根目录配置无效');
  }

  let st;
  try {
    st = await stat(resolved);
  } catch {
    throw new Error('AGY 根目录配置无效');
  }
  if (!st.isDirectory()) {
    throw new Error('AGY 根目录配置无效');
  }

  const fsRoot = path.parse(resolved).root;
  const broad = await resolveBroadRoots();
  if (resolved === fsRoot || broad.has(resolved)) {
    throw new Error('AGY 根目录配置无效');
  }

  return resolved;
}

/**
 * Ensures distinct seats never share equal or parent/child directory boundaries.
 * Sibling prefix directories (e.g. `.../qa` vs `.../qa-2`) remain valid.
 */
export async function assertNoCrossSeatOverlap(
  rootsBySeat: Partial<Record<SeatId, readonly string[]>>,
): Promise<void> {
  const canonicalBySeat = new Map<SeatId, string[]>();
  for (const seat of SEATS) {
    const rawList = rootsBySeat[seat];
    if (!rawList || rawList.length === 0) continue;
    const list: string[] = [];
    for (const raw of rawList) {
      const resolved = await canonicalizeAllowedRoot(raw, { allowMissing: true });
      if (resolved) list.push(resolved);
    }
    if (list.length > 0) canonicalBySeat.set(seat, [...new Set(list)]);
  }

  const entries = [...canonicalBySeat.entries()];
  for (let i = 0; i < entries.length; i++) {
    const [, rootsA] = entries[i];
    for (let j = i + 1; j < entries.length; j++) {
      const [, rootsB] = entries[j];
      for (const a of rootsA) {
        for (const b of rootsB) {
          if (rootsOverlap(a, b)) {
            throw new Error('跨席位根目录边界冲突');
          }
        }
      }
    }
  }
}

/**
 * Loads optional `<privateDir>/runtime-config.json` defining approved local roots.
 * Returns null when absent; fails closed on symlinks, oversized files, secrets, or invalid fields.
 */
export function loadRuntimeRootsConfig(privateDir: string): RuntimeRootsConfig | null {
  if (!existsSync(privateDir)) return null;
  if (lstatSync(privateDir).isSymbolicLink()) {
    throw new Error('私有目录不能是符号链接');
  }
  const file = join(privateDir, 'runtime-config.json');
  if (!existsSync(file)) return null;
  if (lstatSync(file).isSymbolicLink()) {
    throw new Error('运行时根目录配置不能是符号链接');
  }
  const raw = readFileSync(file, 'utf8');
  if (
    Buffer.byteLength(raw, 'utf8') > MAX_RUNTIME_CONFIG_BYTES ||
    SECRET_PATTERN.test(raw)
  ) {
    throw new Error('运行时根目录配置无效');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('运行时根目录配置无效');
  }
  if (!isPlainObject(parsed)) throw new Error('运行时根目录配置无效');
  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_TOP_KEYS.has(key)) throw new Error('运行时根目录配置无效');
  }

  const config: RuntimeRootsConfig = {};
  if (parsed.agyAllowedRoots !== undefined) {
    if (!isPlainObject(parsed.agyAllowedRoots)) {
      throw new Error('运行时根目录配置无效');
    }
    for (const key of Object.keys(parsed.agyAllowedRoots)) {
      if (!ALLOWED_AGY_KEYS.has(key)) throw new Error('运行时根目录配置无效');
    }
    const agy: NonNullable<RuntimeRootsConfig['agyAllowedRoots']> = {};
    if (parsed.agyAllowedRoots.seatBaseDirs !== undefined) {
      agy.seatBaseDirs = validateRootStringArray(parsed.agyAllowedRoots.seatBaseDirs);
    }
    if (parsed.agyAllowedRoots.perSeatRoots !== undefined) {
      if (!isPlainObject(parsed.agyAllowedRoots.perSeatRoots)) {
        throw new Error('运行时根目录配置无效');
      }
      const perSeatRoots: Partial<Record<SeatId, string[]>> = {};
      for (const [seatKey, seatRoots] of Object.entries(parsed.agyAllowedRoots.perSeatRoots)) {
        if (!SEAT_SET.has(seatKey)) throw new Error('运行时根目录配置无效');
        perSeatRoots[seatKey as SeatId] = validateRootStringArray(seatRoots);
      }
      agy.perSeatRoots = perSeatRoots;
    }
    config.agyAllowedRoots = agy;
  }

  if (parsed.sessionDomainRoots !== undefined) {
    config.sessionDomainRoots = validateRootStringArray(parsed.sessionDomainRoots);
  }

  return config;
}

/**
 * Resolves canonical allowed root directories for one seat's AGY SQLite source.
 * Defaults to fail-closed (returns `[]` when the default seat home does not exist).
 * Enforces strict per-seat directory isolation and forbids cross-seat overlap.
 */
export async function resolveAgyAllowedRoots(
  seat: SeatId,
  options?: ResolveAgyRootsOptions,
): Promise<string[]> {
  if (!SEAT_SET.has(seat)) throw new Error('未知席位');

  const policy = options?.policy ?? null;
  const hasSeatBaseDirs = Boolean(policy?.seatBaseDirs && policy.seatBaseDirs.length > 0);
  const policyPerSeat = policy?.perSeatRoots?.[seat];
  const hasPerSeatPolicy = Boolean(policyPerSeat && policyPerSeat.length > 0);
  const hasPolicyForSeat = hasSeatBaseDirs || hasPerSeatPolicy;

  const validatedBaseDirs: string[] = [];
  if (hasSeatBaseDirs) {
    for (const baseDir of policy!.seatBaseDirs!) {
      const resolvedBase = await canonicalizeAllowedRoot(baseDir, { allowMissing: false });
      if (resolvedBase) validatedBaseDirs.push(resolvedBase);
    }
  }

  const policyRoots: string[] = [];
  for (const resolvedBase of validatedBaseDirs) {
    const seatDir = await canonicalizeAllowedRoot(join(resolvedBase, seat), { allowMissing: true });
    if (seatDir) policyRoots.push(seatDir);
  }
  if (hasPerSeatPolicy) {
    for (const explicit of policyPerSeat!) {
      const resolved = await canonicalizeAllowedRoot(explicit, { allowMissing: false });
      if (resolved) policyRoots.push(resolved);
    }
  }
  const uniquePolicyRoots = [...new Set(policyRoots)];

  const rawProfileRoots = options?.profileAllowedRoots;
  const hasProfileRoots = Boolean(rawProfileRoots && rawProfileRoots.length > 0);
  const uniqueProfileRoots: string[] = [];
  if (hasProfileRoots) {
    const seen = new Set<string>();
    for (const r of rawProfileRoots!) {
      const resolved = await canonicalizeAllowedRoot(r, { allowMissing: false });
      if (resolved && !seen.has(resolved)) {
        seen.add(resolved);
        uniqueProfileRoots.push(resolved);
      }
    }
  }

  const defaultBaseDir = options?.defaultBaseDir ?? join(homedir(), '.agent-homes');
  let targetRoots: string[];
  if (hasPolicyForSeat) {
    if (hasProfileRoots) {
      for (const pRoot of uniqueProfileRoots) {
        const contained = uniquePolicyRoots.some(
          allowed => pRoot === allowed || pRoot.startsWith(allowed + path.sep),
        );
        if (!contained) {
          throw new Error('AGY 席位配置超出运行时白名单根目录');
        }
      }
      targetRoots = uniqueProfileRoots;
    } else {
      targetRoots = uniquePolicyRoots;
    }
  } else if (hasProfileRoots) {
    targetRoots = uniqueProfileRoots;
  } else {
    const fallback = await canonicalizeAllowedRoot(join(defaultBaseDir, seat), {
      allowMissing: true,
    });
    targetRoots = fallback ? [fallback] : [];
  }

  // Build global per-seat map for cross-seat overlap enforcement.
  const allSeatRoots: Partial<Record<SeatId, string[]>> = { [seat]: targetRoots };
  for (const other of SEATS) {
    if (other === seat) continue;
    const collected: string[] = [];
    if (options?.otherSeatRoots?.[other]) {
      collected.push(...options.otherSeatRoots[other]!);
    }
    for (const resolvedBase of validatedBaseDirs) {
      collected.push(join(resolvedBase, other));
    }
    if (policy?.perSeatRoots?.[other]) {
      collected.push(...policy.perSeatRoots[other]!);
    }
    if (!hasPolicyForSeat && !options?.otherSeatRoots?.[other]?.length) {
      collected.push(join(defaultBaseDir, other));
    }
    if (collected.length > 0) {
      allSeatRoots[other] = collected;
    }
  }

  await assertNoCrossSeatOverlap(allSeatRoots);
  return [...new Set(targetRoots)];
}

export async function resolveSessionDomainRoots(
  defaultOrcaRoot: string,
  policy?: AgyRootsPolicy | null,
): Promise<string[]> {
  if (policy?.sessionDomainRoots && policy.sessionDomainRoots.length > 0) {
    const resolved: string[] = [];
    for (const root of policy.sessionDomainRoots) {
      const canonical = await canonicalizeAllowedRoot(root, { allowMissing: false });
      if (canonical) resolved.push(canonical);
    }
    return [...new Set(resolved)];
  }
  const fallback = await canonicalizeAllowedRoot(defaultOrcaRoot, { allowMissing: true });
  return fallback ? [fallback] : [];
}
