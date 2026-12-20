'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const {generate}=require('../tools/odysseia/v2/messages.cjs');
const guilds=['1134557553011998840','1380075940285124724'];
const forum='1240569535472472126';
const thread='1536619833750454322';
const message='1584192120766599270';
const origin='https:'+'//discord.com';

function row(channel,id){
  return {
    id:`chat-messages-${channel}-${id}`,
    getClientRects:()=>[{}],
    querySelector(s){
      if(s===`[id="message-content-${id}"]`)return {innerText:'fixture'};
      return null;
    },
    querySelectorAll:()=>[]
  };
}

async function run(pathname,opts={}){
  const rows=opts.rows||[row(forum,forum),row(thread,thread)];
  const host=opts.origin||origin;
  const context={
    location:{origin:host,pathname,href:host+pathname},
    document:{
      querySelectorAll(s){
        if(s==='li[id^="chat-messages-"]')return rows;
        return [];
      },
      querySelector(){return null;}
    },
    getComputedStyle:()=>({visibility:'visible'}),
    setTimeout,URL
  };
  return await vm.runInNewContext(
    '(async()=>{'+generate(opts.direction||'first')+'\n})()',
    context,{timeout:1000});
}

for(const g of guilds){
  test('SPA thread selects thread rows rather than parent forum '+g,async()=>{
    for(const suffix of ['', '/']){
      const r=await run(`/channels/${g}/${forum}/threads/${thread}${suffix}`);
      assert.equal(r.status,'ok');
      assert.equal(r.items.length,1);
      assert.equal(r.items[0].id,thread);
      assert.equal(r.source,origin+'/channels/'+g+'/'+thread);
      assert.equal(r.resume.anchor,thread);
    }
  });

  test('direct channel and message links retain channel identity '+g,async()=>{
    for(const suffix of ['', '/', '/'+message]){
      const r=await run(`/channels/${g}/${thread}${suffix}`);
      assert.equal(r.status,'ok');
      assert.equal(r.items[0].id,thread);
    }
  });

  test('SPA thread refuses unrelated parent forum rows '+g,async()=>{
    const r=await run(`/channels/${g}/${forum}/threads/${thread}`,{
      rows:[row(forum,forum)]
    });
    assert.equal(r.status,'not_ready');
    assert.equal(r.items,undefined);
  });
}

test('all three reading directions accept SPA thread identity',async()=>{
  for(const direction of ['first','next','previous']){
    const r=await run(`/channels/${guilds[0]}/${forum}/threads/${thread}`,{
      direction,rows:[]
    });
    assert.equal(r.status,'not_ready');
  }
});

test('reject foreign origin, foreign guild, DM, malformed and ambiguous routes',async()=>{
  const valid=`/channels/${guilds[0]}/${forum}/threads/${thread}`;
  for(const direction of ['first','next','previous']){
    for(const [path,host] of [
      [valid,'https:'+'//discord.com.invalid'],
      [valid,'http:'+'//discord.com'],
      [`/channels/1111111111111111111/${forum}/threads/${thread}`],
      [`/channels/@me/${thread}`],
      [`/channels/${guilds[0]}/${forum}/threads/123`],
      [`/channels/${guilds[0]}/${forum}/thread/${thread}`],
      [valid+'/'+message],
      [valid+'/extra'],
      ['/login']
    ]){
      const r=await run(path,{origin:host,direction});
      assert.equal(r.status,'out_of_scope',path);
      assert.equal(r.items,undefined);
    }
  }
});

test('V1 manifest stays unchanged by V2 route generation',()=>{
  const entry=require('../tools/odysseia/skills.create.json')
    .find(s=>s.skillId==='odysseia-read');
  const before=entry.code1;
  for(const dir of ['first','next','previous'])generate(dir);
  assert.equal(entry.code1,before);
  assert.ok(before.includes('const [,guild,channel]=m;'));
});