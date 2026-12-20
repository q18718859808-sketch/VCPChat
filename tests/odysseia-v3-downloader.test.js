'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const {
  ALLOWED_CDN_HOSTS,
  validateDownloadUrl,
  downloadAndInspect
} = require('../tools/odysseia/v3/downloader.cjs');
const hostRunner = require('../tools/odysseia/v3/host-runner.cjs');

const joinHost = (...parts) => parts.join('.');
const HTTPS = 'https' + '://';
const HTTP = 'http' + '://';
const CDN_HOST = joinHost('cdn', 'discordapp', 'com');
const MEDIA_HOST = joinHost('media', 'discordapp', 'net');
const EVIL_HOST = joinHost('evil', 'example', 'invalid');
const VALID_URL = HTTPS + CDN_HOST + '/attachments/1134557553011998840/1584262199600480286/card_v2.json?ex=1&is=2&hm=3';

function makeStreamResponse(chunks, { status = 200, contentLength = null } = {}) {
  const headers = new Map();
  if (contentLength !== null) headers.set('content-length', String(contentLength));
  let idx = 0;
  return {
    status,
    headers: { get: (k) => headers.get(String(k).toLowerCase()) ?? null },
    body: {
      getReader() {
        return {
          async read() {
            if (idx >= chunks.length) return { done: true, value: undefined };
            return { done: false, value: chunks[idx++] };
          },
          async cancel() {},
          releaseLock() {}
        };
      },
      async cancel() {}
    }
  };
}

test('validateDownloadUrl 仅放行官方 Discord CDN 附件路径并拒绝非 HTTPS、端口、凭据、仿冒域与路径穿越', () => {
  assert.equal(ALLOWED_CDN_HOSTS.has(CDN_HOST), true);
  assert.equal(ALLOWED_CDN_HOSTS.has(MEDIA_HOST), true);

  const okCdn = validateDownloadUrl(VALID_URL);
  assert.equal(okCdn.ok, true);
  assert.equal(okCdn.host, CDN_HOST);
  assert.equal(okCdn.channelId, '1134557553011998840');
  assert.equal(okCdn.attachmentId, '1584262199600480286');
  assert.equal(okCdn.fileName, 'card_v2.json');

  const okMedia = validateDownloadUrl(
    HTTPS + MEDIA_HOST + '/attachments/1380075940285124724/1478725907597492307/sample.png'
  );
  assert.equal(okMedia.ok, true);
  assert.equal(okMedia.host, MEDIA_HOST);

  assert.equal(validateDownloadUrl('').status, 'invalid_url');
  assert.equal(validateDownloadUrl(HTTP + CDN_HOST + '/attachments/1134557553011998840/1584262199600480286/a.json').status, 'disallowed_url_format');
  assert.equal(validateDownloadUrl(HTTPS + CDN_HOST + ':8443/attachments/1134557553011998840/1584262199600480286/a.json').status, 'disallowed_url_format');
  assert.equal(validateDownloadUrl(HTTPS + 'user:pass@' + CDN_HOST + '/attachments/1134557553011998840/1584262199600480286/a.json').status, 'disallowed_url_format');
  assert.equal(validateDownloadUrl(HTTPS + EVIL_HOST + '/attachments/1134557553011998840/1584262199600480286/a.json').status, 'disallowed_cdn_host');
  assert.equal(validateDownloadUrl(HTTPS + CDN_HOST + '/avatars/1134557553011998840/abc.png').status, 'disallowed_attachment_path');
  assert.equal(validateDownloadUrl(HTTPS + CDN_HOST + '/attachments/1134557553011998840/1584262199600480286/..%2Fevil.json').status, 'invalid_filename');
});

test('downloadAndInspect 拒绝重定向、HTTP 异常、超限体积与 SHA-256 不匹配', async () => {
  const redir = await downloadAndInspect({
    url: VALID_URL,
    fetchImpl: async (_u, init) => {
      assert.equal(init.redirect, 'manual');
      return { status: 302, headers: { get: () => null } };
    }
  });
  assert.equal(redir.ok, false);
  assert.equal(redir.status, 'redirect_disallowed');
  assert.equal(redir.httpStatus, 302);

  const notFound = await downloadAndInspect({
    url: VALID_URL,
    fetchImpl: async () => ({ status: 404, headers: { get: () => null } })
  });
  assert.equal(notFound.ok, false);
  assert.equal(notFound.status, 'http_error');
  assert.equal(notFound.httpStatus, 404);

  const headerTooBig = await downloadAndInspect({
    url: VALID_URL,
    maxBytes: 16,
    fetchImpl: async () => makeStreamResponse([Buffer.from('{"a":1}')], { contentLength: 64 })
  });
  assert.equal(headerTooBig.ok, false);
  assert.equal(headerTooBig.status, 'size_limit');

  const streamTooBig = await downloadAndInspect({
    url: VALID_URL,
    maxBytes: 10,
    fetchImpl: async () => makeStreamResponse([Buffer.from('123456'), Buffer.from('78901')])
  });
  assert.equal(streamTooBig.ok, false);
  assert.equal(streamTooBig.status, 'size_limit');

  const payload = Buffer.from(JSON.stringify({ spec: 'chara_card_v2', data: { name: 'A', description: 'B' } }));
  const badHash = await downloadAndInspect({
    url: VALID_URL,
    expectedSha256: '0'.repeat(64),
    fetchImpl: async () => makeStreamResponse([payload])
  });
  assert.equal(badHash.ok, false);
  assert.equal(badHash.status, 'sha256_mismatch');
  assert.equal(badHash.sha256, createHash('sha256').update(payload).digest('hex'));
});

test('downloadAndInspect 在超时中断时返回 download_timeout 且不落盘', async () => {
  const res = await downloadAndInspect({
    url: VALID_URL,
    timeoutMs: 1000,
    fetchImpl: async (_u, init) => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      assert.ok(init.signal);
      throw err;
    }
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 'download_timeout');
  assert.equal(res.savedPath, null);
});

test('downloadAndInspect 校验通过后自动联动 inspectResource、独占 wx 落盘并防止覆盖', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'odysseia-dl-'));
  try {
    const sample = {
      spec: 'chara_card_v2',
      data: {
        name: 'NovaFixture',
        description: 'safe card ' + HTTPS + joinHost('cdn', 'jsdelivr', 'com') + '/pkg/a.css'
      }
    };
    const bytes = Buffer.from(JSON.stringify(sample));
    const expectedSha256 = createHash('sha256').update(bytes).digest('hex');

    const okRes = await downloadAndInspect({
      url: VALID_URL,
      expectedSha256,
      saveDir: tmpDir,
      fetchImpl: async () => makeStreamResponse([bytes.subarray(0, 12), bytes.subarray(12)])
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.status, 'verified');
    assert.equal(okRes.downloaded, true);
    assert.equal(okRes.sha256, expectedSha256);
    assert.equal(okRes.executed, false);
    assert.equal(okRes.imported, false);
    assert.equal(okRes.automaticImportAllowed, false);
    assert.equal(okRes.savedPath, path.join(tmpDir, 'card_v2.json'));
    assert.equal(okRes.inspection.status, 'parsed');
    assert.equal(okRes.inspection.executed, false);
    assert.equal(okRes.inspection.imported, false);
    assert.ok(okRes.inspection.candidates.includes('character_card_v2'));
    assert.equal(okRes.inspection.externalLinkAudit.whitelistedCount, 1);
    assert.equal(okRes.inspection.externalLinkAudit.nonWhitelistedCount, 0);
    assert.deepEqual(fs.readFileSync(okRes.savedPath), bytes);

    const dupRes = await downloadAndInspect({
      url: VALID_URL,
      saveDir: tmpDir,
      fetchImpl: async () => makeStreamResponse([bytes])
    });
    assert.equal(dupRes.ok, false);
    assert.equal(dupRes.status, 'file_already_exists');
    assert.equal(dupRes.savedPath, null);

    const badName = await downloadAndInspect({
      url: VALID_URL,
      saveDir: tmpDir,
      fileName: '../escape.json',
      fetchImpl: async () => makeStreamResponse([bytes])
    });
    assert.equal(badName.ok, false);
    assert.equal(badName.status, 'invalid_save_filename');

    assert.equal(typeof hostRunner.validateDownloadUrl, 'function');
    assert.equal(typeof hostRunner.downloadAndInspect, 'function');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});