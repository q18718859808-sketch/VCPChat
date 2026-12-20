'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {execFile}=require('node:child_process');
const run=require('node:util').promisify(execFile);
const {plan,advance}=require('../tools/odysseia/v3/workflow.cjs');
const modulePath=require.resolve('../tools/odysseia/v3/reservation.cjs');
const {reserveOnce}=require(modulePath);
const now=1000000;
function temp(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'odysseia-test-only-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}
function fixture(){
  const initial=plan({guild:'1134557553011998840',thread:'1234567890123456789',
    message:'1234567890123456789',action:'download_list',app:'1574945584211562577'});
  const target=initial.target,operationId='offline_test_only_0001';
  const state=advance(initial,{type:'authorize',target,operationId,origin:'trusted_operator',
    explicit:true,expiresAt:now+30000},now);
  const event={type:'reserve',target,operationId,sourceVerified:true,rulesSatisfied:true,
    uniqueControl:true,draftEmpty:true,visible:true,appVerified:true};
  return {state,event};
}
test('旧状态副本不可重放，同一授权即使换目标也不可再用',t=>{
  const dir=temp(t),{state,event}=fixture();
  assert.equal(reserveOnce(dir,state,event,now).dispatchAllowed,true);
  assert.equal(reserveOnce(dir,state,event,now+1).dispatchAllowed,false);
  const target={...state.target,action:'manual'};
  const changed=reserveOnce(dir,{...state,target},{...event,target},now+2);
  assert.equal(changed.status,'operation_already_reserved');
  assert.equal(changed.reconcileOnly,true);
  assert.equal(fs.readdirSync(dir).length,1);
});
test('过期、草稿未清空或目标不符不占用记录',t=>{
  const dir=temp(t),{state,event}=fixture();
  for(const result of [
    reserveOnce(dir,state,event,state.expiresAt),
    reserveOnce(dir,state,{...event,draftEmpty:false},now),
    reserveOnce(dir,state,{...event,target:{...event.target,action:'manual'}},now)
  ])assert.equal(result.dispatchAllowed,false);
  assert.deepEqual(fs.readdirSync(dir),[]);
});
test('记录残缺也拒绝重放，缺失存储目录不自行重建',t=>{
  const dir=temp(t),{state,event}=fixture();
  assert.throws(()=>reserveOnce(path.join(dir,'missing'),state,event,now));
  assert.throws(()=>reserveOnce('relative',state,event,now));
  reserveOnce(dir,state,event,now);
  const file=path.join(dir,fs.readdirSync(dir)[0]);
  fs.truncateSync(file,0);
  assert.equal(reserveOnce(dir,state,event,now).dispatchAllowed,false);
  assert.equal(fs.statSync(file).size,0);
});
test('持久记录只包含最小状态字段，不透传任意输入',t=>{
  const dir=temp(t),{state,event}=fixture();
  reserveOnce(dir,{...state,note:'privateFixture'},{...event,text:'privateFixture'},now);
  const record=JSON.parse(fs.readFileSync(path.join(dir,fs.readdirSync(dir)[0]),'utf8'));
  assert.deepEqual(Object.keys(record).sort(),['action','format','guild','message','phase','reservedAt','thread']);
  assert.equal(record.phase,'reserved');
  assert.doesNotMatch(JSON.stringify(record),/privateFixture/);
});
test('三个独立进程竞争同一授权只允许一个预留，后续进程不可重放',async t=>{
  const dir=temp(t),{state,event}=fixture();
  const script=`const [mod,root,payload]=process.argv.slice(1);
const {s,e,n}=JSON.parse(payload);
const r=require(mod).reserveOnce(root,s,e,n);
process.stdout.write(r.dispatchAllowed?'reserved':'blocked');`;
  const attempt=async()=> (await run(process.execPath,['-e',script,modulePath,dir,
    JSON.stringify({s:state,e:event,n:now})],{timeout:10000})).stdout;
  const settled=await Promise.allSettled([attempt(),attempt(),attempt()]);
  for(const r of settled)if(r.status==='rejected')throw r.reason;
  assert.deepEqual(settled.map(r=>r.value).sort(),['blocked','blocked','reserved']);
  assert.equal(await attempt(),'blocked');
  assert.equal(fs.readdirSync(dir).length,1);
});