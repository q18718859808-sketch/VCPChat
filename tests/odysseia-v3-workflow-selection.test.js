'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {plan,advance,key}=require('../tools/odysseia/v3/workflow.cjs');
const {reserveOnce}=require('../tools/odysseia/v3/reservation.cjs');

const now=100000;
const source={guild:'1134557553011998840',thread:'1536619833750454322'};
const message='1584193671098794044';
const app='1574945584211562577';
const operationId='offline_selection_fixture_001';
const prompt={locked:true,version:'20261217--填表提示词',
  displayDate:'2026/12/17',fileName:'DeepSeek-Flash_SQLite_V2.5.json'};
const template={locked:true,version:'20261217-超极简表格模板V2.5',
  displayDate:'2026/12/17',fileName:'V2.5.json'};
const target={...source,message,app,action:'select_version',option:template};

function snapshot(version=prompt.version,patch={}){
  const delivery={status:'panel_observed',version,inputCount:0,
    passwordMention:false,reactionMention:false,consentMention:false,
    opened:false,downloaded:false,...patch};
  return {source,status:'observed',limited:false,submitted:false,
    items:[{id:message,kind:'resource_list',privateHint:true,
      menu:'parsed',options:[prompt,template],delivery}]};
}
function authorize(t=target){
  return advance(plan(target),{type:'authorize',origin:'trusted_operator',
    explicit:true,target:t,operationId,expiresAt:now+30000},now);
}
function reservation(snap=snapshot()){
  return {type:'reserve',target,operationId,sourceVerified:true,
    appVerified:true,uniqueControl:true,rulesSatisfied:true,
    draftEmpty:true,visible:true,snapshot:snap};
}
function reserved(){
  return advance(authorize(),reservation(),now+10);
}
function observation(snap=snapshot(template.version)){
  return {type:'observe',target,operationId,correlated:true,
    afterBaseline:true,appVerified:true,replyId:message,
    kind:'delivery_panel',snapshot:snap};
}

test('选择动作身份独立于普通下载命令及旧资源数字ID',()=>{
  const s=plan(target);
  assert.equal(s.phase,'planned');
  assert.equal(s.target.option.fileName,'V2.5.json');
  assert.throws(()=>plan({...target,option:null}));
  assert.throws(()=>plan({...target,app:'1111111111111111111'}));
  assert.notEqual(key(s.target),key({...target,option:prompt}));
  assert.equal(authorize({...target,option:prompt}).phase,'blocked');
  assert.equal(authorize({...target,option:{...template,fileName:'other.json'}}).phase,'blocked');
  assert.equal(authorize().phase,'authorized');
});

test('授权后目标被替换时不能沿用旧的版本绑定',()=>{
  const s=authorize();
  const other={...target,option:prompt};
  const result=advance({...s,target:other},{...reservation(),target:other},now+10);
  assert.equal(result.phase,'blocked');
  assert.equal(result.reason,'selection_binding_mismatch');
});

test('无菜单快照、版本已经显示、错误楼层均不能预留',()=>{
  const noSnap={...reservation(),snapshot:undefined};
  assert.equal(advance(authorize(),noSnap,now+10).phase,'blocked');
  const repeated=advance(authorize(),reservation(snapshot(template.version)),now+10);
  assert.equal(repeated.reason,'already_displayed');
  const wrong=snapshot();
  wrong.items[0].id='1584193091454238720';
  assert.equal(advance(authorize(),reservation(wrong),now+10).reason,'message_not_mounted');
  const good=reserved();
  assert.equal(good.phase,'reserved');
  assert.equal(good.attempts,1);
  assert.equal(good.previousVersion,prompt.version);
});

test('收到原消息编辑且精确版本匹配才能确认，确认不是文件交付',()=>{
  const s=reserved();
  const waiting=advance(s,{type:'dispatch_result',target,operationId,dispatched:true},now+20);
  assert.equal(waiting.phase,'awaiting_reply');
  const unchanged=advance(waiting,observation(snapshot(prompt.version)),now+30);
  assert.equal(unchanged.phase,'awaiting_reply');
  const wrong=advance(waiting,{...observation(),replyId:'1584193091454238720'},now+30);
  assert.equal(wrong.phase,'awaiting_reply');
  const confirmed=advance(waiting,observation(),now+40);
  assert.equal(confirmed.phase,'confirmed');
  assert.equal(confirmed.reason,'selected_version_observed');
  assert.equal(confirmed.downloaded,false);
});

test('超时后不允许重新预留，仅接受后续可信回执',()=>{
  const s=advance(reserved(),{type:'timeout'},now+100);
  assert.equal(s.phase,'uncertain');
  assert.throws(()=>advance(s,reservation(),now+150));
  assert.equal(advance(s,{...observation(),afterBaseline:false},now+200).phase,'uncertain');
  assert.equal(advance(s,{...observation(),correlated:false},now+200).phase,'uncertain');
  assert.equal(advance(s,observation(),now+300).phase,'confirmed');
});

test('密码、反应、隐私与输入条件触发立即停机',()=>{
  for(const patch of [{passwordMention:true},{reactionMention:true},
    {consentMention:true},{inputCount:1}]){
    const r=advance(reserved(),observation(snapshot(template.version,patch)),now+20);
    assert.equal(r.phase,'blocked');
    assert.equal(r.reason,'condition_review_required');
  }
  const direct=advance(reserved(),{...observation(),kind:'challenge'},now+20);
  assert.equal(direct.phase,'blocked');
});

test('版本选择接入临时目录独占预留，不在记录中保存文件名或正文',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'odysseia-selection-only-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const s=authorize();
  const first=reserveOnce(root,s,reservation(),now+10);
  const second=reserveOnce(root,s,reservation(),now+20);
  assert.equal(first.dispatchAllowed,true);
  assert.equal(second.dispatchAllowed,false);
  const files=fs.readdirSync(root);
  assert.equal(files.length,1);
  const record=fs.readFileSync(path.join(root,files[0]),'utf8');
  assert.doesNotMatch(record,/V2\.5|填表提示词|超极简表格模板|DeepSeek/);
  assert.equal(JSON.parse(record).action,'select_version');
});