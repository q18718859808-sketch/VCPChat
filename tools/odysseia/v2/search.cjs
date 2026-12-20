'use strict';
async function searchWindow(){
  const u=new URL(location.href);
  if(u.origin!=='https://odysseia-forum-webpage.pages.dev'||u.pathname!=='/search')
    return {status:'wrong_page'};
  if(u.hash||[...u.searchParams.keys()].sort().join(',')!=='q,sort'||u.searchParams.get('sort')!=='relevance')
    return {status:'invalid_query'};
  const q=u.searchParams.get('q')?.trim();
  if(!q||q.length>600)return {status:'invalid_query'};
  const tokens=[];
  let keyword=q;
  const types=new Set();
  while(keyword.startsWith('$')){
    const m=keyword.match(/^\$(likes:\d+\+|tag:[^$]{1,60}|author:\d{17,20})\$\s+/u);
    if(!m)return {status:'invalid_query'};
    const type=m[1].split(':')[0];
    if(types.has(type))return {status:'invalid_query'};
    tokens.push(m[1]);types.add(type);
    keyword=keyword.slice(m[0].length);
  }
  if(!keyword||keyword.includes('$'))return {status:'invalid_query'};
  const source=u.href;
  const key=Symbol.for('odysseia.v2.search.progress.1');
  const saved=globalThis[key];
  let seen=new Set(),reset=false,anchor=null;
  const maxSeen=5000;
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const found=new Map(),windows=[];
  let total=null,stop='step_budget',previous=[],lastTop=null,stationary=0;
  const kind='search';
  function snapshot(){
    if(location.href!==source)return {status:'route_changed'};
    const input=document.querySelector('input[name="odysseia-forum-search"]');
    if(input?.value.trim()!==keyword)return {status:'not_ready'};
    const text=document.body.innerText;
    const hit=text.match(/找到\s*([\d,]+)\s*条结果/);
    if(!hit)return {status:'not_ready'};
    const count=Number(hit[1].replace(/,/g,''));
    const cards=[...document.querySelectorAll('article[data-result-page]')];
    const empty=[...document.querySelectorAll('h3')].some(e=>e.getClientRects().length&&e.innerText.trim()==='没有找到匹配的结果');
    if(!count&&!cards.length&&empty)return {status:'empty',count};
    if(!count||!cards.length)return {status:'not_ready'};
    const sc=cards[0].closest('main');
    if(!sc||!sc.clientWidth||!sc.clientHeight)return {status:'layout_clipped'};
    return {status:'ok',count,cards,sc};
  }
  for(let step=0;step<=3;step++){
    let view=snapshot();
    for(let retry=0;retry<8&&view.status==='not_ready';retry++){
      await wait(400);view=snapshot();
    }
    if(view.status==='empty'&&!windows.length){
      delete globalThis[key];
      return {status:'empty',kind,source,keyword,tokens,total:0,items:[],confirmedEnd:true};
    }
    if(view.status!=='ok')
      return {status:view.status==='empty'?'results_changed':view.status,kind,source,complete:false};
    if(total!==null&&total!==view.count){stop='results_changed';break;}
    if(total===null){
      if(saved?.source===source&&saved.total===view.count&&Array.isArray(saved.ids)&&saved.ids.length<=maxSeen){
        seen=new Set(saved.ids);
        anchor=saved.anchor;
      }else reset=!!saved;
    }
    total=view.count;
    const {cards,sc}=view;
    const local=new Map();
    for(const c of cards){
      const urls=[...new Set([...c.querySelectorAll('a[aria-label="在 Discord 网页端打开"]')]
        .map(e=>e.href).filter(x=>/^https:\/\/discord\.com\/channels\/(?:1134557553011998840|1380075940285124724)\/\d{17,20}\/?$/.test(x)))];
      if(urls.length!==1)continue;
      const original=urls[0].replace(/\/$/,'');
      const id=original.split('/').pop();
      const label=sel=>c.querySelector(sel)?.getAttribute('aria-label')||'';
      const title=label('button[aria-label^="预览帖子："]').replace(/^预览帖子：/,'')||
        c.querySelector('h2,h3,[role="heading"]')?.textContent?.trim();
      if(!title)continue;
      const author=label('[aria-label^="查看作者："]').replace(/^查看作者：/,'')||null;
      const metric=name=>c.querySelector('[title="'+name+'"]')?.textContent?.trim().slice(0,20)||null;
      local.set(id,{id,title:title.slice(0,220),author:author?.slice(0,90)||null,original,
        page:c.getAttribute('data-result-page'),likes:metric('点赞数'),
        replies:metric('回复数'),views:metric('浏览量')});
    }
    const ids=[...local.keys()];
    if(!ids.length){stop='unparsed_window';break;}
    const overlap=ids.filter(id=>previous.includes(id)).length;
    if(previous.length&&!overlap){stop='discontinuity';break;}
    const before=found.size;
    for(const [id,item] of local){
      if(seen.has(id))continue;
      if(seen.size>=maxSeen){stop='history_capacity';break;}
      found.set(id,item);
      seen.add(id);
      anchor=id;
      if(found.size>=48){stop='capacity';break;}
    }
    const top=Math.round(sc.scrollTop),added=found.size-before;
    windows.push({top,mounted:cards.length,parsed:ids.length,overlap,added,
      pages:[...new Set(cards.map(e=>e.getAttribute('data-result-page')))].slice(0,10)});
    stationary=top===lastTop&&!added?stationary+1:0;
    lastTop=top;previous=ids;
    if(seen.size>total){stop='results_changed';break;}
    if(seen.size===total&&ids.length===cards.length&&ids.length===total&&ids.every(id=>seen.has(id))){
      stop='all_reported_results';break;
    }
    if(stop==='capacity'||stop==='history_capacity')break;
    if(stationary>=2){stop='stalled';break;}
    if(step===3)break;
    if([...document.querySelectorAll('[role="dialog"]')].some(e=>e.getClientRects().length)){
      stop='dialog_open';break;
    }
    sc.scrollTo({top:sc.scrollHeight,behavior:'instant'});
    await wait(1500);
  }
  const complete=stop==='all_reported_results';
  if(stop==='results_changed'){
    delete globalThis[key];
    return {status:'results_changed',source,kind,complete:false};
  }
  if(windows.length)globalThis[key]={source,total,ids:[...seen],anchor};
  return {status:windows.length?'ok':'not_ready',source,kind,keyword,tokens,total,
    cumulative:seen.size,reset,
    items:[...found.values()],unique:found.size,windows,stop,complete,
    confirmedEnd:complete,moved:windows.some(w=>w.top!==windows[0].top),
    resume:{top:lastTop,anchor}};
}
module.exports={searchWindow,code:'return ('+searchWindow.toString()+')();'};