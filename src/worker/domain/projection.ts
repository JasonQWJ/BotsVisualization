import { SEATS, stale, type EventRow, type LinkRow, type Snapshot, type SeatView, type GraphNode, type GraphEdge, type SourceHealth, type SeatState } from '../../protocol';
import { resolveSeat } from './links';
const roles = ['主秘书', '协调者', 'Worker A', 'Worker B', '只读盲审 QA', '侦察与限额替补'];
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
    children.set(edge.from, [...(children.get(edge.from) ?? []), edge.to]);
  }
  const queue = [...degree].filter(([, n]) => n === 0).map(([id]) => id).sort();
  while (queue.length) {
    const id = queue.shift()!;
    for (const next of children.get(id) ?? []) {
      level.set(next, Math.max(level.get(next) ?? 0, (level.get(id) ?? 0) + 1));
      degree.set(next, degree.get(next)! - 1);
      if (!degree.get(next)) queue.push(next);
    }
  }
  const counts = new Map<number, number>();
  return nodes.map(n => {
    const col = level.get(n.id) ?? 0, row = counts.get(col) ?? 0;
    counts.set(col, row + 1);
    return {...n, x: col * 250, y: row * 100};
  });
}
/** Projection is based on observed_at, not speculative source chronology. */
export function project(events: EventRow[], links: LinkRow[], sources: SourceHealth[], at: string, version = 0): Snapshot {
  const filtered = events.filter(e => {
    if (e.observed_at <= at) return true;
    if (e.type === 'gap' && typeof e.payload_redacted.from === 'string' && Number.isFinite(Date.parse(e.payload_redacted.from))) {
      return e.payload_redacted.from <= at;
    }
    return false;
  }).sort((a,b) => a.observed_at.localeCompare(b.observed_at) || (a.seq ?? 0) - (b.seq ?? 0));
  const seats: SeatView[] = SEATS.map((id,i) => ({id,role:roles[i],state:'unknown',needs_you:null,sessions:null,qa_round:null,qa_applicable:id==='qa',usage_tokens:null,quota_fraction:null}));
  type Aggregate = {sessions:Map<string,SeatState>; needs:Set<string>; states:Map<string,SeatState>; lastAt:string; source:string};
  const assigned = new Map<string, Aggregate>();
  const latestUsage = new Map<string,{seat:string;tokens:number}>();
  const nodes = new Map<string, GraphNode>(), edges: GraphEdge[] = [];
  const unlinked: {event_id:string;reason:string}[] = [];
  const itemIndex = new Map<string, Set<string>>();
  for (const e of filtered) {
    const ent = e.entity_json;
    const refs = [...(ent.bot_id ? [{type:'bot',id:ent.bot_id}] : []), ...(ent.session_id ? [{type:'session',id:ent.session_id}] : []), ...(ent.agy_seat ? [{type:'seat',id:ent.agy_seat}] : [])];
    const resolution = e.confidence === 'exact' ? resolveSeat(refs, links, at) : {seat:null,confidence:'unknown' as const,reason:'事件并非精确证据',evidence:[]};
    if (!resolution.seat && e.type !== 'gap') unlinked.push({event_id:e.event_id,reason:resolution.reason});
    if (resolution.seat) {
      const a = assigned.get(resolution.seat) ?? {sessions:new Map(),needs:new Set(),states:new Map(),lastAt:e.observed_at,source:e.source_instance};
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
        if (typeof n === 'number' || typeof o === 'number') latestUsage.set(`${e.source_instance}:${e.source_key}`,{seat:resolution.seat,tokens:(typeof n==='number'?n:0)+(typeof o==='number'?o:0)});
      }
      assigned.set(resolution.seat,a);
      const id=`seat:${resolution.seat}`;
      const prior=nodes.get(id);
      const project_ids=[...new Set([...(prior?.project_ids??[]),...(ent.project_id?[ent.project_id]:[])])];
      nodes.set(id,{id,label:`${resolution.seat} · ${seats.find(s=>s.id===resolution.seat)!.role}`,kind:'seat',seat:resolution.seat,x:0,y:0,event_id:e.event_id,project_ids});
    }
    if (ent.project_id) {
      const id=`project:${ent.project_id}`;
      nodes.set(id,{id,label:`项目 ${ent.project_id}`,kind:'project',project_id:ent.project_id,x:0,y:0,event_id:e.event_id});
    }
    const item=ent.task_id ?? ent.item_id ?? ent.session_id;
    if (item) {
      const type=ent.task_id?'task':ent.item_id?'item':'session';
      const id=`item:${encodeURIComponent(ent.project_id??'_')}:${type}:${item}`;
      nodes.set(id,{id,label:`${ent.task_id?'任务':ent.item_id?'单据':'会话'} ${item}`,kind:type==='session'?'session':'task',project_id:ent.project_id,x:0,y:0,event_id:e.event_id});
      const key=`${type}:${item}`;const choices=itemIndex.get(key)??new Set<string>();choices.add(id);itemIndex.set(key,choices);
    }
  }
  for (const seat of seats) {
    const a=assigned.get(seat.id); if (!a) continue;
    seat.sessions=[...a.sessions.values()].includes('unknown')?null:[...a.sessions.values()].filter(s=>['working','waiting_human','blocked'].includes(s)).length; seat.needs_you=a.needs.size||a.states.size?a.needs.size:null;
    const tokens=[...latestUsage.values()].filter(u=>u.seat===seat.id);
    seat.usage_tokens=tokens.length?tokens.reduce((sum,u)=>sum+u.tokens,0):null;
    const states=[...a.states.values()];
    const health=sources.find(s=>s.id===a.source);
    const error=health && ['incompatible','degraded'].includes(health.state) && (!health.last_success_at || health.last_success_at<=at);
    const suspected=states.includes('working') && health?.state==='ok' && !stale(health.last_success_at,health.poll_ms,Date.parse(at)) && Date.parse(at)-Date.parse(a.lastAt)>300_000;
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
    edges.push({id:l.link_id,from,to,kind:l.confidence==='exact'?l.relation:'inferred',confidence:l.confidence,evidence_ref:l.evidence_ref});
  }
  const health=sources.map(s=>({...s,stale:stale(s.last_success_at,s.poll_ms,Date.parse(at))}));
  return {version,generated_at:at,mode:'live',seats,nodes:layout([...nodes.values()],edges),edges,events:filtered,sources:health,links,unlinked};
}
