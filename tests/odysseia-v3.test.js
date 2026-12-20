'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const {route,hints,attachment,code}=require('../tools/odysseia/v3/discovery.cjs');
const {compileSkill}=require('../VCPDistributedServer/Plugin/LoomController/LoomControllerService')._test;
const guild='1380075940285124724';
const forum='1478601254312874024';
const thread='1583218362769477702';
const base='https://discord.com/channels/'+guild+'/';
const href=base+forum+'/threads/'+thread;
const fileId='1583218362975125556';
const file='https://cdn.discordapp.com/attachments/'+thread+'/'+fileId+'/example.png?ex=privateSignature';

test('论坛侧栏与直达路由分别提取真实线程ID',()=>{
  assert.deepEqual(route(href),{guild,forum,thread});
  assert.deepEqual(route(base+thread),{guild,forum:null,thread});
  assert.equal(route('https://discord.com/channels/1134557553011998840/'+thread).thread,thread);
});
test('拒绝私信、第三方服务器、域名混淆及未知路由',()=>{
  for(const u of [href.replace(guild,'@me'),href.replace(guild,'9999999999999999999'),
    href.replace('discord.com','discord.com.example.org'),href+'/extra',
    href.replace('https:','http:'),'not a URL',href.replace('discord.com','abc@discord.com')])
    assert.equal(route(u),null);
});
test('识别作者原文下载线索但不泄露密码',()=>{
  const result=hints('/下载拿卡\n密码：doNotLogThisValue');
  assert.deepEqual(result.commands,['下载']);
  assert.equal(result.passwordMention,true);
  assert.equal(result.explicitNone,false);
  assert.doesNotMatch(JSON.stringify(result),/doNotLogThisValue/);
});
test('获取作品只接受斜杠命令线索，普通协议文字不算命令',()=>{
  assert.deepEqual(hints('内容授权协议：获取作品后不得转载').commands,[]);
  assert.deepEqual(hints('请使用 /获取作品 领取').commands,['获取作品']);
  assert.deepEqual(hints('／下载拿卡\n/下载').commands,['下载']);
  assert.deepEqual(hints('禁止使用 /下载\nhttps://example.com/下载').commands,[]);
  assert.deepEqual(hints('使用 /下载管理').commands,[]);
});
test('密码与点赞只作为线索，不把无密码误认成已确认的领取条件',()=>{
  assert.equal(hints('无需密码').explicitNone,true);
  assert.equal(hints('请点赞后使用命令').reactionMention,true);
  assert.equal(hints('授权协议').agreementMention,true);
  assert.equal(hints('').passwordMention,false);
});
test('附件仅返回同线程授权域名的文件ID与扩展名',()=>{
  assert.deepEqual(attachment(file,thread),{id:fileId,ext:'png'});
  assert.deepEqual(attachment(file.replace('cdn.discordapp.com','media.discordapp.net'),thread),{id:fileId,ext:'png'});
  assert.doesNotMatch(JSON.stringify(attachment(file,thread)),/Signature|example/);
  for(const u of [file.replace(thread,forum),file.replace('cdn.discordapp.com','cdn.discordapp.com.bad.example'),
    file.replace('https:','http:'),file.replace('attachments','avatars'),'javascript:void(0)'])
    assert.equal(attachment(u,thread),null);
});

function run({url=href,rows=[],dialogs=[],text=''}={}){
  const document={
    body:{innerText:text},
    querySelectorAll(selector){
      if(selector==='[role="dialog"]')return dialogs;
      if(selector.startsWith('li[id^="chat-messages-'))return rows;
      throw new Error('unexpected selector '+selector);
    }
  };
  const value=vm.runInNewContext('(function(){'+code+'})()',{
    document,location:{href:url},URL,getComputedStyle:()=>({visibility:'visible'})
  },{timeout:1000});
  return JSON.parse(JSON.stringify(value));
}
function row(id=thread){
  return {
    id:'chat-messages-'+thread+'-'+id,
    querySelector(s){
      if(s.includes('message-content-'))return {innerText:'/下载拿卡\n密码：secretFixture'};
      if(s.includes('message-accessories-'))return {
        querySelectorAll:()=>[{innerText:'内容授权协议：获取作品后不得转载'}]
      };
      return null;
    },
    querySelectorAll:s=>s==='a[href],img[src]'?[{href:file},{src:file}]:[]
  };
}
const visible={getBoundingClientRect:()=>({width:120,height:40})};
function panel(count=1){
  const button={...visible,getAttribute:()=>null,closest:()=>({innerText:'下载 获取本帖资源的下载列表。 发送'})};
  const group={...visible,querySelectorAll:()=>Array.from({length:count},()=>button)};
  return {...visible,getAttribute:()=> 'APP 启动器',querySelectorAll(s){
    if(s.startsWith('h1'))return [{innerText:'odysseia-protect'}];
    if(s==='img')return [{src:'https://cdn.discordapp.com/app-icons/1574945584211562577/icon.png'}];
    if(s==='ul[aria-label="使用此 APP"]')return [group];
    throw new Error('unexpected launcher selector '+s);
  }};
}
test('隔离执行识别未加载、年龄限制、权限与非目标页面',()=>{
  assert.equal(run().status,'not_ready');
  assert.equal(run({text:'有年龄限制的频道'}).status,'age_gate');
  assert.equal(run({text:'无权查看此频道'}).status,'access_denied');
  assert.equal(run({url:'https://discord.com/channels/@me'}).status,'out_of_scope');
  assert.equal(run({dialogs:[{...visible,getAttribute:()=> '其他对话框'}]}).status,'dialog_blocked');
});
test('缺少首楼和重复首楼均不继续',()=>{
  assert.equal(run({rows:[row(fileId)]}).status,'first_not_mounted');
  assert.equal(run({rows:[row(),row()]}).status,'ambiguous_first');
});
test('附件去重、协议与正文隔离、无敏感信息及无提交',()=>{
  const r=run({rows:[row()]});
  assert.equal(r.status,'ok');
  assert.equal(r.items[0].attachments.length,1);
  assert.equal(r.items[0].embedHints.agreementMention,true);
  assert.equal(r.items[0].embedHints.commandMention,false);
  assert.deepEqual(r.items[0].bodyHints.commands,['下载']);
  assert.equal(r.submitted,false);
  assert.equal(r.complete,false);
  assert.doesNotMatch(JSON.stringify(r),/secretFixture|privateSignature|example\.png/);
});
test('定位使用此APP分组，不使用最近；重复命令拒绝判定',()=>{
  assert.equal(run({rows:[row()],dialogs:[panel()]}).launcher.status,'download_entry_observed');
  assert.equal(run({rows:[row()],dialogs:[panel(2)]}).launcher.status,'unconfirmed');
  assert.equal(run({rows:[row()],dialogs:[panel(0)]}).launcher.status,'unconfirmed');
});
test('探测脚本不包含点击、网络访问、输入或浏览器持久化操作',()=>{
  assert.doesNotMatch(code,/\.click\(|dispatchEvent\(|fetch\(|XMLHttpRequest|localStorage|sessionStorage|\.submit\(|\.focus\(/);
});
test('Loom原生编译：V3只读探测脚本',async()=>{
  const result=await compileSkill({
    command:'CreateSkill',appId:'vcpchat-browser',skillId:'odysseia-v3-discover',
    title:'Odysseia V3 资源线索探测',description:'只读识别当前双社区帖子获取条件、附件与原生命令入口，不发送命令。',
    validationMode:'current',placeholders:{tab:{description:'已登录Discord标签',required:true}},
    command1:'target_activate',targetId1:'{{tab}}',
    command2:'wait',waitMs2:1200,
    command3:'execute_script',targetId3:'{{tab}}',executionWorld3:'ISOLATED',code3:code
  });
  assert.equal(result.steps.length,3);
  assert.equal(result.steps[2].params.executionWorld,'ISOLATED');
  assert.equal(result.steps[2].params.code,code);
});
const {plan,advance}=require('../tools/odysseia/v3/workflow.cjs');
const app='1574945584211562577';
const operationId='fixture_operation_0001';
const makePlan=(extra={})=>plan({guild,thread,message:thread,action:'download_list',app,...extra});
const authorize=(s,extra={})=>advance(s,{type:'authorize',origin:'trusted_operator',explicit:true,
  target:s.target,operationId,expiresAt:5000,...extra},1000);
const reserve=(s,extra={},now=2000)=>advance(s,{type:'reserve',target:s.target,operationId,
  sourceVerified:true,rulesSatisfied:true,uniqueControl:true,draftEmpty:true,visible:true,
  appVerified:true,...extra},now);
const observe=(s,extra={})=>advance(s,{type:'observe',target:s.target,operationId,
  correlated:true,afterBaseline:true,appVerified:true,replyId:fileId,kind:'resource_list',...extra},3000);

test('拒绝未知应用、管理动作、非法消息ID和任意资源标识',()=>{
  for(const bad of [{app:'9999999999999999999'},{action:'manage'},{message:1},
    {action:'resource_link',resourceId:'https://example.invalid'}])
    assert.throws(()=>makePlan(bad));
});
test('网页声明不能充当操作授权，授权不跨帖子或动作',()=>{
  const s=makePlan();
  for(const extra of [{origin:'page'},{explicit:false},{target:{...s.target,thread:fileId}},
    {target:{...s.target,action:'manual'}},{expiresAt:1000},{expiresAt:700000}]){
    assert.equal(authorize(s,extra).phase,'blocked');
  }
  assert.throws(()=>reserve(s));
});
test('过期、草稿占用、目标不唯一、未核实规则和应用时均不预留',()=>{
  const s=authorize(makePlan());
  assert.equal(reserve(s,{},5000).phase,'expired');
  for(const field of ['sourceVerified','rulesSatisfied','uniqueControl','draftEmpty','visible','appVerified']){
    assert.equal(reserve(s,{[field]:false}).phase,'blocked');
  }
  assert.equal(reserve(s,{operationId:'wrong'}).phase,'blocked');
});
test('已有点赞不反向切换，状态不明不操作',()=>{
  const s=authorize(makePlan({action:'reaction',emoji:'👍'}));
  const done=reserve(s,{pressed:true});
  assert.equal(done.reason,'already_reacted');
  assert.equal(done.attempts,0);
  assert.equal(reserve(s).phase,'blocked');
  assert.equal(reserve(s,{pressed:false}).phase,'reserved');
  assert.equal(reserve(s,{pressed:false,target:{...s.target,emoji:'🔥'}}).phase,'blocked');
});
test('同一状态链仅允许一次预留，超时后只接受关联回执',()=>{
  const s=reserve(authorize(makePlan()));
  assert.equal(s.attempts,1);
  assert.throws(()=>reserve(s));
  const waiting=advance(s,{type:'dispatch_result',target:s.target,operationId,dispatched:true},2100);
  assert.equal(waiting.phase,'awaiting_reply');
  const u=advance(waiting,{type:'timeout'},2500);
  assert.equal(u.phase,'uncertain');
  assert.throws(()=>reserve(u));
  assert.throws(()=>authorize(u));
  for(const bad of [{operationId:'wrong'},{correlated:false},{afterBaseline:false},
    {appVerified:false},{kind:'manual'},{target:{...s.target,message:fileId}}])
    assert.equal(observe(u,bad).phase,'uncertain');
  const done=observe(u);
  assert.equal(done.reason,'reply_observed');
  assert.throws(()=>observe(done));
});
test('挑战回执仅确认收到挑战，不代表取得资源',()=>{
  const s=reserve(authorize(makePlan()));
  const result=observe(s,{kind:'challenge',password:'neverPersistMe',url:'https://example.invalid'});
  assert.equal(result.reason,'challenge_received');
  assert.doesNotMatch(JSON.stringify(result),/neverPersistMe|example\.invalid/);
  assert.equal(observe(s,{kind:'denied'}).phase,'blocked');
  assert.equal(advance(s,{type:'cancel'},2300).phase,'uncertain');
});
const resources=require('../tools/odysseia/v3/resources.cjs');
test('Bot占位消息不算最终回执，手册与资源面板分别识别',()=>{
  assert.equal(resources.classify('正在发送命令…'),'pending');
  assert.equal(resources.classify('Odysseia Protect Bot 使用手册\n/下载 获取资源列表'),'manual');
  assert.equal(resources.classify('版本选择\n请选择下面的资源版本进行下载，最新上传的版本排在前面。\n第 1/1 页 · 共 4 个版本'),'resource_list');
  assert.equal(resources.classify('请输入口令'),'challenge');
  assert.equal(resources.classify('此交互失败'),'error');
  assert.equal(resources.classify('正文提到获取作品和下载'),'unknown');
});
test('真实版本菜单完整文件名优先，不依赖摘要截断或选项序号',()=>{
  const a=resources.parseOption('🔒 版本: 20261217--填表提示词 2026/12/17 · 文件名: DeepSeek-Flash_SQLite_V2.5.json');
  assert.deepEqual(a,{locked:true,version:'20261217--填表提示词',displayDate:'2026/12/17',fileName:'DeepSeek-Flash_SQLite_V2.5.json'});
  const b=resources.parseOption('🔒 版本: 20261217-超极简表格模板V2.5 2026/12/17 · 文件名: V2.5.json');
  assert.equal(b.fileName,'V2.5.json');
});
test('版本名中的日期不覆盖Bot显示日期',()=>{
  const a=resources.parseOption('🔒 版本: 20261208--超极简表格模板V2.4 2026/12/04 · 文件名: V2.4.json');
  assert.equal(a.displayDate,'2026/12/04');
  assert.equal(a.version,'20261208--超极简表格模板V2.4');
});
test('异常版本、凭据标记及路径不得作为正常文件名输出',()=>{
  for(const s of ['请选择一个资源版本进行下载...','🔒 版本: 密码:fixture 2026/12/17 · 文件名: V2.json',
    '版本: v2 2026/12/17 · 文件名: ../example.json','版本: v2 2026/12/17 · 文件名: a\u202e.json'])
    assert.equal(resources.parseOption(s),null);
});
test('资源面板读取脚本原生编译且不执行互动',async()=>{
  assert.doesNotMatch(resources.code,/\.click\(|dispatchEvent\(|fetch\(|XMLHttpRequest|localStorage|sessionStorage|\.submit\(/);
  const result=await compileSkill({
    command:'CreateSkill',appId:'vcpchat-browser',skillId:'odysseia-v3-resources',
    title:'Odysseia V3 资源列表解析',description:'只读识别双社区资源Bot临时回执、版本列表和已展开的版本菜单。',
    validationMode:'current',placeholders:{tab:{description:'已登录Discord标签',required:true}},
    command1:'target_activate',targetId1:'{{tab}}',command2:'wait',waitMs2:1200,
    command3:'execute_script',targetId3:'{{tab}}',executionWorld3:'ISOLATED',code3:resources.code
  });
  assert.equal(result.steps[2].params.code,resources.code);
  assert.equal(result.steps[2].params.executionWorld,'ISOLATED');
});
function resourceFixture({expanded=false,binding=null,delivery=true,duplicate=false,
  manual=false,foreign=false,wrongBot=false,panelText=null}={}){
  const rid='1584193671098794044';
  const url='https://'+(foreign?'cdn.discordapp.com.invalid':'cdn.discordapp.com')+
    '/attachments/1234567890123456789/1234567890123456790/fixture.json?ex=privateFixtureSignature';
  const panel={
    innerText:panelText??'版本： 20261217--填表提示词\n作者备注\nprivateFixtureNote\n下载链接\n链接具有时效性；失效后请重新打开下载面板获取。',
    querySelectorAll(s){
      if(s==='a[href]')return [{href:url}];
      if(s==='input,textarea')return [];
      throw new Error('unexpected panel selector '+s);
    }
  };
  const trigger={...visible,innerText:'请选择一个资源版本进行下载...',
    closest:()=>null,
    getAttribute(k){
      if(k==='aria-expanded')return String(expanded);
      if(k==='aria-controls')return binding;
      return null;
    }
  };
  const listbox={...visible,contains:()=>false,querySelectorAll(s){
    if(s==='[role="option"]')return [{innerText:'🔒 版本: 20261217-超极简表格模板V2.5 2026/12/17 · 文件名: V2.5.json'}];
    throw new Error('unexpected listbox selector '+s);
  }};
  const acc={querySelectorAll(s){
    if(s==='article')return delivery?(duplicate?[panel,panel]:[panel]):[];
    if(s==='div[role="button"][aria-expanded]')return [trigger];
    throw new Error('unexpected accessories selector '+s);
  }};
  const message={
    id:'chat-messages-'+thread+'-'+rid,className:'ephemeral_fixture',
    innerText:manual?'Odysseia Protect Bot 使用手册\n下载面板':
      '版本选择\n请选择下面的资源版本进行下载，最新上传的版本排在前面。\n第 1/1 页 · 共 4 个版本\n只有您才能看到',
    querySelector(s){
      if(s.includes('message-username-'))return {innerText:wrongBot?'other-app':'odysseia-protect'};
      if(s.includes('message-accessories-'))return acc;
      return null;
    },
    querySelectorAll(s){
      if(s==='img')return [{src:'https://cdn.discordapp.com/avatars/1574945584211562577/fixture.png'}];
      return [];
    }
  };
  const document={
    getElementById:k=>k==='correct-menu'?listbox:null,
    querySelectorAll(s){
      if(s==='[role="dialog"]')return [];
      if(s==='[role="listbox"]')return [listbox];
      if(s.startsWith('li[id^="chat-messages-'))return [message];
      throw new Error('unexpected document selector '+s);
    }
  };
  const result=vm.runInNewContext('(function(){'+resources.code+'})()',{
    document,URL,location:{href},getComputedStyle:()=>({visibility:'visible'})
  },{timeout:1000});
  return JSON.parse(JSON.stringify(result));
}

test('Bot原位编辑：同一消息ID从版本列表变为列表和交付面板并存',()=>{
  const a=resourceFixture({delivery:false}).items[0];
  const b=resourceFixture().items[0];
  assert.equal(a.id,b.id);
  assert.equal(a.delivery,undefined);
  assert.equal(b.kind,'resource_list');
  assert.equal(b.privateHint,true);
  assert.equal(b.delivery.status,'panel_observed');
  assert.equal(b.delivery.timeLimited,true);
  assert.equal(b.delivery.authorNotePresent,true);
  assert.equal(b.delivery.opened,false);
  assert.equal(b.delivery.downloaded,false);
  assert.deepEqual(b.page,{index:1,pages:1,total:4});
});

test('菜单收起不依赖aria-controls，展开后必须绑定正确的列表',()=>{
  assert.equal(resourceFixture().items[0].menu,'closed');
  assert.equal(resourceFixture({expanded:true}).items[0].menu,'unconfirmed');
  assert.equal(resourceFixture({expanded:true,binding:'wrong-menu'}).items[0].menu,'unconfirmed');
  const b=resourceFixture({expanded:true,binding:'correct-menu'}).items[0];
  assert.equal(b.menu,'parsed');
  assert.equal(b.options[0].fileName,'V2.5.json');
});

test('签名附件仅输出类型及参数存在性，不返回链接、签名和作者备注正文',()=>{
  const r=resourceFixture();
  const link=r.items[0].delivery.links[0];
  assert.deepEqual(link,{status:'discord_attachment_reference',ext:'json',hasQuery:true});
  assert.doesNotMatch(JSON.stringify(r),/privateFixtureSignature|privateFixtureNote|fixture\.json|cdn\.discordapp\.com/);
  assert.equal(resourceFixture({foreign:true}).items[0].delivery.links[0].status,'unverified');
});

test('多个交付面板不猜测目标，手册与错误Bot不作为交付结果',()=>{
  assert.equal(resourceFixture({duplicate:true}).items[0].delivery.status,'ambiguous_panel');
  assert.equal(resourceFixture({manual:true}).items[0].delivery,undefined);
  assert.equal(resourceFixture({wrongBot:true}).status,'no_verified_reply');
});
test('交付ARTICLE只识别当前版本，不把资源列表中的模板当作已选',()=>{
  const r=resourceFixture({expanded:true,binding:'correct-menu'});
  const item=r.items[0];
  assert.equal(item.delivery.version,'20261217--填表提示词');
  assert.equal(item.options[0].version,'20261217-超极简表格模板V2.5');
  assert.notEqual(item.delivery.version,item.options[0].version);
});

test('模板版本、日期和受保护资源头部可以严格识别',()=>{
  const version='20261217-超极简表格模板V2.5';
  for(const prefix of ['','角色卡下载\n','下载面板\n','受保护资源\n下载面板\n']){
    const r=resourceFixture({panelText:prefix+'版本： '+version+'\n作者备注\nprivateFixtureNote\n下载链接'});
    assert.equal(r.items[0].delivery.version,version);
    assert.doesNotMatch(JSON.stringify(r),/privateFixtureNote/);
  }
});

test('泛化交付面板支持任意社区作品版本并保持结构与安全拦截',()=>{
  for(const [title,ver,file] of [
    ['角色卡下载','v3.2-正式版','silver_city_v3.2.png'],
    ['资源下载','20261221-酒馆美化包R4','ui_theme_r4.zip'],
    ['作品下载','1.0.0-beta','preset_main.json']
  ]){
    const r=resourceFixture({panelText:`${title}\n版本： ${ver}\n文件： ${file}\n作者备注\nprivateFixtureNote\n打开下载链接`});
    assert.equal(r.items[0].delivery.version,ver);
    assert.doesNotMatch(JSON.stringify(r),/privateFixtureNote/);
  }
  for(const bad of [
    '角色卡下载\n版本： 20260230-非法日期版\n文件： card.png\n打开下载链接',
    '角色卡下载\n版本： v1.0 密码1234\n文件： card.png\n打开下载链接',
    '角色卡下载\n版本： v1.0\n文件： ../escape.json\n打开下载链接',
    '角色卡下载\n版本： v1.0\n作者备注\n文件： card.png\n打开下载链接'
  ]){
    assert.equal(resourceFixture({panelText:bad}).items[0].delivery.version,null,bad);
  }
  const foreignLink=resourceFixture({
    foreign:true,
    panelText:'角色卡下载\n版本： v3.2-正式版\n文件： card.png\n打开下载链接'
  });
  assert.equal(foreignLink.items[0].delivery.version,null);
});

test('备注伪造、未知版本、日期异常和重复版本不得成为交付身份',()=>{
  for(const s of [
    '作者备注\n版本：20261217--填表提示词\n下载链接',
    '版本：20260230--填表提示词\n下载链接',
    '版本：20261217--privateFixtureValue\n下载链接',
    '版本：20261217--填表提示词\n版本：20261217-超极简表格模板V2.5\n下载链接',
    '版本：20261217--填表提示词\n作者备注\n版本：20261208--填表提示词\n下载链接',
    '不可信标题\n版本：20261217--填表提示词\n下载链接'
  ]){
    const r=resourceFixture({panelText:s});
    assert.equal(r.items[0].delivery.version,null);
    assert.doesNotMatch(JSON.stringify(r),/privateFixtureValue/);
  }
});

test('生成的隔离脚本输出可直接衔接版本匹配模块',()=>{
  const {matchSelection}=require('../tools/odysseia/v3/selection.cjs');
  const r=resourceFixture({expanded:true,binding:'correct-menu'});
  const target={guild,thread,message:'1584193671098794044',
    app:'1574945584211562577',action:'select_version',
    option:{locked:true,version:'20261217-超极简表格模板V2.5',
      displayDate:'2026/12/17',fileName:'V2.5.json'}};
  assert.equal(matchSelection(target,r).status,'identity_matched');
  const updated=resourceFixture({expanded:true,binding:'correct-menu',
    panelText:'版本：20261217-超极简表格模板V2.5\n下载链接'});
  assert.equal(matchSelection(target,updated).status,'already_displayed');
  assert.equal(matchSelection(target,resourceFixture()).status,'menu_not_verified');
});

test('不明确的交付版本不得继续选择',()=>{
  const {matchSelection}=require('../tools/odysseia/v3/selection.cjs');
  const r=resourceFixture({expanded:true,binding:'correct-menu',
    panelText:'作者备注\n版本：20261217--填表提示词\n下载链接'});
  const target={guild,thread,message:'1584193671098794044',
    app:'1574945584211562577',action:'select_version',option:r.items[0].options[0]};
  assert.equal(matchSelection(target,r).status,'previous_version_unknown');
});