'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {cursor,advance} = require('../tools/odysseia/v2/cursor.cjs');
const source='https://discord.com/channels/1380075940285124724/1470396757081985189';
const id=n=>(1584174445671481425n+BigInt(n)).toString();
const state=(opts={})=>cursor({kind:'messages',source,...opts});
const windowOf=(numbers,opts={})=>({kind:'messages',source,status:'ok',
  items:numbers.map(n=>({id:id(n),text:'private-body-'+n})),...opts});
test('相邻窗口乱序去重、保持雪花ID精度',()=>{
  const a=advance(state(),windowOf([2,0,1,1]));
  assert.deepEqual(a.items.map(x=>x.id),[id(0),id(1),id(2)]);
  const b=advance(a.state,windowOf([1,2,3,4]));
  assert.equal(b.added,2);
  assert.equal(b.unique,5);
  assert.equal(b.state.oldest,id(0));
  assert.equal(b.state.newest,id(4));
  assert.equal(a.state.seen.length,3);
});
test('断点序列化不保存正文，恢复后不重复返回',()=>{
  const a=advance(state({direction:'previous'}),windowOf([5,6,7]));
  const saved=JSON.stringify(a.state);
  assert.ok(!saved.includes('private-body-'));
  const b=advance(JSON.parse(saved),windowOf([3,4,5]));
  assert.equal(b.added,2);
  assert.equal(b.state.direction,'previous');
  assert.equal(b.state.oldest,id(3));
});
test('来源与类型隔离，非法ID拒绝',()=>{
  assert.throws(()=>advance(state(),windowOf([1],{source:source+'/other'})),/mismatch/);
  assert.throws(()=>advance(state(),windowOf([1],{kind:'forum'})),/mismatch/);
  assert.throws(()=>advance(state(),windowOf([],{items:[{id:123}]})),/invalid item/);
  assert.throws(()=>state({maxSteps:51}));
  assert.throws(()=>state({maxSeen:5001}));
});
test('三个无进展窗口停止而不宣称读完',()=>{
  let r=advance(state(),windowOf([1]));
  for(let n=0;n<3;n++)r=advance(r.state,windowOf([1],{moved:false}));
  assert.equal(r.stop,'stalled');
  assert.equal(r.complete,false);
  assert.throws(()=>advance(r.state,windowOf([2])),/stopped/);
});
test('加载中及实际位移不误判停滞',()=>{
  let r=advance(state(),windowOf([1]));
  for(let n=0;n<4;n++)r=advance(r.state,windowOf([1],{loading:true,confirmedEnd:true}));
  assert.equal(r.stop,null);
  r=advance(r.state,windowOf([1],{moved:true}));
  assert.equal(r.state.stalls,0);
  assert.equal(r.complete,false);
});
test('只有可靠终点信号才能标记完成',()=>{
  const r=advance(state(),windowOf([1,2],{confirmedEnd:true}));
  assert.equal(r.complete,true);
  assert.equal(r.stop,'confirmed_end');
});
test('固定步数和容量上限只表示预算耗尽',()=>{
  const a=advance(state({maxSteps:1}),windowOf([1]));
  assert.equal(a.stop,'step_budget');
  assert.equal(a.complete,false);
  const b=advance(state({maxSeen:2}),windowOf([1,2,3]));
  assert.equal(b.stop,'capacity');
  assert.equal(b.added,2);
  assert.equal(b.complete,false);
});
test('权限提示与未就绪窗口不污染已有游标',()=>{
  const a=advance(state(),windowOf([1,2]));
  for(const status of ['not_ready','age_gate','access_denied','dialog_blocked']){
    const b=advance(a.state,windowOf([3],{status}));
    assert.equal(b.status,status);
    assert.deepEqual(b.state,a.state);
    assert.equal(b.items.length,0);
  }
});
test('论坛按页面顺序去重而非消息时间排序',()=>{
  const r=advance(state({kind:'forum'}),windowOf([3,1,2,1],{kind:'forum'}));
  assert.deepEqual(r.items.map(x=>x.id),[id(3),id(1),id(2)]);
});
const {build,check}=require('../tools/odysseia/v2/query.cjs');
test('实测高级检索语法与搜索框可见关键词分离',()=>{
  const options={keyword:'酒馆助手',minLikes:1000,tag:'酒馆扩展',authorId:'881156777108983858'};
  const q=build(options);
  assert.equal(q.q,'$likes:1000+$ $tag:酒馆扩展$ $author:881156777108983858$ 酒馆助手');
  assert.equal(decodeURIComponent(q.queryEncoded),q.q);
  assert.equal(new URL(q.url).searchParams.get('q'),q.q);
  assert.equal(check(options,q.url,'酒馆助手'),'matched');
  assert.equal(check(options,q.url,'错误关键词'),'not_ready');
  assert.equal(check(options,q.url+'&q=other','酒馆助手'),'wrong_query');
  assert.equal(check(options,q.url.replace('relevance','other'),'酒馆助手'),'wrong_query');
});
test('查询参数不允许控制字符或条件注入',()=>{
  for(const keyword of ['','$tag:abc$','＄author:123＄','a\nb','a\u007fb'])
    assert.throws(()=>build({keyword}));
  assert.throws(()=>build({keyword:'a',authorId:123}));
  assert.throws(()=>build({keyword:'a',minLikes:-1}));
  assert.throws(()=>build({keyword:'a',tag:'x$ $likes:3+'}));
  assert.throws(()=>build({keyword:'a',unsupported:true}));
});
test('特殊符号不会扩展成第二个URL参数',()=>{
  const args={keyword:'C++ & VCP#搜索'};
  const u=new URL(build(args).url);
  assert.equal(u.searchParams.get('q'),args.keyword);
  assert.equal(u.hash,'');
  assert.equal([...u.searchParams].length,2);
  assert.equal(check(args,u.href,args.keyword),'matched');
});
test('搜索续读：已挂载72条时跳过前48条，下一批无重复且不跨查询',async()=>{
  const vm=require('node:vm');
  const {code}=require('../tools/odysseia/v2/search.cjs');
  const script=new vm.Script('(async()=>{\n'+code+'\n})()');
  let count=24,keyword='VCP';
  const sc={clientWidth:459,clientHeight:660,scrollTop:0,scrollHeight:1000,
    scrollTo(){count=Math.min(96,count+24);this.scrollTop+=1000;this.scrollHeight+=1000;}};
  const card=i=>({closest:()=>sc,getAttribute:()=>String(Math.floor(i/24)+1),
    querySelectorAll:()=>[{href:'https://discord.com/channels/1134557553011998840/'+id(i)}],
    querySelector:s=>s.includes('aria-label')?{getAttribute:()=>s.includes('查看作者')?'查看作者：Alice':'预览帖子：示例'}:null});
  const document={body:{innerText:'找到 96 条结果'},querySelector:()=>({value:keyword}),
    querySelectorAll:s=>s.startsWith('article')?Array.from({length:count},(_,i)=>card(i)):[]};
  const context=()=>vm.createContext({location:new URL(build({keyword}).url),document,URL,setTimeout:fn=>fn()});
  const ctx=context();
  const run=()=>script.runInContext(ctx,{timeout:1000});
  const a=await run();
  assert.equal(a.unique,48);
  assert.equal(a.stop,'capacity');
  assert.equal(count,48);
  count=72;
  const b=await run();
  assert.equal(b.unique,48);
  assert.equal(b.items[0].id,id(48));
  assert.equal(b.cumulative,96);
  assert.equal(b.complete,true);
  assert.equal(new Set([...a.items,...b.items].map(x=>x.id)).size,96);
  const c=await run();
  assert.equal(c.unique,0);
  assert.equal(c.complete,true);
  keyword='另一查询';
  ctx.location=new URL(build({keyword}).url);
  const d=await run();
  assert.equal(d.reset,true);
  assert.equal(d.items[0].id,id(0));
  const e=await script.runInContext(context(),{timeout:1000});
  assert.equal(e.items[0].id,id(0));
  assert.equal(e.reset,false);
});

function messageHarness(){
  const vm=require('node:vm');
  const {browse}=require('../tools/odysseia/v2/messages.cjs');
  let offset=0, status='ok', length=36, scrolls=0;
  const sc={clientHeight:500,clientWidth:600,scrollTop:0,parentElement:null,
    getBoundingClientRect:()=>({left:10,right:610,top:10,bottom:510}),
    scrollBy({top}){scrolls++;this.scrollTop=Math.max(0,this.scrollTop+top);
      offset=Math.max(0,Math.min(100,offset+Math.sign(top)*8));}};
  const ctx=vm.createContext({location:{href:source},innerWidth:800,innerHeight:700,
    document:{querySelector:()=>({parentElement:sc}),querySelectorAll:()=>[]},
    getComputedStyle:()=>({overflowY:'auto',overflowX:'hidden'}),setTimeout:fn=>fn(),
    read:()=>({status,source:ctx.location.href,channel:id(0),firstPostMounted:offset===0,
      messages:Array.from({length},(_,i)=>({id:id(offset+i),url:ctx.location.href+'/'+id(offset+i),text:'private-body-'+i}))})});
  const run=direction=>{ctx.direction=direction;return vm.runInContext('('+browse.toString()+')(direction,read)',ctx,{timeout:1000});};
  return {run,ctx,sc,scrolls:()=>scrolls,setOffset:n=>{offset=n;},setStatus:s=>{status=s;},setLength:n=>{length=n;},
    saved:()=>vm.runInContext('JSON.stringify(globalThis[Symbol.for("odysseia.v2.messages.progress.1")])',ctx)};
}
test('消息续读：36条挂载，首批32条，第二批从剩余4条继续并滚动',async()=>{
  const h=messageHarness();
  const a=await h.run('next');
  assert.equal(a.items.length,32);assert.equal(a.moved,false);
  assert.equal(a.stop,'capacity');assert.equal(a.resume.anchor,id(31));
  const b=await h.run('next');
  assert.equal(b.items[0].id,id(32));assert.equal(b.windows[0].added,4);
  assert.equal(b.moved,true);assert.ok(h.scrolls()>0);
  assert.equal(new Set([...a.items,...b.items].map(x=>x.id)).size,a.items.length+b.items.length);
  assert.equal(b.cumulative,a.items.length+b.items.length);
  assert.ok(!h.saved().includes('private-body-'));
});
test('消息游标：反方向独立、首楼重置、重复读取不冒充完成',async()=>{
  const h=messageHarness();
  await h.run('next');
  const p=await h.run('previous');
  assert.equal(p.items.length,32);assert.equal(p.resume.anchor,id(4));
  const q=await h.run('previous');
  assert.equal(q.items.length,4);assert.equal(q.stop,'first_post_reached');
  assert.equal(q.resume.anchor,id(0));
  const r=await h.run('previous');
  assert.equal(r.items.length,0);assert.equal(r.complete,false);
  assert.equal(r.stop,'first_post_reached');
  assert.equal((await h.run('first')).items[0].id,id(0));
  assert.equal((await h.run('next')).items[0].id,id(0));
});
test('消息游标：拦截、裁切、窗口断裂不污染进度，换来源重建',async()=>{
  const h=messageHarness();await h.run('next');const before=h.saved();
  for(const status of ['age_gate','access_denied','dialog_blocked','not_ready']){
    h.setStatus(status);assert.equal((await h.run('next')).status,status);assert.equal(h.saved(),before);
  }
  h.setStatus('ok');h.sc.clientWidth=0;
  assert.equal((await h.run('next')).status,'layout_clipped');assert.equal(h.saved(),before);
  h.sc.clientWidth=600;h.setOffset(80);
  assert.equal((await h.run('next')).status,'discontinuity');assert.equal(h.saved(),before);
  h.ctx.location.href='https://discord.com/channels/1134557553011998840/1296494001406345318';
  const fresh=await h.run('next');assert.equal(fresh.reset,true);assert.equal(fresh.items[0].id,id(80));
});

test('已读长消息自适应推进：保留重叠，不跳过容量外的未读项',async()=>{
  const h=messageHarness();
  const rows=Array.from({length:36},(_,i)=>({id:'chat-messages-'+id(0)+'-'+id(i),
    getBoundingClientRect:()=>({top:i*350,bottom:i*350+350,height:350})}));
  h.ctx.document.querySelectorAll=()=>rows;
  h.sc.contains=e=>rows.includes(e);
  const a=await h.run('next');
  assert.equal(a.stop,'capacity');assert.equal(h.scrolls(),0);
  const b=await h.run('next');
  assert.equal(b.windows[0].added,4);
  assert.equal(b.windows[0].scrollMode,'read_edge');
  assert.equal(b.windows[0].edge,id(35));
  assert.equal(b.windows[0].requestedDelta,10000);
  assert.equal(b.items[0].id,id(32));
  assert.ok(b.windows[1].overlap>0);
});
test('DOM存在未解析消息时禁止锚点加速',async()=>{
  const h=messageHarness();h.setLength(10);
  const rows=Array.from({length:11},(_,i)=>({id:'chat-messages-'+id(0)+'-'+id(i),
    getBoundingClientRect:()=>({top:i*500,bottom:i*500+500,height:500})}));
  h.ctx.document.querySelectorAll=()=>rows;
  h.sc.contains=e=>rows.includes(e);
  const a=await h.run('next');
  assert.equal(a.windows[0].scrollMode,'viewport');
  assert.equal(a.windows[0].requestedDelta,400);
});
test('反方向长消息加速使用最早已读边缘',async()=>{
  const h=messageHarness();h.setLength(20);h.setOffset(40);h.sc.scrollTop=7000;
  const rows=Array.from({length:20},(_,i)=>({id:'chat-messages-'+id(0)+'-'+id(40+i),
    getBoundingClientRect:()=>({top:-5000+i*300,bottom:-4700+i*300,height:300})}));
  h.ctx.document.querySelectorAll=()=>rows;
  h.sc.contains=e=>rows.includes(e);
  const a=await h.run('previous');
  assert.equal(a.windows[0].scrollMode,'read_edge');
  assert.equal(a.windows[0].edge,id(40));
  assert.equal(a.windows[0].requestedDelta,-5110);
  assert.ok(a.windows[1].overlap>0);
});

test('引用消息的时间不得覆盖本条创建时间：两条实机样本',()=>{
  const {messageTime}=require('../tools/odysseia/v2/messages.cjs');
  for(const [mid,quoted,actual] of [
    ['1300809387371266098','2024-10-19T10:13:20.654Z','2024-10-29T13:12:05.819Z'],
    ['1303527931162787991','2024-11-06T00:14:39.566Z','2024-11-06T01:14:37.167Z']
  ]){
    const row={querySelector:s=>{assert.ok(s.includes('#message-timestamp-'+mid+' time[datetime]'));return {dateTime:actual};}};
    assert.equal(messageTime(row,mid),actual);
    for(const node of [null,{dateTime:quoted},{dateTime:'invalid'}])
      assert.equal(messageTime({querySelector:()=>node},mid),actual);
  }
});
test('V2三方向均嵌入自包含时间校验，不修改V1',()=>{
  const {generate,messageTime}=require('../tools/odysseia/v2/messages.cjs');
  const vm=require('node:vm');
  const old="time:row.querySelector('time[datetime]')?.dateTime||null";
  for(const dir of ['first','next','previous']){
    const code=generate(dir);
    assert.ok(!code.includes(old));assert.ok(code.includes(messageTime.toString()));
    new vm.Script('(async()=>{'+code+'\n})()');
  }
  assert.ok(require('../tools/odysseia/skills.create.json').find(s=>s.skillId==='odysseia-read').code1.includes(old));
});