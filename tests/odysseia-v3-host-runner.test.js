'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {EventEmitter}=require('node:events');
const page=require('../tools/odysseia/v3/page.cjs');
const resources=require('../tools/odysseia/v3/resources.cjs');
const {createOdysseiaV3Host}=require('../tools/odysseia/v3/host-runner.cjs');

const TAB='browser:3';
const GUILD='1134557553011998840';
const THREAD='1536619833750454322';
const MESSAGE='1584262199600480286';
const OPTION=Object.freeze({
  locked:true,
  version:'20261217-超极简表格模板V2.5',
  displayDate:'2026/12/17',
  fileName:'V2.5.json'
});

function makeTarget(){
  return {
    guild:GUILD,
    thread:THREAD,
    message:MESSAGE,
    app:'1574945584211562577',
    action:'select_version',
    option:{...OPTION}
  };
}

function envelope(tab,result){
  return {
    details:{
      command:'ExecuteAction',
      appId:'vcpchat-browser',
      targetId:tab,
      actionId:'runtime_execute_script',
      response:{
        status:'success',
        code:'SCRIPT_RESULT_RETURNED',
        result:{
          code:'SCRIPT_RESULT_RETURNED',
          details:{
            executionWorld:'ISOLATED',
            resultPresent:true,
            resultType:'object'
          },
          result
        }
      }
    }
  };
}

function createMockController(){
  let dispatchedCount=0;
  return {
    get dispatchedCount(){return dispatchedCount;},
    async processToolCall(req){
      assert.equal(req.command,'execute_script');
      assert.equal(req.appId,'vcpchat-browser');
      assert.equal(req.executionWorld,'ISOLATED');

      if(req.code===page.code){
        return envelope(req.targetId,{
          status:'thread_mounted',
          source:{guild:GUILD,thread:THREAD},
          hidden:false,
          dialogs:0,
          rows:12,
          rendered:8,
          actions:0
        });
      }

      if(req.code===resources.code){
        if(dispatchedCount===0){
          return envelope(req.targetId,{
            source:{guild:GUILD,thread:THREAD},
            status:'observed',
            items:[{
              id:MESSAGE,
              kind:'resource_list',
              privateHint:true,
              menu:'parsed',
              options:[{...OPTION}]
            }],
            limited:false,
            submitted:false
          });
        }
        return envelope(req.targetId,{
          source:{guild:GUILD,thread:THREAD},
          status:'observed',
          items:[{
            id:MESSAGE,
            kind:'resource_list',
            privateHint:true,
            menu:'closed',
            delivery:{
              status:'panel_observed',
              version:OPTION.version,
              timeLimited:true,
              authorNotePresent:true,
              passwordMention:false,
              reactionMention:false,
              consentMention:false,
              inputCount:0,
              links:[{
                status:'discord_attachment_reference',
                ext:'json',
                hasQuery:true
              }],
              linksLimited:false,
              opened:false,
              downloaded:false
            }
          }],
          limited:false,
          submitted:false
        });
      }

      if(req.code.includes('selectVersionInDom')){
        dispatchedCount++;
        return envelope(req.targetId,{
          status:'option_clicked',
          dispatched:true,
          actions:1
        });
      }

      throw new Error('Unexpected script');
    }
  };
}

function createMockWaitingSpawn(approveAnswer){
  const calls=[];
  function spawn(cmd,args,opts){
    calls.push({cmd,args,opts});
    const child=new EventEmitter();
    child.stdout=new EventEmitter();
    child.stdout.setEncoding=()=>{};
    child.stderr=new EventEmitter();
    child.stderr.setEncoding=()=>{};
    child.kill=()=>{};
    child.stdin={
      end(chunk){
        const payload=JSON.parse(String(chunk).trim());
        calls[calls.length-1].payload=payload;
        process.nextTick(()=>{
          child.stdout.emit('data',JSON.stringify({
            status:'success',
            result:approveAnswer?payload.option01:payload.option02
          })+'\n');
          child.emit('close',0);
        });
      }
    };
    return child;
  }
  return {spawn,calls};
}

test('host-runner 拒绝缺失 controller、相对路径或不存在的 storeRoot 且不自动建目录',()=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'odysseia-host-runner-'));
  const missing=path.join(tmp,'does-not-exist');
  try{
    assert.throws(()=>createOdysseiaV3Host({storeRoot:tmp}),TypeError);
    const controller=createMockController();
    assert.throws(()=>createOdysseiaV3Host({controller,storeRoot:'relative/dir'}),TypeError);
    assert.throws(()=>createOdysseiaV3Host({controller,storeRoot:missing}),/does not exist/);
    assert.equal(fs.existsSync(missing),false);
  }finally{
    fs.rmSync(tmp,{recursive:true,force:true});
  }
});

test('host-runner 默认装配 DOM 派发与独占预留，单次执行确认且禁止同 operationId 重放',async()=>{
  const storeRoot=fs.mkdtempSync(path.join(os.tmpdir(),'odysseia-host-runner-'));
  try{
    const controller=createMockController();
    const host=createOdysseiaV3Host({
      controller,
      storeRoot,
      confirm:async({approveOption})=>({status:'success',result:approveOption})
    });

    const first=await host.executeSelectVersion({
      tab:TAB,
      target:makeTarget(),
      operationId:'op_host_runner_once_01'
    });
    assert.equal(first.ok,true);
    assert.equal(first.phase,'confirmed');
    assert.equal(first.dispatched,true);
    assert.equal(first.downloaded,false);
    assert.equal(controller.dispatchedCount,1);

    const replay=await host.executeSelectVersion({
      tab:TAB,
      target:makeTarget(),
      operationId:'op_host_runner_once_01'
    });
    assert.equal(replay.ok,false);
    assert.equal(replay.dispatched,false);
    assert.equal(controller.dispatchedCount,1);
  }finally{
    fs.rmSync(storeRoot,{recursive:true,force:true});
  }
});

test('host-runner 默认装配 WaitingForUrReply stdio 确认适配器并透传安全选项',async()=>{
  const storeRoot=fs.mkdtempSync(path.join(os.tmpdir(),'odysseia-host-runner-'));
  try{
    const controller=createMockController();
    const mock=createMockWaitingSpawn(true);
    const host=createOdysseiaV3Host({
      controller,
      storeRoot,
      waitingConfirmOptions:{spawn:mock.spawn,pythonPath:'python',scriptPath:'waiting_for_reply.py'}
    });

    const res=await host.executeSelectVersion({
      tab:TAB,
      target:makeTarget(),
      operationId:'op_host_runner_waiting_01'
    });
    assert.equal(res.ok,true);
    assert.equal(res.phase,'confirmed');
    assert.equal(mock.calls.length,1);
    assert.equal(mock.calls[0].opts.shell,false);
    assert.match(mock.calls[0].payload.option01,/20261217-超极简表格模板V2\.5/);
    assert.equal(controller.dispatchedCount,1);
  }finally{
    fs.rmSync(storeRoot,{recursive:true,force:true});
  }
});

test('host-runner 暴露只读预检与静态资源统一检查入口',()=>{
  const storeRoot=fs.mkdtempSync(path.join(os.tmpdir(),'odysseia-host-runner-'));
  try{
    const host=createOdysseiaV3Host({
      controller:createMockController(),
      storeRoot
    });
    const inspected=host.inspectResource(Buffer.from(JSON.stringify({
      mate:{type:'chatSheets',version:2},
      sheet_demo:{uid:'u1',name:'n1',content:[{}]}
    }),'utf8'));
    assert.equal(inspected.status,'parsed');
    assert.equal(inspected.executed,false);
    assert.ok(inspected.candidates.includes('table_template_candidate'));
  }finally{
    fs.rmSync(storeRoot,{recursive:true,force:true});
  }
});