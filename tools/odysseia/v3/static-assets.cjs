'use strict';

const {createHash}=require('node:crypto');
const {inflateSync}=require('node:zlib');
const {
  inspectJson,
  COMMUNITY_DOMAIN_WHITELIST,
  isWhitelistedCommunityHost
}=require('./static-json.cjs');

const BASE=Object.freeze({
  executed:false,
  imported:false,
  networkAccess:false,
  safeToExecute:false,
  automaticImportAllowed:false
});

const PNG_SIG=Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);
const SEVEN_Z_SIG=Buffer.from([0x37,0x7a,0xbc,0xaf,0x27,0x1c]);
const RAR5_SIG=Buffer.from([0x52,0x61,0x72,0x21,0x1a,0x07,0x01,0x00]);
const RAR4_SIG=Buffer.from([0x52,0x61,0x72,0x21,0x1a,0x07,0x00]);

const PNG_LIMITS=Object.freeze({
  bytes:16*1024*1024,
  chunks:2048,
  textBytes:4*1024*1024,
  embeddedCards:4
});

const ARCHIVE_LIMITS=Object.freeze({
  bytes:32*1024*1024,
  entries:5000,
  maxUncompressedBytes:256*1024*1024,
  maxCompressionRatio:100
});

const EXEC_EXTS=new Set([
  'exe','dll','bat','cmd','ps1','vbs','vbe','js','mjs','cjs',
  'msi','scr','com','sh','py','html','htm','svg','hta','lnk'
]);
const NESTED_ARCHIVE_EXTS=new Set(['zip','7z','rar','tar','gz','tgz','bz2','xz']);
const SAFE_EXT_RE=/^[a-z0-9]{1,12}$/;

const reject=(status,extra={})=>({...BASE,status,...extra});

function toBuffer(input){
  if(!Buffer.isBuffer(input)&&!(input instanceof Uint8Array))return null;
  return Buffer.from(input);
}

function decodeBase64Payload(text,maxBytes){
  const cleaned=String(text||'').replace(/\s+/g,'');
  if(!cleaned||cleaned.length%4===1||!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned))
    return {ok:false,status:'invalid_base64'};
  const estBytes=Math.floor((cleaned.length*3)/4);
  if(estBytes>maxBytes)return {ok:false,status:'decoded_size_limit'};
  const decoded=Buffer.from(cleaned,'base64');
  if(!decoded.length)return {ok:false,status:'empty_decoded_payload'};
  if(decoded.length>maxBytes)return {ok:false,status:'decoded_size_limit'};
  return {ok:true,buffer:decoded};
}

function extractPngCardText(chunkType,data,maxBytes){
  const nul=data.indexOf(0x00);
  if(nul<=0||nul>79)return {matched:false,invalid:true};
  const keyword=data.toString('latin1',0,nul);
  if(keyword!=='chara'&&keyword!=='ccv3')return {matched:false,keyword};

  if(chunkType==='tEXt'){
    const raw=data.subarray(nul+1);
    if(raw.length>maxBytes*2)return {matched:true,keyword,ok:false,status:'text_chunk_size_limit'};
    return {matched:true,keyword,ok:true,text:raw.toString('latin1')};
  }

  if(chunkType==='zTXt'){
    if(nul+2>data.length)return {matched:true,keyword,ok:false,status:'malformed_ztxt'};
    const method=data[nul+1];
    if(method!==0)return {matched:true,keyword,ok:false,status:'unsupported_compression'};
    try{
      const inflated=inflateSync(data.subarray(nul+2),{maxOutputLength:maxBytes*2});
      return {matched:true,keyword,ok:true,text:inflated.toString('latin1')};
    }catch{
      return {matched:true,keyword,ok:false,status:'inflate_failed'};
    }
  }

  if(chunkType==='iTXt'){
    if(nul+3>data.length)return {matched:true,keyword,ok:false,status:'malformed_itxt'};
    const compFlag=data[nul+1];
    const compMethod=data[nul+2];
    const langEnd=data.indexOf(0x00,nul+3);
    if(langEnd<0)return {matched:true,keyword,ok:false,status:'malformed_itxt'};
    const transEnd=data.indexOf(0x00,langEnd+1);
    if(transEnd<0)return {matched:true,keyword,ok:false,status:'malformed_itxt'};
    const body=data.subarray(transEnd+1);
    if(compFlag===0){
      if(body.length>maxBytes*2)return {matched:true,keyword,ok:false,status:'text_chunk_size_limit'};
      return {matched:true,keyword,ok:true,text:body.toString('utf8')};
    }
    if(compFlag===1){
      if(compMethod!==0)return {matched:true,keyword,ok:false,status:'unsupported_compression'};
      try{
        const inflated=inflateSync(body,{maxOutputLength:maxBytes*2});
        return {matched:true,keyword,ok:true,text:inflated.toString('utf8')};
      }catch{
        return {matched:true,keyword,ok:false,status:'inflate_failed'};
      }
    }
    return {matched:true,keyword,ok:false,status:'malformed_itxt'};
  }

  return {matched:false};
}

// Inspect inert PNG bytes in memory. Parses chunk headers and optional
// SillyTavern character card text chunks (chara / ccv3) without executing
// or returning untrusted character text.
function inspectPng(input){
  const bytes=toBuffer(input);
  if(!bytes)return reject('invalid_input');
  const size=bytes.byteLength;
  if(!size)return reject('empty_input',{bytes:0});
  if(size>PNG_LIMITS.bytes)return reject('size_limit',{bytes:size});

  const sha256=createHash('sha256').update(bytes).digest('hex');
  const meta={bytes:size,sha256};

  if(size<8||!bytes.subarray(0,8).equals(PNG_SIG))
    return reject('not_png',meta);
  if(size<33)return reject('truncated_png',meta);

  let offset=8;
  let chunkCount=0;
  let textChunks=0;
  let image=null;
  let sawIend=false;
  let trailingBytes=0;
  const embeddedCards=[];
  const candidateSet=new Set();
  const flags=new Set();
  const pngLinks={
    totalUrls:0,
    whitelistedCount:0,
    nonWhitelistedCount:0,
    fileUriCount:0,
    whitelistedHosts:new Set(),
    nonWhitelistedHosts:new Set()
  };

  while(offset<size){
    if(offset+12>size)return reject('truncated_png',meta);
    const len=bytes.readUInt32BE(offset);
    if(len>0x7fffffff||offset+12+len>size)return reject('truncated_png',meta);
    const type=bytes.toString('ascii',offset+4,offset+8);
    if(!/^[A-Za-z]{4}$/.test(type))return reject('invalid_chunk_type',meta);

    if(++chunkCount>PNG_LIMITS.chunks)return reject('chunk_limit',meta);
    const data=bytes.subarray(offset+8,offset+8+len);
    const nextOffset=offset+12+len;

    if(chunkCount===1){
      if(type!=='IHDR'||len!==13)return reject('missing_ihdr',meta);
      const width=data.readUInt32BE(0);
      const height=data.readUInt32BE(4);
      const bitDepth=data[8];
      const colorType=data[9];
      if(!width||!height)return reject('invalid_ihdr',meta);
      image={width,height,bitDepth,colorType};
    }

    if(type==='tEXt'||type==='zTXt'||type==='iTXt'){
      textChunks++;
      const extracted=extractPngCardText(type,data,PNG_LIMITS.textBytes);
      if(extracted.invalid){
        flags.add('malformed_text_chunk_indicator');
      }else if(extracted.matched){
        if(embeddedCards.length>=PNG_LIMITS.embeddedCards){
          flags.add('embedded_card_limit_indicator');
        }else if(!extracted.ok){
          flags.add('embedded_card_decode_failed');
          embeddedCards.push({
            chunkType:type,
            keyword:extracted.keyword,
            status:extracted.status
          });
        }else{
          const b64=decodeBase64Payload(extracted.text,PNG_LIMITS.textBytes);
          if(!b64.ok){
            flags.add('embedded_card_decode_failed');
            embeddedCards.push({
              chunkType:type,
              keyword:extracted.keyword,
              status:b64.status
            });
          }else{
            const summary=inspectJson(b64.buffer);
            embeddedCards.push({
              chunkType:type,
              keyword:extracted.keyword,
              status:summary.status,
              bytes:summary.bytes,
              sha256:summary.sha256,
              candidates:summary.candidates||[],
              identification:summary.identification||'rejected',
              indicators:summary.indicators||[]
            });
            if(summary.status==='parsed'){
              candidateSet.add('png_character_card_candidate');
              for(const c of summary.candidates||[])candidateSet.add(c);
              for(const f of summary.indicators||[])flags.add(f);
              if(summary.externalLinkAudit){
                pngLinks.totalUrls+=summary.externalLinkAudit.totalUrls||0;
                pngLinks.whitelistedCount+=summary.externalLinkAudit.whitelistedCount||0;
                pngLinks.nonWhitelistedCount+=summary.externalLinkAudit.nonWhitelistedCount||0;
                pngLinks.fileUriCount+=summary.externalLinkAudit.fileUriCount||0;
                for(const h of summary.externalLinkAudit.whitelistedHosts||[])
                  if(pngLinks.whitelistedHosts.size<64)pngLinks.whitelistedHosts.add(h);
                for(const h of summary.externalLinkAudit.nonWhitelistedHosts||[])
                  if(pngLinks.nonWhitelistedHosts.size<64)pngLinks.nonWhitelistedHosts.add(h);
              }
            }else{
              flags.add('embedded_card_json_rejected');
            }
          }
        }
      }
    }

    offset=nextOffset;
    if(type==='IEND'){
      if(len!==0)return reject('invalid_iend',meta);
      sawIend=true;
      trailingBytes=size-offset;
      if(trailingBytes>0)flags.add('trailing_data_after_iend');
      break;
    }
  }

  if(!image||!sawIend)return reject('truncated_png',meta);

  const candidates=Array.from(candidateSet);
  return {
    ...BASE,
    ...meta,
    status:'parsed',
    format:'png',
    image,
    chunks:{
      total:chunkCount,
      textChunks,
      embeddedCardChunks:embeddedCards.length,
      trailingBytes
    },
    embeddedCards,
    candidates,
    identification:candidates.length?'structural_candidates':'plain_png',
    indicators:Array.from(flags).sort(),
    externalLinkAudit:{
      totalUrls:pngLinks.totalUrls,
      whitelistedCount:pngLinks.whitelistedCount,
      nonWhitelistedCount:pngLinks.nonWhitelistedCount,
      fileUriCount:pngLinks.fileUriCount,
      whitelistedHosts:Array.from(pngLinks.whitelistedHosts).sort(),
      nonWhitelistedHosts:Array.from(pngLinks.nonWhitelistedHosts).sort()
    },
    reviewRequired:true,
    formatValidated:false,
    originVerified:false
  };
}

function findZipEocd(bytes){
  const minOffset=Math.max(0,bytes.length-22-65535);
  for(let pos=bytes.length-22;pos>=minOffset;pos--){
    if(bytes.readUInt32LE(pos)===0x06054b50){
      const commentLen=bytes.readUInt16LE(pos+20);
      if(pos+22+commentLen===bytes.length)return pos;
    }
  }
  return -1;
}

function classifyEntryName(name){
  const traversal=
    name.includes('\u0000')||
    name.startsWith('/')||
    name.startsWith('\\')||
    /^[A-Za-z]:/.test(name)||
    name.split(/[\\/]+/).some(seg=>seg==='..');

  const isDir=name.endsWith('/')||name.endsWith('\\');
  if(isDir)return {isDir:true,traversal,ext:null};

  const base=name.split(/[\\/]/).pop()||'';
  const dot=base.lastIndexOf('.');
  if(dot<=0||dot===base.length-1)return {isDir:false,traversal,ext:'none'};
  const rawExt=base.slice(dot+1).toLowerCase();
  const ext=SAFE_EXT_RE.test(rawExt)?rawExt:'other';
  return {isDir:false,traversal,ext};
}

// Inspect inert archive bytes in memory without extracting any files.
// Parses ZIP central directory metadata; identifies 7z/RAR headers conservatively.
function inspectArchive(input){
  const bytes=toBuffer(input);
  if(!bytes)return reject('invalid_input');
  const size=bytes.byteLength;
  if(!size)return reject('empty_input',{bytes:0});
  if(size>ARCHIVE_LIMITS.bytes)return reject('size_limit',{bytes:size});

  const sha256=createHash('sha256').update(bytes).digest('hex');
  const meta={bytes:size,sha256};

  if(size>=8&&bytes.subarray(0,6).equals(SEVEN_Z_SIG)){
    return {
      ...BASE,
      ...meta,
      status:'parsed',
      format:'7z',
      version:{major:bytes[6],minor:bytes[7]},
      inspectionScope:'header_only',
      extracted:false,
      indicators:['uninspected_archive_entries'],
      reviewRequired:true,
      formatValidated:false,
      originVerified:false
    };
  }

  if(size>=8&&bytes.subarray(0,8).equals(RAR5_SIG)){
    return {
      ...BASE,
      ...meta,
      status:'parsed',
      format:'rar',
      version:5,
      inspectionScope:'header_only',
      extracted:false,
      indicators:['uninspected_archive_entries'],
      reviewRequired:true,
      formatValidated:false,
      originVerified:false
    };
  }

  if(size>=7&&bytes.subarray(0,7).equals(RAR4_SIG)){
    return {
      ...BASE,
      ...meta,
      status:'parsed',
      format:'rar',
      version:4,
      inspectionScope:'header_only',
      extracted:false,
      indicators:['uninspected_archive_entries'],
      reviewRequired:true,
      formatValidated:false,
      originVerified:false
    };
  }

  if(size<22)return reject('not_archive',meta);
  const leadSig=bytes.readUInt32LE(0);
  const isZipLead=leadSig===0x04034b50||leadSig===0x06054b50||leadSig===0x08074b50;
  const eocdPos=findZipEocd(bytes);
  if(!isZipLead||eocdPos<0)return reject('not_archive',meta);

  const diskNum=bytes.readUInt16LE(eocdPos+4);
  const cdStartDisk=bytes.readUInt16LE(eocdPos+6);
  const entriesOnDisk=bytes.readUInt16LE(eocdPos+8);
  const totalEntries=bytes.readUInt16LE(eocdPos+10);
  const cdSize=bytes.readUInt32LE(eocdPos+12);
  const cdOffset=bytes.readUInt32LE(eocdPos+16);

  if(diskNum!==0||cdStartDisk!==0||entriesOnDisk!==totalEntries)
    return reject('multi_disk_zip_unsupported',meta);
  if(totalEntries===0xffff||cdSize===0xffffffff||cdOffset===0xffffffff)
    return reject('zip64_unsupported',meta);
  if(totalEntries>ARCHIVE_LIMITS.entries)
    return reject('entry_limit',meta);
  if(cdOffset+cdSize>eocdPos)
    return reject('invalid_zip_central_directory',meta);

  let pos=cdOffset;
  const cdEnd=cdOffset+cdSize;
  let parsedEntries=0;
  let files=0;
  let directories=0;
  let encrypted=0;
  let compressedBytes=0;
  let uncompressedBytes=0;
  const extensions=Object.create(null);
  const flags=new Set();

  while(pos<cdEnd){
    if(pos+46>cdEnd)return reject('invalid_zip_central_directory',meta);
    if(bytes.readUInt32LE(pos)!==0x02014b50)
      return reject('invalid_zip_central_directory',meta);

    const gpFlag=bytes.readUInt16LE(pos+8);
    const compSize=bytes.readUInt32LE(pos+20);
    const uncompSize=bytes.readUInt32LE(pos+24);
    const nameLen=bytes.readUInt16LE(pos+28);
    const extraLen=bytes.readUInt16LE(pos+30);
    const commentLen=bytes.readUInt16LE(pos+32);
    const extAttr=bytes.readUInt32LE(pos+38);

    const nextPos=pos+46+nameLen+extraLen+commentLen;
    if(nextPos>cdEnd)return reject('invalid_zip_central_directory',meta);

    const name=bytes.toString('utf8',pos+46,pos+46+nameLen);
    const info=classifyEntryName(name);

    parsedEntries++;
    if(parsedEntries>ARCHIVE_LIMITS.entries)return reject('entry_limit',meta);

    if((gpFlag&1)!==0){
      encrypted++;
      flags.add('encrypted_entry_indicator');
    }
    if((((extAttr>>>16)&0o170000)===0o120000)){
      flags.add('symlink_entry_indicator');
    }
    if(info.traversal)flags.add('path_traversal_indicator');

    if(info.isDir){
      directories++;
    }else{
      files++;
      extensions[info.ext]=(extensions[info.ext]||0)+1;
      if(EXEC_EXTS.has(info.ext))flags.add('executable_or_script_entry_indicator');
      if(NESTED_ARCHIVE_EXTS.has(info.ext))flags.add('nested_archive_indicator');
    }

    compressedBytes+=compSize;
    uncompressedBytes+=uncompSize;
    pos=nextPos;
  }

  if(parsedEntries!==totalEntries)
    return reject('zip_entry_count_mismatch',meta);

  if(uncompressedBytes>ARCHIVE_LIMITS.maxUncompressedBytes)
    flags.add('uncompressed_size_limit_indicator');
  if(compressedBytes>0&&uncompressedBytes/compressedBytes>ARCHIVE_LIMITS.maxCompressionRatio)
    flags.add('high_compression_ratio_indicator');
  else if(compressedBytes===0&&uncompressedBytes>0)
    flags.add('high_compression_ratio_indicator');

  return {
    ...BASE,
    ...meta,
    status:'parsed',
    format:'zip',
    inspectionScope:'central_directory_only',
    extracted:false,
    entries:{
      total:parsedEntries,
      files,
      directories,
      encrypted,
      extensions:{...extensions}
    },
    sizes:{
      compressedBytes,
      uncompressedBytes
    },
    indicators:Array.from(flags).sort(),
    reviewRequired:true,
    formatValidated:false,
    originVerified:false
  };
}

function inspectResource(input){
  const bytes=toBuffer(input);
  if(!bytes)return reject('invalid_input');
  if(!bytes.byteLength)return reject('empty_input',{bytes:0});

  if(bytes.byteLength>=8&&bytes.subarray(0,8).equals(PNG_SIG))
    return inspectPng(bytes);
  if(bytes.byteLength>=6&&bytes.subarray(0,6).equals(SEVEN_Z_SIG))
    return inspectArchive(bytes);
  if(bytes.byteLength>=7&&(bytes.subarray(0,7).equals(RAR4_SIG)||(bytes.byteLength>=8&&bytes.subarray(0,8).equals(RAR5_SIG))))
    return inspectArchive(bytes);
  if(bytes.byteLength>=22){
    const sig=bytes.readUInt32LE(0);
    if(sig===0x04034b50||sig===0x06054b50||sig===0x08074b50)
      return inspectArchive(bytes);
  }
  return inspectJson(bytes);
}

module.exports={
  inspectPng,
  inspectArchive,
  inspectResource,
  PNG_LIMITS,
  ARCHIVE_LIMITS,
  COMMUNITY_DOMAIN_WHITELIST,
  isWhitelistedCommunityHost
};