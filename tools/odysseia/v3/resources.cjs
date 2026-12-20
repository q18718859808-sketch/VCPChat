'use strict';
const {route}=require('./discovery.cjs');

function classify(text){
  const s=String(text||'');
  if(/正在发送命令|正在思考/.test(s))return 'pending';
  if(/Odysseia Protect Bot 使用手册/i.test(s))return 'manual';
  if(/版本选择/.test(s)&&/请选择下面的资源版本/.test(s)&&/共\s*\d+\s*个版本/.test(s))return 'resource_list';
  if(/输入密码|请输入口令|需要点赞|同意溯源|请先验证/.test(s))return 'challenge';
  if(/交互失败|应用程序未响应|已过期/.test(s))return 'error';
  return 'unknown';
}

function parseOption(text){
  const s=String(text||'').replace(/\s+/g,' ').trim();
  const m=/^(🔒\s*)?版本[:：]\s*(.{1,100}?)\s+(\d{4}\/\d{2}\/\d{2})\s*·\s*文件名[:：]\s*([^/\\<>:"|?*]{1,150})$/u.exec(s);
  if(!m||/密码|口令|提取码|密钥|token|password|https?:|[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/i.test(s))return null;
  return {locked:!!m[1],version:m[2],displayDate:m[3],fileName:m[4]};
}

function scan(routeFn,kind,parse){
  const source=routeFn(location.href);
  if(!source)return {status:'out_of_scope'};
  const all=(s,r=document)=>Array.from(r.querySelectorAll(s));
  const visible=e=>e.getBoundingClientRect().width>0&&e.getBoundingClientRect().height>0&&getComputedStyle(e).visibility!=='hidden';
  if(all('[role="dialog"]').some(visible))return {status:'dialog_blocked',source};
  const prefix='chat-messages-'+source.thread+'-';
  const rows=all('li[id^="'+prefix+'"]');
  const items=[];
  for(const r of rows){
    const id=r.id.slice(prefix.length);
    if(!/^\d{17,20}$/.test(id))continue;
    const name=r.querySelector('[id="message-username-'+id+'"] span[role="button"]')?.innerText?.trim();
    if(name!=='odysseia-protect'||!all('img',r).some(i=>/^https:\/\/cdn\.discordapp\.com\/(?:avatars|app-icons)\/1574945584211562577\//.test(i.src)))continue;
    const text=r.innerText||'';
    const item={id,kind:kind(text),privateHint:/只有您才能看到|只有你才能看到|Only you can see/i.test(text)||/ephemeral/i.test(r.className)};
    const acc=r.querySelector('[id="message-accessories-'+id+'"]');
    if(acc && item.kind!=='manual' && item.kind!=='pending'){
      const panels=all('article',acc).filter(e=>{
        const s=e.innerText||'';
        return /版本[：:]\s*\S/.test(s)&&/下载链接|下载面板/.test(s);
      });
      if(panels.length===1){
        const panel=panels[0],s=panel.innerText||'';
        const links=all('a[href]',panel).map(a=>{
          try{
            const u=new URL(a.href);
            if(u.username||u.password||!['https://cdn.discordapp.com','https://media.discordapp.net'].includes(u.origin))
              return {status:'unverified'};
            const m=/^\/attachments\/(\d{17,20})\/(\d{17,20})\/[^/]+$/.exec(u.pathname);
            if(!m)return {status:'unverified'};
            const ext=/\.(json|png|zip|7z|txt|webp|rar)$/i.exec(u.pathname);
            return {status:'discord_attachment_reference',ext:ext?ext[1].toLowerCase():'other',hasQuery:!!u.search};
          }catch{return {status:'invalid'};}
        });
        // Only parse the delivery article's header, never the resource
        // catalogue or author notes. Unknown formats stay unconfirmed.
        const header=s.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
        const versionLines=header.filter(x=>/^版本[：:]/u.test(x));
        const fileLines=header.filter(x=>/^文件[：:]/u.test(x));
        const boundary=header.findIndex(x=>/^(?:作者备注|下载链接|打开下载链接|链接具有时效性|SillyTavern)/u.test(x));
        const versionIndex=header.findIndex(x=>/^版本[：:]/u.test(x));
        const fileIndex=header.findIndex(x=>/^文件[：:]/u.test(x));
        const hasVerifiedAttachment=links.some(l=>l.status==='discord_attachment_reference');
        const unsafeRe=/密码|口令|提取码|密钥|token|password|https?:|[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/i;
        const isUnsafe=t=>{
          if(unsafeRe.test(t))return true;
          for(let i=0;i<t.length;i++){const c=t.charCodeAt(i);if(c<0x20||c===0x7f)return true;}
          return false;
        };
        let selectedVersion=null;
        if(versionLines.length===1&&versionIndex>=0&&versionIndex<=2&&
           (boundary<0||versionIndex<boundary)&&
           header.slice(0,versionIndex).every(x=>/^(?:角色卡下载|资源下载|作品下载|文件下载|下载面板|资源下载面板|受保护资源)$/u.test(x))){
          const rawVer=/^版本[：:]\s*(.{1,100})$/u.exec(versionLines[0])?.[1]?.trim()||null;
          if(rawVer&&!isUnsafe(rawVer)){
            let dateOk=true;
            const dateHit=/^(20\d{6})(?:[-_.\s]|$)/.exec(rawVer);
            if(dateHit){
              const d=dateHit[1];
              const iso=d.slice(0,4)+'-'+d.slice(4,6)+'-'+d.slice(6,8);
              const stamp=Date.parse(iso+'T00:00:00Z');
              dateOk=Number.isFinite(stamp)&&new Date(stamp).toISOString().slice(0,10)===iso;
            }
            const legacyKnown=/^20\d{6}-{1,2}(?:填表提示词|超极简表格模板V\d{1,2}\.\d{1,2})$/u.test(rawVer);
            const fileHeaderOk=hasVerifiedAttachment&&fileLines.length===1&&
              fileIndex>versionIndex&&fileIndex<=versionIndex+2&&
              (boundary<0||fileIndex<boundary)&&
              /^文件[：:]\s*([^/\\<>:"|?*]{1,150})$/u.test(fileLines[0])&&
              !isUnsafe(fileLines[0]);
            if(dateOk&&(legacyKnown||fileHeaderOk))selectedVersion=rawVer;
          }
        }
        item.delivery={
          status:'panel_observed',
          version:selectedVersion,
          timeLimited:/链接具有时效性|有效期|过期后/.test(s),
          authorNotePresent:/作者备注/.test(s),
          passwordMention:/密码|口令|提取码/.test(s),
          reactionMention:/点赞|添加反应/.test(s),
          consentMention:/隐私协议|同意溯源|溯源告知/.test(s),
          inputCount:all('input,textarea',panel).length,
          links:links.slice(0,5),linksLimited:links.length>5,
          opened:false,downloaded:false
        };
      }else if(panels.length>1){
        item.delivery={status:'ambiguous_panel'};
      }
    }
    if(item.kind==='resource_list'){
      const page=/第\s*(\d+)\s*\/\s*(\d+)\s*页\s*·\s*共\s*(\d+)\s*个版本/.exec(text);
      item.page=page?{index:Number(page[1]),pages:Number(page[2]),total:Number(page[3])}:null;
      const triggers=all('div[role="button"][aria-expanded]',acc||r).filter(b=>
        visible(b)&&/请选择一个资源版本/.test(b.innerText||'')&&
        !b.closest('a[href]')&&b.getAttribute('aria-disabled')!=='true');
      item.menu='unavailable';
      if(triggers.length===1){
        const b=triggers[0];
        item.menu='closed';
        if(b.getAttribute('aria-expanded')==='true'){
          const binding=b.getAttribute('aria-controls');
          const a=binding?document.getElementById(binding):null;
          const boxes=all('[role="listbox"]').filter(x=>visible(x)&&a&&(x===a||a.contains(x)||x.contains(a)));
          item.menu='unconfirmed';
          if(boxes.length===1){
            const opts=all('[role="option"]',boxes[0]);
            item.options=opts.slice(0,25).map(e=>parse(e.innerText));
            item.menu=opts.length>0&&opts.length<=25&&item.options.every(Boolean)?'parsed':'partial';
          }
        }
      }
    }
    items.push(item);
  }
  return {source,status:items.length?'observed':'no_verified_reply',items:items.slice(-20),limited:items.length>20,submitted:false};
}
const code=`return (${scan.toString()})(${route.toString()},${classify.toString()},${parseOption.toString()});`;
module.exports={classify,parseOption,scan,code};