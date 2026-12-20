import { SEATS, stale, type Entities, type EventRow, type JsonValue, type LinkRow, type Snapshot, type SeatView, type GraphNode, type GraphEdge, type SourceHealth, type SeatState, type SeatId } from '../../protocol';
import { createSeatResolver } from './links';
import { toStrictJsonValue } from './json-value';
const roles = ['主秘书', '协调者', 'Worker A', 'Worker B', '只读盲审 QA', '侦察与限额替补'];
const roleBySeat = new Map<SeatId, string>(SEATS.map((id, i) => [id, roles[i]]));
function status(value: unknown): SeatState {
  if (value === 'waiting' || value === 'waiting_human') return 'waiting_human';
  if (value === 'blocked') return 'blocked';
  if (value === 'working') return 'working';
  if (value === 'done') return 'done';
  if (value === 'idle') return 'idle';
  return 'unknown';
}
/** Only exact dependency edges affect layout; cycles are placed in the first column. */
export function layout(nodes: GraphNode[], edges: GraphEdge[]): GraphNode[] {
  const degree = new Map(nodes.map(n => [n.id, 0]));
  const children = new Map<string, string[]>();
  const level = new Map<string, number>();
  for (const edge of edges) {
    if (edge.kind !== 'dependency' || edge.confidence !== 'exact' || !degree.has(edge.from) || !degree.has(edge.to)) continue;
    degree.set(edge.to, degree.get(edge.to)! + 1);
    let list = children.get(edge.from);
    if (!list) {
      list = [];
      children.set(edge.from, list);
    }
    list.push(edge.to);
  }
  const queue = [...degree].filter(([, n]) => n === 0).map(([id]) => id).sort();
  let head = 0;
  while (head < queue.length) {
    const id = queue[head++];
    const nextList = children.get(id);
    if (!nextList) continue;
    const nextLevel = (level.get(id) ?? 0) + 1;
    for (const next of nextList) {
      level.set(next, Math.max(level.get(next) ?? 0, nextLevel));
      const rem = degree.get(next)! - 1;
      degree.set(next, rem);
      if (rem === 0) queue.push(next);
    }
  }
  const counts = new Map<number, number>();
  return nodes.map(n => {
    const col = level.get(n.id) ?? 0, row = counts.get(col) ?? 0;
    counts.set(col, row + 1);
    const out: GraphNode = {
      id: n.id,
      label: n.label,
      kind: n.kind,
      x: col * 250,
      y: row * 100,
    };
    if (n.seat !== undefined) out.seat = n.seat;
    if (n.status !== undefined) out.status = n.status;
    if (n.event_id !== undefined) out.event_id = n.event_id;
    if (typeof n.project_id === 'string' && n.project_id.length > 0) out.project_id = n.project_id;
    if (Array.isArray(n.project_ids)) out.project_ids = [...n.project_ids];
    return out;
  });
}
function sanitizePlainRecord<T extends object>(value: unknown): T {
  const clean = toStrictJsonValue(value);
  if (clean !== null && typeof clean === 'object' && !Array.isArray(clean)) {
    return clean as unknown as T;
  }
  return {} as T;
}
function sanitizeEventRow(e: EventRow): EventRow {
  const out: EventRow = {
    event_id: e.event_id,
    source: e.source,
    source_instance: e.source_instance,
    source_key: e.source_key,
    type: e.type,
    source_time: typeof e.source_time === 'string' ? e.source_time : null,
    observed_at: e.observed_at,
    entity_json: sanitizePlainRecord<Entities>(e.entity_json),
    payload_redacted: sanitizePlainRecord<Record<string, JsonValue>>(e.payload_redacted),
    evidence_type: e.evidence_type,
    confidence: e.confidence,
    source_version: typeof e.source_version === 'string' ? e.source_version : null,
  };
  if (typeof e.seq === 'number' && Number.isFinite(e.seq)) out.seq = e.seq;
  return out;
}
function sanitizeLinkRow(l: LinkRow): LinkRow {
  return {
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
  };
}
/** Projection is based on observed_at, not speculative source chronology. */
export function project(events: EventRow[], links: LinkRow[], sources: SourceHealth[], at: string, version = 0): Snapshot {
  const filtered = events.filter(e => {
    if (e.observed_at <= at) return true;
    if (e.type === 'gap' && typeof e.payload_redacted.from === 'string' && Number.isFinite(Date.parse(e.payload_redacted.from))) {
      return e.payload_redacted.from <= at;
    }
    return false;
  }).sort((a, b) => (a.observed_at < b.observed_at ? -1 : a.observed_at > b.observed_at ? 1 : (a.seq ?? 0) - (b.seq ?? 0)));
  const seats: SeatView[] = SEATS.map((id,i) => ({id,role:roles[i],state:'unknown',needs_you:null,sessions:null,qa_round:null,qa_applicable:id==='qa',usage_tokens:null,quota_fraction:null}));
  type Aggregate = {sessions:Map<string,SeatState>; needs:Set<string>; states:Map<string,SeatState>; lastAt:string; source:string};
  const assigned = new Map<string, Aggregate>();
  const latestUsage = new Map<string,{seat:string;tokens:number}>();
  const nodes = new Map<string, GraphNode>(), edges: GraphEdge[] = [];
  const unlinked: {event_id:string;reason:string}[] = [];
  const itemIndex = new Map<string, Set<string>>();
  const seatProjectIds = new Map<SeatId, Set<string>>();
  const seatResolver = createSeatResolver(links, at);
  const atMs = Date.parse(at);
  const sourcesById = new Map(sources.map(s => [s.id, s]));
  for (const e of filtered) {
    const ent = e.entity_json;
    const refs: {type:string;id:string}[] = [];
    if (ent.bot_id) refs.push({type:'bot',id:ent.bot_id});
    if (ent.session_id) refs.push({type:'session',id:ent.session_id});
    if (ent.agy_seat) refs.push({type:'seat',id:ent.agy_seat});
    const resolution = e.confidence === 'exact' ? seatResolver.resolve(refs, false) : {seat:null,confidence:'unknown' as const,reason:'事件并非精确证据',evidence:[]};
    if (!resolution.seat && e.type !== 'gap') unlinked.push({event_id:e.event_id,reason:resolution.reason});
    if (resolution.seat) {
      let a = assigned.get(resolution.seat);
      if (!a) {
        a = {sessions:new Map(),needs:new Set(),states:new Map(),lastAt:e.observed_at,source:e.source_instance};
        assigned.set(resolution.seat, a);
      }
      const state = status(e.payload_redacted.state), item = ent.item_id ?? ent.session_id ?? e.source_key;
      if (ent.session_id && (state!=='unknown' || !a.sessions.has(ent.session_id))) a.sessions.set(ent.session_id,state);
      if (state !== 'unknown') {a.states.set(item,state); a.lastAt=e.observed_at; a.source=e.source_instance;}
      if (e.type === 'needs_you' || state === 'waiting_human') a.needs.add(item);
      else if (state !== 'unknown') a.needs.delete(item);
      if (resolution.seat === 'qa' && e.type === 'qa_reject') {
        const round = e.payload_redacted.round;
        if (round === 1 || round === 2 || round === '1' || round === '2') seats[4].qa_round = Number(round);
      }
      if (e.type === 'usage') {
        const n=e.payload_redacted.input_tokens, o=e.payload_redacted.output_tokens;
        const nVal = typeof n === 'number' && Number.isFinite(n) ? n : null;
        const oVal = typeof o === 'number' && Number.isFinite(o) ? o : null;
        if (nVal !== null || oVal !== null) {
          const sum = (nVal ?? 0) + (oVal ?? 0);
          if (Number.isFinite(sum)) latestUsage.set(`${e.source_instance}:${e.source_key}`,{seat:resolution.seat,tokens:sum});
        }
      }
      let projSet = seatProjectIds.get(resolution.seat);
      if (!projSet) {
        projSet = new Set<string>();
        seatProjectIds.set(resolution.seat, projSet);
      }
      if (ent.project_id) projSet.add(ent.project_id);
      const id=`seat:${resolution.seat}`;
      nodes.set(id,{id,label:`${resolution.seat} · ${roleBySeat.get(resolution.seat) ?? ''}`,kind:'seat',seat:resolution.seat,x:0,y:0,event_id:e.event_id,project_ids:[]});
    }
    if (ent.project_id) {
      const id=`project:${ent.project_id}`;
      nodes.set(id,{id,label:`项目 ${ent.project_id}`,kind:'project',project_id:ent.project_id,x:0,y:0,event_id:e.event_id});
    }
    const item=ent.task_id ?? ent.item_id ?? ent.session_id;
    if (item) {
      const type=ent.task_id?'task':ent.item_id?'item':'session';
      const id=`item:${encodeURIComponent(ent.project_id??'_')}:${type}:${item}`;
      nodes.set(id,{
        id,
        label:`${ent.task_id?'任务':ent.item_id?'单据':'会话'} ${item}`,
        kind:type==='session'?'session':'task',
        ...(typeof ent.project_id === 'string' && ent.project_id.length > 0 ? { project_id: ent.project_id } : {}),
        x:0,
        y:0,
        event_id:e.event_id,
      });
      const key=`${type}:${item}`;
      let choices=itemIndex.get(key);
      if (!choices) {
        choices=new Set<string>();
        itemIndex.set(key,choices);
      }
      choices.add(id);
    }
  }
  for (const [seatId, projSet] of seatProjectIds) {
    const node = nodes.get(`seat:${seatId}`);
    if (node) node.project_ids = [...projSet];
  }
  for (const seat of seats) {
    const a=assigned.get(seat.id); if (!a) continue;
    seat.sessions=[...a.sessions.values()].includes('unknown')?null:[...a.sessions.values()].filter(s=>['working','waiting_human','blocked'].includes(s)).length; seat.needs_you=a.needs.size||a.states.size?a.needs.size:null;
    const tokens=[...latestUsage.values()].filter(u=>u.seat===seat.id);
    const totalTokens = tokens.length?tokens.reduce((sum,u)=>sum+u.tokens,0):null;
    seat.usage_tokens = totalTokens !== null && Number.isFinite(totalTokens) ? totalTokens : null;
    const states=[...a.states.values()];
    const health=sourcesById.get(a.source);
    const error=health && ['incompatible','degraded'].includes(health.state) && (!health.last_success_at || health.last_success_at<=at);
    const suspected=states.includes('working') && health?.state==='ok' && !stale(health.last_success_at,health.poll_ms,atMs) && atMs-Date.parse(a.lastAt)>300_000;
    seat.state=a.needs.size?'waiting_human':error?'source_error':suspected?'suspected_stall':states.includes('blocked')?'blocked':states.includes('working')?'working':states.includes('done')?'done':states.includes('idle')?'idle':'unknown';
  }
  const active=links.filter(l=>l.valid_from<=at&&(!l.valid_to||l.valid_to>at));
  const idFor=(type:string,id:string):string|null=>{
    if(type==='project')return `project:${id}`;
    if(type==='seat')return `seat:${id}`;
    const choices=itemIndex.get(`${type}:${id}`);
    return choices?.size===1?[...choices][0]:null;
  };
  for (const l of active) {
    if (l.relation!=='dependency'&&l.relation!=='message') continue;
    const from=idFor(l.from_type,l.from_id),to=idFor(l.to_type,l.to_id);
    if (!from||!to||!nodes.has(from)||!nodes.has(to)) {if(l.evidence_ref)unlinked.push({event_id:l.evidence_ref,reason:'关系端点缺失或跨项目存在歧义'});continue;}
    edges.push({id:l.link_id,from,to,kind:l.confidence==='exact'?l.relation:'inferred',confidence:l.confidence,evidence_ref:typeof l.evidence_ref==='string'?l.evidence_ref:null});
  }
  const health: SourceHealth[] = sources.map(s => {
    const pollMs = typeof s.poll_ms === 'number' && Number.isFinite(s.poll_ms) ? s.poll_ms : 0;
    const lastSuccessAt = typeof s.last_success_at === 'string' ? s.last_success_at : null;
    return {
      id: s.id,
      last_success_at: lastSuccessAt,
      poll_ms: pollMs,
      state: s.state,
      message: s.message,
      stale: stale(lastSuccessAt, pollMs, atMs),
    };
  });
  const safeVersion = typeof version === 'number' && Number.isFinite(version) ? version : 0;
  return {
    version: safeVersion,
    generated_at: at,
    mode: 'live',
    seats,
    nodes: layout([...nodes.values()], edges),
    edges,
    events: filtered.map(sanitizeEventRow),
    sources: health,
    links: links.map(sanitizeLinkRow),
    unlinked,
  };
}
