import {createServer} from 'node:http';
import {existsSync} from 'node:fs';
import {readFile, readdir} from 'node:fs/promises';
import {resolve,extname,sep,join} from 'node:path';
import {chromium} from 'playwright';
import assert from 'node:assert/strict';

const types={'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'};

async function startStaticServer(rootDir){
  const root=resolve(rootDir);
  const server=createServer(async(req,res)=>{
    try {
      const p=resolve(root,'.'+decodeURIComponent(new URL(req.url,'http://127.0.0.1').pathname));
      if(!p.startsWith(root+sep))throw Error('denied');
      const bytes=await readFile(p);res.writeHead(200,{'content-type':types[extname(p)]||'application/octet-stream'});res.end(bytes);
    } catch {res.writeHead(404);res.end();}
  });
  await new Promise(done=>server.listen(0,'127.0.0.1',done));
  return {server,port:server.address().port};
}

function buildWave1Snapshot(){
  const t0=Date.parse('2026-12-19T02:00:00.000Z');
  const min=60_000;
  const iso=offsetMin=>new Date(t0+offsetMin*min).toISOString();
  const baseEv=(seq,event_id,type,offsetMin,entity_json,payload_redacted,extra={})=>({
    seq,
    event_id,
    source:extra.source??'synthetic-w1',
    source_instance:extra.source_instance??'src-ok',
    source_key:extra.source_key??event_id,
    type,
    source_time:extra.source_time===undefined?iso(offsetMin):extra.source_time,
    observed_at:iso(offsetMin),
    entity_json,
    payload_redacted,
    evidence_type:extra.evidence_type??(type==='gap'?'gap':'observed_event'),
    confidence:extra.confidence??(type==='gap'?'unknown':'exact'),
    source_version:extra.source_version??'w1-v1',
  });
  const events=[
    baseEv(10,'w1-bind-1','session_observed',0,{project_id:'proj-1',bot_id:'bot-a',session_id:'s-mh'},{state:'working'}),
    baseEv(11,'w1-bind-2','session_observed',2,{project_id:'proj-1',session_id:'s-mh',agy_seat:'worker-a'},{state:'working'}),
    baseEv(12,'w1-ev-mh','dispatch',5,{project_id:'proj-1',task_id:'task-mh',bot_id:'bot-a'},{state:'working'}),
    baseEv(13,'w1-ev-conflict','dispatch',8,{project_id:'proj-1',session_id:'s-conflict'},{state:'blocked'}),
    baseEv(14,'w1-gap-short','gap',12,{},{from:iso(10),to:iso(12),reason:'transient_pause'},{source:'observer',source_instance:'src-degraded',source_time:null}),
    baseEv(15,'w1-gap-retention','gap',20,{},{from:iso(-30),to:iso(0),reason:'retention_trim',first_seq:1,last_seq:250},{source:'observer',source_instance:'src-stale',source_time:null}),
    baseEv(16,'w1-ev-inf','state_observed',25,{project_id:'proj-1',task_id:'task-inf'},{state:'working'},{confidence:'inferred',evidence_type:'heuristic'}),
    baseEv(17,'w1-gap-long','gap',150,{},{from:iso(30),to:iso(150),reason:'collector_unobserved'},{source:'observer',source_instance:'src-degraded',source_time:null}),
    baseEv(18,'w1-ev-end','done',180,{project_id:'proj-1',task_id:'task-mh',agy_seat:'worker-a'},{state:'done'}),
  ];
  const links=[
    {link_id:'l-mh-1',from_type:'bot',from_id:'bot-a',to_type:'session',to_id:'s-mh',relation:'binding',evidence_ref:'w1-bind-1',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'l-mh-2',from_type:'session',from_id:'s-mh',to_type:'seat',to_id:'worker-a',relation:'binding',evidence_ref:'w1-bind-2',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'l-acct',from_type:'account',from_id:'shared-acct',to_type:'bot',to_id:'bot-a',relation:'binding',evidence_ref:'w1-bind-1',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'l-cf-a',from_type:'session',from_id:'s-conflict',to_type:'seat',to_id:'worker-a',relation:'binding',evidence_ref:'w1-ev-conflict',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'l-cf-b',from_type:'session',from_id:'s-conflict',to_type:'seat',to_id:'worker-b',relation:'binding',evidence_ref:'w1-ev-conflict',confidence:'exact',valid_from:iso(-60),valid_to:null},
    {link_id:'l-inf',from_type:'project',from_id:'proj-1',to_type:'task',to_id:'task-inf',relation:'dependency',evidence_ref:null,confidence:'inferred',valid_from:iso(25),valid_to:null},
  ];
  // Intentionally scrambled order to verify severity sorting in panel/
  const sources=[
    {id:'src-ok',last_success_at:iso(180),poll_ms:2000,state:'ok',message:'正常',stale:false},
    {id:'src-disabled',last_success_at:null,poll_ms:30000,state:'disabled',message:'未配置映射',stale:false},
    {id:'src-stale',last_success_at:iso(0),poll_ms:2000,state:'ok',message:'等待更新',stale:true},
    {id:'src-unknown',last_success_at:null,poll_ms:30000,state:'unknown',message:'等待宿主状态事件',stale:false},
    {id:'src-degraded',last_success_at:iso(12),poll_ms:2000,state:'degraded',message:'容量保护中',stale:false},
    {id:'src-incompatible',last_success_at:null,poll_ms:2000,state:'incompatible',message:'schema 指纹不匹配',stale:false},
  ];
  const seats=[
    {id:'assistant',role:'主秘书',state:'unknown',needs_you:null,sessions:null,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null},
    {id:'coordinator',role:'协调者',state:'idle',needs_you:0,sessions:0,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null},
    {id:'worker-a',role:'Worker A',state:'working',needs_you:0,sessions:1,qa_round:null,qa_applicable:false,usage_tokens:1200,quota_fraction:null},
    {id:'worker-b',role:'Worker B',state:'blocked',needs_you:0,sessions:1,qa_round:null,qa_applicable:false,usage_tokens:800,quota_fraction:null},
    {id:'qa',role:'只读盲审 QA',state:'done',needs_you:0,sessions:0,qa_round:1,qa_applicable:true,usage_tokens:null,quota_fraction:null},
    {id:'scout',role:'侦察与限额替补',state:'unknown',needs_you:0,sessions:0,qa_round:null,qa_applicable:false,usage_tokens:null,quota_fraction:null},
  ];
  return {
    snapshot:{version:2,generated_at:iso(180),mode:'live',seats,nodes:[],edges:[],events,sources,links,unlinked:[{event_id:'w1-ev-conflict',reason:'绑定冲突'}]},
    t0,
    min,
  };
}

async function installOrcaBridge(page, snapshot){
  await page.addInitScript(snap=>{
    window.orca={
      plugin:{
        request:async name=>{
          if(name==='snapshot.get')return snap;
          if(name==='ui.heartbeat')return {ok:true};
          if(name==='cockpit.open')return {opened:false,reason:'预览桥接模式'};
          throw new Error('Unexpected IPC: '+name);
        },
        on:()=>({dispose:()=>{}}),
      },
    };
  }, snapshot);
}

const mockSrv=await startStaticServer('dist-mock');
const prodSrv=existsSync(resolve('dist/editor/index.html'))?await startStaticServer('dist'):mockSrv;
let browser;
try {
  browser=await chromium.launch({headless:true,...(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{}),args:['--no-sandbox']});
  const errors=[];

  // --- Baseline 10 checks (?mock=1) ---
  const page=await browser.newPage({viewport:{width:1600,height:1000}});
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto(`http://127.0.0.1:${mockSrv.port}/editor/index.html?mock=1`,{waitUntil:'networkidle'});
  await page.waitForSelector('.react-flow__edge');
  assert.equal(await page.locator('.rail .seat').count(),6);
  assert.equal(await page.locator('.react-flow__node').count(),9);
  assert.equal(await page.locator('.react-flow__edge').count(),5);
  assert.ok(await page.getByText('需要你 1').isVisible());assert.ok(await page.getByText('QA 1/2').isVisible());
  await page.getByLabel('搜索').fill('worker-a');assert.equal(await page.locator('.react-flow__node').count(),1);
  await page.getByLabel('搜索').fill('');
  await page.getByLabel('项目筛选').selectOption('A');assert.ok(await page.locator('.react-flow__node').count()<9);
  await page.getByLabel('项目筛选').selectOption('');
  await page.getByLabel('显示推断边').uncheck();assert.equal(await page.locator('.react-flow__edge').count(),4);
  await page.getByLabel('显示推断边').check();assert.equal(await page.locator('.react-flow__edge').count(),5);
  await page.getByRole('button',{name:'折叠项目 A'}).click();assert.ok(await page.locator('.react-flow__node').count()<9);await page.getByRole('button',{name:'展开项目 A'}).click();
  const slider=page.getByLabel('回放时间');const minAttr=await slider.getAttribute('min');await slider.fill(minAttr);assert.ok(await page.getByText('历史拓扑').isVisible());
  await page.waitForFunction(()=>document.querySelectorAll('.react-flow__node').length<9);
  assert.ok(await page.locator('.react-flow__node').count()<9);
  await page.getByRole('button',{name:'LIVE',exact:true}).click();
  assert.ok(await page.getByLabel('采集缺口带').getByRole('button').isVisible());
  await page.locator('.event').filter({hasText:'失败'}).click();assert.ok(await page.locator('.inspector').getByText('synthetic').isVisible());assert.ok(await page.locator('.inspector').getByText('e4',{exact:true}).isVisible());
  await page.getByLabel('采集缺口带').getByRole('button').click();assert.ok(await page.locator('.inspector').getByText('unknown',{exact:true}).isVisible());
  await page.close();

  const side=await browser.newPage({viewport:{width:380,height:900}});
  side.on('pageerror',e=>errors.push(e.message));
  await side.goto(`http://127.0.0.1:${mockSrv.port}/panel/index.html?mock=1`,{waitUntil:'networkidle'});
  assert.equal(await side.locator('.capsule').count(),6);await side.getByRole('button',{name:'打开主区指挥台'}).click();assert.ok(await side.getByText(/手动打开/).isVisible());
  await side.close();

  // --- Wave 1 Editor checks (proportional gap bands, [from, to) scrub, 4-stage evidence chain) ---
  const {snapshot:w1Snap,t0,min}=buildWave1Snapshot();
  const w1=await browser.newPage({viewport:{width:1600,height:1000}});
  w1.on('pageerror',e=>errors.push(e.message));
  await installOrcaBridge(w1,w1Snap);
  await w1.goto(`http://127.0.0.1:${prodSrv.port}/editor/index.html`,{waitUntil:'networkidle'});
  await w1.waitForSelector('[data-testid="gap-band-w1-gap-long"]');

  // 1. Proportional gap band geometry & non-idle labeling
  const track=w1.getByLabel('采集缺口带');
  const retentionBand=w1.getByTestId('gap-band-w1-gap-retention');
  const shortBand=w1.getByTestId('gap-band-w1-gap-short');
  const longBand=w1.getByTestId('gap-band-w1-gap-long');
  assert.equal(await retentionBand.getAttribute('data-gap-category'),'retention');
  assert.equal(await shortBand.getAttribute('data-gap-category'),'collector');
  assert.equal(await longBand.getAttribute('data-gap-category'),'collector');
  assert.match(await longBand.innerText(),/数据缺失/);
  assert.match((await longBand.getAttribute('title'))??'',/非空闲/);

  const trackBox=await track.boundingBox();
  const retBox=await retentionBand.boundingBox();
  const shortBox=await shortBand.boundingBox();
  const longBox=await longBand.boundingBox();
  assert.ok(trackBox&&retBox&&shortBox&&longBox,'gap band bounding boxes must exist');
  for(const box of [retBox,shortBox,longBox]){
    assert.ok(box.x>=trackBox.x-1&&box.x+box.width<=trackBox.x+trackBox.width+1,'gap band must stay inside track bounds');
  }
  assert.ok(longBox.width>retBox.width&&retBox.width>shortBox.width,`expected long(${longBox.width}) > retention(${retBox.width}) > short(${shortBox.width})`);
  // Domain spans [t0-30m, t0+180m] = 210m. retention starts at 0%, long starts at 60/210, width 120/210.
  assert.ok(Math.abs((retBox.x-trackBox.x)/trackBox.width)<0.02,'retention_trim gap before earliest event must align at left edge');
  assert.ok(Math.abs((longBox.x-trackBox.x)/trackBox.width-60/210)<0.03,'long gap left offset must match proportion');
  assert.ok(Math.abs(longBox.width/trackBox.width-120/210)<0.03,'long gap width must match proportion');

  // 2. Scrub into [from, to) retains gap evidence in Inspector
  const midLongMs=t0+90*min; // strictly inside [t0+30m, t0+150m)
  const w1Slider=w1.getByLabel('回放时间');
  await w1Slider.fill(String(midLongMs));
  await w1.waitForSelector('.gap-now-pill');
  assert.match(await w1.locator('.gap-now-pill').innerText(),/当前时刻处于采集缺口，状态可能不完整/);
  const inspTextLong=await w1.locator('.inspector').innerText();
  assert.match(inspTextLong,/当前时刻处于采集缺口，状态可能不完整/);
  assert.match(inspTextLong,/采集离线缺口/);
  assert.match(inspTextLong,/数据缺失（非空闲）/);
  assert.match(inspTextLong,/历史回放时刻来源健康不可重建/);

  const midRetMs=t0-15*min; // strictly inside [t0-30m, t0)
  await w1Slider.fill(String(midRetMs));
  await w1.waitForFunction(()=>document.querySelector('.inspector')?.textContent?.includes('保留裁剪缺口'));
  assert.match(await w1.locator('.inspector').innerText(),/seq 1\.\.250/);

  // 3. 4-stage Inspector association evidence chain
  await w1.getByRole('button',{name:'LIVE',exact:true}).click();
  await w1.locator('.event').filter({hasText:'派发'}).first().click();
  const chain=w1.locator('.evidence-chain');
  assert.ok(await chain.isVisible());
  const chainText=await chain.innerText();
  assert.match(chainText,/1\. 来源/);
  assert.match(chainText,/2\. 绑定/);
  assert.match(chainText,/3\. 置信度/);
  assert.match(chainText,/4\. 冲突与未关联原因/);
  assert.match(chainText,/seat:worker-a/);
  assert.match(chainText,/已排除（共享凭据）/);
  assert.ok((await chain.locator('.link-item').count())>=3,'expected multi-hop + rejected account link items');
  // Jump to binding evidence event via link button
  await chain.getByRole('button',{name:'证据 #w1-bind-1'}).first().click();
  assert.match(await w1.locator('.inspector').innerText(),/#w1-bind-1/);

  // Conflict event surfaces stage 4 conflict headline (return to LIVE after event-list click set replayAt=t0+5m)
  await w1.getByRole('button',{name:'LIVE',exact:true}).click();
  await w1.getByRole('button',{name:/^未关联 \d+$/}).click();
  await w1.locator('.unlinked button').filter({hasText:'w1-ev-conflict'}).click();
  const conflictText=await w1.locator('.evidence-chain').innerText();
  assert.match(conflictText,/绑定冲突/);
  assert.match(conflictText,/worker-a/);
  assert.match(conflictText,/worker-b/);
  await w1.close();

  // --- Wave 1 Narrow Sidebar panel/ checks (260px & 380px zero overflow + severity order) ---
  for(const width of [260,380]){
    const p=await browser.newPage({viewport:{width,height:900}});
    p.on('pageerror',e=>errors.push(e.message));
    await installOrcaBridge(p,w1Snap);
    await p.goto(`http://127.0.0.1:${prodSrv.port}/panel/index.html`,{waitUntil:'networkidle'});
    await p.waitForSelector('.panel-health');
    assert.equal(await p.locator('.capsule').count(),6);
    assert.ok(await p.locator('.panel-gap-pill').isVisible());
    assert.match(await p.locator('.health-title').innerText(),/来源异常 2/);

    const overflow=await p.evaluate(()=>({
      docScroll:document.documentElement.scrollWidth,
      docClient:document.documentElement.clientWidth,
      panelScroll:document.querySelector('.panel')?.scrollWidth??0,
      panelClient:document.querySelector('.panel')?.clientWidth??0,
    }));
    assert.ok(overflow.docScroll<=overflow.docClient,`doc overflow at ${width}px: ${JSON.stringify(overflow)}`);
    assert.ok(overflow.panelScroll<=overflow.panelClient,`panel overflow at ${width}px: ${JSON.stringify(overflow)}`);

    const rows=await p.locator('.health-row').evaluateAll(els=>els.map(el=>({
      severity:el.getAttribute('data-severity'),
      id:el.querySelector('.health-source-id')?.textContent??'',
      right:el.getBoundingClientRect().right,
    })));
    assert.deepEqual(rows.map(r=>r.severity),['sev-critical','sev-warning','sev-stale','sev-stale','sev-muted']);
    assert.equal(rows[0].id,'src-incompatible');
    assert.equal(rows[1].id,'src-degraded');
    assert.deepEqual(rows.slice(2,4).map(r=>r.id).sort(),['src-stale','src-unknown']);
    assert.equal(rows[4].id,'src-disabled');
    assert.ok(!rows.some(r=>r.id==='src-ok'),'healthy ok source must not appear in alert list');
    for(const r of rows){
      assert.ok(r.right<=width+1,`health row clips past ${width}px: ${r.id}=${r.right}`);
    }
    const capsuleRights=await p.locator('.capsule').evaluateAll(els=>els.map(el=>el.getBoundingClientRect().right));
    for(const right of capsuleRights){
      assert.ok(right<=width+1,`capsule clips past ${width}px: ${right}`);
    }
    await p.close();
  }

  assert.deepEqual(errors,[]);

  // --- Production fixture isolation checks ---
  const fixtureMarkers=['fixture-v1','collector_stopped','worker-a · Worker A','fixture-stress-v1','SYNTHETIC-STRESS-PADDING'];
  for(const assetDir of ['dist/assets','dist-plugin/dist/assets']){
    if(!existsSync(assetDir))continue;
    const assets=await readdir(assetDir);
    const production=(await Promise.all(assets.filter(x=>x.endsWith('.js')).map(x=>readFile(join(assetDir,x),'utf8')))).join('\n');
    for(const marker of fixtureMarkers) assert.ok(!production.includes(marker),`production fixture leak in ${assetDir}: ${marker}`);
  }
  console.log('PASS: 17 browser checks: baseline (10) + Wave 1 proportional gap bands, [from,to) scrub evidence, 4-stage evidence chain, narrow panel 260/380 zero overflow & severity order, production fixture isolation.');
} finally {
  await browser?.close();
  await new Promise(done=>mockSrv.server.close(done));
  if(prodSrv!==mockSrv)await new Promise(done=>prodSrv.server.close(done));
}
