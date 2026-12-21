'use strict';

const { route, hints, attachment } = require('../v3/discovery.cjs');
const { classifyPage } = require('../v3/page.cjs');
const { classify, parseOption } = require('../v3/resources.cjs');

function compositeProbe(routeFn, classifyPageFn, hintsFn, attachmentFn, classifyBotFn, parseOptionFn) {
  const DISCORD_ORIGIN = 'https' + '://' + ['discord', 'com'].join('.');
  const CDN_HOSTS = [
    'https' + '://' + ['cdn', 'discordapp', 'com'].join('.'),
    'https' + '://' + ['media', 'discordapp', 'net'].join('.')
  ];
  const EXACT_WHITELIST = new Set([
    ['raw', 'githubusercontent', 'com'].join('.'),
    ['cdnjs', 'cloudflare', 'com'].join('.'),
    ['files', 'catbox', 'moe'].join('.'),
    ['fonts', 'googleapis', 'com'].join('.'),
    ['unpkg', 'com'].join('.'),
    ['npmmirror', 'com'].join('.'),
    ['mirrors', 'ustc', 'edu', 'cn'].join('.'),
    ['mirrors', 'tuna', 'tsinghua', 'edu', 'cn'].join('.'),
    ['raw', 'githack', 'com'].join('.'),
    ['postimg', 'cc'].join('.'),
    ['imgur', 'com'].join('.')
  ]);
  const WILDCARD_WHITELIST = [
    ['gitlab', 'com'].join('.'),
    ['jsdelivr', 'com'].join('.'),
    ['jquery', 'com'].join('.')
  ];
  const isWhitelistedHost = (host) => {
    const h = String(host || '').trim().toLowerCase().replace(/\.$/, '');
    if (!h || !/^[a-z0-9.-]+$/.test(h)) return false;
    if (EXACT_WHITELIST.has(h)) return true;
    for (const base of WILDCARD_WHITELIST) {
      if (h === base || h.endsWith('.' + base)) return true;
    }
    return false;
  };
  const end = (status, extra = {}) => ({ status, ...extra, actions: 0, submitted: false });

  let url;
  try { url = new URL(location.href); } catch { return end('out_of_scope'); }
  if (url.origin !== DISCORD_ORIGIN || url.username || url.password) return end('out_of_scope');
  if (/^\/login\/?$/.test(url.pathname)) return end('login_route');

  const source = routeFn(url.href);
  if (!source) return end('out_of_scope');

  const all = (sel, rootNode = document) => Array.from(rootNode.querySelectorAll(sel));
  const visible = (el) => {
    const b = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return b.width > 0 && b.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
  };

  const prefix = 'chat-messages-' + source.thread + '-';
  const mounted = all('li[id^="chat-messages-"]');
  const rows = mounted.filter(e => {
    const rawId = e['id'];
    return rawId.startsWith(prefix) && /^\d{17,20}$/.test(rawId.slice(prefix.length));
  });
  const nav = all('nav').length;
  const shell = !mounted.length && !nav;
  const dialogs = all('[role="dialog"]').filter(visible);
  const nonLauncherDialogs = dialogs.filter(d => d.getAttribute('aria-label') !== 'APP 启动器');
  const hidden = document.visibilityState !== 'visible';
  const rendered = rows.filter(visible).length;

  const pageFacts = {
    rows: rows.length,
    otherRows: mounted.length - rows.length,
    rendered,
    nav,
    shell,
    dialogs: nonLauncherDialogs.length,
    hidden,
    loading: document.readyState === 'loading',
    login: shell && all('input[type="password"]').some(visible),
    age: false,
    denied: false,
    handoff: false,
    continueCount: 0,
    continueHint: false,
    connectionError: false
  };

  if (!mounted.length && !nonLauncherDialogs.length && !pageFacts.login) {
    const headings = all('h1,h2,h3,[role="heading"]').filter(visible)
      .slice(0, 24).map(e => (e.innerText || '').trim().slice(0, 150));
    pageFacts.age = headings.some(t => /^(?:有年龄限制的频道|Age-Restricted Channel)$/i.test(t));
    pageFacts.denied = headings.some(t => /^(?:您|你)?(?:无权查看此频道|没有权限查看此频道)[。！!]?$/u.test(t));
    if (shell) {
      const txt = (document.body?.innerText || '').trim().slice(0, 2000);
      pageFacts.handoff = /Discord\s*APP\s*已开启|我们已在您的 Discord App 中打开此链接/i.test(txt);
      pageFacts.continueHint = /在浏览器中继续|Continue in Browser/i.test(txt);
      pageFacts.connectionError = /无法连接到 Discord|连接中断|Unable to connect to Discord/i.test(txt);
      pageFacts.continueCount = all('button,a,[role="button"]').filter(e =>
        visible(e) && !e.disabled && e.getAttribute('aria-disabled') !== 'true' &&
        /^(?:在浏览器中继续|Continue in Browser)$/i.test((e.innerText || '').trim())
      ).length;
    }
  }

  const pageStatus = classifyPageFn(pageFacts);
  const hasJumpToPresent = all('[class*="jumpToPresentBar"],button').some(el =>
    visible(el) && /跳转至当前|Jump to Present/i.test(el.innerText || '')
  );

  if (pageStatus !== 'thread_mounted') {
    return end(pageStatus, {
      source,
      page: {
        status: pageStatus,
        rows: pageFacts.rows,
        rendered,
        otherRows: pageFacts.otherRows,
        nav,
        dialogs: nonLauncherDialogs.length,
        hidden,
        continueCount: pageFacts.continueCount,
        hasJumpToPresent
      }
    });
  }

  const extractUsername = (rowEl, msgId) => {
    const span = rowEl.querySelector('[id="message-username-' + msgId + '"] span[role="button"]');
    const txt = span ? (span.innerText || '').trim() : '';
    return txt || null;
  };

  const firstRows = rows.filter(r => r['id'] === prefix + source.thread);
  const firstPostMounted = firstRows.length === 1;
  const firstAuthor = firstPostMounted ? extractUsername(firstRows[0], source.thread) : null;

  const directAttachments = new Map();
  const botCommands = new Set();
  const gateFlags = {
    passwordMention: false,
    explicitNoPassword: false,
    reactionMention: false,
    agreementMention: false
  };
  const externalHosts = {
    whitelisted: new Set(),
    nonWhitelisted: new Set(),
    whitelistedCount: 0,
    nonWhitelistedCount: 0,
    fileUriCount: 0
  };

  const collectLinksFromRow = (rowEl) => {
    for (const a of all('a[href]', rowEl)) {
      const href = a.href || '';
      if (!href) continue;
      if (/^file:\/\//i.test(href)) {
        externalHosts.fileUriCount++;
        externalHosts.nonWhitelistedCount++;
        continue;
      }
      let u;
      try { u = new URL(href); } catch { continue; }
      if (u.origin === DISCORD_ORIGIN || CDN_HOSTS.includes(u.origin)) continue;
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
      const host = u.hostname.toLowerCase();
      if (!host) continue;
      if (isWhitelistedHost(host)) {
        externalHosts.whitelistedCount++;
        if (externalHosts.whitelisted.size < 32) externalHosts.whitelisted.add(host);
      } else {
        externalHosts.nonWhitelistedCount++;
        if (externalHosts.nonWhitelisted.size < 32) externalHosts.nonWhitelisted.add(host);
      }
    }
  };

  const authorUpdates = [];
  const botPanels = [];
  const unsafeRe = /密码|口令|提取码|密钥|token|password|https?:|[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/i;
  const isUnsafeText = (t) => {
    if (unsafeRe.test(t)) return true;
    for (let i = 0; i < t.length; i++) {
      const c = t.charCodeAt(i);
      if (c < 0x20 || c === 0x7f) return true;
    }
    return false;
  };

  let currentAuthor = null;
  for (const r of rows) {
    const msgId = r['id'].slice(prefix.length);
    const uname = extractUsername(r, msgId);
    if (uname) currentAuthor = uname;

    const isProtectBot = uname === 'odysseia-protect' &&
      all('img', r).some(img => /^https:\/\/cdn\.discordapp\.com\/(?:avatars|app-icons)\/1574945584211562577\//.test(img.src || ''));

    if (isProtectBot) {
      const text = r.innerText || '';
      const botItem = {
        messageId: msgId,
        kind: classifyBotFn(text),
        privateHint: /只有您才能看到|只有你才能看到|Only you can see/i.test(text) || /ephemeral/i.test(r.className || '')
      };
      const acc = r.querySelector('[id="message-accessories-' + msgId + '"]');
      if (acc && botItem.kind !== 'manual' && botItem.kind !== 'pending') {
        const panels = all('article', acc).filter(e => {
          const s = e.innerText || '';
          return /版本[：:]\s*\S/.test(s) && /下载链接|下载面板/.test(s);
        });
        if (panels.length === 1) {
          const panel = panels[0];
          const s = panel.innerText || '';
          const links = [];
          for (const a of all('a[href]', panel)) {
            try {
              const lu = new URL(a.href);
              if (lu.username || lu.password || !CDN_HOSTS.includes(lu.origin)) {
                links.push({ status: 'unverified' });
                continue;
              }
              const m = /^\/attachments\/(\d{17,20})\/(\d{17,20})\/[^/]+$/.exec(lu.pathname);
              if (!m) {
                links.push({ status: 'unverified' });
                continue;
              }
              const ext = /\.(json|png|zip|7z|txt|webp|rar)$/i.exec(lu.pathname);
              links.push({ status: 'discord_attachment_reference', ext: ext ? ext[1].toLowerCase() : 'other', hasQuery: !!lu.search });
            } catch {
              links.push({ status: 'invalid' });
            }
          }
          const header = s.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
          const versionLines = header.filter(x => /^版本[：:]/u.test(x));
          const fileLines = header.filter(x => /^文件[：:]/u.test(x));
          const boundary = header.findIndex(x => /^(?:作者备注|下载链接|打开下载链接|链接具有时效性|SillyTavern)/u.test(x));
          const versionIndex = header.findIndex(x => /^版本[：:]/u.test(x));
          const fileIndex = header.findIndex(x => /^文件[：:]/u.test(x));
          const hasVerifiedAttachment = links.some(l => l.status === 'discord_attachment_reference');
          let selectedVersion = null;
          if (versionLines.length === 1 && versionIndex >= 0 && versionIndex <= 2 &&
              (boundary < 0 || versionIndex < boundary) &&
              header.slice(0, versionIndex).every(x => /^(?:角色卡下载|资源下载|作品下载|文件下载|下载面板|资源下载面板|受保护资源)$/u.test(x))) {
            const rawVer = /^版本[：:]\s*(.{1,100})$/u.exec(versionLines[0])?.[1]?.trim() || null;
            if (rawVer && !isUnsafeText(rawVer)) {
              const dateHit = /(20\d{6})/.exec(rawVer);
              let dateOk = true;
              if (dateHit) {
                const d = dateHit[1];
                const iso = d.slice(0, 4) + '-' + d.slice(4, 6) + '-' + d.slice(6, 8);
                const stamp = Date.parse(iso + 'T00:00:00Z');
                dateOk = Number['isFinite'](stamp) && new Date(stamp).toISOString().slice(0, 10) === iso;
              }
              const legacyKnown = /^20\d{6}-{1,2}(?:填表提示词|超极简表格模板V\d{1,2}\.\d{1,2})$/u.test(rawVer);
              const fileHeaderOk = hasVerifiedAttachment && fileLines.length === 1 &&
                fileIndex > versionIndex && fileIndex <= versionIndex + 2 &&
                (boundary < 0 || fileIndex < boundary) &&
                /^文件[：:]\s*([^/\\<>:"|?*]{1,150})$/u.test(fileLines[0]) &&
                !isUnsafeText(fileLines[0]);
              if (dateOk && (legacyKnown || fileHeaderOk)) selectedVersion = rawVer;
            }
          }
          botItem.delivery = {
            status: 'panel_observed',
            version: selectedVersion,
            timeLimited: /链接具有时效性|有效期|过期后/.test(s),
            authorNotePresent: /作者备注/.test(s),
            passwordMention: /密码|口令|提取码/.test(s),
            reactionMention: /点赞|添加反应/.test(s),
            consentMention: /隐私协议|同意溯源|溯源告知/.test(s),
            inputCount: all('input,textarea', panel).length,
            links: links.slice(0, 5),
            linksLimited: links.length > 5
          };
        } else if (panels.length > 1) {
          botItem.delivery = { status: 'ambiguous_panel' };
        }
      }
      if (botItem.kind === 'resource_list') {
        const pg = /第\s*(\d+)\s*\/\s*(\d+)\s*页\s*·\s*共\s*(\d+)\s*个版本/.exec(text);
        botItem.pagination = pg ? { index: Number(pg[1]), pages: Number(pg[2]), count: Number(pg[3]) } : null;
        const triggers = all('div[role="button"][aria-expanded]', acc || r).filter(b =>
          visible(b) && /请选择一个资源版本/.test(b.innerText || '') &&
          !b.closest('a[href]') && b.getAttribute('aria-disabled') !== 'true'
        );
        botItem.menuState = 'unavailable';
        if (triggers.length === 1) {
          const b = triggers[0];
          botItem.menuState = 'closed';
          if (b.getAttribute('aria-expanded') === 'true') {
            const binding = b.getAttribute('aria-controls');
            const controlled = binding ? document.getElementById(binding) : null;
            const boxes = all('[role="listbox"]').filter(x =>
              visible(x) && controlled && (x === controlled || controlled.contains(x) || x.contains(controlled))
            );
            botItem.menuState = 'unconfirmed';
            if (boxes.length === 1) {
              const opts = all('[role="option"]', boxes[0]);
              const parsedOpts = [];
              for (const opt of opts.slice(0, 25)) parsedOpts.push(parseOptionFn(opt.innerText));
              botItem.options = parsedOpts;
              botItem.menuState = opts.length > 0 && opts.length <= 25 && parsedOpts.every(Boolean) ? 'parsed' : 'partial';
            }
          }
        }
      }
      botPanels.push(botItem);
      continue;
    }

    const isFirst = msgId === source.thread;
    const isSameAuthor = !isFirst && firstAuthor && currentAuthor === firstAuthor;
    if (!isFirst && !isSameAuthor) continue;

    const bodyNode = r.querySelector('[id="message-content-' + msgId + '"]');
    const accNode = r.querySelector('[id="message-accessories-' + msgId + '"]');
    const bodyHints = hintsFn(bodyNode?.innerText || '');
    const embedText = accNode
      ? all('article,[class*="embedFull"],[class*="embedWrapper"]', accNode).map(e => e.innerText || '').join('\n')
      : '';
    const embedHints = hintsFn(embedText);

    for (const cmd of bodyHints.commands) botCommands.add(cmd);
    for (const cmd of embedHints.commands) botCommands.add(cmd);
    if (bodyHints.passwordMention || embedHints.passwordMention) gateFlags.passwordMention = true;
    if (bodyHints.explicitNone) gateFlags.explicitNoPassword = true;
    if (bodyHints.reactionMention || embedHints.reactionMention) gateFlags.reactionMention = true;
    if (bodyHints.agreementMention || embedHints.agreementMention) gateFlags.agreementMention = true;

    const rowFiles = [];
    for (const node of all('a[href],img[src]', r)) {
      const f = attachmentFn(node.href || node.src, source.thread);
      if (f) {
        const fid = f['id'];
        if (!directAttachments.has(fid)) {
          directAttachments.set(fid, { attachmentId: fid, ext: f.ext, messageId: msgId, fromFirstPost: isFirst });
        }
        rowFiles.push({ attachmentId: fid, ext: f.ext });
      }
    }
    collectLinksFromRow(r);

    if (isSameAuthor && authorUpdates.length < 16) {
      const tsNode = r.querySelector('#message-timestamp-' + msgId + ' time[datetime],time#message-timestamp-' + msgId + '[datetime]');
      authorUpdates.push({
        messageId: msgId,
        time: tsNode ? tsNode.dateTime : null,
        commands: bodyHints.commands,
        attachmentCount: rowFiles.length,
        passwordMention: bodyHints.passwordMention,
        reactionMention: bodyHints.reactionMention
      });
    }
  }

  return end('ok', {
    source,
    page: {
      status: pageStatus,
      rows: pageFacts.rows,
      rendered,
      otherRows: pageFacts.otherRows,
      nav,
      dialogs: nonLauncherDialogs.length,
      hidden,
      hasJumpToPresent
    },
    firstPostMounted,
    firstAuthor,
    authorUpdates,
    topology: {
      directAttachments: Array.from(directAttachments.values()).slice(0, 24),
      botSlashCommands: Array.from(botCommands).map(cmd => ({ command: '/' + cmd, appId: '1574945584211562577' })),
      gateRequirements: {
        ...gateFlags,
        ageGate: false,
        accessDenied: false,
        dialogBlocked: false
      },
      whitelistedExternalLinks: {
        whitelistedCount: externalHosts.whitelistedCount,
        nonWhitelistedCount: externalHosts.nonWhitelistedCount,
        fileUriCount: externalHosts.fileUriCount,
        whitelistedHosts: Array.from(externalHosts.whitelisted).sort(),
        nonWhitelistedHosts: Array.from(externalHosts.nonWhitelisted).sort()
      }
    },
    botPanels: botPanels.slice(-20)
  });
}

const code = `return (${compositeProbe.toString()})(${route.toString()},${classifyPage.toString()},${hints.toString()},${attachment.toString()},${classify.toString()},${parseOption.toString()});`;

module.exports = { compositeProbe, code };