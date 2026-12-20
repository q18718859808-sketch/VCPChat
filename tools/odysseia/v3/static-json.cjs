'use strict';

const {TextDecoder}=require('node:util');
const {createHash}=require('node:crypto');

const LIMITS=Object.freeze({
  bytes:4*1024*1024,
  depth:48,
  nodes:50000,
  keysPerObject:5000,
  stringUnits:1024*1024
});

// 14-item community domain whitelist from new Odysseia #📔︱ʀᴜʟᴇ (message 1478725907597492307).
const COMMUNITY_DOMAIN_WHITELIST=Object.freeze([
  '*.gitlab.com',
  'raw.githubusercontent.com',
  '*.jsdelivr.com',
  'cdnjs.cloudflare.com',
  'files.catbox.moe',
  '*.jquery.com',
  'fonts.googleapis.com',
  'unpkg.com',
  'npmmirror.com',
  'mirrors.ustc.edu.cn',
  'mirrors.tuna.tsinghua.edu.cn',
  'raw.githack.com',
  'postimg.cc',
  'imgur.com'
]);

const EXACT_WHITELIST=new Set(COMMUNITY_DOMAIN_WHITELIST.filter(d=>!d.startsWith('*.')));
const WILDCARD_WHITELIST=COMMUNITY_DOMAIN_WHITELIST
  .filter(d=>d.startsWith('*.'))
  .map(d=>d.slice(2));

function isWhitelistedCommunityHost(hostname){
  if(typeof hostname!=='string')return false;
  const host=hostname.trim().toLowerCase().replace(/\.$/,'');
  if(!host||!/^[a-z0-9.-]+$/.test(host))return false;
  if(EXACT_WHITELIST.has(host))return true;
  for(const base of WILDCARD_WHITELIST){
    if(host===base||host.endsWith('.'+base))return true;
  }
  return false;
}

function collectExternalLinks(text,state){
  const httpMatches=text.match(/https?:\/\/[^\s"'<>`)\]]{1,512}/gi);
  if(httpMatches){
    for(const raw of httpMatches){
      const cleaned=raw.replace(/[.,;:!?]+$/,'');
      try{
        const u=new URL(cleaned);
        const host=u.hostname.toLowerCase();
        if(!host)continue;
        state.totalUrls++;
        if(isWhitelistedCommunityHost(host)){
          state.whitelistedCount++;
          if(state.whitelistedHosts.size<64)state.whitelistedHosts.add(host);
        }else{
          state.nonWhitelistedCount++;
          if(state.nonWhitelistedHosts.size<64)state.nonWhitelistedHosts.add(host);
        }
      }catch{
        state.totalUrls++;
        state.nonWhitelistedCount++;
      }
    }
  }
  const fileMatches=text.match(/(?:^|\s)file:\/\/[^\s"'<>`)\]]{1,256}/gi);
  if(fileMatches){
    state.totalUrls+=fileMatches.length;
    state.fileUriCount+=fileMatches.length;
    state.nonWhitelistedCount+=fileMatches.length;
  }
}

const own=(o,k)=>Object.prototype.hasOwnProperty.call(o,k);
const object=o=>o!==null&&typeof o==='object'&&!Array.isArray(o);
const stringField=(o,k)=>object(o)&&own(o,k)&&typeof o[k]==='string';
const arrayField=(o,k)=>object(o)&&own(o,k)&&Array.isArray(o[k]);
const objectField=(o,k)=>object(o)&&own(o,k)&&object(o[k]);

function identify(root){
  const found=new Set();
  const add=x=>found.add(x);
  if(object(root)){
    if(root.spec==='chara_card_v2'&&objectField(root,'data')&&
       stringField(root.data,'name')&&stringField(root.data,'description'))
      add('character_card_v2');
    if(root.spec==='chara_card_v3'&&objectField(root,'data')&&
       stringField(root.data,'name')&&stringField(root.data,'description'))
      add('character_card_v3');
    if(stringField(root,'name')&&stringField(root,'description')&&
       stringField(root,'first_mes')&&stringField(root,'personality'))
      add('character_card_legacy_candidate');

    if(objectField(root,'entries')||arrayField(root,'entries')){
      const entries=Object.values(root.entries);
      if(entries.length>0&&entries.slice(0,16).every(e=>
        object(e)&&stringField(e,'content')&&
        (arrayField(e,'key')||arrayField(e,'keys'))))
        add('world_book_candidate');
    }
    if(arrayField(root,'prompts')&&arrayField(root,'prompt_order')&&
       root.prompts.length>0&&root.prompts.slice(0,16).every(p=>
         object(p)&&stringField(p,'identifier')))
      add('chat_completion_preset_candidate');

    if(stringField(root,'findRegex')&&stringField(root,'replaceString'))
      add('regex_script_candidate');

    if(arrayField(root,'tables')&&root.tables.length>0&&
       root.tables.slice(0,16).every(t=>object(t)&&
         (arrayField(t,'columns')||arrayField(t,'rows')||arrayField(t,'content'))))
      add('table_collection_candidate');

    if(arrayField(root,'columns')&&arrayField(root,'rows'))
      add('table_data_candidate');

    if(objectField(root,'sheets')&&Object.keys(root.sheets).length>0)
      add('spreadsheet_candidate');

    if(objectField(root,'mate')&&stringField(root.mate,'type')){
      const sheetKeys=Object.keys(root).filter(k=>/^sheet_[a-z0-9_]+$/i.test(k));
      if(sheetKeys.length>0&&sheetKeys.slice(0,16).every(k=>{
        const s=root[k];
        return object(s)&&stringField(s,'uid')&&stringField(s,'name')&&arrayField(s,'content');
      }))add('table_template_candidate');
    }

    if(objectField(root,'data')&&objectField(root.data,'character_book'))
      add('embedded_world_book_candidate');
  }
  if(Array.isArray(root)&&root.length>0&&root.slice(0,16).every(e=>
    object(e)&&stringField(e,'findRegex')&&stringField(e,'replaceString')))
    add('regex_script_collection_candidate');
  return Array.from(found);
}

// Examine inert JSON data only. No template expansion, script execution,
// regular-expression compilation from resource data, or external references.
function inspectJson(input){
  const base={
    executed:false,imported:false,networkAccess:false,
    safeToExecute:false,automaticImportAllowed:false
  };
  const reject=(status,extra={})=>({...base,status,...extra});
  if(!Buffer.isBuffer(input)&&!(input instanceof Uint8Array))
    return reject('invalid_input');
  const size=input.byteLength;
  if(!size)return reject('empty_input',{bytes:0});
  if(size>LIMITS.bytes)return reject('size_limit',{bytes:size});

  const bytes=Buffer.from(input);
  const sha256=createHash('sha256').update(bytes).digest('hex');
  const meta={bytes:size,sha256};
  let text;
  try{
    text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  }catch{
    return reject('invalid_utf8',meta);
  }
  if(!text.trim())return reject('empty_json',meta);
  if(text.includes('\u0000'))return reject('binary_or_nul',meta);
  if(/^\s*(?:<!doctype\s+html|<html\b|<head\b|<body\b)/i.test(text))
    return reject('html_instead_of_json',meta);

  let root;
  try{
    root=JSON.parse(text);
  }catch{
    // Do not serialize parser errors; they can include resource text.
    return reject('invalid_json',meta);
  }
  if(!object(root)&&!Array.isArray(root))
    return reject('unsupported_root',meta);

  const stack=[{value:root,depth:0}];
  let nodes=0,maxDepth=0,objects=0,arrays=0,strings=0;
  let pendingNodes=1;
  const flags=new Set();
  const note=x=>flags.add(x);
  const linkAudit={
    totalUrls:0,
    whitelistedCount:0,
    nonWhitelistedCount:0,
    fileUriCount:0,
    whitelistedHosts:new Set(),
    nonWhitelistedHosts:new Set()
  };
  while(stack.length){
    const {value,depth}=stack.pop();
    pendingNodes--;
    if(depth>LIMITS.depth)return reject('depth_limit',meta);
    if(++nodes>LIMITS.nodes)return reject('node_limit',meta);
    if(depth>maxDepth)maxDepth=depth;

    if(typeof value==='string'){
      strings++;
      if(value.length>LIMITS.stringUnits)return reject('string_limit',meta);
      if(/<\s*script\b|javascript\s*:|<\s*(?:iframe|object|embed)\b|\bon(?:load|error|click)\s*=/i.test(value))
        note('active_markup_indicator');
      if(/\b(?:eval|Function|setTimeout|setInterval)\s*\(|\b(?:document|window)\s*\./.test(value))
        note('script_text_indicator');
      if(/https?:\/\/|(?:^|\s)file:\/\//i.test(value)){
        note('external_reference_indicator');
        collectExternalLinks(value,linkAudit);
      }
      if(/\{\{[^{}\r\n]{1,200}\}\}/.test(value))
        note('template_expression_indicator');
      if(/(?:^|\s)\/(?:run|send|trigger|exec|import|fetch)(?=\s|$)/i.test(value))
        note('slash_command_indicator');
      if(/data:[a-z0-9.+/-]+;base64,/i.test(value))
        note('embedded_binary_indicator');
      continue;
    }
    if(typeof value==='number'&&!Number.isFinite(value))
      return reject('invalid_numeric_range',meta);
    if(!value||typeof value!=='object')continue;

    if(Array.isArray(value)){
      arrays++;
      if(nodes+pendingNodes+value.length>LIMITS.nodes)
        return reject('node_limit',meta);
      for(let i=0;i<value.length;i++){
        stack.push({value:value[i],depth:depth+1});
        pendingNodes++;
      }
      continue;
    }

    objects++;
    const keys=Object.keys(value);
    if(keys.length>LIMITS.keysPerObject)
      return reject('object_key_limit',meta);
    if(nodes+pendingNodes+keys.length>LIMITS.nodes)
      return reject('node_limit',meta);
    for(const key of keys){
      if(key.length>LIMITS.stringUnits)return reject('string_limit',meta);
      if(key==='__proto__'||key==='prototype'||key==='constructor')
        note('special_object_key');
      if(/^(?:script|scripts|javascript|js|onload|onerror|onclick|code|tavern_helper|script_library)$/i.test(key))
        note('script_field_indicator');
      if(/^(?:findRegex|replaceString|regex_scripts|regexScripts)$/i.test(key))
        note('regex_field_indicator');
      if(/^(?:password|token|authorization|api[_-]?key|secret|access[_-]?token)$/i.test(key))
        note('credential_field_indicator');
      if(/^(?:extensions|extension_settings)$/i.test(key))
        note('extension_configuration_indicator');
      stack.push({value:value[key],depth:depth+1});
      pendingNodes++;
    }
  }

  if(linkAudit.nonWhitelistedCount>0){
    note('non_whitelisted_external_link_indicator');
  }
  const candidates=identify(root);
  return {
    ...base,...meta,
    status:'parsed',
    rootType:Array.isArray(root)?'array':'object',
    structure:{nodes,maxDepth,objects,arrays,strings},
    candidates,
    identification:candidates.length?'structural_candidates':'unknown_schema',
    indicators:Array.from(flags).sort(),
    externalLinkAudit:{
      totalUrls:linkAudit.totalUrls,
      whitelistedCount:linkAudit.whitelistedCount,
      nonWhitelistedCount:linkAudit.nonWhitelistedCount,
      fileUriCount:linkAudit.fileUriCount,
      whitelistedHosts:Array.from(linkAudit.whitelistedHosts).sort(),
      nonWhitelistedHosts:Array.from(linkAudit.nonWhitelistedHosts).sort()
    },
    reviewRequired:true,
    formatValidated:false,
    originVerified:false
  };
}

module.exports={
  inspectJson,
  LIMITS,
  COMMUNITY_DOMAIN_WHITELIST,
  isWhitelistedCommunityHost
};