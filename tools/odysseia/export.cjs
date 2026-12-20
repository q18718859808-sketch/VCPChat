'use strict';
const fs = require('node:fs');
const path = require('node:path');
const dir = path.resolve(__dirname, '../../AppData/LoomSkills');
const bundle = ['search','channels','forum','read'].map(name => {
  const skillId = 'odysseia-' + name;
  const s = JSON.parse(fs.readFileSync(path.join(dir, skillId+'.skill.json'),'utf8'));
  if (s.skillId !== skillId || s.schemaVersion !== 2 || s.appId !== 'vcpchat-browser')
    throw new Error('Skill 身份不匹配: '+skillId);
  const placeholders = Object.fromEntries(Object.entries(s.placeholders).map(([k,v]) =>
    [k,{description:v.description,required:v.required}]));
  const args = {command:'CreateSkill',skillId,appId:s.appId,title:s.title,
    description:s.description,validationMode:'current',placeholders};
  for (const step of s.steps) {
    const n = step.index;
    if (!['wait','target_navigate','wait_for','execute_script'].includes(step.command))
      throw new Error('未知操作 '+step.command);
    args['command'+n] = step.command;
    if (step.command === 'wait') args['waitMs'+n] = step.waitMs;
    for (const [k,v] of Object.entries(step.params || {})) args[k+n] = v;
    if (Object.keys(step.options || {}).length) throw new Error('需人工核对 options');
  }
  return args;
});
const out = path.join(__dirname,'skills.create.json');
fs.writeFileSync(out,JSON.stringify(bundle,null,2)+'\n',{flag:'wx'});
console.log('Exported',bundle.map(x=>x.skillId).join(', '));