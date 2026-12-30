export const SEATS = ['assistant','coordinator','worker-a','worker-b','qa','scout'] as const;
export type SeatId = typeof SEATS[number];
export type Confidence = 'exact'|'inferred'|'unknown';
export type EvidenceType = 'observed_event'|'observed_snapshot'|'derived_delta'|'heuristic'|'gap';
export type SeatState = 'working'|'waiting_human'|'source_error'|'suspected_stall'|'blocked'|'done'|'idle'|'unknown';
export type TimelineKind = 'assignment'|'handoff'|'decision'|'qa_feedback'|'blocked'|'completed'|'gap'|'other';
export type JsonValue = null|boolean|number|string|JsonValue[]|{[key:string]:JsonValue};
export interface Entities { project_id?: string; bot_id?: string; session_id?: string; item_id?: string; task_id?: string; dispatch_id?: string; agy_seat?: SeatId; }
export interface EventRow { seq?: number; event_id:string; source:string; source_instance:string; source_key:string; type:string; source_time:string|null; observed_at:string; entity_json:Entities; payload_redacted:Record<string,JsonValue>; evidence_type:EvidenceType; confidence:Confidence; source_version:string|null; event_kind?:TimelineKind; event_label?:string|null; task_title?:string|null; summary?:string|null; project_name?:string|null; }
export interface LinkRow { link_id:string; from_type:string; from_id:string; to_type:string; to_id:string; relation:'dependency'|'message'|'binding'|'other'; evidence_ref:string|null; confidence:Confidence; valid_from:string; valid_to:string|null; }
export interface CheckpointRow { source_instance:string; generation:number; cursor_json:Record<string,JsonValue>; last_state_hash:string|null; last_success_at:string|null; last_error_code:string|null; open_gap_since:string|null; gap_reason:string|null; }
export interface SourceHealth { id:string; last_success_at:string|null; poll_ms:number; state:'ok'|'degraded'|'incompatible'|'disabled'|'unknown'; message:string; stale?:boolean; }
export interface UsageToday { window_date:string; timezone:string; requests:number; model:string|null; input_tokens:number|null; output_tokens:number|null; cache_read_tokens:number|null; cache_hit_rate:number|null; ttft_ms:number|null; speed_tps:number|null; quota_fraction:null; }
/** Optional vitality fields (`live_active_sessions`, `state_started_at`, `live_status_source`) omit unset keys so strict `JsonValue` IPC never sees own `undefined` properties. */
export interface SeatView { id:SeatId; role:string; state:SeatState; needs_you:number|null; sessions:number|null; qa_round:number|null; qa_applicable:boolean; usage_tokens:number|null; quota_fraction:number|null; project_name?:string|null; task_title?:string|null; summary?:string|null; usage_today?:UsageToday|null; live_active_sessions?:number; state_started_at?:string|null; live_status_source?:'live_agents'|'host_event'|'historical'|null; }
export interface GraphNode { id:string; label:string; kind:'seat'|'project'|'task'|'session'; seat?:SeatId; status?:SeatState; event_id?:string; project_id?:string; project_ids?:string[]; x:number; y:number; project_name?:string|null; task_title?:string|null; summary?:string|null; }
export interface GraphEdge { id:string; from:string; to:string; kind:'dependency'|'message'|'inferred'; confidence:Confidence; evidence_ref:string|null; }
export interface GapPayload { from?:string|null; to?:string|null; reason:string; first_seq?:number|null; last_seq?:number|null; }
/** `activity_buckets` holds compact non-negative integer event/telemetry counts across recent time buckets; omit when unset for strict `JsonValue` IPC. */
export interface Snapshot { version:number; generated_at:string; mode:'live'|'mock'; seats:SeatView[]; nodes:GraphNode[]; edges:GraphEdge[]; events:EventRow[]; sources:SourceHealth[]; links?:LinkRow[]; unlinked?:{event_id:string;reason:string}[]; open_gaps?:GapPayload[]; next_cursor?:string|null; has_more?:boolean; reset_required?:boolean; activity_buckets?:number[]; }
/** Pagination fields use snake_case (`after_seq`, `next_cursor`, `has_more`, `reset_required`) to match existing protocol fields. */
export interface SnapshotRequest { project_id?:string; cursor?:string|null; after_seq?:number; limit?:number; }
/** Request payload for cursor/sequence-based event pagination (`events.page`). */
export interface EventsPageRequest { project_id?:string; cursor?:string|null; after_seq?:number; limit?:number; }
/** Response payload for cursor/sequence-based event pagination (`events.page`). */
export interface EventsPageResponse { events:EventRow[]; next_cursor:string|null; last_seq?:number|null; has_more:boolean; reset_required:boolean; }
export interface HeartbeatRequest { view:'editor'|'panel'; active_task:boolean; }
export interface OpenResult { opened:boolean; reason:string; }
export interface BotJumpRequest { seat:SeatId; session_id?:string|null; bot_id?:string|null; }
export interface BotJumpResult { ok:boolean; seat:SeatId; bot_name:string|null; chat_id:string|null; reason:string; code?:string; }
export interface BotSendRequest { seat:SeatId; message:string; session_id?:string|null; bot_id?:string|null; item_id?:string|null; }
export interface BotSendResult { ok:boolean; seat:SeatId; bot_name:string|null; reason:string; code?:string; fallback_chat_id?:string|null; }
export interface IpcRequests { 'snapshot.get': {input:SnapshotRequest; output:Snapshot}; 'events.page': {input:EventsPageRequest; output:EventsPageResponse}; 'ui.heartbeat':{input:HeartbeatRequest; output:{ok:true}}; 'cockpit.open':{input:Record<string,never>;output:OpenResult}; 'bot.jump':{input:BotJumpRequest; output:BotJumpResult}; 'bot.send':{input:BotSendRequest; output:BotSendResult}; }
export interface IpcPushes { 'snapshot.changed': {version:number}; }
export const SNAPSHOT_LIMIT_BYTES=512*1024;
export function stale(lastSuccess:string|null, pollMs:number, now=Date.now()):boolean { if(!lastSuccess || !Number.isFinite(Date.parse(lastSuccess))) return true; return now-Date.parse(lastSuccess)>Math.max(pollMs*3, 15_000); }
export function assertSnapshotSize(snapshot:Snapshot):Snapshot { const size=new TextEncoder().encode(JSON.stringify(snapshot)).byteLength; if(size>SNAPSHOT_LIMIT_BYTES) throw Object.assign(new Error('快照超过 512 KiB，请缩小项目范围'),{code:'snapshot_too_large',size}); return snapshot; }
