'use strict';

function route(href) {
  let u;
  try { u = new URL(href); } catch { return null; }
  if (u.origin !== 'https://discord.com' || u.username || u.password) return null;
  const m = /^\/channels\/(1134557553011998840|1380075940285124724)\/(\d{17,20})(?:\/threads\/(\d{17,20}))?\/?$/.exec(u.pathname);
  return m ? {guild:m[1], forum:m[3] ? m[2] : null, thread:m[3] || m[2]} : null;
}

function hints(text) {
  const s = String(text || '').normalize('NFKC');
  const commands = new Set();
  for (const line of s.split(/\r?\n/)) {
    if (/https?:\/\/|不要使用|禁止使用|已停用|已废弃/.test(line)) continue;
    for (const hit of line.matchAll(/(?:^|[\s`，。,:：]|输入|使用|发送|通过)\/(下载|获取作品)(?=$|[\s`，。,:：！!]|拿卡|获取|领取|命令|指令|即可|下载)/gu))
      commands.add(hit[1]);
  }
  const passwordMention = /密码|口令|提取码|暗号/.test(s);
  const explicitNone = /(?:无需|不用|不需要|没有|无)(?:输入)?(?:密码|口令|提取码)|免密/.test(s);
  return {
    commands:[...commands],
    passwordMention, explicitNone,
    reactionMention:/点赞|点亮|添加反应|点个赞|按表情/.test(s),
    agreementMention:/内容授权|授权协议/.test(s)
  };
}

function attachment(href, thread) {
  let u;
  try { u = new URL(href); } catch { return null; }
  if (!['https://cdn.discordapp.com','https://media.discordapp.net'].includes(u.origin) ||
      u.username || u.password) return null;
  const m = /^\/attachments\/(\d{17,20})\/(\d{17,20})\/[^/]+$/.exec(u.pathname);
  if (!m || m[1] !== thread) return null;
  const ext = /\.(png|webp|jpe?g|json|zip|7z|rar|txt|md|yaml|yml|js|html)$/i.exec(u.pathname);
  return {id:m[2], ext:ext ? ext[1].toLowerCase() : 'other'};
}

function inspect(routeFn, hintsFn, attachmentFn) {
  const source = routeFn(location.href);
  if (!source) return {status:'out_of_scope'};
  const all = (root, selector) => Array.from(root.querySelectorAll(selector));
  const visible = e => e.getBoundingClientRect().width > 0 &&
    e.getBoundingClientRect().height > 0 && getComputedStyle(e).visibility !== 'hidden';
  const dialogs = all(document,'[role="dialog"]').filter(visible);
  if (dialogs.length > 1 || dialogs.some(d=>d.getAttribute('aria-label') !== 'APP 启动器'))
    return {status:'dialog_blocked',source};
  const {thread} = source;
  const prefix = 'chat-messages-'+thread+'-';
  const rows = all(document,'li[id^="'+prefix+'"]').filter(r=>/^\d{17,20}$/.test(r.id.slice(prefix.length)));
  if (!rows.length) {
    const t = document.body?.innerText || '';
    const status = /有年龄限制的频道/.test(t) ? 'age_gate' :
      /无权查看此频道|没有权限查看此频道/.test(t) ? 'access_denied' : 'not_ready';
    return {status,source};
  }
  const first = rows.filter(r=>r.id === prefix+thread);
  if (first.length !== 1) return {status:first.length?'ambiguous_first':'first_not_mounted',source};
  const items = [first[0], ...rows.filter(r=>r !== first[0])].slice(0,32).map(r=>{
    const id = r.id.slice(prefix.length);
    const node = kind => r.querySelector('[id="message-'+kind+'-'+id+'"]');
    const body = node('content');
    const acc = node('accessories');
    const reactions = node('reactions');
    const files = new Map();
    for (const a of all(r,'a[href],img[src]')) {
      const file = attachmentFn(a.href || a.src,thread);
      if (file) files.set(file.id,file);
    }
    const embeds = acc ? all(acc,'article,[class*="embedFull"],[class*="embedWrapper"]') : [];
    const flags = hintsFn(embeds.map(e=>e.innerText || '').join('\n'));
    const buttons = reactions ? all(reactions,'[aria-pressed]') : [];
    return {
      id,first:id===thread,bodyPresent:!!body,
      bodyHints:hintsFn(body?.innerText),
      embedHints:{agreementMention:flags.agreementMention,passwordMention:flags.passwordMention,
        reactionMention:flags.reactionMention,commandMention:flags.commands.length>0},
      attachments:[...files.values()].slice(0,12),attachmentsLimited:files.size>12,
      reactions:buttons.slice(0,16).map(b=>{
        const state = b.getAttribute('aria-pressed');
        const emoji = b.querySelector('img')?.alt;
        return {emoji:['👍','❤️','❤','💖','⭐','🔥'].includes(emoji)?emoji:'other',
          pressed:state==='true'?true:state==='false'?false:null};
      }),reactionsLimited:buttons.length>16
    };
  });
  let launcher = {status:'closed'};
  if (dialogs.length) {
    const p = dialogs[0];
    const named = all(p,'h1,h2,h3,[role="heading"]').some(e=>e.innerText?.trim()==='odysseia-protect');
    const icon = all(p,'img').some(i=>{
      try {
        const u = new URL(i.src);
        return u.origin==='https://cdn.discordapp.com' &&
          /^\/(?:app-icons|avatars)\/1574945584211562577\//.test(u.pathname);
      } catch { return false; }
    });
    const groups = all(p,'ul[aria-label="使用此 APP"]').filter(visible);
    const matches = groups.length===1 ?
      all(groups[0],'button[type="submit"][aria-label="发送 下载"]').filter(b=>
        visible(b) && !b.disabled && b.getAttribute('aria-disabled')!=='true' &&
        b.closest('div[role="button"]')?.innerText.includes('获取本帖资源的下载列表。')) : [];
    launcher = {status:named && icon && matches.length===1?'download_entry_observed':'unconfirmed',
      named,icon,groups:groups.length,matches:matches.length};
  }
  return {status:'ok',source,items,launcher,mounted:rows.length,limited:rows.length>items.length,
    complete:false,submitted:false};
}

const code = `return (${inspect.toString()})(${route.toString()},${hints.toString()},${attachment.toString()});`;
module.exports = {route,hints,attachment,inspect,code};