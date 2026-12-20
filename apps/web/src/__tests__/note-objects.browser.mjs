import assert from 'node:assert/strict'
import {before,after,test} from 'node:test'
import {chromium} from 'playwright-core'
import {preview} from 'vite'
let server,browser,url
before(async()=>{server=await preview({configFile:false,preview:{host:'127.0.0.1',port:0}});url=`http://127.0.0.1:${server.httpServer.address().port}`;browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE})})
after(async()=>{await browser?.close();if(server)await new Promise(r=>server.httpServer.close(r))})
for(const [locale,theme,width]of [['en','light',1600],['en','dark',1280],['zh-CN','light',390]])test(`Notes parent, paragraph links, saved query and live embed (${locale}, ${width}px)`,async()=>{
 const context=await browser.newContext({viewport:{width,height:1000},serviceWorkers:'block',permissions:['clipboard-read','clipboard-write']});await context.addInitScript(({locale,theme})=>{localStorage.setItem('rainver:locale',locale);localStorage.setItem('rainver:theme',theme)},{locale,theme});const page=await context.newPage();const space='personal-note',now='2026-11-06T12:00:00Z',errors=[];page.on('pageerror',e=>errors.push(e.message));
 const sample = 'The field notes describe how the team grouped interview responses and checked the draft against the original transcripts. Each observation stays with its source so the next reviewer can follow the reasoning and add a reference. Reviewed working text';
 let current={id:'note-1',space_id:space,title:'Original note',status:'active',version:1,primary_project_id:null,project_role:null,role_project_id:null,content_format:'prosemirror_json',content_schema_version:1,content_json:{type:'doc',content:[{type:'paragraph',attrs:{blockId:'one'},content:[{type:'text',text:sample}]}]},plain_text:sample,excerpt:null,placements:[{collection_id:'inbox',sort_order:0}],created_at:now,updated_at:now},writes=0,drop=true;
 const target = {
  ...current,
  id: 'note-2',
  title: 'Reference destination',
  content_json: { type: 'doc', content: [
   { type: 'paragraph' },
   { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Field observations' }] },
   { type: 'bulletList', content: [{ type: 'listItem', content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'Review the source note' }] },
    { type: 'bulletList', content: [{ type: 'listItem', content: [
     { type: 'paragraph', content: [{ type: 'text', text: 'Compare the exact paragraph' }] },
     { type: 'bulletList', content: [{ type: 'listItem', content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Record the finding' }] },
     ] }] },
    ] }] },
   ] }] },
  ] },
  plain_text: '',
 };
 const otherSpace = 'other-note-space';
 const otherNote = { ...target, id: 'other-note', space_id: otherSpace, title: 'Other Space note' };
 let queryReadable = true;
 let queryRequests = 0;
 let sourceReads = 0;
 const targetPath = `/spaces/${space}/knowledge/notes/${target.id}`;
 const linkedParagraph = () => current.content_json.content.find(block =>
  block.content?.some(node => node.marks?.some(mark =>
   mark.type === 'link' && mark.attrs.href === targetPath)));
 const wikiPath = `/spaces/${space}/knowledge/wiki/wiki-target`;
 let wikiReadable = true;
 const collections=[{id:'inbox',space_id:space,name:'Inbox',parent_id:null,sort_order:0,is_system:true,is_hidden:false,system_role:'inbox',created_at:now,updated_at:now}];const keys=[];const receipts=new Map();
 await page.route('**/api/v1/**',async route=>{const path=new URL(route.request().url()).pathname.replace('/api/v1','');let data;
 if(path==='/me')data={id:'owner',name:'Owner',default_space_id:space,instance_role:'admin',is_instance_admin:true};
 else if(path==='/me/spaces')data=[{id:space,name:'My Personal',type:'personal',role:'owner'},{id:otherSpace,name:'Other Space',type:'team',role:'owner'}];
 else if(path==='/plugins/effective')data={plugins:{}};
 else if(path==='/notes/collections')data=collections;
 else if(path==='/knowledge/notes'){
  const query = new URL(route.request().url()).searchParams.get('q');
  const items = [current, target].filter(note => !query || note.title.includes(query));
  data = { items, total: items.length, limit: 100, offset: 0 };
 }
 else if(path==='/knowledge/items/wiki-target')data={
  id:'wiki-target',title:'Wiki reference target',tags:[],source_refs:[],aliases:[],status:'active',
  content:'Wiki entry',content_format:'markdown',visibility:'private',owner_user_id:'owner',version:1,
  created_at:now,updated_at:now,
 };
 else if(path==='/knowledge/items/wiki-target/relations')data=[];
 else if(path==='/knowledge/block-backlinks/object/wiki-target'){
  assert.equal(route.request().headers()['x-rainver-space-id'],space);
  if(!wikiReadable)return route.fulfill({status:404,json:{detail:'Unavailable'}});
  const block=current.content_json.content.find(block=>block.content?.some(node=>node.marks?.some(mark=>
   mark.type==='link'&&mark.attrs.href===url+wikiPath)));
  data=block?[{note_id:current.id,block_id:block.attrs.blockId,title:current.title,excerpt:'Citing paragraph'}]:[];
 }
 else if(path==='/knowledge/notes/query'){
  queryRequests++;
  const request = route.request().postDataJSON();
  assert.equal(route.request().headers()['x-rainver-space-id'], space);
  assert.ok([current.id, target.id].includes(request.host_note_id));
  if (!queryReadable) return route.fulfill({status:404,json:{detail:'Query unavailable'}});
  data={items:[{id:target.id,title:target.title,excerpt:'Live summary fixture',status:'active'}],has_more:false};
 }
 else if(path==='/knowledge/notes/note-1/block-reference'){
  sourceReads++;
  const id = new URL(route.request().url()).searchParams.get('block_id');
  const block = current.content_json.content.find(candidate => candidate.attrs?.blockId === id);
  if (!block) return route.fulfill({status:404,json:{detail:'Block unavailable'}});
  const etag = `"${current.version}"`;
  if (route.request().headers()['if-none-match'] === etag) return route.fulfill({status:304});
  return route.fulfill({status:200,headers:{etag},json:{
   version:current.version,content_json:{type:'doc',content:[block]},
  }});
 }
 else if(path==='/knowledge/notes/other-note')data=otherNote;
 else if(path==='/knowledge/notes/note-1')data=current;
 else if(path==='/knowledge/notes/note-2')data=target;
 else if(path==='/knowledge/notes/note-2/block-backlinks'){
  const blockId = linkedParagraph()?.attrs?.blockId;
  data = blockId
   ? [{ note_id: current.id, block_id: blockId, title: current.title, excerpt: current.plain_text }]
   : [];
 }
 else if(path==='/actions/knowledge.note.update'){
  const key=route.request().headers()['idempotency-key'],input=route.request().postDataJSON();keys.push(key);assert.ok(key);
  if(!receipts.has(key)){
   const note=[current,target,otherNote].find(note=>note.id===input.note_id);
   writes++;Object.assign(note,input.changes,{version:note.version+1});
   receipts.set(key,{status:'succeeded',data:{id:note.id,space_id:space,version:note.version,project_ids:[]}});
  }
  data=receipts.get(key);if(drop){drop=false;return route.abort('failed')}
 }
 else if(path==='/actions/knowledge.collection.create'){const input=route.request().postDataJSON();const row={...input,space_id:space,system_role:'normal',is_system:false,is_hidden:false,created_at:now,updated_at:now};collections.push(row);data={status:'succeeded',data:{id:row.id,space_id:space,deleted:false,project_ids:[]}}}
 else if(/^\/knowledge\/notes\/note-[12]\/(links|backlinks|shares)$/.test(path)||path==='/focus-areas')data=[];
 else if(path==='/projects'||path==='/rooms/pending-approvals')data={items:[],total:0,limit:100,offset:0};
 else if(path==='/me/agent-attention/snapshot')data={type:'attention.snapshot',seq:1,version:'note',unread_count:0,page:{items:[],total:0,limit:100,offset:0},notices:[]};
 else if(path==='/me/agent-attention/stream')return route.fulfill({status:503,body:''});
 else return route.fulfill({status:404,json:{detail:'Unavailable in fixture'}});
 return route.fulfill({status:path==='/actions/knowledge.collection.create'?201:200,json:data});
 });
 try{
 await page.goto(`${url}/spaces/${space}/knowledge/notes/note-1`);const title=page.getByLabel('Note title',{exact:true});await title.fill('Retried note');await page.getByRole('button',{name:locale === 'zh-CN' ? '重试' : 'Retry',exact:true}).click();await page.getByText(locale === 'zh-CN' ? '已保存' : 'Saved',{exact:true}).waitFor();assert.equal(writes,1);assert.equal(keys.length,2);assert.equal(keys[0],keys[1]);
 const edited=page.waitForResponse(r=>r.url().endsWith('/actions/knowledge.note.update')&&r.status()===200);await title.fill('Changed note');await edited;
 assert.equal(writes,2);assert.notEqual(keys[2],keys[1]);
 if(width>1000){await page.getByRole('button',{name:/new folder/i}).first().click();await page.getByPlaceholder('Folder name').fill('Ideas');await page.getByRole('button',{name:'Save',exact:true}).click();await page.getByText('Ideas',{exact:true}).first().waitFor();assert.equal(collections.length,2)}
 const editor = page.locator('.tiptap');
 const bodyParagraph = editor.locator(':scope > p').first();
 const pane = page.locator('[data-note-scroll-pane]');
 const paneBox = await pane.boundingBox();
 const bodyBox = await bodyParagraph.boundingBox();
 const titleBox = await title.boundingBox();
 const surfaceBox = await editor.boundingBox();
 const gutter = bodyBox.x - paneBox.x;
 assert.ok(gutter > 0);
 assert.ok(bodyBox.width <= 832);
 assert.ok(Math.abs(paneBox.width - bodyBox.width - 2 * gutter) <= 1);
 for (const box of [titleBox, surfaceBox]) {
  assert.ok(Math.abs(box.x - bodyBox.x) <= 1 && Math.abs(box.width - bodyBox.width) <= 1);
 }
 assert.ok(await pane.evaluate(el => el.scrollWidth === el.clientWidth &&
  document.documentElement.scrollWidth === window.innerWidth));
 // Click the end of the final visual line, in the newly usable area on desktop.
 await bodyParagraph.click({position:{x:bodyBox.width - 3, y:bodyBox.height - 5}});
 assert.ok(await bodyParagraph.evaluate(el => el.contains(getSelection()?.anchorNode)));
 await page.keyboard.insertText(' @Reference');
 const result = page.locator('[data-inline-note-results]').getByRole('button', { name: target.title, exact: true });
 await result.waitFor();
 const resultBox = await result.boundingBox();
 assert.ok(resultBox && resultBox.x >= 0 && resultBox.x + resultBox.width <= width);
 await result.click();
 await page.waitForFunction(path =>
  document.querySelector('.tiptap a')?.getAttribute('href') === path, targetPath);
 await page.getByText(locale === 'zh-CN' ? '已保存' : 'Saved', { exact: true }).waitFor();
 assert.equal(linkedParagraph()?.attrs?.blockId, 'one');

 await page.goto(`${url}${targetPath}`);
 const backlinkLabel = /^(Backlinks|反向链接)$/;
 const references = pane.getByRole('region', { name: backlinkLabel });
 const backlink = references.getByRole('link', { name: current.title, exact: true });
 await backlink.waitFor();
 assert.equal(await backlink.getAttribute('href'), `/spaces/${space}/knowledge/notes/note-1#note-block-one`);
 await references.getByText(current.plain_text, { exact: true }).waitFor();
 const nested = editor.locator('li > ul');
 assert.equal(await nested.count(), 2);
 for (const level of await nested.all()) {
  assert.ok(await level.evaluate(list => {
   const guide = getComputedStyle(list, '::before');
   const parent = list.previousElementSibling.getBoundingClientRect();
   const rect = list.getBoundingClientRect();
   const x = rect.left + parseFloat(guide.insetInlineStart);
   return guide.content !== 'none' && parseFloat(guide.height) >= rect.height - 1 &&
    Math.abs(parent.bottom - rect.top) <= 1 && x < parent.left && x > parent.left - parseFloat(guide.fontSize) * 1.5;
  }));
 }
 if (process.env.NOTE_QUERY_SCREENSHOTS) {
  await page.screenshot({ path: `${process.env.NOTE_QUERY_SCREENSHOTS}/notes-backlinks-${width}.png` });
 }
 if (width >= 1000) {
  const parent = editor.getByText('Review the source note', { exact: true });
  const child = editor.getByText('Compare the exact paragraph', { exact: true });
  const grip = page.getByRole('button', { name: 'Note actions' });
  const original = await editor.evaluate(el => el.editor.getJSON());
  await parent.hover();
  await grip.click();
  await page.getByRole('button', { name: 'Fold branch' }).click();
  await child.waitFor({ state: 'hidden' });
  await parent.hover();
  await grip.click();
  await page.getByRole('button', { name: 'Expand', exact: true }).click();
  await child.hover();
  await grip.click();
  await page.getByRole('button', { name: 'Focus branch' }).click();
  await parent.waitFor({ state: 'hidden' });
  assert.ok(await child.isVisible());
  await page.getByRole('button', { name: 'Show outline', exact: true }).click();
  await parent.waitFor();
  assert.deepEqual(await editor.evaluate(el => el.editor.getJSON()), original);
 }
 await page.getByRole('button', { name: backlinkLabel }).click();
 const backlinksHeading = references.getByRole('heading', { name: backlinkLabel });
 assert.ok(await backlinksHeading.evaluate(heading => heading.ownerDocument.activeElement === heading));
 if (process.env.NOTE_QUERY_SCREENSHOTS) {
  const geometry = await page.evaluate(() => {
   const selectors = { pane: '[data-note-scroll-pane]', title: '[aria-label="Note title"]',
    body: '[data-note-scroll-pane] .tiptap', references: '[data-note-scroll-pane] section:has(h2[tabindex="-1"])',
    list: '[data-note-scroll-pane] .tiptap li > p', nestedList: '[data-note-scroll-pane] .tiptap li li > p' };
   return Object.fromEntries(Object.entries(selectors).map(([name, selector]) => {
    const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
    return [name, { x, y, width, height }];
   }));
  });
  console.log(`Notes editor geometry (${locale}, ${theme}, ${width}px)`, JSON.stringify(geometry));
 }
 await backlink.click();
 const paragraph = editor.locator('p.note-block-highlight');
 await paragraph.waitFor();
 assert.match(await paragraph.innerText(), /Reviewed working text Reference destination/);
 assert.equal(new URL(page.url()).hash, '#note-block-one');

 await page.goto(url+wikiPath);
 const copy = page.getByRole('button',{name:/^(Copy link for Notes|复制笔记引用链接)$/});
 await copy.click();
 assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),url+wikiPath);
 const copyBox=await copy.boundingBox();
 assert.ok(copyBox&&copyBox.x>=0&&copyBox.x+copyBox.width<=width);
 await page.goto(`${url}/spaces/${space}/knowledge/notes/${current.id}`);
 await page.getByLabel('Note title',{exact:true}).waitFor();
 await editor.press('End');
 await page.keyboard.insertText(' ');
 await editor.press('Control+v');
 await editor.locator(`a[href="${url+wikiPath}"]`).waitFor();
 await page.getByText(locale === 'zh-CN' ? '已保存' : 'Saved',{exact:true}).waitFor();
 await page.goto(url+wikiPath);
 await page.getByRole('button',{name:/^(Citing notes|引用此内容的笔记)$/}).click();
 const wikiBacklink=page.getByRole('link',{name:current.title,exact:true});
 await wikiBacklink.waitFor();
 const shots=process.env.NOTE_QUERY_SCREENSHOTS;
 if(shots)await page.screenshot({path:`${shots}/wiki-citing-notes-${width}.png`});
 wikiReadable=false;
 await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
 await wikiBacklink.waitFor({state:'detached'});
 assert.equal(await page.getByText('Citing paragraph').count(),0);
 wikiReadable=true;
 await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
 await wikiBacklink.click();
 await editor.locator('p.note-block-highlight').waitFor();

 // Add a query to a pre-existing document and save its filters through normal autosave.
 const insert = page.getByRole('button',{name:/^(Insert|插入)$/});
 await insert.click();
 await page.getByRole('button',{name:/^(Note query|笔记查询)$/}).click();
 await page.getByRole('button',{name:/^(Edit query|编辑查询)$/}).click();
 await page.getByRole('textbox',{name:/^(Keyword|关键词)$/}).fill('fixture');
 await page.getByRole('button',{name:/^(View|视图)$/}).click();
 await page.getByRole('option',{name:/^(Table|表格)$/}).click();
 await page.getByRole('button',{name:/^(Apply filters|应用筛选)$/}).click();
 const table = page.getByRole('table',{name:/^(Note query|笔记查询)$/});
 await table.getByText('Live summary fixture').waitFor();
 await page.getByText(locale === 'zh-CN' ? '已保存' : 'Saved',{exact:true}).waitFor();
 let savedQuery = current.content_json.content.find(block => block.type === 'noteQuery');
 assert.ok(savedQuery?.attrs.blockId);
 assert.equal(savedQuery.attrs.q,'fixture');
 assert.equal(savedQuery.attrs.view,'table');
 assert.ok(!JSON.stringify(current.content_json).includes('Live summary fixture'));
 await page.goto(`${url}/spaces/${space}/knowledge/notes/${current.id}`);
 await table.getByText('Live summary fixture').waitFor();

 // Real Chromium shortcuts serialize the document selection through ProseMirror.
 await editor.press('Control+a');
 await editor.press('Control+c');
 const clipboard = await page.evaluate(async () => {
  const [item] = await navigator.clipboard.read();
  return {
   html: await (await item.getType('text/html')).text(),
   text: await navigator.clipboard.readText(),
  };
 });
 assert.match(clipboard.html, /data-rainver-note-query/);
 assert.match(clipboard.html, /fixture/);
 assert.doesNotMatch(clipboard.html, /Live summary fixture|Reference destination<\/td>/);
 assert.doesNotMatch(clipboard.text, /Live summary fixture/);
 assert.ok(!clipboard.html.includes(savedQuery.attrs.blockId));

 await editor.press('Control+x');
 await table.waitFor({state:'detached'});
 await editor.press('Control+v');
 await table.getByText('Live summary fixture').waitFor();
 await page.getByText(locale === 'zh-CN' ? '已保存' : 'Saved',{exact:true}).waitFor();
 const pasted = current.content_json.content.find(block => block.type === 'noteQuery');
 const {blockId: originalId, ...definition} = savedQuery.attrs;
 const {blockId: pastedId, ...pastedDefinition} = pasted.attrs;
 assert.ok(pastedId && pastedId !== originalId);
 assert.deepEqual(pastedDefinition, definition);
 assert.equal(pasted.content, undefined);
 savedQuery = pasted;
 await page.reload();
 await table.getByText('Live summary fixture').waitFor();

 // The parent Notes workspace remains usable with the table at both widths.
 const tableBox = await table.boundingBox();
 assert.ok(tableBox && tableBox.x >= 0 && tableBox.x + tableBox.width <= width);
 const paragraphBox = await editor.locator(':scope > p').first().boundingBox();
 assert.ok(Math.abs((await insert.boundingBox()).x - titleBox.x) <= 1);
 assert.ok(Math.abs(titleBox.x - paragraphBox.x) <= 1);
 const queryBox = await table.locator('xpath=ancestor::*[@data-node-view-wrapper][1]').boundingBox();
 assert.ok(Math.abs(queryBox.x - paragraphBox.x) <= 1 && Math.abs(queryBox.width - paragraphBox.width) <= 1);
 const capture = process.env.NOTE_QUERY_SCREENSHOTS;
 if(capture) await page.screenshot({path:`${capture}/notes-query-${width}.png`});

 await page.goto(`${url}/spaces/${otherSpace}/knowledge/notes/${otherNote.id}`);
 await page.getByLabel('Note title',{exact:true}).waitFor();
 const beforeReplay = queryRequests;
 await editor.press('Control+v');
 await editor.getByText(/Reviewed working text/).waitFor();
 await page.getByText(locale === 'zh-CN' ? '已保存' : 'Saved',{exact:true}).waitFor();
 assert.equal(queryRequests,beforeReplay);
 assert.ok(!otherNote.content_json.content.some(block => block.type === 'noteQuery'));

 await page.goto(`${url}${targetPath}`);
 await page.getByRole('button',{name:/^(Embed note block|嵌入笔记块)$/}).click();
 const dialog=page.getByRole('dialog');
 await dialog.getByRole('textbox',{name:/^(Block link|块链接)$/}).fill(
  `${url}/spaces/${space}/knowledge/notes/${current.id}#note-block-${savedQuery.attrs.blockId}`,
 );
 await dialog.getByRole('button',{name:/^(Embed note block|嵌入笔记块)$/}).click();
 await table.getByText('Live summary fixture').waitFor();
 await page.getByText(locale === 'zh-CN' ? '已保存' : 'Saved',{exact:true}).waitFor();
 const embedBox = await editor.locator('[data-note-block-preview]').boundingBox();
 assert.ok(Math.abs(embedBox.x - bodyBox.x) <= 1 && Math.abs(embedBox.width - bodyBox.width) <= 1);
 if(capture) await page.screenshot({path:`${capture}/notes-query-embed-${width}.png`});
 const beforeReading = {queryRequests,sourceReads};
 await page.getByRole('button',{name:/^(Read|阅读)$/}).click();
 await page.getByRole('button',{name:/^(Edit|编辑)$/}).click();
 await table.getByText('Live summary fixture').waitFor();
 assert.deepEqual({queryRequests,sourceReads},beforeReading);

 const beforeDenial = {queryRequests,sourceReads};
 queryReadable=false;
 await page.evaluate(() => {
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('focus'));
 });
 await page.getByRole('status').filter({hasText:/Query unavailable|查询不可用/}).waitFor();
 assert.equal(await page.getByText('Live summary fixture').count(),0);
 assert.equal(queryRequests,beforeDenial.queryRequests+1);
 assert.equal(sourceReads,beforeDenial.sourceReads+1);
 assert.deepEqual(errors,[]);
 }catch(e){console.error(page.url(),(await page.locator('body').innerText()).slice(-1800));throw e}finally{await context.close()}
})
