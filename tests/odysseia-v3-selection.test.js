'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {selectionKey,optionKey,matchSelection}=require('../tools/odysseia/v3/selection.cjs');
const source={guild:'1134557553011998840',thread:'1536619833750454322'};
const prompt={locked:true,version:'20261217--填表提示词',displayDate:'2026/12/17',fileName:'DeepSeek-Flash_SQLite_V2.5.json'};
const template={locked:true,version:'20261217-超极简表格模板V2.5',displayDate:'2026/12/17',fileName:'V2.5.json'};
const target={...source,message:'1584193671098794044',app:'1574945584211562577',action:'select_version',option:template};
const row={id:target.message,kind:'resource_list',privateHint:true,menu:'parsed',options:[prompt,template]};
const snapshot={source,status:'observed',limited:false,submitted:false,items:[row]};
const match=(patch={},changes={})=>matchSelection(target,{...snapshot,items:[{...row,...patch}],...changes});
test('精确身份不依赖选项顺序，匹配结果不是派发许可',()=>{
  const expected={status:'identity_matched',matched:true};
  assert.deepEqual(match(),expected);
  assert.deepEqual(match({options:[template,prompt]}),expected);
  assert.notEqual(selectionKey(target),selectionKey({...target,option:prompt}));
  assert.equal(selectionKey({...target,app:'0000000000000000000'}),null);
});
test('版本、文件名、显示日期和保护标记必须完全一致',()=>{
  for(const patch of [{version:prompt.version},{fileName:prompt.fileName},
    {displayDate:'2026/12/08'},{locked:false},{fileName:'V2.5.j'}])
    assert.equal(match({options:[{...template,...patch}]}).matched,false);
  assert.equal(optionKey({...template,displayDate:'2026/02/30'}),null);
  assert.equal(optionKey({...template,fileName:'../V2.5.json'}),null);
  assert.equal(optionKey({...template,version:'密码: privateFixture'}),null);
});
test('跨线程、不同消息、重复消息、非私密面板和截断快照均拒绝',()=>{
  assert.equal(match({},{source:{...source,thread:'1583218362769477702'}}).status,'source_mismatch');
  assert.equal(match({id:'1584193091454238720'}).status,'message_not_mounted');
  assert.equal(match({},{items:[row,row]}).status,'ambiguous_message');
  assert.equal(match({privateHint:false}).status,'unverified_panel');
  assert.equal(match({},{limited:true}).status,'incomplete_snapshot');
});
test('收起菜单、重复项和同版本不同文件不能猜测',()=>{
  for(const menu of ['closed','unconfirmed','partial','unavailable'])
    assert.equal(match({menu}).status,'menu_not_verified');
  assert.equal(match({options:[template,template]}).status,'ambiguous_option');
  assert.equal(match({options:[template,{...template,fileName:'other.json'}]}).status,'ambiguous_version');
});
test('原位交付须明确旧版本，已显示目标或出现挑战则停止',()=>{
  const delivery={status:'panel_observed',inputCount:0,passwordMention:false,
    reactionMention:false,consentMention:false};
  assert.equal(match({delivery}).status,'previous_version_unknown');
  assert.equal(match({delivery:{...delivery,version:template.version}}).status,'already_displayed');
  assert.equal(match({delivery:{...delivery,version:prompt.version}}).matched,true);
  for(const patch of [{inputCount:1},{passwordMention:true},{reactionMention:true},{consentMention:true}])
    assert.equal(match({delivery:{...delivery,version:prompt.version,...patch}}).status,'condition_review_required');
  assert.equal(match({delivery:{status:'ambiguous_panel'}}).status,'ambiguous_delivery');
});