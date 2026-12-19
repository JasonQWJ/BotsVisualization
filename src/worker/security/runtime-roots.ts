import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { SEATS, type SeatId } from '../../protocol';
import { isDeniedPath } from './allowlist-and-redact';

export interface AgyRootsPolicy {
  seatBaseDirs?: string[];
  perSeatRoots?: Partial<Record<SeatId, string[]>>;
  acpSessionsRoots?: string[];
  perSeatSessionIds?: Partial<Record<SeatId, string[]>>;
  sessionDomainRoots?: string[];
}

export interface RuntimeRootsConfig {
  agyAllowedRoots?: {
    seatBaseDirs?: string[];
    perSeatRoots?: Partial<Record<SeatId, string[]>>;
    acpSessionsRoots?: string[];
    perSeatSessionIds?: Partial<Record<SeatId, string[]>>;
  };
  sessionDomainRoots?: string[];
}

export interface ResolveAgyRootsOptions {
  policy?: AgyRootsPolicy | null;
  profileAllowedRoots?: readonly string[];
  otherSeatRoots?: Partial<Record<SeatId, readonly string[]>>;
  acpSessionsRoots?: readonly string[];
  sessionIds?: readonly string[];
  otherSeatSessionIds?: Partial<Record<SeatId, readonly string[]>>;
  defaultBaseDir?: string;
}

const MAX_RUNTIME_CONFIG_BYTES = 16384;
const MAX_ROOT_ENTRIES = 16;
const MAX_SESSION_ID_ENTRIES = 128;
const SAFE_ID_RE = /^[\w.:-]{1,160}$/;
const CONTROL_CHAR = /[\u0000-\u001F\u007F]/;
const SECRET_PATTERN =
  /(?:access[_-]?token|refresh[_-]?token|auth[_-]?token|oauth|password|passwd|secret|credential|api[_-]?key|private[_-]?key|bearer\s+|gh[opusr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,})/i;
const SEAT_SET = new Set<string>(SEATS);
const ALLOWED_TOP_KEYS = new Set(['agyAllowedRoots', 'sessionDomainRoots']);
const ALLOWED_AGY_KEYS = new Set([
  'seatBaseDirs',
  'perSeatRoots',
  'acpSessionsRoots',
  'perSeatSessionIds',
]);

export function agySessionHashDir(sessionId: string): string {
  if (typeof sessionId !== 'string' || !SAFE_ID_RE.test(sessionId)) {
    throw new Error('无效会话标识');
  }
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 32);
}

function validateSessionIdArray(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_SESSION_ID_ENTRIES) {
    throw new Error('运行时根目录配置无效');
  }
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !SAFE_ID_RE.test(item) || SECRET_PATTERN.test(item)) {
      throw new Error('运行时根目录配置无效');
    }
    result.push(item);
  }
  return result;
}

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

function addAncestors(target: Set<string>, startDir: string): void {
  let current = path.resolve(startDir);
  const fsRoot = path.parse(current).root;
  while (true) {
    target.add(current);
    if (current === fsRoot) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

async function resolveBroadRoots(): Promise<Set<string>> {
  const broad = new Set<string>();
  const bases = [homedir(), tmpdir()];
  if (process.platform !== 'win32') {
    bases.push(
      path.join(path.sep, 'tmp'),
      path.join(path.sep, 'private', 'tmp'),
      path.join(path.sep, 'Users'),
      path.join(path.sep, 'home'),
    );
  }
  for (const dir of bases) {
    addAncestors(broad, dir);
    try {
      addAncestors(broad, await realpath(dir));
    } catch {
      // Directory may not exist on every platform.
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
    if (parsed.agyAllowedRoots.acpSessionsRoots !== undefined) {
      agy.acpSessionsRoots = validateRootStringArray(parsed.agyAllowedRoots.acpSessionsRoots);
    }
    if (parsed.agyAllowedRoots.perSeatSessionIds !== undefined) {
      if (!isPlainObject(parsed.agyAllowedRoots.perSeatSessionIds)) {
        throw new Error('运行时根目录配置无效');
      }
      const perSeatSessionIds: Partial<Record<SeatId, string[]>> = {};
      for (const [seatKey, sids] of Object.entries(parsed.agyAllowedRoots.perSeatSessionIds)) {
        if (!SEAT_SET.has(seatKey)) throw new Error('运行时根目录配置无效');
        perSeatSessionIds[seatKey as SeatId] = validateSessionIdArray(sids);
      }
      agy.perSeatSessionIds = perSeatSessionIds;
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
  const hasSeatBaseDirs = policy?.seatBaseDirs !== undefined;
  const hasPerSeatPolicy =
    policy?.perSeatRoots !== undefined &&
    Object.prototype.hasOwnProperty.call(policy.perSeatRoots, seat);
  const policyPerSeat = hasPerSeatPolicy ? policy!.perSeatRoots![seat]! : undefined;
  const hasPolicyAcpRoots = policy?.acpSessionsRoots !== undefined;
  const hasPolicyAcpSessionIds =
    policy?.perSeatSessionIds !== undefined &&
    Object.prototype.hasOwnProperty.call(policy.perSeatSessionIds, seat);
  const hasAcpPolicy = hasPolicyAcpRoots || hasPolicyAcpSessionIds;
  const hasPolicyForSeat = hasSeatBaseDirs || hasPerSeatPolicy || hasAcpPolicy;

  const validatedBaseDirs: string[] = [];
  if (hasSeatBaseDirs) {
    for (const baseDir of policy!.seatBaseDirs!) {
      const resolvedBase = await canonicalizeAllowedRoot(baseDir, { allowMissing: false });
      if (resolvedBase) validatedBaseDirs.push(resolvedBase);
    }
  }

  const validatedPolicyAcpRoots: string[] = [];
  if (hasPolicyAcpRoots) {
    for (const acpRoot of policy!.acpSessionsRoots!) {
      const resolvedAcp = await canonicalizeAllowedRoot(acpRoot, { allowMissing: false });
      if (resolvedAcp) validatedPolicyAcpRoots.push(resolvedAcp);
    }
  }

  const validatedProfileAcpRoots: string[] = [];
  const hasProfileAcpRoots = options?.acpSessionsRoots !== undefined;
  if (hasProfileAcpRoots) {
    for (const acpRoot of options!.acpSessionsRoots!) {
      const resolvedAcp = await canonicalizeAllowedRoot(acpRoot, { allowMissing: false });
      if (resolvedAcp) validatedProfileAcpRoots.push(resolvedAcp);
    }
    if (hasPolicyAcpRoots) {
      for (const pAcp of validatedProfileAcpRoots) {
        const contained = validatedPolicyAcpRoots.some(
          allowed => pAcp === allowed || pAcp.startsWith(allowed + path.sep),
        );
        if (!contained) {
          throw new Error('AGY 席位配置超出运行时白名单根目录');
        }
      }
    }
  }

  const effectiveAcpRoots = hasProfileAcpRoots
    ? [...new Set(validatedProfileAcpRoots)]
    : [...new Set(validatedPolicyAcpRoots)];

  const policySessionIds = hasPolicyAcpSessionIds ? policy!.perSeatSessionIds![seat]! : undefined;
  const optionSessionIds = options?.sessionIds;
  const effectiveSessionIds = (() => {
    if (optionSessionIds !== undefined) {
      const validated = optionSessionIds.map(sid => {
        if (typeof sid !== 'string' || !SAFE_ID_RE.test(sid)) throw new Error('无效会话标识');
        return sid;
      });
      if (hasPolicyAcpSessionIds) {
        const allowedSet = new Set(policySessionIds);
        for (const sid of validated) {
          if (!allowedSet.has(sid)) {
            throw new Error('AGY 席位会话超出运行时白名单');
          }
        }
      }
      return [...new Set(validated)];
    }
    if (policySessionIds !== undefined) {
      return [
        ...new Set(
          policySessionIds.map(sid => {
            if (typeof sid !== 'string' || !SAFE_ID_RE.test(sid)) throw new Error('无效会话标识');
            return sid;
          }),
        ),
      ];
    }
    return [];
  })();

  const acpSeatSubdirs: string[] = [];
  if (effectiveAcpRoots.length > 0 && effectiveSessionIds.length > 0) {
    for (const acpBase of effectiveAcpRoots) {
      for (const sid of effectiveSessionIds) {
        const hashDir = agySessionHashDir(sid);
        const resolvedSubdir = await canonicalizeAllowedRoot(join(acpBase, hashDir), {
          allowMissing: true,
        });
        if (resolvedSubdir) acpSeatSubdirs.push(resolvedSubdir);
      }
    }
  }

  const policyRoots: string[] = [];
  const explicitPerSeatDeny = hasPerSeatPolicy && policyPerSeat!.length === 0;
  if (explicitPerSeatDeny) {
    // Explicit empty per-seat override denies access for this seat (including ACP subdirs).
  } else {
    for (const resolvedBase of validatedBaseDirs) {
      const seatDir = await canonicalizeAllowedRoot(join(resolvedBase, seat), { allowMissing: true });
      if (seatDir) policyRoots.push(seatDir);
    }
    if (policyPerSeat && policyPerSeat.length > 0) {
      for (const explicit of policyPerSeat) {
        const resolved = await canonicalizeAllowedRoot(explicit, { allowMissing: false });
        if (resolved) policyRoots.push(resolved);
      }
    }
    policyRoots.push(...acpSeatSubdirs);
  }
  const uniquePolicyRoots = [...new Set(policyRoots)];

  const rawProfileRoots = options?.profileAllowedRoots;
  const profileRootsExplicit = rawProfileRoots !== undefined;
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
  if (profileRootsExplicit && uniqueProfileRoots.length === 0) {
    targetRoots = [];
  } else if (hasPolicyForSeat) {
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
  } else if (hasProfileAcpRoots || optionSessionIds !== undefined) {
    targetRoots = [...new Set(acpSeatSubdirs)];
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
    const otherSids = [
      ...(policy?.perSeatSessionIds?.[other] ?? []),
      ...(options?.otherSeatSessionIds?.[other] ?? []),
    ];
    if (otherSids.length > 0 && effectiveAcpRoots.length > 0) {
      for (const acpBase of effectiveAcpRoots) {
        for (const sid of otherSids) {
          if (typeof sid === 'string' && SAFE_ID_RE.test(sid)) {
            collected.push(join(acpBase, agySessionHashDir(sid)));
          }
        }
      }
    }
    if (
      !hasPolicyForSeat &&
      !hasProfileAcpRoots &&
      optionSessionIds === undefined &&
      !options?.otherSeatRoots?.[other]?.length
    ) {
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
  if (policy?.sessionDomainRoots !== undefined) {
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
