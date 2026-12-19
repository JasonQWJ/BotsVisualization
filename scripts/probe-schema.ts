import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openReadOnly, probe, type SchemaInfo } from '../src/worker/adapters/schema-probe';

const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_TABLES = 256;
const MAX_COLUMNS_PER_TABLE = 256;
const MAX_IDENT_LEN = 128;
const MAX_TYPE_LEN = 64;

const HEX64 = /^[a-f0-9]{64}$/;
const SAFE_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_TYPE = /^[A-Za-z][A-Za-z0-9_ (),]{0,63}$/;
const SENSITIVE_NAME =
  /(?:^|_)(?:oauth|password|passwd|secret|credential|authorization|cookie|transcript)(?:_|$)|(?:access|refresh|auth|bearer|session|id)[_-]?token|(?:api|private)[_-]?key|client[_-]?secret|password|secret/i;
const SECRET_VALUE_PATTERN =
  /(?:bearer\s+\S+|gh[opusr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|xox[bpars]-[A-Za-z0-9-]{10,}|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)\s*[:=]\s*\S+)/i;
const ABSOLUTE_PATH_PATTERN =
  /(?:^|[\s"'=:])(?:[A-Za-z]:\\|[/\\](?:Users|home|Library|private|tmp|var|opt|etc)[/\\])/i;
const CONTROL_CHAR = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

const ALLOWED_SOURCES = new Map<string, string>([
  ['orchestration', 'orchestration.db'],
]);

export interface SanitizedColumn {
  name: string;
  type: string;
}

export interface SanitizedSchemaOutput {
  schemaProbeVersion: 1;
  source: string;
  fingerprint: string;
  userVersion: number;
  tableCount: number;
  redactedCount: number;
  tables: Record<string, SanitizedColumn[]>;
}

function defaultOrcaRoot(): string {
  return process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Application Support', 'orca')
    : join(homedir(), '.config', 'orca');
}

function parseSourceArg(argv: string[]): string {
  if (argv.length === 0) return 'orchestration';
  if (argv.length === 2 && argv[0] === '--source' && ALLOWED_SOURCES.has(argv[1])) {
    return argv[1];
  }
  throw new Error('UNSUPPORTED_ARGS');
}

function sanitizeColumnType(raw: unknown): { value: string; redacted: boolean } {
  if (typeof raw !== 'string') return { value: 'UNKNOWN', redacted: true };
  const trimmed = raw.trim();
  if (!trimmed) return { value: '', redacted: false };
  if (
    trimmed.length > MAX_TYPE_LEN ||
    !SAFE_TYPE.test(trimmed) ||
    SENSITIVE_NAME.test(trimmed) ||
    SECRET_VALUE_PATTERN.test(trimmed) ||
    ABSOLUTE_PATH_PATTERN.test(trimmed) ||
    CONTROL_CHAR.test(trimmed)
  ) {
    return { value: 'REDACTED_TYPE', redacted: true };
  }
  return { value: trimmed, redacted: false };
}

function sanitizeName(
  raw: unknown,
  prefix: 'table' | 'column',
  index: number,
): { value: string; redacted: boolean } {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_IDENT_LEN ||
    !SAFE_IDENT.test(raw) ||
    SENSITIVE_NAME.test(raw) ||
    SECRET_VALUE_PATTERN.test(raw) ||
    ABSOLUTE_PATH_PATTERN.test(raw) ||
    CONTROL_CHAR.test(raw)
  ) {
    return { value: `[redacted_${prefix}_${index}]`, redacted: true };
  }
  return { value: raw, redacted: false };
}

/**
 * Strictly allows schema metadata and fingerprint only; drops extra keys,
 * redacts suspicious identifiers/types, and blocks local paths or secrets.
 */
export function sanitizeSchemaOutput(
  info: SchemaInfo,
  source: string,
  forbiddenLiterals: string[] = [],
): SanitizedSchemaOutput {
  if (!ALLOWED_SOURCES.has(source)) {
    throw new Error('UNSUPPORTED_SOURCE');
  }
  if (!info || typeof info !== 'object') {
    throw new Error('INVALID_SCHEMA_INFO');
  }
  if (typeof info.fingerprint !== 'string' || !HEX64.test(info.fingerprint)) {
    throw new Error('INVALID_FINGERPRINT');
  }
  if (typeof info.userVersion !== 'number' || !Number.isSafeInteger(info.userVersion)) {
    throw new Error('INVALID_USER_VERSION');
  }
  if (!info.tables || typeof info.tables !== 'object' || Array.isArray(info.tables)) {
    throw new Error('INVALID_TABLES');
  }

  const entries = Object.entries(info.tables);
  if (entries.length > MAX_TABLES) {
    throw new Error('SCHEMA_TOO_LARGE');
  }

  const tables: Record<string, SanitizedColumn[]> = {};
  let redactedCount = 0;

  entries.sort(([a], [b]) => a.localeCompare(b));
  for (let t = 0; t < entries.length; t++) {
    const [rawTable, rawCols] = entries[t];
    if (!Array.isArray(rawCols) || rawCols.length > MAX_COLUMNS_PER_TABLE) {
      throw new Error('SCHEMA_TOO_LARGE');
    }
    const tableName = sanitizeName(rawTable, 'table', t + 1);
    if (tableName.redacted) redactedCount++;

    const cols: SanitizedColumn[] = [];
    for (let c = 0; c < rawCols.length; c++) {
      const col = rawCols[c];
      if (!col || typeof col !== 'object') {
        throw new Error('INVALID_COLUMN');
      }
      const colName = sanitizeName(col.name, 'column', c + 1);
      if (colName.redacted) redactedCount++;
      const colType = sanitizeColumnType(col.type);
      if (colType.redacted) redactedCount++;
      cols.push({ name: colName.value, type: colType.value });
    }
    tables[tableName.value] = cols;
  }

  const output: SanitizedSchemaOutput = {
    schemaProbeVersion: 1,
    source,
    fingerprint: info.fingerprint,
    userVersion: info.userVersion,
    tableCount: entries.length,
    redactedCount,
    tables,
  };

  const serialized = JSON.stringify(output, null, 2);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_OUTPUT_BYTES) {
    throw new Error('OUTPUT_TOO_LARGE');
  }
  if (
    CONTROL_CHAR.test(serialized) ||
    SECRET_VALUE_PATTERN.test(serialized) ||
    ABSOLUTE_PATH_PATTERN.test(serialized)
  ) {
    throw new Error('OUTPUT_SAFETY_BLOCKED');
  }
  for (const literal of forbiddenLiterals) {
    if (literal && literal.length >= 4 && serialized.includes(literal)) {
      throw new Error('OUTPUT_SAFETY_BLOCKED');
    }
  }

  return output;
}

async function main(): Promise<void> {
  const source = parseSourceArg(process.argv.slice(2));
  const filename = ALLOWED_SOURCES.get(source)!;
  const root = defaultOrcaRoot();
  const db = await openReadOnly(join(root, filename), [root]);
  try {
    const info = probe(db);
    const home = homedir();
    const sanitized = sanitizeSchemaOutput(info, source, [home, root]);
    process.stdout.write(`${JSON.stringify(sanitized, null, 2)}\n`);
  } finally {
    db.close();
  }
}

const isDirectRun =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  main().catch((err: unknown) => {
    const code =
      err instanceof Error && /^[A-Z_]{3,40}$/.test(err.message)
        ? err.message
        : 'PROBE_FAILED';
    process.stderr.write(`probe-schema aborted: ${code}\n`);
    process.exitCode = 1;
  });
}
