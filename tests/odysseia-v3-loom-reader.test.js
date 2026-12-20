'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const controller=require('../VCPDistributedServer/Plugin/LoomController/LoomControllerService.js');
const page=require('../tools/odysseia/v3/page.cjs');
const resources=require('../tools/odysseia/v3/resources.cjs');
const {APP,unwrap,createReader}=require('../tools/odysseia/v3/loom-reader.cjs');

const tab='browser:42';
const source={guild:'1134557553011998840',thread:'1536619833750454322'};
const message='1584193671098794044';
const prompt={locked:true,version:'20261217--填表提示词',
  displayDate:'2026/12/17',fileName:'DeepSeek-Flash_SQLite_V2.5.json'};
const template={locked:true,version:'20261217-超极简表格模板V2.5',
  displayDate:'2026/12/17',fileName:'V2.5.json'};
const target={...source,message,app:'1574945584211562577',
  action:'select_version',option:template};

function makeReceipt(value,{targetId=tab,appId=APP,world='ISOLATED',
  code='SCRIPT_RESULT_RETURNED',status='success'}={}){
  return {
    content:[{type:'text',text:'synthetic markdown ignored'}],
    details:{
      command:'ExecuteAction',appId,actionId:'runtime_execute_script',
      targetId,executedAt:'2026-01-01T00:00:00.000Z',
      response:{
        status,code,message:'fixture',
        result:{
          code,message:'fixture',result:value,
          details:{executionWorld:world,resultPresent:true,resultType:'object'},
          backendUsed:'electron-isolated-world'
        }
      }
    }
  };
}

function pageResult(patch={}){
  return {status:'thread_mounted',source,rows:6,rendered:6,
    otherRows:0,nav:1,dialogs:0,hidden:false,continueCount:0,actions:0,...patch};
}

function resourceResult(patch={}){
  return {
    source,status:'observed',limited:false,submitted:false,
    items:[{
      id:message,kind:'resource_list',privateHint:true,menu:'parsed',
      options:[prompt,template],
      delivery:{status:'panel_observed',version:prompt.version,
        inputCount:0,passwordMention:false,reactionMention:false,
        consentMention:false,opened:false,downloaded:false}
    }],
    ...patch
  };
}

test('unwrap拒绝非ISOLATED、跨标签、异常状态和缺失结构化对象',()=>{
  assert.equal(unwrap(makeReceipt(pageResult()),tab).ok,true);
  assert.equal(unwrap(makeReceipt(pageResult({}),{world:'MAIN'}),tab).status,'unverified_execution_context');
  assert.equal(unwrap(makeReceipt(pageResult({}),{targetId:'browser:99'}),tab).status,'receipt_target_mismatch');
  assert.equal(unwrap(makeReceipt(pageResult({}),{appId:'other'}),tab).status,'receipt_target_mismatch');
  assert.equal(unwrap(makeReceipt(pageResult({}),{status:'error'}),tab).status,'execution_unconfirmed');
  assert.equal(unwrap(makeReceipt('string_only'),tab).status,'invalid_business_result');
  assert.equal(unwrap(makeReceipt(pageResult()),'tab-invalid').status,'invalid_tab');
});

test('createReader通过真实LoomControllerService完成只读预检且不授权派发',async()=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'odysseia-reader-only-'));
  const seen=[];
  const fakeManager={
    appDataRoot:tmp,
    normalizeLoomActionId:id=>id==='execute_script'?'runtime_execute_script':id,
    async executeWebAgentAction(appId,actionId,params){
      seen.push({appId,actionId,targetId:params.targetId,
        world:params.executionWorld,code:params.code});
      const payload=params.code===page.code?pageResult():resourceResult();
      return {
        appId,actionId:'runtime_execute_script',targetId:params.targetId,
        executedAt:'2026-01-01T00:00:00.000Z',
        response:{
          status:'success',code:'SCRIPT_RESULT_RETURNED',message:'fixture',
          result:{
            code:'SCRIPT_RESULT_RETURNED',message:'fixture',result:payload,
            details:{executionWorld:'ISOLATED',resultPresent:true,resultType:'object'},
            backendUsed:'electron-isolated-world'
          }
        }
      };
    }
  };
  try{
    controller.initialize({
      services:{loomManager:fakeManager},
      skillsRoot:path.join(tmp,'LoomSkills'),
      logger:{log(){},warn(){},error(){},info(){},debug(){}}
    });
    const reader=createReader(controller);
    const check=await reader.checkSelection(tab,target);
    assert.equal(check.ok,true);
    assert.equal(check.status,'identity_matched');
    assert.equal(check.matched,true);
    assert.equal(check.dispatchAllowed,false);
    assert.equal(check.actions,0);
    assert.equal(seen.length,2);
    assert.equal(seen[0].world,'ISOLATED');
    assert.equal(seen[0].code,page.code);
    assert.equal(seen[1].world,'ISOLATED');
    assert.equal(seen[1].code,resources.code);
  }finally{
    if(typeof controller._test?.resetForTests==='function')
      await controller._test.resetForTests();
    fs.rmSync(tmp,{recursive:true,force:true});
  }
});

test('页面未挂载、登录页和跨线程来源在资源读取前直接阻断',async()=>{
  for(const [payload,expected] of [
    [pageResult({status:'app_handoff',rows:0,rendered:0}),'app_handoff'],
    [{status:'login_route',actions:0},'login_route'],
    [pageResult({source:{...source,thread:'1583218362769477702'}}),'source_mismatch'],
    [pageResult({hidden:true}),'page_evidence_inconsistent']
  ]){
    let calls=0;
    const reader=createReader({
      async processToolCall(){calls++;return makeReceipt(payload);}
    });
    const res=await reader.checkSelection(tab,target);
    assert.equal(res.ok,false);
    assert.equal(res.status,expected);
    assert.equal(res.dispatchAllowed,false);
    assert.equal(calls,1);
  }
});

test('传输异常不泄露原始错误文本，资源截断或submitted异常均拒绝',async()=>{
  const failing=createReader({
    async processToolCall(){throw new Error('privateFixtureTransportSecret');}
  });
  const errRes=await failing.readPage(tab,source);
  assert.equal(errRes.ok,false);
  assert.equal(errRes.status,'transport_unconfirmed');
  assert.doesNotMatch(JSON.stringify(errRes),/privateFixtureTransportSecret/);

  for(const [patch,expected] of [
    [{limited:true},'incomplete_snapshot'],
    [{submitted:true},'invalid_resource_result'],
    [{status:'dialog_blocked'},'dialog_blocked'],
    [{status:'no_verified_reply'},'no_verified_reply']
  ]){
    const reader=createReader({
      async processToolCall(){return makeReceipt(resourceResult(patch));}
    });
    const res=await reader.readResources(tab,source);
    assert.equal(res.ok,false);
    assert.equal(res.status,expected);
    assert.equal(res.actions,0);
  }
});