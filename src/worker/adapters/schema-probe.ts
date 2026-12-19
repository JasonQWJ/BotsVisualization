import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { safeReadSqlitePath } from '../security/allowlist-and-redact';

export interface SchemaInfo {
  fingerprint: string;
  tables: Record<string, { name: string; type: string }[]>;
  userVersion: number;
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
