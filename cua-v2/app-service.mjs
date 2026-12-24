import {createWindowPool} from '../office/read-worker.mjs';
import {accessMode} from './work-browser.mjs';
import {normalizeAccessMode} from '../policy.mjs';

const UNINSTALLER_RE=/(?:^|[\s._\\/-])(?:unins(?:t|tall|taller)?\d*|setup-uninstall|msiexec(?:\.exe)?\s+[/-]x)(?:$|[\s._\\/-]|\.exe|\.lnk)|卸载|移除程序/i;
function isUninstallerEntry(entry) {
  if (!entry) return false;
  if (typeof entry==='string') return UNINSTALLER_RE.test(entry);
  return [entry.name,entry.path,entry.executable,entry.shortcut_arguments]
    .some(v=>typeof v==='string' && UNINSTALLER_RE.test(v));
}
async function currentAppAccessMode() {
  try {
    const dir=process.env.GEMINI_OFFICE_CONTROL_ROOT || undefined;
    const raw=await accessMode(dir);
    return normalizeAccessMode(raw);
  } catch {return 'readonly';} // Fail-Closed (Wave 0 P0-5)
}
async function isFullAppMode() {
  const mode=await currentAppAccessMode();
  return mode==='autonomous' || mode==='full';
}

const pair={type:'array',minItems:2,maxItems:2,items:{type:'integer'}};
export const appTool={
  name:'App',description:'按名称打开或唤起应用。核对实际窗口，常驻后台时查找系统托盘；返回 window.hwnd 后继续原任务。launch_status 可查窗，也可用原 target 和 request_id 核对 open_target 的派发回执。',
  inputSchema:{type:'object',additionalProperties:false,properties:{
    mode:{type:'string',enum:['find','launch','launch_executable','launch_status','switch','resize','open_target','notify'],default:'launch'},
    target:{type:'string',description:'要用默认程序打开的普通文档、图片或 HTTP(S) 网页'},
    title:{type:'string',maxLength:60},message:{type:'string',maxLength:240},request_id:{type:'string',maxLength:80},
    name:{type:'string',maxLength:240},aliases:{type:'array',maxItems:5,items:{type:'string',maxLength:256}},
    kind:{type:'string',enum:['game'],'x-launch-by-name':true,description:'游戏可 find。明确打开时用 launch + name + folder + request_id，完整扫描且唯一同名才启动；launch_status 沿用这三项。'},folder:{type:'string'},app_id:{type:'string',maxLength:512},
    executable:{type:'string'},path:{type:'string',description:'launch_status 可沿用启动回执的入口路径。'},cwd:{type:'string'},args:{type:'array',maxItems:16,items:{type:'string'},description:'可选，传给该图形应用的命令行参数或要打开的文档路径。'},
    hwnd:{type:'integer',minimum:1},window_loc:pair,window_size:pair,
    include_snapshot:{type:'boolean',description:'launch 时同时观察已可见的窗口，返回可直接用于下一步的 view。'},
    use_vision:{type:'boolean',description:'include_snapshot 时是否附带视觉截图。'},
    use_ocr:{type:'boolean',description:'include_snapshot 时是否运行 OCR 识别。'}}},
};
export const controlTool={name:'ControlStatus',description:'查看当前交互会话、前台输入及显示器。release 可中断正在借用前台的动作并归还键鼠。',
  inputSchema:{type:'object',additionalProperties:false,properties:{release:{type:'boolean'},displays:{type:'boolean'}}}};

// Isolated lightweight non-OCR pools (strictly GEMINI_WINDOW_OCR_ALLOWED=0):
// 1. heartbeatPool (1 worker): sub-50ms ControlStatus, Environment, lightweight window status/list.
// 2. mediaPool (2 workers): Screen / Clipboard non-OCR media ops so media capture never blocks ControlStatus heartbeats.
// 3. discoveryPool (2 workers): heavier find-app.py, launch-window.py, layout/SystemTarget so concurrent multi-window
//    app discovery/launch never head-of-line blocks ControlStatus heartbeats or sibling windows.
let heartbeatPool=null;
let mediaPool=null;
let discoveryPool=null;
function lightPoolOptions() {
  return {
    env:{GEMINI_WINDOW_OCR_ALLOWED:'0',GEMINI_WINDOW_WORKER_ROLE:'no-ocr'},
    idleMs:300_000
  };
}
export function getHeartbeatPool() {
  if (!heartbeatPool) {
    heartbeatPool=createWindowPool(1,'--window-worker',lightPoolOptions());
  }
  return heartbeatPool;
}
export function getMediaPool() {
  if (!mediaPool) {
    mediaPool=createWindowPool(2,'--window-worker',lightPoolOptions());
  }
  return mediaPool;
}
export function getSharedLightPool() {
  return getHeartbeatPool();
}
export function getDiscoveryPool() {
  if (!discoveryPool) {
    discoveryPool=createWindowPool(2,'--window-worker',lightPoolOptions());
  }
  return discoveryPool;
}
const system='./cua-v2/system_state.py';
const FIND_CACHE_TTL_MS=45_000;
const FIND_CACHE_MAX=128;
const findCache=new Map();

export function findCacheKey(name,aliases,mode='background',controlRoot='') {
  const norm=s=>String(s || '').trim().toLowerCase();
  const aliasList=Array.isArray(aliases)?aliases.map(norm).filter(Boolean).sort():[];
  return JSON.stringify([norm(mode || 'readonly'),norm(controlRoot),norm(name),aliasList]);
}
function getCachedFind(cacheKey) {
  const entry=findCache.get(cacheKey);
  if (!entry) return null;
  if (Date.now()-entry.ts>=FIND_CACHE_TTL_MS) {
    findCache.delete(cacheKey);
    return null;
  }
  return structuredClone(entry.value);
}
function setCachedFind(cacheKey,value) {
  if (!value || !value.complete || !(value.total>0)) return;
  if (findCache.size>=FIND_CACHE_MAX) {
    const now=Date.now();
    for (const [k,v] of findCache) {
      if (now-v.ts>=FIND_CACHE_TTL_MS) findCache.delete(k);
    }
    if (findCache.size>=FIND_CACHE_MAX) {
      const oldest=findCache.keys().next().value;
      if (oldest!==undefined) findCache.delete(oldest);
    }
  }
  findCache.set(cacheKey,{ts:Date.now(),value:structuredClone(value)});
}
export function clearFindAppCache() {findCache.clear();}
async function helper(pool,script,args,signal,callOpts={idempotent:false}) {
  const value=await pool.call(script,args,signal,signal,callOpts);
  if (value.error && !value.phase && !value.status) throw Error(value.error);
  return value;
}
export async function controlStatus(args,signal) {
  const pool=getHeartbeatPool();
  const status=await helper(pool,system,{operation:'status'},signal,{idempotent:true});
  if(args.displays) status.display=await helper(pool,system,{operation:'displays'},signal,{idempotent:true});
  return status;
}
export async function application(rawArgs,signal) {
  const internalSession={
    ...(typeof rawArgs?._chat_session_id==='string' && rawArgs._chat_session_id?{_chat_session_id:rawArgs._chat_session_id}:{}),
    ...(typeof rawArgs?._lease_id==='string' && rawArgs._lease_id?{_lease_id:rawArgs._lease_id}:{})
  };
  const args=Object.fromEntries(Object.entries(rawArgs || {}).filter(([k])=>!k.startsWith('_')));
  const pool=getDiscoveryPool();
  if(args.path!==undefined){
    if(args.mode!=='launch_status'||typeof args.path!=='string'||!args.path.trim()||args.target!==undefined||args.app_id!==undefined||args.executable!==undefined&&args.executable!==args.path)
      throw Error('入口 path 用于 launch_status。请提供一个明确的入口路径。');
    args.executable=args.path;
    delete args.path;
  }
  const {mode='launch',app_id,executable,cwd,name,aliases,folder,kind}=args;
  if(kind==='game' && ['launch','launch_status'].includes(mode)){
    if(!Object.hasOwn(args,'mode') || typeof folder!=='string' || !folder.trim() || typeof name!=='string' || !name.trim() ||
       typeof args.request_id!=='string' || !/^[\p{L}\p{N}_-]{1,80}$/u.test(args.request_id) ||
       Object.keys(args).some(k=>!['mode','kind','name','folder','request_id','include_snapshot','use_vision','use_ocr'].includes(k)))
      throw Error('请明确使用 launch 或 launch_status，并传 name、folder 和相同的 request_id。');
    return helper(pool,'./launch-window.py',{
      operation:mode==='launch_status'?'status':'open',kind,name,folder,request_id:args.request_id},signal,{idempotent:mode==='launch_status'});
  }
  if(mode==='launch_status' && args.target!==undefined) return helper(pool,'./cua-v2/win_media.py',{...args,tool:'SystemTarget'},signal,{idempotent:true});
  if(mode==='notify') return helper(pool,'./cua-v2/win_media.py',{...args,tool:'SystemTarget'},signal,{idempotent:false});
  if(mode==='open_target') return helper(pool,'./cua-v2/win_media.py',{...args,tool:'SystemTarget'},signal,{idempotent:false});
  if(['switch','resize'].includes(mode)) return helper(pool,system,{...args,...internalSession,operation:'layout'},signal,{idempotent:false});
  if(!['find','launch','launch_executable','launch_status'].includes(mode)) throw Error('未知的应用操作');
  if (app_id) {
    if (!['launch','launch_status'].includes(mode) || Object.keys(args).some(k=>!['mode','app_id','include_snapshot','use_vision','use_ocr','request_id'].includes(k))) throw Error('app_id 对应 launch 或 launch_status');
    return helper(pool,'./launch-window.py',{operation:mode==='launch'?'open':'status',app_id,request_id:args.request_id},signal,{idempotent:mode==='launch_status'});
  }
  if(mode==='launch_executable' || mode==='launch_status' && (executable || !name)) {
    if(!executable || name || aliases || kind || folder) throw Error('请用 executable 传发现时的入口路径，按名称核对时使用 mode=launch_status 和 name。');
    if (mode==='launch_executable' && isUninstallerEntry(executable)) {
      throw Error('已拦截卸载程序入口，请确认后手动操作');
    }
    const fullMode=mode==='launch_executable'?await isFullAppMode():false;
    return helper(pool,'./launch-window.py',{
      operation:mode==='launch_status'?'status':'open',
      target:executable,
      cwd,
      documents:args.args,
      ...(args.args?.length && fullMode?{args:args.args,allow_args:true}:{})
    },signal,{idempotent:mode==='launch_status'});
  }
  if(executable || cwd || args.args?.length || mode!=='find' && kind) throw Error('按名称查找或启动时使用 name、aliases、folder');
  const appMode=await currentAppAccessMode();
  const fullMode=appMode==='autonomous' || appMode==='full';
  const controlRoot=process.env.GEMINI_OFFICE_CONTROL_ROOT || '';
  const cacheable=!folder && kind!=='game';
  const cacheKey=cacheable?findCacheKey(name,aliases,appMode,controlRoot):null;
  let found=cacheable?getCachedFind(cacheKey):null;
  const fromCache=Boolean(found);
  if(!found) {
    found=await helper(pool,'./find-app.py',{name,aliases,folder,...(kind?{kind}:{})},signal,{idempotent:true});
    if(cacheable) setCachedFind(cacheKey,found);
  }
  if(kind==='game') return found;
  if(mode==='find' || !found.complete || found.exact_count!==1) {
    const exactOne=mode==='find' && found.complete && found.exact_count===1 ? found.matches.find(m=>m.exact) : null;
    const canDirectLaunch=exactOne && (!exactOne.shortcut_has_arguments || (fullMode && !isUninstallerEntry(exactOne)));
    const hint=canDirectLaunch
      ? '已找到唯一入口。请直接调用 windows.App(mode="launch", name=..., include_snapshot=True) 一次完成唤起与窗口观察。'
      : (found.total?'从候选中选择对应的 app_id 或入口路径继续。':'可改用系统显示名称、其他语言名称或实际安装目录查找。');
    return {...found,launched:false,next:hint};
  }
  const match=found.matches.find(m=>m.exact);
  if(mode==='launch_status'){
    const identity=match.app_id?{app_id:match.app_id,request_id:args.request_id}:{target:match.path};
    return helper(pool,'./launch-window.py',{operation:'status',...identity},signal,{idempotent:true});
  }
  if(match.shortcut_has_arguments) {
    const uninstaller=isUninstallerEntry(match);
    if (!fullMode || uninstaller) {
      return {...found,launched:false,phase:'entry_options',
        next:uninstaller
          ? '该快捷方式指向卸载或修复程序，已拦截。'
          : '快捷方式指定了专用模式。要打开普通主界面，可用 launch_executable 传候选的 executable。'};
    }
  }
  try {
    return await helper(pool,'./launch-window.py',match.app_id
      ? {operation:'open',app_id:match.app_id,request_id:args.request_id}
      : {operation:'open',target:match.path,name,...(match.shortcut_has_arguments?{allow_shortcut_arguments:true}:{})},signal,{idempotent:false});
  } catch (err) {
    if(fromCache && cacheKey) findCache.delete(cacheKey);
    throw err;
  }
}
export function closeApplicationWorkers() {
  findCache.clear();
  if (heartbeatPool) {
    try {heartbeatPool.close();} catch {}
    heartbeatPool=null;
  }
  if (mediaPool) {
    try {mediaPool.close();} catch {}
    mediaPool=null;
  }
  if (discoveryPool) {
    try {discoveryPool.close();} catch {}
    discoveryPool=null;
  }
}
