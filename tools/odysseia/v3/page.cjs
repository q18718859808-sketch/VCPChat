'use strict';
const {route}=require('./discovery.cjs');

function classifyPage(f){
  if(f.dialogs>0)return 'dialog_blocked';
  if(f.login)return 'login_required';
  if(f.rows>0){
    if(f.hidden)return 'background_thread';
    return f.rendered>0?'thread_mounted':'layout_clipped';
  }
  if(f.age)return 'age_gate';
  if(f.denied)return 'access_denied';
  if(f.shell){
    if(f.handoff)return 'app_handoff';
    if(f.continueCount>1)return 'ambiguous_web_continue';
    if(f.continueCount===1)return 'web_continue_available';
    if(f.continueHint)return 'web_continue_unconfirmed';
    if(f.connectionError)return 'connection_error';
  }
  if(f.loading)return 'loading';
  if(f.otherRows>0||f.nav>0)return 'thread_not_mounted';
  return 'not_ready';
}

function probe(routeFn,classify){
  const end=(status,info={})=>({status,...info,actions:0});
  let url;
  try{url=new URL(location.href);}catch{return end('out_of_scope');}
  if(url.origin!=='https://discord.com'||url.username||url.password)
    return end('out_of_scope');
  if(/^\/login\/?$/.test(url.pathname))return end('login_route');
  const source=routeFn(url.href);
  if(!source)return end('out_of_scope');
  const all=s=>Array.from(document.querySelectorAll(s));
  const visible=e=>{
    const b=e.getBoundingClientRect(),style=getComputedStyle(e);
    return b.width>0&&b.height>0&&style.visibility!=='hidden'&&style.display!=='none';
  };
  const prefix='chat-messages-'+source.thread+'-';
  const mounted=all('li[id^="chat-messages-"]');
  const rows=mounted.filter(e=>e.id.startsWith(prefix)&&/^\d{17,20}$/.test(e.id.slice(prefix.length)));
  const nav=all('nav').length;
  const shell=!mounted.length&&!nav;
  const dialogs=all('[role="dialog"]').filter(visible).length;
  const hidden=document.visibilityState!=='visible';
  const rendered=rows.filter(visible).length;
  const facts={rows:rows.length,otherRows:mounted.length-rows.length,rendered,nav,
    shell,dialogs,hidden,loading:document.readyState==='loading',
    login:shell&&all('input[type="password"]').some(visible),
    age:false,denied:false,handoff:false,continueCount:0,continueHint:false,connectionError:false};
  if(!mounted.length&&!dialogs&&!facts.login){
    const headings=all('h1,h2,h3,[role="heading"]').filter(visible)
      .slice(0,24).map(e=>(e.innerText||'').trim().slice(0,150));
    facts.age=headings.some(t=>/^(?:有年龄限制的频道|Age-Restricted Channel)$/i.test(t));
    facts.denied=headings.some(t=>/^(?:您|你)?(?:无权查看此频道|没有权限查看此频道)[。！!]?$/u.test(t));
    if(shell){
      const text=(document.body?.innerText||'').trim().slice(0,2000);
      facts.handoff=/Discord\s*APP\s*已开启|我们已在您的 Discord App 中打开此链接/i.test(text);
      facts.continueHint=/在浏览器中继续|Continue in Browser/i.test(text);
      facts.connectionError=/无法连接到 Discord|连接中断|Unable to connect to Discord/i.test(text);
      facts.continueCount=all('button,a,[role="button"]').filter(e=>
        visible(e)&&!e.disabled&&e.getAttribute('aria-disabled')!=='true'&&
        /^(?:在浏览器中继续|Continue in Browser)$/i.test((e.innerText||'').trim())).length;
    }
  }
  return end(classify(facts),{source,rows:facts.rows,rendered,otherRows:facts.otherRows,
    nav,dialogs,hidden,continueCount:facts.continueCount});
}

const code=`return (${probe.toString()})(${route.toString()},${classifyPage.toString()});`;
module.exports={classifyPage,probe,code};