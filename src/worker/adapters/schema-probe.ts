import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { safeReadSqlitePath } from '../security/allowlist-and-redact';

export interface SchemaInfo {
  fingerprint: string;
  tables: Record<string, { name: string; type: string }[]>;
  userVersion: number;
}

export interface ScopedTableSpec {
  readonly required?: readonly string[];
  readonly optional?: readonly string[];
}

export type SchemaMatchMode = 'scoped' | 'legacy_full';

export interface ScopedSchemaVerification {
  scopedFingerprint: string;
  matchedMode: SchemaMatchMode;
}

const HEX64_RE = /^[a-f0-9]{64}$/;

export function normalizeColumnType(type: string): string {
  return type.trim().replace(/\s+/g, ' ').toUpperCase();
}

/**
 * Computes a deterministic SHA-256 fingerprint over ONLY the allowlisted tables
 * and columns (with normalized types) that an adapter actually consumes.
 * Unrelated tables, views, or extra columns never affect this hash.
 */
export function computeScopedFingerprint(
  tables: SchemaInfo['tables'],
  allowlist: Record<string, ScopedTableSpec>,
): string {
  const scoped: Record<string, { name: string; type: string }[]> = {};
  const sortedTableNames = Object.keys(allowlist).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const tableName of sortedTableNames) {
    const actualCols = tables[tableName];
    if (!actualCols) continue;
    const spec = allowlist[tableName];
    const allowedCols = new Set<string>([...(spec.required ?? []), ...(spec.optional ?? [])]);
    const matched = actualCols
      .filter(c => allowedCols.has(c.name))
      .map(c => ({ name: c.name, type: normalizeColumnType(c.type) }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    scoped[tableName] = matched;
  }
  return createHash('sha256').update(JSON.stringify(scoped)).digest('hex');
}

/**
 * Validates that an approved profile fingerprint is a 64-hex pin matching either
 * the adapter's scoped allowlist fingerprint or (for backwards compatibility with
 * legacy profile JSONs) the full-DB fingerprint.
 */
export function verifyScopedSchema(
  schema: SchemaInfo,
  expectedFingerprint: string,
  allowlist: Record<string, ScopedTableSpec>,
): ScopedSchemaVerification {
  const scopedFingerprint = computeScopedFingerprint(schema.tables, allowlist);
  if (typeof expectedFingerprint !== 'string' || !HEX64_RE.test(expectedFingerprint)) {
    throw Object.assign(new Error('schema 指纹不匹配'), {
      code: 'SCHEMA_MISMATCH',
      reasonCode: 'invalid_fingerprint',
    });
  }
  if (expectedFingerprint === scopedFingerprint) {
    return { scopedFingerprint, matchedMode: 'scoped' };
  }
  if (expectedFingerprint === schema.fingerprint) {
    return { scopedFingerprint, matchedMode: 'legacy_full' };
  }
  throw Object.assign(new Error('schema 指纹不匹配'), {
    code: 'SCHEMA_MISMATCH',
    reasonCode: 'fingerprint_mismatch',
  });
}

function ident(s: string) {
  return '"' + s.replaceAll('"', '""') + '"';
}

export async function openReadOnly(file: string, roots: string[]): Promise<DatabaseSync> {
  const safe = await safeReadSqlitePath(file, roots);
  const db = new DatabaseSync(safe, { readOnly: true, timeout: 50 });
  db.exec('PRAGMA query_only=ON');
  return db;
}

export function probe(db: DatabaseSync): SchemaInfo {
  const rows = db
    .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as { name: string }[];
  const tables: SchemaInfo['tables'] = {};
  for (const { name } of rows) {
    if (name.length > 256) throw new Error('schema 名称过长');
    const columns = db
      .prepare(`PRAGMA table_info(${ident(name)})`)
      .all() as { name: string; type: string }[];
    tables[name] = columns.map(c => ({ name: c.name, type: c.type }));
  }
  const version = db.prepare('PRAGMA user_version').get() as { user_version: number };
  return {
    tables,
    userVersion: Number(version.user_version),
    fingerprint: createHash('sha256').update(JSON.stringify(tables)).digest('hex'),
  };
}
