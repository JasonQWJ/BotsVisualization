import { lstat, realpath, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import type { JsonValue } from '../../protocol';

const execFileAsync = promisify(execFile);

const DENY_SEGMENTS =
  /(?:^|[\\/])(?:keychains?|\.ssh|\.aws|\.gnupg|\.env(?:\.[^\\/]*)?|\.envrc)(?:[\\/]|$)/i;
const DENY_EXTENSIONS =
  /\.(?:keychain(?:-db)?|pem|p12|pfx|p8|jks|kdbx|netrc|envrc)(?:$|[\\/])/i;
const DENY_TERMS_CI =
  /(?:^|[^A-Za-z0-9])(?:oauth2?|auth|authentication|authorization|credentials?|cookies?|secrets?|passwords?|passwd|private[_-]?keys?|api[_-]?keys?|client[_-]?secrets?|keychains?|(?:access|refresh|auth|bearer|session|id|oauth|api|secret|csrf)[_-]?tokens?)(?=$|[^A-Za-z0-9])/i;
const DENY_TERMS_CAMEL =
  /(?<=[a-z])(?:OAuth2?|Auth|Authentication|Authorization|Credentials?|Cookies?|Secrets?|Passwords?|Passwd|PrivateKeys?|ApiKeys?|ClientSecrets?|Keychains?|(?:Access|Refresh|Auth|Bearer|Session|Id|OAuth|Api|Secret|Csrf)Tokens?)(?=$|[^A-Za-z0-9]|[A-Z][a-z])/;
const DENY_TERMS_COMPOUND =
  /(?:^|[^A-Za-z0-9])(?:oauth2?|auth|authentication|authorization|credentials?|cookies?|secrets?|passwords?|passwd|privateKeys?|apiKeys?|clientSecrets?|keychains?)(?=[A-Z][a-z])/;
const DENY_TOKEN_CAMEL =
  /(?:^|[^A-Za-z0-9])(?:access|refresh|auth|bearer|session|id|oauth|api|secret|csrf)Tokens?(?=$|[^A-Za-z0-9]|[A-Z][a-z])/;
const DENY_TOKEN_FILE =
  /(?:^|[^A-Za-z0-9])tokens?\.(?:json|txt|log|yaml|yml|conf|ini|env|key|pem)(?:$|[\\/])/i;

const SECRET_KEY =
  /(?:password|passwd|secret|(?:access|refresh|auth|bearer)[_-]?token|^token$|authorization|cookie|credential|api[_-]?key|private[_-]?key|oauth)/i;
const SECRET_VALUE =
  /(bearer\s+)[A-Za-z0-9._~+\/-]+=*|((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)\s*[:=]\s*)[^\s,;]+/gi;

const DEFAULT_SQLITE_EXTENSIONS = ['.db', '.sqlite', '.sqlite3', '.vscdb'] as const;
const SQLITE_SIDECARS = ['-wal', '-shm', '-journal'] as const;

export function isDeniedPath(candidate: string): boolean {
  return (
    DENY_SEGMENTS.test(candidate) ||
    DENY_EXTENSIONS.test(candidate) ||
    DENY_TERMS_CI.test(candidate) ||
    DENY_TERMS_CAMEL.test(candidate) ||
    DENY_TERMS_COMPOUND.test(candidate) ||
    DENY_TOKEN_CAMEL.test(candidate) ||
    DENY_TOKEN_FILE.test(candidate)
  );
}

async function resolveAllowedRoots(roots: string[]): Promise<string[]> {
  const resolved = await Promise.all(
    roots.map(async root => {
      if (!path.isAbsolute(root)) return '';
      try {
        const real = await realpath(root);
        if (isDeniedPath(real)) return '';
        if (!(await stat(real)).isDirectory()) return '';
        return real;
      } catch {
        return '';
      }
    }),
  );
  return resolved.filter(Boolean);
}

export async function safeReadPath(candidate: string, roots: string[]): Promise<string> {
  if (!path.isAbsolute(candidate) || isDeniedPath(candidate)) throw new Error('路径被拒绝');
  const resolved = await realpath(candidate);
  if (isDeniedPath(resolved)) throw new Error('路径被拒绝');
  const allowed = await resolveAllowedRoots(roots);
  if (!allowed.some(root => resolved.startsWith(root + path.sep))) {
    throw new Error('路径不在白名单');
  }
  if (!(await stat(resolved)).isFile()) throw new Error('只允许读取文件');
  return resolved;
}

export async function safeReadSqlitePath(
  candidate: string,
  roots: string[],
  options?: { allowedExtensions?: readonly string[] },
): Promise<string> {
  const resolved = await safeReadPath(candidate, roots);
  const allowedExtensions = (options?.allowedExtensions ?? DEFAULT_SQLITE_EXTENSIONS).map(ext =>
    ext.toLowerCase(),
  );
  if (!allowedExtensions.includes(path.extname(resolved).toLowerCase())) {
    throw new Error('数据库文件后缀不在白名单');
  }

  const allowedRoots = await resolveAllowedRoots(roots);
  const matchedRoots = allowedRoots
    .filter(root => resolved.startsWith(root + path.sep))
    .sort((a, b) => b.length - a.length);
  const matchedRoot = matchedRoots[0];
  if (!matchedRoot) throw new Error('路径不在白名单');

  const bases = candidate !== resolved ? [resolved, candidate] : [resolved];
  for (const base of bases) {
    for (const suffix of SQLITE_SIDECARS) {
      const sidecar = base + suffix;
      let st;
      try {
        st = await lstat(sidecar);
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
        throw new Error('数据库伴生文件校验失败');
      }
      if (st.isSymbolicLink()) throw new Error('数据库伴生文件不能是符号链接');
      if (!st.isFile()) throw new Error('数据库伴生文件类型无效');
      if (isDeniedPath(sidecar)) throw new Error('路径被拒绝');
      const sidecarReal = await realpath(sidecar);
      if (isDeniedPath(sidecarReal)) throw new Error('路径被拒绝');
      if (!sidecarReal.startsWith(matchedRoot + path.sep)) {
        throw new Error('数据库伴生文件越出白名单目录');
      }
    }
  }

  return resolved;
}

export function redact(input: unknown, depth = 0): JsonValue {
  if (depth > 12) return '[深度限制]';
  if (input === null) return null;
  const t = typeof input;
  if (t === 'boolean') return input as boolean;
  if (t === 'number') {
    return Number.isFinite(input as number) ? (Object.is(input, -0) ? 0 : (input as number)) : null;
  }
  if (t === 'string') {
    return (input as string).slice(0, 4096).replace(SECRET_VALUE, (_m, a, b) => (a || b) + '[已脱敏]');
  }
  if (t !== 'object') return null;
  if (Array.isArray(input)) {
    const len = Math.min(input.length, 100);
    const out: JsonValue[] = [];
    for (let i = 0; i < len; i++) {
      out.push(redact(input[i], depth + 1));
    }
    return out;
  }
  if (input instanceof Date) {
    return Number.isFinite(input.getTime()) ? input.toISOString() : null;
  }
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) return null;
  const out: Record<string, JsonValue> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>).slice(0, 100)) {
    if (SECRET_KEY.test(k)) {
      if (k === '__proto__') {
        Object.defineProperty(out, k, {
          value: '[已脱敏]',
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        out[k] = '[已脱敏]';
      }
      continue;
    }
    if (v === undefined || typeof v === 'symbol' || typeof v === 'function') continue;
    const clean = redact(v, depth + 1);
    if (k === '__proto__') {
      Object.defineProperty(out, k, {
        value: clean,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      out[k] = clean;
    }
  }
  return out;
}

// No generic command execution. Extend only after the exact local CLI behavior is verified.
const READ_COMMANDS: ReadonlyArray<readonly string[]> = [
  ['bot', 'list', '--json'],
  ['worktree', 'ps', '--json'],
];

export async function runReadOnlyCli(binary: string, args: string[]): Promise<string> {
  const resolved = await realpath(binary);
  const trusted = await Promise.all(
    ['/usr/local/bin/orca', '/opt/homebrew/bin/orca', '/usr/bin/orca'].map(p =>
      realpath(p).catch(() => ''),
    ),
  );
  if (!trusted.includes(resolved)) throw new Error('仅允许可信路径中的 Orca CLI');
  if (!READ_COMMANDS.some(a => a.length === args.length && a.every((v, i) => v === args[i]))) {
    throw new Error('CLI 参数不在只读白名单');
  }
  const { stdout } = await execFileAsync(resolved, args, {
    shell: false,
    timeout: 2000,
    maxBuffer: 1024 * 1024,
    encoding: 'utf8',
    windowsHide: true,
  });
  return stdout;
}
