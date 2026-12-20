'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {advance,plan}=require('./workflow.cjs');

// Host-only. The host owns the private directory and assigns one immutable
// operationId per approved action. This is not an authorization provider.
// Require a pre-existing directory: a missing store must not reset history.
function store(root){
  if(typeof root!=='string'||!path.isAbsolute(root))throw new Error('absolute store required');
  const stat=fs.lstatSync(root);
  if(!stat.isDirectory()||stat.isSymbolicLink())throw new Error('invalid store');
  return fs.realpathSync(root);
}

function operationFile(root,id){
  if(typeof id!=='string'||!/^[a-zA-Z0-9_-]{16,80}$/.test(id))
    throw new Error('invalid operation id');
  // Hex encodes case distinctly even on Windows. Never use a supplied path.
  return path.join(store(root),'op-'+Buffer.from(id,'ascii').toString('hex')+'.json');
}

function reserveOnce(root,state,event,now=Date.now()){
  if(!state||state.phase!=='authorized'||event?.type!=='reserve')
    throw new Error('authorized reservation required');
  if(!Number.isSafeInteger(state.expiresAt)||state.expiresAt-now>600000)
    throw new Error('invalid authorization window');
  const next=advance(state,event,now);
  if(next.phase!=='reserved')return {dispatchAllowed:false,status:next.phase,state:next};
  const file=operationFile(root,next.operationId);
  const target=plan(next.target).target;
  const record=JSON.stringify({format:1,phase:'reserved',reservedAt:now,
    guild:target.guild,thread:target.thread,message:target.message,action:target.action});
  let fd;
  try{
    fd=fs.openSync(file,'wx',0o600);
  }catch(e){
    if(e.code==='EEXIST')
      return {dispatchAllowed:false,status:'operation_already_reserved',reconcileOnly:true};
    throw e;
  }
  // No removal on partial write, crash, cancellation or timeout. A record
  // indicates a possible attempt, never a confirmed Discord interaction.
  try{
    fs.writeFileSync(fd,record,'utf8');
    fs.fsyncSync(fd);
  }finally{
    fs.closeSync(fd);
  }
  return {dispatchAllowed:true,status:'reserved',state:next};
}

module.exports={reserveOnce};