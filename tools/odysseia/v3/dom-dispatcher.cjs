'use strict';

const path=require('node:path');
const {spawn:defaultSpawn}=require('node:child_process');
const {route}=require('./discovery.cjs');
const {classify,parseOption}=require('./resources.cjs');
const {selectionKey}=require('./selection.cjs');
const {APP,unwrap}=require('./loom-reader.cjs');

const validTab=x=>typeof x==='string'&&/^browser:[1-9]\d{0,14}$/.test(x);
const DEFAULT_WAITING_SCRIPT=path.resolve(
  __dirname,'../../../VCPDistributedServer/Plugin/WaitingForUrReply/waiting_for_reply.py'
);

// Runs in Electron ISOLATED world. Receives only strictly validated host identity
// via JSON literal; never interpolates untrusted web text into executable syntax.
function selectVersionInDom(expected,routeFn,classifyFn,parseOptionFn){
  const stop=status=>({status,dispatched:false,actions:0});
  const source=routeFn(location.href);
  if(!source||source.guild!==expected.guild||source.thread!==expected.thread)
    return stop('source_mismatch');

  const all=(s,r=document)=>Array.from(r.querySelectorAll(s));
  const visible=e=>{
    const r=e.getBoundingClientRect();
    return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden';
  };
  if(all('[role="dialog"]').some(visible))return stop('dialog_blocked');

  const rowId='chat-messages-'+expected.thread+'-'+expected.message;
  const rows=all('li[id="'+rowId+'"]');
  if(rows.length!==1)return stop(rows.length?'ambiguous_message':'message_not_mounted');
  const row=rows[0];

  const name=row.querySelector('[id="message-username-'+expected.message+'"] span[role="button"]')?.innerText?.trim();
  const hasAppIcon=all('img',row).some(i=>
    /^https:\/\/cdn\.discordapp\.com\/(?:avatars|app-icons)\/1574945584211562577\//.test(i.src)
  );
  if(name!=='odysseia-protect'||!hasAppIcon)return stop('app_unverified');

  const text=row.innerText||'';
  const privateHint=/只有您才能看到|只有你才能看到|Only you can see/i.test(text)||/ephemeral/i.test(row.className);
  if(!privateHint||classifyFn(text)!=='resource_list')return stop('unverified_panel');

  const acc=row.querySelector('[id="message-accessories-'+expected.message+'"]')||row;
  const triggers=all('div[role="button"][aria-expanded]',acc).filter(b=>
    visible(b)&&/请选择一个资源版本/.test(b.innerText||'')&&
    !b.closest('a[href]')&&b.getAttribute('aria-disabled')!=='true'
  );
  if(triggers.length!==1)return stop('trigger_unconfirmed');
  const trigger=triggers[0];
  if(trigger.getAttribute('aria-expanded')!=='true')return stop('menu_not_open');

  const binding=trigger.getAttribute('aria-controls');
  const boundEl=binding?document.getElementById(binding):null;
  const boxes=all('[role="listbox"]').filter(x=>
    visible(x)&&boundEl&&(x===boundEl||boundEl.contains(x)||x.contains(boundEl))
  );
  if(boxes.length!==1)return stop('listbox_unconfirmed');

  const opts=all('[role="option"]',boxes[0]);
  if(opts.length<1||opts.length>25)return stop('options_out_of_range');

  const parsed=opts.map(el=>({el,meta:parseOptionFn(el.innerText)}));
  if(parsed.some(x=>!x.meta))return stop('invalid_option');

  const keyOf=m=>JSON.stringify([m.locked,m.version,m.displayDate,m.fileName]);
  const keys=parsed.map(x=>keyOf(x.meta));
  if(new Set(keys).size!==keys.length)return stop('ambiguous_option');
  const versions=parsed.map(x=>x.meta.version);
  if(new Set(versions).size!==versions.length)return stop('ambiguous_version');

  const wantKey=keyOf(expected.option);
  const matches=parsed.filter(x=>keyOf(x.meta)===wantKey);
  if(matches.length!==1)return stop('option_not_found');

  const el=matches[0].el;
  if(!visible(el)||el.disabled||el.getAttribute('aria-disabled')==='true'||el.closest('a[href],form'))
    return stop('option_not_clickable');

  el.click();
  return {status:'option_clicked',dispatched:true,actions:1};
}

function buildSelectVersionScript(target){
  if(!selectionKey(target))throw new Error('invalid selection target');
  const expected={
    guild:target.guild,
    thread:target.thread,
    message:target.message,
    option:{
      locked:target.option.locked,
      version:target.option.version,
      displayDate:target.option.displayDate,
      fileName:target.option.fileName
    }
  };
  return `return (${selectVersionInDom.toString()})(${JSON.stringify(expected)},${route.toString()},${classify.toString()},${parseOption.toString()});`;
}

// Single-shot Loom dispatcher for host-executor.cjs. Never retries on error or timeout.
function createSelectVersionDispatcher(controller){
  if(typeof controller?.processToolCall!=='function')
    throw new TypeError('Initialized Loom controller required');

  return async function dispatch({tab,target}={}){
    if(!validTab(tab))return {dispatched:false,status:'invalid_tab',actions:0};
    let code;
    try{
      code=buildSelectVersionScript(target);
    }catch{
      return {dispatched:false,status:'invalid_target',actions:0};
    }

    let output;
    try{
      output=await controller.processToolCall({
        command:'execute_script',
        appId:APP,
        targetId:tab,
        executionWorld:'ISOLATED',
        code
      });
    }catch{
      // Conservative: transport failure or timeout after invoke may have clicked.
      return {dispatched:false,timedOut:true,status:'transport_unconfirmed',actions:0};
    }

    const unwrapped=unwrap(output,tab);
    if(!unwrapped.ok){
      return {dispatched:false,timedOut:true,status:unwrapped.status,actions:0};
    }

    const v=unwrapped.value;
    if(v.dispatched===true&&v.status==='option_clicked'&&v.actions===1){
      return {dispatched:true,status:'option_clicked',actions:1};
    }
    if(v.actions===0&&v.dispatched===false){
      return {dispatched:false,status:String(v.status||'dispatch_rejected'),actions:0};
    }
    return {dispatched:false,timedOut:true,status:'dispatch_unconfirmed',actions:0};
  };
}

// Trusted-host stdio adapter for WaitingForUrReply. Passes all prompt data via
// JSON stdin (shell: false), never interpolating text into command arguments.
function createWaitingForReplyConfirm({
  spawn=defaultSpawn,
  pythonPath=process.env.PYTHON||'python',
  scriptPath=DEFAULT_WAITING_SCRIPT,
  env=process.env
}={}){
  if(typeof spawn!=='function')throw new TypeError('spawn function required');
  return async function confirm({title,prompt,approveOption,cancelOption,timeoutSec=120}={}){
    const bounded=Math.min(600,Math.max(10,Math.floor(Number(timeoutSec)||120)));
    const payload=JSON.stringify({
      title:String(title||'Odysseia V3 单次操作授权确认'),
      prompt:String(prompt||''),
      option01:String(approveOption||''),
      option02:String(cancelOption||'取消，不执行任何操作'),
      timeout:bounded
    });
    const hardTimeoutMs=(bounded+15)*1000;

    return await new Promise((resolve,reject)=>{
      let settled=false,stdout='',stderr='';
      const finish=(err,val)=>{
        if(settled)return;
        settled=true;
        clearTimeout(timer);
        if(err)reject(err); else resolve(val);
      };
      const child=spawn(pythonPath,[scriptPath],{
        stdio:['pipe','pipe','pipe'],
        shell:false,
        windowsHide:true,
        env
      });
      const timer=setTimeout(()=>{
        try{child.kill();}catch{/* ignore process already exited */}
        finish(new Error('confirm_timeout'));
      },hardTimeoutMs);

      child.stdout?.setEncoding?.('utf8');
      child.stderr?.setEncoding?.('utf8');
      child.stdout?.on('data',chunk=>{if(stdout.length<65536)stdout+=chunk;});
      child.stderr?.on('data',chunk=>{if(stderr.length<16384)stderr+=chunk;});
      child.on('error',()=>finish(new Error('confirm_spawn_failed')));
      child.on('close',code=>{
        if(code!==0)return finish(new Error('confirm_exit_nonzero'));
        const lines=stdout.trim().split(/\r?\n/).filter(Boolean);
        if(!lines.length)return finish(new Error('confirm_empty_output'));
        try{
          const parsed=JSON.parse(lines[lines.length-1]);
          if(!parsed||typeof parsed!=='object')return finish(new Error('confirm_invalid_json'));
          return finish(null,parsed);
        }catch{
          return finish(new Error('confirm_parse_failed'));
        }
      });
      try{
        child.stdin?.end(payload+'\n','utf8');
      }catch{
        finish(new Error('confirm_stdin_failed'));
      }
    });
  };
}

module.exports={
  selectVersionInDom,
  buildSelectVersionScript,
  createSelectVersionDispatcher,
  createWaitingForReplyConfirm,
  DEFAULT_WAITING_SCRIPT
};