'use strict';

const guilds = new Set(['1134557553011998840','1380075940285124724']);
const snowflake = v => typeof v==='string' && /^\d{17,20}$/.test(v);
const {selectionKey,matchSelection}=require('./selection.cjs');
const actions = new Set(['manual','download_list','reaction','resource_link','select_version']);
const phases = new Set(['planned','authorized','reserved','awaiting_reply','uncertain','confirmed','blocked','expired']);
const knownApp = '1574945584211562577';

function plan({guild,thread,message,action,app,emoji,resourceId,option}) {
  if(!guilds.has(guild)||!snowflake(thread)||!snowflake(message))
    throw new Error('invalid source');
  if(!actions.has(action)) throw new Error('unsupported action');
  const target={guild,thread,message,action};
  if(action==='reaction'){
    if(typeof emoji!=='string'||!['👍','❤️','⭐','🔥'].includes(emoji))
      throw new Error('unsupported reaction');
    target.emoji=emoji;
  }else{
    if(app!==knownApp) throw new Error('unverified app reference');
    target.app=app;
  }
  if(action==='resource_link'){
    if(!snowflake(resourceId)) throw new Error('invalid resource reference');
    target.resourceId=resourceId;
  }
  if(action==='select_version'){
    if(!selectionKey({...target,option}))throw new Error('invalid selection identity');
    const {locked,version,displayDate,fileName}=option;
    target.option=Object.freeze({locked,version,displayDate,fileName});
    Object.freeze(target);
  }
  return {version:1,phase:'planned',target,attempts:0};
}

function key(target){
  if(target.action==='select_version')return selectionKey(target);
  return JSON.stringify([target.guild,target.thread,target.message,target.action,
    target.app||null,target.emoji||null,target.resourceId||null]);
}

function advance(state,event,now=Date.now()){
  if(!state||state.version!==1||!phases.has(state.phase)||!event||
      !Number.isSafeInteger(now)||now<0)throw new Error('invalid transition input');
  const canonical=plan(state.target).target;
  if(key(canonical)!==key(state.target))throw new Error('invalid target');
  const same=t=>!!t&&key(t)===key(canonical);
  const move=(phase,extra={})=>({...state,phase,...extra});
  const block=reason=>move('blocked',{reason});
  if(['confirmed','blocked','expired'].includes(state.phase))
    throw new Error('terminal state');
  if(event.type==='cancel'){
    return state.attempts===0?block('cancelled'):move('uncertain',{reason:'cancel_after_reservation'});
  }
  if(state.phase==='planned'&&event.type==='authorize'){
    if(event.origin!=='trusted_operator'||event.explicit!==true||!same(event.target))
      return block('authorization_mismatch');
    if(!Number.isSafeInteger(event.expiresAt)||event.expiresAt<=now||event.expiresAt-now>600000)
      return block('invalid_expiry');
    if(typeof event.operationId!=='string'||!/^[A-Za-z0-9_-]{16,80}$/.test(event.operationId))
      return block('invalid_operation');
    const grant={expiresAt:event.expiresAt,operationId:event.operationId};
    if(canonical.action==='select_version')grant.selectionBinding=selectionKey(canonical);
    return move('authorized',grant);
  }
  if(state.phase==='authorized'&&event.type==='reserve'){
    if(now>=state.expiresAt)return move('expired');
    if(state.attempts!==0||!same(event.target)||event.operationId!==state.operationId)
      return block('reservation_mismatch');
    if(event.sourceVerified!==true||event.rulesSatisfied!==true||
       event.uniqueControl!==true||event.draftEmpty!==true||event.visible!==true)
      return block('precondition_failed');
    if(canonical.action==='reaction'){
      if(event.pressed===true)return move('confirmed',{reason:'already_reacted'});
      if(event.pressed!==false)return block('reaction_state_unknown');
    }else if(event.appVerified!==true){
      return block('app_unverified');
    }
    if(canonical.action==='select_version'){
      if(state.selectionBinding!==selectionKey(canonical))
        return block('selection_binding_mismatch');
      const match=matchSelection(canonical,event.snapshot);
      if(!match.matched)return block(match.status);
      const baseline=event.snapshot.items.find(x=>x.id===canonical.message);
      return move('reserved',{attempts:1,reservedAt:now,
        previousVersion:baseline.delivery?.version??null});
    }
    return move('reserved',{attempts:1,reservedAt:now});
  }
  if(state.phase==='reserved'&&event.type==='dispatch_result'){
    if(!same(event.target)||event.operationId!==state.operationId||event.dispatched!==true)
      return move('uncertain',{reason:'dispatch_unconfirmed'});
    return move('awaiting_reply');
  }
  if(['reserved','awaiting_reply'].includes(state.phase)&&event.type==='timeout')
    return move('uncertain',{reason:'timeout'});
  if(['reserved','awaiting_reply','uncertain'].includes(state.phase)&&event.type==='observe'){
    if(!same(event.target)||event.operationId!==state.operationId||
       event.correlated!==true||event.afterBaseline!==true)
      return state;
    if(canonical.action==='reaction'){
      if(event.pressed!==true)return state;
      return move('confirmed',{reason:'reaction_observed'});
    }
    if(event.appVerified!==true||!snowflake(event.replyId))return state;
    if(canonical.action==='select_version'){
      if(state.selectionBinding!==selectionKey(canonical)||
         event.replyId!==canonical.message)return state;
      if(event.kind==='denied')return block('bot_denied');
      if(event.kind==='challenge')return block('condition_review_required');
      if(event.kind!=='delivery_panel')return state;
      const snap=event.snapshot;
      if(snap?.status!=='observed'||snap.limited!==false||snap.submitted!==false||
         snap.source?.guild!==canonical.guild||snap.source?.thread!==canonical.thread||
         !Array.isArray(snap.items)||snap.items.length>20)return state;
      const rows=snap.items.filter(x=>x?.id===canonical.message);
      if(rows.length!==1||rows[0].privateHint!==true||
         rows[0].kind!=='resource_list')return state;
      const panel=rows[0].delivery;
      if(panel?.status!=='panel_observed'||panel.version!==canonical.option.version||
         panel.version===state.previousVersion)return state;
      if(panel.passwordMention!==false||panel.reactionMention!==false||
         panel.consentMention!==false||panel.inputCount!==0)
        return block('condition_review_required');
      if(panel.opened!==false||panel.downloaded!==false)
        return block('unexpected_delivery_state');
      return move('confirmed',{reason:'selected_version_observed',
        replyId:event.replyId,downloaded:false});
    }
    const expected={manual:'manual',download_list:'resource_list',resource_link:'resource_link'};
    if(event.kind==='denied')return block('bot_denied');
    if(event.kind==='challenge')
      return move('confirmed',{reason:'challenge_received',replyId:event.replyId});
    if(event.kind!==expected[canonical.action])return state;
    return move('confirmed',{reason:'reply_observed',replyId:event.replyId});
  }
  throw new Error('transition not permitted');
}

module.exports={plan,key,advance};