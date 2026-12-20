'use strict';
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {compileSkill}=require('../../../VCPDistributedServer/Plugin/LoomController/LoomControllerService')._test;
const root=path.resolve(__dirname,'../../../AppData/LoomSkills');
const ids=['channels-next','forum-next','messages-first','messages-next','messages-previous','search-next']
  .map(s=>'odysseia-v2-'+s);
async function exportSkills(){
  const bundle=[];
  for(const skillId of ids){
    const file=path.join(root,skillId+'.skill.json');
    const stat=fs.lstatSync(file);
    assert.ok(stat.isFile()&&!stat.isSymbolicLink()&&stat.size<=256*1024);
    const s=JSON.parse(fs.readFileSync(file,'utf8'));
    assert.equal(s.skillId,skillId);
    assert.equal(s.schemaVersion,2);
    assert.equal(s.appId,'vcpchat-browser');
    assert.deepEqual(Object.keys(s.placeholders),['tab']);
    assert.deepEqual(s.steps.map(x=>x.command),['target_activate','wait','execute_script']);
    assert.equal(s.steps[2].params.executionWorld,'ISOLATED');
    const args={command:'CreateSkill',skillId,appId:s.appId,title:s.title,
      description:s.description,validationMode:'current',
      placeholders:{tab:{description:s.placeholders.tab.description,required:true}}};
    for(const step of s.steps){
      const n=step.index;
      args['command'+n]=step.command;
      if(step.command==='wait')args['waitMs'+n]=step.waitMs;
      for(const [k,v] of Object.entries(step.params||{}))args[k+n]=v;
      assert.equal(Object.keys(step.options||{}).length,0);
    }
    const serialized=JSON.stringify(args);
    assert.doesNotMatch(serialized,/trialResults|runtimeInstanceId|browser:\d+|snapshotIdBefore|requestId/);
    const compiled=await compileSkill(args);
    assert.deepEqual(JSON.parse(JSON.stringify(compiled.steps)),s.steps);
    bundle.push(args);
  }
  return bundle;
}
module.exports={exportSkills};
if(require.main===module){
  exportSkills().then(bundle=>{
    const output=path.join(__dirname,'skills.create.json');
    fs.writeFileSync(output,JSON.stringify(bundle,null,2)+'\n',{flag:'wx'});
    console.log('Exported and recompiled:',bundle.length);
  }).catch(e=>{console.error(e);process.exitCode=1;});
}