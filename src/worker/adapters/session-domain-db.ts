import { createHash } from 'node:crypto';
import type { EventRow } from '../../protocol';
import { withPage, type BaseProfile, type Cursor } from './paged-sqlite';

export interface SessionProfile extends BaseProfile {
  file?: string;
  sessionColumn: string;
  botColumn?: string;
  projectColumn?: string;
}

const safe = (v: unknown): string | undefined =>
  typeof v === 'string' && /^[\w.:-]{1,160}$/.test(v) ? v : undefined;

export async function scanSessionDomain(
  file: string,
  roots: string[],
  profile: SessionProfile,
  cursor: Cursor | null = null,
) {
  const at = new Date().toISOString();
  const columns = [
    profile.sessionColumn,
    ...(profile.botColumn ? [profile.botColumn] : []),
    ...(profile.projectColumn ? [profile.projectColumn] : []),
  ];
  const page = await withPage(file, roots, profile, columns, cursor, row => {
    const session = safe(row[profile.sessionColumn]);
    if (!session) throw new Error('无效 session ID；不推进游标');
    const bot = profile.botColumn ? safe(row[profile.botColumn]) : undefined;
    const project = profile.projectColumn ? safe(row[profile.projectColumn]) : undefined;
    const id = createHash('sha256')
      .update(JSON.stringify([profile.fingerprint, row[profile.idColumn], row[profile.revisionColumn]]))
      .digest('hex');
    return {
      event_id: `session:${id}`,
      source: 'session_domain',
      source_instance: 'session_domain',
      source_key: id,
      type: 'session_observed',
      source_time: null,
      observed_at: at,
      entity_json: {
        session_id: session,
        ...(bot ? { bot_id: bot } : {}),
        ...(project ? { project_id: project } : {}),
      },
      payload_redacted: {},
      evidence_type: 'observed_snapshot',
      confidence: 'exact',
      source_version: profile.fingerprint,
    } satisfies EventRow;
  });
  return { ...page, events: page.rows };
}
