import {createServer} from 'node:http';
import {existsSync} from 'node:fs';
import {readFile, readdir} from 'node:fs/promises';
import {resolve,extname,sep,join} from 'node:path';
import {chromium} from 'playwright';
import assert from 'node:assert/strict';

const types={'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'};

const NOISE_PATTERNS=[
  ['UUID',/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i],
  ['ws- token',/\bws-[0-9a-z_-]{4,}\b/i],
  ['SHA-256/long hex hash',/\b[0-9a-f]{24,64}\b/i],
  ['protocol field name',/\b(?:seq|source_key|source_version)\b/i],
  ['other-event brick',/其他事件/],
  ['local path leak',/(?:file:\/\/|\/Users\/|\/home\/|[A-Za-z]:\\)/i],
  ['fabricated/raw missing value',/(?:NaN|undefined|null)/],
  ['fabricated quota line',/额度占比|额度\s*\d+%/],
];

function assertZeroNoise(text, label){
  for(const [name,re] of NOISE_PATTERNS){
    const match=text.match(re);
    assert.ok(!match,`${label} leaked ${name}: ${match?.[0]}`);
  }
}

async function startStaticServer(rootDir){
  const root=resolve(rootDir);
  const server=createServer(async(req,res)=>{
    try {
      const p=resolve(root,'.'+decodeURIComponent(new URL(req.url,'http://127.0.0.1').pathname));
      if(!p.startsWith(root+sep))throw Error('denied');
      const bytes=await readFile(p);
      res.writeHead(200,{'content-type':types[extname(p)]||'application/octet-stream'});
      res.end(bytes);
    } catch {res.writeHead(404);res.end();}
  });
  await new Promise(done=>server.listen(0,'127.0.0.1',done));
  return {server,port:server.address().port};
}

function buildRichSnapshot(){
  const t0=Date.parse('2026-12-20T02:00:00.000Z');
  const min=60_000;
  const iso=offsetMin=>new Date(t0+offsetMin*min).toISOString();
  const baseEv=(seq,event_id,type,offsetMin,entity_json,payload_redacted,extra={})=>({
    seq,
    event_id,
    source:extra.source??'orchestration',
    source_instance:extra.source_instance??'src-ok',
    source_key:extra.source_key??`sk-${event_id}`,
    type,
    source_time:extra.source_time===undefined?iso(offsetMin):extra.source_time,
    observed_at:iso(offsetMin),
    entity_json,
    payload_redacted,
    evidence_type:extra.evidence_type??(type==='gap'?'gap':'observed_snapshot'),
    confidence:extra.confidence??(type==='gap'?'unknown':'exact'),
    source_version:extra.source_version??'v2-rich',
    ...(extra.event_kind!==undefined?{event_kind:extra.event_kind}:{}),
    ...(extra.event_label!==undefined?{event_label:extra.event_label}:{}),
    ...(extra.task_title!==undefined?{task_title:extra.task_title}:{}),
    ...(extra.summary!==undefined?{summary:extra.summary}:{}),
    ...(extra.project_name!==undefined?{project_name:extra.project_name}:{}),
  });

  const events=[
    baseEv(10,'rich-gap-ret','gap',0,{},{from:iso(-30),to:iso(0),reason:'retention_trim',first_seq:1,last_seq:9},{source:'observer',source_instance:'src-stale',source_time:null,event_kind:'gap',event_label:'采集覆盖缺口'}),
    baseEv(11,'rich-need-1','needs_you',2,{project_id:'proj-alpha',bot_id:'bot-asst',session_id:'s-asst',item_id:'item-1'},{state:'waiting_human'},{source:'bot_items',event_kind:'decision',event_label:'等待你的决定',task_title:'确认发布范围与验收口径',summary:'需要你确认本次只更新测试与文档领地',project_name:'协作观察台'}),
    baseEv(12,'rich-disp-wa-1','dispatch',5,{project_id:'proj-alpha',bot_id:'bot-wa',session_id:'s-wa-1',task_id:'task-a1'},{state:'working'},{event_kind:'assignment',event_label:'分派任务',task_title:'实现看板全景与抽屉视图',summary:'正在推进三栏协作全景与抽屉概览页',project_name:'协作观察台'}),
    baseEv(13,'rich-disp-wa-2','dispatch',8,{project_id:'proj-beta',bot_id:'bot-wa',session_id:'s-wa-2',task_id:'task-b1'},{state:'working'},{event_kind:'assignment',event_label:'分派任务',task_title:'补齐网关重试指标采集',summary:'同步第二个并行项目的回归验证',project_name:'接口网关'}),
    baseEv(14,'rich-gap-short','gap',12,{},{from:iso(10),to:iso(14),reason:'transient_pause'},{source:'observer',source_instance:'src-degraded',source_time:null,event_kind:'gap',event_label:'采集覆盖缺口'}),
    baseEv(15,'rich-handoff-1','handoff',16,{project_id:'proj-alpha',bot_id:'bot-wa',session_id:'s-wa-1',task_id:'task-a1'},{state:'done',outcome:'answered'},{event_kind:'handoff',event_label:'交接已回复',task_title:'交接 UI 重构结果等待复核',summary:'已完成主视图与侧栏联调并提交复核',project_name:'协作观察台'}),
    baseEv(16,'rich-other-1','state_observed',18,{project_id:'proj-alpha',bot_id:'bot-scout',session_id:'s-scout'},{state:'idle'},{event_kind:'other'}),
    baseEv(17,'rich-qa-1','qa_reject',22,{project_id:'proj-alpha',bot_id:'bot-qa',session_id:'s-qa',task_id:'task-a1'},{round:1,state:'working'},{source:'qa',event_kind:'qa_feedback',event_label:'QA 反馈 1/2',task_title:'独立盲审首轮验收',summary:'发现窄栏缺口标签待隐藏，已反馈修复',project_name:'协作观察台'}),
    baseEv(18,'rich-block-wb','state_observed',25,{project_id:'proj-beta',bot_id:'bot-wb',session_id:'s-wb',task_id:'task-b2'},{state:'blocked'},{event_kind:'blocked',event_label:'任务受阻',task_title:'补齐网关重试指标采集',summary:'等待上游测试环境恢复',project_name:'接口网关'}),
    baseEv(19,'rich-inf-1','state_observed',27,{project_id:'proj-beta',task_id:'task-inf'},{state:'working'},{confidence:'inferred',evidence_type:'heuristic',event_kind:'other'}),
    baseEv(20,'rich-gap-long','gap',150,{},{from:iso(30),to:iso(150),reason:'collector_unobserved'},{source:'observer',source_instance:'src-degraded',source_time:null,event_kind:'gap',event_label:'采集覆盖缺口'}),
    baseEv(21,'rich-done-1','done',180,{project_id:'proj-alpha',bot_id:'bot-qa',session_id:'s-qa',task_id:'task-a1'},{state:'done'},{event_kind:'completed',event_label:'任务完成',task_title:'完成回归核验与抽屉验收',summary:'主流程与窄屏零溢出检查通过',project_name:'协作观察台'}),
  ];

  const page2Event=baseEv(22,'rich-page2-ev','done',180,{project_id:'proj-beta',bot_id:'bot-wb',session_id:'s-wb',task_id:'task-b2'},{state:'done'},{event_kind:'completed',event_label:'分页补齐完成',task_title:'增量加载里程碑验证',summary:'通过分页接口补齐的新增里程碑',project_name:'接口网关'});

  const links=[
    {link_id:'l-asst',from_type:'bot',from_id:'bot-asst',to_type:'seat',to_id:'assistant',relation:'binding',evidence_ref:'rich-need-1',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'l-coord-wa',from_type:'seat',from_id:'coordinator',to_type:'seat',to_id:'worker-a',relation:'dependency',evidence_ref:'rich-disp-wa-1',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'l-asst-coord',from_type:'seat',from_id:'assistant',to_type:'seat',to_id:'coordinator',relation:'message',evidence_ref:'rich-need-1',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'l-wa-qa',from_type:'seat',from_id:'worker-a',to_type:'seat',to_id:'qa',relation:'message',evidence_ref:'rich-handoff-1',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'l-wb-scout-inf',from_type:'seat',from_id:'worker-b',to_type:'seat',to_id:'scout',relation:'dependency',evidence_ref:null,confidence:'inferred',valid_from:iso(27),valid_to:null},
    {link_id:'l-wa-bot',from_type:'bot',from_id:'bot-wa',to_type:'seat',to_id:'worker-a',relation:'binding',evidence_ref:'rich-disp-wa-1',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'l-wb-bot',from_type:'bot',from_id:'bot-wb',to_type:'seat',to_id:'worker-b',relation:'binding',evidence_ref:'rich-done-1',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'l-qa-bot',from_type:'bot',from_id:'bot-qa',to_type:'seat',to_id:'qa',relation:'binding',evidence_ref:'rich-qa-1',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'l-scout-bot',from_type:'bot',from_id:'bot-scout',to_type:'seat',to_id:'scout',relation:'binding',evidence_ref:'rich-other-1',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'l-acct',from_type:'account',from_id:'shared-acct',to_type:'bot',to_id:'bot-wa',relation:'binding',evidence_ref:'rich-disp-wa-1',confidence:'exact',valid_from:iso(-60),valid_to:null},
  ];

  const sources=[
    {id:'src-ok',last_success_at:iso(180),poll_ms:2000,state:'ok',message:'正常',stale:false},
    {id:'src-degraded',last_success_at:iso(12),poll_ms:2000,state:'degraded',message:'容量保护中',stale:false},
    {id:'src-stale',last_success_at:iso(0),poll_ms:2000,state:'ok',message:'等待更新',stale:true},
    {id:'src-incompatible',last_success_at:null,poll_ms:2000,state:'incompatible',message:'schema 指纹不匹配',stale:false},
  ];

  const seats=[
    {id:'assistant',role:'主秘书',state:'waiting_human',needs_you:1,sessions:1,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null,project_name:'协作观察台',task_title:'确认发布范围与验收口径',summary:'需要你确认本次只更新测试与文档领地'},
    {id:'coordinator',role:'协调者',state:'working',needs_you:0,sessions:1,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null,project_name:'协作观察台',task_title:'拆分并行任务与盯盘',summary:'正在协调主视图与回归测试进度'},
    {
      id:'worker-a',role:'Worker A',state:'working',needs_you:0,sessions:2,qa_round:null,qa_applicable:false,usage_tokens:21600,quota_fraction:null,
      project_name:'协作观察台',task_title:'实现看板全景与抽屉视图',summary:'正在推进三栏协作全景与抽屉概览页',
      usage_today:{window_date:'2026-12-20',timezone:'Asia/Shanghai',requests:12,model:'claude-sonnet-4.5',input_tokens:18400,output_tokens:3200,cache_read_tokens:42000,cache_hit_rate:0.7,ttft_ms:420,speed_tps:68,quota_fraction:null},
    },
    {id:'worker-b',role:'Worker B',state:'blocked',needs_you:0,sessions:null,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null,project_name:'接口网关',task_title:'补齐网关重试指标采集',summary:'等待上游测试环境恢复'},
    {id:'qa',role:'只读盲审 QA',state:'done',needs_you:0,sessions:0,qa_round:1,qa_applicable:true,usage_tokens:null,quota_fraction:null,project_name:'协作观察台',task_title:'完成回归核验与抽屉验收',summary:'首轮发现已反馈，复核通过'},
    {id:'scout',role:'侦察与限额替补',state:'idle',needs_you:0,sessions:null,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null,task_title:'当前无进行中任务'},
  ];

  return {
    snapshot:{
      version:5,
      generated_at:iso(180),
      mode:'live',
      seats,
      nodes:[],
      edges:[],
      events,
      sources,
      links,
      unlinked:[{event_id:'rich-inf-1',reason:'缺少精确席位绑定'}],
      next_cursor:'cur-rich-1',
      has_more:true,
      reset_required:false,
    },
    page2Event,
    t0,
    min,
  };
}

function buildLegacyNoisySnapshot(){
  const t0=Date.parse('2026-12-20T04:00:00.000Z');
  const min=60_000;
  const iso=offsetMin=>new Date(t0+offsetMin*min).toISOString();
  const fakeSha='a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef0';
  const fakeUuid='123e4567-e89b-12d3-a456-426614174000';
  const fakeWs='ws-9876543210ab';

  const events=[
    {
      seq:1,
      event_id:`legacy-${fakeUuid}`,
      source:'orchestration',
      source_instance:'src-legacy',
      source_key:`source_key_${fakeSha}`,
      type:'dispatch',
      source_time:iso(0),
      observed_at:iso(0),
      entity_json:{project_id:fakeWs,bot_id:`bot-${fakeUuid}`,session_id:`sess-${fakeUuid}`,task_id:`task-${fakeSha}`},
      payload_redacted:{state:'working',workspace_id:fakeWs,seq:1,source_key:fakeSha,source_version:'legacy-v1'},
      evidence_type:'observed_snapshot',
      confidence:'exact',
      source_version:`source_version_${fakeSha}`,
    },
    {
      seq:2,
      event_id:`legacy-other-${fakeSha.slice(0,16)}`,
      source:'orchestration',
      source_instance:'src-legacy',
      source_key:`sk-other-${fakeSha}`,
      type:'state_observed',
      source_time:iso(10),
      observed_at:iso(10),
      entity_json:{project_id:fakeWs,bot_id:`bot-${fakeUuid}`,session_id:`sess-${fakeUuid}`},
      payload_redacted:{state:'working',note:`file:///Users/alice/secret.md seq=2 source_key=${fakeSha}`},
      evidence_type:'observed_snapshot',
      confidence:'exact',
      source_version:'legacy-v1',
    },
  ];
  const links=[
    {link_id:'l-leg-1',from_type:'bot',from_id:`bot-${fakeUuid}`,to_type:'seat',to_id:'worker-a',relation:'binding',evidence_ref:events[0].event_id,confidence:'exact',valid_from:iso(-60),valid_to:null},
  ];
  const nodes=[
    {id:`project:${fakeWs}`,label:`项目 ${fakeWs}`,kind:'project',project_id:fakeWs,x:0,y:0,event_id:events[0].event_id},
    {id:`item:${fakeWs}:task:task-${fakeSha}`,label:`任务 task-${fakeSha}`,kind:'task',project_id:fakeWs,x:100,y:0,event_id:events[0].event_id},
  ];
  const seats=[
    {id:'assistant',role:'主秘书',state:'unknown',needs_you:null,sessions:null,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null},
    {id:'coordinator',role:'协调者',state:'idle',needs_you:0,sessions:null,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null},
    {id:'worker-a',role:'Worker A',state:'working',needs_you:0,sessions:null,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null},
    {id:'worker-b',role:'Worker B',state:'unknown',needs_you:null,sessions:null,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null},
    {id:'qa',role:'只读盲审 QA',state:'unknown',needs_you:null,sessions:null,qa_round:null,qa_applicable:true,usage_tokens:null,quota_fraction:null},
    {id:'scout',role:'侦察与限额替补',state:'unknown',needs_you:null,sessions:null,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null},
  ];
  return {
    snapshot:{
      version:1,
      generated_at:iso(20),
      mode:'live',
      seats,
      nodes,
      edges:[],
      events,
      sources:[{id:'src-legacy',last_success_at:iso(20),poll_ms:5000,state:'ok',message:'ok',stale:false}],
      links,
      unlinked:[],
    },
  };
}

function buildLiveBugfixSnapshot({openGap=false}={}){
  const t0=Date.parse('2026-12-20T05:00:00.000Z');
  const min=60_000;
  const iso=offsetMin=>new Date(t0+offsetMin*min).toISOString();
  const longCjkTitle='围绕跨项目异步协作与长文本三栏布局回归验证的端到端观察台界面升级与 Connector 路径收敛方案 Phase 2 — verifying zero card overlap';
  const longHandoffA='完成跨席位 session-to-session 交接路径解析与长标题省略号边界治理后提交独立盲审复核，确认所有宽幅与窄幅视口无任何卡片重叠';
  const longHandoffB='补齐本地时区时间戳格式化、外部等待态摘要覆盖历史已完成文案以及首屏 1280x800 时间轴完整露出的全部 UI 回归验证项';
  const longNeedsTitle='请确认本次针对三栏长标题排版、本地时区时钟展示与外部等待态语义修正的回归基线范围是否完整覆盖所有目标视口';

  const baseEv=(seq,event_id,type,offsetMin,entity_json,payload_redacted,extra={})=>({
    seq,
    event_id,
    source:extra.source??'orchestration',
    source_instance:extra.source_instance??'src-live',
    source_key:extra.source_key??`sk-${event_id}`,
    type,
    source_time:extra.source_time===undefined?iso(offsetMin):extra.source_time,
    observed_at:iso(offsetMin),
    entity_json,
    payload_redacted,
    evidence_type:extra.evidence_type??(type==='gap'?'gap':'observed_snapshot'),
    confidence:extra.confidence??(type==='gap'?'unknown':'exact'),
    source_version:extra.source_version??'v2-live-reg',
    ...(extra.event_kind!==undefined?{event_kind:extra.event_kind}:{}),
    ...(extra.event_label!==undefined?{event_label:extra.event_label}:{}),
    ...(extra.task_title!==undefined?{task_title:extra.task_title}:{}),
    ...(extra.summary!==undefined?{summary:extra.summary}:{}),
    ...(extra.project_name!==undefined?{project_name:extra.project_name}:{}),
  });

  // Deliberately sparse pre-tail seq jumps (5 -> 420 -> 900 -> 1400) to ensure 0 bogus pagination_unloaded bands.
  const events=[
    baseEv(5,'lb-need-1','needs_you',2,{project_id:'proj-alpha',bot_id:'bot-asst',session_id:'s-asst',item_id:'item-ask-1'},{state:'waiting_human',item_status:'needs_you'},{source:'bot_items',event_kind:'decision',event_label:'等待你的决定',task_title:longNeedsTitle,summary:'需要你确认本次回归覆盖清单与宽窄屏阈值',project_name:'协作观察台'}),
    baseEv(120,'lb-disp-coord','dispatch',8,{project_id:'proj-alpha',bot_id:'bot-coord',session_id:'s-coord',task_id:'task-c1'},{state:'working'},{event_kind:'assignment',event_label:'分派任务',task_title:longCjkTitle,summary:'正在协调多席位回归验证与长文本防重叠核验',project_name:'协作观察台'}),
    baseEv(260,'lb-done-old-wa','item_event',12,{project_id:'proj-alpha',bot_id:'bot-wa',session_id:'s-wa',item_id:'item-wa-old'},{table:'item_events',status:'done',item_status:'done',state:'done'},{source:'bot_items',event_kind:'completed',event_label:'任务完成',task_title:'历史已结束单据',summary:'任务已完成',project_name:'协作观察台'}),
    baseEv(420,'lb-wait-wa','item_event',18,{project_id:'proj-alpha',bot_id:'bot-wa',session_id:'s-wa',item_id:'item-wa-ext'},{table:'items',status:'waiting',item_status:'waiting'},{source:'bot_items',event_kind:'decision',event_label:'等待外部条件',task_title:'等待上游 CI 构建与测试环境恢复确认以继续回归验证',summary:'单据状态：等待中：等待上游 CI 构建恢复',project_name:'协作观察台'}),
    baseEv(680,'lb-self-handoff','handoff',22,{project_id:'proj-alpha',bot_id:'bot-wb',session_id:'s-wb'},{from_session_id:'s-wb',to_session_id:'s-wb',state:'working'},{event_kind:'handoff',event_label:'内部进度同步',task_title:longHandoffB,summary:'同席位自交接不得渲染为 X → X',project_name:'接口网关'}),
    baseEv(900,'lb-cross-handoff','handoff',30,{project_id:'proj-alpha',bot_id:'bot-wb',session_id:'s-wb'},{state:'done',outcome:'answered'},{event_kind:'handoff',event_label:'交接已回复',task_title:longHandoffA,summary:'跨席位 Worker B 交接给 QA 复核',project_name:'协作观察台'}),
    baseEv(1150,'lb-qa-work','qa_reject',34,{project_id:'proj-alpha',bot_id:'bot-qa',session_id:'s-qa',task_id:'task-a1'},{round:1,state:'working'},{source:'qa',event_kind:'qa_feedback',event_label:'QA 反馈 1/2',task_title:'复核三栏长标题与本地时区展示回归用例',summary:'正在核验多宽度无重叠与首屏露出',project_name:'协作观察台'}),
    baseEv(1400,'lb-gap-closed','gap',37,{},{from:iso(24),to:iso(27),reason:'transient_pause'},{source:'observer',source_instance:'src-live',source_time:null,event_kind:'gap',event_label:'采集覆盖缺口'}),
  ];

  // Include exact session->session message link (s-wb -> s-qa) resolved via resolveSeat + coord->wb dependency.
  const links=[
    {link_id:'lb-b-asst',from_type:'bot',from_id:'bot-asst',to_type:'seat',to_id:'assistant',relation:'binding',evidence_ref:'lb-need-1',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'lb-b-coord',from_type:'bot',from_id:'bot-coord',to_type:'seat',to_id:'coordinator',relation:'binding',evidence_ref:'lb-disp-coord',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'lb-b-wa',from_type:'bot',from_id:'bot-wa',to_type:'seat',to_id:'worker-a',relation:'binding',evidence_ref:'lb-wait-wa',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'lb-b-wb',from_type:'bot',from_id:'bot-wb',to_type:'seat',to_id:'worker-b',relation:'binding',evidence_ref:'lb-cross-handoff',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'lb-b-qa',from_type:'bot',from_id:'bot-qa',to_type:'seat',to_id:'qa',relation:'binding',evidence_ref:'lb-qa-work',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'lb-s-wb',from_type:'session',from_id:'s-wb',to_type:'seat',to_id:'worker-b',relation:'binding',evidence_ref:'lb-cross-handoff',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'lb-s-qa',from_type:'session',from_id:'s-qa',to_type:'seat',to_id:'qa',relation:'binding',evidence_ref:'lb-qa-work',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'lb-s2s-msg',from_type:'session',from_id:'s-wb',to_type:'session',to_id:'s-qa',relation:'message',evidence_ref:'lb-cross-handoff',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'lb-coord-wb',from_type:'seat',from_id:'coordinator',to_type:'seat',to_id:'worker-b',relation:'dependency',evidence_ref:'lb-disp-coord',confidence:'exact',valid_from:iso(-60),valid_to:null},
  ];

  // Note: worker-a is intentionally stale 'done' at seat level while its active event is external 'waiting';
  // scout has NO task_title so it must render calm fallback '暂无进行中任务' (0 '待命名任务').
  const seats=[
    {id:'assistant',role:'主秘书',state:'waiting_human',needs_you:1,sessions:1,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null,project_name:'协作观察台',task_title:longNeedsTitle,summary:'需要你确认本次回归覆盖清单与宽窄屏阈值'},
    {id:'coordinator',role:'协调者',state:'working',needs_you:0,sessions:1,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null,project_name:'协作观察台',task_title:longCjkTitle,summary:'正在协调多席位回归验证'},
    {id:'worker-a',role:'Worker A',state:'done',needs_you:0,sessions:1,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null,project_name:'协作观察台',summary:'任务已完成'},
    {id:'worker-b',role:'Worker B',state:'working',needs_you:0,sessions:1,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null,project_name:'接口网关',task_title:longHandoffA,summary:'已提交跨席位复核交接'},
    {id:'qa',role:'只读盲审 QA',state:'working',needs_you:0,sessions:1,qa_round:1,qa_applicable:true,usage_tokens:null,quota_fraction:null,project_name:'协作观察台',task_title:'复核三栏长标题与本地时区展示回归用例',summary:'正在进行盲审回归核验'},
    {id:'scout',role:'侦察与限额替补',state:'idle',needs_you:0,sessions:null,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null},
  ];

  return {
    snapshot:{
      version:6,
      generated_at:iso(37),
      mode:'live',
      seats,
      nodes:[],
      edges:[],
      events,
      sources:[{id:'src-live',last_success_at:iso(37),poll_ms:2000,state:'ok',message:'正常',stale:false}],
      links,
      unlinked:[],
      open_gaps:openGap
        ? [{source_instance:'src-live',from:iso(35),to:null,reason:'collector_unobserved'}]
        : [{source_instance:'src-live',from:iso(24),to:iso(27),reason:'transient_pause'}],
      next_cursor:'cur-lb-1',
      has_more:false,
      reset_required:false,
    },
    generatedAtIso:iso(37),
    crossHandoffIso:iso(30),
  };
}

function buildOptionALiveSnapshot({withBuckets=true}={}){
  const t0=Date.parse('2026-12-22T06:00:00.000Z');
  const min=60_000;
  const iso=offsetMin=>new Date(t0+offsetMin*min).toISOString();

  const events=[
    {
      seq:1,event_id:'oa-need-1',source:'bot_items',source_instance:'src-oa',source_key:'oa-need-1',type:'needs_you',
      source_time:iso(2),observed_at:iso(2),
      entity_json:{project_id:'proj-oa',bot_id:'bot-asst',session_id:'s-oa-asst',item_id:'item-oa-1'},
      payload_redacted:{state:'waiting_human',item_status:'needs_you'},
      evidence_type:'observed_event',confidence:'exact',source_version:'v2-oa',
      event_kind:'decision',event_label:'等待你的决定',task_title:'确认高活力视图验收范围',summary:'需要你确认三桶配色与动效规则',project_name:'协作观察台',
    },
    {
      seq:2,event_id:'oa-disp-coord',source:'orchestration',source_instance:'src-oa',source_key:'oa-disp-coord',type:'dispatch',
      source_time:iso(5),observed_at:iso(5),
      entity_json:{project_id:'proj-oa',bot_id:'bot-coord',session_id:'s-oa-coord',task_id:'task-oa-c1'},
      payload_redacted:{state:'working'},
      evidence_type:'observed_event',confidence:'exact',source_version:'v2-oa',
      event_kind:'assignment',event_label:'分派任务',task_title:'协调 Option A 回归门禁',summary:'正在跟踪并行测试与盲审进度',project_name:'协作观察台',
    },
    {
      seq:3,event_id:'oa-disp-wa',source:'orchestration',source_instance:'src-oa',source_key:'oa-disp-wa',type:'dispatch',
      source_time:iso(8),observed_at:iso(8),
      entity_json:{project_id:'proj-oa',bot_id:'bot-wa',session_id:'s-oa-wa',task_id:'task-oa-w1'},
      payload_redacted:{state:'working'},
      evidence_type:'observed_event',confidence:'exact',source_version:'v2-oa',
      event_kind:'assignment',event_label:'分派任务',task_title:'补齐三桶活力单测与烟测',summary:'2 个活跃会话并行推进中',project_name:'协作观察台',
    },
    {
      seq:4,event_id:'oa-block-wb',source:'bot_items',source_instance:'src-oa',source_key:'oa-block-wb',type:'item_event',
      source_time:iso(11),observed_at:iso(11),
      entity_json:{project_id:'proj-oa',bot_id:'bot-wb',session_id:'s-oa-wb',item_id:'item-oa-b1'},
      payload_redacted:{table:'items',state:'blocked',item_status:'blocked'},
      evidence_type:'observed_event',confidence:'exact',source_version:'v2-oa',
      event_kind:'blocked',event_label:'任务受阻',task_title:'等待远端构建权限放行',summary:'受阻项应归入等你拍板桶',project_name:'接口网关',
    },
    {
      seq:5,event_id:'oa-ext-qa',source:'bot_items',source_instance:'src-oa',source_key:'oa-ext-qa',type:'item_event',
      source_time:iso(14),observed_at:iso(14),
      entity_json:{project_id:'proj-oa',bot_id:'bot-qa',session_id:'s-oa-qa',item_id:'item-oa-q1'},
      payload_redacted:{table:'items',status:'waiting',item_status:'waiting'},
      evidence_type:'observed_event',confidence:'exact',source_version:'v2-oa',
      event_kind:'decision',event_label:'等待外部条件',task_title:'等待上游测试集群恢复',summary:'有外部等待项：等待上游测试集群恢复',project_name:'协作观察台',
    },
    {
      seq:6,event_id:'oa-idle-sc',source:'orchestration',source_instance:'src-oa',source_key:'oa-idle-sc',type:'done',
      source_time:iso(18),observed_at:iso(18),
      entity_json:{project_id:'proj-oa',bot_id:'bot-scout',session_id:'s-oa-sc',task_id:'task-oa-s1'},
      payload_redacted:{state:'done'},
      evidence_type:'observed_event',confidence:'exact',source_version:'v2-oa',
      event_kind:'completed',event_label:'任务完成',task_title:'完成调研底稿归档',summary:'刚完成：完成调研底稿归档',project_name:'协作观察台',
    },
  ];

  const links=[
    {link_id:'oa-b-asst',from_type:'bot',from_id:'bot-asst',to_type:'seat',to_id:'assistant',relation:'binding',evidence_ref:'oa-need-1',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'oa-b-coord',from_type:'bot',from_id:'bot-coord',to_type:'seat',to_id:'coordinator',relation:'binding',evidence_ref:'oa-disp-coord',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'oa-b-wa',from_type:'bot',from_id:'bot-wa',to_type:'seat',to_id:'worker-a',relation:'binding',evidence_ref:'oa-disp-wa',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'oa-b-wb',from_type:'bot',from_id:'bot-wb',to_type:'seat',to_id:'worker-b',relation:'binding',evidence_ref:'oa-block-wb',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'oa-b-qa',from_type:'bot',from_id:'bot-qa',to_type:'seat',to_id:'qa',relation:'binding',evidence_ref:'oa-ext-qa',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'oa-b-sc',from_type:'bot',from_id:'bot-scout',to_type:'seat',to_id:'scout',relation:'binding',evidence_ref:'oa-idle-sc',confidence:'exact',valid_from:iso(-60),valid_to:null},
    // Active connector (working -> working)
    {link_id:'oa-c-coord-wa',from_type:'seat',from_id:'coordinator',to_type:'seat',to_id:'worker-a',relation:'dependency',evidence_ref:'oa-disp-wa',confidence:'exact',valid_from:iso(-60),valid_to:null},
    // Calm connectors (attention -> idle, idle -> idle)
    {link_id:'oa-c-wb-qa',from_type:'seat',from_id:'worker-b',to_type:'seat',to_id:'qa',relation:'message',evidence_ref:'oa-ext-qa',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'oa-c-qa-sc',from_type:'seat',from_id:'qa',to_type:'seat',to_id:'scout',relation:'dependency',evidence_ref:'oa-idle-sc',confidence:'exact',valid_from:iso(-60),valid_to:null},
  ];

  const seats=[
    {id:'assistant',role:'主秘书',state:'waiting_human',needs_you:1,sessions:1,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null,project_name:'协作观察台',task_title:'确认高活力视图验收范围',summary:'需要你确认三桶配色与动效规则',live_active_sessions:0,state_started_at:iso(2),live_status_source:'live_agents'},
    {id:'coordinator',role:'协调者',state:'working',needs_you:0,sessions:1,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null,project_name:'协作观察台',task_title:'协调 Option A 回归门禁',summary:'正在跟踪并行测试与盲审进度',live_active_sessions:1,state_started_at:iso(15),live_status_source:'live_agents'},
    {id:'worker-a',role:'Worker A',state:'working',needs_you:0,sessions:2,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null,project_name:'协作观察台',task_title:'补齐三桶活力单测与烟测',summary:'2 个活跃会话并行推进中',live_active_sessions:2,state_started_at:iso(12),live_status_source:'live_agents'},
    {id:'worker-b',role:'Worker B',state:'blocked',needs_you:0,sessions:1,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null,project_name:'接口网关',task_title:'等待远端构建权限放行',summary:'受阻项应归入等你拍板桶',live_active_sessions:0,state_started_at:iso(11),live_status_source:'live_agents'},
    {id:'qa',role:'只读盲审 QA',state:'idle',needs_you:0,sessions:0,qa_round:1,qa_applicable:true,usage_tokens:null,quota_fraction:null,project_name:'协作观察台',task_title:'等待上游测试集群恢复',summary:'有外部等待项：等待上游测试集群恢复',live_active_sessions:0,state_started_at:iso(14),live_status_source:'live_agents'},
    {id:'scout',role:'侦察与限额替补',state:'idle',needs_you:0,sessions:0,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null,project_name:'协作观察台',task_title:'完成调研底稿归档',summary:'刚完成：完成调研底稿归档',live_active_sessions:0,state_started_at:iso(18),live_status_source:'live_agents'},
  ];

  const snapshot={
    version:8,
    generated_at:iso(20),
    mode:'live',
    seats,
    nodes:[],
    edges:[],
    events,
    sources:[{id:'src-oa',last_success_at:iso(20),poll_ms:2000,state:'ok',message:'正常',stale:false}],
    links,
    unlinked:[],
    open_gaps:[],
    next_cursor:'cur-oa-1',
    has_more:false,
    reset_required:false,
    ...(withBuckets?{activity_buckets:[0,1,3,2,0,4,2,1,0,2,5,3,1,4,2,6]}:{}),
  };

  return {snapshot,t0,min};
}

async function installOrcaBridge(page, {snapshot, page2Event=null}){
  await page.addInitScript(({snap, p2})=>{
    const state={docGetCalls:0,pageCalls:[]};
    window.__smokeState=state;
    window.orca={
      document:{
        get:async()=>{
          state.docGetCalls+=1;
          return {ok:true};
        },
        onDidChange:()=>({dispose:()=>{}}),
      },
      plugin:{
        request:async(name,input)=>{
          if(name==='snapshot.get')return snap;
          if(name==='events.page'){
            state.pageCalls.push(input);
            return {
              events:p2?[p2]:[],
              next_cursor:null,
              last_seq:p2?.seq??null,
              has_more:false,
              reset_required:false,
            };
          }
          if(name==='ui.heartbeat')return {ok:true};
          if(name==='cockpit.open')return {opened:false,reason:'预览桥接模式'};
          throw new Error('Unexpected IPC: '+name);
        },
        on:()=>({dispose:()=>{}}),
      },
    };
  }, {snap:snapshot, p2:page2Event});
}

// --- 1. Production dist/ fixture isolation (must exist with >= 1 JS bundle) ---
const distEditorHtml=resolve('dist/editor/index.html');
const distAssetsDir=resolve('dist/assets');
assert.ok(existsSync(distEditorHtml),'dist/editor/index.html must exist for production UI smoke checks');
assert.ok(existsSync(distAssetsDir),'dist/assets must exist for production UI smoke checks');
const distAssets=(await readdir(distAssetsDir)).filter(x=>x.endsWith('.js'));
assert.ok(distAssets.length>=1,'dist/assets must contain at least 1 .js bundle');

const fixtureMarkers=['fixture-v1','collector_stopped','worker-a · Worker A','fixture-stress-v1','SYNTHETIC-STRESS-PADDING'];
for(const assetDir of ['dist/assets','dist-plugin/dist/assets']){
  if(!existsSync(assetDir))continue;
  const assets=(await readdir(assetDir)).filter(x=>x.endsWith('.js'));
  assert.ok(assets.length>=1,`${assetDir} must contain at least 1 .js bundle`);
  const production=(await Promise.all(assets.map(x=>readFile(join(assetDir,x),'utf8')))).join('\n');
  for(const marker of fixtureMarkers){
    assert.ok(!production.includes(marker),`production fixture leak in ${assetDir}: ${marker}`);
  }
}

const mockSrv=await startStaticServer('dist-mock');
const prodSrv=await startStaticServer('dist');
let browser;
try {
  browser=await chromium.launch({
    headless:true,
    ...(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{}),
    args:['--no-sandbox'],
  });
  const errors=[];

  // --- 2. Mock surface sanity (?mock=1) ---
  const mockPage=await browser.newPage({viewport:{width:1600,height:1000}});
  mockPage.on('pageerror',e=>errors.push(e.message));
  await mockPage.goto(`http://127.0.0.1:${mockSrv.port}/editor/index.html?mock=1`,{waitUntil:'networkidle'});
  await mockPage.waitForSelector('[data-testid="panorama-canvas"]');
  assert.equal(await mockPage.locator('[data-testid^="role-card-"]').count(),6);
  assertZeroNoise(await mockPage.locator('.app').innerText(),'mock editor default surface');
  await mockPage.close();

  const mockSide=await browser.newPage({viewport:{width:340,height:900}});
  mockSide.on('pageerror',e=>errors.push(e.message));
  await mockSide.goto(`http://127.0.0.1:${mockSrv.port}/panel/index.html?mock=1`,{waitUntil:'networkidle'});
  await mockSide.waitForSelector('[data-testid="summary-panel"]');
  assert.equal(await mockSide.locator('[data-testid^="panel-seat-"]').count(),6);
  await mockSide.getByTestId('panel-open-cockpit').click();
  assert.match(await mockSide.locator('.panel-bottom').innerText(),/手动打开/);
  await mockSide.close();

  // --- 3. Rich redesigned cockpit checks (Panorama, Projects, Parallel badge, Zero-noise, Drawer, Timeline, Pagination, document.get 1x) ---
  const {snapshot:richSnap,page2Event,t0,min}=buildRichSnapshot();
  const page=await browser.newPage({viewport:{width:1600,height:1000}});
  page.on('pageerror',e=>errors.push(e.message));
  await installOrcaBridge(page,{snapshot:richSnap,page2Event});
  await page.goto(`http://127.0.0.1:${prodSrv.port}/editor/index.html`,{waitUntil:'networkidle'});
  await page.waitForSelector('[data-testid="panorama-canvas"]');
  await page.waitForSelector('[data-testid="gap-band-rich-gap-long"]');

  // 3a. window.orca.document.get() called strictly 1x on mount
  const docGetCalls=await page.evaluate(()=>window.__smokeState.docGetCalls);
  assert.equal(docGetCalls,1,`expected window.orca.document.get() called 1x on mount, got ${docGetCalls}`);

  // 3b. Horizontal 3-column Collaboration Panorama
  const s1=page.getByTestId('panorama-stage-1');
  const s2=page.getByTestId('panorama-stage-2');
  const s3=page.getByTestId('panorama-stage-3');
  assert.match(await s1.innerText(),/01\s+协调与决定/);
  assert.match(await s2.innerText(),/02\s+并行推进/);
  assert.match(await s3.innerText(),/03\s+审核与侦察/);
  const b1=await s1.boundingBox();
  const b2=await s2.boundingBox();
  const b3=await s3.boundingBox();
  assert.ok(b1&&b2&&b3&&b1.x<b2.x&&b2.x<b3.x,'panorama stages must render horizontally left-to-right');
  assert.equal(await page.locator('[data-testid^="role-card-"]').count(),6);

  // SVG connectors measured and rendered
  await page.waitForFunction(()=>document.querySelectorAll('[data-testid="panorama-connectors"] path.hit').length>=2);
  const connectorCount=await page.locator('[data-testid="panorama-connectors"] path.hit').count();
  assert.ok(connectorCount>=2,`expected >=2 SVG connectors, got ${connectorCount}`);

  // Right aside: 需要你 + 最近交接
  const asideNeeds=await page.getByTestId('aside-needs-you').innerText();
  assert.match(asideNeeds,/需要你/);
  assert.match(asideNeeds,/确认发布范围与验收口径/);
  const asideHandoff=await page.getByTestId('aside-recent-handoffs').innerText();
  assert.match(asideHandoff,/最近交接/);
  assert.match(asideHandoff,/交接已回复|QA 反馈/);

  // 3c. Default Surface Zero-Noise Iron Law (rich snapshot)
  assertZeroNoise(await page.locator('.app').innerText(),'rich editor default surface');
  assert.equal(await page.locator('[data-milestone-kind="other"]').count(),0,'other events must never render on milestone timeline');
  assert.equal(await page.locator('[data-milestone-kind="gap"]').count(),0,'gap events must not render as milestone buttons');

  // 3d. Clickable 并行 N 项 badge -> expand list -> jump to filtered projects view
  const parallelBadge=page.getByTestId('parallel-badge-worker-a');
  assert.match(await parallelBadge.innerText(),/并行 2 项/);
  await parallelBadge.click();
  await page.waitForSelector('[data-testid="parallel-list-worker-a"]');
  const pListText=await page.getByTestId('parallel-list-worker-a').innerText();
  assert.match(pListText,/协作观察台/);
  assert.match(pListText,/接口网关/);
  await page.getByTestId('parallel-jump-worker-a').click();
  await page.waitForSelector('[data-testid="projects-canvas"]');
  assert.equal(await page.locator('[data-testid^="project-card-"]').count(),2);
  assertZeroNoise(await page.locator('.app').innerText(),'projects view default surface');
  await page.getByTestId('project-filter-clear').click();
  await page.getByTestId('view-tab-panorama').click();
  await page.waitForSelector('[data-testid="panorama-canvas"]');

  // 3e. Slide-over Detail Drawer: default 概览 tab (real usage_today, no fabricated quota) vs 技术证据 tab
  await page.getByTestId('role-open-worker-a').click();
  const drawer=page.getByTestId('detail-drawer');
  await page.waitForSelector('[data-testid="detail-drawer"][open]');
  assert.equal(await page.getByTestId('drawer-tab-overview').getAttribute('aria-selected'),'true');
  assert.ok(await page.getByTestId('drawer-panel-overview').isVisible());
  assert.ok(await page.getByTestId('drawer-panel-evidence').isHidden());
  const telemetryText=await page.getByTestId('drawer-telemetry').innerText();
  assert.match(telemetryText,/claude-sonnet-4\.5/);
  assert.match(telemetryText,/18,400/);
  assert.match(telemetryText,/3,200/);
  assert.match(telemetryText,/70%/);
  assert.match(telemetryText,/68 tok\/s/);
  assert.ok(!telemetryText.includes('额度占比'),'quota_fraction=null must never fabricate quota in overview');

  // Switch to 技术证据 tab
  await page.getByTestId('drawer-tab-evidence').click();
  assert.ok(await page.getByTestId('drawer-panel-evidence').isVisible());
  const evText=await page.getByTestId('drawer-panel-evidence').innerText();
  assert.match(evText,/序号 seq/);
  assert.match(evText,/source_key/);
  assert.match(evText,/未提供（不估算额度）/);
  const chainText=await page.getByTestId('drawer-evidence-chain').innerText();
  assert.match(chainText,/1\. 来源/);
  assert.match(chainText,/2\. 绑定/);
  assert.match(chainText,/3\. 置信度/);
  assert.match(chainText,/4\. 冲突与未关联原因/);
  assert.match(chainText,/已排除（共享凭据）/);
  await page.getByTestId('drawer-close').click();
  await page.waitForSelector('[data-testid="detail-drawer"]:not([open])',{state:'attached'});

  // 3f. Bottom Milestone Timeline: proportional striped gap bands & narrow <13% inline-label suppression
  const track=page.getByTestId('timeline-gap-track');
  const retBand=page.getByTestId('gap-band-rich-gap-ret');
  const shortBand=page.getByTestId('gap-band-rich-gap-short');
  const longBand=page.getByTestId('gap-band-rich-gap-long');
  const trackBox=await track.boundingBox();
  const retBox=await retBand.boundingBox();
  const shortBox=await shortBand.boundingBox();
  const longBox=await longBand.boundingBox();
  assert.ok(trackBox&&retBox&&shortBox&&longBox,'gap band bounding boxes must exist');
  for(const box of [retBox,shortBox,longBox]){
    assert.ok(box.x>=trackBox.x-1&&box.x+box.width<=trackBox.x+trackBox.width+1,'gap band must stay within track bounds');
  }
  assert.ok(longBox.width>retBox.width&&retBox.width>shortBox.width,`expected long(${longBox.width}) > retention(${retBox.width}) > short(${shortBox.width})`);
  const shortPct=Number(await shortBand.getAttribute('data-width-pct'));
  const longPct=Number(await longBand.getAttribute('data-width-pct'));
  assert.ok(shortPct<13,`expected short gap widthPct < 13, got ${shortPct}`);
  assert.ok(longPct>=13,`expected long gap widthPct >= 13, got ${longPct}`);
  assert.equal((await shortBand.innerText()).trim(),'','narrow gap (<13%) must hide inline label');
  assert.match(await longBand.innerText(),/覆盖不完整 · 非空闲/);
  assert.ok(Math.abs((retBox.x-trackBox.x)/trackBox.width)<0.02,'retention gap must align at left edge');
  assert.ok(Math.abs((longBox.x-trackBox.x)/trackBox.width-60/210)<0.03,'long gap left offset must match proportion');
  assert.ok(Math.abs(longBox.width/trackBox.width-120/210)<0.03,'long gap width must match proportion');

  // 3g. Scrub into gap, playback toggle, step, LIVE
  const slider=page.getByTestId('timeline-slider');
  await slider.fill(String(t0+90*min));
  await page.waitForFunction(()=>document.querySelector('[data-testid="cockpit-live-indicator"]')?.textContent?.includes('覆盖不足'));
  await longBand.click();
  await page.waitForSelector('[data-testid="detail-drawer"][open]');
  await page.getByTestId('drawer-tab-evidence').click();
  const gapEvText=await page.getByTestId('drawer-panel-evidence').innerText();
  assert.match(gapEvText,/缺口区间/);
  assert.match(gapEvText,/collector_unobserved/);
  await page.getByTestId('drawer-close').click();

  await page.getByTestId('timeline-step-back').click();
  await page.getByTestId('timeline-play').click();
  assert.equal(await page.getByTestId('timeline-play').getAttribute('aria-label'),'暂停回放');
  await page.getByTestId('timeline-play').click();
  assert.equal(await page.getByTestId('timeline-play').getAttribute('aria-label'),'播放回放');
  await page.getByTestId('timeline-live').click();
  await page.waitForFunction(()=>document.querySelector('[data-testid="cockpit-live-indicator"]')?.textContent?.includes('实时视角'));

  // 3h. events.page pagination
  await page.getByTestId('events-load-more').click();
  await page.waitForSelector('[data-testid="milestone-rich-page2-ev"]');
  const pageCalls=await page.evaluate(()=>window.__smokeState.pageCalls);
  assert.equal(pageCalls.length,1,'expected 1 events.page IPC call');
  assert.ok(!('cursor' in pageCalls[0] && 'after_seq' in pageCalls[0]),'events.page must never send cursor and after_seq together');
  assertZeroNoise(await page.locator('.app').innerText(),'rich editor surface after pagination');
  await page.close();

  // --- 4. Conflict evidence chain & unlinked jump ---
  const cfPage=await browser.newPage({viewport:{width:1600,height:1000}});
  cfPage.on('pageerror',e=>errors.push(e.message));
  const cfT0=Date.parse('2026-12-20T03:00:00.000Z');
  const cfIso=m=>new Date(cfT0+m*60_000).toISOString();
  const cfSnap={
    version:1,
    generated_at:cfIso(10),
    mode:'live',
    seats:[
      {id:'assistant',role:'主秘书',state:'unknown',needs_you:null,sessions:null,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null},
      {id:'coordinator',role:'协调者',state:'unknown',needs_you:null,sessions:null,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null},
      {id:'worker-a',role:'Worker A',state:'unknown',needs_you:null,sessions:null,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null},
      {id:'worker-b',role:'Worker B',state:'unknown',needs_you:null,sessions:null,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null},
      {id:'qa',role:'只读盲审 QA',state:'unknown',needs_you:null,sessions:null,qa_round:null,qa_applicable:true,usage_tokens:null,quota_fraction:null},
      {id:'scout',role:'侦察与限额替补',state:'unknown',needs_you:null,sessions:null,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null},
    ],
    nodes:[],
    edges:[],
    events:[{
      seq:1,event_id:'cf-ev-1',source:'orchestration',source_instance:'src-cf',source_key:'cf-1',type:'dispatch',
      source_time:cfIso(0),observed_at:cfIso(0),entity_json:{project_id:'proj-cf',session_id:'s-conflict'},
      payload_redacted:{state:'blocked'},evidence_type:'observed_snapshot',confidence:'exact',source_version:'v1',
      event_kind:'blocked',event_label:'任务受阻',task_title:'绑定冲突示例任务',summary:'同一会话关联多个席位',project_name:'协作观察台',
    }],
    sources:[{id:'src-cf',last_success_at:cfIso(10),poll_ms:2000,state:'ok',message:'正常',stale:false}],
    links:[
      {link_id:'l-cf-a',from_type:'session',from_id:'s-conflict',to_type:'seat',to_id:'worker-a',relation:'binding',evidence_ref:'cf-ev-1',confidence:'exact',valid_from:cfIso(-60),valid_to:null},
      {link_id:'l-cf-b',from_type:'session',from_id:'s-conflict',to_type:'seat',to_id:'worker-b',relation:'binding',evidence_ref:'cf-ev-1',confidence:'exact',valid_from:cfIso(-60),valid_to:null},
    ],
    unlinked:[{event_id:'cf-ev-1',reason:'绑定冲突'}],
  };
  await installOrcaBridge(cfPage,{snapshot:cfSnap});
  await cfPage.goto(`http://127.0.0.1:${prodSrv.port}/editor/index.html`,{waitUntil:'networkidle'});
  await cfPage.waitForSelector('[data-testid="aside-recent-handoffs"]');
  await cfPage.getByRole('button',{name:/未归属记录 1 条/}).click();
  await cfPage.waitForSelector('[data-testid="detail-drawer"][open]');
  assert.equal(await cfPage.getByTestId('drawer-tab-evidence').getAttribute('aria-selected'),'true');
  const conflictText=await cfPage.getByTestId('drawer-evidence-chain').innerText();
  assert.match(conflictText,/绑定冲突/);
  assert.match(conflictText,/worker-a/);
  assert.match(conflictText,/worker-b/);
  await cfPage.close();

  // --- 5. Legacy noisy snapshot Default Surface Zero-Noise Iron Law ---
  const legacy=await browser.newPage({viewport:{width:1600,height:1000}});
  legacy.on('pageerror',e=>errors.push(e.message));
  await installOrcaBridge(legacy,{snapshot:buildLegacyNoisySnapshot().snapshot});
  await legacy.goto(`http://127.0.0.1:${prodSrv.port}/editor/index.html`,{waitUntil:'networkidle'});
  await legacy.waitForSelector('[data-testid="panorama-canvas"]');
  assertZeroNoise(await legacy.locator('.app').innerText(),'legacy noisy snapshot default surface');
  assert.equal(await legacy.locator('[data-milestone-kind="other"]').count(),0);
  await legacy.getByTestId('view-tab-projects').click();
  await legacy.waitForSelector('[data-testid="projects-canvas"]');
  assertZeroNoise(await legacy.locator('.app').innerText(),'legacy noisy snapshot projects view');
  await legacy.close();

  // --- 5. Sidebar summary panel at 200px, 340px, 380px ---
  for(const width of [200,340,380]){
    const side=await browser.newPage({viewport:{width,height:900}});
    side.on('pageerror',e=>errors.push(e.message));
    await installOrcaBridge(side,{snapshot:richSnap});
    await side.goto(`http://127.0.0.1:${prodSrv.port}/panel/index.html`,{waitUntil:'networkidle'});
    await side.waitForSelector('[data-testid="summary-panel"]');

    const overflow=await side.evaluate(()=>({
      docScroll:document.documentElement.scrollWidth,
      docClient:document.documentElement.clientWidth,
      panelScroll:document.querySelector('[data-testid="summary-panel"]')?.scrollWidth??0,
      panelClient:document.querySelector('[data-testid="summary-panel"]')?.clientWidth??0,
    }));
    assert.ok(overflow.docScroll<=overflow.docClient,`doc overflow at ${width}px: ${JSON.stringify(overflow)}`);
    assert.ok(overflow.panelScroll<=overflow.panelClient,`panel overflow at ${width}px: ${JSON.stringify(overflow)}`);

    assert.match(await side.getByTestId('panel-needs-you').innerText(),/需要你/);
    assert.equal(await side.locator('[data-testid^="panel-seat-"]').count(),6);
    const seatRights=await side.locator('[data-testid^="panel-seat-"]').evaluateAll(els=>els.map(el=>el.getBoundingClientRect().right));
    for(const r of seatRights){
      assert.ok(r<=width+1,`panel seat clips past ${width}px: ${r}`);
    }
    assertZeroNoise(await side.getByTestId('summary-panel').innerText(),`summary panel at ${width}px`);

    if(width===340){
      await side.getByTestId('panel-open-cockpit').click();
      assert.match(await side.locator('.panel-bottom').innerText(),/预览桥接模式/);
    }
    await side.close();
  }

  // --- 6. PR #19 live UI bugfix regressions (multi-width CJK/EN overlap, session->session connectors,
  //        1280x800 above-fold timeline, waiting-vs-done drawer lead, handoff direction & 0 self-handoffs,
  //        local timezone clock, calm fallback/gap wording, 0 bogus pagination_unloaded bands) ---
  const liveClosed=buildLiveBugfixSnapshot({openGap:false});
  const liveOpen=buildLiveBugfixSnapshot({openGap:true});

  for(const vp of [
    {width:960,height:720},
    {width:1000,height:720},
    {width:1100,height:760},
    {width:1280,height:800},
    {width:1440,height:900},
  ]){
    const vpPage=await browser.newPage({viewport:vp});
    vpPage.on('pageerror',e=>errors.push(e.message));
    await installOrcaBridge(vpPage,{snapshot:liveClosed.snapshot});
    await vpPage.goto(`http://127.0.0.1:${prodSrv.port}/editor/index.html`,{waitUntil:'networkidle'});
    await vpPage.waitForSelector('[data-testid="panorama-canvas"]');
    await vpPage.waitForFunction(()=>document.querySelectorAll('[data-testid="panorama-connectors"] path.hit').length>0);

    // Zero horizontal overflow
    const overflow=await vpPage.evaluate(()=>({
      docScroll:document.documentElement.scrollWidth,
      docClient:document.documentElement.clientWidth,
    }));
    assert.ok(overflow.docScroll<=overflow.docClient,`horizontal overflow at ${vp.width}x${vp.height}: ${JSON.stringify(overflow)}`);

    // Strict 3-column separation on both stage boxes AND rendered cards inside each column
    const colBounds=await vpPage.evaluate(()=>{
      const stages=[1,2,3].map(n=>{
        const el=document.querySelector(`[data-testid="panorama-stage-${n}"]`);
        const cards=[...el.querySelectorAll('[data-testid^="role-card-"]')].map(c=>c.getBoundingClientRect());
        return {
          left:Math.min(...cards.map(r=>r.left)),
          right:Math.max(...cards.map(r=>r.right)),
        };
      });
      return stages;
    });
    assert.ok(colBounds[0].right<colBounds[1].left,`col1 overlaps col2 at ${vp.width}x${vp.height}: ${JSON.stringify(colBounds)}`);
    assert.ok(colBounds[1].right<colBounds[2].left,`col2 overlaps col3 at ${vp.width}x${vp.height}: ${JSON.stringify(colBounds)}`);

    // Visible SVG connectors (>=2) including session->session link resolved via resolveSeat
    const connCount=await vpPage.locator('[data-testid="panorama-connectors"] path.hit').count();
    assert.ok(connCount>=2,`expected >=2 SVG connectors at ${vp.width}x${vp.height}, got ${connCount}`);
    const s2sConnectorCount=await vpPage.locator('[data-testid="panorama-connectors"] path.hit[aria-label*="Worker B → 只读盲审 QA"]').count();
    assert.equal(s2sConnectorCount,1,`expected 1 session->session Worker B → 只读盲审 QA connector at ${vp.width}x${vp.height}, got ${s2sConnectorCount}`);

    // Above-fold timeline check at 1280x800 with active 需要你 + 2 long-title 最近交接
    if(vp.width===1280&&vp.height===800){
      const fold=await vpPage.evaluate(()=>{
        const slider=document.querySelector('[data-testid="timeline-slider"]')?.getBoundingClientRect();
        const milestones=document.querySelector('[data-testid="milestone-list"]')?.getBoundingClientRect();
        const timeline=document.querySelector('[data-testid="milestone-timeline"]')?.getBoundingClientRect();
        return {
          sliderBottom:slider?.bottom??Infinity,
          milestonesBottom:milestones?.bottom??Infinity,
          timelineBottom:timeline?.bottom??Infinity,
        };
      });
      assert.ok(fold.sliderBottom<=800,`slider bottom exceeds 800 at 1280x800: ${fold.sliderBottom}`);
      assert.ok(fold.milestonesBottom<=800,`milestones bottom exceeds 800 at 1280x800: ${fold.milestonesBottom}`);
      assert.ok(fold.timelineBottom<=800,`timeline bottom exceeds 800 at 1280x800: ${fold.timelineBottom}`);

      // Waiting-vs-done: external waiting seat shows 等待中 (never 已完成), never inflates 需要你
      const waCardText=await vpPage.getByTestId('role-card-worker-a').innerText();
      assert.match(waCardText,/等待中/);
      assert.doesNotMatch(waCardText,/已完成/);
      const needsMetric=await vpPage.getByTestId('metric-needs-you').innerText();
      assert.match(needsMetric,/^[^\d]*1\s*项/,`expected 1 needs_you item (external waiting must not inflate), got: ${needsMetric}`);

      await vpPage.getByTestId('role-open-worker-a').click();
      await vpPage.waitForSelector('[data-testid="detail-drawer"][open]');
      const drawerLead=await vpPage.locator('.drawer-lead').innerText();
      assert.match(drawerLead,/等待中|等待上游/);
      assert.doesNotMatch(drawerLead,/任务已完成/);
      await vpPage.getByTestId('drawer-close').click();
      await vpPage.waitForSelector('[data-testid="detail-drawer"]:not([open])',{state:'attached'});

      // Handoffs: accurate cross-seat direction in metric-handoff & .aside, ZERO self-handoffs (X → X)
      const metricHandoffText=await vpPage.getByTestId('metric-handoff').innerText();
      assert.match(metricHandoffText,/Worker B\s*→\s*只读盲审 QA/);
      const asideText=await vpPage.locator('.aside').innerText();
      assert.match(asideText,/Worker B\s*→\s*只读盲审 QA/);
      const roleLabels=['主秘书','协调者','Worker A','Worker B','只读盲审 QA','侦察与限额替补'];
      for(const label of roleLabels){
        const escaped=label.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
        const selfRe=new RegExp(`${escaped}\\s*→\\s*${escaped}`);
        assert.doesNotMatch(metricHandoffText,selfRe,`self-handoff ${label} → ${label} in metric-handoff`);
        assert.doesNotMatch(asideText,selfRe,`self-handoff ${label} → ${label} in aside`);
      }

      // Local timezone clock matches Intl.DateTimeFormat (not raw UTC slice when TZ != UTC)
      const clockCheck=await vpPage.evaluate(({genIso,hoIso})=>{
        const fmtHm=isoStr=>{
          const parts=Object.fromEntries(
            new Intl.DateTimeFormat('en-CA',{hour:'2-digit',minute:'2-digit',hour12:false})
              .formatToParts(new Date(isoStr))
              .map(p=>[p.type,p.value]),
          );
          const hh=parts.hour==='24'?'00':parts.hour;
          return `${hh}:${parts.minute}`;
        };
        return {
          expectedHeader:fmtHm(genIso),
          actualHeader:(document.querySelector('.clock-time')?.textContent??'').trim(),
          expectedHandoff:fmtHm(hoIso),
          handoffText:(document.querySelector('[data-testid="aside-recent-handoffs"]')?.textContent??''),
          headerUtc:genIso.slice(11,16),
          tzOffset:new Date(genIso).getTimezoneOffset(),
        };
      },{genIso:liveClosed.generatedAtIso,hoIso:liveClosed.crossHandoffIso});
      assert.equal(clockCheck.actualHeader,clockCheck.expectedHeader,`header clock must match local TZ ${clockCheck.expectedHeader}`);
      assert.ok(clockCheck.handoffText.includes(clockCheck.expectedHandoff),`handoff timestamp must match local TZ ${clockCheck.expectedHandoff}`);
      if(clockCheck.tzOffset!==0){
        assert.notEqual(clockCheck.actualHeader,clockCheck.headerUtc,'header clock must not render raw UTC slice in non-UTC TZ');
      }

      // Calm polish: untitled seat shows 暂无进行中任务 (0 待命名任务); 0 bogus pagination_unloaded bands; zero noise
      const scoutText=await vpPage.getByTestId('role-card-scout').innerText();
      assert.match(scoutText,/暂无进行中任务/);
      const liveAppText=await vpPage.locator('.app').innerText();
      assert.ok(!liveAppText.includes('待命名任务'),'must render 0 待命名任务');
      assertZeroNoise(liveAppText,'liveClosed editor at 1280x800');
      assert.equal(await vpPage.locator('[data-testid^="gap-band-seq-hole:"]').count(),0,'sparse pre-tail seq jumps must emit 0 bogus seq-hole gap bands');
      assert.equal(await vpPage.locator('[data-testid^="gap-band-"]').count(),1,'expected only gap-band-lb-gap-closed gap band');
      assert.equal(await vpPage.locator('[data-testid="gap-band-lb-gap-closed"]').count(),1,'expected gap-band-lb-gap-closed to be rendered');
    }

    await vpPage.close();
  }

  // Calm gap wording on 340px panel distinguishing open (!g.to) vs closed (Boolean(g.to)) gaps with 0 overflow
  for(const [label,snap,expectedText] of [
    ['closed gap',liveClosed.snapshot,/部分历史时段采集未覆盖\s*·\s*期间状态未记录/],
    ['open gap',liveOpen.snapshot,/部分时段采集未覆盖\s*·\s*期间状态未记录/],
  ]){
    const sideGap=await browser.newPage({viewport:{width:340,height:900}});
    sideGap.on('pageerror',e=>errors.push(e.message));
    await installOrcaBridge(sideGap,{snapshot:snap});
    await sideGap.goto(`http://127.0.0.1:${prodSrv.port}/panel/index.html`,{waitUntil:'networkidle'});
    await sideGap.waitForSelector('[data-testid="panel-gap-indicator"]');
    const ov=await sideGap.evaluate(()=>({
      docScroll:document.documentElement.scrollWidth,
      docClient:document.documentElement.clientWidth,
    }));
    assert.ok(ov.docScroll<=ov.docClient,`340px panel overflow (${label}): ${JSON.stringify(ov)}`);
    const gapText=await sideGap.getByTestId('panel-gap-indicator').innerText();
    assert.match(gapText,expectedText,`340px panel calm gap wording mismatch (${label}): ${gapText}`);
    await sideGap.close();
  }

  // --- 7. Option A live vitality, strict 3-bucket pills, animations, reduced-motion, sparkline, and drawer honest note ---
  const oaWithBuckets=buildOptionALiveSnapshot({withBuckets:true});
  const oaNoBuckets=buildOptionALiveSnapshot({withBuckets:false});
  const allowedBuckets=new Set(['工作中','等你拍板','空闲']);

  // 7a. Normal motion: 3-bucket pills (1 .status per card), live animations active vs idle/calm 0, sparkline populated & hidden on replay, honest note
  const oaCtx=await browser.newContext({viewport:{width:1440,height:900},reducedMotion:'no-preference'});
  const oaPage=await oaCtx.newPage();
  oaPage.on('pageerror',e=>errors.push(e.message));
  await installOrcaBridge(oaPage,{snapshot:oaWithBuckets.snapshot});
  await oaPage.goto(`http://127.0.0.1:${prodSrv.port}/editor/index.html`,{waitUntil:'networkidle'});
  await oaPage.waitForSelector('[data-testid="panorama-canvas"]');
  await oaPage.waitForFunction(()=>document.querySelectorAll('[data-testid="panorama-connectors"] path.hit').length>=3);

  const editorPills=await oaPage.evaluate(()=>{
    const cards=[...document.querySelectorAll('[data-testid^="role-card-"]')];
    return cards.map(card=>({
      id:card.getAttribute('data-testid'),
      bucket:card.getAttribute('data-bucket'),
      statuses:[...card.querySelectorAll('.status')].map(s=>s.textContent?.trim()??''),
    }));
  });
  assert.equal(editorPills.length,6,'Option A editor must render 6 role cards');
  for(const c of editorPills){
    assert.equal(c.statuses.length,1,`${c.id} must have strictly 1 .status pill, got ${c.statuses.length}`);
    assert.ok(allowedBuckets.has(c.statuses[0]),`${c.id} rendered unexpected primary pill: ${c.statuses[0]}`);
  }
  const pillById=new Map(editorPills.map(p=>[p.id,p.statuses[0]]));
  assert.equal(pillById.get('role-card-assistant'),'等你拍板');
  assert.equal(pillById.get('role-card-coordinator'),'工作中');
  assert.equal(pillById.get('role-card-worker-a'),'工作中');
  assert.equal(pillById.get('role-card-worker-b'),'等你拍板');
  assert.equal(pillById.get('role-card-qa'),'空闲');
  assert.equal(pillById.get('role-card-scout'),'空闲');

  // Verify animations active on working cards & active connectors, 0 on idle cards & calm connectors
  const animReport=await oaPage.evaluate(()=>{
    const animNames=el=>el.getAnimations({subtree:true}).map(a=>a.animationName).filter(Boolean);
    const workingCard=document.querySelector('[data-testid="role-card-worker-a"]');
    const idleCard=document.querySelector('[data-testid="role-card-scout"]');
    const activeGroups=[...document.querySelectorAll('[data-testid="panorama-connectors"] g[data-live-active="true"]')];
    const calmGroups=[...document.querySelectorAll('[data-testid="panorama-connectors"] g[data-live-active="false"]')];
    return {
      workingCardAnims:workingCard?animNames(workingCard):[],
      idleCardAnims:idleCard?animNames(idleCard):[],
      activeConnectorCount:activeGroups.length,
      activeConnectorAnims:activeGroups.flatMap(g=>animNames(g)),
      calmConnectorCount:calmGroups.length,
      calmConnectorAnims:calmGroups.flatMap(g=>animNames(g)),
    };
  });
  assert.ok(animReport.workingCardAnims.length>0,'working card must have active CSS animations');
  assert.ok(animReport.workingCardAnims.includes('bv-card-breathe'),`expected bv-card-breathe on working card, got ${JSON.stringify(animReport.workingCardAnims)}`);
  assert.ok(animReport.workingCardAnims.includes('bv-shimmer-slide'),`expected bv-shimmer-slide on working card, got ${JSON.stringify(animReport.workingCardAnims)}`);
  assert.ok(animReport.workingCardAnims.includes('bv-dot-ping'),`expected bv-dot-ping on working card, got ${JSON.stringify(animReport.workingCardAnims)}`);
  assert.equal(animReport.idleCardAnims.length,0,`idle card must have 0 animations, got ${JSON.stringify(animReport.idleCardAnims)}`);
  assert.ok(animReport.activeConnectorCount>=1,'expected >=1 live-active connector');
  assert.ok(animReport.activeConnectorAnims.length>0,'live-active connector must have active animations');
  assert.ok(animReport.activeConnectorAnims.includes('bv-connector-flow'),`expected bv-connector-flow, got ${JSON.stringify(animReport.activeConnectorAnims)}`);
  assert.ok(animReport.calmConnectorCount>=1,'expected >=1 calm idle connector');
  assert.equal(animReport.calmConnectorAnims.length,0,`calm connector must have 0 animations, got ${JSON.stringify(animReport.calmConnectorAnims)}`);

  // Verify populated activity_buckets KPI sparkline (16 bars)
  await oaPage.waitForSelector('[data-testid="metric-activity-sparkline"]');
  assert.equal(await oaPage.locator('[data-testid="metric-activity-sparkline"] .kpi-spark-bar').count(),16,'populated activity_buckets must render 16 sparkline bars');

  // Verify Detail Drawer exact honest note
  await oaPage.getByTestId('role-open-worker-a').click();
  await oaPage.waitForSelector('[data-testid="detail-drawer"][open]');
  const honestNote=(await oaPage.getByTestId('drawer-honest-note').innerText()).trim();
  assert.ok(honestNote.includes('通过本机 Orca CLI 跳转会话并发送消息'),`unexpected drawer honest note: ${honestNote}`);
  assert.ok(await oaPage.getByTestId('drawer-jump-btn').isVisible(),'drawer jump button should be visible for seat drawer');
  assert.ok(await oaPage.getByTestId('drawer-send-input').isVisible(),'drawer send input should be visible for seat drawer');
  await oaPage.getByTestId('drawer-close').click();
  await oaPage.waitForSelector('[data-testid="detail-drawer"]:not([open])',{state:'attached'});

  // Verify replay hides activity_buckets sparkline (0 bars)
  await oaPage.getByTestId('timeline-slider').fill(String(oaWithBuckets.t0+5*oaWithBuckets.min));
  await oaPage.waitForFunction(()=>document.querySelector('[data-testid="cockpit-live-indicator"]')?.textContent?.includes('历史回放'));
  assert.equal(await oaPage.locator('[data-testid="metric-activity-sparkline"] .kpi-spark-bar').count(),0,'replay must render 0 sparkline bars');
  await oaCtx.close();

  // 7b. Absent activity_buckets renders 0 sparkline bars
  const oaNoBktPage=await browser.newPage({viewport:{width:1440,height:900}});
  oaNoBktPage.on('pageerror',e=>errors.push(e.message));
  await installOrcaBridge(oaNoBktPage,{snapshot:oaNoBuckets.snapshot});
  await oaNoBktPage.goto(`http://127.0.0.1:${prodSrv.port}/editor/index.html`,{waitUntil:'networkidle'});
  await oaNoBktPage.waitForSelector('[data-testid="panorama-canvas"]');
  assert.equal(await oaNoBktPage.locator('[data-testid="metric-activity-sparkline"] .kpi-spark-bar').count(),0,'absent activity_buckets must render 0 sparkline bars');
  await oaNoBktPage.close();

  // 7c. prefers-reduced-motion: reduce -> 0 animations document-wide while keeping crisp 3-bucket border contrast
  const rmCtx=await browser.newContext({viewport:{width:1440,height:900},reducedMotion:'reduce'});
  const rmPage=await rmCtx.newPage();
  rmPage.on('pageerror',e=>errors.push(e.message));
  await installOrcaBridge(rmPage,{snapshot:oaWithBuckets.snapshot});
  await rmPage.goto(`http://127.0.0.1:${prodSrv.port}/editor/index.html`,{waitUntil:'networkidle'});
  await rmPage.waitForSelector('[data-testid="panorama-canvas"]');
  await rmPage.waitForFunction(()=>document.querySelectorAll('[data-testid="panorama-connectors"] path.hit').length>=3);
  const rmCheck=await rmPage.evaluate(()=>{
    const getBorder=sel=>{
      const el=document.querySelector(sel);
      if(!el)return null;
      const cs=getComputedStyle(el);
      return {color:cs.borderTopColor,width:cs.borderTopWidth};
    };
    return {
      totalAnims:document.getAnimations().length,
      workingBorder:getBorder('[data-testid="role-card-worker-a"]'),
      attentionBorder:getBorder('[data-testid="role-card-assistant"]'),
      idleBorder:getBorder('[data-testid="role-card-scout"]'),
    };
  });
  assert.equal(rmCheck.totalAnims,0,`prefers-reduced-motion: reduce must disable all animations, got ${rmCheck.totalAnims}`);
  assert.ok(rmCheck.workingBorder&&rmCheck.attentionBorder&&rmCheck.idleBorder,'all 3 bucket cards must exist in reduced-motion check');
  const borderColors=new Set([rmCheck.workingBorder.color,rmCheck.attentionBorder.color,rmCheck.idleBorder.color]);
  assert.equal(borderColors.size,3,`reduced-motion 3-bucket borders must stay visually distinct: ${JSON.stringify(rmCheck)}`);
  assert.ok(parseFloat(rmCheck.workingBorder.width)>=1&&parseFloat(rmCheck.attentionBorder.width)>=1&&parseFloat(rmCheck.idleBorder.width)>=1,'reduced-motion cards must retain visible borders');
  await rmCtx.close();

  // 7d. 340px panel strict 3-bucket primary pills & 1 .status pill per card
  const oaSide=await browser.newPage({viewport:{width:340,height:900}});
  oaSide.on('pageerror',e=>errors.push(e.message));
  await installOrcaBridge(oaSide,{snapshot:oaWithBuckets.snapshot});
  await oaSide.goto(`http://127.0.0.1:${prodSrv.port}/panel/index.html`,{waitUntil:'networkidle'});
  await oaSide.waitForSelector('[data-testid="summary-panel"]');
  const panelPills=await oaSide.evaluate(()=>{
    const cards=[...document.querySelectorAll('[data-testid^="panel-seat-"]')];
    return cards.map(card=>({
      id:card.getAttribute('data-testid'),
      statuses:[...card.querySelectorAll('.status')].map(s=>s.textContent?.trim()??''),
    }));
  });
  assert.equal(panelPills.length,6,'Option A 340px panel must render 6 seat rows');
  for(const p of panelPills){
    assert.equal(p.statuses.length,1,`${p.id} on 340px panel must have strictly 1 .status pill`);
    assert.ok(allowedBuckets.has(p.statuses[0]),`${p.id} on 340px panel rendered unexpected pill: ${p.statuses[0]}`);
  }
  const panelOverflow=await oaSide.evaluate(()=>({
    docScroll:document.documentElement.scrollWidth,
    docClient:document.documentElement.clientWidth,
  }));
  assert.ok(panelOverflow.docScroll<=panelOverflow.docClient,`Option A 340px panel overflow: ${JSON.stringify(panelOverflow)}`);
  await oaSide.close();

  // --- 8. PR #28/#29 regressions: orphaned needs_you suppression + refresh UX & non-backfill replacement ---
  const orphanT0=Date.parse('2026-12-23T11:00:00.000Z');
  const orphanIso=m=>new Date(orphanT0+m*60_000).toISOString();
  const orphanTitle='历史已关闭决定不得泄漏到空闲卡片';
  const orphanSnap={
    version:20,
    generated_at:orphanIso(10),
    mode:'live',
    seats:[
      {id:'assistant',role:'主秘书',state:'idle',needs_you:0,sessions:0,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null},
      {id:'coordinator',role:'协调者',state:'idle',needs_you:0,sessions:0,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null},
      {id:'worker-a',role:'Worker A',state:'working',needs_you:0,sessions:1,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null,project_name:'协作观察台',task_title:'执行刷新回归烟测',summary:'正在推进回归验收'},
      {id:'worker-b',role:'Worker B',state:'idle',needs_you:0,sessions:0,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null},
      {id:'qa',role:'只读盲审 QA',state:'idle',needs_you:0,sessions:0,qa_round:null,qa_applicable:true,usage_tokens:null,quota_fraction:null},
      {id:'scout',role:'侦察与限额替补',state:'idle',needs_you:0,sessions:0,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null},
    ],
    nodes:[],
    edges:[],
    events:[
      {
        seq:10,event_id:'orphan-ev-scout',source:'bot_items',source_instance:'src-reg',source_key:'orphan-ev-scout',type:'needs_you',
        source_time:orphanIso(1),observed_at:orphanIso(1),
        entity_json:{project_id:'proj-reg',bot_id:'bot-scout',session_id:'s-reg-sc',item_id:'item-orphan-reg'},
        payload_redacted:{table:'item_events',status:'needs_you',item_status:'needs_you',state:'waiting_human'},
        evidence_type:'observed_event',confidence:'exact',source_version:'v2-reg',
        event_kind:'decision',event_label:'等待你的决定',task_title:orphanTitle,summary:'此旧事件已被后续状态覆盖',project_name:'协作观察台',
      },
      {
        seq:11,event_id:'stale-non-backfill-ev',source:'orchestration',source_instance:'src-reg',source_key:'stale-non-backfill-ev',type:'handoff',
        source_time:orphanIso(5),observed_at:orphanIso(5),
        entity_json:{project_id:'proj-reg',bot_id:'bot-wa',session_id:'s-reg-wa',task_id:'task-reg-stale'},
        payload_redacted:{state:'working'},
        evidence_type:'observed_event',confidence:'exact',source_version:'v2-reg',
        event_kind:'handoff',event_label:'旧交接记录',task_title:'刷新前旧打包窗口事件',summary:'非回填刷新后应被替换',project_name:'协作观察台',
      },
    ],
    sources:[{id:'src-reg',last_success_at:orphanIso(10),poll_ms:2000,state:'ok',message:'正常',stale:false}],
    links:[
      {link_id:'reg-b-sc',from_type:'bot',from_id:'bot-scout',to_type:'seat',to_id:'scout',relation:'binding',evidence_ref:'orphan-ev-scout',confidence:'exact',valid_from:orphanIso(-10),valid_to:null},
      {link_id:'reg-b-wa',from_type:'bot',from_id:'bot-wa',to_type:'seat',to_id:'worker-a',relation:'binding',evidence_ref:'stale-non-backfill-ev',confidence:'exact',valid_from:orphanIso(-10),valid_to:null},
    ],
    unlinked:[],
    open_gaps:[],
    next_cursor:'cur-reg-1',
    has_more:false,
    reset_required:false,
  };
  const refreshedSnap={
    ...orphanSnap,
    version:21,
    generated_at:orphanIso(15),
    events:[
      {
        seq:12,event_id:'refreshed-live-ev',source:'orchestration',source_instance:'src-reg',source_key:'refreshed-live-ev',type:'done',
        source_time:orphanIso(15),observed_at:orphanIso(15),
        entity_json:{project_id:'proj-reg',bot_id:'bot-wa',session_id:'s-reg-wa',task_id:'task-reg-fresh'},
        payload_redacted:{state:'done'},
        evidence_type:'observed_event',confidence:'exact',source_version:'v2-reg',
        event_kind:'completed',event_label:'任务完成',task_title:'刷新后新实时窗口事件',summary:'已干净替换旧窗口事件',project_name:'协作观察台',
      },
    ],
    links:[
      {link_id:'reg-b-wa-2',from_type:'bot',from_id:'bot-wa',to_type:'seat',to_id:'worker-a',relation:'binding',evidence_ref:'refreshed-live-ev',confidence:'exact',valid_from:orphanIso(-10),valid_to:null},
    ],
    next_cursor:'cur-reg-2',
  };

  const installDeferredRefreshBridge=async(targetPage, initialSnap, nextSnap)=>{
    await targetPage.addInitScript(({initS, nextS})=>{
      let reqCount=0;
      let resolveNext=null;
      window.__refreshSmoke={
        resolve:()=>{if(resolveNext){const fn=resolveNext;resolveNext=null;fn(nextS);}},
        getReqCount:()=>reqCount,
        hasPending:()=>Boolean(resolveNext),
      };
      window.orca={
        document:{get:async()=>({ok:true}),onDidChange:()=>({dispose:()=>{}})},
        plugin:{
          request:async(name)=>{
            if(name==='snapshot.get'){
              reqCount+=1;
              if(reqCount===1)return initS;
              return await new Promise(resolve=>{resolveNext=resolve;});
            }
            if(name==='ui.heartbeat')return {ok:true};
            if(name==='cockpit.open')return {opened:false,reason:'预览桥接模式'};
            throw new Error('Unexpected IPC: '+name);
          },
          on:()=>({dispose:()=>{}}),
        },
      };
    },{initS:initialSnap,nextS:nextSnap});
  };

  // 8a. Editor: orphaned needs_you suppressed (空闲, 0 attention items, no leaked title) + refresh in-flight & replacement
  const regEditor=await browser.newPage({viewport:{width:1440,height:900}});
  regEditor.on('pageerror',e=>errors.push(e.message));
  await installDeferredRefreshBridge(regEditor,orphanSnap,refreshedSnap);
  await regEditor.goto(`http://127.0.0.1:${prodSrv.port}/editor/index.html`,{waitUntil:'networkidle'});
  await regEditor.waitForSelector('[data-testid="role-card-scout"]');

  const scoutCardText=await regEditor.getByTestId('role-card-scout').innerText();
  assert.match(scoutCardText,/空闲/);
  assert.ok(!scoutCardText.includes(orphanTitle),'editor scout card must not leak orphaned needs_you title');
  const regNeedsMetric=await regEditor.getByTestId('metric-needs-you').innerText();
  assert.match(regNeedsMetric,/^[^\d]*0\s*项/,`editor must show 0 needs_you items, got: ${regNeedsMetric}`);
  const regAsideNeeds=await regEditor.getByTestId('aside-needs-you').innerText();
  assert.ok(!regAsideNeeds.includes(orphanTitle),'editor aside-needs-you must not leak orphaned title');
  assert.equal(await regEditor.locator('[data-testid="milestone-stale-non-backfill-ev"]').count(),1,'precondition: stale event initially rendered');

  const edRefreshBtn=regEditor.getByTestId('cockpit-refresh');
  await edRefreshBtn.click();
  await regEditor.waitForFunction(()=>window.__refreshSmoke.hasPending()===true);
  assert.equal(await edRefreshBtn.isDisabled(),true,'editor refresh button must be disabled while in flight');
  assert.equal(await edRefreshBtn.getAttribute('aria-busy'),'true','editor refresh button must set aria-busy=true while in flight');
  assert.match(await edRefreshBtn.innerText(),/刷新中…/);
  assert.equal(await edRefreshBtn.locator('.refresh-spinner').count(),1,'editor refresh button must render spinner while in flight');

  await regEditor.evaluate(()=>window.__refreshSmoke.resolve());
  await regEditor.waitForSelector('[data-testid="milestone-refreshed-live-ev"]');
  assert.equal(await edRefreshBtn.isDisabled(),false,'editor refresh button must re-enable after completion');
  assert.equal(await edRefreshBtn.getAttribute('aria-busy'),null,'editor refresh button must clear aria-busy after completion');
  assert.equal((await edRefreshBtn.innerText()).trim(),'刷新');
  const edUpdatedText=(await regEditor.getByTestId('cockpit-last-updated').innerText()).trim();
  assert.match(edUpdatedText,/^已更新\s+\d{2}:\d{2}:\d{2}$/,`unexpected cockpit-last-updated text: ${edUpdatedText}`);
  assert.equal(await regEditor.locator('[data-testid="milestone-stale-non-backfill-ev"]').count(),0,'non-backfill refresh must replace stale event cleanly');
  assert.equal(await regEditor.locator('[data-testid="milestone-orphan-ev-scout"]').count(),0,'orphaned event must be removed after non-backfill refresh');
  await regEditor.close();

  // 8b. 340px panel: orphaned needs_you suppressed (空闲, 0 attention items, no leaked title, 0px overflow)
  const regPanel340=await browser.newPage({viewport:{width:340,height:900}});
  regPanel340.on('pageerror',e=>errors.push(e.message));
  await installOrcaBridge(regPanel340,{snapshot:orphanSnap});
  await regPanel340.goto(`http://127.0.0.1:${prodSrv.port}/panel/index.html`,{waitUntil:'networkidle'});
  await regPanel340.waitForSelector('[data-testid="panel-seat-scout"]');
  const p340ScoutText=await regPanel340.getByTestId('panel-seat-scout').innerText();
  assert.match(p340ScoutText,/空闲/);
  assert.ok(!p340ScoutText.includes(orphanTitle),'340px panel scout row must not leak orphaned needs_you title');
  const p340NeedsText=await regPanel340.getByTestId('panel-needs-you').innerText();
  assert.match(p340NeedsText,/当前无待确认事项/);
  assert.ok(!p340NeedsText.includes(orphanTitle),'340px panel needs-you section must not leak orphaned title');
  const p340Ov=await regPanel340.evaluate(()=>({
    docScroll:document.documentElement.scrollWidth,
    docClient:document.documentElement.clientWidth,
  }));
  assert.ok(p340Ov.docScroll<=p340Ov.docClient,`340px orphan panel overflow: ${JSON.stringify(p340Ov)}`);
  await regPanel340.close();

  // 8c. 200px panel: refresh button in-flight UX, local timestamp, and 0px horizontal overflow during & after refresh
  const regPanel200=await browser.newPage({viewport:{width:200,height:900}});
  regPanel200.on('pageerror',e=>errors.push(e.message));
  await installDeferredRefreshBridge(regPanel200,orphanSnap,refreshedSnap);
  await regPanel200.goto(`http://127.0.0.1:${prodSrv.port}/panel/index.html`,{waitUntil:'networkidle'});
  await regPanel200.waitForSelector('[data-testid="panel-refresh"]');
  const p200RefreshBtn=regPanel200.getByTestId('panel-refresh');
  await p200RefreshBtn.click();
  await regPanel200.waitForFunction(()=>window.__refreshSmoke.hasPending()===true);
  assert.equal(await p200RefreshBtn.isDisabled(),true,'200px panel refresh button must be disabled while in flight');
  assert.equal(await p200RefreshBtn.getAttribute('aria-busy'),'true','200px panel refresh button must set aria-busy=true while in flight');
  assert.match(await p200RefreshBtn.innerText(),/刷新中…/);
  const p200OvBusy=await regPanel200.evaluate(()=>({
    docScroll:document.documentElement.scrollWidth,
    docClient:document.documentElement.clientWidth,
  }));
  assert.ok(p200OvBusy.docScroll<=p200OvBusy.docClient,`200px panel overflow while refreshing: ${JSON.stringify(p200OvBusy)}`);

  await regPanel200.evaluate(()=>window.__refreshSmoke.resolve());
  await regPanel200.waitForFunction(()=>{
    const btn=document.querySelector('[data-testid="panel-refresh"]');
    return btn&&!btn.hasAttribute('disabled')&&!btn.hasAttribute('aria-busy');
  });
  assert.equal((await p200RefreshBtn.innerText()).trim(),'刷新');
  const p200UpdatedText=(await regPanel200.getByTestId('panel-last-updated').innerText()).trim();
  assert.match(p200UpdatedText,/^已更新\s+\d{2}:\d{2}$/,`unexpected panel-last-updated text: ${p200UpdatedText}`);
  const p200OvAfter=await regPanel200.evaluate(()=>({
    docScroll:document.documentElement.scrollWidth,
    docClient:document.documentElement.clientWidth,
  }));
  assert.ok(p200OvAfter.docScroll<=p200OvAfter.docClient,`200px panel overflow after refresh: ${JSON.stringify(p200OvAfter)}`);
  await regPanel200.close();

  assert.deepEqual(errors,[]);
  console.log('PASS: 66 browser checks: prod dist fixture isolation, mock sanity (2), document.get 1x, 3-col panorama & SVG connectors, parallel badge & projects toggle, zero-noise law (rich + legacy noisy), drawer overview/evidence/conflict, proportional gap bands (<13% hides inline label), scrub/playback/LIVE, events.page pagination, sidebar panel 200/340/380 zero overflow, multi-width CJK/EN overlap (960/1000/1100/1280/1440), session->session connectors, 1280x800 above-fold timeline, waiting-vs-done drawer lead, cross-seat handoff direction (0 self-handoffs), local TZ clock, calm fallback/open-vs-closed gap wording, 0 bogus pagination_unloaded bands, Option A strict 3-bucket pills (editor + 340px panel, 1 .status per card), live animations vs idle/calm 0, prefers-reduced-motion 0 anims with 3-bucket border contrast, activity_buckets sparkline (populated vs absent vs replay), drawer honest note, orphaned needs_you suppression (editor + 340px panel), refresh in-flight UX + timestamps + non-backfill replacement, and 200px panel refresh 0px overflow.');
} finally {
  await browser?.close();
  await new Promise(done=>mockSrv.server.close(done));
  await new Promise(done=>prodSrv.server.close(done));
}
