import { guardOriginAllowed } from './origins.js';
export function classify(ctx){
 const chat=ctx.chat,stored=ctx.chatMetadata?.sheets
 if(!Array.isArray(chat)||!chat.length||chat.some(m=>!m||m.dataTable||m.tableEditMatches?.length))return 'hold'
 const maps=chat.map(m=>m.hash_sheets)
 if(maps.some(m=>m!=null&&(typeof m!=='object'||Array.isArray(m))))return 'hold'
 if(stored==null||Array.isArray(stored)&&!stored.length)
  return maps.some(m=>m&&Object.keys(m).length)?'hold':'fresh'
 if(!Array.isArray(stored))return 'hold'
 const byId=new Map(),byHeader=new Map(),allTemplates=new Set(),aliases=new Map()
 for(const t of stored){
  if(!t||t.domain!=='chat'||!t.enable||typeof t.uid!=='string'||!t.uid||byId.has(t.uid)||
     typeof t.template!=='string'||!t.template||allTemplates.has(t.template))return 'hold'
  const h=t.hashSheet,c=t.cellHistory
  if(!Array.isArray(h)||h.length!==1||!Array.isArray(h[0])||!h[0].length||
     !Array.isArray(c)||c.length!==h[0].length)return 'hold'
  const cells=new Set(c.map(x=>x?.uid))
  if(cells.size!==c.length||new Set(h[0]).size!==cells.size||
     h[0].some(k=>typeof k!=='string'||!k||!cells.has(k)))return 'hold'
  const sig=JSON.stringify(h)
  if(byHeader.has(sig))return 'hold'
  byHeader.set(sig,t.uid);byId.set(t.uid,sig);allTemplates.add(t.template)
 }
 let latest
 for(let i=0;i<maps.length;i++){
  const map=maps[i]
  if(!map)continue
  if(chat[i].is_user)return 'hold'
  latest=map
  for(const [key,value] of Object.entries(map)){
   const owner=byHeader.get(JSON.stringify(value))
   if(!owner)return 'hold'
   if(byId.has(key)){if(owner!==key)return 'hold'}
   else if(aliases.has(key)&&aliases.get(key)!==owner)return 'hold'
   else aliases.set(key,owner)
  }
 }
 // Match the exact reference chosen by getLastSheetsPiece. Never reconstruct
 // from a union of partial snapshots or from the order of header aliases.
 if(!latest||[...byId.keys()].some(k=>!Object.hasOwn(latest,k)))return 'hold'
 return 'reuse'
}

// Isolated test origin only. No card identifier matching. The pinned plugin has
// one force=true call site, in onChatChanged. Manual template rebuilds call
// buildSheetsByTemplates directly, and ordinary reads use force=false.
export function install({BASE,USER},classify,counts){
 const original=BASE.initHashSheet
 if(typeof original!=='function')throw Error('missing table initializer')
 function guarded(force=false){
  if(force!==true)return original.apply(this,arguments)
  const c=USER.getContext()
  if(c?.groupId||!c?.chatId || !c.characters?.[c.characterId] || c.characters[c.characterId].avatar == null)return original.apply(this,arguments)
  let action='hold'
  try{action=classify(c)}catch{}
  counts[action]++
  if(action==='fresh')return original.apply(this,arguments)
  if(action==='hold' && !counts.warned) {
   counts.warned=true
   window.toastr?.warning('表格关联未能核实，已保留原有表格，请先核对存档。')
  }
  // No call to buildSheetsByTemplates or saveChat. For both "reuse" and
  // "hold", the caller performs its own ordinary updateSheetsView afterwards.
  return action==='reuse'?USER.getChatPiece()?.piece:undefined
 }
 BASE.initHashSheet=guarded
 counts.ready=true
 return ()=>{if(BASE.initHashSheet===guarded){BASE.initHashSheet=original;counts.ready=false;return true}return false}
}

function bootstrap(classify,install){
 if(window.top!==window||!guardOriginAllowed||window.__tableB2)return
 const base='/scripts/extensions/third-party/st-memory-enhancement/'
 const counts={ready:false,load:0,error:0,fresh:0,reuse:0,hold:0}
 const state=window.__tableB2={counts}
 // ST inserts an async module script. Its load event fires only after that
 // module and its manager dependency have been evaluated. Importing the exact
 // same URL resolves to that existing instance, without executing it twice.
 let called=false
 function loaded(e){
  if(e.target?.tagName!=='SCRIPT'||e.target.src!==location.origin+base+'index.js')return
  document.removeEventListener('load',loaded,true)
  if(called)return
  called=true;counts.load++
  import(location.origin+base+'core/manager.js').then(m=>{state.undo=install(m,classify,counts)}).catch(()=>{counts.error++})
 }
 document.addEventListener('load',loaded,true)
 const existing=[...document.scripts].find(e=>e.src===location.origin+base+'index.js')
 if(existing)loaded({target:existing})
}

bootstrap(classify,install)
