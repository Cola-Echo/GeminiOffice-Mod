import {createHash} from 'node:crypto';
import {IMAGE_PROTOCOL} from './image-wire.mjs';

// Only repeatable observations may be re-read for another page of matches.
const searchable=new Set([
  'office.inspect','office.inspect_many','office.lookup_records','office.project_context','office.status',
  'office.files','office.web_fetch','office.query','office.code_context',
  'office.browser','office.exec_pty',
  'desktop-commander.read_file','desktop-commander.read_multiple_files','desktop-commander.get_file_info',
  'desktop-commander.list_directory','desktop-commander.list_processes','desktop-commander.list_sessions',
  'windows.Snapshot','windows.Window','windows.App'
]);
// Tools whose other actions mutate state: result_view is accepted ONLY for these read-only actions,
// because a cache miss re-runs the original call. Mutating windows.Window(act/restore/rebind/watch/cancel),
// office.files(write_text/write_bytes/mkdir/copy/move/rename/trash/extract/compress),
// office.web_fetch(POST/PUT/PATCH/DELETE/save_path/async_wait), office.exec_pty(run/start/stop),
// windows.App(!find) are never searchable here; long output of mutating calls is read via office.read_spill.
export const READ_ONLY_VIEW_ACTIONS=Object.freeze({
  'office.browser':Object.freeze(['snapshot','extract','tabs','status','diagnostics','network','downloads']),
  'office.exec_pty':Object.freeze(['logs','status','list']),
  'office.files':Object.freeze(['list','find','archive_list','read_text','read_ranges','grep','symbols','bulk_summary']),
  'windows.Window':Object.freeze(['list','snapshot','find_file','read_text','find_text','status'])
});
const WEB_FETCH_READ_ONLY_METHODS=new Set(['GET','HEAD']);
export function resultViewAllowed(tool,args) {
  if (!searchable.has(tool)) return false;
  if (tool==='windows.App') {
    return args?.mode==='find';
  }
  if (tool==='office.web_fetch') {
    const rawMethod=args?.method;
    const method=rawMethod==null?'GET':(typeof rawMethod==='string'?rawMethod.trim().toUpperCase():'');
    return WEB_FETCH_READ_ONLY_METHODS.has(method) && !args?.save_path && !args?.async_wait;
  }
  if (tool==='office.inspect') {
    return String(args?.mode || '').toLowerCase()!=='extract_to_file' && !args?.output_to_file && !args?.output_path;
  }
  if (tool==='office.code_context') {
    return String(args?.mode || '').toLowerCase()!=='undo';
  }
  const allowed=READ_ONLY_VIEW_ACTIONS[tool];
  if (!allowed) return true;
  if (tool==='office.exec_pty' && Object.hasOwn(args || {},'command')) return false;
  if (tool==='office.browser' && args?.output_to_file) return false;
  return typeof args?.action==='string' && allowed.includes(args.action);
}
export function assertResultViewAllowed(tool,args) {
  if (tool==='windows.App' && !resultViewAllowed(tool,args)) {
    throw Error('windows.App 仅 mode=find 支持回执内查找（只读动作）。');
  }
  if (tool==='office.web_fetch' && !resultViewAllowed(tool,args)) {
    throw Error('office.web_fetch 仅无 save_path/async_wait 的 GET/HEAD 请求支持回执内查找（只读动作）。');
  }
  const allowed=READ_ONLY_VIEW_ACTIONS[tool];
  if (allowed && !resultViewAllowed(tool,args))
    throw Error(`${tool} 仅 action=${allowed.join('/')} 支持回执内查找（只读动作）。`);
}
const schema={type:'object',additionalProperties:false,required:['find'],properties:{
  find:{type:'string',minLength:1,maxLength:160,description:'回执内不区分大小写查找原文'},
  limit:{type:'integer',minimum:1,maximum:20},
  cursor:{type:'string'}
}};

export function addResultView(namespace,tool) {
  if (searchable.has(namespace+'.'+tool.name) && !tool.outputSchema && tool.inputSchema?.properties &&
      !Object.hasOwn(tool.inputSchema.properties,'result_view')) {
    const fullName=namespace+'.'+tool.name;
    tool.inputSchema.properties.result_view=namespace==='office' && tool.name==='inspect' ?
      {anyOf:[schema,{type:'string',enum:['full']}],description:'full 未筛选预览，或 {find,limit,cursor}'} :
      fullName==='windows.App' ?
      {...schema,description:'仅 mode=find 支持'} :
      fullName==='office.web_fetch' ?
      {...schema,description:'仅无 save_path/async_wait 的 GET/HEAD 支持'} :
      READ_ONLY_VIEW_ACTIONS[fullName] ?
      {...schema,description:'仅 action='+READ_ONLY_VIEW_ACTIONS[fullName].join('/')+' 支持'} : schema;
    return true;
  }
  return false;
}

export function parseResultView(option,tool) {
  if(tool==='office.inspect' && option==='full')return {unfiltered:true};
  if (!option || typeof option!=='object' || Array.isArray(option) ||
      Object.keys(option).some(k=>!Object.hasOwn(schema.properties,k))) throw Error('result_view 只接受 find、limit、cursor');
  const {find,limit=6,cursor}=option;
  if (typeof find!=='string' || !find.trim() || find.length>160 || /[\r\n]/.test(find)) throw Error('find 需要 1–160 个字符的单行原文');
  if (!Number.isInteger(limit) || limit<1 || limit>20) throw Error('limit 需要 1–20 的整数');
  if (cursor!==undefined && (typeof cursor!=='string' || !/^[a-f0-9]{64}\.[1-9]\d{0,7}$/.test(cursor))) throw Error('请使用上一页原样返回的 next_cursor');
  return {find,limit,cursor};
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value!=='object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));
}

const VOLATILE_DEEP_KEYS=new Set(['image_receipt_ids']);
const VOLATILE_ROOT_KEYS=new Set(['timings_ms','elapsed_ms']);

function stripVolatileForHash(value,depth=0) {
  if (Array.isArray(value)) return value.map(item=>stripVolatileForHash(item,depth+1));
  if (!value || typeof value!=='object') return value;
  const out={};
  for (const key of Object.keys(value).sort()) {
    if (VOLATILE_DEEP_KEYS.has(key)) continue;
    if (depth===0 && VOLATILE_ROOT_KEYS.has(key)) continue;
    out[key]=stripVolatileForHash(value[key],depth+1);
  }
  return out;
}

function normalizeForHash(text) {
  const parsed=parseDocument(text);
  if (parsed===undefined || parsed===null || typeof parsed!=='object') return text;
  return JSON.stringify(stripVolatileForHash(parsed,0));
}

export function createResultViewCache({ttlMs=120_000,maxEntries=32,maxBytes=16*1024*1024}={}) {
  const store=new Map();
  const byteSizes=new WeakMap();
  let totalBytes=0;
  function makeKey(tool,args,find,digest) {
    return createHash('sha256').update(JSON.stringify([tool,canonical(args || {}),find,digest])).digest('hex');
  }
  function removeKey(key) {
    const entry=store.get(key);
    if (!entry) return;
    totalBytes=Math.max(0,totalBytes-entry.bytes);
    store.delete(key);
  }
  function prune(now=Date.now()) {
    for (const [k,v] of store) {
      if (now>v.expiresAt) removeKey(k);
    }
    while (store.size>maxEntries || totalBytes>maxBytes) {
      const oldest=store.keys().next().value;
      if (oldest===undefined) break;
      removeKey(oldest);
    }
  }
  return {
    get(tool,args,view,now=Date.now()) {
      if (!view?.cursor || !view?.find) return null;
      const [digest]=String(view.cursor).split('.');
      if (!digest) return null;
      const key=makeKey(tool,args,view.find,digest);
      const entry=store.get(key);
      if (!entry) return null;
      if (now>entry.expiresAt) {removeKey(key);return null;}
      store.delete(key);
      store.set(key,entry);
      return entry.result;
    },
    set(tool,args,view,rawResult,viewedResult,now=Date.now()) {
      if (!view?.find || !rawResult || !viewedResult || viewedResult.isError) return false;
      const first=viewedResult.content?.[0];
      if (!first || first.type!=='text') return false;
      const body=parseDocument(first.text);
      if (!body || typeof body.next_cursor!=='string') return false;
      const [digest]=body.next_cursor.split('.');
      if (!digest) return false;
      const key=makeKey(tool,args,view.find,digest);
      const existing=store.get(key);
      if (existing && existing.result===rawResult) {
        existing.expiresAt=now+ttlMs;
        store.delete(key);
        store.set(key,existing);
        prune(now);
        return true;
      }
      let bytes=(typeof rawResult==='object' && rawResult!==null)?byteSizes.get(rawResult):undefined;
      if (bytes===undefined) {
        bytes=Buffer.byteLength(JSON.stringify(rawResult));
        if (typeof rawResult==='object' && rawResult!==null) byteSizes.set(rawResult,bytes);
      }
      if (bytes>maxBytes) return false;
      removeKey(key);
      store.set(key,{result:rawResult,bytes,expiresAt:now+ttlMs});
      totalBytes+=bytes;
      prune(now);
      return true;
    },
    clear() {store.clear();totalBytes=0;},
    get size() {return store.size;}
  };
}

function parseDocument(text) {
  if (!/^\s*[\[{]/.test(text)) return;
  try {return JSON.parse(text);} catch {return;}
}

function fileRange(text) {
  const forward=/^\[Reading (\d+) lines from (?:start|line (\d+))(?: \(total: (\d+) lines, (\d+) remaining\))?\]\r?\n\r?\n/.exec(text);
  if (forward) return {body:text.slice(forward[0].length),offset:Number(forward[2] || 0),length:Number(forward[1]),remaining:Number(forward[4] || 0)};
  const tail=/^\[Reading last (\d+) lines \(total: (\d+) lines\)\]\r?\n\r?\n/.exec(text);
  if (tail) return {body:text.slice(tail[0].length),offset:Number(tail[2])-Number(tail[1]),length:Number(tail[1]),remaining:0};
}

function bundleIndex(summary) {
  const files=new Map();
  for (const line of summary.split(/\r?\n/)) {
    const split=line.indexOf(': ');
    if (split<0) continue;
    const kind=line.slice(split+2);
    if (kind.startsWith('Error - ')) return null;
    const pdf=/^PDF file with (\d+) pages$/.exec(kind);
    files.set(line.slice(0,split),pdf?Number(pdf[1]):0);
  }
  return files;
}

// Office previews can begin partway through either a file or a worksheet.
function previewPositions(section,key,args) {
  if (typeof section.path!=='string' || !Array.isArray(section[key])) return;
  if (key==='rows' && Number.isSafeInteger(section.first_row) && Number.isSafeInteger(section.first_column))
    return {axis:'row',first:section.first_row,next:{axis:'column',first:section.first_column}};
  if (key==='lines') {
    const request=Array.isArray(args.requests)?args.requests[section.index]:args;
    if (request) return {axis:'line',first:Math.max(0,Number(request.offset) || 0)+1};
  }
}

function excerpt(value, position, length) {
  const start=Math.max(0,position-100), end=Math.min(value.length,position+length+160);
  return (start?'…':'')+value.slice(start,end)+(end<value.length?'…':'');
}

const IMAGE_ENVELOPE_RE=new RegExp(`^\\[\\[${IMAGE_PROTOCOL} \\{[^\\n]+\\}\\]\\]$`);
const IMAGE_FOOTER_PREFIX='截图须以 Gemini 实际收到的图片附件为准';

function response(body,isError=false,extraBlocks=[]) {
  return {content:[{type:'text',text:JSON.stringify(body)},...extraBlocks],...(isError?{isError:true}:{})};
}

const locatorKeys=new Set(['path','file','filePath','filename','sheet','page','paragraph','table','row','column','line','lineNumber','pageNumber']);
function sourceLocation(value,inherited) {
  if (Array.isArray(value)) return inherited;
  let location=inherited;
  for (const key of Object.keys(value)) {
    const item=value[key];
    if (!locatorKeys.has(key) || !(typeof item==='number' || typeof item==='string' && item.length>0 && item.length<=240)) continue;
    if (location===inherited) location={...inherited};
    location[key]=item;
  }
  return location;
}

export function viewResult(result,tool,args,view) {
  if(tool==='office.inspect' && view?.unfiltered && !result?.isError && result?.content?.length){
    const note='本次回执为当前读取范围的未筛选预览。其他工作表需指定 sheet；有 next_offset 或 next_column 时分别传 offset 或 column。长段落按 text_continuations 的 offset/text_offset 续读，表格长文本可能仅显示摘要。';
    const first=result.content[0],data=first?.type==='text' && parseDocument(first.text);
    if(data && !Array.isArray(data)){
      if(data.ok===false)return result;
      const page={...data,result_view_note:note};
      return {...result,content:[{...first,text:JSON.stringify(page)},...result.content.slice(1)],
        ...(result.structuredContent?{structuredContent:{...result.structuredContent,result_view_note:note}}:{})};
    }
    return {...result,content:[...result.content,{type:'text',text:note}]};
  }
  if (!view || result?.isError || !result?.content?.length) return result;
  if (result.content.some(block=>block.annotations?.audience)) return result;
  const hasValidEnvelope=result.content.some(block=>block.type==='text' && typeof block.text==='string' && IMAGE_ENVELOPE_RE.test(block.text));
  const searchableBlocks=[];
  const mediaBlocks=[];
  for (const block of result.content) {
    if (block.type==='image') {
      if (!hasValidEnvelope) return result;
      mediaBlocks.push(block);
    } else if (block.type==='text' && typeof block.text==='string') {
      if (IMAGE_ENVELOPE_RE.test(block.text) || block.text.startsWith(IMAGE_FOOTER_PREFIX)) {
        mediaBlocks.push(block);
      } else if (block.text.includes('[['+IMAGE_PROTOCOL+' ')) {
        return result;
      } else {
        searchableBlocks.push(block);
      }
    } else {
      return result;
    }
  }
  if (!searchableBlocks.length) return result;
  const texts=searchableBlocks.map(block=>block.text);
  const multiFile=tool==='desktop-commander.read_multiple_files';
  const officePreview=tool==='office.inspect' || tool==='office.inspect_many';
  if (texts.reduce((n,s)=>n+s.length,0)>4*1024*1024) return response({error:'回执超过一次定位范围，请缩小原工具的读取范围再查。'},true);
  const files=multiFile?bundleIndex(texts[0]):null;
  if (multiFile && !files) return result;
  const hash=createHash('sha256').update(JSON.stringify([tool,canonical(args),view.find]));
  for (const value of texts) {
    const normalized=normalizeForHash(value);
    hash.update(String(Buffer.byteLength(normalized))+':').update(normalized);
  }
  const digest=hash.digest('hex');
  const [previous,skip='0']=(view.cursor || '').split('.');
  if (previous && previous!==digest) return response({status:'source_changed',error:'原工具的回执、查询条件或来源已变化。请去掉 cursor，从当前内容重新定位。'},true);
  const offset=Number(skip), matches=[], upstream=[];
  const needle=new RegExp(view.find.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'iu');
  let count=0;
  function address(block,path) {
    if (path===undefined) return {block};
    return path.length<=500?{block,path}:{block,path:'…'+path.slice(-499),path_truncated:true};
  }
  function tsvRowLocator(container) {
    if (!container || typeof container!=='object' || Array.isArray(container)) return null;
    if (typeof container.cols!=='string' || !container.cols.includes('\t')) return null;
    const cols=container.cols.split('\t');
    const relIdx=cols.findIndex(c=>c==='rel' || c==='relative_path' || c==='path');
    const lineIdx=cols.findIndex(c=>c==='line');
    if (relIdx<0 && lineIdx<0) return null;
    const rawRoot=typeof container.root==='string' && container.root
      ? container.root
      : (typeof container.directory==='string' && container.directory ? container.directory : '');
    const baseRoot=rawRoot.replace(/[\\/]+$/,'');
    return (rawLine,baseLocation)=>{
      const cells=rawLine.split('\t');
      const extra={};
      if (relIdx>=0 && cells[relIdx]) {
        const rel=cells[relIdx];
        extra.path=baseRoot && !/^(?:[A-Za-z]:[\\/]|[\\/])/.test(rel) ? `${baseRoot}/${rel}` : rel;
      }
      if (lineIdx>=0 && /^\d+$/.test(cells[lineIdx] || '')) {
        extra.line=Number(cells[lineIdx]);
      }
      if (!Object.keys(extra).length) return baseLocation;
      return {...baseLocation,...extra};
    };
  }
  function scanLines(value,block,path,keyMatches=false,location,fileOffset,rowLocator=null) {
    let start=0,line=1;
    while (start<=value.length) {
      const lf=value.indexOf('\n',start), end=lf<0?value.length:lf;
      const raw=value.slice(start,end).replace(/\r$/,'');
      const hit=needle.exec(raw);
      if (hit || keyMatches && line===1) {
        if (count>=offset && matches.length<view.limit) {
          let source=fileOffset===undefined?location:{...location,line:fileOffset+line};
          if (rowLocator) source=rowLocator(raw,source);
          matches.push({...address(block,path),line,...(source?{source}:{}),text:excerpt(raw,hit?.index || 0,hit?.[0].length || 0)});
        }
        count++;
      }
      if (lf<0) break;
      line++;start=lf+1;
    }
  }
  function scanJson(value,block,path,key,depth,location,positions,rowLocator=null) {
    if (value!==null && typeof value==='object') {
      if (depth>=64) throw Error('回执嵌套过深，请缩小原工具的读取范围再查。');
      const nextLocation=sourceLocation(value,location);
      const tableLocator=tsvRowLocator(value);
      for (const child in value) {
        if (!Object.hasOwn(value,child)) continue;
        const segment=child.replace(/~/g,'~0').replace(/\//g,'~1');
        const at=positions && Array.isArray(value);
        const childLocation=at?{...nextLocation,[positions.axis]:positions.first+Number(child)}:nextLocation;
        const childPositions=at?positions.next:officePreview && previewPositions(value,child,args);
        const childRowLocator=child==='rows' && tableLocator ? tableLocator : (Array.isArray(value) ? rowLocator : null);
        scanJson(value[child],block,path+'/'+segment,child,depth+1,childLocation,childPositions,childRowLocator);
      }
      return;
    }
    if (upstream.length<12 && /^(?:next_offset|next_column|matches_next_offset|has_more|truncated|more_files|more_skills)$/i.test(key) &&
      (value===true || typeof value==='number' && value>0)) upstream.push({...address(block,path),value});
    scanLines(String(value),block,path,needle.test(key),location,undefined,rowLocator);
  }
  let pdfFile='',pdfPages=0,pdfPage=0;
  for (const [i,text] of texts.entries()) {
    if (pdfPage<pdfPages) {
      scanLines(text,i+1,undefined,false,{path:pdfFile,page:++pdfPage});
      continue;
    }
    let body=text,file;
    if (multiFile && i>0) {
      const header=/^\r?\n--- ([^\r\n]+) contents: ---\r?\n/.exec(text);
      if (header && files.has(header[1])) {
        file=header[1];body=text.slice(header[0].length);
        if (!body && files.get(file)>0) {
          pdfFile=file;pdfPages=files.get(file);pdfPage=0;
          continue;
        }
      }
    } else if (tool==='desktop-commander.read_file') file=args.path;
    const range=file && fileRange(body);
    if (range) {
      if (range.remaining>0) upstream.push({block:i+1,...(multiFile?{file}:{}),next_offset:range.offset+range.length,remaining:range.remaining});
      scanLines(range.body,i+1,undefined,false,{path:file},range.offset);
      continue;
    }
    if (multiFile && i>0) {
      scanLines(body,i+1,undefined,false,file?{path:file}:undefined);
      continue;
    }
    const value=parseDocument(text);
    if (value?.ok===false || value?.isError===true) return result;
    if (value!==undefined) scanJson(value,i+1,'','',0);
    else scanLines(text,i+1);
  }
  if (offset>count) return response({error:'游标超出这份回执，请重新从第一页定位。'},true);
  const next=offset+matches.length;
  return response({scope:'本次工具回执',find:view.find,total_matches:count,matches,
    ...(upstream.length?{source_paging:upstream}:{}),next_cursor:next<count?digest+'.'+next:null},false,mediaBlocks);
}
