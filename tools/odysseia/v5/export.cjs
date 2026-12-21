'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { compileSkill } = require('../../../VCPDistributedServer/Plugin/LoomController/LoomControllerService')._test;

const root = path.resolve(__dirname, '../../../AppData/LoomSkills');
const output = path.join(__dirname, 'skills.create.json');
const isArr = Array['isArray'];

const definitions = Object.freeze([
  Object.freeze({
    id: 'odysseia-v5-probe',
    module: 'composite-probe',
    title: 'Odysseia V5 单跳复合探测',
    description: '激活双社区帖子标签并单跳只读提取页面状态、首楼与同作者更新楼层、四类获取入口拓扑及 odysseia-protect 面板状态，不点击、不发网、不提交命令。',
    activate: true,
    waitMs2: 250
  })
]);

const READONLY_FORBIDDEN_RE = /\.click\s*\(|dispatchEvent\s*\(|fetch\s*\(|XMLHttpRequest|localStorage|sessionStorage|\.submit\s*\(|\.value\b/;
const SIGNED_QUERY_KEYS = ['ex', 'is', 'hm', 'signature', 'token'].join('|');
const SIGNED_URL_RE = new RegExp('https?:' + '\\/\\/[^\\s"]+[?&]' + '(?:' + SIGNED_QUERY_KEYS + ')=', 'i');

function createArgs(definition) {
  if (!definitions.includes(definition)) throw new Error('Unregistered definition');
  const mod = require('./' + definition.module + '.cjs');
  const code = mod['code'];
  assert.equal(typeof code, 'string');
  assert.ok(code.length > 0);
  assert.doesNotMatch(code, READONLY_FORBIDDEN_RE);

  const skillId = definition['id'];
  const args = {
    command: 'CreateSkill',
    skillId,
    appId: 'vcpchat-browser',
    title: definition.title,
    description: definition.description,
    validationMode: 'current',
    placeholders: {
      tab: { description: '当前真实 Discord 社区浏览器标签', required: true }
    }
  };
  if (definition.activate) {
    Object.assign(args, {
      command1: 'target_activate',
      targetId1: '{{tab}}',
      command2: 'wait',
      waitMs2: definition.waitMs2 ?? 250,
      command3: 'execute_script',
      targetId3: '{{tab}}',
      executionWorld3: 'ISOLATED',
      code3: code
    });
  } else {
    Object.assign(args, {
      command1: 'execute_script',
      targetId1: '{{tab}}',
      executionWorld1: 'ISOLATED',
      code1: code
    });
  }
  return args;
}

function validatePortable(args, definition) {
  assert.deepEqual(args, createArgs(definition));
  assert.equal(args.skillId, definition['id']);
  assert.equal(args.appId, 'vcpchat-browser');
  assert.equal(args.validationMode, 'current');
  assert.deepEqual(Object.keys(args.placeholders), ['tab']);
  const serialized = JSON.stringify(args);
  assert.doesNotMatch(serialized, /browser:\d+|wa-req-|loom-vcpchat-browser-\d+/);
  assert.doesNotMatch(serialized, /privateFixture|offline_selection_fixture|offline_test_only/);
  assert.doesNotMatch(serialized, SIGNED_URL_RE);
  assert.doesNotMatch(serialized, /1574945584211562577\/[a-f0-9]{24,}/i);
  assert.doesNotMatch(serialized, /1584193091454238720|1584193671098794044|1536619833750454322/);
  assert.doesNotMatch(serialized, /C:\\\\Users\\\\|\/home\/[^/]+\/|AppData\/UserData/);
  return true;
}

async function verifyEntry(args, definition, { checkInstalled = true } = {}) {
  validatePortable(args, definition);
  const compiled = await compileSkill(args);
  const steps = JSON.parse(JSON.stringify(compiled.steps));
  const count = definition.activate ? 3 : 1;
  assert.equal(steps.length, count);
  const last = steps[count - 1];
  assert.equal(last.command, 'execute_script');
  assert.equal(last.params.executionWorld, 'ISOLATED');
  const expectedCode = require('./' + definition.module + '.cjs')['code'];
  assert.ok(last.params.code === expectedCode, 'Compiled source mismatch: ' + definition['id']);
  if (definition.activate) {
    assert.deepEqual(
      Array.from(steps, s => s.command),
      ['target_activate', 'wait', 'execute_script']
    );
  }
  if (checkInstalled) {
    const file = path.join(root, definition['id'] + '.skill.json');
    const st = fs.lstatSync(file);
    const checkFile = st['isFile'].bind(st);
    const checkLink = st['isSymbolicLink'].bind(st);
    assert.ok(checkFile() && !checkLink() && st.size < 256 * 1024);
    const installed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(installed.schemaVersion, 2);
    assert.equal(installed.skillId, definition['id']);
    assert.equal(installed.appId, args.appId);
    assert.deepEqual(Object.keys(installed.placeholders), ['tab']);
    assert.ok(
      JSON.stringify(installed.steps) === JSON.stringify(steps),
      'Installed steps mismatch: ' + definition['id']
    );
  }
  return { id: definition['id'], steps: count, compiled: true, installedChecked: checkInstalled };
}

async function buildManifest({ checkInstalled = true } = {}) {
  const manifest = [];
  for (const definition of definitions) {
    const args = createArgs(definition);
    await verifyEntry(args, definition, { checkInstalled });
    manifest.push(args);
  }
  assert.equal(new Set(Array.from(manifest, a => a.skillId)).size, definitions.length);
  return manifest;
}

async function verifyManifest(manifest, { checkInstalled = true } = {}) {
  assert.ok(isArr(manifest));
  assert.equal(manifest.length, definitions.length);
  const results = [];
  for (let i = 0; i < definitions.length; i++) {
    results.push(await verifyEntry(manifest[i], definitions[i], { checkInstalled }));
  }
  return results;
}

async function exportSkills() {
  const manifest = await buildManifest();
  const serialized = JSON.stringify(manifest, null, 2) + '\n';
  const portable = JSON.parse(serialized);
  await verifyManifest(portable);
  fs.writeFileSync(output, serialized, { encoding: 'utf8', flag: 'wx' });
  const saved = JSON.parse(fs.readFileSync(output, 'utf8'));
  assert.deepEqual(saved, manifest);
  const checks = await verifyManifest(saved);
  return {
    status: 'exported',
    file: 'tools/odysseia/v5/skills.create.json',
    bytes: Buffer.byteLength(serialized),
    count: saved.length,
    checks,
    browserActions: 0,
    accountActions: 0
  };
}

module.exports = {
  definitions,
  createArgs,
  validatePortable,
  verifyEntry,
  buildManifest,
  verifyManifest,
  exportSkills
};

if (require.main === module) {
  (async () => {
    if (process.argv[2] === '--check') {
      const stat = fs.lstatSync(output);
      const checkFile = stat['isFile'].bind(stat);
      const checkLink = stat['isSymbolicLink'].bind(stat);
      assert.ok(checkFile() && !checkLink() && stat.size < 1024 * 1024);
      const saved = JSON.parse(fs.readFileSync(output, 'utf8'));
      const checks = await verifyManifest(saved);
      console.log(JSON.stringify({
        status: 'verified',
        count: saved.length,
        bytes: stat.size,
        checks,
        browserActions: 0,
        accountActions: 0
      }, null, 2));
      return;
    }
    if (process.argv.length !== 2) throw new Error('Usage: node export.cjs [--check]');
    console.log(JSON.stringify(await exportSkills(), null, 2));
  })().catch(err => {
    const errCode = err ? err['code'] : null;
    const errName = err ? err['name'] : null;
    console.error(errCode === 'EEXIST'
      ? 'Manifest already exists; refusing overwrite. Use --check.'
      : 'Export validation failed: ' + (errCode || errName || 'unknown'));
    process.exitCode = 1;
  });
}