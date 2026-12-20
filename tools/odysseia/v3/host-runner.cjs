'use strict';

const fs=require('node:fs');
const path=require('node:path');
const {createReader}=require('./loom-reader.cjs');
const {createHostExecutor,buildConfirmationPrompt}=require('./host-executor.cjs');
const {
  createSelectVersionDispatcher,
  createWaitingForReplyConfirm
}=require('./dom-dispatcher.cjs');
const {inspectJson}=require('./static-json.cjs');
const {inspectPng,inspectArchive,inspectResource}=require('./static-assets.cjs');
const {downloadAndInspect,validateDownloadUrl}=require('./downloader.cjs');

function assertStoreRoot(storeRoot){
  if(typeof storeRoot!=='string'||!storeRoot||!path.isAbsolute(storeRoot))
    throw new TypeError('Existing absolute storeRoot directory required');
  let st;
  try{
    st=fs.lstatSync(storeRoot);
  }catch{
    throw new Error('storeRoot directory does not exist');
  }
  if(!st.isDirectory()||st.isSymbolicLink())
    throw new Error('storeRoot must be a real directory');
}

// Unified trusted-host facade for Odysseia V3.
// Reuses an existing initialized Loom controller; never creates a second
// production Loom runtime or auto-creates reservation directories.
function createOdysseiaV3Host({
  controller,
  storeRoot,
  confirm,
  dispatch,
  waitingConfirmOptions,
  clock,
  makeOperationId,
  sleep
}={}){
  if(typeof controller?.processToolCall!=='function')
    throw new TypeError('Initialized Loom controller required');
  assertStoreRoot(storeRoot);

  const reader=createReader(controller);
  const confirmHandler=typeof confirm==='function'
    ?confirm
    :createWaitingForReplyConfirm(waitingConfirmOptions);
  const dispatchHandler=typeof dispatch==='function'
    ?dispatch
    :createSelectVersionDispatcher(controller);

  const executor=createHostExecutor({
    controller,
    storeRoot,
    confirm:confirmHandler,
    dispatch:dispatchHandler,
    clock,
    makeOperationId,
    sleep
  });

  return Object.freeze({
    readPage:reader.readPage,
    readResources:reader.readResources,
    checkSelection:reader.checkSelection,
    executeSelectVersion:executor.executeSelectVersion,
    buildConfirmationPrompt,
    inspectResource,
    inspectJson,
    inspectPng,
    inspectArchive,
    validateDownloadUrl,
    downloadAndInspect
  });
}

module.exports={createOdysseiaV3Host,assertStoreRoot,validateDownloadUrl,downloadAndInspect};