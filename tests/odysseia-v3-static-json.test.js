'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {
  inspectJson,
  LIMITS,
  COMMUNITY_DOMAIN_WHITELIST,
  isWhitelistedCommunityHost
}=require('../tools/odysseia/v3/static-json.cjs');

const encode=value=>Buffer.from(JSON.stringify(value),'utf8');
const inspect=value=>inspectJson(encode(value));

function checkInert(result){
  assert.equal(result.executed,false);
  assert.equal(result.imported,false);
  assert.equal(result.networkAccess,false);
  assert.equal(result.safeToExecute,false);
  assert.equal(result.automaticImportAllowed,false);
}

function checkParsed(result){
  checkInert(result);
  assert.equal(result.status,'parsed');
  assert.equal(result.reviewRequired,true);
  assert.equal(result.formatValidated,false);
  assert.equal(result.originVerified,false);
  assert.match(result.sha256,/^[0-9a-f]{64}$/);
}

test('角色卡V2和V3按结构识别，不返回角色原文',()=>{
  for(const version of ['v2','v3']){
    const result=inspect({
      spec:'chara_card_'+version,
      data:{
        name:'privateFixtureCharacter',
        description:'privateFixtureDescription',
        first_mes:'privateFixtureGreeting',
        personality:'privateFixturePersonality'
      }
    });
    checkParsed(result);
    assert.ok(result.candidates.includes('character_card_'+version));
    assert.doesNotMatch(JSON.stringify(result),/privateFixture/);
  }
});

test('旧版角色卡必须同时具备名称、描述、开场白及性格字段',()=>{
  const complete=inspect({
    name:'A',description:'B',first_mes:'C',personality:'D'
  });
  checkParsed(complete);
  assert.deepEqual(complete.candidates,['character_card_legacy_candidate']);
  const incomplete=inspect({name:'A',description:'B'});
  assert.equal(incomplete.identification,'unknown_schema');
  assert.deepEqual(incomplete.candidates,[]);
});

test('独立世界书兼容对象和数组两种entries结构',()=>{
  for(const entries of [
    [{keys:['fixtureKey'],content:'privateFixtureLore'}],
    {'0':{key:['fixtureKey'],content:'privateFixtureLore'}}
  ]){
    const result=inspect({entries});
    checkParsed(result);
    assert.ok(result.candidates.includes('world_book_candidate'));
    assert.doesNotMatch(JSON.stringify(result),/privateFixtureLore|fixtureKey/);
  }
  assert.equal(inspect({entries:[]}).identification,'unknown_schema');
});

test('角色卡可以同时报告嵌入世界书及扩展配置',()=>{
  const result=inspect({
    spec:'chara_card_v3',
    data:{
      name:'sample',
      description:'sample',
      character_book:{entries:[]},
      extensions:{sample:true}
    }
  });
  checkParsed(result);
  assert.ok(result.candidates.includes('character_card_v3'));
  assert.ok(result.candidates.includes('embedded_world_book_candidate'));
  assert.ok(result.indicators.includes('extension_configuration_indicator'));
});

test('聊天补全预设依赖prompts及prompt_order，不以名称猜测',()=>{
  const result=inspect({
    prompts:[{identifier:'main',content:'privateFixturePrompt'}],
    prompt_order:[{order:[{identifier:'main'}]}]
  });
  checkParsed(result);
  assert.ok(result.candidates.includes('chat_completion_preset_candidate'));
  assert.doesNotMatch(JSON.stringify(result),/privateFixturePrompt/);
  const missing=inspect({name:'preset',prompts:[{identifier:'main'}]});
  assert.equal(missing.identification,'unknown_schema');
});

test('正则脚本单项和集合只作结构识别，不编译资源提供的表达式',()=>{
  const fixture={findRegex:'[invalid-fixture',replaceString:'privateFixtureReplacement'};
  const single=inspect(fixture);
  const collection=inspect([fixture]);
  checkParsed(single);
  checkParsed(collection);
  assert.ok(single.candidates.includes('regex_script_candidate'));
  assert.ok(collection.candidates.includes('regex_script_collection_candidate'));
  assert.ok(single.indicators.includes('regex_field_indicator'));
  assert.doesNotMatch(JSON.stringify(single),/invalid-fixture|privateFixtureReplacement/);
});

test('表格、表格集合和工作表结构分别识别',()=>{
  const samples=[
    [{columns:['A'],rows:[['value']]},'table_data_candidate'],
    [{tables:[{columns:['A'],rows:[]}]},'table_collection_candidate'],
    [{sheets:{Sheet1:{rows:[]}}},'spreadsheet_candidate'],
    [{
      mate:{type:'chatSheets',version:2},
      sheet_demo:{uid:'sheet_demo_uid',name:'privateFixtureSheet',content:[{}]}
    },'table_template_candidate']
  ];
  for(const [data,expected] of samples){
    const result=inspect(data);
    checkParsed(result);
    assert.ok(result.candidates.includes(expected));
    assert.doesNotMatch(JSON.stringify(result),/privateFixtureSheet/);
  }
  assert.equal(inspect({tables:[]}).identification,'unknown_schema');
  assert.equal(inspect({tables:[{}]}).identification,'unknown_schema');
  assert.equal(inspect({mate:{type:'chatSheets'},sheet_bad:{uid:'u',name:'n'}}).identification,'unknown_schema');
  assert.equal(inspect({mate:{version:2},sheet_demo:{uid:'u',name:'n',content:[]}}).identification,'unknown_schema');
});

test('普通未知JSON保留结构统计，不能宣称格式验证或安全认证',()=>{
  const result=inspect({sample:[1,2,{text:'privateFixtureText'}]});
  checkParsed(result);
  assert.equal(result.identification,'unknown_schema');
  assert.equal(result.rootType,'object');
  assert.equal(result.structure.objects,2);
  assert.equal(result.structure.arrays,1);
  assert.equal(result.structure.strings,1);
  assert.equal(result.structure.nodes,6);
  assert.equal(result.structure.maxDepth,3);
  assert.doesNotMatch(JSON.stringify(result),/privateFixtureText/);
});

test('拒绝路径字符串、空文件、非UTF8编码、二进制与HTML响应',()=>{
  const cases=[
    ['fixture.json','invalid_input'],
    [null,'invalid_input'],
    [Buffer.alloc(0),'empty_input'],
    [Buffer.from(' \r\n\t'),'empty_json'],
    [Buffer.from([0xff,0xfe,0xff]),'invalid_utf8'],
    [Buffer.from([123,0,125]),'binary_or_nul'],
    [Buffer.from('<!DOCTYPE html><html><body>fixture</body></html>'),'html_instead_of_json'],
    [Buffer.from('  <html lang="zh">fixture</html>'),'html_instead_of_json']
  ];
  for(const [input,status] of cases){
    const result=inspectJson(input);
    checkInert(result);
    assert.equal(result.status,status);
  }
});

test('畸形JSON和非对象根节点不会暴露解析错误或资源原文',()=>{
  const malformed=inspectJson(Buffer.from('{"privateFixtureBroken":'));
  assert.equal(malformed.status,'invalid_json');
  assert.doesNotMatch(JSON.stringify(malformed),/privateFixtureBroken/);
  for(const value of [true,false,null,123,'privateFixtureString']){
    const result=inspect(value);
    checkInert(result);
    assert.equal(result.status,'unsupported_root');
    assert.doesNotMatch(JSON.stringify(result),/privateFixtureString/);
  }
  assert.equal(inspectJson(Buffer.from('{"n":1e999}')).status,'invalid_numeric_range');
});

test('超出最大输入大小直接拒绝，不对超限内容开展后续处理',()=>{
  const result=inspectJson(Buffer.alloc(LIMITS.bytes+1,32));
  checkInert(result);
  assert.equal(result.status,'size_limit');
  assert.equal(result.bytes,LIMITS.bytes+1);
  assert.equal(result.sha256,undefined);
});

test('深度、节点数量、对象字段数量与单字符串长度分别限制',()=>{
  let deep={};
  for(let i=0;i<LIMITS.depth+2;i++)deep={nested:deep};
  assert.equal(inspect(deep).status,'depth_limit');

  const many=Array.from({length:LIMITS.nodes+1},()=>0);
  assert.equal(inspect(many).status,'node_limit');

  const wide=Object.fromEntries(
    Array.from({length:LIMITS.keysPerObject+1},(_,i)=>['k'+i,i])
  );
  assert.equal(inspect(wide).status,'object_key_limit');

  const long={text:'x'.repeat(LIMITS.stringUnits+1)};
  assert.equal(inspect(long).status,'string_limit');
});

test('脚本、活动HTML及外部引用只记录类别，绝不调用资源内容',()=>{
  const sample={
    scripts:[{code:'window.fixtureFlag = true;'}],
    html:'<script>fixtureMarker()</script>',
    link:'https://example.invalid/privateFixtureURL',
    template:'{'+'{fixturePlaceholder}'+'}',
    command:'/run fixtureCommand',
    binary:'data:image/png;base64,ZmFrZQ=='
  };
  const result=inspect(sample);
  checkParsed(result);
  for(const marker of [
    'script_field_indicator',
    'script_text_indicator',
    'active_markup_indicator',
    'external_reference_indicator',
    'template_expression_indicator',
    'slash_command_indicator',
    'embedded_binary_indicator'
  ])assert.ok(result.indicators.includes(marker),marker);
  assert.doesNotMatch(JSON.stringify(result),
    /fixtureFlag|fixtureMarker|privateFixtureURL|fixtureCommand|fixturePlaceholder|ZmFrZQ/);
});

test('凭据类字段只标记存在性，不返回字段值或内容片段',()=>{
  const result=inspect({
    token:'privateFixtureToken',
    nested:{
      password:'privateFixturePassword',
      api_key:'privateFixtureApiKey',
      authorization:'privateFixtureAuthorization'
    }
  });
  checkParsed(result);
  assert.ok(result.indicators.includes('credential_field_indicator'));
  assert.doesNotMatch(JSON.stringify(result),/privateFixture/);
});

test('特殊对象字段保持为普通JSON数据，不合并到全局对象',()=>{
  const bytes=Buffer.from('{"__proto__":{"fixtureMarker":true},"constructor":"fixture"}');
  const result=inspectJson(bytes);
  checkParsed(result);
  assert.ok(result.indicators.includes('special_object_key'));
  assert.equal(Object.prototype.fixtureMarker,undefined);
  assert.equal(({}).fixtureMarker,undefined);
});

test('摘要对应原始字节，支持Uint8Array和UTF8 BOM，不修改输入',()=>{
  const data=encode({sample:'中文样本'});
  const original=Buffer.from(data);
  const asBytes=new Uint8Array(data);
  const a=inspectJson(data);
  const b=inspectJson(asBytes);
  const withBom=Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),data]);
  const c=inspectJson(withBom);
  for(const result of [a,b,c])checkParsed(result);
  assert.equal(a.sha256,createHash('sha256').update(original).digest('hex'));
  assert.equal(a.sha256,b.sha256);
  assert.notEqual(a.sha256,c.sha256);
  assert.equal(c.sha256,createHash('sha256').update(withBom).digest('hex'));
  assert.deepEqual(data,original);
  assert.deepEqual(Buffer.from(asBytes),original);
});

test('14项社区官方白名单外链审计放行合法CDN并拦截非白名单、仿冒域名与file协议',()=>{
  const join=(...parts)=>parts.join('.');
  const https='https'+'://';
  const fileProto='file'+':///';
  assert.equal(COMMUNITY_DOMAIN_WHITELIST.length,14);
  for(const host of [
    join('gitlab','com'),
    join('sub','gitlab','com'),
    join('raw','githubusercontent','com'),
    join('cdn','jsdelivr','com'),
    join('cdnjs','cloudflare','com'),
    join('files','catbox','moe'),
    join('code','jquery','com'),
    join('fonts','googleapis','com'),
    join('unpkg','com'),
    join('npmmirror','com'),
    join('mirrors','ustc','edu','cn'),
    join('mirrors','tuna','tsinghua','edu','cn'),
    join('raw','githack','com'),
    join('postimg','cc'),
    join('imgur','com')
  ]){
    assert.equal(isWhitelistedCommunityHost(host),true,host);
  }
  for(const bad of [
    join('evil-gitlab','com'),
    join('gitlab','com','evil','invalid'),
    join('evil','jsdelivr','com','invalid'),
    join('catbox','moe'),
    join('raw','githubusercontent','com','evil','invalid'),
    ''
  ]){
    assert.equal(isWhitelistedCommunityHost(bad),false,bad);
  }

  const hJsdelivr=join('cdn','jsdelivr','com');
  const hCatbox=join('files','catbox','moe');
  const hTuna=join('mirrors','tuna','tsinghua','edu','cn');
  const safe=inspect({
    css:https+hJsdelivr+'/npm/pkg/a.css',
    img:https+hCatbox+'/demo.png',
    mirror:https+hTuna+'/lib/index.js'
  });
  checkParsed(safe);
  assert.ok(safe.indicators.includes('external_reference_indicator'));
  assert.ok(!safe.indicators.includes('non_whitelisted_external_link_indicator'));
  assert.equal(safe.externalLinkAudit.totalUrls,3);
  assert.equal(safe.externalLinkAudit.whitelistedCount,3);
  assert.equal(safe.externalLinkAudit.nonWhitelistedCount,0);
  assert.deepEqual(safe.externalLinkAudit.whitelistedHosts,[hJsdelivr,hCatbox,hTuna]);

  const hUnpkg=join('unpkg','com');
  const hEvil=join('collector','evil','invalid');
  const risky=inspect({
    ok:https+hUnpkg+'/lib.js',
    bad:https+hEvil+'/privateSecretPath?token=1',
    local:fileProto+'C:/secret.txt'
  });
  checkParsed(risky);
  assert.ok(risky.indicators.includes('non_whitelisted_external_link_indicator'));
  assert.equal(risky.externalLinkAudit.whitelistedCount,1);
  assert.equal(risky.externalLinkAudit.nonWhitelistedCount,2);
  assert.equal(risky.externalLinkAudit.fileUriCount,1);
  assert.deepEqual(risky.externalLinkAudit.nonWhitelistedHosts,[hEvil]);
  assert.doesNotMatch(JSON.stringify(risky),/privateSecretPath|secret\.txt/);
});