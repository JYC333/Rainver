import assert from 'node:assert/strict'
import {after,before,test} from 'node:test'
import {chromium} from 'playwright-core'
import {preview} from 'vite'

/*
 * A topic source stopped because its Source changed after the topic was
 * confirmed (the reported case: saving full text was allowed later). The topic
 * explains it in place, the owner reviews the Source as it is now and confirms
 * it; a change meanwhile is refused and shown again. A Source the topic cannot
 * use any more says who must act and offers neither confirmation nor a Source
 * page link. The API is a stateful fixture of the server contract (the server's
 * own gates are covered against PostgreSQL in sourceGoalsDb.suite.ts).
 */
let server,browser,baseUrl
const shots=process.env.TOPIC_SHOTS
const results={items_total:10,important_total:0,unjudged_total:0,not_selected_total:10,judgment_failed_total:0,baseline_total:10,new_publication_total:0,evidenced_change_total:0,unknown_freshness_total:0,changes_total:0,last_outcome:'failed',last_new_items:0,last_checked_at:'2026-10-29T01:10:29Z',last_success_at:'2026-10-28T01:11:45Z',next_check_at:'2026-10-30T01:10:00Z'}
const spec={source_connection_id:'c',source_channel_id:'ch',reason:'Agent memory search',supports_history:false,implementation:{kind:'agent_search',query:'agent memory'}}
const src=over=>({binding_id:'b',source_connection_id:'c',status:'paused',health:'needs_permission',error:'source_authority_revoked',failures:0,last_success_at:'2026-10-28T01:11:45Z',retry_at:null,attention:'source_changed',resolvable_by:'you',...over})
const followState=(over={})=>({intent:'following',collections:{queued:0,running:0},pending_adjustment:false,phase:'waiting_for_permission',blocked_reason:null,health:'needs_permission',sources:[src()],results,...over})
const goal=state=>({id:'g',space_id:'s',owner_user_id:'u',project_id:null,agent_id:'a',runtime_profile_id:'rp',intent_json:{intent:'Agent long-term memory',title:'Agent memory'},budget_json:{requests_per_run:8,items_per_source:20,agent_attempts:2,repair_attempts:2,interval_seconds:86400},status:'running',revision:3,current_version_id:'v',active_version_id:'v',follow_state:state,follow_json:{confirmed_at:'2026-10-27T09:00:00Z',confirmed_by_user_id:'u',idempotency_key:'k',version_id:null,interval_seconds:86400,requests_per_run:8,items_per_source:20,activated_version_id:'v',reused_preview_id:null,last_error:null}})
const detail=(state,binding)=>({goal:goal(state),versions:[{id:'v',revision:1,plan_json:{summary:'Agent memory plan',sources:[spec],limitations:[]}}],previews:[],bindings:[{id:'b',status:'paused',spec_json:spec,gaps_json:[],cursor_json:{},...binding}],agent_runs:[],messages:[],repairs:[],runs:[],changes:[]})
const agent={id:'a',name:'Search Agent',created_by_user_id:'u',agent_kind:'standard'}
const view=(over={})=>({binding_id:'b',binding_revision:0,resolvable_by:'you',source_name:'Agent memory search',current:{capture_policy:'extract_text',retention_policy:'full_text',source_status:'active',channel_status:'active',uses_credential:false},changed:null,related_changes:[{kind:'source_material_retention',at:'2026-10-28T14:45:51Z'}],authority:'a'.repeat(64),...over})

before(async()=>{
 server=await preview({configFile:false,preview:{host:'127.0.0.1',port:0}})
 baseUrl=`http://127.0.0.1:${server.httpServer.address().port}`
 browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE})
})
after(async()=>{await browser?.close();if(server)await new Promise(resolve=>server.httpServer.close(resolve))})

async function open(width,fixture){
 const page=await browser.newPage({viewport:{width,height:900},serviceWorkers:'block'})
 const unknown=[],errors=[],writes=[]
 page.on('pageerror',e=>errors.push(e.message))
 await page.addInitScript(({locale,theme})=>{localStorage.setItem('rainver:locale',locale);localStorage.setItem('rainver:theme',theme)}, {locale:fixture.locale??'en',theme:fixture.theme??'dark'})
 await page.route('**/api/v1/**',async route=>{
  const req=route.request(),path=new URL(req.url()).pathname.replace('/api/v1','')
  if(path==='/me/agent-attention/views'&&req.method()==='POST')return route.fulfill({json:{read_count:0,read_states:[]}})
  if(req.method()!=='GET'){
   const body=req.postDataJSON();writes.push({path,body});const result=fixture.write(path,body);
   assert.ok(req.headers()['idempotency-key'],'core topic changes need a retry key');
   return route.fulfill(result.status>=400?result:{...result,json:{status:'succeeded',data:result.json}});
  }
  let data
  if(path==='/me')data={id:'u',name:'Owner',email:'o@example.test',default_space_id:'s',instance_role:'member'}
  else if(path==='/me/spaces')data=[{id:'s',name:'Space',type:'personal',role:'owner'}]
  else if(path==='/me/plugins/effective')data={ spaces: [] }
  else if(path==='/proposals')data={items:[],total:0,next_cursor:null}
  else if(path==='/me/agent-attention/snapshot')data={type:'attention.snapshot',seq:1,version:'fixture',unread_count:0,page:{items:[],total:0,next_cursor:null},notices:[]}
  else if(path==='/me/agent-attention/stream')return route.fulfill({status:503,body:''})
  else if(path==='/sources/goal-setup/agent-search/rp')data={supported:false}
  else if(path==='/spaces/s/information-briefings/personal')data={can_generate:false,latest:null,latest_briefing:null,daily_enabled:false,history:[]}
  else if(path==='/sources/goals/g')data=fixture.detail()
  else if(path==='/sources/goals')data={goals:[fixture.detail().goal]}
  else if(path==='/sources/goals/g/bindings/b/source-confirmation')data=fixture.view()
  else if(path.endsWith('/information-digests/reading')||path.endsWith('/reading'))data={items:fixture.items?.()??[],total:fixture.items?.().length??0,next_cursor:null}
  else if(path==='/agents')data=[agent]
  // The topic page's conversation panel reads its Agent, voice input and shortcut, and the personal Assistant's reply marker.
  else if(path==='/agents/a')data=agent
  else if(path==='/me/assistant/latest-reply')data={reply_id:null}
  else if(path==='/me/keyboard-shortcuts/voice_record')data={binding:'default'}
  else if(path==='/conversation-inputs/voice')data={available:false}
  else if(path==='/agents/runtime-profiles'||path.endsWith('/runtime-profiles'))data=[]
  else if(path.endsWith('/conversation-backends'))data={options:[],binding:null}
  else if(path.endsWith('/native-availability'))data={supported:false}
  else{unknown.push(path);return route.fulfill({status:404,json:{detail:'Not part of the browser fixture'}})}
  return route.fulfill({json:data})
 })
 return {page,unknown,errors,writes}
}

test('REPORTED: a changed Source is explained in the topic, confirmed there, refused when it changes again, and collecting resumes',async()=>{
 for(const width of [390,1280]){
  let state='blocked',current=view()
  const fixture={
   detail:()=>state==='blocked'?detail(followState()):detail(followState({phase:'scheduled',health:'ok',sources:[src({status:'active',health:'ok',error:null,attention:null,resolvable_by:null})]}),{status:'active'}),
   view:()=>current,
   write:(path,body)=>{
    assert.equal(path,'/actions/source.goal.binding.confirm_source');
    assert.equal(body.goal_id,'g');assert.equal(body.binding_id,'b');
    if(body.authority!==current.authority||body.binding_revision!==current.binding_revision)return {status:409,json:{error:'source_scope_changed',message:'source_scope_changed'}}
    state='active';return {json:{binding_id:'b',binding_revision:1,status:'active'}}
   },
  }
  const {page,unknown,errors,writes}=await open(width,fixture)
  try{
   await page.goto(`${baseUrl}/spaces/s/library/reading/goals`)
   await page.getByText('Source changed — confirm').first().waitFor()
   if(shots)await page.screenshot({path:`${shots}/list-${width}.png`,fullPage:true})
   await page.goto(`${baseUrl}/spaces/s/library/reading/goals/g`)
   await page.getByText(/A source this topic uses changed after you confirmed the topic/).waitFor()
   assert.equal(await page.getByRole('link',{name:'Review source'}).count(),0,'no dead-end link to the Source page')
   assert.ok(await page.getByText('Waiting for your confirmation').isVisible())
   assert.equal(await page.getByText(/needs permission/i).count(),0,'not labelled as a generic permission problem')
   if(shots)await page.screenshot({path:`${shots}/problem-${width}.png`,fullPage:true})
   await page.getByRole('button',{name:'Review change and continue'}).click()
   const dialog=page.getByRole('dialog')
   await dialog.getByText('Saving full text was allowed for this source',{exact:false}).waitFor();await page.waitForTimeout(400)
   assert.ok(await dialog.getByText('Full text',{exact:true}).isVisible())
   if(shots)await page.screenshot({path:`${shots}/explain-${width}.png`})
   // The Source changes again before the owner confirms: refused, shown again.
   current=view({authority:'b'.repeat(64),changed:['retention_policy'],current:{...view().current,retention_policy:'excerpt'}})
   await dialog.getByRole('button',{name:'Confirm and continue'}).click()
   await dialog.getByRole('alert').filter({hasText:'The source changed again since this was shown.'}).waitFor()
   await dialog.getByText('Changed since the topic was confirmed: What is kept.').waitFor();await page.waitForTimeout(300)
   assert.equal(state,'blocked')
   if(shots)await page.screenshot({path:`${shots}/refused-${width}.png`})
   await dialog.getByRole('button',{name:'Confirm and continue'}).click()
   await page.getByText(/A source this topic uses changed/).waitFor({state:'detached'})
   assert.equal(await page.getByRole('dialog').count(),0)
   assert.deepEqual(writes.map(w=>w.body),[{goal_id:'g',binding_id:'b',binding_revision:0,authority:'a'.repeat(64)},{goal_id:'g',binding_id:'b',binding_revision:0,authority:'b'.repeat(64)}])
   if(shots)await page.screenshot({path:`${shots}/recovered-${width}.png`,fullPage:true})
   assert.deepEqual(errors,[]);assert.deepEqual(unknown.filter(p=>!p.startsWith('/proposals')&&p!=='/me/agent-attention/stream'&&!p.startsWith('/sources/goal-setup/')),[])
  }finally{await page.close()}
 }
})

test('a Source the topic can no longer use says who must act and offers no confirmation or Source page dead end',async()=>{
 const fixture={detail:()=>detail(followState({sources:[src({attention:'access',resolvable_by:'source_owner'})]}),{unavailable:true}),view:()=>view({resolvable_by:'source_access',current:null,authority:null}),write:()=>({status:500,json:{}})}
 const {page,errors,writes}=await open(390,fixture)
 try{
  await page.goto(`${baseUrl}/spaces/s/library/reading/goals/g`)
  await page.getByText(/Its owner or a Space admin must restore it; this topic cannot\./).waitFor()
  assert.ok(await page.getByText('Waiting for the source’s owner').isVisible())
  assert.equal(await page.getByRole('button',{name:'Review change and continue'}).count(),0)
  assert.equal(await page.getByRole('link',{name:'Review source'}).count(),0)
  if(shots)await page.screenshot({path:`${shots}/source-owner-390.png`,fullPage:true})
  assert.deepEqual(writes,[]);assert.deepEqual(errors,[])
 }finally{await page.close()}
})


test('latest collection replaces the unread chip without adding badges, metadata rows or card height',async()=>{
 for(const width of [390,1280]){
  const measures=[];
  for(const fresh of [false,true]){
   const topic={goal_id:'g',project_id:null,title:'Agent memory',selection_status:'important',selection_reason:'与主题相关',judged_by:'topic_rules',delivery_kind:'unknown_freshness',change_evidence_url:null,...(fresh?{new_in_latest_collection:true}:{})};
   const row={key:'article',source_item_id:'article',source_item_ids:['article'],title:'机器人控制台：本次收集的文章',summary:'说明内容保持不变。标记只替换原来未读的位置，不增加卡片信息行。',source_uri:'https://example.test/article',occurred_at:'2026-10-26T09:00:00Z',access_level:'full',reader_origin:'library',read_status:'unread',dismissed:false,available_at:'2026-10-29T09:00:00Z',contributions:[],material_links:[],topics:[topic]};
   const fixture={locale:'zh-CN',items:()=>[row],detail:()=>detail(followState({phase:'scheduled',health:'ok',sources:[src({status:'active',health:'ok',error:null,attention:null,resolvable_by:null})]}),{status:'active'}),view:()=>view(),write:()=>({status:500,json:{}})};
   const {page,unknown,errors,writes}=await open(width,fixture);
   try{
    await page.goto(`${baseUrl}/spaces/s/library/reading?view=all&topic=g`);
    const heading=page.getByRole('heading',{name:row.title});await heading.waitFor();
    const card=page.locator('[data-reading-row]').filter({has:heading});await card.getByText(fresh?'本次新增':'未读',{exact:true}).waitFor();
    await page.evaluate(()=>document.fonts.ready);
    measures.push(await card.evaluate(el=>{const h=el.querySelector('h2');return {height:el.getBoundingClientRect().height,metadataHeight:h.previousElementSibling.getBoundingClientRect().height,badges:el.querySelectorAll('[class*="rounded-full"]').length,overflow:el.scrollWidth>el.clientWidth}}));
    assert.equal(await card.locator('details[open]').count(),0,'supporting details remain collapsed');
    if(shots)await card.screenshot({path:`${shots}/arrival-${fresh?'after':'before'}-${width}.png`});
    assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);assert.deepEqual(unknown,[]);
   }finally{await page.close()}
  }
  assert.equal(measures[1].badges,measures[0].badges,'badge count unchanged');
  assert.equal(measures[1].metadataHeight,measures[0].metadataHeight,'no new metadata row');
  assert.equal(measures[1].height,measures[0].height,'card height unchanged');
  assert.equal(measures[1].overflow,false,'no horizontal overflow');
 }
});

test('Reading and Following share cards, full-width bottom progress, and explicit manual/discussion topic edits',async()=>{
 for(const theme of ['dark','light'])for(const locale of ['en','zh-CN'])for(const width of [390,1280]){
  const zh=locale==='zh-CN';let edited=false,applied=false;
  const row={key:'progress',source_item_id:'progress',source_item_ids:['progress'],title:zh?'系统架构比较：调查材料':'System architecture comparison',summary:zh?'结合跟踪目的比较机制和取舍，保留未验证的项目基线。':'Compare mechanisms and trade-offs against the following purpose, with missing baseline evidence stated.',source_uri:'https://example.test/system',occurred_at:'2026-10-26T09:00:00Z',access_level:'full',reader_origin:'library',read_status:'unread',dismissed:false,available_at:'2026-10-29T09:00:00Z',contributions:[],material_links:[],topics:[{goal_id:'g',project_id:null,title:'System designs',selection_status:'important',selection_reason:'Architecture comparisons',judged_by:'collection_agent',delivery_kind:'baseline',change_evidence_url:null}],reading_progress:{current:0.2,furthest:0.65}};
  const fixture={locale,theme,items:()=>[row],detail:()=>{
   const d=detail(followState({phase:'scheduled',health:'ok',sources:[src({status:'active',health:'ok',error:null,attention:null,resolvable_by:null})],pending_adjustment:edited&&!applied}),{status:'active'});
   d.goal.current_version_id=edited?'v2':'v';d.goal.active_version_id=applied?'v2':'v';d.goal.revision=edited?4:3;
   if(edited)d.versions.unshift({id:'v2',revision:4,plan_json:{...d.versions[0].plan_json,title:'Updated design focus',analysis_brief:'Compare actual architecture with the project baseline.'}});
   return d;
  },view:()=>view(),write:(path,body)=>{
   assert.equal(body.goal_id,'g');
   if(path==='/actions/source.goal.edit'){assert.equal(body.expected_revision,3);assert.equal(body.title,'Updated design focus');edited=true;return {json:{id:'v2',revision:4}}}
   if(path==='/actions/source.goal.follow'){assert.equal(body.version_id,'v2');applied=true;return {json:{status:'running',activated:true}}}
   throw new Error(`Unexpected write: ${path}`);
  }};
  const {page,unknown,errors,writes}=await open(width,fixture);
  try{
   await page.goto(`${baseUrl}/spaces/s/library/reading`);
   const outer=page.locator('[data-reading-row]').filter({has:page.getByRole('heading',{name:row.title})});await outer.waitFor();
   const outerBar=outer.getByRole('progressbar');assert.equal(await outerBar.getAttribute('aria-valuenow'),'65');
   const outerStyle=await outer.locator('h2').evaluate(el=>{const s=getComputedStyle(el);return {font:s.fontSize,line:s.lineHeight,weight:s.fontWeight}});
   await page.goto(`${baseUrl}/spaces/s/library/reading/goals/g`);
   await page.getByRole('link',{name:zh?'查看相关文章':'View collected articles',exact:true}).click();
   const card=page.locator('[data-reading-row]').filter({has:page.getByRole('heading',{name:row.title})});await card.waitFor();
   assert.deepEqual(await card.locator('h2').evaluate(el=>{const s=getComputedStyle(el);return {font:s.fontSize,line:s.lineHeight,weight:s.fontWeight}}),outerStyle);
   const bar=card.getByRole('progressbar');assert.equal(await bar.getAttribute('aria-valuenow'),'65');
   const bounds=await bar.evaluate(el=>{const track=el.getBoundingClientRect(),card=el.parentElement.getBoundingClientRect(),fill=el.firstElementChild.getBoundingClientRect();return {track:track.width,card:card.width,bottom:card.bottom-track.bottom,ratio:fill.width/track.width}});
   assert.ok(bounds.track>=bounds.card-3,'track spans the whole card, not its text column');assert.ok(Math.abs(bounds.bottom)<=2);assert.ok(Math.abs(bounds.ratio-.65)<.01);
   await page.getByRole('button',{name:zh?'紧凑':'Compact',exact:true}).click();
   assert.equal(await card.getByRole('progressbar').getAttribute('aria-valuenow'),'65');
   await page.getByRole('button',{name:zh?'舒适':'Comfortable',exact:true}).click();
   if(shots)await page.screenshot({path:`${shots}/unified-${theme}-${locale}-${width}.png`,fullPage:true});
   await page.goBack();
   const edit=page.getByRole('button',{name:zh?'调整关注':'Adjust following',exact:true});await edit.click();
   const dialog=page.getByRole('dialog');await dialog.waitFor();
   await dialog.getByRole('textbox',{name:zh?'主题名称':'Topic title',exact:true}).fill('Updated design focus');
   await dialog.getByRole('textbox',{name:zh?'分析问题与要求':'Analysis questions and requirements',exact:true}).fill('Compare actual architecture with the project baseline.');
   const dialogRect=await dialog.evaluate(async el=>{await Promise.all(el.getAnimations().map(a=>a.finished.catch(()=>{})));const r=el.getBoundingClientRect();return {left:r.left,top:r.top,right:r.right,bottom:r.bottom}});
   assert.ok(dialogRect.left>=-1&&dialogRect.top>=-1&&dialogRect.right<=width+1&&dialogRect.bottom<=901,'editor remains within the viewport after its opening transition');
   if(shots)await page.screenshot({path:`${shots}/edit-${theme}-${locale}-${width}.png`,fullPage:true,animations:'disabled'});
   await dialog.getByRole('button',{name:zh?'保存草稿':'Save draft',exact:true}).click();await dialog.waitFor({state:'hidden'});
   assert.equal(writes.length,1,'save creates a draft only, without an Agent call or follow activation');
   await page.getByRole('button',{name:zh?'应用调整后的方案':'Apply adjusted plan',exact:true}).click();
   await page.getByRole('button',{name:zh?'应用调整后的方案':'Apply adjusted plan',exact:true}).waitFor({state:'hidden'});
   assert.equal(applied,true);
   await edit.click();
   const discussionName=zh?'对话调整':'Discuss changes';
   await dialog.getByRole('tab',{name:discussionName,exact:true}).click();
   await dialog.getByRole('tabpanel',{name:discussionName,exact:true}).locator('textarea').waitFor();
   assert.equal(writes.length,2,'opening discussion does not send a model request');
   const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth);assert.equal(overflow,false);
   assert.deepEqual(errors,[]);assert.deepEqual(unknown.filter(path=>!path.startsWith('/sources/goal-setup/')),[]);
  }finally{await page.close()}
 }
});

test('a slowed topic offers its confirmed rate back, never faster, and shows a rule set in a conversation, in both themes',async()=>{
 for(const theme of ['light','dark'])for(const locale of ['en','zh-CN'])for(const width of [390,1280]){
  const zh=locale==='zh-CN'
  const fixture={locale,theme,detail:()=>{
   const d=detail(followState({phase:'scheduled',health:'ok',sources:[src({status:'active',health:'ok',error:null,attention:null,resolvable_by:null})]}),{status:'active'})
   d.goal.budget_json={...d.goal.budget_json,interval_seconds:259200}
   d.goal.compatibility_json={schedule:{kind:'calendar',times:['09:00'],weekdays:[1,2,3,4,5],timezone:'Europe/Berlin'}}
   return d
  },view:()=>view(),write:(path,body)=>{assert.equal(path,'/actions/source.goal.feedback');return {json:{applied:true,duplicate:false,kind:body.kind,affected:0}}}}
  const {page,errors,writes}=await open(width,fixture)
  try{
   await page.goto(`${baseUrl}/spaces/s/library/reading/goals/g`)
   const rule=page.getByTestId('topic-rule');await rule.waitFor()
   assert.match(await rule.innerText(),zh?/09:00.*Europe\/Berlin.*不会比你确认的频率更频繁/s:/09:00.*Europe\/Berlin.*never more often than you confirmed/s)
   const manage=page.locator('section[aria-labelledby="topic-manage"]');await manage.scrollIntoViewIfNeeded()
   assert.equal(await manage.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true,'no horizontal overflow')
   if(shots)await manage.screenshot({path:`${shots}/frequency-${theme}-${locale}-${width}.png`})
   await manage.getByRole('button',{name:zh?'应用':'Apply',exact:true}).click()
   await page.waitForTimeout(300)
   assert.deepEqual(writes.map(w=>({kind:w.body.kind,schedule:w.body.schedule})),[{kind:'schedule',schedule:{kind:'interval',every_minutes:1440}}])
   assert.deepEqual(errors,[])
  }finally{await page.close()}
 }
})

test('REPORTED: a Channel topic shows its Source’s latest check below as above and offers no feedback its server refuses, in both themes',async()=>{
 for(const theme of ['light','dark'])for(const locale of ['en','zh-CN'])for(const width of [390,1280]){
  const zh=locale==='zh-CN'
  const channel=()=>{
   const d=detail(followState({collector:'channel',phase:'scheduled',health:'ok',sources:[src({binding_id:'ch',status:'active',health:'ok',error:null,attention:null,resolvable_by:null,retryable:false,last_success_at:'2026-10-29T01:10:29Z'})],results:{...results,last_outcome:'no_new',last_new_items:0,last_success_at:'2026-10-29T01:10:29Z'}}))
   Object.assign(d.goal,{agent_id:null,runtime_profile_id:null,current_version_id:null,active_version_id:null,follow_json:null,display:{version_id:null,title:'arXiv — Monitor',summary:null},intent_json:{intent:'arXiv — Monitor',includes:[],excludes:[]},compatibility_json:{collector:'channel',channel_label:'arXiv — Monitor',original_intent_known:false,scheduler_owner:'legacy'}})
   return {...d,versions:[],bindings:[],runs:[]}
  }
  const {page,unknown,errors,writes}=await open(width,{locale,theme,detail:channel,view:()=>view(),write:()=>({status:500,json:{}})})
  try{
   await page.goto(`${baseUrl}/spaces/s/library/reading/goals/g`)
   const checks=page.locator('section[aria-labelledby="topic-executions"]');await checks.waitFor()
   assert.equal(await checks.getByRole('heading').innerText(),zh?'最近一次检查':'Latest check')
   await checks.getByText(zh?'上次检查没有新内容':'Last check found nothing new',{exact:true}).waitFor()
   assert.equal(await page.getByText(zh?'尚无采集检查记录。':'No collection check has been recorded yet.').count(),0,'no claim that it never checked')
   const manage=page.locator('section[aria-labelledby="topic-manage"]')
   assert.equal(await manage.getByRole('textbox').count(),0,'no excluded word the server refuses without a follow')
   assert.equal(await manage.getByRole('combobox').count(),0,'no frequency the server refuses without a follow')
   assert.ok((await manage.getByRole('link',{name:zh?'在来源设置中修改':'Change in Source settings'}).getAttribute('href')).endsWith('/sources/c'))
   assert.ok(await manage.getByRole('button',{name:zh?'暂停':'Pause'}).isEnabled())
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,'no horizontal overflow')
   if(width===390){
    // Scrolled as far as it goes, the phone launchers sit over the lower right: every character of the hint stays visible and the link stays clickable.
    await manage.evaluate(el=>el.scrollIntoView({block:'start'}))
    const hidden=await manage.locator('[data-testid="topic-channel-hint"] p').evaluate(p=>{const node=p.firstChild,out=[];for(let i=0;i<node.length;i++){if(!node.data[i].trim())continue;const r=document.createRange();r.setStart(node,i);r.setEnd(node,i+1);const b=r.getBoundingClientRect();const hit=document.elementFromPoint(b.left+b.width/2,b.top+b.height/2);if(!p.contains(hit))out.push(node.data[i])}return out.join('')})
    assert.equal(hidden,'','no hint character under a floating launcher')
    await manage.getByRole('link',{name:zh?'在来源设置中修改':'Change in Source settings'}).click({trial:true,timeout:2000})
    if(shots)await page.screenshot({path:`${shots}/end-${locale}-${theme}.png`})
   }
   if(shots)await page.screenshot({path:`${shots}/channel-${theme}-${locale}-${width}.png`,fullPage:true})
   if(shots){await manage.scrollIntoViewIfNeeded();await manage.screenshot({path:`${shots}/channel-manage-${theme}-${locale}-${width}.png`})}
   assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);assert.deepEqual(unknown.filter(p=>!p.startsWith('/proposals')&&p!=='/me/agent-attention/stream'&&!p.startsWith('/sources/goal-setup/')),[])
  }finally{await page.close()}
 }
})
