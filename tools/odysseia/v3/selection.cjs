'use strict';
const {parseOption}=require('./resources.cjs');
const guilds=new Set(['1134557553011998840','1380075940285124724']);
const snowflake=x=>typeof x==='string'&&/^\d{17,20}$/.test(x);

// Only the host supplies the expected identity. A page snapshot is evidence,
// not permission. Match by exact values, never by menu order or a substring.
function optionKey(option){
  if(!option||typeof option.locked!=='boolean'||
     typeof option.version!=='string'||typeof option.displayDate!=='string'||
     typeof option.fileName!=='string')return null;
  const {locked,version,displayDate,fileName}=option;
  if(!version||version.length>100||!fileName||fileName.length>150||
     !/^\d{4}\/\d{2}\/\d{2}$/.test(displayDate))return null;
  const iso=displayDate.replaceAll('/','-');
  const stamp=Date.parse(iso+'T00:00:00Z');
  if(!Number.isFinite(stamp)||new Date(stamp).toISOString().slice(0,10)!==iso)return null;
  const parsed=parseOption((locked?'🔒 ':'')+'版本: '+version+' '+displayDate+' · 文件名: '+fileName);
  if(!parsed||parsed.locked!==locked||parsed.version!==version||
     parsed.displayDate!==displayDate||parsed.fileName!==fileName)return null;
  return JSON.stringify([locked,version,displayDate,fileName]);
}

function selectionKey(target){
  if(!target||!guilds.has(target.guild)||!snowflake(target.thread)||
     !snowflake(target.message)||target.app!=='1574945584211562577'||
     target.action!=='select_version')return null;
  const key=optionKey(target.option);
  return key&&JSON.stringify([target.guild,target.thread,target.message,target.app,target.action,key]);
}

function matchSelection(target,snapshot){
  const stop=status=>({status,matched:false});
  if(!selectionKey(target))return stop('invalid_target');
  if(snapshot?.source?.guild!==target.guild||snapshot.source.thread!==target.thread)
    return stop('source_mismatch');
  if(snapshot.status!=='observed'||snapshot.limited!==false||
     snapshot.submitted!==false||!Array.isArray(snapshot.items)||snapshot.items.length>20)
    return stop('incomplete_snapshot');
  const rows=snapshot.items.filter(item=>item?.id===target.message);
  if(rows.length!==1)return stop(rows.length?'ambiguous_message':'message_not_mounted');
  const row=rows[0];
  if(row.privateHint!==true||row.kind!=='resource_list')return stop('unverified_panel');
  if(row.delivery!==undefined){
    if(row.delivery?.status!=='panel_observed')return stop('ambiguous_delivery');
    const previous=row.delivery.version;
    if(typeof previous!=='string'||!previous.trim())return stop('previous_version_unknown');
    if(previous===target.option.version)return stop('already_displayed');
    if(row.delivery.inputCount!==0||row.delivery.passwordMention!==false||
       row.delivery.reactionMention!==false||row.delivery.consentMention!==false)
      return stop('condition_review_required');
  }
  if(row.menu!=='parsed'||!Array.isArray(row.options)||
     row.options.length<1||row.options.length>25)return stop('menu_not_verified');
  const keys=row.options.map(optionKey);
  if(keys.some(k=>!k))return stop('invalid_option');
  if(new Set(keys).size!==keys.length)return stop('ambiguous_option');
  if(!keys.includes(optionKey(target.option)))return stop('option_not_found');
  if(row.options.filter(o=>o.version===target.option.version).length!==1)
    return stop('ambiguous_version');
  // Even a match is not a dispatch permit. The host still needs an explicit
  // grant, live control validation and a durable reservation.
  return {status:'identity_matched',matched:true};
}
module.exports={optionKey,selectionKey,matchSelection};