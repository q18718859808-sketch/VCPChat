'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { inspectResource, ARCHIVE_LIMITS } = require('./static-assets.cjs');

const ALLOWED_CDN_HOSTS = Object.freeze(new Set([
  'cdn.discordapp.com',
  'media.discordapp.net'
]));

const DEFAULT_MAX_BYTES = ARCHIVE_LIMITS.bytes; // 32 MiB
const DEFAULT_TIMEOUT_MS = 30000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 120000;

const ATTACHMENT_PATH_RE = /^\/attachments\/(\d{17,20})\/(\d{17,20})\/([^/\\?#]+)$/;
const SAFE_FILENAME_RE = /^[A-Za-z0-9._\-\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af()[\] ]{1,180}$/;

function fail(status, extra = {}) {
  return {
    ok: false,
    status,
    downloaded: false,
    savedPath: null,
    executed: false,
    imported: false,
    automaticImportAllowed: false,
    ...extra
  };
}

function validateDownloadUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.length > 2048) {
    return { ok: false, status: 'invalid_url' };
  }
  let u;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    return { ok: false, status: 'invalid_url' };
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port || u.hash) {
    return { ok: false, status: 'disallowed_url_format' };
  }
  const host = u.hostname.toLowerCase();
  if (!ALLOWED_CDN_HOSTS.has(host)) {
    return { ok: false, status: 'disallowed_cdn_host' };
  }
  const m = ATTACHMENT_PATH_RE.exec(u.pathname);
  if (!m) {
    return { ok: false, status: 'disallowed_attachment_path' };
  }
  let decodedName;
  try {
    decodedName = decodeURIComponent(m[3]);
  } catch {
    return { ok: false, status: 'invalid_filename' };
  }
  if (!decodedName || decodedName === '.' || decodedName === '..' ||
      decodedName.includes('/') || decodedName.includes('\\') ||
      decodedName.includes('\u0000') || decodedName.length > 180) {
    return { ok: false, status: 'invalid_filename' };
  }
  return {
    ok: true,
    host,
    channelId: m[1],
    attachmentId: m[2],
    fileName: decodedName
  };
}

function assertSaveDir(saveDir) {
  if (typeof saveDir !== 'string' || !saveDir || !path.isAbsolute(saveDir)) {
    return { ok: false, status: 'invalid_save_dir' };
  }
  let st;
  try {
    st = fs.lstatSync(saveDir);
  } catch {
    return { ok: false, status: 'save_dir_not_found' };
  }
  if (!st.isDirectory() || st.isSymbolicLink()) {
    return { ok: false, status: 'invalid_save_dir' };
  }
  return { ok: true };
}

function sanitizeSaveName(name) {
  if (typeof name !== 'string') return null;
  const trimmed = name.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' ||
      trimmed.includes('/') || trimmed.includes('\\') ||
      trimmed.includes('\u0000') || trimmed.includes('..') ||
      !SAFE_FILENAME_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

async function readBoundedBytes(response, maxBytes) {
  const lenHeader = response.headers?.get?.('content-length');
  if (lenHeader !== null && lenHeader !== undefined && String(lenHeader).trim() !== '') {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try { await response.body?.cancel?.(); } catch { /* ignore cancel error */ }
      return { ok: false, status: 'size_limit', bytes: declared };
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.byteLength) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* ignore cancel error */ }
          return { ok: false, status: 'size_limit', bytes: total };
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    } finally {
      try { reader.releaseLock?.(); } catch { /* ignore lock error */ }
    }
    return { ok: true, buffer: Buffer.concat(chunks, total) };
  }

  if (typeof response.arrayBuffer === 'function') {
    const ab = await response.arrayBuffer();
    const buf = Buffer.from(ab);
    if (buf.byteLength > maxBytes) {
      return { ok: false, status: 'size_limit', bytes: buf.byteLength };
    }
    return { ok: true, buffer: buf };
  }

  return { ok: false, status: 'unsupported_response_body' };
}

async function downloadAndInspect({
  url,
  maxBytes = DEFAULT_MAX_BYTES,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  expectedSha256 = null,
  saveDir = null,
  fileName = null,
  fetchImpl = globalThis.fetch
} = {}) {
  if (typeof fetchImpl !== 'function') {
    return fail('fetch_unavailable');
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > DEFAULT_MAX_BYTES) {
    return fail('invalid_max_bytes');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    return fail('invalid_timeout');
  }
  if (expectedSha256 !== null && expectedSha256 !== undefined) {
    if (typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(expectedSha256)) {
      return fail('invalid_expected_sha256');
    }
  }

  const parsed = validateDownloadUrl(url);
  if (!parsed.ok) {
    return fail(parsed.status);
  }

  let targetFile = null;
  if (saveDir !== null && saveDir !== undefined) {
    const dirCheck = assertSaveDir(saveDir);
    if (!dirCheck.ok) return fail(dirCheck.status);
    const safeName = sanitizeSaveName(fileName ?? parsed.fileName);
    if (!safeName) return fail('invalid_save_filename');
    targetFile = path.join(saveDir, safeName);
    if (path.dirname(targetFile) !== path.resolve(saveDir)) {
      return fail('invalid_save_filename');
    }
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let response;
  try {
    response = await fetchImpl(url.trim(), {
      method: 'GET',
      redirect: 'manual',
      signal: ac.signal
    });
  } catch (err) {
    clearTimeout(timer);
    return fail(err && err.name === 'AbortError' ? 'download_timeout' : 'network_error');
  }

  try {
    const statusCode = Number(response?.status || 0);
    if (statusCode >= 300 && statusCode < 400) {
      return fail('redirect_disallowed', { httpStatus: statusCode });
    }
    if (statusCode !== 200) {
      return fail('http_error', { httpStatus: statusCode });
    }

    const bodyRes = await readBoundedBytes(response, maxBytes);
    if (!bodyRes.ok) {
      return fail(bodyRes.status, { bytes: bodyRes.bytes || 0, httpStatus: statusCode });
    }
    const bytes = bodyRes.buffer;
    if (!bytes.byteLength) {
      return fail('empty_download', { bytes: 0, httpStatus: statusCode });
    }

    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (expectedSha256 && sha256 !== expectedSha256.toLowerCase()) {
      return fail('sha256_mismatch', { bytes: bytes.byteLength, sha256, httpStatus: statusCode });
    }

    const inspection = inspectResource(bytes);
    let savedPath = null;
    if (targetFile) {
      try {
        fs.writeFileSync(targetFile, bytes, { flag: 'wx' });
        savedPath = targetFile;
      } catch (err) {
        return fail(err && err.code === 'EEXIST' ? 'file_already_exists' : 'save_failed', {
          bytes: bytes.byteLength,
          sha256,
          httpStatus: statusCode,
          inspection
        });
      }
    }

    return {
      ok: true,
      status: 'verified',
      downloaded: true,
      httpStatus: statusCode,
      host: parsed.host,
      channelId: parsed.channelId,
      attachmentId: parsed.attachmentId,
      bytes: bytes.byteLength,
      sha256,
      savedPath,
      inspection,
      executed: false,
      imported: false,
      automaticImportAllowed: false
    };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  ALLOWED_CDN_HOSTS,
  DEFAULT_MAX_BYTES,
  DEFAULT_TIMEOUT_MS,
  validateDownloadUrl,
  downloadAndInspect
};