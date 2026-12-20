'use strict';
const ID = /^\d{17,20}$/;
const KINDS = new Set(['channels','forum','messages','search']);
function cursor({kind, source, direction='next', maxSteps=12, maxSeen=1000}) {
  if (!KINDS.has(kind) || !['next','previous'].includes(direction))
    throw new Error('invalid cursor kind/direction');
  if (typeof source !== 'string' || !source || source.length>4096)
    throw new Error('invalid cursor source');
  if (!Number.isInteger(maxSteps) || maxSteps<1 || maxSteps>50 ||
      !Number.isInteger(maxSeen) || maxSeen<1 || maxSeen>5000)
    throw new Error('invalid cursor bounds');
  return {version:2,kind,source,direction,maxSteps,maxSeen,steps:0,
    seen:[],oldest:null,newest:null,stalls:0,stop:null};
}
function advance(state, window) {
  if (!state || state.version!==2 || !Array.isArray(state.seen))
    throw new Error('invalid cursor');
  const base=cursor(state);
  if (state.seen.length>base.maxSeen || !state.seen.every(x=>typeof x==='string'&&ID.test(x)) ||
      !Number.isInteger(state.steps) || state.steps<0 || state.steps>base.maxSteps ||
      !Number.isInteger(state.stalls) || state.stalls<0)
    throw new Error('invalid cursor state');
  if (state.stop || state.steps>=base.maxSteps) throw new Error('cursor stopped');
  if (!window || window.source!==base.source || window.kind!==base.kind)
    throw new Error('cursor source mismatch');
  if (window.status!=='ok' || !Array.isArray(window.items))
    return {status:window.status||'not_ready',state,items:[],retryable:window.status==='not_ready'};
  if (window.items.length>500) throw new Error('oversized window');
  const seen=new Set(state.seen);
  const fresh=[];
  let capacity=false;
  for (const item of window.items) {
    if (!item || typeof item.id!=='string' || !ID.test(item.id))
      throw new Error('invalid item ID');
    if (seen.has(item.id)) continue;
    if (seen.size>=base.maxSeen) {capacity=true;break;}
    seen.add(item.id);
    fresh.push(item);
  }
  const compare=(a,b)=>a.length-b.length || (a<b?-1:a>b?1:0);
  if (base.kind==='messages') fresh.sort((a,b)=>compare(a.id,b.id));
  const ids=[...seen];
  const sorted=base.kind==='messages'?[...ids].sort(compare):[];
  const steps=state.steps+1;
  const stalls=fresh.length||window.moved===true||window.loading===true?0:state.stalls+1;
  let stop=null;
  if (capacity||seen.size>=base.maxSeen) stop='capacity';
  else if (window.confirmedEnd===true&&!window.loading) stop='confirmed_end';
  else if (stalls>=3) stop='stalled';
  else if (steps>=base.maxSteps) stop='step_budget';
  const next={...base,seen:ids,steps,stalls,stop,
    oldest:sorted[0]||null,newest:sorted.at(-1)||null};
  return {status:'ok',state:next,items:fresh,added:fresh.length,
    unique:seen.size,stop,complete:stop==='confirmed_end'};
}
module.exports={cursor,advance};