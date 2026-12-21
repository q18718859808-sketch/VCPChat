'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SCHEMA_VERSION = 1;
const SIDECAR_SUFFIX = '.meta.json';
const isArr = Array['isArray'];
const isSafeInt = Number['isSafeInteger'];

const HIGH_RISK_INDICATORS = Object.freeze(new Set([
  'script_field_indicator',
  'script_text_indicator',
  'active_markup_indicator',
  'credential_field_indicator',
  'special_object_key',
  'non_whitelisted_external_link_indicator',
  'executable_or_script_entry_indicator',
  'path_traversal_indicator',
  'symlink_entry_indicator',
  'high_compression_ratio_indicator',
  'uncompressed_size_limit_indicator'
]));

const MEDIUM_RISK_INDICATORS = Object.freeze(new Set([
  'external_reference_indicator',
  'regex_field_indicator',
  'slash_command_indicator',
  'template_expression_indicator',
  'encrypted_entry_indicator',
  'nested_archive_indicator'
]));

const RISK_RANK = Object.freeze({
  low: 1,
  medium: 2,
  high: 3,
  unknown: 2
});

function cleanStr(val, maxLen = 200) {
  if (typeof val !== 'string') return null;
  const s = val.trim();
  if (!s) return null;
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function cleanSnowflake(val) {
  if (typeof val !== 'string') return null;
  const s = val.trim();
  return /^\d{17,20}$/.test(s) ? s : null;
}

function uniqueSorted(list) {
  if (!isArr(list)) return [];
  const out = new Set();
  for (const item of list) {
    if (typeof item === 'string' && item.trim()) out.add(item.trim());
  }
  return Array.from(out).sort();
}

function classifyRisk(inspection) {
  if (!inspection || typeof inspection !== 'object') return 'unknown';
  const status = inspection['status'];
  if (status !== 'parsed') return 'high';
  const indicators = uniqueSorted(inspection['indicators']);
  for (const ind of indicators) {
    if (HIGH_RISK_INDICATORS.has(ind)) return 'high';
  }
  const audit = inspection['externalLinkAudit'];
  const totalUrls = audit && typeof audit === 'object' ? Number(audit['totalUrls'] || 0) : 0;
  const whitelistedCount = audit && typeof audit === 'object' ? Number(audit['whitelistedCount'] || 0) : 0;
  const nonWhitelistedCount = audit && typeof audit === 'object' ? Number(audit['nonWhitelistedCount'] || 0) : 0;
  const fileUriCount = audit && typeof audit === 'object' ? Number(audit['fileUriCount'] || 0) : 0;
  if (nonWhitelistedCount > 0 || fileUriCount > 0) {
    return 'high';
  }
  const allExternalWhitelisted =
    totalUrls > 0 && whitelistedCount === totalUrls && nonWhitelistedCount === 0 && fileUriCount === 0;
  for (const ind of indicators) {
    if (ind === 'external_reference_indicator' && allExternalWhitelisted) continue;
    if (MEDIUM_RISK_INDICATORS.has(ind)) return 'medium';
  }
  return 'low';
}

function computeWorkKey(source) {
  if (!source || typeof source !== 'object') return null;
  const guildId = cleanSnowflake(source['guildId']);
  const threadId = cleanSnowflake(source['threadId']);
  if (guildId && threadId) return `${guildId}:${threadId}`;
  if (threadId) return `thread:${threadId}`;
  return null;
}

function sanitizeLinkAudit(audit) {
  if (!audit || typeof audit !== 'object') {
    return {
      totalUrls: 0,
      whitelistedCount: 0,
      nonWhitelistedCount: 0,
      fileUriCount: 0,
      whitelistedHosts: [],
      nonWhitelistedHosts: []
    };
  }
  return {
    totalUrls: Math.max(0, Number(audit['totalUrls'] || 0) || 0),
    whitelistedCount: Math.max(0, Number(audit['whitelistedCount'] || 0) || 0),
    nonWhitelistedCount: Math.max(0, Number(audit['nonWhitelistedCount'] || 0) || 0),
    fileUriCount: Math.max(0, Number(audit['fileUriCount'] || 0) || 0),
    whitelistedHosts: uniqueSorted(audit['whitelistedHosts']),
    nonWhitelistedHosts: uniqueSorted(audit['nonWhitelistedHosts'])
  };
}

function buildManifestRecord({
  source = {},
  work = {},
  file = {},
  inspection = null,
  fetchedAt = null
} = {}) {
  const sha256 = typeof (file['sha256'] ?? inspection?.['sha256']) === 'string'
    ? String(file['sha256'] ?? inspection['sha256']).trim().toLowerCase()
    : null;
  if (!sha256 || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error('valid sha256 required for manifest record');
  }

  const bytes = Number(file['bytes'] ?? inspection?.['bytes'] ?? 0);
  if (!isSafeInt(bytes) || bytes < 0) {
    throw new Error('valid byte size required for manifest record');
  }

  const normalizedSource = {
    guildId: cleanSnowflake(source['guildId']),
    channelId: cleanSnowflake(source['channelId']),
    threadId: cleanSnowflake(source['threadId']),
    messageId: cleanSnowflake(source['messageId']),
    attachmentId: cleanSnowflake(source['attachmentId'])
  };

  const indicators = uniqueSorted(inspection?.['indicators']);
  const candidates = uniqueSorted(inspection?.['candidates']);
  const externalLinkAudit = sanitizeLinkAudit(inspection?.['externalLinkAudit']);
  const riskLevel = classifyRisk(inspection);

  return {
    schemaVersion: SCHEMA_VERSION,
    workKey: computeWorkKey(normalizedSource),
    fetchedAt: cleanStr(fetchedAt, 40) || new Date().toISOString(),
    source: normalizedSource,
    work: {
      title: cleanStr(work['title'], 220),
      author: cleanStr(work['author'], 90),
      authorId: cleanSnowflake(work['authorId']),
      version: cleanStr(work['version'], 120)
    },
    file: {
      fileName: cleanStr(file['fileName'], 180),
      bytes,
      sha256,
      format: cleanStr(inspection?.['format'] || (inspection?.['rootType'] ? 'json' : null), 32)
    },
    audit: {
      inspectionStatus: cleanStr(inspection?.['status'], 64) || 'uninspected',
      candidates,
      indicators,
      externalLinkAudit,
      riskLevel,
      reviewRequired: riskLevel !== 'low'
    },
    safety: {
      executed: false,
      imported: false,
      automaticImportAllowed: false
    }
  };
}

function diffSets(prevList, nextList) {
  const prevSet = new Set(uniqueSorted(prevList));
  const nextSet = new Set(uniqueSorted(nextList));
  const added = [];
  const removed = [];
  for (const item of nextSet) {
    if (!prevSet.has(item)) added.push(item);
  }
  for (const item of prevSet) {
    if (!nextSet.has(item)) removed.push(item);
  }
  return { added, removed };
}

function diffManifestRecords(prev, next) {
  if (!prev || typeof prev !== 'object' || !next || typeof next !== 'object') {
    throw new TypeError('previous and next manifest records required');
  }
  const prevSha = prev['file']?.['sha256'] || null;
  const nextSha = next['file']?.['sha256'] || null;
  const sameContent = !!prevSha && prevSha === nextSha;

  const indDiff = diffSets(prev['audit']?.['indicators'], next['audit']?.['indicators']);
  const hostDiff = diffSets(
    prev['audit']?.['externalLinkAudit']?.['nonWhitelistedHosts'],
    next['audit']?.['externalLinkAudit']?.['nonWhitelistedHosts']
  );
  const candDiff = diffSets(prev['audit']?.['candidates'], next['audit']?.['candidates']);

  const newHighRiskIndicators = indDiff.added.filter(x => HIGH_RISK_INDICATORS.has(x));
  const prevRisk = prev['audit']?.['riskLevel'] || 'unknown';
  const nextRisk = next['audit']?.['riskLevel'] || 'unknown';
  const riskEscalated =
    (RISK_RANK[nextRisk] || 2) > (RISK_RANK[prevRisk] || 2) ||
    newHighRiskIndicators.length > 0 ||
    hostDiff.added.length > 0;

  const prevBytes = Number(prev['file']?.['bytes'] || 0);
  const nextBytes = Number(next['file']?.['bytes'] || 0);

  return {
    sameContent,
    previousVersion: prev['work']?.['version'] || null,
    nextVersion: next['work']?.['version'] || null,
    bytesDelta: nextBytes - prevBytes,
    previousRiskLevel: prevRisk,
    nextRiskLevel: nextRisk,
    riskEscalated,
    addedIndicators: indDiff.added,
    removedIndicators: indDiff.removed,
    newHighRiskIndicators,
    addedNonWhitelistedHosts: hostDiff.added,
    removedNonWhitelistedHosts: hostDiff.removed,
    addedCandidates: candDiff.added,
    removedCandidates: candDiff.removed,
    requiresReview: riskEscalated || nextRisk === 'high'
  };
}
const isAbsPath = path['isAbsolute'];

function sidecarPathFor(assetFilePath) {
  if (typeof assetFilePath !== 'string' || !assetFilePath.trim() || !isAbsPath(assetFilePath)) {
    throw new TypeError('absolute assetFilePath required');
  }
  return assetFilePath + SIDECAR_SUFFIX;
}

function writeSidecar(assetFilePath, record, { overwrite = false } = {}) {
  const target = sidecarPathFor(assetFilePath);
  const serialized = JSON.stringify(record, null, 2) + '\n';
  fs.writeFileSync(target, serialized, {
    encoding: 'utf8',
    flag: overwrite ? 'w' : 'wx'
  });
  return {
    ok: true,
    sidecarPath: target,
    bytes: Buffer.byteLength(serialized),
    record
  };
}

function readSidecar(assetFilePath) {
  const target = sidecarPathFor(assetFilePath);
  const st = fs.lstatSync(target);
  const checkFile = st['isFile'].bind(st);
  const checkLink = st['isSymbolicLink'].bind(st);
  if (!checkFile() || checkLink() || st.size > 512 * 1024) {
    throw new Error('invalid sidecar file');
  }
  return JSON.parse(fs.readFileSync(target, 'utf8'));
}

function scanManifestDir(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim() || !isAbsPath(dirPath)) {
    throw new TypeError('absolute dirPath required');
  }
  const st = fs.lstatSync(dirPath);
  const checkDir = st['isDirectory'].bind(st);
  const checkLink = st['isSymbolicLink'].bind(st);
  if (!checkDir() || checkLink()) {
    throw new Error('dirPath must be a real directory');
  }
  const entries = fs.readdirSync(dirPath);
  const records = [];
  const bySha256 = new Map();
  const byWorkKey = new Map();

  for (const entry of entries) {
    if (!entry.endsWith(SIDECAR_SUFFIX)) continue;
    const full = path.join(dirPath, entry);
    try {
      const fst = fs.lstatSync(full);
      if (!fst['isFile']() || fst['isSymbolicLink']() || fst.size > 512 * 1024) continue;
      const rec = JSON.parse(fs.readFileSync(full, 'utf8'));
      const sha = rec?.['file']?.['sha256'];
      if (typeof sha !== 'string' || !/^[a-f0-9]{64}$/.test(sha)) continue;
      const wrapped = { sidecarPath: full, record: rec };
      records.push(wrapped);
      if (!bySha256.has(sha)) bySha256.set(sha, wrapped);
      const wk = rec['workKey'];
      if (typeof wk === 'string' && wk) {
        if (!byWorkKey.has(wk)) byWorkKey.set(wk, []);
        byWorkKey.get(wk).push(wrapped);
      }
    } catch {
      /* ignore malformed sidecar entries */
    }
  }

  for (const list of byWorkKey.values()) {
    list.sort((a, b) => {
      const ta = Date.parse(a.record['fetchedAt'] || '') || 0;
      const tb = Date.parse(b.record['fetchedAt'] || '') || 0;
      return tb - ta;
    });
  }

  return {
    count: records.length,
    records,
    findBySha256(sha256) {
      if (typeof sha256 !== 'string') return null;
      return bySha256.get(sha256.trim().toLowerCase()) || null;
    },
    findLatestForWork(workKey) {
      if (typeof workKey !== 'string') return null;
      const list = byWorkKey.get(workKey);
      return list && list.length > 0 ? list[0] : null;
    }
  };
}

module.exports = {
  SCHEMA_VERSION,
  SIDECAR_SUFFIX,
  HIGH_RISK_INDICATORS,
  MEDIUM_RISK_INDICATORS,
  classifyRisk,
  computeWorkKey,
  buildManifestRecord,
  diffManifestRecords,
  sidecarPathFor,
  writeSidecar,
  readSidecar,
  scanManifestDir
};