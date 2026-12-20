'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const vm=require('node:vm');
const page=require('../tools/odysseia/v3/page.cjs');
const resources=require('../tools/odysseia/v3/resources.cjs');
const {APP}=require('../tools/odysseia/v3/loom-reader.cjs');
const {createHostExecutor}=require('../tools/odysseia/v3/host-executor.cjs');
const {
  buildSelectVersionScript,
  createSelectVersionDispatcher,
  createWaitingForReplyConfirm
}=require('../tools/odysseia/v3/dom-dispatcher.cjs');

const tab='browser:42';
const source={guild:'1134557553011998840',forum:'1240569535472472126',thread:'1536619833750454322'};
const message='1584193671098794044';
const promptOpt={locked:true,version:'20261217--填表提示词',
  displayDate:'2026/12/17',fileName:'DeepSeek-Flash_SQLite_V2.5.json'};
const templateOpt={locked:true,version:'20261217-超极简表格模板V2.5',
  displayDate:'2026/12/17',fileName:'V2.5.json'};
const target={
  guild:source.guild,thread:source.thread,message,
  app:'1574945584211562577',action:'select_version',option:templateOpt
};
const discordOrigin='https:'+'//discord.com';
const cdnOrigin='https:'+'//cdn.discordapp.com';
const validUrl=`${discordOrigin}/channels/${source.guild}/${source.forum}/threads/${source.thread}`;
const validIcon=`${cdnOrigin}/app-icons/1574945584211562577/abc.png`;

function makeTempDir(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'odysseia-dom-dispatch-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}

function receipt(value){
  return {
    content:[{type:'text',text:'ignored'}],
    details:{
      command:'ExecuteAction',appId:APP,actionId:'runtime_execute_script',
      targetId:tab,executedAt:'2026-12-20T16:57:00.000Z',
      response:{
        status:'success',code:'SCRIPT_RESULT_RETURNED',message:'ok',
        result:{
          code:'SCRIPT_RESULT_RETURNED',message:'ok',result:value,
          details:{executionWorld:'ISOLATED',resultPresent:true,resultType:'object'},
          backendUsed:'electron-isolated-world'
        }
      }
    }
  };
}

function makeFakeDom({
  url=validUrl,
  botName='odysseia-protect',
  iconSrc=validIcon,
  privateHint=true,
  menuExpanded=true,
  dialogs=0,
  optionTexts=[
    '🔒 版本: 20261217--填表提示词 2026/12/17 · 文件名: DeepSeek-Flash_SQLite_V2.5.json',
    '🔒 版本: 20261217-超极简表格模板V2.5 2026/12/17 · 文件名: V2.5.json'
  ],
  onOptionClick=()=>{}
}={}){
  const clicks=[];
  const rect=()=>({width:120,height:32});
  const optionEls=Array.from(optionTexts,(txt,idx)=>({
    innerText:txt,
    disabled:false,
    getBoundingClientRect:rect,
    getAttribute:()=>null,
    closest:()=>null,
    click(){clicks.push(idx);onOptionClick(idx);}
  }));
  const listbox={
    id:'popout_9001',
    getBoundingClientRect:rect,
    contains:el=>el===listbox,
    querySelectorAll:s=>s==='[role="option"]'?optionEls:[]
  };
  const trigger={
    innerText:'请选择一个资源版本',
    getBoundingClientRect:rect,
    getAttribute:k=>k==='aria-expanded'?String(menuExpanded):(k==='aria-controls'?'popout_9001':null),
    closest:()=>null
  };
  const acc={
    querySelectorAll:s=>s==='div[role="button"][aria-expanded]'?[trigger]:[]
  };
  const row={
    id:`chat-messages-${source.thread}-${message}`,
    className:privateHint?'ephemeral-row':'normal-row',
    innerText:`版本选择 请选择下面的资源版本 共 2 个版本 ${privateHint?'只有您才能看到':''}`,
    querySelector:s=>{
      if(s===`[id="message-username-${message}"] span[role="button"]`)return {innerText:botName};
      if(s===`[id="message-accessories-${message}"]`)return acc;
      return null;
    },
    querySelectorAll:s=>s==='img'?[{src:iconSrc}]:[]
  };
  const dialogEls=Array.from({length:dialogs},()=>({getBoundingClientRect:rect}));
  const parsedUrl=new URL(url);
  const context={
    location:{href:url,origin:parsedUrl.origin,pathname:parsedUrl.pathname},
    document:{
      getElementById:id=>id==='popout_9001'?listbox:null,
      querySelectorAll:s=>{
        if(s==='[role="dialog"]')return dialogEls;
        if(s===`li[id="chat-messages-${source.thread}-${message}"]`)return [row];
        if(s==='[role="listbox"]')return menuExpanded?[listbox]:[];
        return [];
      }
    },
    getComputedStyle:()=>({visibility:'visible'}),
    URL
  };
  return {context,clicks};
}

function runScriptInFakeDom(code,dom){
  return structuredClone(vm.runInNewContext(`(()=>{${code}\n})()`,dom.context,{timeout:1000}));
}

test('DOM派发脚本严格匹配唯一选项并只点击一次',()=>{
  const dom=makeFakeDom();
  const code=buildSelectVersionScript(target);
  const res=runScriptInFakeDom(code,dom);
  assert.deepEqual(res,{status:'option_clicked',dispatched:true,actions:1});
  assert.deepEqual(dom.clicks,[1]);
});

test('伪造Bot、菜单未展开、弹窗阻塞或重复选项均零点击阻断',()=>{
  const code=buildSelectVersionScript(target);
  const wrongIcon=`${cdnOrigin}/avatars/999999999999999999/x.png`;
  for(const [label,opts,expectedStatus] of [
    ['wrong bot',{botName:'Odysseia-Main'},'app_unverified'],
    ['wrong icon',{iconSrc:wrongIcon},'app_unverified'],
    ['not ephemeral',{privateHint:false},'unverified_panel'],
    ['menu closed',{menuExpanded:false},'menu_not_open'],
    ['dialog open',{dialogs:1},'dialog_blocked'],
    ['duplicate option',{optionTexts:[
      '🔒 版本: 20261217-超极简表格模板V2.5 2026/12/17 · 文件名: V2.5.json',
      '🔒 版本: 20261217-超极简表格模板V2.5 2026/12/17 · 文件名: V2.5.json'
    ]},'ambiguous_option']
  ]){
    const dom=makeFakeDom(opts);
    const res=runScriptInFakeDom(code,dom);
    assert.equal(res.dispatched,false,label);
    assert.equal(res.actions,0,label);
    assert.equal(res.status,expectedStatus,label);
    assert.deepEqual(dom.clicks,[],label);
  }
});

test('WaitingForUrReply确认适配器关闭shell并通过stdin传递JSON',async()=>{
  let captured=null;
  const fakeSpawn=(cmd,args,opts)=>{
    captured={cmd,args,opts,stdin:''};
    const child=new EventEmitter();
    child.stdout=new EventEmitter();
    child.stderr=new EventEmitter();
    child.stdin={
      end(data){
        captured.stdin+=data;
        queueMicrotask(()=>{
          child.stdout.emit('data',JSON.stringify({status:'success',result:'批准选择版本：V1'})+'\n');
          child.emit('close',0);
        });
      }
    };
    child.kill=()=>{};
    return child;
  };
  const confirm=createWaitingForReplyConfirm({spawn:fakeSpawn,pythonPath:'py-test',scriptPath:'/mock/wait.py'});
  const out=await confirm({
    title:'授权确认',
    prompt:'确认选择',
    approveOption:'批准选择版本：V1',
    cancelOption:'取消',
    timeoutSec:90
  });
  assert.equal(captured.cmd,'py-test');
  assert.deepEqual(captured.args,['/mock/wait.py']);
  assert.equal(captured.opts['shell'],false);
  const sent=JSON.parse(captured.stdin);
  assert.equal(sent.option01,'批准选择版本：V1');
  assert.equal(sent.timeout,90);
  assert.deepEqual(out,{status:'success',result:'批准选择版本：V1'});
});

test('host-executor + dom-dispatcher + waiting-confirm端到端离线闭环：成功点击并原位确认',async t=>{
  const dir=makeTempDir(t);
  let deliveredVersion=promptOpt.version;
  const dom=makeFakeDom({
    onOptionClick(idx){
      if(idx===1)deliveredVersion=templateOpt.version;
    }
  });
  const controller={
    async processToolCall(args){
      assert.equal(args.executionWorld,'ISOLATED');
      if(args.code===page.code){
        return receipt({
          status:'thread_mounted',
          source:{guild:source.guild,thread:source.thread},
          rows:8,rendered:8,otherRows:0,nav:1,dialogs:0,hidden:false,continueCount:0,actions:0
        });
      }
      if(args.code===resources.code){
        return receipt({
          source:{guild:source.guild,thread:source.thread},
          status:'observed',limited:false,submitted:false,
          items:[{
            id:message,kind:'resource_list',privateHint:true,menu:'parsed',
            options:[promptOpt,templateOpt],
            delivery:{
              status:'panel_observed',version:deliveredVersion,inputCount:0,
              passwordMention:false,reactionMention:false,consentMention:false,
              opened:false,downloaded:false
            }
          }]
        });
      }
      return receipt(runScriptInFakeDom(args.code,dom));
    }
  };
  const fakeSpawn=()=>{
    const child=new EventEmitter();
    child.stdout=new EventEmitter();
    child.stderr=new EventEmitter();
    child.stdin={
      end(data){
        const req=JSON.parse(data);
        queueMicrotask(()=>{
          child.stdout.emit('data',JSON.stringify({status:'success',result:req.option01})+'\n');
          child.emit('close',0);
        });
      }
    };
    child.kill=()=>{};
    return child;
  };
  const exec=createHostExecutor({
    controller,
    storeRoot:dir,
    confirm:createWaitingForReplyConfirm({spawn:fakeSpawn}),
    dispatch:createSelectVersionDispatcher(controller)
  });
  const opId='op_e2e_select_template_0001';
  const res=await exec.executeSelectVersion({tab,target,operationId:opId});
  assert.equal(res.ok,true);
  assert.equal(res.phase,'confirmed');
  assert.equal(res.reason,'selected_version_observed');
  assert.equal(res.downloaded,false);
  assert.deepEqual(dom.clicks,[1]);

  const replay=await exec.executeSelectVersion({tab,target,operationId:opId});
  assert.equal(replay.ok,false);
  assert.equal(replay.reason,'already_displayed');
  assert.deepEqual(dom.clicks,[1]);
});

test('派发传输超时不重发，转入只读对账并检出原位更新',async t=>{
  const dir=makeTempDir(t);
  let deliveredVersion=promptOpt.version;
  let dispatchCalls=0;
  const controller={
    async processToolCall(args){
      if(args.code===page.code){
        return receipt({
          status:'thread_mounted',
          source:{guild:source.guild,thread:source.thread},
          rows:8,rendered:8,otherRows:0,nav:1,dialogs:0,hidden:false,continueCount:0,actions:0
        });
      }
      if(args.code===resources.code){
        return receipt({
          source:{guild:source.guild,thread:source.thread},
          status:'observed',limited:false,submitted:false,
          items:[{
            id:message,kind:'resource_list',privateHint:true,menu:'parsed',
            options:[promptOpt,templateOpt],
            delivery:{
              status:'panel_observed',version:deliveredVersion,inputCount:0,
              passwordMention:false,reactionMention:false,consentMention:false,
              opened:false,downloaded:false
            }
          }]
        });
      }
      dispatchCalls++;
      deliveredVersion=templateOpt.version;
      throw new Error('dist timed out after 120s');
    }
  };
  const exec=createHostExecutor({
    controller,
    storeRoot:dir,
    confirm:async d=>({status:'success',result:d.approveOption}),
    dispatch:createSelectVersionDispatcher(controller)
  });
  const res=await exec.executeSelectVersion({
    tab,target,operationId:'op_e2e_timeout_reconcile_01',reconcileAttempts:2
  });
  assert.equal(dispatchCalls,1);
  assert.equal(res.ok,true);
  assert.equal(res.phase,'confirmed');
  assert.equal(res.reason,'selected_version_observed');
  assert.equal(res.downloaded,false);
});