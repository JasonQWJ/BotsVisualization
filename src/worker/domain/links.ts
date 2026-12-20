import type { Confidence, LinkRow, SeatId, EventRow } from '../../protocol';
import { SEATS } from '../../protocol';

export interface Resolution { seat:SeatId|null; confidence:Confidence; reason:string; evidence:string[]; }
export interface SeatResolver {
  resolve(refs: { type: string; id: string }[], includeEvidence?: boolean): Resolution;
}

const IDENTITY_DENY_RE = /(?:account|keychain|credential|oauth|auth)/i;
const SEAT_SET = new Set<string>(SEATS);
const MAX_RESOLVE_VISITED = 2000;

const entityKey = (type: string, id: string) => `${type}:${id}`;

/** Deterministic, collision-free key on the link's semantic tuple (browser-safe). */
export function linkTupleKey(
  link: Pick<LinkRow, 'from_type' | 'from_id' | 'to_type' | 'to_id' | 'relation' | 'confidence'>,
): string {
  return [
    link.relation,
    link.confidence,
    link.from_type,
    link.from_id,
    link.to_type,
    link.to_id,
  ]
    .map(encodeURIComponent)
    .join(':');
}

/**
 * Collapses duplicate link rows sharing the same semantic tuple while keeping
 * the earliest `valid_from`, widest `valid_to` (`null` = open-ended), and a
 * valid recent `evidence_ref` for Inspector jump buttons.
 */
export function deduplicateLinks(links: readonly LinkRow[]): LinkRow[] {
  const byTuple = new Map<string, { row: LinkRow; latestEvidenceAt: string }>();
  for (const l of links) {
    const k = linkTupleKey(l);
    const entry = byTuple.get(k);
    if (!entry) {
      byTuple.set(k, {
        row: {
          link_id: l.link_id,
          from_type: l.from_type,
          from_id: l.from_id,
          to_type: l.to_type,
          to_id: l.to_id,
          relation: l.relation,
          evidence_ref: typeof l.evidence_ref === 'string' ? l.evidence_ref : null,
          confidence: l.confidence,
          valid_from: l.valid_from,
          valid_to: typeof l.valid_to === 'string' ? l.valid_to : null,
        },
        latestEvidenceAt: l.evidence_ref ? l.valid_from : '',
      });
      continue;
    }
    if (l.valid_from < entry.row.valid_from) {
      entry.row.valid_from = l.valid_from;
    }
    if (entry.row.valid_to === null || l.valid_to === null) {
      entry.row.valid_to = null;
    } else if (l.valid_to > entry.row.valid_to) {
      entry.row.valid_to = l.valid_to;
    }
    if (l.evidence_ref) {
      if (!entry.row.evidence_ref || l.valid_from >= entry.latestEvidenceAt) {
        entry.row.evidence_ref = l.evidence_ref;
        entry.latestEvidenceAt = l.valid_from;
      }
    }
    if (l.link_id === k) {
      entry.row.link_id = k;
    }
  }
  return [...byTuple.values()]
    .map(entry => entry.row)
    .sort((a, b) =>
      a.valid_from < b.valid_from
        ? -1
        : a.valid_from > b.valid_from
          ? 1
          : a.link_id < b.link_id
            ? -1
            : a.link_id > b.link_id
              ? 1
              : 0,
    );
}

type BindingAdjacency = Map<string, { key: string; evidence: string }[]>;

function buildBindingAdjacency(links: readonly LinkRow[], at: string): BindingAdjacency {
  const adjacent: BindingAdjacency = new Map();
  const seenEdges = new Set<string>();
  for (const l of links) {
    if (
      l.confidence !== 'exact' ||
      l.relation !== 'binding' ||
      !l.evidence_ref ||
      l.valid_from > at ||
      (l.valid_to && l.valid_to <= at)
    ) {
      continue;
    }
    // Accounts/Keychain/OAuth are never identity edges: distinct seats may share one.
    if (IDENTITY_DENY_RE.test(l.from_type) || IDENTITY_DENY_RE.test(l.to_type)) continue;
    const a = entityKey(l.from_type, l.from_id);
    const b = entityKey(l.to_type, l.to_id);
    const edgeKey = a <= b ? `${a}\0${b}` : `${b}\0${a}`;
    if (seenEdges.has(edgeKey)) continue;
    seenEdges.add(edgeKey);
    let listA = adjacent.get(a);
    if (!listA) {
      listA = [];
      adjacent.set(a, listA);
    }
    listA.push({ key: b, evidence: l.evidence_ref });
    if (a !== b) {
      let listB = adjacent.get(b);
      if (!listB) {
        listB = [];
        adjacent.set(b, listB);
      }
      listB.push({ key: a, evidence: l.evidence_ref });
    }
  }
  return adjacent;
}

function bfsResolve(refs: { type: string; id: string }[], adjacent: BindingAdjacency): Resolution {
  const queue: { key: string; evidence: string[] }[] = [];
  const enqueued = new Set<string>();
  for (const r of refs) {
    const k = entityKey(r.type, r.id);
    if (!enqueued.has(k)) {
      enqueued.add(k);
      queue.push({ key: k, evidence: [] });
    }
  }
  const found = new Map<SeatId, string[]>();
  let head = 0;
  let seenCount = 0;
  while (head < queue.length && seenCount < MAX_RESOLVE_VISITED) {
    const item = queue[head++];
    seenCount++;
    if (item.key.startsWith('seat:')) {
      const seat = item.key.slice(5) as SeatId;
      if (SEAT_SET.has(seat)) found.set(seat, item.evidence);
    }
    const neighbors = adjacent.get(item.key);
    if (!neighbors) continue;
    for (const next of neighbors) {
      if (!enqueued.has(next.key)) {
        enqueued.add(next.key);
        queue.push({ key: next.key, evidence: [...item.evidence, next.evidence] });
      }
    }
  }
  if (found.size === 1) {
    const [seat, evidence] = [...found][0];
    return { seat, confidence: 'exact', reason: '已验证绑定', evidence };
  }
  return {
    seat: null,
    confidence: 'unknown',
    reason: found.size > 1 ? '绑定冲突' : '缺少精确席位绑定',
    evidence: [],
  };
}

/**
 * Builds the binding adjacency graph and connected components once for repeated
 * `resolve()` calls at a fixed timestamp `at`.
 */
export function createSeatResolver(links: readonly LinkRow[], at: string): SeatResolver {
  const adjacent = buildBindingAdjacency(links, at);
  const nodeComp = new Map<string, number>();
  const compSeats: SeatId[][] = [];
  const compSize: number[] = [];
  const compTruncated: boolean[] = [];

  for (const startKey of adjacent.keys()) {
    if (nodeComp.has(startKey)) continue;
    const cid = compSeats.length;
    const queue = [startKey];
    nodeComp.set(startKey, cid);
    const seats: SeatId[] = [];
    let truncated = false;
    let head = 0;
    while (head < queue.length) {
      if (queue.length >= MAX_RESOLVE_VISITED) {
        truncated = true;
        break;
      }
      const cur = queue[head++];
      if (cur.startsWith('seat:')) {
        const seat = cur.slice(5) as SeatId;
        if (SEAT_SET.has(seat)) seats.push(seat);
      }
      const neighbors = adjacent.get(cur);
      if (!neighbors) continue;
      for (const next of neighbors) {
        const existingCid = nodeComp.get(next.key);
        if (existingCid !== undefined) {
          if (existingCid !== cid && compTruncated[existingCid]) {
            truncated = true;
          }
          continue;
        }
        nodeComp.set(next.key, cid);
        queue.push(next.key);
        if (queue.length >= MAX_RESOLVE_VISITED) {
          truncated = true;
          break;
        }
      }
      if (truncated) break;
    }
    compSeats.push(seats);
    compSize.push(queue.length);
    compTruncated.push(truncated);
  }

  const fastCache = new Map<string, Resolution>();
  const fullCache = new Map<string, Resolution>();

  return {
    resolve(refs: { type: string; id: string }[], includeEvidence = true): Resolution {
      if (refs.length === 0) {
        return { seat: null, confidence: 'unknown', reason: '缺少精确席位绑定', evidence: [] };
      }

      if (!includeEvidence) {
        const uniqueKeys: string[] = [];
        const seenRef = new Set<string>();
        for (const r of refs) {
          const k = entityKey(r.type, r.id);
          if (!seenRef.has(k)) {
            seenRef.add(k);
            uniqueKeys.push(k);
          }
        }
        const canonicalKey =
          uniqueKeys.length > 1 ? [...uniqueKeys].sort().join('\0') : uniqueKeys[0];
        const cached = fastCache.get(canonicalKey);
        if (cached) return cached;

        const touchedComps = new Set<number>();
        const foundSeats = new Set<SeatId>();
        let standaloneCount = 0;
        let hasTruncated = false;

        for (const k of uniqueKeys) {
          const cid = nodeComp.get(k);
          if (cid === undefined) {
            standaloneCount++;
            if (k.startsWith('seat:')) {
              const seat = k.slice(5) as SeatId;
              if (SEAT_SET.has(seat)) foundSeats.add(seat);
            }
          } else {
            if (compTruncated[cid]) {
              hasTruncated = true;
              break;
            }
            touchedComps.add(cid);
          }
        }

        if (!hasTruncated) {
          let totalVisited = standaloneCount;
          for (const cid of touchedComps) {
            totalVisited += compSize[cid];
            if (totalVisited >= MAX_RESOLVE_VISITED) break;
          }
          if (totalVisited < MAX_RESOLVE_VISITED) {
            for (const cid of touchedComps) {
              for (const seat of compSeats[cid]) {
                foundSeats.add(seat);
                if (foundSeats.size > 1) break;
              }
              if (foundSeats.size > 1) break;
            }
            let result: Resolution;
            if (foundSeats.size === 1) {
              const [seat] = foundSeats;
              result = { seat, confidence: 'exact', reason: '已验证绑定', evidence: [] };
            } else {
              result = {
                seat: null,
                confidence: 'unknown',
                reason: foundSeats.size > 1 ? '绑定冲突' : '缺少精确席位绑定',
                evidence: [],
              };
            }
            fastCache.set(canonicalKey, result);
            return result;
          }
        }

        const orderedKey = uniqueKeys.join('\0');
        const cachedFull = fullCache.get(orderedKey);
        if (cachedFull) return cachedFull;
        const resolved = bfsResolve(refs, adjacent);
        fullCache.set(orderedKey, resolved);
        return resolved;
      }

      const uniqueKeys: string[] = [];
      const seenRef = new Set<string>();
      for (const r of refs) {
        const k = entityKey(r.type, r.id);
        if (!seenRef.has(k)) {
          seenRef.add(k);
          uniqueKeys.push(k);
        }
      }
      const orderedKey = uniqueKeys.join('\0');
      const cached = fullCache.get(orderedKey);
      if (cached) return cached;
      const resolved = bfsResolve(refs, adjacent);
      fullCache.set(orderedKey, resolved);
      return resolved;
    },
  };
}

export function resolveSeat(refs: { type: string; id: string }[], links: LinkRow[], at: string): Resolution {
  return bfsResolve(refs, buildBindingAdjacency(links, at));
}

/** Exact associations only when the approved source row explicitly contains both fields. */
export function bindingsForEvents(events: EventRow[]): LinkRow[] {
  const links: LinkRow[] = [];
  for (const e of events) {
    if (e.confidence !== 'exact') continue;
    const x = e.entity_json;
    const pairs: [string, string, string, string][] = [];
    if (x.session_id && x.agy_seat) pairs.push(['session', x.session_id, 'seat', x.agy_seat]);
    if (x.bot_id && x.session_id) pairs.push(['bot', x.bot_id, 'session', x.session_id]);
    if (x.bot_id && x.agy_seat) pairs.push(['bot', x.bot_id, 'seat', x.agy_seat]);
    for (const [from_type, from_id, to_type, to_id] of pairs) {
      links.push({
        link_id: linkTupleKey({
          from_type,
          from_id,
          to_type,
          to_id,
          relation: 'binding',
          confidence: 'exact',
        }),
        from_type,
        from_id,
        to_type,
        to_id,
        relation: 'binding',
        confidence: 'exact',
        evidence_ref: e.event_id,
        valid_from: e.observed_at,
        valid_to: null,
      });
    }
  }
  return deduplicateLinks(links);
}
