import { createHash } from 'node:crypto';
import type { EventRow, SeatId } from '../../protocol';
import {
  resolveAgyAllowedRoots,
  type ResolveAgyRootsOptions,
} from '../security/runtime-roots';
import { withPage, type BaseProfile, type Cursor } from './paged-sqlite';

export interface AgyProfile extends BaseProfile {
  file?: string;
  allowedRoot?: string;
  allowedRoots?: string[];
  modelColumn: string;
  inputColumn: string;
  outputColumn: string;
  cacheReadColumn?: string;
  cacheWriteColumn?: string;
  ttftColumn?: string;
  durationColumn?: string;
  sessionColumn?: string;
  inputIsUncached?: boolean;
}

function num(x: unknown): number | null {
  const n = Number(x);
  return x !== null && x !== undefined && Number.isFinite(n) && n >= 0 ? n : null;
}

export async function scanAgy(
  file: string,
  roots: string[],
  profile: AgyProfile,
  cursor: Cursor | null = null,
) {
  const at = new Date().toISOString();
  const optional = [
    profile.cacheReadColumn,
    profile.cacheWriteColumn,
    profile.ttftColumn,
    profile.durationColumn,
    profile.sessionColumn,
  ].filter((x): x is string => !!x);
  const page = await withPage(
    file,
    roots,
    profile,
    [profile.modelColumn, profile.inputColumn, profile.outputColumn, ...optional],
    cursor,
    row => {
      const id = createHash('sha256')
        .update(JSON.stringify([profile.fingerprint, row[profile.idColumn], row[profile.revisionColumn]]))
        .digest('hex');
      const model =
        typeof row[profile.modelColumn] === 'string' &&
        /^[\w.:-]{1,160}$/.test(row[profile.modelColumn] as string)
          ? String(row[profile.modelColumn])
          : null;
      const input = num(row[profile.inputColumn]);
      const output = num(row[profile.outputColumn]);
      const read = profile.cacheReadColumn ? num(row[profile.cacheReadColumn]) : null;
      const write = profile.cacheWriteColumn ? num(row[profile.cacheWriteColumn]) : null;
      const ttft = profile.ttftColumn ? num(row[profile.ttftColumn]) : null;
      const duration = profile.durationColumn ? num(row[profile.durationColumn]) : null;
      const denominator =
        profile.inputIsUncached === true && input !== null && read !== null && write !== null
          ? input + read + write
          : null;
      const session =
        profile.sessionColumn &&
        typeof row[profile.sessionColumn] === 'string' &&
        /^[\w.:-]{1,160}$/.test(row[profile.sessionColumn] as string)
          ? String(row[profile.sessionColumn])
          : undefined;
      return {
        event_id: `agy:${id}`,
        source: 'agy',
        source_instance: 'agy',
        source_key: createHash('sha256')
          .update(JSON.stringify([profile.fingerprint, row[profile.idColumn]]))
          .digest('hex'),
        type: 'usage',
        source_time: null,
        observed_at: at,
        entity_json: session ? { session_id: session } : {},
        payload_redacted: {
          model,
          input_tokens: input,
          output_tokens: output,
          cache_hit_rate: denominator && read !== null ? read / denominator : null,
          ttft_ms: ttft,
          speed_tps: duration && output !== null ? output / (duration / 1000) : null,
          quota_fraction: null,
        },
        evidence_type: 'observed_snapshot',
        confidence: 'exact',
        source_version: profile.fingerprint,
      } satisfies EventRow;
    },
  );
  return { ...page, events: page.rows };
}

export async function scanAgyForSeat(
  seat: SeatId,
  file: string,
  profile: AgyProfile,
  options?: ResolveAgyRootsOptions & { cursor?: Cursor | null },
) {
  const combinedProfileRoots = [
    ...(profile.allowedRoot ? [profile.allowedRoot] : []),
    ...(profile.allowedRoots ?? []),
    ...(options?.profileAllowedRoots ?? []),
  ];
  const roots = await resolveAgyAllowedRoots(seat, {
    ...options,
    profileAllowedRoots: combinedProfileRoots.length > 0 ? combinedProfileRoots : undefined,
  });
  if (roots.length === 0) {
    throw new Error('AGY 白名单根目录未就绪或路径被拒绝');
  }
  const page = await scanAgy(file, roots, profile, options?.cursor ?? null);
  const events = page.events.map(e => ({
    ...e,
    source_instance: `agy-${seat}`,
    entity_json: { ...e.entity_json, agy_seat: seat },
  }));
  return { ...page, rows: events, events };
}
