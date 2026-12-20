'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const { validateSteps, normalizePlaceholders, resolveVariables } =
  require('../VCPDistributedServer/Plugin/LoomController/LoomSkillService');
const guild = '1380075940285124724';
const channel = '1584174445671481425';
const thread = `https://discord.com/channels/${guild}/${channel}`;
const search = 'https://odysseia-forum-webpage.pages.dev/search?q=VCP&sort=relevance';
const scripts = {};
for (const name of ['channels', 'forum', 'read', 'search']) {
  const id = 'odysseia-' + name;
  const file = path.join(__dirname, '../AppData/LoomSkills', id + '.skill.json');
  const skill = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(skill.skillId, id);
  assert.equal(skill.appId, 'vcpchat-browser');
  const steps = validateSteps(skill.steps);
  const defs = normalizePlaceholders(skill.placeholders, steps).definitions;
  assert.throws(() => resolveVariables(steps, defs, {}), /缺少必填/);
  const resolved = resolveVariables(steps, defs, { tab: 'browser:99', queryEncoded: 'VCP' });
  const last = resolved.at(-1);
  assert.equal(last.command, 'execute_script');
  assert.equal(last.params.executionWorld, 'ISOLATED');
  assert.equal(last.params.targetId, 'browser:99');
  assert.equal(last.params.code, steps.at(-1).params.code);
  scripts[name] = new vm.Script('(function(){\n' + last.params.code + '\n})()');
}
function run(name, url, document) {
  return scripts[name].runInNewContext({
    location: new URL(url), URL, document,
    getComputedStyle: () => ({visibility: 'visible'})
  }, {timeout: 500});
}
const visible = {getClientRects: () => [1], closest: () => null};
function page(heads = [], rows = [], dialogs = []) {
  return {querySelectorAll(s) {
    if (s.startsWith('h1,')) return heads.map(innerText => ({...visible, innerText}));
    if (s.includes('dialog')) return dialogs;
    if (s.includes('chat-messages-')) return rows;
    return [];
  }};
}
test('拒绝私信、非目标服务器和伪造域名，且不访问 DOM', () => {
  for (const name of ['channels', 'forum', 'read']) {
    for (const url of ['https://discord.com/channels/@me',
      `https://discord.com/channels/123456789012345678/${channel}`,
      thread.replace('discord.com', 'discord.com.example.org')]) {
      assert.equal(run(name, url).status, 'out_of_scope');
    }
  }
});
test('年龄、权限和弹窗阻断先于内容提取', () => {
  for (const name of ['forum', 'read']) {
    assert.equal(run(name, thread, page(['有年龄限制的频道'])).status, 'age_gate');
    assert.equal(run(name, thread, page(['没有权限查看'])).status, 'access_denied');
    assert.equal(run(name, thread, page([], [], [visible])).status, 'dialog_blocked');
  }
});
test('区分异步占位零和真实零命中', () => {
  const doc = {body: {innerText: '搜索: VCP 找到 0 条结果'},
    querySelector: () => ({value:'VCP'}), querySelectorAll: () => []};
  assert.equal(run('search', search, doc).status, 'not_ready');
  doc.querySelectorAll = s => s.includes('h3') ?
    [{...visible, innerText:'没有找到匹配的结果'}] : [];
  assert.equal(run('search', search, doc).status, 'empty');
  assert.equal(run('search', search + '&q=other', doc).status, 'invalid_query');
  assert.equal(run('search', thread).status, 'wrong_page');
});
test('首楼去重、作者去徽章、附件去签名、跨频道隔离与正文截断', () => {
  const row = {...visible, id:`chat-messages-${channel}-${channel}`,
    querySelector(s) {
      if (s.includes('message-content')) return {innerText:'x'.repeat(2001)};
      if (s.includes('message-username')) return {innerText:'Tester\n楼主',
        querySelector: () => ({innerText:'Tester'})};
      return null;
    },
    querySelectorAll: () => [
      {href:`https://cdn.discordapp.com/attachments/${channel}/123/card.png?signature=secret`},
      {href:`https://media.discordapp.net/attachments/${channel}/123/card.png`},
      {href:`https://example.org/attachments/${channel}/456/other.png`},
      {href:'https://cdn.discordapp.com/attachments/111/789/other.png'}
    ]};
  const other = {...row, id:`chat-messages-111111111111111111-${channel}`};
  const result = run('read', thread, page([], [row, row, other]));
  assert.equal(result.status, 'ok');
  assert.equal(result.firstPostMounted, true);
  assert.equal(result.messages.length, 1);
  const msg = result.messages[0];
  assert.equal(msg.author, 'Tester');
  assert.equal(msg.truncated, true);
  assert.equal(msg.text.length, 2000);
  assert.equal(msg.attachments.length, 1);
  assert.equal(msg.attachments[0].name, 'card.png');
  assert.ok(!JSON.stringify(result).includes('secret'));
});
const filter = require('../tools/odysseia/filter.cjs');
test('本地筛选：标题、作者、社区及标签组合', () => {
  const data = {status:'ok', threads:[
    {title:'VCP 示例',author:'Alice',tags:['幻想','原创'],url:thread},
    {title:'其他',author:'Bob',tags:['幻想','转载'],url:thread}
  ]};
  assert.equal(filter(data,{title:'ｖｃｐ',author:' alice ',guild,tags:['幻想','原创']}).matched,1);
  assert.equal(filter(data,{tags:['幻想','原创'],mode:'OR'}).matched,2);
  assert.equal(filter(data,{tags:['幻想'],exclude:['转载']}).matched,1);
  assert.equal(filter(data,{guild:'1134557553011998840'}).matched,0);
  assert.equal(filter({status:'empty',results:[]}).matched,0);
  assert.throws(()=>filter({status:'age_gate',threads:[]}));
  assert.throws(()=>filter({status:'ok',results:[]},{tags:['幻想']}));
});
test('四份清单无试跑回执，原生重新编译与已安装步骤一致', async () => {
  const controller = require('../VCPDistributedServer/Plugin/LoomController/LoomControllerService');
  const bundle = require('../tools/odysseia/skills.create.json');
  assert.deepEqual(bundle.map(x=>x.skillId).sort(),['odysseia-channels','odysseia-forum','odysseia-read','odysseia-search']);
  for (const args of bundle) {
    assert.equal(args.validationMode,'current');
    assert.doesNotMatch(JSON.stringify(args),/trialResults|runtimeInstanceId|browser:\d+|snapshotIdBefore/);
    const actual = JSON.parse(fs.readFileSync(path.join(__dirname,'../AppData/LoomSkills',args.skillId+'.skill.json'),'utf8'));
    const compiled = await controller._test.compileSkill(args);
    assert.deepEqual(JSON.parse(JSON.stringify(compiled.steps)),actual.steps);
  }
});