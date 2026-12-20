'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const page=require('../tools/odysseia/v3/page.cjs');
const resources=require('../tools/odysseia/v3/resources.cjs');
const {APP}=require('../tools/odysseia/v3/loom-reader.cjs');
const {createHostExecutor}=require('../tools/odysseia/v3/host-executor.cjs');

const tab='browser:42';
const source={guild:'1134557553011998840',thread:'1536619833750454322'};
const message='1584193671098794044';
const prompt={locked:true,version:'20261217--填表提示词',
  displayDate:'2026/12/17',fileName:'DeepSeek-Flash_SQLite_V2.5.json'};
const template={locked:true,version:'20261217-超极简表格模板V2.5',
  displayDate:'2026/12/17',fileName:'V2.5.json'};
const target={...source,message,app:'1574945584211562577',
  action:'select_version',option:template};

function makeTempDir(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'odysseia-host-exec-only-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}

function receipt(value){
  return {
    content:[{type:'text',text:'ignored'}],
    details:{
      command:'ExecuteAction',appId:APP,actionId:'runtime_execute_script',
      targetId:tab,executedAt:'2026-01-01T00:00:00.000Z',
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

function mountedPage(patch={}){
  return {status:'thread_mounted',source,rows:6,rendered:6,
    otherRows:0,nav:1,dialogs:0,hidden:false,continueCount:0,actions:0,...patch};
}

function panelSnapshot(version=prompt.version,deliveryPatch={},menu='parsed'){
  return {
    source,status:'observed',limited:false,submitted:false,
    items:[{
      id:message,kind:'resource_list',privateHint:true,menu,
      options:[prompt,template],
      delivery:{status:'panel_observed',version,inputCount:0,
        passwordMention:false,reactionMention:false,consentMention:false,
        opened:false,downloaded:false,...deliveryPatch}
    }]
  };
}

function scriptedController(pageResponses,resourceResponses){
  let pi=0,ri=0;
  return {
    async processToolCall(args){
      if(args.code===page.code){
        const next=pageResponses[Math.min(pi++,pageResponses.length-1)];
        return receipt(next);
      }
      if(args.code===resources.code){
        const next=resourceResponses[Math.min(ri++,resourceResponses.length-1)];
        return receipt(next);
      }
      throw new Error('unexpected script');
    }
  };
}

test('预检失败时直接阻断，不弹确认窗、不写预留、不派发',async t=>{
  const dir=makeTempDir(t);
  let confirms=0,dispatches=0;
  const exec=createHostExecutor({
    controller:scriptedController([mountedPage({status:'app_handoff',rows:0,rendered:0})],[]),
    storeRoot:dir,
    confirm:async()=>{confirms++;return '';},
    dispatch:async()=>{dispatches++;return {dispatched:true};}
  });
  const res=await exec.executeSelectVersion({tab,target});
  assert.equal(res.ok,false);
  assert.equal(res.reason,'app_handoff');
  assert.equal(confirms,0);
  assert.equal(dispatches,0);
  assert.deepEqual(fs.readdirSync(dir),[]);
});

test('操作员取消、超时或非精确回复均阻断且不写预留',async t=>{
  for(const reply of [
    {status:'success',result:'取消，不执行任何操作'},
    {status:'success',result:'用户没有回复'},
    {status:'success',result:'确定'},
    null
  ]){
    const dir=makeTempDir(t);
    let dispatches=0;
    const exec=createHostExecutor({
      controller:scriptedController([mountedPage()],[panelSnapshot()]),
      storeRoot:dir,
      confirm:async()=>reply,
      dispatch:async()=>{dispatches++;return {dispatched:true};}
    });
    const res=await exec.executeSelectVersion({tab,target});
    assert.equal(res.ok,false);
    assert.equal(res.reason,'operator_declined');
    assert.equal(res.dispatched,false);
    assert.equal(dispatches,0);
    assert.deepEqual(fs.readdirSync(dir),[]);
  }
});

test('确认期间若菜单关闭或页面漂移，二次复核在预留前阻断',async t=>{
  const dir=makeTempDir(t);
  let dispatches=0;
  const exec=createHostExecutor({
    controller:scriptedController(
      [mountedPage(),mountedPage()],
      [panelSnapshot(prompt.version,{},'parsed'),panelSnapshot(prompt.version,{},'closed')]
    ),
    storeRoot:dir,
    confirm:async({approveOption})=>({status:'success',result:approveOption}),
    dispatch:async()=>{dispatches++;return {dispatched:true};}
  });
  const res=await exec.executeSelectVersion({tab,target});
  assert.equal(res.ok,false);
  assert.equal(res.stage,'recheck');
  assert.equal(res.reason,'menu_not_verified');
  assert.equal(dispatches,0);
  assert.deepEqual(fs.readdirSync(dir),[]);
});

test('完整单次执行：精确确认、独占预留、单次派发、原位回执确认且不重复执行',async t=>{
  const dir=makeTempDir(t);
  let dispatches=0;
  const opId='offline_host_exec_0001';
  const exec=createHostExecutor({
    controller:scriptedController(
      [mountedPage(),mountedPage(),mountedPage(),mountedPage()],
      [
        panelSnapshot(prompt.version),
        panelSnapshot(prompt.version),
        panelSnapshot(template.version),
        panelSnapshot(prompt.version),
        panelSnapshot(prompt.version)
      ]
    ),
    storeRoot:dir,
    confirm:async({approveOption})=>({status:'success',result:approveOption}),
    dispatch:async()=>{dispatches++;return {dispatched:true};}
  });
  const first=await exec.executeSelectVersion({tab,target,operationId:opId});
  assert.equal(first.ok,true);
  assert.equal(first.phase,'confirmed');
  assert.equal(first.reason,'selected_version_observed');
  assert.equal(first.downloaded,false);
  assert.equal(dispatches,1);

  const replay=await exec.executeSelectVersion({tab,target,operationId:opId});
  assert.equal(replay.ok,false);
  assert.equal(replay.reason,'operation_already_reserved');
  assert.equal(replay.reconcileOnly,true);
  assert.equal(dispatches,1);
});

test('派发超时后禁止重放，但仍通过只读核对捕获原位更新',async t=>{
  const dir=makeTempDir(t);
  let dispatches=0;
  const exec=createHostExecutor({
    controller:scriptedController(
      [mountedPage(),mountedPage()],
      [panelSnapshot(prompt.version),panelSnapshot(prompt.version),
        panelSnapshot(prompt.version),panelSnapshot(template.version)]
    ),
    storeRoot:dir,
    confirm:async({approveOption})=>({status:'success',result:approveOption}),
    dispatch:async()=>{dispatches++;throw new Error('simulated 120s timeout');}
  });
  const res=await exec.executeSelectVersion({tab,target,reconcileAttempts:2});
  assert.equal(res.ok,true);
  assert.equal(res.phase,'confirmed');
  assert.equal(res.downloaded,false);
  assert.equal(dispatches,1);
});

test('核对阶段出现密码或隐私条件时立即阻断停机',async t=>{
  const dir=makeTempDir(t);
  const exec=createHostExecutor({
    controller:scriptedController(
      [mountedPage(),mountedPage()],
      [panelSnapshot(prompt.version),panelSnapshot(prompt.version),
        panelSnapshot(template.version,{passwordMention:true})]
    ),
    storeRoot:dir,
    confirm:async({approveOption})=>({status:'success',result:approveOption}),
    dispatch:async()=>({dispatched:true})
  });
  const res=await exec.executeSelectVersion({tab,target});
  assert.equal(res.ok,false);
  assert.equal(res.phase,'blocked');
  assert.equal(res.reason,'condition_review_required');
  assert.equal(res.downloaded,false);
});