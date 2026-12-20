'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const {code}=require('../tools/odysseia/v3/page.cjs');
const thread='1536619833750454322';
const href='https://discord.com/channels/1134557553011998840/1240569535472472126/threads/'+thread;

function element(text='',width=300){
  return {innerText:text,getBoundingClientRect:()=>({width,height:50}),getAttribute:()=>null};
}
function run({url=href,text='',buttons=[],rows=[],nav=0,dialogs=0,headings=[],login=false,hidden=false,forbidBody=false}={}){
  const selectors={
    'li[id^="chat-messages-"]':rows,
    nav:Array.from({length:nav},()=>element()),
    '[role="dialog"]':Array.from({length:dialogs},()=>element()),
    'input[type="password"]':login?[element()]:[],
    'h1,h2,h3,[role="heading"]':headings.map(t=>element(t)),
    'button,a,[role="button"]':buttons
  };
  const document={readyState:'complete',visibilityState:hidden?'hidden':'visible',
    body:{get innerText(){assert.ok(!forbidBody,'unexpected body access');return text;}},
    querySelectorAll(s){assert.ok(Object.hasOwn(selectors,s),s);return selectors[s];}};
  const result=vm.runInNewContext('(function(){'+code+'})()',
    {URL,location:{href:url},document,getComputedStyle:()=>({display:'block',visibility:'visible'})},
    {timeout:1000});
  assert.equal(result.actions,0);
  assert.doesNotMatch(JSON.stringify(result),/privateFixture|discord\.com|在浏览器中继续/);
  return result;
}
function message(id=thread,width=400){
  const item=element('',width);
  item.id='chat-messages-'+id+'-1584193671098794044';
  Object.defineProperty(item,'innerText',{get(){throw new Error('message body accessed');}});
  return item;
}
test('实际APP已开启落地页不等于无权限或临时消息已过期',()=>{
  assert.equal(run({text:'Discord APP已开启\n我们已在您的 Discord App 中打开此链接。您可关闭本浏览器页面。privateFixture'}).status,'app_handoff');
});
test('浏览器继续必须有唯一可见且启用的控件，文字线索单独返回',()=>{
  const t='在浏览器中继续',b=element(t);
  assert.equal(run({text:t}).status,'web_continue_unconfirmed');
  assert.equal(run({text:t,buttons:[b]}).status,'web_continue_available');
  assert.equal(run({text:t,buttons:[b,b]}).status,'ambiguous_web_continue');
  assert.equal(run({text:t,buttons:[element(t,0),{...b,disabled:true}]}).status,'web_continue_unconfirmed');
});
test('登录路由、登录表单和非授权来源均不读取页面正文',()=>{
  assert.equal(run({url:'https://discord.com/login?redirect_to=privateFixture',forbidBody:true}).status,'login_route');
  assert.equal(run({login:true,forbidBody:true}).status,'login_required');
  for(const url of ['https://discord.com/channels/@me',href.replace('discord.com','discord.com.example.org'),href.replace('discord.com','privateFixture@discord.com')])
    assert.equal(run({url,forbidBody:true}).status,'out_of_scope');
});
test('导航、其他线程、前后台布局与帖子挂载分别处理，不读任何消息内容',()=>{
  assert.equal(run({rows:[message()],forbidBody:true}).status,'thread_mounted');
  assert.equal(run({rows:[message(thread,0)],forbidBody:true}).status,'layout_clipped');
  assert.equal(run({rows:[message(thread,0)],hidden:true,forbidBody:true}).status,'background_thread');
  assert.equal(run({rows:[message('1583218362769477702')],forbidBody:true}).status,'thread_not_mounted');
  assert.equal(run({nav:1,forbidBody:true}).status,'thread_not_mounted');
});
test('弹窗优先，明确年龄与权限标题分类，正文同词不能当作权限结论',()=>{
  assert.equal(run({dialogs:1,rows:[message()],forbidBody:true}).status,'dialog_blocked');
  assert.equal(run({nav:1,headings:['有年龄限制的频道']}).status,'age_gate');
  assert.equal(run({nav:1,headings:['无权查看此频道']}).status,'access_denied');
  assert.equal(run({text:'有年龄限制的频道 privateFixture'}).status,'not_ready');
});
test('预检不包含互动、网络请求和持久化操作',()=>{
  assert.doesNotMatch(code,/\.click\(|dispatchEvent\(|fetch\(|XMLHttpRequest|localStorage|sessionStorage|\.submit\(|\.value\b/);
});