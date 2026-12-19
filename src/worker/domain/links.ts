import type { Confidence, LinkRow, SeatId, EventRow } from '../../protocol';
import { SEATS } from '../../protocol';
export interface Resolution { seat:SeatId|null; confidence:Confidence; reason:string; evidence:string[]; }
const key=(type:string,id:string)=>`${type}:${id}`;
export function resolveSeat(refs:{type:string;id:string}[], links:LinkRow[], at:string):Resolution {
  const adjacent=new Map<string,{key:string;evidence:string}[]>();
  for(const l of links) {
    if(l.confidence!=='exact'||l.relation!=='binding'||!l.evidence_ref||l.valid_from>at||(l.valid_to&&l.valid_to<=at))continue;
    // Accounts/Keychain/OAuth are never identity edges: distinct seats may share one.
    if ([l.from_type, l.to_type].some(t => /(?:account|keychain|credential|oauth|auth)/i.test(t))) continue;
    const a=key(l.from_type,l.from_id),b=key(l.to_type,l.to_id);
    for(const [x,y] of [[a,b],[b,a]]) {const v=adjacent.get(x)??[];v.push({key:y,evidence:l.evidence_ref});adjacent.set(x,v);}
  }
  const queue=refs.map(r=>({key:key(r.type,r.id),evidence:[] as string[]}));const seen=new Set<string>();const found=new Map<SeatId,string[]>();
  while(queue.length && seen.size<2000) {
    const item=queue.shift()!;if(seen.has(item.key))continue;seen.add(item.key);
    if(item.key.startsWith('seat:')){const seat=item.key.slice(5) as SeatId;if((SEATS as readonly string[]).includes(seat))found.set(seat,item.evidence);}
    for(const next of adjacent.get(item.key)??[])queue.push({key:next.key,evidence:[...item.evidence,next.evidence]});
  }
  if(found.size===1){const [seat,evidence]=[...found][0];return {seat,confidence:'exact',reason:'已验证绑定',evidence};}
  return {seat:null,confidence:'unknown',reason:found.size>1?'绑定冲突':'缺少精确席位绑定',evidence:[]};
}

/** Exact associations only when the approved source row explicitly contains both fields. */
export function bindingsForEvents(events:EventRow[]):LinkRow[] {
 const links:LinkRow[]=[];
 for(const e of events) {
  if(e.confidence!=='exact') continue;
  const x=e.entity_json;
  const pairs:[string,string,string,string][]=[];
  if(x.session_id&&x.agy_seat) pairs.push(['session',x.session_id,'seat',x.agy_seat]);
  if(x.bot_id&&x.session_id) pairs.push(['bot',x.bot_id,'session',x.session_id]);
  if(x.bot_id&&x.agy_seat) pairs.push(['bot',x.bot_id,'seat',x.agy_seat]);
  for(const [from_type,from_id,to_type,to_id] of pairs) links.push({link_id:`binding:${e.event_id}:${from_type}:${to_type}`,from_type,from_id,to_type,to_id,relation:'binding',confidence:'exact',evidence_ref:e.event_id,valid_from:e.observed_at,valid_to:null});
 }
 return links;
}
