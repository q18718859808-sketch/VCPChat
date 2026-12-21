'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const {
  DEFAULT_MAX_BYTES,
  DEFAULT_TIMEOUT_MS,
  validateDownloadUrl
} = require('../v3/downloader.cjs');
const { inspectResource } = require('../v3/static-assets.cjs');
const {
  computeWorkKey,
  buildManifestRecord,
  diffManifestRecords,
  writeSidecar,
  scanManifestDir
} = require('../v5/manifest.cjs');

const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 120000;
const SAFE_FILENAME_RE = /^[A-Za-z0-9._\-\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af()[\] ]{1,180}$/;

const isAbsPath = path['isAbsolute'];
const isSafeInt = Number['isSafeInteger'];
const isFiniteNum = Number['isFinite'];
const getNow = () => Date['now']();

function failResult(stage, status, extra = {}) {
  return {
    ok: false,
    stage,
    status,
    deduplicated: false,
    networkRequests: 0,
    savedPath: null,
    sidecarPath: null,
    download: null,
    manifest: null,
    diff: null,
    executed: false,
    imported: false,
    automaticImportAllowed: false,
    ...extra
  };
}

function assertSaveDir(saveDir) {
  if (typeof saveDir !== 'string' || !saveDir.trim() || !isAbsPath(saveDir)) {
    return { ok: false, status: 'invalid_save_dir' };
  }
  let st;
  try {
    st = fs.lstatSync(saveDir);
  } catch {
    return { ok: false, status: 'save_dir_not_found' };
  }
  const checkDir = st['isDirectory'].bind(st);
  const checkLink = st['isSymbolicLink'].bind(st);
  if (!checkDir() || checkLink()) {
    return { ok: false, status: 'invalid_save_dir' };
  }
  return { ok: true };
}

function sanitizeSaveName(rawName) {
  if (typeof rawName !== 'string') return null;
  const trimmed = rawName.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' ||
      trimmed.includes('/') || trimmed.includes('\\') ||
      trimmed.includes('\u0000') || trimmed.includes('..') ||
      !SAFE_FILENAME_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

async function readBoundedBytes(response, maxBytes) {
  const lenHeader = response?.headers?.get?.('content-length');
  if (lenHeader !== null && lenHeader !== undefined && String(lenHeader).trim() !== '') {
    const declared = Number(lenHeader);
    if (isFiniteNum(declared) && declared > maxBytes) {
      try { await response.body?.cancel?.(); } catch { /* ignore */ }
      return { ok: false, status: 'size_limit', bytes: declared };
    }
  }

  if (response?.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const readChunk = reader['read'].bind(reader);
    const chunks = [];
    let byteCount = 0;
    try {
      while (true) {
        const step = await readChunk();
        if (step.done) break;
        const val = step.value;
        if (!val || !val.byteLength) continue;
        byteCount += val.byteLength;
        if (byteCount > maxBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          return { ok: false, status: 'size_limit', bytes: byteCount };
        }
        chunks.push(Buffer.from(val.buffer, val.byteOffset, val.byteLength));
      }
    } finally {
      try { reader.releaseLock?.(); } catch { /* ignore */ }
    }
    return { ok: true, buffer: Buffer.concat(chunks, byteCount) };
  }

  if (typeof response?.arrayBuffer === 'function') {
    const ab = await response.arrayBuffer();
    const buf = Buffer.from(ab);
    if (buf.byteLength > maxBytes) {
      return { ok: false, status: 'size_limit', bytes: buf.byteLength };
    }
    return { ok: true, buffer: buf };
  }

  return { ok: false, status: 'unsupported_response_body', bytes: 0 };
}

async function downloadAuditAndPersistSinglePass({
  url,
  source = {},
  work = {},
  saveDir = null,
  fileName = null,
  expectedSha256 = null,
  maxBytes = DEFAULT_MAX_BYTES,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  blockOnRiskEscalation = true,
  writeManifest = true,
  clock = getNow
} = {}) {
  const now = () => Number(clock());
  const timings = {};

  if (typeof fetchImpl !== 'function') {
    return failResult('download', 'fetch_unavailable', { timings });
  }
  if (!isSafeInt(maxBytes) || maxBytes < 1 || maxBytes > DEFAULT_MAX_BYTES) {
    return failResult('download', 'invalid_max_bytes', { timings });
  }
  if (!isSafeInt(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    return failResult('download', 'invalid_timeout', { timings });
  }
  if (expectedSha256 !== null && expectedSha256 !== undefined) {
    if (typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(expectedSha256.trim())) {
      return failResult('download', 'invalid_expected_sha256', { timings });
    }
  }

  const parsed = validateDownloadUrl(url);
  if (!parsed.ok) {
    return failResult('download', parsed.status, { timings });
  }

  let resolvedFileName = sanitizeSaveName(fileName ?? parsed.fileName);
  if (!resolvedFileName) {
    return failResult('download', 'invalid_save_filename', { timings });
  }

  let targetFile = null;
  let existingIndex = null;
  if (saveDir !== null && saveDir !== undefined) {
    const dirCheck = assertSaveDir(saveDir);
    if (!dirCheck.ok) {
      return failResult('manifest', dirCheck.status, { timings });
    }
    targetFile = path.join(saveDir, resolvedFileName);
    if (path.dirname(targetFile) !== path.resolve(saveDir)) {
      return failResult('manifest', 'invalid_save_filename', { timings });
    }

    const tIdx0 = now();
    existingIndex = scanManifestDir(saveDir);
    timings.indexMs = Math.max(0, Math.round(now() - tIdx0));

    if (expectedSha256) {
      const preHit = existingIndex.findBySha256(expectedSha256);
      if (preHit) {
        return {
          ok: true,
          stage: 'manifest',
          status: 'deduplicated_by_sha256',
          deduplicated: true,
          networkRequests: 0,
          existingSidecarPath: preHit.sidecarPath,
          savedPath: null,
          sidecarPath: preHit.sidecarPath,
          download: null,
          manifest: preHit.record,
          diff: null,
          executed: false,
          imported: false,
          automaticImportAllowed: false,
          timings
        };
      }
    }
  }

  const tDl0 = now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let response;
  let networkRequests = 0;
  try {
    networkRequests = 1;
    response = await fetchImpl(url.trim(), {
      method: 'GET',
      redirect: 'manual',
      signal: ac.signal
    });
  } catch (err) {
    clearTimeout(timer);
    timings.downloadMs = Math.max(0, Math.round(now() - tDl0));
    const errName = err ? err['name'] : '';
    return failResult('download', errName === 'AbortError' ? 'download_timeout' : 'network_error', {
      networkRequests,
      timings
    });
  }

  let bytes;
  let statusCode;
  try {
    statusCode = Number(response?.status || 0);
    if (statusCode >= 300 && statusCode < 400) {
      timings.downloadMs = Math.max(0, Math.round(now() - tDl0));
      return failResult('download', 'redirect_disallowed', {
        networkRequests,
        download: { ok: false, status: 'redirect_disallowed', httpStatus: statusCode },
        timings
      });
    }
    if (statusCode !== 200) {
      timings.downloadMs = Math.max(0, Math.round(now() - tDl0));
      return failResult('download', 'http_error', {
        networkRequests,
        download: { ok: false, status: 'http_error', httpStatus: statusCode },
        timings
      });
    }

    const bodyRes = await readBoundedBytes(response, maxBytes);
    timings.downloadMs = Math.max(0, Math.round(now() - tDl0));
    if (!bodyRes.ok) {
      return failResult('download', bodyRes.status, {
        networkRequests,
        download: { ok: false, status: bodyRes.status, bytes: bodyRes.bytes || 0, httpStatus: statusCode },
        timings
      });
    }
    bytes = bodyRes.buffer;
  } finally {
    clearTimeout(timer);
  }

  if (!bytes || !bytes.byteLength) {
    return failResult('download', 'empty_download', {
      networkRequests,
      download: { ok: false, status: 'empty_download', bytes: 0, httpStatus: statusCode },
      timings
    });
  }

  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (expectedSha256 && sha256 !== expectedSha256.trim().toLowerCase()) {
    return failResult('download', 'sha256_mismatch', {
      networkRequests,
      download: { ok: false, status: 'sha256_mismatch', bytes: bytes.byteLength, sha256, httpStatus: statusCode },
      timings
    });
  }

  if (existingIndex) {
    const shaHit = existingIndex.findBySha256(sha256);
    if (shaHit) {
      return {
        ok: true,
        stage: 'manifest',
        status: 'deduplicated_by_sha256',
        deduplicated: true,
        networkRequests,
        existingSidecarPath: shaHit.sidecarPath,
        savedPath: null,
        sidecarPath: shaHit.sidecarPath,
        download: {
          ok: true,
          status: 'verified',
          downloaded: true,
          httpStatus: statusCode,
          host: parsed.host,
          channelId: parsed.channelId,
          attachmentId: parsed.attachmentId,
          bytes: bytes.byteLength,
          sha256
        },
        manifest: shaHit.record,
        diff: null,
        executed: false,
        imported: false,
        automaticImportAllowed: false,
        timings
      };
    }
  }

  const tAudit0 = now();
  const inspection = inspectResource(bytes);
  const resolvedSource = {
    ...source,
    channelId: source['channelId'] || parsed.channelId || null,
    attachmentId: source['attachmentId'] || parsed.attachmentId || null
  };
  const record = buildManifestRecord({
    source: resolvedSource,
    work,
    file: {
      fileName: resolvedFileName,
      bytes: bytes.byteLength,
      sha256
    },
    inspection,
    fetchedAt: new Date(now()).toISOString()
  });

  let diff = null;
  const workKey = computeWorkKey(resolvedSource);
  if (existingIndex && workKey) {
    const prev = existingIndex.findLatestForWork(workKey);
    if (prev) {
      diff = diffManifestRecords(prev.record, record);
    }
  }
  timings.auditMs = Math.max(0, Math.round(now() - tAudit0));

  const downloadSummary = {
    ok: true,
    status: 'verified',
    downloaded: true,
    httpStatus: statusCode,
    host: parsed['host'],
    channelId: parsed.channelId,
    attachmentId: parsed.attachmentId,
    bytes: bytes.byteLength,
    sha256,
    inspection,
    executed: false,
    imported: false,
    automaticImportAllowed: false
  };

  if (blockOnRiskEscalation && diff && diff.riskEscalated) {
    return failResult('audit', 'risk_escalated_blocked', {
      networkRequests,
      download: downloadSummary,
      manifest: record,
      diff,
      timings
    });
  }

  let savedPath = null;
  let sidecarPath = null;
  if (targetFile) {
    const tPersist0 = now();
    try {
      fs.writeFileSync(targetFile, bytes, { flag: 'wx' });
      savedPath = targetFile;
    } catch (err) {
      timings.persistMs = Math.max(0, Math.round(now() - tPersist0));
      const errCode = err ? err['code'] : null;
      return failResult('manifest', errCode === 'EEXIST' ? 'file_already_exists' : 'save_failed', {
        networkRequests,
        download: downloadSummary,
        manifest: record,
        diff,
        timings
      });
    }

    if (writeManifest) {
      try {
        const sc = writeSidecar(targetFile, record, { overwrite: false });
        sidecarPath = sc.sidecarPath;
      } catch (err) {
        try { fs.unlinkSync(targetFile); } catch { /* ignore rollback error */ }
        timings.persistMs = Math.max(0, Math.round(now() - tPersist0));
        const errCode = err ? err['code'] : null;
        return failResult('manifest', errCode === 'EEXIST' ? 'sidecar_already_exists' : 'sidecar_write_failed', {
          networkRequests,
          download: downloadSummary,
          manifest: record,
          diff,
          timings
        });
      }
    }
    timings.persistMs = Math.max(0, Math.round(now() - tPersist0));
  }

  return {
    ok: true,
    stage: 'manifest',
    status: record.audit.riskLevel === 'high' ? 'verified_high_risk' : 'verified',
    deduplicated: false,
    networkRequests,
    savedPath,
    sidecarPath,
    download: { ...downloadSummary, savedPath },
    manifest: record,
    diff,
    executed: false,
    imported: false,
    automaticImportAllowed: false,
    timings
  };
}

module.exports = {
  assertSaveDir,
  sanitizeSaveName,
  downloadAuditAndPersistSinglePass
};