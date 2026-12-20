'use strict';
const installed = require('../skills.create.json').find(s=>s.skillId==='odysseia-read');
function messageTime(row,id){
  if(typeof id!=='string'||!/^\d{17,20}$/.test(id))return null;
  const created=Number((BigInt(id)>>22n)+1420070400000n);
  const own='#message-timestamp-'+id;
  const time=row.querySelector(own+' time[datetime],time'+own+'[datetime]')?.dateTime;
  return time&&Date.parse(time)===created?time:new Date(created).toISOString();
}
function generate(direction) {
  if (!['first','next','previous'].includes(direction)) throw new Error('invalid direction');
  const original=installed.code1;
  const selector='[id^="chat-messages-"]';
  if(!original.includes(selector)||!original.includes('messages.slice(0,20)'))
    throw new Error('unrecognized V1 reader');
  const oldTime="time:row.querySelector('time[datetime]')?.dateTime||null";
  if(original.split(oldTime).length!==2)throw new Error('unrecognized V1 timestamp');
  // Discord SPA forum threads use /channels/G/F/threads/T.
  // Preserve direct channel and message routes and bind rows to T, not F.
  const routeLine=original.split('\n')[0];
  const binding='const [,guild,channel]=m;';
  if(!routeLine.startsWith('const m=location.pathname.match(')||
     original.split(binding).length!==2)
    throw new Error('unrecognized V1 route contract');
  const threadRoute=String.raw`const m=location.pathname.match(/^\/channels\/(1134557553011998840|1380075940285124724)\/(\d{17,20})(?:\/(?:threads\/(\d{17,20})|\d{17,20}))?\/?$/);`;
  const reader=original.replace(routeLine,()=>threadRoute)
    .replace(binding,'const guild=m[1],channel=m[3]||m[2];')
    .replace(selector,'li[id^="chat-messages-"]')
    .replace(oldTime,()=>`time:(${messageTime.toString()})(row,id)`)
    .replace('messages.slice(0,20)','messages');
  return `return (${browse.toString()})(${JSON.stringify(direction)},()=>{\n${reader}\n});`;
}
async function browse(direction,read) {
  const initial=location.href;
  const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const visible=e=>e.getClientRects().length>0&&getComputedStyle(e).visibility!=='hidden';
  const kind='messages';
  const snapshot=()=>location.href===initial?read():{status:'route_changed'};
  let view=snapshot();
  if(view.status!=='ok')return {kind,status:view.status,complete:false};
  const {source,channel}=view;
  const key=Symbol.for('odysseia.v2.messages.progress.1');
  const stored=globalThis[key];
  const same=stored?.source===source&&stored?.route===initial;
  const saved=same?stored[direction]:null;
  const seen=new Set(saved?.ids||[]);
  const maxSeen=5000;
  const blocked=status=>({kind,source,status,complete:false});
  if(direction==='first'&&!view.firstPostMounted){
    const candidates=[...document.querySelectorAll('button,[role="button"]')]
      .filter(e=>visible(e)&&!e.disabled&&e.getAttribute('aria-disabled')!=='true'&&
        !e.closest('nav,li,[role="article"],[role="dialog"]')&&
        /^(跳转至顶部|Jump to Top)$/i.test((e.getAttribute('aria-label')||e.innerText||'').trim()));
    if(candidates.length!==1)return blocked('jump_unavailable');
    candidates[0].click();
    for(let i=0;i<30;i++){
      await delay(150);
      view=snapshot();
      if(view.status!=='ok'&&view.status!=='not_ready')return blocked(view.status);
      if(view.firstPostMounted)break;
    }
  }
  if(direction==='first'){
    const item=view.messages?.find(m=>m.id===channel);
    if(!item)return blocked('first_not_mounted');
    delete globalThis[key];
    return {status:'ok',kind,source,direction,items:[item],firstPostMounted:true,
      resume:{anchor:item.id,url:item.url},complete:false,confirmedEnd:false};
  }
  const found=new Map(),windows=[];
  let previous=saved?.window||[],stop='step_budget',lastTop=null,stalls=0,anchor=saved?.anchor||null;
  const sign=direction==='previous'?-1:1;
  for(let step=0;step<=3;step++){
    if(step){
      for(let poll=0;poll<10;poll++){
        await delay(80);
        view=snapshot();
        if(view.status!=='ok'&&view.status!=='not_ready')break;
        if(view.status==='ok'){
          const ids=view.messages.map(m=>m.id);
          if(ids.length!==previous.length||ids.some((id,i)=>id!==previous[i]))break;
          if(poll>=5)break;
        }
      }
      if(view.status==='not_ready'){await delay(240);view=snapshot();}
    }
    if(view.status!=='ok')return blocked(view.status);
    if(view.source!==source)return blocked('route_changed');
    const row=document.querySelector('li[id^="chat-messages-'+channel+'-"]');
    let sc=row?.parentElement;
    while(sc&&!(sc.clientHeight>100&&['auto','scroll'].includes(getComputedStyle(sc).overflowY)))
      sc=sc.parentElement;
    if(!sc)return blocked('no_scroller');
    const rect=sc.getBoundingClientRect();
    if(rect.right<=0||rect.left>=innerWidth||rect.bottom<=0||rect.top>=innerHeight)
      return blocked('layout_clipped');
    for(let e=sc;e;e=e.parentElement)
      if(!e.clientWidth&&['hidden','clip'].includes(getComputedStyle(e).overflowX))
        return blocked('layout_clipped');
    const current=view.messages.map(m=>m.id);
    const overlap=current.filter(id=>previous.includes(id)).length;
    if(previous.length&&!overlap){
      if(!windows.length)return {...blocked('discontinuity'),items:[],windows:[],stop:'discontinuity',confirmedEnd:false};
      stop='discontinuity';break;
    }
    const ordered=sign<0?[...view.messages].reverse():view.messages;
    const before=found.size;
    for(const msg of ordered){
      if(seen.has(msg.id))continue;
      if(seen.size>=maxSeen){stop='history_capacity';break;}
      if(found.size>=32){stop='capacity';break;}
      found.set(msg.id,msg);
      seen.add(msg.id);
      anchor={id:msg.id,url:msg.url};
    }
    const top=Math.round(sc.scrollTop),added=found.size-before;
    windows.push({top,added,overlap,mounted:current.length});
    stalls=top===lastTop&&!added?stalls+1:0;
    previous=current;lastTop=top;
    if(stop==='capacity'||stop==='history_capacity')break;
    if(sign<0&&current.includes(channel)&&seen.has(channel)){stop='first_post_reached';break;}
    if(found.size>=32){stop='capacity';break;}
    if(stalls>=2){stop='stalled';break;}
    if(step===3)break;
    const stride=Math.max(1,Math.floor(sc.clientHeight*.8));
    let distance=stride;
    const record=windows[windows.length-1];
    if(current.length&&current.every(id=>seen.has(id))&&typeof document.querySelectorAll==='function'){
      const rows=[...document.querySelectorAll('li[id^="chat-messages-'+channel+'-"]')];
      const ids=rows.map(e=>e.id.split('-').pop());
      const edge=sign>0?rows[rows.length-1]:rows[0];
      if(edge&&ids.length===current.length&&ids.every((id,i)=>id===current[i]&&seen.has(id))&&
          typeof sc.contains==='function'&&sc.contains(edge)){
        const box=edge.getBoundingClientRect();
        const gap=sign>0?box.bottom-rect.bottom:rect.top-box.top;
        if(Number.isFinite(gap)&&gap>stride&&box.height>0){
          distance=Math.min(Math.floor(gap+sc.clientHeight*.2),Math.floor(sc.clientHeight*20));
          record.scrollMode='read_edge';
          record.edge=sign>0?ids[ids.length-1]:ids[0];
        }
      }
    }
    record.scrollMode=record.scrollMode||'viewport';
    record.requestedDelta=sign*distance;
    sc.scrollBy({top:sign*distance,behavior:'instant'});
  }
  const items=[...found.values()].sort((a,b)=>a.id.length-b.id.length||a.id.localeCompare(b.id));
  if(windows.length){
    const progress=same?{...stored}:{source,route:initial};
    progress[direction]={ids:[...seen],window:previous.slice(),anchor};
    globalThis[key]=progress;
  }
  return {status:windows.length?'ok':'not_ready',kind,source,direction,items,windows,stop,
    cumulative:seen.size,unique:items.length,reset:!!stored&&!same,
    moved:windows.some(w=>w.top!==windows[0].top),firstPostMounted:previous.includes(channel),
    resume:anchor?{anchor:anchor.id,url:anchor.url,top:lastTop}:null,
    complete:false,confirmedEnd:false};
}
module.exports={generate,browse,messageTime};