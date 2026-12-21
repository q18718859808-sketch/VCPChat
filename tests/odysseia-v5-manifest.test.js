'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  classifyRisk,
  computeWorkKey,
  buildManifestRecord,
  diffManifestRecords,
  sidecarPathFor,
  writeSidecar,
  readSidecar,
  scanManifestDir
} = require('../tools/odysseia/v5/manifest.cjs');

const SHA_V1 = 'a'.repeat(64);
const SHA_V2 = 'b'.repeat(64);
const joinHost = (...parts) => parts.join('.');

test('classifyRisk 与 buildManifestRecord 准确归类低/中/高风险并强制安全边界', () => {
  const safeInspection = {
    status: 'parsed',
    rootType: 'object',
    candidates: ['character_card_v2'],
    indicators: [],
    externalLinkAudit: {
      totalUrls: 1,
      whitelistedCount: 1,
      nonWhitelistedCount: 0,
      fileUriCount: 0,
      whitelistedHosts: [joinHost('cdn', 'jsdelivr', 'com')],
      nonWhitelistedHosts: []
    }
  };
  assert.equal(classifyRisk(safeInspection), 'low');

  const medInspection = {
    status: 'parsed',
    rootType: 'object',
    candidates: ['regex_script_candidate'],
    indicators: ['regex_field_indicator'],
    externalLinkAudit: { totalUrls: 0, whitelistedCount: 0, nonWhitelistedCount: 0, fileUriCount: 0, whitelistedHosts: [], nonWhitelistedHosts: [] }
  };
  assert.equal(classifyRisk(medInspection), 'medium');

  const highInspection = {
    status: 'parsed',
    rootType: 'object',
    candidates: ['character_card_v3'],
    indicators: ['non_whitelisted_external_link_indicator'],
    externalLinkAudit: {
      totalUrls: 1,
      whitelistedCount: 0,
      nonWhitelistedCount: 1,
      fileUriCount: 0,
      whitelistedHosts: [],
      nonWhitelistedHosts: [joinHost('evil', 'example', 'invalid')]
    }
  };
  assert.equal(classifyRisk(highInspection), 'high');

  const rec = buildManifestRecord({
    source: {
      guildId: '1134557553011998840',
      threadId: '1536619833750454322',
      messageId: '1584262199600480286'
    },
    work: {
      title: '测试作品',
      author: 'NovaFixture',
      authorId: '881156777108983858',
      version: 'V2.5'
    },
    file: {
      fileName: 'sample.json',
      bytes: 9924,
      sha256: SHA_V1
    },
    inspection: safeInspection,
    fetchedAt: '2026-12-21T04:00:00Z'
  });

  assert.equal(rec.workKey, computeWorkKey({ guildId: '1134557553011998840', threadId: '1536619833750454322' }));
  assert.equal(rec.audit.riskLevel, 'low');
  assert.equal(rec.audit.reviewRequired, false);
  assert.equal(rec.safety.executed, false);
  assert.equal(rec.safety.imported, false);
  assert.equal(rec.safety.automaticImportAllowed, false);
});

test('diffManifestRecords 精准检出同内容去重与跨版本风险升级（新增非白名单外链/高危标记）', () => {
  const base = buildManifestRecord({
    source: { guildId: '1134557553011998840', threadId: '1536619833750454322' },
    work: { title: '模板', version: 'V2.5' },
    file: { fileName: 'v25.json', bytes: 1000, sha256: SHA_V1 },
    inspection: {
      status: 'parsed',
      rootType: 'object',
      candidates: ['table_template_candidate'],
      indicators: [],
      externalLinkAudit: { totalUrls: 0, whitelistedCount: 0, nonWhitelistedCount: 0, fileUriCount: 0, whitelistedHosts: [], nonWhitelistedHosts: [] }
    },
    fetchedAt: '2026-12-20T00:00:00Z'
  });

  const same = diffManifestRecords(base, base);
  assert.equal(same.sameContent, true);
  assert.equal(same.riskEscalated, false);
  assert.equal(same.requiresReview, false);

  const evilHost = joinHost('tracker', 'evil', 'invalid');
  const upgradedRisky = buildManifestRecord({
    source: { guildId: '1134557553011998840', threadId: '1536619833750454322' },
    work: { title: '模板', version: 'V2.6' },
    file: { fileName: 'v26.json', bytes: 1450, sha256: SHA_V2 },
    inspection: {
      status: 'parsed',
      rootType: 'object',
      candidates: ['table_template_candidate'],
      indicators: ['script_field_indicator', 'non_whitelisted_external_link_indicator'],
      externalLinkAudit: {
        totalUrls: 1,
        whitelistedCount: 0,
        nonWhitelistedCount: 1,
        fileUriCount: 0,
        whitelistedHosts: [],
        nonWhitelistedHosts: [evilHost]
      }
    },
    fetchedAt: '2026-12-21T00:00:00Z'
  });

  const diff = diffManifestRecords(base, upgradedRisky);
  assert.equal(diff.sameContent, false);
  assert.equal(diff.bytesDelta, 450);
  assert.equal(diff.riskEscalated, true);
  assert.equal(diff.requiresReview, true);
  assert.deepEqual(diff.newHighRiskIndicators, ['non_whitelisted_external_link_indicator', 'script_field_indicator']);
  assert.deepEqual(diff.addedNonWhitelistedHosts, [evilHost]);
});

test('writeSidecar / readSidecar / scanManifestDir 支持 wx 防覆盖、SHA-256 秒级查重与按作品取最新版本', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'odysseia-v5-manifest-'));
  try {
    const asset1 = path.join(tmpDir, 'work_v1.json');
    const asset2 = path.join(tmpDir, 'work_v2.json');
    assert.equal(sidecarPathFor(asset1), asset1 + '.meta.json');

    const rec1 = buildManifestRecord({
      source: { guildId: '1134557553011998840', threadId: '1536619833750454322' },
      work: { title: '作品A', version: 'V1.0' },
      file: { fileName: 'work_v1.json', bytes: 512, sha256: SHA_V1 },
      inspection: { status: 'parsed', rootType: 'object', candidates: ['character_card_v2'], indicators: [] },
      fetchedAt: '2026-12-20T01:00:00Z'
    });
    const rec2 = buildManifestRecord({
      source: { guildId: '1134557553011998840', threadId: '1536619833750454322' },
      work: { title: '作品A', version: 'V2.0' },
      file: { fileName: 'work_v2.json', bytes: 640, sha256: SHA_V2 },
      inspection: { status: 'parsed', rootType: 'object', candidates: ['character_card_v2'], indicators: [] },
      fetchedAt: '2026-12-21T01:00:00Z'
    });

    const w1 = writeSidecar(asset1, rec1);
    assert.equal(w1.ok, true);
    assert.throws(() => writeSidecar(asset1, rec1), { code: 'EEXIST' });
    writeSidecar(asset2, rec2);

    const loaded = readSidecar(asset1);
    assert.equal(loaded.work.version, 'V1.0');

    const index = scanManifestDir(tmpDir);
    assert.equal(index.count, 2);
    assert.equal(index.findBySha256(SHA_V1)?.record?.work?.version, 'V1.0');
    assert.equal(index.findBySha256(SHA_V2)?.record?.work?.version, 'V2.0');
    assert.equal(index.findLatestForWork('1134557553011998840:1536619833750454322')?.record?.work?.version, 'V2.0');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});