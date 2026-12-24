// During explicit read-only validation, enforce the boundary below the model.
import {existsSync,watch as fsWatch} from 'node:fs';
import {readFile,rename,stat,unlink,writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {homedir} from 'node:os';
import {dirname,join,resolve,sep} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import './auto-insert/native-protocol.js';
import {
  AUTONOMOUS_DEFAULT_OVERRIDES,
  buildPolicySummary,
  defaultOverridesForMode,
  desktopAccessMirrorForMode,
  normalizePolicyV2,
  OVERRIDE_KEYS,
  POLICY_MODES,
  POLICY_SCHEMA_VERSION,
  READONLY_DEFAULT_OVERRIDES,
  readRuntimePolicyV2,
  readRuntimePolicyV2Sync,
  repairRuntimePolicyV2,
  resolvePolicyFromTexts,
  SUPERVISED_DEFAULT_OVERRIDES,
  writeRuntimePolicyV2
} from './cua-v2/policy-sot.mjs';

export {
  AUTONOMOUS_DEFAULT_OVERRIDES,
  buildPolicySummary,
  defaultOverridesForMode,
  desktopAccessMirrorForMode,
  normalizePolicyV2,
  OVERRIDE_KEYS,
  POLICY_MODES,
  POLICY_SCHEMA_VERSION,
  READONLY_DEFAULT_OVERRIDES,
  readRuntimePolicyV2,
  readRuntimePolicyV2Sync,
  repairRuntimePolicyV2,
  resolvePolicyFromTexts,
  SUPERVISED_DEFAULT_OVERRIDES,
  writeRuntimePolicyV2
};

export const isObservationVerify=globalThis.GeminiOfficeProtocol.isObservationVerify;

const EXTERNAL_TOOL_RE=/^ext\.[a-z0-9_-]{1,64}\.[a-zA-Z0-9_.:-]{1,128}$/i;
const isExternalToolName=name=>typeof name==='string' && EXTERNAL_TOOL_RE.test(name.trim());
const {resolveToolAlias}=globalThis.GeminiOfficeProtocol;

export const PERMISSIVE_MODES=new Set(['normal','standard','full','autonomous','supervised','background','parallel','handoff','unrestricted']);
export const VALID_POLICY_MODES=new Set([...PERMISSIVE_MODES,'readonly','read_only_validation','']);
export const VALID_ACCESS_MODES=new Set(['autonomous','full','background','readonly']);
export const ACCESS_RANK=Object.freeze({readonly:0,background:1,full:2,autonomous:3});
export const RISK_DIMENSIONS=Object.freeze([
  'read_only','workspace_write','lan_network','outside_workspace','destructive','finance'
]);
const UNINSTALL_NAME_RE=/(?:^|[\s_\\/-])unins(?:tall(?:er)?)?\d*(?:\.exe)?$/i;
const UNINSTALL_ARG_RE=/(?:^|[=\s/-])(?:run_)?uninstall(?:er)?(?:$|[\s=])|(?:^|\s)[/-]x(?:\s|$)/i;
const hasSavePath=args=>args?.save_path!=null && args.save_path!=='';
const stripOfficePrefix=tool=>typeof tool==='string' && tool.startsWith('office.')?tool.slice(7):tool;

function resolveCanonicalPair(namespace,name,args={}) {
  if (namespace==='ext' || isExternalToolName(name)) {
    const full=isExternalToolName(name)?name:`ext.${name}`;
    return {namespace:'ext',name:full.slice(4),full,args};
  }
  const raw=namespace?`${namespace}.${name}`:String(name || '');
  const resolved=resolveToolAlias(raw,args);
  const full=resolved.canonical;
  const dot=full.indexOf('.');
  if(dot<0)return {namespace,name,full,args:resolved.args};
  return {namespace:full.slice(0,dot),name:full.slice(dot+1),full,args:resolved.args};
}

export function normalizeAccessMode(raw) {
  const mode=String(raw ?? '').replace(/^\uFEFF/,'').trim();
  if (mode==='trusted' || mode==='supervised') return 'full';
  if (VALID_ACCESS_MODES.has(mode)) return mode;
  return 'readonly';
}

export function accessRank(mode) {
  return ACCESS_RANK[normalizeAccessMode(mode)] ?? 0;
}

// Share the write, never the policy decision. All callers re-read both files
// without the cache after publication or a concurrent change.
const mirrorRepairs=new Map();
function repairDesktopMirror(dir,policyText,mirrorText,access) {
  const target=resolve(dir,'desktop-access.txt');
  if(!mirrorRepairs.has(target)){
    const repair=publishDesktopMirror(target,policyText,mirrorText,access)
      .finally(()=>mirrorRepairs.delete(target));
    mirrorRepairs.set(target,repair);
  }
  return mirrorRepairs.get(target);
}

async function publishDesktopMirror(target,policyText,mirrorText,access) {
  const policyPath=join(dirname(target),'runtime-policy.json');
  const tmp=target+'.'+randomUUID()+'.tmp';
  try {
    await writeFile(tmp,access+'\n',{flag:'wx',mode:0o600,flush:true});
    for(let attempt=1;;attempt++){
      // Windows readers can briefly prevent replacement. Revalidate the exact
      // inputs after every wait, including supervised background access.
      const currentMirror=await readFile(target,'utf8').catch(error=>{
        if(error.code==='ENOENT')return null;
        throw error;
      });
      if(currentMirror!==mirrorText || await readFile(policyPath,'utf8')!==policyText)return 'changed';
      try {
        await rename(tmp,target);
        return 'written';
      } catch(error){
        if(attempt>=5 || !['EPERM','EBUSY','EACCES'].includes(error.code))throw error;
        await delay(15*attempt);
      }
    }
  } catch {
    // Never unlink the live mirror or change permissions to force a write.
    // A later dispatch can retry once the filesystem is writable again.
    return 'unavailable';
  } finally {
    await unlink(tmp).catch(()=>{});
  }
}

export async function readEffectiveRuntimePolicy(dir,readPolicyFile,repairAttempts=2) {
  const reads=new Map();
  const stored=await readRuntimePolicyV2(dir,{readPolicyFile:(name,fallback,opts)=>{
    const read=readPolicyFile(name,fallback,repairAttempts===2?opts:{...opts,bypassCache:true});
    reads.set(name,read);
    return read;
  }});
  // A failed read can settle the shared reader before its sibling finishes.
  const [policyFile,accessFile]=await Promise.allSettled([reads.get('runtime-policy.json'),reads.get('desktop-access.txt')]);
  const mirror=accessFile.value===null?'background':normalizeAccessMode(accessFile.value);
  let legacyMode='readonly',scope=null;
  if(policyFile.value===null)legacyMode='normal';
  else if(typeof policyFile.value==='string'){
    let doc;
    try {doc=JSON.parse(policyFile.value.replace(/^\uFEFF/,''));}
    catch {} // Unrecognized legacy input cannot lift a read-only ceiling.
    if(doc && typeof doc==='object' && !Array.isArray(doc)){
      const value=typeof doc.mode==='string'?doc.mode.trim():doc.mode;
      if(value==null || VALID_POLICY_MODES.has(value))legacyMode=value || 'normal';
      scope=doc.scope;
      if(doc.schema_version===POLICY_SCHEMA_VERSION && stored.source==='v2' && POLICY_MODES.includes(stored.raw_mode)){
        const current=accessFile.value?.replace(/^\uFEFF/,'').trim();
        if(repairAttempts>0 && current!==stored.access_mode){
          const outcome=await repairDesktopMirror(dir,policyFile.value,accessFile.value,stored.access_mode);
          return readEffectiveRuntimePolicy(dir,readPolicyFile,outcome==='unavailable'?0:repairAttempts-1);
        }
        return {...stored,scope,alsoValidate:false};
      }
    }
  }
  if(mirror==='readonly' && legacyMode!=='read_only_validation')legacyMode='readonly';
  const validation=legacyMode==='read_only_validation' || stored.raw_mode==='read_only_validation';
  const readonly=legacyMode==='readonly' || (stored.mode==='readonly' && stored.raw_mode!=='read_only_validation');
  const access=readonly || validation?'readonly':
    accessRank(mirror)<accessRank(stored.access_mode)?mirror:stored.access_mode;
  let mode=stored.mode;
  if(readonly)mode='readonly';
  else if(validation)mode='read_only_validation';
  else if(mode==='autonomous' && access!=='autonomous')mode='supervised';
  const limited=mode!==stored.mode || access!==stored.access_mode;
  const rawMode=readonly || validation || mode!==stored.mode?mode:stored.raw_mode;
  return {...stored,mode,raw_mode:rawMode,access_mode:access,scope,
    alsoValidate:readonly && validation,
    overrides:limited || access==='readonly'?defaultOverridesForMode(mode):stored.overrides};
}

export function isAccessDowngrade(prevAccess, nextAccess) {
  return accessRank(nextAccess) < accessRank(prevAccess);
}

export function normalizePolicyMode(raw) {
  const mode=typeof raw==='string'?raw.trim():raw;
  if (mode==null || mode==='') return 'normal';
  return (mode==='readonly' || mode==='read_only_validation' || PERMISSIVE_MODES.has(mode))?mode:'readonly';
}

export function isPolicyDowngrade(prevMode, nextMode) {
  const prev=normalizePolicyMode(prevMode);
  const next=normalizePolicyMode(nextMode);
  const prevRestricted=prev==='readonly' || prev==='read_only_validation';
  const nextRestricted=next==='readonly' || next==='read_only_validation';
  if (!prevRestricted && nextRestricted) return true;
  if (prev==='read_only_validation' && next==='readonly') return true;
  return false;
}

export function isRevisionDowngrade(submitted, current) {
  if (!submitted || !current) return submitted!==current;
  if (current.stopped) return true;
  if ((submitted.stopGen || '') !== (current.stopGen || '')) return true;
  if (isAccessDowngrade(submitted.access, current.access)) return true;
  if (isPolicyDowngrade(submitted.policyMode, current.policyMode)) return true;
  if (submitted.handoffActive && !current.handoffActive && !isForegroundAccess(current.access)) return true;
  return false;
}

export function isUninstallerTarget(executable, args=[]) {
  const exe=typeof executable==='string'?executable.trim():'';
  const leaf=exe.split(/[\\/]/).pop() || '';
  if (leaf && UNINSTALL_NAME_RE.test(leaf)) return true;
  if (Array.isArray(args)) {
    const joined=args.filter(a=>typeof a==='string').join(' ');
    if (joined && UNINSTALL_ARG_RE.test(joined)) {
      if (leaf.toLowerCase()==='msiexec.exe' || /(?:run_)?uninstall/i.test(joined)) return true;
    }
  }
  return false;
}

export function hasUninstallerTarget(namespace, name, args={}) {
  const c=resolveCanonicalPair(namespace,name,args);
  if (c.namespace==='windows' && c.name==='App') {
    return c.args?.mode==='launch_executable' && isUninstallerTarget(c.args.executable, c.args.args);
  }
  if (c.namespace==='office' && c.name==='batch' && Array.isArray(c.args?.steps)) {
    return c.args.steps.some(step=>{
      const r=resolveCanonicalPair('',step?.tool || '',step?.args || {});
      return r.namespace==='windows' && r.name==='App' && hasUninstallerTarget('windows','App',r.args);
    });
  }
  return false;
}

export function isForegroundAccess(mode) {
  return mode==='autonomous' || mode==='full';
}

function isWaitReadOnly(args={},depth=0) {
  if (!args || typeof args!=='object' || Array.isArray(args) || depth>4) return false;
  if (['status','list','cancel','extend'].includes(args.action)) return true;
  if (args.kind==='download_http' || hasSavePath(args)) return false;
  if (args.kind==='composite') {
    const children=Array.isArray(args.children)?args.children:[];
    return children.every(child=>typeof child==='string' || (child && typeof child==='object' && isWaitReadOnly(child,depth+1)));
  }
  return true;
}

export const PURE_READ_OFFICE_TOOLS=new Set([
  'inspect','inspect_many','query','lookup_records','project_context','code_context','runtime_status',
  'status','recent_files','form_batch','resolve_record','read_spill','tool_help','ask_user'
]);
export const READ_ONLY_FILES_ACTIONS=new Set(['list','find','archive_list','read_text','read_ranges','read_bytes','grep','symbols','bulk_summary']);
export const READ_ONLY_PTY_ACTIONS=new Set(['list','status','logs']);
export const READ_ONLY_BROWSER_ACTIONS=new Set([
  'tabs','snapshot','status','diagnostics','console_logs','network_errors','screenshot','network','downloads','extract','watch_download','wait_until_settled'
]);
export const READ_ONLY_WINDOW_ACTIONS=new Set(['snapshot','list','find_file','find_text','status','read_text','watch','rebind']);
export const READ_ONLY_GIT_ACTIONS=globalThis.GeminiOfficeProtocol.READ_ONLY_GIT_MODES;
export const isReadOnlyGitArgs=globalThis.GeminiOfficeProtocol.isReadOnlyGitArgs;

export function isReadOnlyToolCall(name,args={}) {
  return globalThis.GeminiOfficeProtocol.readOnlyCall({name,args});
}

export function isAllowed(policy, namespace, name, args={}, opts={}) {
  if(policy?.alsoValidate && !isAllowed({...policy,alsoValidate:false,mode:'read_only_validation'},namespace,name,args,opts))return false;
  const c=resolveCanonicalPair(namespace,name,args);
  namespace=c.namespace;
  name=c.name;
  args=c.args || {};
  const rawMode=policy?.mode;
  const mode=typeof rawMode==='string'?rawMode.trim():rawMode;
  const effectiveMode=mode==null || mode===''?'normal':
    (mode==='readonly' || mode==='read_only_validation' || PERMISSIVE_MODES.has(mode))?mode:'readonly';
  if (namespace==='ext') {
    if (effectiveMode==='readonly') return opts?.trustedReadOnly===true;
    if (effectiveMode==='read_only_validation') return false;
    return true;
  }
  if(effectiveMode==='readonly') {
    if (namespace==='office' && ['tool_help','ask_user','runtime_status'].includes(name)) return true;
    if (namespace==='windows' && name==='Screen') return !hasSavePath(args) && !args.copy_to_clipboard;
    if (namespace==='windows' && name==='Clipboard') return args.action==='read' && !hasSavePath(args);
    if (namespace==='office' && name==='files') return READ_ONLY_FILES_ACTIONS.has(args.action);
    if (namespace==='office' && name==='exec_pty') return READ_ONLY_PTY_ACTIONS.has(args.action);
    if (namespace==='office' && name==='web_fetch') return (!args.method || ['GET','HEAD'].includes(String(args.method).toUpperCase())) && !hasSavePath(args) && !args.async_wait;
    if (namespace==='office' && name==='read_spill') return true;
    if (namespace==='office' && name==='query') return !args?.output_to_file;
    if (namespace==='office' && name==='plan') return true;
    if (namespace==='office' && name==='wait') return isWaitReadOnly(args);
    if (namespace==='office' && name==='batch') return isReadOnlyToolCall('office.batch',args);
    if (namespace==='office' && name==='browser') return READ_ONLY_BROWSER_ACTIONS.has(args.action) && !args?.output_to_file;
    if (namespace==='office' && ['code_exec','python_script'].includes(name)) return args.action==='status';
    if (namespace==='office' && name==='code_check') return args.action==='status' || args.action==='targets' || ((!args.action || args.action==='start') && String(args.target || '').trim().toLowerCase()==='list');
    if (namespace==='office' && (name==='code_patch' || name==='apply_patch')) return args?.preview===true;
    if (namespace==='office' && name==='code_context') {
      const m=String(args?.mode || '').toLowerCase();
      if (m==='undo' || m==='revert_file' || m==='revert_hunk') return false;
      if (m==='checkpoints' || m==='outline_dir' || m==='edit_diff') return true;
      return isReadOnlyGitArgs(args);
    }
    if (namespace==='office' && name==='git') return isReadOnlyGitArgs(args);
    if (namespace==='office' && name==='project_context') {
      const act=String(args?.action || args?.mode || '').toLowerCase();
      return !['save_skill','delete_skill','run_skill','save_rule','delete_rule','append_memory'].includes(act);
    }
    if (namespace==='windows' && name==='App') return ['find','launch_status'].includes(args.mode);
    if (namespace==='windows' && name==='Window') return READ_ONLY_WINDOW_ACTIONS.has(args.action);
    if (namespace==='windows' && name==='ControlStatus') return !args.release;
    if (namespace==='office' && name==='browser_workflow') return !args.draft && !args.learn_as && !args.skill &&
      (!args.browse || ['observe','controls'].includes(args.browse.action));
    return isAllowed({mode:'read_only_validation'},namespace,name,args);
  }
  if(effectiveMode!=='read_only_validation')return true;
  const tool=`${namespace}.${name}`;
  if (tool==='office.tool_help') return true;
  if (tool==='office.batch') return isReadOnlyToolCall(tool,args) && Array.isArray(args.steps) && args.action!=='status' && args.steps.every(step=>{
    const resolved=resolveToolAlias(step.tool,step.args||{});
    const full=resolved.canonical.includes('.')?resolved.canonical:'office.'+resolved.canonical;
    const dot=full.indexOf('.');
    return isAllowed(policy,full.slice(0,dot),full.slice(dot+1),resolved.args);
  });
  if(tool==='office.verify')return isObservationVerify(args);
  if(tool==='office.resolve_record')return !args.source?.url;
  if(tool==='office.project_context') {
    const act=String(args?.action || args?.mode || '').toLowerCase();
    return !['save_skill','delete_skill','run_skill','save_rule','delete_rule','append_memory'].includes(act);
  }
  if(tool==='office.query')return !args?.output_to_file;
  if(tool==='office.inspect')return String(args?.mode || '').toLowerCase()!=='extract_to_file' && !args?.output_to_file && !args?.output_path;
  if(['office.inspect_many','office.recent_files','office.lookup_records','office.form_batch','office.status','office.verify','office.read_spill','office.ask_user','office.runtime_status','windows.ControlStatus','windows.DisplayInventory'].includes(tool))return true;
  if(['windows.Snapshot','windows.Screenshot'].includes(tool))return !hasSavePath(args);
  if(tool==='windows.App')return args.mode==='switch' && typeof args.name==='string' &&
    typeof policy?.window_title_contains==='string' && policy.window_title_contains.length>0 &&
    args.name.includes(policy.window_title_contains);
  return false;
}

export function readOnlyOperations(policy,tools) {
  const rawMode=policy?.mode;
  const mode=typeof rawMode==='string'?rawMode.trim():rawMode;
  const effectiveMode=mode==null || mode===''?'normal':
    (mode==='readonly' || mode==='read_only_validation' || PERMISSIVE_MODES.has(mode))?mode:'readonly';
  if(!['readonly','read_only_validation'].includes(effectiveMode))return undefined;
  const effectivePolicy=effectiveMode===mode?policy:{...policy,mode:effectiveMode};
  const available={};
  for(const tool of tools){
    const dot=tool.name.indexOf('.');
    const group=dot>=0?tool.name.slice(0,dot):'office';
    const name=dot>=0?tool.name.slice(dot+1):tool.name;
    const toolOpts=group==='ext' && tool.scheduling?.trustedReadOnly===true && tool.scheduling?.readOnly===true
      ? {trustedReadOnly:true}
      : undefined;
    const props=tool.inputSchema?.properties||{};
    const field=['action','mode','method'].find(key=>Array.isArray(props[key]?.enum) || key==='method' && props.method);
    const allowed=args=>tool.name==='office.tool_help' || isAllowed(effectivePolicy,group,name,args,toolOpts);
    if(field){
      const values=(props[field].enum||['GET']).filter(value=>allowed(tool.name==='office.batch'&&value==='run'
        ?{action:'run',steps:[{tool:'inspect',args:{path:'example.txt'}}]}:{[field]:value}));
      if(values.length){available[tool.name]={[field]:values};continue;}
    }
    if(allowed({}))available[tool.name]={};
  }
  return available;
}

// These operations can take focus, inject input, alter the clipboard, or run
// arbitrary programs on the user's interactive Windows session.
const sharedDesktopTools=new Set(['start_process','interact_with_process','force_terminate','kill_process',
  'give_feedback_to_desktop_commander','set_config_value']);
const validOptBool=v=>v==null || typeof v==='boolean';
const validLaunchArgs=(args,allowNonEmpty)=>{
  if (args==null) return true;
  if (!Array.isArray(args)) return false;
  if (!allowNonEmpty) return args.length===0;
  return args.length<=32 && args.every(a=>typeof a==='string' && a.length<=4096 && !a.includes('\0'));
};
export function isParallelLaunch(args={}, accessMode=null) {
  const mode=args.mode ?? 'launch';
  if ('request_id' in args && (typeof args.request_id!=='string' || !/^[\p{L}\p{N}_-]{1,80}$/u.test(args.request_id))) return false;
  if (!validOptBool(args.include_snapshot) || !validOptBool(args.use_vision) || !validOptBool(args.use_ocr)) return false;
  if (mode==='launch' && typeof args.app_id==='string' && args.app_id.trim())
    return Object.keys(args).every(key=>['mode','app_id','include_snapshot','use_vision','use_ocr','request_id'].includes(key));
  if (mode==='launch' && args.kind==='game') return args.mode==='launch' && typeof args.name==='string' && !!args.name.trim() &&
    typeof args.folder==='string' && !!args.folder.trim() && typeof args.request_id==='string' &&
    Object.keys(args).every(key=>['mode','kind','name','folder','include_snapshot','use_vision','use_ocr','request_id'].includes(key));
  const named=mode==='launch', executable=mode==='launch_executable';
  if (!named && !executable) return false;
  if (executable && isUninstallerTarget(args.executable, args.args)) return false;
  const allowArgs=executable && isForegroundAccess(accessMode);
  const fields=named?['mode','name','folder','aliases','include_snapshot','use_vision','use_ocr']:['mode','executable','cwd','args','include_snapshot','use_vision','use_ocr'];
  return typeof (named?args.name:args.executable)==='string' && !!(named?args.name:args.executable).trim() &&
    Object.entries(args).every(([k,v])=>v==null || fields.includes(k) || k==='request_id') &&
    validLaunchArgs(args.args, allowArgs);
}
export const FOREGROUND_ONLY_WINDOW_STEP_ACTIONS=new Set([
  'key','move','drag','mouse_down','mouse_up','key_down','key_up','hotkey','focus','move_window','resize',
  'double_click','right_click','middle_click','triple_click','scroll_until'
]);
const WINDOW_STATE_MUTATION_ACTIONS=new Set(['minimize','maximize','close']);
const WINDOW_PASSIVE_STEP_ACTIONS=new Set(['wait','wait_until','read','extract','assert_context']);
const WINDOW_PLAN_FOREGROUND_OPS=new Set(['submit','send','submit_and_verify','hotkey','key']);

export function textMayNeedClipboardPaste(text) {
  if (typeof text!=='string' || !text.length) return false;
  if (text.includes('\n') || text.includes('\r')) return true;
  if (text.length>120) return true;
  if (/[\uD800-\uDFFF]/.test(text)) return true;
  return text.length>16 && /[^\x00-\x7F]/.test(text);
}

function targetSpecNeedsForeground(target) {
  if (!target || typeof target!=='object') return false;
  if (target.route==='background') return false;
  if (target.route==='foreground') return true;
  if (target.point || target.point_1000 || target.focused || (target.mark!=null && target.mark!=='') ||
      target.ocr_near!=null || target.region_1000!=null || typeof target.key==='string') {
    return true;
  }
  return false;
}

export function classifyWindowStepLeases(step,depth=0) {
  if (!step || typeof step!=='object' || depth>3) return {foreground:false,clipboard:false};
  const act=String(step.action || step.op || '').trim().toLowerCase();
  let foreground=false;
  let clipboard=false;
  if (WINDOW_STATE_MUTATION_ACTIONS.has(act)) {
    // window_engine.py:3257 acquires FocusLease for minimize/maximize/close regardless of route.
    return {foreground:true,clipboard:false};
  }
  if (Array.isArray(step.else_branch)) {
    for (const sub of step.else_branch) {
      const r=classifyWindowStepLeases(sub,depth+1);
      if (r.foreground) foreground=true;
      if (r.clipboard) clipboard=true;
    }
  }
  if (WINDOW_PASSIVE_STEP_ACTIONS.has(act)) return {foreground,clipboard};
  if (step.route==='background') return {foreground,clipboard};
  if (step.route==='foreground') foreground=true;
  if (FOREGROUND_ONLY_WINDOW_STEP_ACTIONS.has(act) || WINDOW_PLAN_FOREGROUND_OPS.has(act)) {
    foreground=true;
  }
  if (step.press_enter===true) foreground=true;
  if (step.point || step.point_1000 || step.focused || (step.mark!=null && step.mark!=='') ||
      step.ocr_near!=null || step.region_1000!=null) {
    foreground=true;
  }
  const hasModifiers=Array.isArray(step.modifiers) && step.modifiers.length>0;
  if (act==='click') {
    if (step.button && step.button!=='left') foreground=true;
    if (Number(step.count)>=2 || Number(step.clicks)>=2) foreground=true;
    if (hasModifiers) foreground=true;
    if (typeof step.text==='string' && step.text.trim() && !step.selector && step.ref==null) foreground=true;
  }
  if ((act==='scroll' || act==='wheel') && (hasModifiers || step.wheel_foreground===true)) {
    foreground=true;
  }
  if ((act==='type' || act==='focus_and_type') && textMayNeedClipboardPaste(step.text)) {
    clipboard=true;
  }
  if (Array.isArray(step.try_targets) && step.try_targets.some(targetSpecNeedsForeground)) {
    foreground=true;
  }
  if (step.submit && typeof step.submit==='object') {
    const subRes=classifyWindowStepLeases(step.submit,depth+1);
    if (subRes.foreground || targetSpecNeedsForeground(step.submit)) foreground=true;
    if (subRes.clipboard) clipboard=true;
  }
  return {foreground,clipboard};
}

export function classifyWindowInputFlowLeases(flow) {
  if (!flow || typeof flow!=='object') return {foreground:false,clipboard:false};
  const route=flow.route || 'auto';
  if (route==='background') return {foreground:false,clipboard:false};
  let foreground=route==='foreground' || flow.press_enter===true;
  if (flow.field && typeof flow.field==='object' && (flow.field.point_1000 || flow.field.point || flow.field.route==='foreground')) {
    foreground=true;
  }
  if (flow.submit && typeof flow.submit==='object') {
    if (typeof flow.submit.key==='string' || flow.submit.point_1000 || flow.submit.point ||
        flow.submit.route==='foreground' || (flow.submit.button && flow.submit.button!=='left') ||
        (Array.isArray(flow.submit.modifiers) && flow.submit.modifiers.length>0)) {
      foreground=true;
    }
  }
  const text=typeof flow.value==='string'?flow.value:(typeof flow.text==='string'?flow.text:'');
  const clipboard=textMayNeedClipboardPaste(text);
  return {foreground,clipboard};
}

export function classifyWindowPlanLeases(args={}) {
  const steps=Array.isArray(args?.steps)?args.steps:[];
  let foreground=false;
  let clipboard=false;
  let hasNonPassive=false;
  const walk=(list,depth=0)=>{
    if (!Array.isArray(list) || depth>3) return;
    for (const step of list) {
      if (!step || typeof step!=='object') continue;
      const op=String(step.op || step.action || '').trim().toLowerCase();
      const res=classifyWindowStepLeases(step,depth);
      if (res.foreground) foreground=true;
      if (res.clipboard) clipboard=true;
      if (!WINDOW_PASSIVE_STEP_ACTIONS.has(op) && step.route!=='background') {
        hasNonPassive=true;
      }
      if (Array.isArray(step.else_branch)) walk(step.else_branch,depth+1);
    }
  };
  walk(steps,0);
  if (hasNonPassive || !steps.length) foreground=true;
  return {foreground,clipboard};
}

export function classifyWindowActionLeases(args={}) {
  if (!args || typeof args!=='object') return {foreground:false,clipboard:false,mutating:false,targetHwnds:[]};
  const validHwnd=Number.isSafeInteger(args.hwnd) && args.hwnd>0 ? args.hwnd : null;
  const targets=new Set(validHwnd?[validHwnd]:[]);
  if (args.action==='restore') {
    return {foreground:!validHwnd,clipboard:false,mutating:true,targetHwnds:Array.from(targets)};
  }
  if (args.action==='run_plan') {
    const pl=classifyWindowPlanLeases(args);
    return {foreground:pl.foreground || !validHwnd,clipboard:pl.clipboard,mutating:true,targetHwnds:Array.from(targets)};
  }
  if (args.action==='act') {
    if (args.input_flow && typeof args.input_flow==='object') {
      const fl=classifyWindowInputFlowLeases(args.input_flow);
      return {foreground:fl.foreground || !validHwnd,clipboard:fl.clipboard,mutating:true,targetHwnds:Array.from(targets)};
    }
    let foreground=false;
    let clipboard=false;
    for (const step of Array.isArray(args.steps)?args.steps:[]) {
      if (step?.action==='drag' && Number.isSafeInteger(step.to_hwnd) && step.to_hwnd>0) targets.add(step.to_hwnd);
      const res=classifyWindowStepLeases(step);
      if (res.foreground) foreground=true;
      if (res.clipboard) clipboard=true;
    }
    return {foreground:foreground || !validHwnd,clipboard,mutating:true,targetHwnds:Array.from(targets)};
  }
  return {foreground:false,clipboard:false,mutating:false,targetHwnds:Array.from(targets)};
}

export function needsDesktopHandoff(namespace,name,args={},accessMode=null) {
  const c=resolveCanonicalPair(namespace,name,args);
  namespace=c.namespace;name=c.name;args=c.args || {};
  if (namespace==='office') return name==='open_output' || name==='batch' && Array.isArray(args.steps) &&
    args.steps.some(step=>{
      if (!step || typeof step.tool!=='string') return false;
      const stepRes=resolveToolAlias(step.tool,step.args || {});
      const stepFull=stepRes.canonical && stepRes.canonical.includes('.') ? stepRes.canonical : step.tool;
      if (stepFull.startsWith('windows.')) return needsDesktopHandoff('windows',stepFull.slice(8),stepRes.args || {},accessMode);
      const stripped=stripOfficePrefix(stepFull);
      return stripped!=='batch' && needsDesktopHandoff('office',stripped,stepRes.args || {},accessMode);
    });
  if (namespace==='desktop-commander') return sharedDesktopTools.has(name);
  if (namespace!=='windows') return false;
  if (name==='Screen') return args.copy_to_clipboard===true;
  if (name==='Clipboard') return ['write','restore'].includes(args.action);
  if (name==='Window') {
    if (args.action==='run_plan') {
      const pl=classifyWindowPlanLeases(args);
      return pl.foreground || pl.clipboard;
    }
    if (args.action!=='act') return false;
    if (args.input_flow && typeof args.input_flow==='object') {
      const fl=classifyWindowInputFlowLeases(args.input_flow);
      return fl.foreground || fl.clipboard;
    }
    return Array.isArray(args.steps) && args.steps.some(step=>{
      if (!step || typeof step!=='object') return false;
      const res=classifyWindowStepLeases(step);
      if (res.foreground || res.clipboard) return true;
      return step.action==='scroll' && step.route!=='background';
    });
  }
  if (name==='App') return !['find','launch_status','notify'].includes(args.mode) && !isParallelLaunch(args,accessMode);
  return name!=='ControlStatus';
}
export function isDesktopAction(namespace,name,args={},accessMode=null) {
  const c=resolveCanonicalPair(namespace,name,args);
  namespace=c.namespace;name=c.name;args=c.args || {};
  const requiresHandoff=needsDesktopHandoff(namespace,name,args,accessMode);
  const simpleLaunch=namespace==='windows' && name==='App' && isParallelLaunch(args,accessMode);
  if (namespace==='windows') {
    return requiresHandoff || simpleLaunch || (name==='Window' && ['restore','act','run_plan'].includes(args.action));
  }
  if (namespace==='office') {
    if (name==='open_output') return true;
    if (name==='browser') return !isAllowed({mode:'readonly'},'office','browser',args);
    if (name==='browser_workflow') return !isAllowed({mode:'readonly'},'office','browser_workflow',args);
    if (name==='batch' && Array.isArray(args.steps)) {
      return args.steps.some(step=>{
        if (!step || typeof step.tool!=='string') return false;
        const stepRes=resolveToolAlias(step.tool,step.args || {});
        const stepFull=stepRes.canonical && stepRes.canonical.includes('.') ? stepRes.canonical : step.tool;
        if (stepFull.startsWith('windows.')) return isDesktopAction('windows',stepFull.slice(8),stepRes.args || {},accessMode);
        const stripped=stripOfficePrefix(stepFull);
        if (stripped==='batch') return false;
        return isDesktopAction('office',stripped,stepRes.args || {},accessMode);
      });
    }
  }
  return false;
}

// ============================================================================
// Wave 3: Orthogonal 6-Dimensional Tool Risk Metadata & lan_allowlist Support
// Dimensions: read_only | workspace_write | lan_network | outside_workspace | destructive | finance
// ============================================================================

const CREDENTIAL_PATH_RE=/(?:^|[\\/\s"'`])(?:\.ssh|\.aws|\.gnupg|\.kube|\.azure|\.gcloud)(?:[\\/\s"'`]|$)|(?:^|[\\/\s"'`])\.docker\\config\.json(?:$|[\s"'`;&|<>])|(?:^|[\\/\s"'`])(?:id_rsa|id_ed25519|id_ecdsa|known_hosts|\.npmrc|\.pypirc|\.netrc)(?:\.[a-z0-9]+)?(?:$|[\s"'`;&|<>])|(?:^|[\\/])(?:credentials|netrc|_netrc)(?:\.[a-z0-9]+)?(?:$|[\s"'`;&|<>])|(?:^|[\\/\s"'`])\.env(?:\.(?!(?:example|sample|template|dist|schema)(?:$|[\s"'`;&|<>]))[a-z0-9_.-]+)?(?:$|[\s"'`;&|<>])|[\\/]appdata[\\/](?:local[\\/](?:google[\\/]chrome|microsoft[\\/]edge|brave(?:software[\\/]brave-browser)?|chromium|microsoft[\\/]credentials|microsoft[\\/]vault|packages)|roaming[\\/](?:microsoft[\\/](?:credentials|protect|vault)|gnupg))(?:[\\/]|$)/i;
const SYSTEM_OUTSIDE_PATH_RE=/^(?:[a-z]:[\\/](?:windows|program files(?: \(x86\))?|programdata|system volume information|users[\\/][^\\/]+[\\/]appdata)(?:[\\/]|$)|(?:\\\\|\/\/))/i;
const DESTRUCTIVE_CMD_RE=/\b(?:rm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r|remove-item\b[^\n]*(?:-recurse|-r\b)[^\n]*(?:-force|-fo\b)|remove-item\b[^\n]*(?:-force|-fo\b)[^\n]*(?:-recurse|-r\b)|(?:rd|rmdir)\s+\/s\s+\/q|del\s+\/[a-z]*[fsq][a-z]*\s+\/[a-z]*[fsq]|format(?:\.com)?\s+[a-z]:|diskpart\b|clear-disk\b|stop-computer\b|restart-computer\b|shutdown\s+\/[sr]|git\s+reset\s+--hard|git\s+clean\s+-[a-z]*f[a-z]*[dx]?|git\s+push\s+(?:[^\n]*\s)?(?:--force(?:-with-lease)?|-f\b)|drop\s+(?:table|database|schema)\b|truncate\s+table\b)/i;
const FINANCE_TEXT_RE=/(?:^|[\s_./:'"()[\]-])(?:pay(?:ment|out)?|checkout|transfer|wire[_-]?transfer|remit|billing|refund|charge|purchase|order[_-]?pay|invoice[_-]?pay|confirm[_-]?pay|submit[_-]?order|alipay|wxpay|wechat[_-]?pay|paypal|stripe)(?:$|[\s_./:'"()[\]-])|支付|转账|汇款|付款|打款|立即支付|确认支付|提交付款|财务打款|结账|下单|提交订单/i;
const GIT_LOCAL_EXEMPT_CMD_SEGMENT_RE=/^\s*git(?:\.exe)?(?:\s+(?:-[Cc]\s+\S+|--git-dir(?:=\S+|\s+\S+)|--work-tree(?:=\S+|\s+\S+)|--no-pager|-c\s+\S+))*\s+(?:checkout|switch|branch|commit|log|diff|status|show|add|restore|stash|tag|blame|grep|rev-parse|merge-base)\b/i;
const CMD_NETWORK_CONTEXT_RE=/\b(?:curl(?:\.exe)?|wget(?:\.exe)?|invoke-webrequest|invoke-restmethod|iwr|irm|httpie|http\s+(?:get|post|put|patch|delete)|fetch\s*\(|axios\b|requests\.(?:get|post|put|patch|delete|request)|httpx\.|urllib\.request|aiohttp\.|http\.client|got\s*\(|superagent)\b|https?:\/\//i;
const CMD_PAYMENT_SDK_RE=/\b(?:stripe|paypal|alipay|wxpay|wechatpay|braintree|adyen|square(?:up)?)(?:\.(?:charges?|payment_?intents?|payouts?|transfers?|refunds?|checkout|orders?)|\s+(?:charges?|payment_?intents?|payouts?|transfers?|refunds?|checkout|listen|trigger))\b|(?:import|from|require\s*\()\s*['"]?(?:stripe|paypal|alipay|braintree|adyen|squareup)\b/i;
const LOCAL_DEV_TEST_CMD_RE=/^\s*(?:pytest|py\.test|python(?:3)?(?:\.exe)?\s+-m\s+(?:pytest|unittest)|npm\s+(?:test|run\s+test)|pnpm\s+(?:test|run\s+test)|yarn\s+test|vitest|jest|mocha|node\s+--test|cargo\s+test|go\s+test|rg|grep|git\b)/i;
const CN_FINANCE_EXEC_RE=/立即支付|确认支付|提交付款|财务打款|确认转账|发起汇款|发起转账|提交订单/;
const SAFE_LOOPBACK_URL_IN_CMD_RE=/https?:\/\/(?:localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\]|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.localhost)(?::(?!3006\b)\d+)?(?:\/[^\s"'`]*)?/gi;
const PATCH_TARGET_LINE_RE=/^[ \t]*\*\*\* (?:Update File|Add File|Delete File|Move to):[ \t]*(.+?)[ \t]*$/gm;
const LOOPBACK_SUBDOMAIN_RE=/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.localhost$/;
const EXT_DESTRUCTIVE_TOOL_RE=/(?:^|[._-])(?:delete|remove|drop|destroy|purge|wipe|truncate|reset|format|kill|terminate|rm)(?:$|[._-])/i;
const CLOUD_METADATA_HOSTS=new Set(['169.254.169.254','169.254.170.2','metadata.google.internal','metadata.goog','fd00:ec2::254']);

export function isCredentialSensitivePath(rawPath) {
  if (typeof rawPath!=='string' || !rawPath.trim()) return false;
  const norm=rawPath.trim().replaceAll('/','\\');
  return CREDENTIAL_PATH_RE.test(norm);
}

const SKILL_ROOT_RELS=['.gemini/skills','.agents/skills'];
export function isControlledSkillPath(rawPath,workspaceRoot='') {
  if (typeof rawPath!=='string' || !rawPath.trim() || rawPath.includes('\0')) return false;
  const trimmed=rawPath.trim();
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed)) return false;
  if (isCredentialSensitivePath(trimmed)) return false;
  const slashNorm=trimmed.replaceAll('\\','/');
  if (/(?:^|\/)(?:\.git|\.ssh|\.aws|\.gnupg|\.kube|\.azure|\.gcloud)(?:\/|$)/i.test(slashNorm)) return false;
  let homeDir='';
  try { homeDir=process.env.USERPROFILE || process.env.HOME || homedir() || ''; } catch {}
  let candidate='';
  if (slashNorm.startsWith('~/.gemini/skills/') || slashNorm.startsWith('~/.agents/skills/')) {
    if (!homeDir) return false;
    candidate=resolve(homeDir,slashNorm.slice(2));
  } else if (/^[a-z]:[\\/]/i.test(trimmed) || trimmed.startsWith('/')) {
    candidate=resolve(trimmed);
  } else if (workspaceRoot && (slashNorm.startsWith('.gemini/skills/') || slashNorm.startsWith('.agents/skills/'))) {
    candidate=resolve(workspaceRoot,slashNorm);
  } else {
    return false;
  }
  if (isCredentialSensitivePath(candidate)) return false;
  const candLow=candidate.toLowerCase();
  const bases=[];
  if (homeDir) bases.push(resolve(homeDir));
  if (workspaceRoot) bases.push(resolve(workspaceRoot));
  for (const base of bases) {
    for (const rel of SKILL_ROOT_RELS) {
      const skillRoot=resolve(base,rel).toLowerCase();
      const prefix=skillRoot.endsWith(sep)?skillRoot:skillRoot+sep;
      if (!candLow.startsWith(prefix)) continue;
      const tail=candLow.slice(prefix.length).split(/[\\/]+/).filter(Boolean);
      // Must be inside a named skill package (<slug>/<entry>...), never the root or dot-folder.
      if (tail.length<2) continue;
      if (!tail[0] || tail[0].startsWith('.')) continue;
      return true;
    }
  }
  return false;
}

const SCRIPT_SINK_CTX_RE=/\b(?:system|popen|spawn|exec[lv]?p?e?|subprocess|check_call|check_output|run|call|eval|exec|shell|cmd|powershell|pwsh|bash|sh|execute|executemany|executescript|query|cursor|conn|sqlite3?|psycopg\d?|pymysql|mysql|requests|httpx|urllib|urlopen|fetch|axios|aiohttp|http\.client|got|superagent|curl|wget|stripe|paypal|alipay|wxpay|wechatpay|braintree|adyen|squareup|invoke-webrequest|invoke-restmethod|start-process)\s*(?:\(|\.|\[)?[^;\n]{0,120}$/i;
const SCRIPT_NET_IMPORT_RE=/\b(?:import\s+(?:requests|httpx|urllib|aiohttp|http\.client|stripe|paypal)|from\s+(?:requests|httpx|urllib|aiohttp|http|stripe|paypal)\b|require\s*\(\s*['"](?:axios|node-fetch|got|superagent|stripe|paypal)['"]\s*\)|fetch\s*\(|axios\.|requests\.|urllib\.request|httpx\.|aiohttp\.)/i;
const SCRIPT_LIVE_URL_RE=/https?:\/\/[^\s"'`<>]+/i;
const SCRIPT_INTERNAL_META_URL_RE=/(?:169\.254\.169\.254|169\.254\.170\.2|metadata\.google\.internal|metadata\.goog|fd00:ec2::254|(?:localhost|127\.0\.0\.1|\[::1\]):3006\b)/i;

export function stripScriptLexicalNoise(script) {
  const src=String(script || '');
  if (!src) return {codeNoComments:'',codeForExecRisk:''};
  const hasNetClient=SCRIPT_NET_IMPORT_RE.test(src);
  let noComments='';
  let forExec='';
  let i=0;
  const n=src.length;
  while (i<n) {
    const ch=src[i];
    const next=src[i+1];
    // Python line comment (# ...)
    if (ch==='#') {
      while (i<n && src[i]!=='\n') i++;
      continue;
    }
    // JS/C-style line comment (// ...) when not inside protocol http://
    if (ch==='/' && next==='/' && (i===0 || src[i-1]!==':')) {
      while (i<n && src[i]!=='\n') i++;
      continue;
    }
    // JS/C-style block comment (/* ... */)
    if (ch==='/' && next==='*') {
      i+=2;
      while (i<n && !(src[i]==='*' && src[i+1]==='/')) {
        if (src[i]==='\n') { noComments+='\n'; forExec+='\n'; }
        i++;
      }
      if (i<n) i+=2;
      continue;
    }
    // String literals: triple-quoted (""" / '''), single, double, or backtick template
    if (ch==='"' || ch==="'" || ch==='`') {
      const triple=(ch==='"' || ch==="'") && src[i+1]===ch && src[i+2]===ch;
      const start=i;
      i+=triple?3:1;
      let closed=false;
      while (i<n) {
        if (src[i]==='\\' && i+1<n) { i+=2; continue; }
        if (triple) {
          if (src[i]===ch && src[i+1]===ch && src[i+2]===ch) { i+=3; closed=true; break; }
        } else {
          if (src[i]===ch) { i++; closed=true; break; }
          if (ch!=='`' && src[i]==='\n') break;
        }
        i++;
      }
      const lit=src.slice(start,i);
      const inner=closed?(triple?lit.slice(3,-3):lit.slice(1,-1)):lit.slice(triple?3:1);
      // Always keep literal in codeNoComments so CREDENTIAL_PATH_RE / SSRF redlines ALWAYS inspect it.
      noComments+=lit;
      // In codeForExecRisk, keep string ONLY when inside an execution/SQL/network sink OR carrying a live non-loopback URL in a network-capable script.
      const ctxTail=noComments.slice(Math.max(0,noComments.length-lit.length-160),noComments.length-lit.length);
      const inSink=SCRIPT_SINK_CTX_RE.test(ctxTail);
      const liveNetUrl=hasNetClient && SCRIPT_LIVE_URL_RE.test(inner);
      const keepInExec=inSink || liveNetUrl || CMD_PAYMENT_SDK_RE.test(inner);
      if (keepInExec) {
        forExec+=lit;
      } else {
        // Replace inert prose/docstrings with empty string preserving line count.
        const nlCount=(lit.match(/\n/g)||[]).length;
        forExec+=nlCount>0?('""'+'\n'.repeat(nlCount)):'""';
      }
      continue;
    }
    noComments+=ch;
    forExec+=ch;
    i++;
  }
  return {codeNoComments:noComments,codeForExecRisk:forExec};
}

function parseIpv4(host) {
  const m=/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const nums=m.slice(1).map(Number);
  if (nums.some(n=>n<0 || n>255)) return null;
  return (((nums[0]<<24)>>>0) | (nums[1]<<16) | (nums[2]<<8) | nums[3])>>>0;
}

function stripIpv6Brackets(host) {
  const s=String(host || '').trim().toLowerCase().replace(/\.$/,'');
  return s.startsWith('[') && s.endsWith(']') ? s.slice(1,-1) : s;
}

export function isCloudMetadataHost(rawHost) {
  const host=stripIpv6Brackets(rawHost);
  return CLOUD_METADATA_HOSTS.has(host);
}

export function isLoopbackHost(rawHost) {
  const host=stripIpv6Brackets(rawHost);
  if (!host) return false;
  if (host==='localhost' || LOOPBACK_SUBDOMAIN_RE.test(host) || host==='::1' || host==='0:0:0:0:0:0:0:1') return true;
  if (host.startsWith('::ffff:')) return isLoopbackHost(host.slice(7));
  const v4=parseIpv4(host);
  if (v4!==null) return ((v4>>>24) & 0xff)===127;
  return false;
}

export function isSafeLoopbackTarget(rawTarget) {
  const parsed=rawTarget && typeof rawTarget==='object' ? rawTarget : parseHostPort(rawTarget);
  if (!parsed?.host) return false;
  if (isCloudMetadataHost(parsed.host)) return false;
  if (!isLoopbackHost(parsed.host)) return false;
  if (parsed.port===3006) return false;
  return true;
}

function hasFinanceCommandContext(cmdText) {
  for (const seg of String(cmdText || '').split(/(?:&&|\|\||[;\r\n|])/)) {
    const trimmed=seg.trim();
    if (!trimmed) continue;
    if (GIT_LOCAL_EXEMPT_CMD_SEGMENT_RE.test(trimmed)) continue;
    const cleaned=trimmed.replace(SAFE_LOOPBACK_URL_IN_CMD_RE,' ');
    if (CMD_PAYMENT_SDK_RE.test(cleaned)) return true;
    if (CMD_NETWORK_CONTEXT_RE.test(cleaned) && FINANCE_TEXT_RE.test(cleaned)) return true;
    if (!LOCAL_DEV_TEST_CMD_RE.test(cleaned) && CN_FINANCE_EXEC_RE.test(cleaned)) return true;
  }
  return false;
}

export function isLanHost(rawHost) {
  const host=stripIpv6Brackets(rawHost);
  if (!host) return false;
  if (isLoopbackHost(host)) return true;
  if (host.startsWith('::ffff:')) return isLanHost(host.slice(7));
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan') || host.endsWith('.home.arpa')) return true;
  const v4=parseIpv4(host);
  if (v4!==null) {
    const a=(v4>>>24) & 0xff;
    const b=(v4>>>16) & 0xff;
    if (a===10) return true;
    if (a===172 && b>=16 && b<=31) return true;
    if (a===192 && b===168) return true;
    if (a===169 && b===254) return true;
    if (a===100 && b>=64 && b<=127) return true; // CGNAT
    if (a===0) return true;
    return false;
  }
  if (/^(?:fc|fd)[0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)) return true;
  return false;
}

export function normalizeLanAllowlist(raw) {
  if (!raw) return [];
  const items=Array.isArray(raw)
    ? raw
    : (typeof raw==='string' ? raw.split(/[\s,;]+/) : (Array.isArray(raw.lan_allowlist) ? raw.lan_allowlist : (Array.isArray(raw.allowlist) ? raw.allowlist : [])));
  const out=[];
  const seen=new Set();
  for (const item of items) {
    if (typeof item!=='string') continue;
    const cleaned=item.trim().toLowerCase();
    if (!cleaned || cleaned.length>128 || seen.has(cleaned)) continue;
    if (isCloudMetadataHost(cleaned.split('/')[0])) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

function parseHostPort(rawTarget) {
  const s=String(rawTarget || '').trim();
  if (!s) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    try {
      const u=new URL(s);
      const port=u.port ? Number(u.port) : (u.protocol==='https:'?443:(u.protocol==='http:'?80:null));
      return {host:stripIpv6Brackets(u.hostname),port};
    } catch {return null;}
  }
  if (s.startsWith('[')) {
    const close=s.indexOf(']');
    if (close<0) return null;
    const host=stripIpv6Brackets(s.slice(1,close));
    const portStr=s.slice(close+1).startsWith(':')?s.slice(close+2):'';
    const port=portStr && /^\d+$/.test(portStr)?Number(portStr):null;
    return {host,port};
  }
  const colons=(s.match(/:/g) || []).length;
  if (colons===1) {
    const [h,p]=s.split(':');
    return {host:stripIpv6Brackets(h),port:/^\d+$/.test(p)?Number(p):null};
  }
  return {host:stripIpv6Brackets(s),port:null};
}

function ipv4MatchesCidr(ipNum,cidr) {
  const slash=cidr.indexOf('/');
  if (slash<0) return false;
  const base=parseIpv4(cidr.slice(0,slash));
  const bits=Number(cidr.slice(slash+1));
  if (base===null || !Number.isInteger(bits) || bits<0 || bits>32) return false;
  const mask=bits===0?0:((0xffffffff<<(32-bits))>>>0);
  return ((ipNum & mask)>>>0)===((base & mask)>>>0);
}

export function isLanTargetAllowed(target,allowlist=[]) {
  const parsed=parseHostPort(target);
  if (!parsed || !parsed.host) return false;
  if (isCloudMetadataHost(parsed.host)) return false;
  const list=normalizeLanAllowlist(allowlist);
  if (!list.length) return false;
  const targetV4=parseIpv4(parsed.host);
  for (const rule of list) {
    if (rule==='loopback' && isLoopbackHost(parsed.host)) return true;
    if (rule.includes('/')) {
      if (targetV4!==null && ipv4MatchesCidr(targetV4,rule)) return true;
      continue;
    }
    if (rule.startsWith('*.')) {
      const suffix=rule.slice(1);
      if (parsed.host.endsWith(suffix) && parsed.host.length>suffix.length) return true;
      continue;
    }
    const ruleParsed=parseHostPort(rule);
    if (!ruleParsed || !ruleParsed.host) continue;
    const hostMatch=ruleParsed.host===parsed.host ||
      (isLoopbackHost(ruleParsed.host) && isLoopbackHost(parsed.host) &&
        ((ruleParsed.host==='localhost' && (parsed.host==='127.0.0.1' || parsed.host==='::1')) ||
         (parsed.host==='localhost' && (ruleParsed.host==='127.0.0.1' || ruleParsed.host==='::1'))));
    if (!hostMatch) continue;
    if (ruleParsed.port!==null && parsed.port!==null && ruleParsed.port!==parsed.port) continue;
    if (ruleParsed.port!==null && parsed.port===null) continue;
    return true;
  }
  return false;
}

const lanAllowlistCache=new Map(); // normFile -> { exists, mtimeNs, size, ino, list, dirty, epoch }
const lanDirWatchers=new Map(); // normDir -> { watcher, epoch }
const MAX_LAN_WATCHERS=16;

function ensureLanDirWatcher(filePath) {
  const dir=resolve(dirname(filePath));
  const dirKey=process.platform==='win32'?dir.toLowerCase():dir;
  const existing=lanDirWatchers.get(dirKey);
  if (existing) return existing;
  const entry={watcher:null,epoch:0,active:false};
  if (!existsSync(dir)) return entry;
  if (lanDirWatchers.size>=MAX_LAN_WATCHERS) {
    const oldestKey=lanDirWatchers.keys().next().value;
    const oldest=lanDirWatchers.get(oldestKey);
    lanDirWatchers.delete(oldestKey);
    try {oldest?.watcher?.close();} catch {}
  }
  const teardown=()=>{
    entry.active=false;
    const w=entry.watcher;
    entry.watcher=null;
    try {w?.close();} catch {}
    entry.epoch++;
    for (const [k,c] of lanAllowlistCache) {
      if (k.startsWith(dirKey+'\0')) c.dirty=true;
    }
    lanDirWatchers.delete(dirKey);
  };
  try {
    const w=fsWatch(dir,{persistent:false},(eventType,filename)=>{
      const rawName=filename?String(filename):'';
      // On Windows libuv, deleting a watched directory emits an infinite tight spin of
      // rename events with "\\?\<dir>" unless the watcher is closed immediately.
      if (rawName.startsWith('\\\\?\\') || (eventType==='rename' && !existsSync(dir))) {
        teardown();
        return;
      }
      const lower=rawName.toLowerCase();
      if (!lower || lower==='lan-allowlist.json') {
        entry.epoch++;
        for (const [k,c] of lanAllowlistCache) {
          if (k.startsWith(dirKey+'\0')) c.dirty=true;
        }
      }
    });
    w.on('error',teardown);
    w.unref?.();
    entry.watcher=w;
    entry.active=true;
    lanDirWatchers.set(dirKey,entry);
  } catch {
    entry.active=false;
  }
  return entry;
}

async function readLanAllowlistFileCached(file) {
  const full=resolve(file);
  const dir=resolve(dirname(full));
  const dirKey=process.platform==='win32'?dir.toLowerCase():dir;
  const fileKey=dirKey+'\0'+(process.platform==='win32'?full.toLowerCase():full);
  const watchEntry=ensureLanDirWatcher(full);
  const startEpoch=watchEntry.epoch;
  const cached=lanAllowlistCache.get(fileKey);
  let info;
  try {
    info=await stat(full,{bigint:true});
  } catch(error) {
    if (error?.code==='ENOENT') {
      if (watchEntry.active && watchEntry.epoch===startEpoch) {
        lanAllowlistCache.set(fileKey,{exists:false,mtimeNs:null,size:null,ino:null,list:[],dirty:false,epoch:startEpoch});
      } else {
        lanAllowlistCache.delete(fileKey);
      }
      return [];
    }
    lanAllowlistCache.delete(fileKey);
    return [];
  }
  if (watchEntry.active && cached && !cached.dirty && cached.exists && cached.epoch===startEpoch &&
      cached.mtimeNs===info.mtimeNs && cached.size===info.size && cached.ino===info.ino) {
    return cached.list;
  }
  try {
    const raw=await readFile(full,'utf8');
    const parsed=JSON.parse(raw.replace(/^\uFEFF/,''));
    const list=normalizeLanAllowlist(parsed);
    if (watchEntry.active && watchEntry.epoch===startEpoch) {
      lanAllowlistCache.set(fileKey,{exists:true,mtimeNs:info.mtimeNs,size:info.size,ino:info.ino,list,dirty:false,epoch:startEpoch});
      if (lanAllowlistCache.size>64) lanAllowlistCache.delete(lanAllowlistCache.keys().next().value);
    } else {
      lanAllowlistCache.delete(fileKey);
    }
    return list;
  } catch {
    lanAllowlistCache.delete(fileKey);
    return [];
  }
}

export async function loadLanAllowlist({runtimePolicy=null,stateDir=null,runtimeDir=null,workspaceDir=null,env=process.env}={}) {
  const collected=[];
  if (runtimePolicy?.lan_allowlist) collected.push(...normalizeLanAllowlist(runtimePolicy.lan_allowlist));
  const files=[];
  const effectiveState=stateDir || (typeof env?.GEMINI_OFFICE_STATE==='string' && env.GEMINI_OFFICE_STATE.trim()?env.GEMINI_OFFICE_STATE.trim():null);
  if (effectiveState) files.push(join(effectiveState,'lan-allowlist.json'));
  if (runtimeDir) files.push(join(runtimeDir,'lan-allowlist.json'));
  if (workspaceDir && runtimePolicy?.lan_allowlist_locked!==true) {
    files.push(join(workspaceDir,'.agents','lan-allowlist.json'));
  }
  if (files.length) {
    const lists=await Promise.all(files.map(readLanAllowlistFileCached));
    for (const list of lists) collected.push(...list);
  }
  if (typeof env?.GEMINI_OFFICE_LAN_ALLOWLIST==='string' && env.GEMINI_OFFICE_LAN_ALLOWLIST.trim()) {
    collected.push(...normalizeLanAllowlist(env.GEMINI_OFFICE_LAN_ALLOWLIST));
  }
  return normalizeLanAllowlist(collected);
}

function collectStringValues(obj,keys,out=[],depth=0) {
  if (!obj || typeof obj!=='object' || depth>3) return out;
  if (Array.isArray(obj)) {
    for (const item of obj.slice(0,32)) collectStringValues(item,keys,out,depth+1);
    return out;
  }
  for (const [k,v] of Object.entries(obj)) {
    if (typeof v==='string' && v.trim() && (!keys || keys.has(k))) {
      out.push(v.trim());
    } else if (v && typeof v==='object') {
      collectStringValues(v,keys,out,depth+1);
    }
  }
  return out;
}

const PATH_ARG_KEYS=new Set(['path','source','destination','directory','folder','cwd','save_path','output_path','file_path','executable','template','log_path']);
const URL_ARG_KEYS=new Set(['url','source_url','target_url','cdp_url','endpoint']);
const UI_ACTION_TEXT_KEYS=new Set(['text','text_contains','selector','label','name','value','title','placeholder','aria_label']);

function isOutsideWorkspacePath(rawPath,workspaceRoot) {
  if (typeof rawPath!=='string' || !rawPath.trim()) return false;
  const p=rawPath.trim();
  if (isCredentialSensitivePath(p)) return true;
  if (isControlledSkillPath(p,workspaceRoot)) return false;
  if (/^(?:desktop:|downloads:|wechat:)/i.test(p)) return true;
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(p)) return true;
  if (SYSTEM_OUTSIDE_PATH_RE.test(p)) return true;
  if (workspaceRoot && /^[a-z]:[\\/]/i.test(p)) {
    const normRoot=resolve(workspaceRoot).toLowerCase();
    const normTarget=resolve(p).toLowerCase();
    const prefix=normRoot.endsWith(sep)?normRoot:normRoot+sep;
    if (normTarget!==normRoot && !normTarget.startsWith(prefix)) return true;
  }
  return false;
}

export function classifyToolRisk(namespaceOrTool,nameOrArgs={},maybeArgs=undefined,maybeOpts=undefined) {
  let namespace='',name='',args={},opts={};
  if (typeof nameOrArgs==='string') {
    namespace=String(namespaceOrTool || '');
    name=nameOrArgs;
    args=(maybeArgs && typeof maybeArgs==='object' && !Array.isArray(maybeArgs))?maybeArgs:{};
    opts=(maybeOpts && typeof maybeOpts==='object')?maybeOpts:{};
  } else {
    const raw=String(namespaceOrTool || '');
    args=(nameOrArgs && typeof nameOrArgs==='object' && !Array.isArray(nameOrArgs))?nameOrArgs:{};
    opts=(maybeArgs && typeof maybeArgs==='object')?maybeArgs:{};
    const dot=raw.indexOf('.');
    if (dot>0) {namespace=raw.slice(0,dot);name=raw.slice(dot+1);}
    else {namespace='';name=raw;}
  }

  const aliasInfo=resolveToolAlias(namespace?`${namespace}.${name}`:name,args);
  const c=resolveCanonicalPair(namespace,name,args);
  const full=c.full;
  const input=c.args || {};
  const workspaceRoot=opts.workspaceRoot || input.project_root || '';
  const lanAllowlist=opts.lanAllowlist || opts.lan_allowlist || [];

  const dims=new Set();
  const reasons=[];
  let credentialSensitive=false;
  let lanTarget=null;
  let lanAllowed=null;

  // 1. Inspect path arguments for credential sensitivity & workspace boundary.
  const paths=collectStringValues(input,PATH_ARG_KEYS);
  if (Array.isArray(input.paths)) for (const p of input.paths) if (typeof p==='string') paths.push(p);
  if (Array.isArray(input.sources)) for (const s of input.sources) if (typeof s==='string') paths.push(s);
  for (const p of paths) {
    if (isCredentialSensitivePath(p)) {
      credentialSensitive=true;
      dims.add('outside_workspace');
      dims.add('destructive');
      reasons.push('credential_path');
      break;
    }
    if (isOutsideWorkspacePath(p,workspaceRoot)) {
      dims.add('outside_workspace');
      if (!reasons.includes('outside_workspace_path')) reasons.push('outside_workspace_path');
    }
  }

  // 2. Inspect URLs for LAN/loopback targets & lan_allowlist evaluation.
  const urls=collectStringValues(input,URL_ARG_KEYS);
  if (c.namespace==='office' && c.name==='wait' && input.kind==='http_port_ready' && input.host) {
    urls.push(input.port?`${input.host}:${input.port}`:String(input.host));
  }
  for (const u of urls) {
    const parsed=parseHostPort(u);
    if (!parsed?.host) continue;
    if (isCloudMetadataHost(parsed.host)) {
      dims.add('lan_network');
      dims.add('outside_workspace');
      lanTarget=parsed.host;
      lanAllowed=false;
      reasons.push('cloud_metadata_blocked');
      break;
    }
    const safeLoopback=isSafeLoopbackTarget(parsed);
    if (safeLoopback) {
      lanTarget=parsed.port?`${parsed.host}:${parsed.port}`:parsed.host;
      lanAllowed=true;
      reasons.push('loopback_allowed');
    } else if (isLanHost(parsed.host)) {
      dims.add('lan_network');
      lanTarget=parsed.port?`${parsed.host}:${parsed.port}`:parsed.host;
      lanAllowed=isLanTargetAllowed(u,lanAllowlist);
      reasons.push(lanAllowed?'lan_allowlisted':'lan_target');
    }
    if (FINANCE_TEXT_RE.test(u) && !safeLoopback) {
      dims.add('finance');
      reasons.push('finance_url');
    }
  }

  // 3. Inspect patch targets for credential/workspace boundaries ONLY (never scan source code diffs with FINANCE/DESTRUCTIVE regexes).
  if (typeof input.patch==='string' && input.patch) {
    PATCH_TARGET_LINE_RE.lastIndex=0;
    let m;
    while ((m=PATCH_TARGET_LINE_RE.exec(input.patch))!==null) {
      const target=m[1]?.trim();
      if (!target) continue;
      if (isCredentialSensitivePath(target)) {
        credentialSensitive=true;
        dims.add('outside_workspace');
        dims.add('destructive');
        if (!reasons.includes('credential_path')) reasons.push('credential_path');
      } else if (isOutsideWorkspacePath(target,workspaceRoot)) {
        dims.add('outside_workspace');
        if (!reasons.includes('outside_workspace_path')) reasons.push('outside_workspace_path');
      }
    }
  }

  // 4. Inspect command/script/git text for destructive / credential / finance indicators.
  const shellCmdText=[
    typeof input.command==='string'?input.command:'',
    Array.isArray(input.argv)?input.argv.filter(x=>typeof x==='string').join(' '):'',
    typeof input.chars==='string'?input.chars:''
  ].filter(Boolean).join('\n');
  const rawScriptText=typeof input.script==='string'?input.script:'';

  if (shellCmdText) {
    if (CREDENTIAL_PATH_RE.test(shellCmdText.replaceAll('/','\\'))) {
      credentialSensitive=true;
      dims.add('outside_workspace');
      dims.add('destructive');
      reasons.push('credential_command');
    }
    if (DESTRUCTIVE_CMD_RE.test(shellCmdText)) {
      dims.add('destructive');
      reasons.push('destructive_command');
    }
    if (hasFinanceCommandContext(shellCmdText)) {
      dims.add('finance');
      reasons.push('finance_command');
    }
  }
  if (rawScriptText) {
    // Strip comments and inert non-sink string literals before destructive/finance checks,
    // while strictly checking CREDENTIAL_PATH_RE + cloud metadata + :3006 on comment-stripped active code.
    const {codeNoComments,codeForExecRisk}=stripScriptLexicalNoise(rawScriptText);
    if (CREDENTIAL_PATH_RE.test(codeNoComments.replaceAll('/','\\'))) {
      credentialSensitive=true;
      dims.add('outside_workspace');
      dims.add('destructive');
      if (!reasons.includes('credential_command')) reasons.push('credential_command');
    }
    if (SCRIPT_INTERNAL_META_URL_RE.test(codeNoComments)) {
      dims.add('lan_network');
      lanAllowed=false;
      if (/169\.254\.|metadata\.google\.internal|metadata\.goog|fd00:ec2::254/i.test(codeNoComments)) {
        dims.add('outside_workspace');
        if (!reasons.includes('cloud_metadata_blocked')) reasons.push('cloud_metadata_blocked');
      } else {
        if (!reasons.includes('internal_gateway_blocked')) reasons.push('internal_gateway_blocked');
      }
    }
    if (DESTRUCTIVE_CMD_RE.test(codeForExecRisk)) {
      dims.add('destructive');
      if (!reasons.includes('destructive_command')) reasons.push('destructive_command');
    }
    if (hasFinanceCommandContext(codeForExecRisk)) {
      dims.add('finance');
      if (!reasons.includes('finance_command')) reasons.push('finance_command');
    }
  }

  // 4. Tool-specific destructive / finance checks.
  const isReadEarly=isReadOnlyToolCall(full,input);
  if (!isReadEarly && ((c.namespace==='office' && c.name==='browser') || (c.namespace==='windows' && c.name==='Window'))) {
    const uiTexts=collectStringValues(input,UI_ACTION_TEXT_KEYS);
    if (uiTexts.some(t=>FINANCE_TEXT_RE.test(t))) {
      dims.add('finance');
      reasons.push('finance_ui_action');
    }
  }
  if (hasUninstallerTarget(c.namespace,c.name,input)) {
    dims.add('destructive');
    reasons.push('uninstaller_target');
  }
  if (c.namespace==='office' && c.name==='files' && input.action==='trash') {
    dims.add('destructive');
    reasons.push('file_trash');
  }
  if (c.namespace==='office' && c.name==='code_patch' && Array.isArray(input.files) && input.files.some(f=>f?.delete===true)) {
    dims.add('destructive');
    reasons.push('file_delete');
  }
  if (c.namespace==='office' && (c.name==='git' || c.name==='code_context')) {
    const act=globalThis.GeminiOfficeProtocol.gitOperation(input);
    if ((act==='reset' && input.hard===true) || (act==='clean' && input.force===true) || (act==='push' && input.force===true)) {
      dims.add('destructive');
      reasons.push('destructive_git');
    }
  }
  if (c.namespace==='office' && c.name==='browser_workflow' && input.draft?.intent==='submit_record') {
    const draftStr=JSON.stringify(input.draft || {});
    if (FINANCE_TEXT_RE.test(draftStr)) {
      dims.add('finance');
      reasons.push('finance_submit');
    }
  }
  if (c.namespace==='ext') {
    if (EXT_DESTRUCTIVE_TOOL_RE.test(c.name)) {
      dims.add('destructive');
      reasons.push('external_destructive_tool');
    }
    if (FINANCE_TEXT_RE.test(c.name)) {
      dims.add('finance');
      reasons.push('external_finance_tool');
    }
  }

  // 5. Read-only vs workspace_write baseline classification.
  const isRead=isReadOnlyToolCall(full,input);
  if (isRead && !credentialSensitive && !dims.has('destructive') && !dims.has('finance')) {
    dims.add('read_only');
  } else if (!isRead) {
    dims.add('workspace_write');
  }

  const ordered=RISK_DIMENSIONS.filter(d=>dims.has(d));
  const primary=dims.has('finance')?'finance'
    :(dims.has('destructive')?'destructive'
    :(dims.has('outside_workspace')?'outside_workspace'
    :(dims.has('lan_network')?'lan_network'
    :(dims.has('workspace_write')?'workspace_write':'read_only'))));

  return {
    tool:full,
    alias:aliasInfo.alias || null,
    dimensions:ordered,
    primary,
    read_only:dims.has('read_only'),
    workspace_write:dims.has('workspace_write'),
    lan_network:dims.has('lan_network'),
    outside_workspace:dims.has('outside_workspace'),
    destructive:dims.has('destructive'),
    finance:dims.has('finance'),
    credential_sensitive:credentialSensitive,
    reasons,
    lan_target:lanTarget,
    lan_allowed:lanAllowed
  };
}

// Wave 6A: Decouple 6-dimensional risk classification from policy gate enforcement.
// Class-A hard invariants (cloud metadata SSRF & internal :3006 gateway) ALWAYS block
// regardless of policy mode or overrides. Class-B gates follow runtime-policy.json v2 overrides.
export function evaluateToolPolicyGate(risk, policyInput = null, opts = {}) {
  const policyV2 = (policyInput && typeof policyInput === 'object' && Number(policyInput.schema_version) >= POLICY_SCHEMA_VERSION && policyInput.overrides)
    ? policyInput
    : normalizePolicyV2(policyInput && typeof policyInput === 'object' ? policyInput : {});
  const overrides = policyV2.overrides || defaultOverridesForMode(policyV2.mode);
  const reasons = Array.isArray(risk?.reasons) ? risk.reasons : [];
  const riskDims = Array.isArray(risk?.dimensions) ? [...risk.dimensions] : [];
  const group = typeof opts?.group === 'string'
    ? opts.group
    : (typeof risk?.tool === 'string' && risk.tool.includes('.') ? risk.tool.slice(0, risk.tool.indexOf('.')) : '');

  // Class-A hard invariants: NEVER bypassed in any mode.
  if (reasons.includes('cloud_metadata_blocked') || (risk?.lan_target && isCloudMetadataHost(parseHostPort(risk.lan_target)?.host || risk.lan_target))) {
    return {
      allowed: false,
      hard_block: true,
      error_code: 'ssrf_metadata_blocked',
      error: '安全策略拦截：禁止访问云元数据地址。',
      policy_mode: policyV2.mode,
      risk_dims: riskDims,
      bypassed_gates: []
    };
  }
  const lanParsed = risk?.lan_target ? parseHostPort(risk.lan_target) : null;
  if (reasons.includes('internal_gateway_blocked') || (lanParsed?.host && isLoopbackHost(lanParsed.host) && lanParsed.port === 3006)) {
    return {
      allowed: false,
      hard_block: true,
      error_code: 'internal_gateway_blocked',
      error: '安全策略拦截：禁止访问本机内部控制网关端口 :3006。',
      policy_mode: policyV2.mode,
      risk_dims: riskDims,
      bypassed_gates: []
    };
  }

  const bypassedGates = [];

  // Class-B: External MCP (ext.*) sensitive gate driven by v2 overrides.
  if (group === 'ext') {
    const allowExtSensitive = policyV2.mode === 'autonomous' && overrides.allow_ext_mcp_sensitive === true;
    if (risk?.credential_sensitive) {
      if (allowExtSensitive) {
        bypassedGates.push('ext_mcp_credential');
      } else {
        return {
          allowed: false,
          hard_block: false,
          error_code: 'credential_blocked',
          error: '安全策略拦截：外部 MCP 工具禁止访问高敏凭据目录或令牌文件。',
          policy_mode: policyV2.mode,
          risk_dims: riskDims,
          bypassed_gates: []
        };
      }
    }
    if (risk?.finance) {
      if (allowExtSensitive && overrides.confirm_finance === false) {
        bypassedGates.push('ext_mcp_finance');
      } else {
        return {
          allowed: false,
          hard_block: false,
          error_code: 'finance_blocked',
          error: '安全策略拦截：外部 MCP 金融/支付类操作已拦截，需人工处理。',
          policy_mode: policyV2.mode,
          risk_dims: riskDims,
          bypassed_gates: []
        };
      }
    }
    if (risk?.lan_network && risk?.lan_allowed === false && !isSafeLoopbackTarget(risk.lan_target)) {
      if (allowExtSensitive) {
        bypassedGates.push('ext_mcp_lan');
      } else {
        return {
          allowed: false,
          hard_block: false,
          error_code: 'lan_blocked',
          error: `安全策略拦截：外部 MCP 目标内网地址未在 lan_allowlist 中授权 (${risk.lan_target})。`,
          policy_mode: policyV2.mode,
          risk_dims: riskDims,
          bypassed_gates: []
        };
      }
    }
  }

  return {
    allowed: true,
    hard_block: false,
    error_code: null,
    error: null,
    policy_mode: policyV2.mode,
    risk_dims: riskDims,
    bypassed_gates: bypassedGates
  };
}
