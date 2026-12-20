'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {deflateSync}=require('node:zlib');
const {
  inspectPng,
  inspectArchive,
  inspectResource,
  PNG_LIMITS,
  ARCHIVE_LIMITS
}=require('../tools/odysseia/v3/static-assets.cjs');

const PNG_SIG=Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);

function pngChunk(type,data){
  const len=Buffer.alloc(4);
  len.writeUInt32BE(data.length,0);
  const typeBuf=Buffer.from(type,'ascii');
  const crc=Buffer.alloc(4); // static inspector validates structure/bounds without executing
  return Buffer.concat([len,typeBuf,data,crc]);
}

function makePng(extraChunks=[],trailing=Buffer.alloc(0)){
  const ihdr=Buffer.alloc(13);
  ihdr.writeUInt32BE(64,0);
  ihdr.writeUInt32BE(64,4);
  ihdr[8]=8;
  ihdr[9]=6;
  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR',ihdr),
    ...extraChunks,
    pngChunk('IEND',Buffer.alloc(0)),
    trailing
  ]);
}

function makeTextChunk(keyword,text){
  return pngChunk('tEXt',Buffer.concat([
    Buffer.from(keyword,'latin1'),
    Buffer.from([0]),
    Buffer.from(text,'latin1')
  ]));
}

function makeITxtChunk(keyword,text,compressed=false){
  const payload=compressed?deflateSync(Buffer.from(text,'utf8')):Buffer.from(text,'utf8');
  return pngChunk('iTXt',Buffer.concat([
    Buffer.from(keyword,'latin1'),
    Buffer.from([0,compressed?1:0,0,0,0]),
    payload
  ]));
}

function makeZip(entries){
  const localParts=[];
  const cdParts=[];
  let offset=0;

  for(const entry of entries){
    const nameBuf=Buffer.from(entry.name,'utf8');
    const compSize=entry.compSize??(entry.data?entry.data.length:0);
    const uncompSize=entry.uncompSize??compSize;
    const gpFlag=entry.encrypted?1:0;
    const extAttr=entry.symlink?((0o120777<<16)>>>0):0;

    const local=Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50,0);
    local.writeUInt16LE(20,4);
    local.writeUInt16LE(gpFlag,6);
    local.writeUInt32LE(compSize,18);
    local.writeUInt32LE(uncompSize,22);
    local.writeUInt16LE(nameBuf.length,26);
    const body=entry.data||Buffer.alloc(0);
    localParts.push(local,nameBuf,body);

    const cd=Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50,0);
    cd.writeUInt16LE(0x031e,4);
    cd.writeUInt16LE(20,6);
    cd.writeUInt16LE(gpFlag,8);
    cd.writeUInt32LE(compSize,20);
    cd.writeUInt32LE(uncompSize,24);
    cd.writeUInt16LE(nameBuf.length,28);
    cd.writeUInt32LE(extAttr,38);
    cd.writeUInt32LE(offset,42);
    cdParts.push(cd,nameBuf);

    offset+=30+nameBuf.length+body.length;
  }

  const cdBuf=Buffer.concat(cdParts);
  const eocd=Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50,0);
  eocd.writeUInt16LE(entries.length,8);
  eocd.writeUInt16LE(entries.length,10);
  eocd.writeUInt32LE(cdBuf.length,12);
  eocd.writeUInt32LE(offset,16);

  return Buffer.concat([...localParts,cdBuf,eocd]);
}

function checkInert(res){
  assert.equal(res.executed,false);
  assert.equal(res.imported,false);
  assert.equal(res.networkAccess,false);
  assert.equal(res.safeToExecute,false);
  assert.equal(res.automaticImportAllowed,false);
}

test('PNG tEXt chara 角色卡V2可静默识别且不泄露正文',()=>{
  const card={
    spec:'chara_card_v2',
    data:{name:'privateFixtureHero',description:'privateFixtureLore'}
  };
  const b64=Buffer.from(JSON.stringify(card),'utf8').toString('base64');
  const png=makePng([makeTextChunk('chara',b64)]);
  const res=inspectPng(png);
  checkInert(res);
  assert.equal(res.status,'parsed');
  assert.equal(res.format,'png');
  assert.deepEqual(res.image,{width:64,height:64,bitDepth:8,colorType:6});
  assert.ok(res.candidates.includes('png_character_card_candidate'));
  assert.ok(res.candidates.includes('character_card_v2'));
  assert.equal(res.embeddedCards.length,1);
  assert.equal(res.embeddedCards[0].keyword,'chara');
  assert.doesNotMatch(JSON.stringify(res),/privateFixture/);
});

test('PNG 压缩 iTXt ccv3 角色卡可识别内嵌脚本线索且不泄露原文',()=>{
  const card={
    spec:'chara_card_v3',
    data:{
      name:'privateV3Name',
      description:'<script>privateAttack()</script>'
    }
  };
  const b64=Buffer.from(JSON.stringify(card),'utf8').toString('base64');
  const png=makePng([makeITxtChunk('ccv3',b64,true)]);
  const res=inspectPng(png);
  checkInert(res);
  assert.equal(res.status,'parsed');
  assert.ok(res.candidates.includes('character_card_v3'));
  assert.ok(res.indicators.includes('active_markup_indicator'));
  assert.doesNotMatch(JSON.stringify(res),/privateV3Name|privateAttack/);
});

test('普通 PNG 与 IEND 尾部附加数据分别识别',()=>{
  const plain=inspectPng(makePng());
  checkInert(plain);
  assert.equal(plain.status,'parsed');
  assert.equal(plain.identification,'plain_png');
  assert.deepEqual(plain.embeddedCards,[]);
  assert.deepEqual(plain.indicators,[]);

  const withTrailing=inspectPng(makePng([],Buffer.from('extra-bytes')));
  assert.equal(withTrailing.status,'parsed');
  assert.equal(withTrailing.chunks.trailingBytes,11);
  assert.ok(withTrailing.indicators.includes('trailing_data_after_iend'));
});

test('PNG 拒绝路径字符串、非PNG、截断块与超限输入',()=>{
  assert.equal(inspectPng('card.png').status,'invalid_input');
  assert.equal(inspectPng(Buffer.alloc(0)).status,'empty_input');
  assert.equal(inspectPng(Buffer.from('not a png')).status,'not_png');
  assert.equal(inspectPng(makePng().subarray(0,25)).status,'truncated_png');
  assert.equal(inspectPng(Buffer.alloc(PNG_LIMITS.bytes+1)).status,'size_limit');
});

test('ZIP 中央目录只读统计扩展名与字节，不解压且不泄露文件名',()=>{
  const zip=makeZip([
    {name:'folder/',data:Buffer.alloc(0)},
    {name:'folder/privateFixtureTemplate.json',data:Buffer.from('{}')},
    {name:'folder/privateFixtureCard.png',data:Buffer.from('1234')}
  ]);
  const res=inspectArchive(zip);
  checkInert(res);
  assert.equal(res.status,'parsed');
  assert.equal(res.format,'zip');
  assert.equal(res.inspectionScope,'central_directory_only');
  assert.equal(res.extracted,false);
  assert.equal(res.entries.total,3);
  assert.equal(res.entries.files,2);
  assert.equal(res.entries.directories,1);
  assert.deepEqual(res.entries.extensions,{json:1,png:1});
  assert.deepEqual(res.indicators,[]);
  assert.doesNotMatch(JSON.stringify(res),/privateFixture/);
});

test('ZIP 检测路径穿越、脚本扩展名、加密、符号链接、嵌套归档与高压缩比',()=>{
  const zip=makeZip([
    {name:'../escape.ps1',compSize:10,uncompSize:5000,encrypted:true},
    {name:'nested/inner.zip',compSize:20,uncompSize:20,symlink:true}
  ]);
  const res=inspectArchive(zip);
  checkInert(res);
  assert.equal(res.status,'parsed');
  for(const flag of [
    'path_traversal_indicator',
    'executable_or_script_entry_indicator',
    'encrypted_entry_indicator',
    'symlink_entry_indicator',
    'nested_archive_indicator',
    'high_compression_ratio_indicator'
  ])assert.ok(res.indicators.includes(flag),flag);
  assert.doesNotMatch(JSON.stringify(res),/escape\.ps1|inner\.zip/);
});

test('7z 与 RAR4/RAR5 保守头部识别且不解压',()=>{
  const s7z=inspectArchive(Buffer.from([0x37,0x7a,0xbc,0xaf,0x27,0x1c,0x00,0x04]));
  checkInert(s7z);
  assert.equal(s7z.status,'parsed');
  assert.equal(s7z.format,'7z');
  assert.equal(s7z.extracted,false);
  assert.ok(s7z.indicators.includes('uninspected_archive_entries'));

  const rar4=inspectArchive(Buffer.from([0x52,0x61,0x72,0x21,0x1a,0x07,0x00,0x00]));
  assert.equal(rar4.format,'rar');
  assert.equal(rar4.version,4);
  assert.equal(rar4.extracted,false);

  const rar5=inspectArchive(Buffer.from([0x52,0x61,0x72,0x21,0x1a,0x07,0x01,0x00]));
  assert.equal(rar5.format,'rar');
  assert.equal(rar5.version,5);
  assert.equal(rar5.extracted,false);

  assert.equal(inspectArchive(Buffer.alloc(ARCHIVE_LIMITS.bytes+1)).status,'size_limit');
});

test('inspectResource 按魔数自动分发 PNG、ZIP 与 JSON 表格模板',()=>{
  const pngRes=inspectResource(makePng());
  assert.equal(pngRes.format,'png');

  const zipRes=inspectResource(makeZip([{name:'a.json',data:Buffer.from('{}')}]));
  assert.equal(zipRes.format,'zip');

  const jsonRes=inspectResource(Buffer.from(JSON.stringify({
    mate:{type:'chatSheets',version:2},
    sheet_demo:{uid:'u1',name:'n1',content:[{}]}
  }),'utf8'));
  assert.equal(jsonRes.status,'parsed');
  assert.ok(jsonRes.candidates.includes('table_template_candidate'));
});