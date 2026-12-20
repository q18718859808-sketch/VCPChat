'use strict';

const {randomBytes}=require('node:crypto');
const {plan,advance}=require('./workflow.cjs');
const {reserveOnce}=require('./reservation.cjs');
const {createReader}=require('./loom-reader.cjs');

const DEFAULT_TTL_MS=120000;
const MAX_TTL_MS=600000;

function defaultOperationId(){
  return 'op_'+randomBytes(12).toString('hex');
}

function buildConfirmationPrompt(target){
  const {guild,thread,message,option}=target;
  const approveOption='批准选择版本：'+option.version+'（'+option.fileName+'）';
  const cancelOption='取消，不执行任何操作';
  const prompt=[
    '请确认是否授权单次版本选择（仅查看后续条件，不下载、不提交密码、不点赞）：',
    `- 社区：${guild}`,
    `- 帖子：${thread}`,
    `- 临时消息：${message}`,
    `- 目标版本：${option.version}`,
    `- 显示日期：${option.displayDate}`,
    `- 完整文件名：${option.fileName}`
  ].join('\n');
  return {
    title:'Odysseia V3 单次操作授权确认',
    prompt,
    approveOption,
    cancelOption
  };
}

// Trusted-host coordinator for select_version.
// Does not mint authorization from web content; requires an exact match
// against a host-generated approval option from the operator dialog.
function createHostExecutor({
  controller,
  storeRoot,
  confirm,
  dispatch,
  clock=()=>Date.now(),
  makeOperationId=defaultOperationId,
  sleep=async()=>{}
}={}){
  if(typeof confirm!=='function')
    throw new TypeError('Trusted operator confirm handler required');
  if(typeof dispatch!=='function')
    throw new TypeError('Single-shot dispatch handler required');
  const reader=createReader(controller);

  async function executeSelectVersion({
    tab,
    target,
    operationId,
    ttlMs=DEFAULT_TTL_MS,
    reconcileAttempts=2,
    reconcileDelayMs=0
  }={}){
    let state;
    try{
      state=plan(target);
    }catch{
      return {ok:false,phase:'blocked',reason:'invalid_target',
        dispatched:false,downloaded:false};
    }
    if(state.target.action!=='select_version'){
      return {ok:false,phase:'blocked',reason:'unsupported_action',
        dispatched:false,downloaded:false};
    }
    if(!Number.isSafeInteger(ttlMs)||ttlMs<1000||ttlMs>MAX_TTL_MS){
      return {ok:false,phase:'blocked',reason:'invalid_ttl',
        dispatched:false,downloaded:false};
    }
    const maxPolls=Math.min(5,Math.max(1,Number(reconcileAttempts)||1));

    // 1. Read-only pre-check before troubling the operator.
    const precheck=await reader.checkSelection(tab,state.target);
    if(!precheck.ok){
      return {ok:false,phase:'blocked',stage:precheck.stage||'precheck',
        reason:precheck.status,dispatched:false,downloaded:false};
    }

    // 2. Explicit trusted-operator confirmation (exact option match only).
    const dialog=buildConfirmationPrompt(state.target);
    let reply;
    try{
      reply=await confirm({
        ...dialog,
        timeoutSec:Math.ceil(ttlMs/1000)
      });
    }catch{
      return {ok:false,phase:'blocked',stage:'confirm',
        reason:'confirmation_unavailable',dispatched:false,downloaded:false};
    }
    const answer=typeof reply==='string'?reply:
      (reply&&reply.status==='success'&&typeof reply.result==='string'?reply.result:null);
    if(answer!==dialog.approveOption){
      const cancelled=advance(state,{type:'cancel'},clock());
      return {ok:false,phase:cancelled.phase,stage:'confirm',
        reason:'operator_declined',dispatched:false,downloaded:false};
    }

    // 3. Bind authorization in workflow state machine.
    const opId=typeof operationId==='string'?operationId:makeOperationId();
    const authNow=clock();
    state=advance(state,{
      type:'authorize',
      origin:'trusted_operator',
      explicit:true,
      target:state.target,
      operationId:opId,
      expiresAt:authNow+ttlMs
    },authNow);
    if(state.phase!=='authorized'){
      return {ok:false,phase:state.phase,stage:'authorize',
        reason:state.reason||'authorization_failed',
        dispatched:false,downloaded:false};
    }

    // 4. Re-verify live read-only snapshot after operator confirmation.
    const recheck=await reader.checkSelection(tab,state.target);
    if(!recheck.ok){
      return {ok:false,phase:'blocked',stage:'recheck',
        reason:recheck.status,operationId:opId,
        dispatched:false,downloaded:false};
    }

    // 5. Durable single-use reservation before any side-effecting dispatch.
    const reserveNow=clock();
    const reserved=reserveOnce(storeRoot,state,{
      type:'reserve',
      target:state.target,
      operationId:opId,
      sourceVerified:true,
      rulesSatisfied:true,
      uniqueControl:true,
      draftEmpty:true,
      visible:true,
      appVerified:true,
      snapshot:recheck.snapshot
    },reserveNow);
    if(!reserved.dispatchAllowed){
      return {
        ok:false,
        phase:reserved.state?.phase||'blocked',
        stage:'reserve',
        reason:reserved.status,
        reconcileOnly:reserved.reconcileOnly===true,
        operationId:opId,
        dispatched:false,
        downloaded:false
      };
    }
    state=reserved.state;

    // 6. Single-shot dispatch. Never retry on error or timeout.
    let dispatchAttempted=true;
    try{
      const outcome=await dispatch({
        tab,
        target:state.target,
        operationId:opId,
        baseline:recheck.snapshot
      });
      if(outcome&&outcome.timedOut===true){
        state=advance(state,{type:'timeout'},clock());
      }else{
        state=advance(state,{
          type:'dispatch_result',
          target:state.target,
          operationId:opId,
          dispatched:outcome?.dispatched===true
        },clock());
      }
    }catch{
      state=advance(state,{type:'timeout'},clock());
    }

    // 7. Read-only reconciliation (in-place message edit detection).
    for(let attempt=0;attempt<maxPolls;attempt++){
      if(attempt>0&&reconcileDelayMs>0)await sleep(reconcileDelayMs);
      const observed=await reader.readResources(tab,state.target);
      if(!observed.ok)continue;

      const rows=observed.snapshot.items.filter(x=>x?.id===state.target.message);
      if(rows.length!==1)continue;
      const row=rows[0];
      const kind=row.kind==='challenge'?'challenge':'delivery_panel';
      const next=advance(state,{
        type:'observe',
        target:state.target,
        operationId:opId,
        correlated:true,
        afterBaseline:true,
        appVerified:true,
        replyId:state.target.message,
        kind,
        snapshot:observed.snapshot
      },clock());
      state=next;

      if(state.phase==='confirmed'){
        return {
          ok:true,
          phase:'confirmed',
          reason:state.reason,
          operationId:opId,
          replyId:state.replyId,
          dispatched:dispatchAttempted,
          downloaded:false
        };
      }
      if(state.phase==='blocked'){
        return {
          ok:false,
          phase:'blocked',
          stage:'reconcile',
          reason:state.reason,
          operationId:opId,
          dispatched:dispatchAttempted,
          downloaded:false
        };
      }
    }

    if(state.phase==='awaiting_reply'){
      state=advance(state,{type:'timeout'},clock());
    }
    return {
      ok:false,
      phase:'uncertain',
      stage:'reconcile',
      reason:'reconcile_pending',
      reconcileOnly:true,
      operationId:opId,
      dispatched:dispatchAttempted,
      downloaded:false
    };
  }

  return Object.freeze({executeSelectVersion});
}

module.exports={createHostExecutor,buildConfirmationPrompt};