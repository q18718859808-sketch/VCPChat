'use strict';

const page=require('./page.cjs');
const resources=require('./resources.cjs');
const {selectionKey,matchSelection}=require('./selection.cjs');

const APP='vcpchat-browser';
const GUILDS=new Set(['1134557553011998840','1380075940285124724']);
const PAGE_STATES=new Set([
  'thread_mounted','background_thread','layout_clipped',
  'thread_not_mounted','app_handoff','web_continue_available',
  'web_continue_unconfirmed','ambiguous_web_continue',
  'login_route','login_required','age_gate','access_denied',
  'dialog_blocked','loading','connection_error','not_ready',
  'out_of_scope'
]);
const RESOURCE_STATES=new Set([
  'observed','no_verified_reply','dialog_blocked','out_of_scope'
]);

const plain=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const validTab=x=>typeof x==='string'&&/^browser:[1-9]\d{0,14}$/.test(x);
const validSource=x=>plain(x)&&GUILDS.has(x.guild)&&
  typeof x.thread==='string'&&/^\d{17,20}$/.test(x.thread);

function fail(status,extra={}){
  return {ok:false,status,...extra,actions:0};
}

function unwrap(output,tab){
  if(!validTab(tab))return fail('invalid_tab');
  const d=output?.details;
  if(!plain(d)||d.command!=='ExecuteAction')
    return fail('invalid_receipt');
  if(d.appId!==APP||d.targetId!==tab)
    return fail('receipt_target_mismatch');
  if(!['runtime_execute_script','execute_script'].includes(d.actionId))
    return fail('unexpected_action');

  const response=d.response;
  if(!plain(response)||response.status!=='success'||
     response.code!=='SCRIPT_RESULT_RETURNED')
    return fail('execution_unconfirmed');

  const envelope=response.result;
  if(!plain(envelope)||envelope.code!=='SCRIPT_RESULT_RETURNED')
    return fail('invalid_envelope');

  const details=envelope.details;
  if(details?.executionWorld!=='ISOLATED'||
     details?.resultPresent!==true||
     details?.resultType!=='object')
    return fail('unverified_execution_context');

  if(!plain(envelope.result))
    return fail('invalid_business_result');

  return {ok:true,value:envelope.result};
}

// Use an existing host controller. Do not initialize a second production
// Loom runtime or replace its service instances.
function createReader(controller){
  if(typeof controller?.processToolCall!=='function')
    throw new TypeError('Initialized Loom controller required');

  // No user or page strings are interpolated into executable code.
  // Only the two fixed read-only probes are accepted.
  async function invoke(tab,kind){
    if(!validTab(tab))return fail('invalid_tab');
    const code=kind==='page'?page.code:
      kind==='resources'?resources.code:null;
    if(!code)return fail('unsupported_probe');

    try{
      const output=await controller.processToolCall({
        command:'execute_script',
        appId:APP,
        targetId:tab,
        executionWorld:'ISOLATED',
        code
      });
      return unwrap(output,tab);
    }catch{
      // Underlying errors may contain page text or transport metadata.
      return fail('transport_unconfirmed');
    }
  }

  async function readPage(tab,expected){
    if(!validSource(expected))return fail('invalid_source');
    const result=await invoke(tab,'page');
    if(!result.ok)return result;

    const value=result.value;
    if(!PAGE_STATES.has(value.status)||value.actions!==0)
      return fail('invalid_page_result');

    if(value.status==='login_route'||value.status==='out_of_scope')
      return fail(value.status);

    if(!validSource(value.source)||
       value.source.guild!==expected.guild||
       value.source.thread!==expected.thread)
      return fail('source_mismatch');

    if(value.status!=='thread_mounted')return fail(value.status);
    if(value.hidden!==false||value.dialogs!==0||
       !Number.isSafeInteger(value.rows)||value.rows<1||
       !Number.isSafeInteger(value.rendered)||value.rendered<1||
       value.rendered>value.rows)
      return fail('page_evidence_inconsistent');

    return {
      ok:true,status:'thread_mounted',
      source:{guild:expected.guild,thread:expected.thread},
      rows:value.rows,rendered:value.rendered,actions:0
    };
  }

  async function readResources(tab,expected){
    if(!validSource(expected))return fail('invalid_source');
    const result=await invoke(tab,'resources');
    if(!result.ok)return result;

    const value=result.value;
    if(!RESOURCE_STATES.has(value.status))
      return fail('invalid_resource_result');
    if(value.status==='out_of_scope')return fail('out_of_scope');

    if(!validSource(value.source)||
       value.source.guild!==expected.guild||
       value.source.thread!==expected.thread)
      return fail('source_mismatch');

    if(value.status==='dialog_blocked')return fail('dialog_blocked');
    if(value.submitted!==false)return fail('invalid_resource_result');
    if(value.status==='no_verified_reply')return fail('no_verified_reply');
    if(value.limited!==false||!Array.isArray(value.items)||value.items.length>20)
      return fail('incomplete_snapshot');

    return {
      ok:true,status:'observed',
      source:{guild:expected.guild,thread:expected.thread},
      snapshot:value,actions:0
    };
  }

  // Read-only pre-check for version selection. Matching identity never
  // authorizes or dispatches an interaction on its own.
  async function checkSelection(tab,target){
    if(!selectionKey(target))
      return fail('invalid_target',{matched:false,dispatchAllowed:false});

    const pageCheck=await readPage(tab,target);
    if(!pageCheck.ok)
      return fail(pageCheck.status,{stage:'page',matched:false,dispatchAllowed:false});

    const resourceCheck=await readResources(tab,target);
    if(!resourceCheck.ok)
      return fail(resourceCheck.status,{stage:'resources',matched:false,dispatchAllowed:false});

    const match=matchSelection(target,resourceCheck.snapshot);
    if(!match.matched)
      return fail(match.status,{stage:'selection',matched:false,dispatchAllowed:false});

    return {
      ok:true,
      status:'identity_matched',
      matched:true,
      dispatchAllowed:false,
      source:pageCheck.source,
      page:pageCheck,
      snapshot:resourceCheck.snapshot,
      actions:0
    };
  }

  return Object.freeze({readPage,readResources,checkSelection});
}

module.exports={APP,PAGE_STATES,RESOURCE_STATES,unwrap,createReader};