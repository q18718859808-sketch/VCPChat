'use strict';
const {normalizeDecorative}=require('./normalize.cjs');
async function scanChannels(normFn) {
  const route=location.pathname.match(/^\/channels\/(1134557553011998840|1380075940285124724)(?:\/\d{17,20}(?:\/(?:threads\/\d{17,20}|\d{17,20}))?)?\/?$/);
  const norm=typeof normFn==='function'?normFn:(s=>typeof s==='string'?s.trim():'');
  if(location.origin!=='https://discord.com'||!route)return {status:'out_of_scope'};
  const guild=route[1],initial=location.href;
  const source='https://discord.com/channels/'+guild;
  const prefix='/channels/'+guild+'/';
  const selector='a[href^="'+prefix+'"]';
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const visible=e=>e.getClientRects().length>0&&getComputedStyle(e).visibility!=='hidden';
  const found=new Map(),categories=new Map(),windows=[];
  let previous=[],lastTop=null,stationary=0,stop='step_budget';
  function inspect(){
    if(location.href!==initial)return {status:'route_changed'};
    if([...document.querySelectorAll('[role="dialog"]')].some(visible))
      return {status:'dialog_blocked'};
    const heads=[...document.querySelectorAll('h1,h2,[role="heading"]')]
      .filter(e=>visible(e)&&!e.closest('nav,li')).map(e=>e.innerText.trim());
    if(heads.some(t=>/有年龄限制的频道|年龄受限频道|age.restricted channel/i.test(t)))
      return {status:'age_gate'};
    if(heads.some(t=>/无权访问|没有权限查看|没有访问权限|missing access|no access/i.test(t)))
      return {status:'access_denied'};
    const nav=[...document.querySelectorAll('nav')].find(n=>visible(n)&&n.querySelector(selector));
    if(!nav)return {status:'not_ready'};
    let sc=nav.querySelector(selector)?.parentElement;
    while(sc&&sc!==nav&&!(sc.clientHeight>100&&['auto','scroll'].includes(getComputedStyle(sc).overflowY)))
      sc=sc.parentElement;
    if(!sc||sc===nav)return {status:'no_scroller'};
    const rect=sc.getBoundingClientRect();
    if(!sc.clientWidth||rect.right<=0||rect.left>=innerWidth)return {status:'layout_clipped'};
    return {status:'ok',sc};
  }
  for(let step=0;step<=5;step++){
    let view=inspect();
    for(let retry=0;retry<8&&view.status==='not_ready';retry++){await wait(100);view=inspect();}
    if(view.status!=='ok')return {status:view.status,kind:'channels',source,windows,complete:false};
    const {sc}=view;
    const local=new Map();
    let category=null;
    for(const e of sc.querySelectorAll('[aria-expanded][aria-label],'+selector)){
      if(!visible(e))continue;
      const label=(e.getAttribute('aria-label')||e.innerText||'').trim();
      if(!e.matches('a[href]')){
        if(/类别|category/i.test(label)){
          category=label.replace(/\s*[（(](?:类别|category)[）)]/i,'').trim().slice(0,100);
          categories.set(category,e.getAttribute('aria-expanded')==='true');
        }
        continue;
      }
      const path=e.getAttribute('href');
      const id=path.slice(prefix.length);
      if(!/^\d{17,20}$/.test(id)||local.has(id))continue;
      const type=label.match(/[（(]([^（）()]*频道|Forum Channel|Text Channel|Announcement Channel)[）)]/i)?.[1]||null;
      const name=label.replace(/^(?:未读|[\d,]+ 个提及)[，,]\s*/,'')
        .split(/[（(](?:文字频道|论坛频道|公告频道|语音频道|Forum Channel|Text Channel|Announcement Channel)[）)]/i)[0].trim();
      const rawName=name.slice(0,120);
      const rawCategory=category||found.get(id)?.category||null;
      local.set(id,{id,name:rawName,normalizedName:norm(rawName).slice(0,120),
        category:rawCategory,normalizedCategory:rawCategory?norm(rawCategory).slice(0,100):null,type,
        ageRestricted:/年龄限制|age.restricted/i.test(label),
        privateLabel:/私密频道|private channel/i.test(label),url:'https://discord.com'+path});
    }
    const ids=[...local.keys()];
    if(!ids.length){stop='unparsed_window';break;}
    const overlap=ids.filter(id=>previous.includes(id)).length;
    if(previous.length&&!overlap){stop='discontinuity';break;}
    const added=ids.filter(id=>!found.has(id)).length;
    if(found.size+added>120){stop='capacity';break;}
    for(const [id,item] of local)found.set(id,item);
    const top=Math.round(sc.scrollTop);
    const bottom=top+sc.clientHeight>=sc.scrollHeight-2;
    windows.push({top,mounted:ids.length,overlap,added,bottom,first:ids[0],last:ids.at(-1)});
    stationary=lastTop===top&&!added?stationary+1:0;
    lastTop=top;
    previous=ids;
    if(bottom&&sc.scrollHeight<=sc.clientHeight+2){stop='boundary_observed';break;}
    if(stationary>=2||(bottom&&stationary>=1)){stop=bottom?'boundary_observed':'stalled';break;}
    if(step===5)break;
    const prevFirst=ids[0],prevLast=ids.at(-1),prevCount=ids.length;
    sc.scrollBy({top:Math.max(1,Math.floor(sc.clientHeight*.8)),behavior:'instant'});
    for(let poll=0;poll<8;poll++){
      await wait(80);
      if(location.href!==initial)break;
      if(Math.round(sc.scrollTop)!==top){
        const cur=[...sc.querySelectorAll(selector)].filter(visible);
        const curFirst=cur[0]?.getAttribute('href')?.slice(prefix.length);
        const curLast=cur.at(-1)?.getAttribute('href')?.slice(prefix.length);
        if(cur.length!==prevCount||curFirst!==prevFirst||curLast!==prevLast)break;
        if(poll>=2)break;
      }else if(poll>=2){
        break;
      }
    }
  }
  return {status:found.size?'ok':'not_ready',kind:'channels',source,guild,
    items:[...found.values()],categories:[...categories].map(([name,expanded])=>({name,expanded})),
    windows,unique:found.size,moved:windows.some(w=>w.top!==windows[0].top),
    resume:{top:lastTop,anchor:previous.at(-1)||null},stop,complete:false,confirmedEnd:false};
}
module.exports={scanChannels,normalizeDecorative,code:'return ('+scanChannels.toString()+')('+normalizeDecorative.toString()+');'};