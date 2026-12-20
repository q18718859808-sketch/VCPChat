'use strict';

const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {compileSkill}=require('../../../VCPDistributedServer/Plugin/LoomController/LoomControllerService')._test;

const root=path.resolve(__dirname,'../../../AppData/LoomSkills');
const output=path.join(__dirname,'skills.create.json');

const definitions=Object.freeze([
  Object.freeze({
    id:'odysseia-v3-page',
    module:'page',
    title:'Odysseia V3 页面预检',
    description:'只读检查双社区网页状态、帖子挂载、APP 引导、登录与权限提示，不激活标签，不进行账号互动。',
    activate:false
  }),
  Object.freeze({
    id:'odysseia-v3-discover',
    module:'discovery',
    title:'Odysseia V3 资源线索探测',
    description:'只读识别双社区作品帖的命令线索、附件、反应状态、协议提示和已打开的应用命令入口，不提交命令。',
    activate:true
  }),
  Object.freeze({
    id:'odysseia-v3-resources',
    module:'resources',
    title:'Odysseia V3 资源列表解析',
    description:'只读识别资源 Bot 临时回执、已展开的版本菜单、交付面板与支持格式的当前版本，不打开链接、不提交命令。',
    activate:true
  })
]);

function createArgs(definition){
  if(!definitions.includes(definition))throw Error('Unregistered definition');
  const {code}=require('./'+definition.module+'.cjs');
  assert.equal(typeof code,'string');
  assert.ok(code.length>0);
  assert.doesNotMatch(code,
    /\.click\s*\(|dispatchEvent\s*\(|fetch\s*\(|XMLHttpRequest|localStorage|sessionStorage|\.submit\s*\(|\.value\b/);
  const args={
    command:'CreateSkill',
    skillId:definition.id,
    appId:'vcpchat-browser',
    title:definition.title,
    description:definition.description,
    validationMode:'current',
    placeholders:{
      tab:{description:'当前真实 Discord 社区浏览器标签',required:true}
    }
  };
  if(definition.activate){
    Object.assign(args,{
      command1:'target_activate',
      targetId1:'{{tab}}',
      command2:'wait',
      waitMs2:1200,
      command3:'execute_script',
      targetId3:'{{tab}}',
      executionWorld3:'ISOLATED',
      code3:code
    });
  }else{
    Object.assign(args,{
      command1:'execute_script',
      targetId1:'{{tab}}',
      executionWorld1:'ISOLATED',
      code1:code
    });
  }
  return args;
}

function validatePortable(args,definition){
  assert.deepEqual(args,createArgs(definition));
  assert.equal(args.skillId,definition.id);
  assert.equal(args.appId,'vcpchat-browser');
  assert.equal(args.validationMode,'current');
  assert.deepEqual(Object.keys(args.placeholders),['tab']);
  const serialized=JSON.stringify(args);
  assert.doesNotMatch(serialized,/browser:\d+|wa-req-|loom-vcpchat-browser-\d+/);
  assert.doesNotMatch(serialized,/privateFixture|offline_selection_fixture|offline_test_only/);
  assert.doesNotMatch(serialized,/https?:\/\/[^\s"]+[?&](?:ex|is|hm|signature|token)=/i);
  assert.doesNotMatch(serialized,/1574945584211562577\/[a-f0-9]{24,}/i);
  assert.doesNotMatch(serialized,/1584193091454238720|1584193671098794044|1536619833750454322/);
  assert.doesNotMatch(serialized,/C:\\\\Users\\\\|\/home\/[^/]+\/|AppData\/UserData/);
  return true;
}

async function verifyEntry(args,definition,{checkInstalled=true}={}){
  validatePortable(args,definition);
  const compiled=await compileSkill(args);
  const steps=JSON.parse(JSON.stringify(compiled.steps));
  const count=definition.activate?3:1;
  assert.equal(steps.length,count);
  const last=steps[count-1];
  assert.equal(last.command,'execute_script');
  assert.equal(last.params.executionWorld,'ISOLATED');
  assert.ok(last.params.code===require('./'+definition.module+'.cjs').code,
    'Compiled source mismatch: '+definition.id);
  if(definition.activate){
    assert.deepEqual(steps.map(s=>s.command),
      ['target_activate','wait','execute_script']);
  }
  if(checkInstalled){
    const file=path.join(root,definition.id+'.skill.json');
    const st=fs.lstatSync(file);
    assert.ok(st.isFile()&&!st.isSymbolicLink()&&st.size<256*1024);
    const installed=JSON.parse(fs.readFileSync(file,'utf8'));
    assert.equal(installed.schemaVersion,2);
    assert.equal(installed.skillId,definition.id);
    assert.equal(installed.appId,args.appId);
    assert.deepEqual(Object.keys(installed.placeholders),['tab']);
    assert.ok(JSON.stringify(installed.steps)===JSON.stringify(steps),
      'Installed steps mismatch: '+definition.id);
  }
  return {id:definition.id,steps:count,compiled:true,installedChecked:checkInstalled};
}

async function buildManifest({checkInstalled=true}={}){
  const manifest=[];
  for(const definition of definitions){
    const args=createArgs(definition);
    await verifyEntry(args,definition,{checkInstalled});
    manifest.push(args);
  }
  assert.equal(new Set(manifest.map(a=>a.skillId)).size,definitions.length);
  return manifest;
}

async function verifyManifest(manifest,{checkInstalled=true}={}){
  assert.ok(Array.isArray(manifest));
  assert.equal(manifest.length,definitions.length);
  const results=[];
  for(let i=0;i<definitions.length;i++)
    results.push(await verifyEntry(manifest[i],definitions[i],{checkInstalled}));
  return results;
}

async function exportSkills(){
  const manifest=await buildManifest();
  const serialized=JSON.stringify(manifest,null,2)+'\n';
  const portable=JSON.parse(serialized);
  await verifyManifest(portable);
  fs.writeFileSync(output,serialized,{encoding:'utf8',flag:'wx'});
  const saved=JSON.parse(fs.readFileSync(output,'utf8'));
  assert.deepEqual(saved,manifest);
  const checks=await verifyManifest(saved);
  return {
    status:'exported',
    file:'tools/odysseia/v3/skills.create.json',
    bytes:Buffer.byteLength(serialized),
    count:saved.length,
    checks,
    browserActions:0,
    accountActions:0
  };
}

module.exports={definitions,createArgs,validatePortable,verifyEntry,
  buildManifest,verifyManifest,exportSkills};

if(require.main===module){
  (async()=>{
    if(process.argv[2]==='--check'){
      const stat=fs.lstatSync(output);
      assert.ok(stat.isFile()&&!stat.isSymbolicLink()&&stat.size<1024*1024);
      const saved=JSON.parse(fs.readFileSync(output,'utf8'));
      const checks=await verifyManifest(saved);
      console.log(JSON.stringify({
        status:'verified',count:saved.length,bytes:stat.size,
        checks,browserActions:0,accountActions:0
      },null,2));
      return;
    }
    if(process.argv.length!==2)throw Error('Usage: node export.cjs [--check]');
    console.log(JSON.stringify(await exportSkills(),null,2));
  })().catch(e=>{
    console.error(e.code==='EEXIST'?
      'Manifest already exists; refusing overwrite. Use --check.':
      'Export validation failed: '+(e.code||e.name||'unknown'));
    process.exitCode=1;
  });
}