import {execFile,spawn} from 'node:child_process';
import {createHash,randomInt,randomUUID} from 'node:crypto';
import {createReadStream,existsSync,watch} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {mkdir,open,readdir,readFile,realpath,rename,rm,lstat,stat,unlink,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {basename,dirname,extname,isAbsolute,join,relative,resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {batchStatus,beginBatch} from '../office/batch-receipts.mjs';
import {killProcessTree,managedPython} from '../office/read-worker.mjs';
import '../auto-insert/work-origin.js';
import '../auto-insert/browser-dom-kernel.js';
import {
  BROWSER_RISK_POLICY_SPEC,
  IRREVERSIBLE_SUBMIT_HINT_RE,
  READ_DETAILS_RE,
  SECRET_FIELD_SELECTOR,
  SENSITIVE_STORAGE_KEY_RE,
  classifyActionRisk,
  isLoginUrl as policyIsLoginUrl,
  isRiskV2Enabled,
  isSensitiveFieldName,
  isSsoIdpHost as policyIsSsoIdpHost,
  isSsoIdpUrl as policyIsSsoIdpUrl,
  reviewDecisionForPolicy,
  reviewRequiredForMode
} from './cua-risk-policy.mjs';
import {
  normalizePolicyV2,
  resolvePolicyFromTexts,
  stripBom
} from './policy-sot.mjs';

const runtime=fileURLToPath(new URL('../',import.meta.url));
const resolvedRuntime=resolve(runtime);
const workHelperScript=fileURLToPath(new URL('./work-helper.py',import.meta.url));
const resolveWorkPython=()=>existsSync(managedPython)?managedPython:(process.env.GEMINI_OFFICE_TEST_PYTHON || 'python');
const dependency=createRequire(new URL('./browser-deps/package.json',import.meta.url));
const run=promisify(execFile);
const parseUrl=globalThis.geminiOfficeWorkUrl;
// Wave 2 (Slice 2C): shared zero-dependency DOM kernel (same file the MV3 daily surface injects).
const domKernel=globalThis.GeminiOfficeDomKernel;
export const PERSISTENT_WORK_KILL_SWITCH='GEMINI_OFFICE_DISABLE_PERSISTENT_WORK';
const PERSISTENT_WINDOW_OFFSCREEN=-32000;
export const DEFAULT_WORK_SNAPSHOT_DIFF_FRESHNESS_MS=10*60*1000;
export function resolvePersistentWorkMode({env=process.env,persistSessions=true,persistentProfile,chromium=null}={}) {
  const kill=String(env?.[PERSISTENT_WORK_KILL_SWITCH] ?? '').trim().toLowerCase();
  if (['1','true','yes','on'].includes(kill)) return {enabled:false,reason:'kill_switch'};
  if (persistentProfile===false) return {enabled:false,reason:'disabled_by_option'};
  if (persistentProfile!==true && persistSessions===false) return {enabled:false,reason:'ephemeral_sessions'};
  if (chromium && typeof chromium.launchPersistentContext!=='function') return {enabled:false,reason:'unsupported_driver'};
  return {enabled:true,reason:persistentProfile===true?'explicit':'default'};
}
export function resolveWorkProfileScope(args=null,sessionId='default',defaultScope=null) {
  const sid=typeof sessionId==='string' && sessionId.trim() ? sessionId.trim().slice(0,200) : 'default';
  const rawExplicit=args?.profile_scope ?? args?._profile_scope ?? defaultScope ?? null;
  if (typeof rawExplicit==='string' && rawExplicit.trim()) {
    const clean=rawExplicit.trim();
    const low=clean.toLowerCase();
    if (low==='shared') return 'shared';
    if (low==='default') return 'default';
    if (low==='isolated' || low==='session') return 'session:'+sid;
    return 'scope:'+clean.slice(0,120);
  }
  const acct=typeof args?.account_scope==='string' && args.account_scope.trim() ? args.account_scope.trim().slice(0,80) : '';
  const grp=typeof args?.session_group==='string' && args.session_group.trim() ? args.session_group.trim().slice(0,80) : '';
  if (acct || grp) {
    return 'acct:'+[acct,grp].filter(Boolean).join('|');
  }
  if (sid==='default') return 'default';
  return 'session:'+sid;
}
export function persistentWorkProfileDir(stateDir,family,profileScope=null) {
  const fam=String(family || 'chromium').toLowerCase().replace(/[^a-z0-9_-]/g,'') || 'chromium';
  const scope=typeof profileScope==='string' ? profileScope.trim() : '';
  if (!scope || scope==='default' || scope==='shared') {
    return join(stateDir,'.work-profile',fam);
  }
  const hash=createHash('sha256').update(scope).digest('hex').slice(0,16);
  const readable=scope.replace(/^(?:session|scope|acct):/i,'').toLowerCase().replace(/[^a-z0-9_-]+/g,'-').replace(/^-+|-+$/g,'').slice(0,24);
  const scopedName=readable ? `${fam}-${readable}-${hash}` : `${fam}-${hash}`;
  return join(stateDir,'.work-profile',scopedName);
}
const roles='button link textbox searchbox option combobox listbox checkbox radio switch tab menuitem menuitemcheckbox menuitemradio slider spinbutton treeitem status alert'.split(' ');
const controls=['button','a[href]','a:not([href])','textarea','input:not([type=hidden])','select','output','summary',
  '[contenteditable]:not([contenteditable=false])','[tabindex="0"]','[aria-live]',...roles.map(role=>'[role="'+role+'"]')].join(',');
const secret=SECRET_FIELD_SELECTOR;
const runtimeRiskPolicySpec=()=>({...BROWSER_RISK_POLICY_SPEC,riskV2:isRiskV2Enabled()});
const ledgerDomain='.work-browser-requests';
const writes=new Set(['open','navigate','reload','act','run_plan','close']);
function check(ok,message) {if (!ok) throw Error(message);}

const LOOPBACK_CDP_HOSTS=new Set(['127.0.0.1','localhost','[::1]','::1']);
const LOOPBACK_SUBDOMAIN_RE=/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.localhost$/;
function isLoopbackHostname(rawHost) {
  const host=String(rawHost || '').trim().toLowerCase().replace(/\.$/,'');
  const bare=host.startsWith('[') && host.endsWith(']') ? host.slice(1,-1) : host;
  if (!bare) return false;
  if (bare==='localhost' || bare==='::1' || bare==='0:0:0:0:0:0:0:1') return true;
  if (LOOPBACK_SUBDOMAIN_RE.test(bare)) return true;
  if (bare.startsWith('::ffff:')) return isLoopbackHostname(bare.slice(7));
  if (/^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(bare)) {
    return bare.split('.').every(n=>Number(n)>=0 && Number(n)<=255);
  }
  return false;
}
function isSafeLoopbackUrl(addressOrUrl) {
  if (!addressOrUrl) return false;
  try {
    const u=addressOrUrl instanceof URL ? addressOrUrl : new URL(String(addressOrUrl));
    if (!['http:','https:'].includes(u.protocol)) return false;
    if (!isLoopbackHostname(u.hostname)) return false;
    if (u.port==='3006') return false;
    return true;
  } catch {return false;}
}
const PROTECTED_CDP_HOSTS=['gemini.google.com','myaccount.google.com','passwords.google.com','account.microsoft.com','account.live.com'];
const SENSITIVE_SESSION_STORAGE_KEY_RE=SENSITIVE_STORAGE_KEY_RE;

export function assertSafeLocalCdpUrl(rawUrl) {
  check(typeof rawUrl==='string' && rawUrl.trim().length>0 && rawUrl.length<=512 && !/[\r\n\0]/.test(rawUrl),
    'cdp_url_invalid：attach_cdp 需要有效的本机调试端口地址 (cdp_url)');
  let parsed;
  try {parsed=new URL(rawUrl.trim());} catch {
    throw Error('cdp_url_invalid：cdp_url 格式无效');
  }
  check(parsed.protocol==='http:' || parsed.protocol==='ws:',
    'cdp_origin_denied：connectOverCDP 仅允许 http:// 或 ws:// 协议');
  check(!parsed.username && !parsed.password,
    'cdp_origin_denied：connectOverCDP 禁止包含 URL 凭据');
  const host=parsed.hostname.toLowerCase().replace(/\.$/,'');
  check(LOOPBACK_CDP_HOSTS.has(host),
    'cdp_origin_denied：connectOverCDP 仅允许附着本机 127.0.0.1 / localhost / [::1] 调试端口，已拦截非本机地址');
  const portNum=Number(parsed.port);
  check(Number.isInteger(portNum) && portNum>=1 && portNum<=65535,
    'cdp_url_invalid：attach_cdp 需要显式指定合法的本机调试端口号');
  check(portNum!==3006,
    'cdp_origin_denied：禁止附着本机网关控制端口 3006');
  return parsed;
}

export function sanitizeDiagUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl!=='string') return '';
  try {
    const u=new URL(rawUrl);
    if (!['http:','https:','ws:','wss:'].includes(u.protocol)) {
      return u.protocol+'//[non-http]';
    }
    const safePath=u.pathname.split('/').map(seg=>seg.length>48?'…':seg).join('/').slice(0,240);
    return u.origin+safePath;
  } catch {
    return String(rawUrl).split(/[?#]/)[0].slice(0,180);
  }
}

export function sanitizeDiagText(value,opts={}) {
  const maxLen=Number.isInteger(opts?.maxLen) && opts.maxLen>0
    ? opts.maxLen
    : ((opts?.loopback || isSafeLoopbackUrl(opts?.origin)) ? 1600 : 350);
  return String(value || '')
    .replace(/(?:https?|wss?):\/\/[^\s"'<>]+/gi,m=>sanitizeDiagUrl(m))
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi,'[email]')
    .replace(/(authorization["']?\s*[:=]\s*["']?)(?:bearer\s+|basic\s+)?[^\s,;'"}\]]+/gi,'$1[redacted]')
    .replace(/((?:set-)?cookie["']\s*[:=]\s*["'])[^"'\r\n]+/gi,'$1[redacted]')
    .replace(/((?:set-)?cookie\s*[:=]\s*)[^\r\n]+/gi,'$1[redacted]')
    .replace(/(\b(?:bearer|basic)\s+)[A-Za-z0-9._~+/=-]{6,}/gi,'$1[redacted]')
    .replace(/(\b(?:access_?token|id_?token|refresh_?token|auth_?token|token|password|passwd|secret|api_?key|apikey|session_?id|client_?secret)["']?\s*[:=]\s*["']?)[^\s,;'"&}\]]+/gi,'$1[redacted]')
    .slice(0,maxLen);
}

// This fixed function describes a visible DOM element. No caller-supplied script runs in the page.
export function inspectControls(input,extra) {
  const rp=(input && !(input instanceof Element) && input.riskPolicy) || extra?.riskPolicy || null;
  const compileRe=(spec,fallback)=>spec && typeof spec.source==='string' ? new RegExp(spec.source,spec.flags || 'i') : fallback;
  const contextTexts=new WeakMap();
  const normalize=v=>String(v || '').replace(/\s+/g,' ').trim();
  const compact=v=>normalize(v).slice(0,200);
  function elementId(el) {
    if (!el) return undefined;
    const ids=globalThis.__goWorkElementIds ??= {next:0,nodes:new WeakMap()};
    if (!ids.nodes.has(el)) ids.nodes.set(el,++ids.next);
    return ids.nodes.get(el);
  }
  const rootId=elementId(typeof document==='undefined'?null:document.documentElement);
  function nextAncestorAcrossShadow(el) {
    if (!el) return null;
    if (el.assignedSlot) return el.assignedSlot;
    if (el.parentElement) return el.parentElement;
    if (el.parentNode && el.parentNode.nodeType===1) return el.parentNode;
    return el.getRootNode?.()?.host || null;
  }
  function closestAcrossShadow(el,sel) {
    const seen=new Set();
    for (let cur=el;cur && !seen.has(cur);cur=nextAncestorAcrossShadow(cur)) {
      seen.add(cur);
      if (cur.matches?.(sel)) return cur;
    }
    return null;
  }
  const secretSel=rp?.secretSelector || 'input[type=password],input[autocomplete*=password i],input[autocomplete=one-time-code i],input[autocomplete^="cc-" i]';
  const secretNameRe=compileRe(rp?.secretName,/密码|验证码|动态口令|credit.card.number|card.?number|cvv|cvc|password|passwd|passphrase|one.time.code|\botp\b/i);
  function isSecretControl(el) {
    if (!el || (el.nodeType!=null && el.nodeType!==1) || !el.tagName) return false;
    if (el.matches?.(secretSel)) return true;
    const tag=String(el.tagName || '').toLowerCase();
    const type=String(el.type || '').toLowerCase();
    const roleAttr=String(el.getAttribute?.('role') || '').toLowerCase();
    const isEditableField=tag==='input' || tag==='textarea' || el.isContentEditable || roleAttr==='textbox' || roleAttr==='searchbox';
    if (!isEditableField || ['button','submit','reset','checkbox','radio','file','image'].includes(type)) return false;
    const labelledBy=el.getAttribute?.('aria-labelledby')?.split(/\s+/).map(id=>el.getRootNode?.()?.getElementById?.(id)?.textContent || '').join(' ').trim();
    const labelText=Array.from(el.labels || [],l=>l.innerText || l.textContent).join(' ');
    const wrapLabel=closestAcrossShadow(el,'label')?.innerText || '';
    const nonValText=(!el.isContentEditable && tag!=='input' && tag!=='textarea') ? el.innerText : '';
    const combined=normalize([el.getAttribute?.('aria-label'),labelledBy,labelText,wrapLabel,el.placeholder,el.title,nonValText,el.name,el.id].filter(Boolean).join(' '));
    return secretNameRe.test(combined);
  }
  function elementText(el) {
    if (!el) return '';
    const direct=normalize(el.innerText);
    if (direct) return direct;
    const slots=el.querySelectorAll?.('slot');
    if (slots && slots.length) {
      const parts=[];
      for (const slot of slots) {
        const assigned=typeof slot.assignedNodes==='function' ? slot.assignedNodes({flatten:true}) : [];
        for (const n of assigned) {
          const t=normalize(n.nodeType===3 ? n.nodeValue : (n.innerText || n.textContent));
          if (t) parts.push(t);
        }
      }
      if (parts.length) return normalize(parts.join(' '));
    }
    return '';
  }
  function contextText(area) {
    if (!area) return '';
    if (!contextTexts.has(area)) contextTexts.set(area,elementText(area));
    return contextTexts.get(area);
  }
  let scrollableIndexMap=null;
  function getScrollableIndex(container) {
    if (!container || container.nodeType!==1) return -1;
    if (!scrollableIndexMap) {
      scrollableIndexMap=new WeakMap();
      const roots=[document];
      const seenR=new Set([document]);
      for (let i=0;i<roots.length && roots.length<512;i++) {
        try {
          const tw=document.createTreeWalker(roots[i],NodeFilter.SHOW_ELEMENT);
          for (let n=tw.nextNode();n && roots.length<512;n=tw.nextNode()) {
            if (n.shadowRoot && !seenR.has(n.shadowRoot)) {seenR.add(n.shadowRoot);roots.push(n.shadowRoot);}
          }
        } catch {}
      }
      let idx=0;
      for (const r of roots) {
        try {
          const tw=document.createTreeWalker(r,NodeFilter.SHOW_ELEMENT);
          for (let n=tw.nextNode();n;n=tw.nextNode()) {
            const nt=String(n.tagName || '').toLowerCase();
            if (nt==='html' || nt==='body') continue;
            if (n.scrollHeight>n.clientHeight+4 || n.scrollWidth>n.clientWidth+4) {
              const st=getComputedStyle(n);
              if (/(auto|scroll|overlay)/.test(st.overflowY || '') || /(auto|scroll|overlay)/.test(st.overflowX || '') || n.scrollTop>0 || n.scrollLeft>0) {
                scrollableIndexMap.set(n,idx++);
              }
            }
          }
        } catch {}
      }
    }
    return scrollableIndexMap.has(container) ? scrollableIndexMap.get(container) : -1;
  }
  function collectScrollContainers(el) {
    const out=[];
    const seen=new Set();
    for (let cur=nextAncestorAcrossShadow(el);cur && !seen.has(cur) && out.length<3;cur=nextAncestorAcrossShadow(cur)) {
      seen.add(cur);
      if (cur.nodeType!==1 || !cur.tagName) continue;
      const ct=String(cur.tagName).toLowerCase();
      if (ct==='html' || ct==='body') continue;
      if (cur.scrollHeight>cur.clientHeight+4 || cur.scrollWidth>cur.clientWidth+4) {
        const st=getComputedStyle(cur);
        if (/(auto|scroll|overlay)/.test(st.overflowY || '') || /(auto|scroll|overlay)/.test(st.overflowX || '') || cur.scrollTop>0 || cur.scrollLeft>0) {
          out.push({
            id:cur.id || '',
            testid:cur.getAttribute?.('data-testid') || '',
            tag:ct,
            role:cur.getAttribute?.('role') || '',
            ariaLabel:normalize(cur.getAttribute?.('aria-label') || '').slice(0,80),
            scrollTop:Math.round(cur.scrollTop || 0),
            scrollLeft:Math.round(cur.scrollLeft || 0),
            nth:getScrollableIndex(cur)
          });
        }
      }
    }
    return out;
  }
  function describe(el,forAction=false) {
    if (!el.isConnected || isSecretControl(el)) return null;
    const tag=el.tagName.toLowerCase(),type=String(el.type || '').toLowerCase();
    const isFileInput=tag==='input' && type==='file';
    let hiddenFile=false;
    const rects=el.getClientRects();
    const bounds=el.getBoundingClientRect();
    const style=getComputedStyle(el);
    const geomVisible=rects.length>0 && style.visibility!=='hidden' && bounds.width>0 && bounds.height>0;
    if (!geomVisible) {
      if (!isFileInput || el.disabled) return null;
      const nodeVis=node=>{
        if (!node || !node.isConnected) return false;
        const st=getComputedStyle(node);
        if (st.display==='none' || st.visibility==='hidden') return false;
        const r=node.getBoundingClientRect();
        return r.width>0 && r.height>0;
      };
      const hasVisibleLabel=Array.from(el.labels || []).some(nodeVis);
      const container=closestAcrossShadow(el,'label,button,[role=button],form,dialog,[role=dialog],[role=alertdialog],div,section,main');
      if (!hasVisibleLabel && !nodeVis(container)) return null;
      hiddenFile=true;
    }
    const labelledBy=el.getAttribute('aria-labelledby')?.split(/\s+/).map(id=>el.getRootNode().getElementById?.(id)?.textContent || '').join(' ').trim();
    const labelText=Array.from(el.labels || [],l=>l.innerText || l.textContent).join(' ');
    const wrapLabel=hiddenFile && !labelText ? closestAcrossShadow(el,'label')?.innerText : '';
    const fullName=normalize(el.getAttribute('aria-label') || labelledBy || labelText || wrapLabel ||
      el.placeholder || el.title || (!el.isContentEditable && elementText(el)) || el.name || el.id ||
      (hiddenFile ? ('file-upload'+(el.accept?' '+el.accept:'')) : ''));
    const name=fullName.slice(0,200);
    // Skip unlabelled non-interactive a:not([href]) / generic tabindex=0 wrappers unless clickable.
    if (!forAction && tag==='a' && !el.hasAttribute?.('href') && !name && style.cursor!=='pointer' && el.getAttribute('tabindex')==null) return null;
    if (!forAction && el.getAttribute('tabindex')==='0' && !el.getAttribute('role') && !el.isContentEditable &&
        !['button','a','input','textarea','select','summary','output'].includes(tag) && style.cursor!=='pointer' && !name) return null;
    const row=closestAcrossShadow(el,'li,tr,[role=row],[role=listitem]');
    let rowKey='';
    if(row){
      for(const attr of ['data-row-key','data-row-id','row-id','data-id']){
        const key=row.getAttribute(attr);
        if(key){rowKey=attr+'='+key;break;}
      }
      if(!rowKey){
        const cell=row.querySelector(':scope > th[scope=row],:scope > [role=rowheader]') ||
          row.querySelector(':scope > td,:scope > [role=gridcell],:scope > [role=cell]');
        if(cell && !cell.contains(el) && !cell.querySelector('input,select,textarea,[contenteditable=true]'))rowKey=normalize(cell.innerText);
      }
    }
    if (isSecretControl(el)) return null;
    const role=el.getAttribute('role') || ({button:'button',summary:'button',select:'combobox',textarea:'textbox',output:'status',a:'link'}[tag]) || (['checkbox','radio'].includes(type)?type:((style.cursor==='pointer' || el.hasAttribute?.('onclick')) && !['input','textarea','select'].includes(tag)?'button':tag));
    const form=el.form || closestAcrossShadow(el,'form,[role=search],[role=group][aria-label],[role=toolbar][aria-label]'),dialog=closestAcrossShadow(el,'dialog,[role=dialog],[role=alertdialog]');
    const context=compact([name,form?.getAttribute('aria-label'),dialog?contextText(dialog):'',dialog?.getAttribute('aria-label'),
      form?.querySelector('legend,h1,h2,h3')?.textContent].join(' '));
    let bar=el.parentElement,filterBar=false;
    for(let i=0;bar && i<4 && !bar.matches('main,body,dialog,[role=dialog],[role=alertdialog]');i++,bar=bar.parentElement) {
      if(bar.querySelector('input[type=search],[role=searchbox],input[placeholder*="搜索"],input[placeholder*="查询"],input[placeholder*="筛选"],input[placeholder*="search" i]') ||
         bar.querySelector('input,select,[role=combobox]') && [...bar.querySelectorAll('button')].some(b=>/^(查询|筛选|搜索|search|filter)$/i.test(b.textContent.trim()))) {filterBar=true;break;}
    }
    const filterResetExplicit=compileRe(rp?.filterResetExplicit,/^(?:清空|清除|重置)(?:搜索|查询|过滤|筛选)(?:条件)?$|^(?:clear|reset)\s+(?:search|filters?)$/i);
    const filterResetBare=compileRe(rp?.filterResetBare,/^(?:清空|清除|重置|clear|reset)$/i);
    const filterReset=!dialog && (filterResetExplicit.test(name) ||
      filterResetBare.test(name) && !!(form?.matches('[role=search]') ||
        form?.querySelector('input[type=search]') || /筛选|搜索|过滤|search|filters?/i.test(context) || filterBar));
    const payment=compileRe(rp?.payment,/支付|付款|转账|汇款|打款|充值|提现|扣款|发红包|结算|提交订单|购买|下单|放款|划拨|收银台|\b(?:pay|payment|checkout|purchase|remit|withdraw|billing|charge|transfer)\b/i);
    const explicitPayment=compileRe(rp?.explicitPayment,/(?:立即|确认|提交|完成|执行)(?:支付|付款|转账|汇款|打款|充值|提现|扣款|结算|购买|下单|放款|划拨)|提交订单|发红包|\b(?:pay|checkout|transfer|remit|withdraw)\s+now\b|\bconfirm\s+(?:payment|transfer|order|checkout|purchase)\b|\b(?:place\s+order|submit\s+payment|complete\s+(?:payment|purchase|checkout))\b|^(?:checkout|pay|purchase\s+now|buy\s+now)$/i);
    const readDetails=compileRe(rp?.readDetails,/^(?:查看|查询|检索|浏览|打印|导出|下载|筛选|统计|汇总|分析)(?:.*?(?:支付|付款|转账|汇款|结算|账单|采购|订单|财务|资金|收费|收款))?(?:记录|明细|详情|历史|凭证|列表|报表|账单|单据|数据)?$|^(?:支付|付款|转账|汇款|结算|账单|采购|收费|收款)(?:记录|明细|详情|历史|凭证|列表|管理|报表|查询|设置|方式|标准|中心|单据|申请|统计|汇总|分析|导出)$|^(?:购买须知|付费升级|升级套餐|会员升级|套餐升级|订单结算中心|结算中心|账单中心|财务中心)$|^(?:财务|资金)(?:报表|明细|详情|记录|查询|管理|统计|汇总|分析|导出)$|^(?:view|show|print|export|download|list|manage|search|filter|query|report)\s+(?:payment|transfer|billing|order|purchase|finance|financial|ledger)s?(?:\s+(?:history|details|receipt|list|records?))?$|^(?:payment\s+methods?|stripe\s+billing|billing(?:\s*(?:&|and)\s*plans?|\s+(?:settings|history|info|details|overview|portal|dashboard|summary|plans?|invoices?|center))|purchase\s+(?:history|orders?|details|records?|list|guide|management)|(?:order|payment|transfer|transaction)\s+(?:history|details|records?|list|summary|log)|(?:file|data)\s+transfer|transfer\s+files?|transfer\s+to\s+(?:folder|project|team|group|archive|trash|bin|workspace|directory|channel|board)|git\s+checkout(?:\s+\S+)*|checkout\s+(?:branch|tag|commit|pr|pull\s+request|code|repo)(?:\s+\S+)*)$/i);
    const genericConfirm=compileRe(rp?.genericConfirm,/^(?:确定|确认|提交|同意|立即提交|确认提交|立即确认|确认无误|下一步|继续|是|ok|confirm|submit|yes|proceed|continue|done)(?:\s*[!！])?$/i);
    const amountPattern=compileRe(rp?.amountOrPayee,/收款[方人户名]|付款[方人]|收款账号|实付|应付|合计|总价|金额|[¥￥$€£]|\b(?:amount|payee|recipient|total|checkout)\b/i);
    const financialConfirmCtx=compileRe(rp?.financialConfirmContext,/确认(?:支付|付款|转账|汇款|打款|充值|提现|结算|下单|购买|扣款)|提交支付|收银台|\bcheckout\b|\bconfirm\s+(?:payment|transfer|order|purchase|checkout|withdrawal)\b/i);
    const riskV2=rp?.riskV2!==false;
    const isNav=(tag==='a' && role!=='button') || ['tab','menuitem','menuitemcheckbox','menuitemradio','treeitem'].includes(role) || (role==='link' && tag!=='button');
    const clickable=tag==='button'||tag==='a'||['submit','button','image'].includes(type)||['button','link','menuitem','menuitemcheckbox','menuitemradio'].includes(role)||Boolean(el.hasAttribute?.('onclick'));
    const paymentArea=dialog||form||row||el.parentElement;
    const paymentText=clickable ? contextText(paymentArea) : '';
    const hasAmountOrConfirmCtx=amountPattern.test(paymentText) || !!dialog || financialConfirmCtx.test(paymentText);
    const directFinancial=clickable && !readDetails.test(fullName) && (
      riskV2
        ? (!isNav && (explicitPayment.test(fullName) || (payment.test(fullName) && hasAmountOrConfirmCtx)))
        : (explicitPayment.test(fullName) || payment.test(fullName))
    );
    const contextFinancial=clickable && !readDetails.test(fullName) && !(riskV2 && isNav) && (['submit','image'].includes(type) || genericConfirm.test(fullName)) &&
      payment.test(paymentText) && !readDetails.test(paymentText) && hasAmountOrConfirmCtx;
    const financial=directFinancial || contextFinancial;
    const amounts=financial?[...paymentArea?.querySelectorAll('input,select')||[]].filter(f=>(typeof f.checkVisibility==='function'?f.checkVisibility():true)&&
      /收款方|收款人|金额|payee|recipient|amount/i.test([f.name,f.getAttribute('aria-label'),f.labels?.[0]?.textContent].join(' '))&&
      !f.matches('input[type=password],input[autocomplete^="cc-" i]')).map(f=>compact(f.value)).slice(0,5):[];
    const destructiveRe=compileRe(rp?.destructive,/永久删除|彻底删除|彻底清除|确认删除|批量删除|删除(?:全部|所有)|永久注销|注销(?!登录)|销户|解绑|销毁|清空(?:全部|所有|数据|回收站|账[号户]|库|表)|全部删除|全部清空|强制删除|恢复出厂|卸载|格式化(?:磁盘|分区|驱动器)?|(?:确认|立即|同意)?授权(?:应用|访问|登录|给)|\b(?:permanently\s+delete|delete\s+permanently|confirm\s+(?:delete|remove)|delete\s+(?:my\s+|this\s+|the\s+)?(?:account|user|workspace|organization|org|project|repo|repository|database|all)|close\s+account|remove\s+account|unbind|revoke|grant\s+(?:access|permission)|authorize\s+(?:app|application|access|oauth)|factory\s+reset|uninstall|empty\s+recycle\s+bin|format\s+(?:disk|drive|volume)|wipe\s+all|destroy(?:\s+all)?|purge(?:\s+all)?)\b/i);
    const dialogDestructiveRe=compileRe(rp?.dialogDestructive,/删除|清除|移除|清空|销毁|\b(?:delete|remove|erase|purge|destroy|wipe|clear\s+all)\b/i);
    const clearOnlyRe=compileRe(rp?.clearOnly,/^清空$|清空(?:全部|所有|数据|回收站|内容|记录|列表)/);
    const destructive=clickable && !financial && !filterReset && (
      destructiveRe.test(fullName) ||
      (clearOnlyRe.test(fullName) && !filterReset) ||
      ((genericConfirm.test(fullName) || dialogDestructiveRe.test(fullName)) && !!dialog && (destructiveRe.test(paymentText) || dialogDestructiveRe.test(paymentText))) ||
      (['submit','image'].includes(type) && (destructiveRe.test(paymentText) || (!!dialog && dialogDestructiveRe.test(paymentText))))
    );
    const sensitiveAction=financial || destructive;
    let reviewSummary;
    if (sensitiveAction) {
      const excerpts=[name,...amounts], patterns=financial?[payment,amountPattern]:[destructiveRe,dialogDestructiveRe];
      for(const pattern of patterns) {
        const match=pattern.exec(paymentText);
        if(match) excerpts.push(paymentText.slice(Math.max(0,match.index-24),match.index+96));
      }
      reviewSummary=[...new Set(excerpts.filter(Boolean))].join(' · ').slice(0,360);
    }
    const rawId=typeof el.id==='string' && el.id.length>0 && el.id.length<=60 ? el.id : undefined;
    const rawTestId=el.getAttribute('data-testid') || undefined;
    const box={x:Math.round(bounds.left||0),y:Math.round(bounds.top||0),w:Math.round(bounds.width||0),h:Math.round(bounds.height||0)};
    const vw=typeof innerWidth==='number' && innerWidth>0 ? innerWidth : (document.documentElement?.clientWidth || 1280);
    const vh=typeof innerHeight==='number' && innerHeight>0 ? innerHeight : (document.documentElement?.clientHeight || 800);
    let rectBounds=bounds;
    if (hiddenFile) {
      const lbl=el.labels?.[0] || closestAcrossShadow(el,'label');
      const lb=lbl?.getBoundingClientRect?.();
      if (lb && lb.width>0 && lb.height>0) rectBounds=lb;
    }
    let rect1000,rawRect1000;
    if (rectBounds && (rectBounds.width>0 || rectBounds.height>0)) {
      const rx1=(rectBounds.left/vw)*1000,ry1=(rectBounds.top/vh)*1000,rx2=(rectBounds.right/vw)*1000,ry2=(rectBounds.bottom/vh)*1000;
      const cl=v=>Math.max(0,Math.min(1000,Math.round(v)));
      const cx1=cl(rx1),cy1=cl(ry1),cx2=Math.max(cx1,cl(rx2)),cy2=Math.max(cy1,cl(ry2));
      rect1000=[cx1,cy1,cx2,cy2];
      rawRect1000=[rx1,ry1,rx2,ry2];
    }
    const scrollContainers=collectScrollContainers(el);
    return {_nodeId:elementId(el),_rootId:rootId,name,tag,type,role,enabled:!el.disabled && el.getAttribute('aria-disabled')!=='true',
      context:row?compact(contextText(row)):undefined,
      ...(rowKey?{_rowKey:rowKey}:{}),
      checked:['checkbox','radio'].includes(type)?(el.indeterminate?'mixed':el.checked):el.getAttribute('aria-checked')??undefined,
      pressed:el.getAttribute('aria-pressed')??undefined,expanded:el.getAttribute('aria-expanded')??undefined,
      selected:tag==='select'?Array.from(el.selectedOptions,o=>compact(o.label)):el.getAttribute('aria-selected')??undefined,
      text:compact(elementText(el)),value:type==='file'?undefined:typeof el.value==='string'?el.value.slice(0,1200):
        el.isContentEditable?el.textContent.slice(0,1200):undefined,
      files:type==='file'?Array.from(el.files || [],f=>({name:f.name,size:f.size})):undefined,
      ...(hiddenFile?{hidden_file_input:true}:{}),
      options:tag==='select'?Array.from(el.options).slice(0,80).map(o=>({label:compact(o.label),value:o.value,disabled:o.disabled || o.parentElement?.disabled===true,selected:o.selected})):undefined,
      sensitive_action:sensitiveAction,financial,destructive,
      financial_summary:reviewSummary,
      ...(rawId?{_id:rawId}:{}),
      ...(rawTestId?{_testid:rawTestId}:{}),
      ...(rect1000?{rect_1000:rect1000,_rawRect1000:rawRect1000}:{}),
      _box:box,
      _scrollY:typeof scrollY==='number'?Math.round(scrollY):0,
      ...(scrollContainers.length?{_scrollContainers:scrollContainers}:{}),
      ...(forAction && sensitiveAction ? {review_context:[fullName,paymentText,...amounts]} : {})};
  }
  if(input instanceof Element) return describe(input,true);
  if (input?.direct) {
    const {selector,text,ctrlSel}=input.direct;
    const roots=[document];
    const seenDirectRoots=new Set([document]);
    for (let i=0;i<roots.length && roots.length<512;i++) {
      const walker=document.createTreeWalker(roots[i],NodeFilter.SHOW_ELEMENT);
      for (let el=walker.nextNode();el && roots.length<512;el=walker.nextNode()) {
        if (el.shadowRoot && !seenDirectRoots.has(el.shadowRoot)) {
          seenDirectRoots.add(el.shadowRoot);
          roots.push(el.shadowRoot);
        }
      }
    }
    const matches=(selector,predicate)=>roots.flatMap(root=>[...root.querySelectorAll(selector)].filter(el=>{
      if (!predicate(el) || isSecretControl(el)) return false;
      if (el.matches('input[type=file]') && input.direct.allowHiddenFile) return !!describe(el);
      const box=el.getBoundingClientRect();
      return box.width>0 && box.height>0 && getComputedStyle(el).visibility!=='hidden';
    }));
    let nodes,rank=0;
    if (selector) {
      nodes=matches(selector,()=>true);
    } else {
      const needle=normalize(text).toLowerCase();
      const label=el=>normalize(el.getAttribute('aria-label') ||
        (el.getAttribute('aria-labelledby') || '').split(/\s+/).map(id=>el.getRootNode().getElementById?.(id)?.textContent || '').join(' ').trim() ||
        Array.from(el.labels||[],l=>l.innerText).join(' ') || el.placeholder || el.title ||
        (!el.isContentEditable && elementText(el)) || el.name || el.id).toLowerCase();
      const exact=[];
      const partial=matches(ctrlSel,el=>label(el).includes(needle));
      for (const el of partial) if (label(el)===needle) exact.push(el);
      nodes=exact.length?exact:partial;
      rank=exact.length?0:1;
      if (!nodes.length) {
        const leaves=matches('a,button,span,div,li,label,td',el=>el.childElementCount<=3 && normalize(el.innerText).toLowerCase()===needle);
        nodes=leaves.filter(el=>!leaves.some(child=>child!==el && el.contains(child)));
        rank=2;
      }
    }
    return {nodes,rank,rootId,title:document.title.slice(0,120)};
  }
  if(input && input.activeElement===true) {
    if (typeof document==='undefined') return {ok:false,error:'active_element_unavailable'};
    let el=document.activeElement || null;
    const seenShadow=new Set();
    while (el && el.shadowRoot && el.shadowRoot.activeElement && !seenShadow.has(el.shadowRoot)) {
      seenShadow.add(el.shadowRoot);
      el=el.shadowRoot.activeElement;
    }
    if (!el || el===document.body || el===document.documentElement) {
      return {ok:true,hit:false,secret:false,desc:null,formSubmitDesc:null};
    }
    const activeTag=String(el.tagName || '').toLowerCase();
    if (activeTag==='iframe' || activeTag==='frame') {
      const r=el.getBoundingClientRect();
      return {
        ok:true,hit:true,secret:false,
        iframe:{
          left:r.left,top:r.top,width:r.width,height:r.height,
          id:el.id || '',name:el.getAttribute('name') || '',src:el.getAttribute('src') || ''
        },
        desc:null,
        formSubmitDesc:null
      };
    }
    const seenSecret=new Set();
    for (let cur=el;cur && !seenSecret.has(cur);cur=nextAncestorAcrossShadow(cur)) {
      seenSecret.add(cur);
      if (isSecretControl(cur)) return {ok:true,hit:true,secret:true,desc:null,formSubmitDesc:null};
      if (String(cur.tagName || '').toLowerCase()==='label') {
        if (cur.control && isSecretControl(cur.control)) return {ok:true,hit:true,secret:true,desc:null,formSubmitDesc:null};
        const forId=cur.getAttribute?.('for');
        const forEl=forId ? cur.getRootNode?.()?.getElementById?.(forId) : null;
        if (forEl && isSecretControl(forEl)) return {ok:true,hit:true,secret:true,desc:null,formSubmitDesc:null};
      }
    }
    const clickActionSel='button,a[href],a,[role="button"],[role="link"],[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"],[onclick]';
    let desc=describe(el,true);
    if (!desc?.sensitive_action) {
      const outerClickable=closestAcrossShadow(nextAncestorAcrossShadow(el),clickActionSel);
      if (outerClickable && !isSecretControl(outerClickable)) {
        const outerDesc=describe(outerClickable,true);
        if (outerDesc?.sensitive_action) desc=outerDesc;
      }
    }
    let formSubmitDesc=null;
    const elForm=el.form || closestAcrossShadow(el,'form');
    if (elForm && ['input','select'].includes(activeTag) && !['button','submit','reset','image'].includes(String(el.type || '').toLowerCase())) {
      const submitCandidates=elForm.querySelectorAll('button:not([type]),button[type="submit"],input[type="submit"],input[type="image"]');
      for (const btn of submitCandidates) {
        if (btn.disabled || btn.getAttribute?.('aria-disabled')==='true') continue;
        const bd=describe(btn,true);
        if (bd?.sensitive_action) {formSubmitDesc=bd;break;}
      }
    }
    return {ok:true,hit:true,secret:false,desc,formSubmitDesc};
  }
  if(input && input.point && typeof input.point==='object') {
    if (typeof document==='undefined' || typeof document.elementFromPoint!=='function') {
      return {ok:false,error:'hit_test_unavailable'};
    }
    const rawX=Number(input.point.x),rawY=Number(input.point.y);
    if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) {
      return {ok:false,error:'invalid_point'};
    }
    const vw=typeof innerWidth==='number' && innerWidth>0 ? innerWidth : rawX+1;
    const vh=typeof innerHeight==='number' && innerHeight>0 ? innerHeight : rawY+1;
    const x=Math.max(0,Math.min(rawX,vw-1));
    const y=Math.max(0,Math.min(rawY,vh-1));
    let root=document,el=null;
    for (let d=0;d<16;d++) {
      const h=root?.elementFromPoint?.(x,y);
      if (!h || h===el) break;
      el=h;
      if (el.shadowRoot) root=el.shadowRoot;
      else break;
    }
    if (!el) return {ok:true,hit:false,secret:false,desc:null};
    const hitTag=String(el.tagName || '').toLowerCase();
    if (hitTag==='iframe' || hitTag==='frame') {
      const r=el.getBoundingClientRect();
      const cs=getComputedStyle(el);
      const bLeft=parseFloat(cs.borderLeftWidth) || 0;
      const bTop=parseFloat(cs.borderTopWidth) || 0;
      const bRight=parseFloat(cs.borderRightWidth) || 0;
      const bBottom=parseFloat(cs.borderBottomWidth) || 0;
      const pLeft=parseFloat(cs.paddingLeft) || 0;
      const pTop=parseFloat(cs.paddingTop) || 0;
      const pRight=parseFloat(cs.paddingRight) || 0;
      const pBottom=parseFloat(cs.paddingBottom) || 0;
      const scaleX=el.offsetWidth>0 && r.width>0 ? r.width/el.offsetWidth : 1;
      const scaleY=el.offsetHeight>0 && r.height>0 ? r.height/el.offsetHeight : 1;
      const contentW=Math.max(0,(el.offsetWidth || r.width)-bLeft-bRight-pLeft-pRight);
      const contentH=Math.max(0,(el.offsetHeight || r.height)-bTop-bBottom-pTop-pBottom);
      const childX=(rawX-r.left)/(scaleX || 1)-bLeft-pLeft;
      const childY=(rawY-r.top)/(scaleY || 1)-bTop-pTop;
      return {
        ok:true,hit:true,secret:false,
        iframe:{
          childX,childY,contentW,contentH,
          left:r.left,top:r.top,width:r.width,height:r.height,
          id:el.id || '',name:el.getAttribute('name') || '',src:el.getAttribute('src') || ''
        },
        desc:null
      };
    }
    // Check credential protection across shadow/slot ancestors, including <label> targeting a secret control.
    const seenSecret=new Set();
    for (let cur=el;cur && !seenSecret.has(cur);cur=nextAncestorAcrossShadow(cur)) {
      seenSecret.add(cur);
      if (isSecretControl(cur)) return {ok:true,hit:true,secret:true,desc:null};
      if (String(cur.tagName || '').toLowerCase()==='label') {
        if (cur.control && isSecretControl(cur.control)) return {ok:true,hit:true,secret:true,desc:null};
        const forId=cur.getAttribute?.('for');
        const forEl=forId ? cur.getRootNode?.()?.getElementById?.(forId) : null;
        if (forEl && isSecretControl(forEl)) return {ok:true,hit:true,secret:true,desc:null};
        const innerEditables=cur.querySelectorAll?.('input,textarea,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="searchbox"]') || [];
        for (const ie of innerEditables) {
          if (isSecretControl(ie)) return {ok:true,hit:true,secret:true,desc:null};
        }
      }
    }
    const interactiveSel='button,a[href],a,input,textarea,select,summary,label,[contenteditable]:not([contenteditable="false"]),[role="button"],[role="link"],[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"],[role="tab"],[role="option"],[role="checkbox"],[role="radio"],[role="switch"],[role="textbox"],[role="searchbox"],[role="combobox"],[onclick]';
    const clickActionSel='button,a[href],a,[role="button"],[role="link"],[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"],[onclick]';
    let target=closestAcrossShadow(el,interactiveSel);
    if (target && String(target.tagName || '').toLowerCase()==='label') {
      const outerBtn=closestAcrossShadow(nextAncestorAcrossShadow(target),clickActionSel);
      if (outerBtn) {
        target=outerBtn;
      } else if (target.control) {
        if (isSecretControl(target.control)) return {ok:true,hit:true,secret:true,desc:null};
        target=target.control;
      }
    }
    if (!target) {
      const stopTags=new Set(['html','body','main','form','dialog']);
      const seenPtr=new Set();
      let cur=el,depth=0,bestPtr=null;
      while (cur && depth<6 && !seenPtr.has(cur)) {
        seenPtr.add(cur);
        const t=String(cur.tagName || '').toLowerCase();
        if (stopTags.has(t)) break;
        const st=getComputedStyle(cur);
        const r=cur.getBoundingClientRect();
        if (st.cursor==='pointer' && r.width>=10 && r.height>=10 && r.width<=600 && r.height<=200) {
          bestPtr=cur;
          if (normalize(cur.innerText || cur.getAttribute?.('aria-label') || '')) break;
        }
        cur=nextAncestorAcrossShadow(cur);
        depth++;
      }
      target=bestPtr || el;
    }
    if (isSecretControl(target)) return {ok:true,hit:true,secret:true,desc:null};
    const desc=describe(target,true);
    if (!desc?.sensitive_action) {
      const outerClickable=closestAcrossShadow(nextAncestorAcrossShadow(target),clickActionSel);
      if (outerClickable && !isSecretControl(outerClickable)) {
        const outerDesc=describe(outerClickable,true);
        if (outerDesc?.sensitive_action) {
          return {ok:true,hit:true,secret:false,desc:outerDesc};
        }
      }
    }
    return {ok:true,hit:true,secret:false,desc};
  }
  const {selector,limit,controlOffset=0,scope=null,includeViewportOnly=false,inViewport=false,query=null,role=null,region1000=null,prevControlsHash=null}=input;
  const vpOnly=Boolean(includeViewportOnly || inViewport);
  const queryStr=typeof query==='string' && query.trim() ? normalize(query).toLowerCase() : '';
  const queryTokens=queryStr ? queryStr.split(/\s+/).filter(Boolean) : [];
  let roleSet=null;
  if (typeof role==='string' && role.trim()) {
    roleSet=new Set(role.split(',').map(s=>s.trim().toLowerCase()).filter(Boolean));
  } else if (Array.isArray(role) && role.length) {
    roleSet=new Set(role.map(s=>String(s || '').trim().toLowerCase()).filter(Boolean));
  }
  const validRegion=Array.isArray(region1000) && region1000.length===4 ? region1000.map(Number) : null;
  const hasFilter=Boolean(queryStr || (roleSet && roleSet.size) || validRegion);
  const collectLimit=hasFilter ? 10000 : (controlOffset+limit+1);
  let totalControlCount=0;
  function filterScoreRow(row) {
    if (!hasFilter) return 1;
    const rName=String(row.role || '').toLowerCase();
    const tName=String(row.tag || '').toLowerCase();
    const tpName=String(row.type || '').toLowerCase();
    if (roleSet && roleSet.size) {
      const isTextInput=tName==='textarea' || (tName==='input' && ['','text','search','email','url','tel','number'].includes(tpName));
      const roleMatched=roleSet.has(rName) || roleSet.has(tName) ||
        ((roleSet.has('textbox') || roleSet.has('edit') || roleSet.has('input')) && (rName==='textbox' || rName==='searchbox' || isTextInput)) ||
        (roleSet.has('searchbox') && tName==='input' && tpName==='search') ||
        ((roleSet.has('combobox') || roleSet.has('select')) && (rName==='combobox' || tName==='select')) ||
        (roleSet.has('button') && (rName==='button' || tName==='button' || (tName==='input' && ['button','submit','reset'].includes(tpName)))) ||
        ((roleSet.has('link') || roleSet.has('a')) && (rName==='link' || tName==='a'));
      if (!roleMatched) return 0;
    }
    if (validRegion) {
      const raw=row._rawRect1000 || row.rect_1000;
      if (!Array.isArray(raw) || raw.length!==4) return 0;
      const [rx1,ry1,rx2,ry2]=validRegion;
      const [ax1,ay1,ax2,ay2]=raw;
      if (!(ax2>rx1 && ax1<rx2 && ay2>ry1 && ay1<ry2)) return 0;
    }
    if (!queryStr) return 1;
    const nm=String(row.name || '').toLowerCase();
    const hay=`${nm} ${String(row.text || '').toLowerCase()} ${String(row.value || '').toLowerCase()} ${String(row.context || '').toLowerCase()} ${String(row._id || '').toLowerCase()} ${String(row._testid || '').toLowerCase()} ${rName}`;
    if (nm===queryStr) return 100;
    if (nm.startsWith(queryStr)) return 80;
    if (nm.includes(queryStr)) return 60;
    if (hay.includes(queryStr)) return 45;
    if (queryTokens.length>1 && queryTokens.every(tok=>hay.includes(tok))) {
      const inName=queryTokens.filter(tok=>nm.includes(tok)).length;
      return 30+inName*5;
    }
    return 0;
  }
  const dialogSel='dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"]';
  const skipShadowTags=new Set(['SCRIPT','STYLE','NOSCRIPT','LINK','META','BR','HR','IMG','INPUT','TEXTAREA','SELECT','OPTION','SVG','PATH','VIDEO','AUDIO','CANVAS','IFRAME']);
  const pointerTags=new Set(['DIV','SPAN','LI','I','IMG','SVG','CANVAS','P','H3','H4','TD','ARTICLE','SECTION']);
  const shadowRootsFound=[];
  const seenShadowRoots=new Set();
  const registerShadowRoot=sr=>{
    if (sr && !seenShadowRoots.has(sr)) {
      seenShadowRoots.add(sr);
      shadowRootsFound.push(sr);
    }
  };
  const collectRootsDeep=startRoot=>{
    const list=[startRoot];
    const seenList=new Set([startRoot]);
    for(let i=0;i<list.length && list.length<512;i++) {
      const cur=list[i];
      if(!cur) continue;
      if(cur.nodeType===1 && cur.shadowRoot && !seenList.has(cur.shadowRoot)) {
        seenList.add(cur.shadowRoot);
        list.push(cur.shadowRoot);
        registerShadowRoot(cur.shadowRoot);
      }
      try {
        const tw=document.createTreeWalker(cur,NodeFilter.SHOW_ELEMENT);
        for(let el=tw.nextNode();el && list.length<512;el=tw.nextNode()) {
          if(!skipShadowTags.has(el.tagName) && el.shadowRoot && !seenList.has(el.shadowRoot)) {
            seenList.add(el.shadowRoot);
            list.push(el.shadowRoot);
            registerShadowRoot(el.shadowRoot);
          }
        }
      } catch {}
    }
    return list;
  };
  let scanRoots=[document];
  const hasScope=typeof scope==='string' && Boolean(scope.trim());
  if(hasScope) {
    const scopeSel=scope.trim();
    const matched=[];
    const seenM=new Set();
    try {
      for(const r of collectRootsDeep(document)) {
        if(r.nodeType===1 && r.matches?.(scopeSel) && !seenM.has(r)) {seenM.add(r);matched.push(r);}
        for(const el of (r.querySelectorAll?.(scopeSel) || [])) {
          if(!seenM.has(el)) {seenM.add(el);matched.push(el);}
        }
      }
    } catch(err) {
      return {selector_error:String(err?.message || err),nodes:[],rows:[],text:''};
    }
    scanRoots=matched;
  }
  const inDialog=[],visible=[],outside=[];
  const seenEls=new Set();
  let pointerCount=0;
  const POINTER_CAP=56;
  function isInView(el) {
    const box=el.getBoundingClientRect();
    let inView=box.width>0 && box.height>0 && box.bottom>0 && box.right>0 && box.top<innerHeight && box.left<innerWidth;
    if (!inView && el.tagName==='INPUT' && String(el.type || '').toLowerCase()==='file') {
      const lbl=el.labels?.[0] || closestAcrossShadow(el,'label');
      if (lbl) {
        const lb=lbl.getBoundingClientRect();
        inView=lb.width>0 && lb.height>0 && lb.bottom>0 && lb.right>0 && lb.top<innerHeight && lb.left<innerWidth;
      }
    }
    return inView;
  }
  function maybeCollect(el,fromDialog) {
    if(seenEls.has(el)) return;
    const isStd=el.matches(selector);
    if(!isStd) {
      if(pointerCount>=POINTER_CAP || !pointerTags.has(el.tagName)) return;
      const inDlg=fromDialog || Boolean(closestAcrossShadow(el,dialogSel));
      const inView=isInView(el);
      if(!inDlg && !inView && (!hasScope || vpOnly)) return;
      const box=el.getBoundingClientRect();
      // Wave 1: Cover small icons (>=4x4) and interactive cards (<=1000x400), plus SVG/Canvas interactive widgets.
      if(box.width<4 || box.height<4 || box.width>1000 || box.height>400) return;
      const st=getComputedStyle(el);
      const isSvgOrCanvas=el.tagName==='SVG' || el.tagName==='CANVAS';
      const hasExplicitClick=Boolean(el.hasAttribute?.('onclick')) || st.cursor==='pointer';
      const hasAriaOrTitle=Boolean(el.getAttribute?.('aria-label') || el.getAttribute?.('title'));
      if(!hasExplicitClick && !(isSvgOrCanvas && hasAriaOrTitle)) return;
      if(!isSvgOrCanvas && el.querySelector?.('button,a[href],input,select,textarea,[role="button"],[role="link"]')) return;
      if(el.parentElement && seenEls.has(el.parentElement)) return;
      const row=describe(el);
      if(!row || (!row.name && !isSvgOrCanvas) || (row.name && row.name.length>120)) return;
      if(!row.name && isSvgOrCanvas) row.name=el.tagName.toLowerCase();
      seenEls.add(el);
      pointerCount++;
      totalControlCount++;
      const score=filterScoreRow(row);
      if(score<=0) return;
      const bucket=inDlg ? inDialog : (inView ? visible : outside);
      if(bucket.length<collectLimit) bucket.push({el,row,score,order:totalControlCount});
      return;
    }
    seenEls.add(el);
    const inDlg=fromDialog || Boolean(closestAcrossShadow(el,dialogSel));
    const inView=isInView(el);
    if(!inDlg && !inView && vpOnly) return;
    const group=inDlg?inDialog:(inView?visible:outside);
    if(group.length<collectLimit) {
      const row=describe(el);
      if(row) {
        totalControlCount++;
        const score=filterScoreRow(row);
        if(score>0) group.push({el,row,score,order:totalControlCount});
      }
    }
  }
  function walkTree(root,fromDialog,visitedRoots=new Set()) {
    if(!root || visitedRoots.has(root)) return;
    visitedRoots.add(root);
    if(root.nodeType===1) maybeCollect(root,fromDialog);
    const walker=document.createTreeWalker(root,NodeFilter.SHOW_ELEMENT);
    for(let el=walker.nextNode();el;el=walker.nextNode()) {
      maybeCollect(el,fromDialog);
      if(el.shadowRoot) {
        registerShadowRoot(el.shadowRoot);
        walkTree(el.shadowRoot,fromDialog,visitedRoots);
      }
      if(inDialog.length>=collectLimit) return;
    }
  }
  if(limit>0 && scanRoots.length) {
    // Tier 1: Active modals/dialogs FIRST (handles portals mounted at the end of <body> before topnav/sidebar!).
    const visitedDialogRoots=new Set();
    for(const sr of scanRoots) {
      const deepRoots=collectRootsDeep(sr);
      for(const r of deepRoots) {
        if(r.nodeType===1 && r.matches?.(dialogSel)) walkTree(r,true,visitedDialogRoots);
        for(const dlg of (r.querySelectorAll?.(dialogSel) || [])) {
          const rect=dlg.getBoundingClientRect?.();
          if(rect && rect.width>0 && rect.height>0 && getComputedStyle(dlg).visibility!=='hidden') {
            walkTree(dlg,true,visitedDialogRoots);
          }
        }
        if(inDialog.length>=collectLimit) break;
      }
      if(inDialog.length>=collectLimit) break;
    }
    // Tier 2 & 3: Viewport controls, then offscreen controls (unless includeViewportOnly)
    if(inDialog.length<collectLimit) {
      const visitedMainRoots=new Set();
      for(const sr of scanRoots) walkTree(sr,false,visitedMainRoots);
    }
  }
  const ordered=inDialog.concat(visible,outside);
  if (queryStr && ordered.length>1) {
    ordered.sort((a,b)=>((b.score || 0)-(a.score || 0)) || ((a.order || 0)-(b.order || 0)));
  }
  const selected=ordered.slice(controlOffset,controlOffset+limit);
  const hasMoreControls=ordered.length>controlOffset+limit;
  const canvasCount=(typeof document!=='undefined' && document.querySelectorAll)
    ? Array.from(document.querySelectorAll('canvas')).filter(c=>{
        const r=c.getBoundingClientRect?.();
        return Boolean(r && r.width>=32 && r.height>=32);
      }).length
    : 0;

  // Collect main_text piercing open Shadow DOMs once (deduplicating nested shadow roots and keeping Shadow direct text nodes — P2-24).
  function collectDeepMainText(roots) {
    const skipTextTags=new Set(['SCRIPT','STYLE','NOSCRIPT','TEMPLATE','SVG']);
    const parts=[];
    let len=0;
    const maxLen=160000;
    const visitedShadows=new Set();
    const isVisNode=node=>{
      if(!node || !node.isConnected) return false;
      if(typeof node.checkVisibility==='function') {
        try {if(!node.checkVisibility({checkVisibilityCSS:true})) return false;} catch {}
      }
      const seenAnc=new Set();
      for(let cur=node;cur && cur.nodeType===1 && !seenAnc.has(cur);cur=nextAncestorAcrossShadow(cur)) {
        seenAnc.add(cur);
        if(cur.hidden) return false;
        const st=getComputedStyle(cur);
        if(st.display==='none' || st.visibility==='hidden') return false;
      }
      return true;
    };
    const containsDeep=(container,node)=>{
      if(container===document) return true;
      if(!container || !node) return false;
      if(container===node || container.contains?.(node)) return true;
      const seenAnc=new Set();
      for(let cur=node;cur && !seenAnc.has(cur);cur=nextAncestorAcrossShadow(cur)) {
        seenAnc.add(cur);
        if(cur===container || container.contains?.(cur)) return true;
      }
      return false;
    };
    const walkShadow=node=>{
      if(!node || len>=maxLen) return;
      if(node.nodeType===3) {
        const chunk=String(node.nodeValue || '').replace(/\s+/g,' ').trim();
        if(chunk) {parts.push(chunk);len+=chunk.length+1;}
        return;
      }
      if(node.nodeType===11) {
        if(visitedShadows.has(node)) return;
        visitedShadows.add(node);
        for(const c of node.childNodes || []) walkShadow(c);
        return;
      }
      if(node.nodeType!==1) return;
      if(skipTextTags.has(node.tagName) || node.matches?.('input[type=password],input[autocomplete*=password i],input[autocomplete=one-time-code i],input[autocomplete^="cc-" i]') || !isVisNode(node)) return;
      if(node.tagName==='SLOT') {
        const assigned=typeof node.assignedNodes==='function'?node.assignedNodes({flatten:true}):[];
        if(assigned && assigned.length) return;
      }
      if(node.shadowRoot) walkShadow(node.shadowRoot);
      for(const c of node.childNodes || []) walkShadow(c);
    };
    for(const r of roots) {
      const target=r===document?(document.body || document.documentElement):r;
      if(!target) continue;
      // Discover any shadow roots under r even if walkTree exited early or limit === 0.
      const discoveredRoots=collectRootsDeep(r);
      const localShadows=discoveredRoots.filter(x=>x && x.nodeType===11);
      const light=String(target.innerText || '');
      if(light) {parts.push(light);len+=light.length+1;}
      if(localShadows.length) {
        for(const sr of localShadows) {
          if(len>=maxLen || visitedShadows.has(sr)) continue;
          if(sr.host && containsDeep(r,sr.host) && isVisNode(sr.host)) walkShadow(sr);
        }
      }
    }
    return parts.join('\n').slice(0,maxLen);
  }
  const mainText=scanRoots.length?collectDeepMainText(scanRoots):'';
  const rows=selected.map(r=>r.row);
  // Wave 1: Fast deterministic in-page 64-bit FNV-1a hash of controls & text for zero-serialization diff_only short-circuit.
  const fnv64=str=>{
    let h1=2166136261,h2=2166136261^0x9e3779b9;
    for(let i=0;i<str.length;i++) {
      const c=str.charCodeAt(i);
      h1=Math.imul(h1^c,16777619);
      h2=Math.imul(h2^(c+(i&255)),2246822519);
    }
    return (h1>>>0).toString(36)+'-'+(h2>>>0).toString(36);
  };
  let sigBuf=String(rows.length)+'|';
  for(let i=0;i<rows.length;i++) {
    const r=rows[i];
    sigBuf+=[
      r.name??'',r.tag||'',r.type||'',r.role||'',r.enabled===false?'0':'1',
      r._nodeId,r._id||'',r._testid||'',r.context||'',r._rowKey||'',r.checked??'',r.pressed??'',r.expanded??'',
      Array.isArray(r.selected)?r.selected.join(','):(r.selected??''),
      r.text!==r.name?(r.text||''):'',r.value??'',
      r.files?r.files.map(f=>f.name+':'+f.size).join(','):'',
      r.hidden_file_input?'1':'',r.options?r.options.length:'',
      r.sensitive_action?'1':'',r.financial?'1':'',r.destructive?'1':'',r.financial_summary||''
    ].join('\x1f')+'\x1e';
  }
  const controlsHash=fnv64(sigBuf);
  const unchanged=Boolean(prevControlsHash && prevControlsHash===controlsHash);
  return {rootId,nodes:selected.map(r=>r.el),rows,hasMoreControls,filteredInPage:hasFilter,totalControlCount,matchedControlCount:ordered.length,canvasCount,text:mainText,textHash:fnv64(mainText),controlsHash,unchanged};
}

// Fixed read-only structured DOM extractor (text, links, tables, matched items) with Shadow DOM piercing. No caller-supplied script runs in the page.
function extractStructuredDom(opts) {
  const {selector,tableOnly,maxItems,maxText}=opts;
  const compact=v=>String(v || '').replace(/\s+/g,' ').trim();
  const skipTags=new Set(['SCRIPT','STYLE','NOSCRIPT','TEMPLATE','SVG']);
  const skipShadowTags=new Set(['SCRIPT','STYLE','NOSCRIPT','LINK','META','BR','HR','IMG','INPUT','TEXTAREA','SELECT','OPTION','SVG','PATH','VIDEO','AUDIO','CANVAS','IFRAME']);
  const secretSel='input[type=password],input[autocomplete*=password i],input[autocomplete=one-time-code i],input[autocomplete^="cc-" i]';
  function isHidden(el) {
    if(!el || !el.isConnected) return true;
    if(typeof el.checkVisibility==='function') {
      try {return !el.checkVisibility({checkVisibilityCSS:true});} catch {}
    }
    for(let cur=el;cur && cur.nodeType===1;cur=cur.parentElement || cur.getRootNode?.()?.host || null) {
      if(cur.hidden) return true;
      const style=getComputedStyle(cur);
      if(style.display==='none' || style.visibility==='hidden') return true;
    }
    return false;
  }
  function collectDeepRoots(start) {
    const roots=[start];
    for(let i=0;i<roots.length && roots.length<64;i++) {
      const cur=roots[i];
      if(!cur) continue;
      if(cur.nodeType===1 && cur.shadowRoot && !roots.includes(cur.shadowRoot)) roots.push(cur.shadowRoot);
      try {
        const tw=document.createTreeWalker(cur,NodeFilter.SHOW_ELEMENT);
        for(let el=tw.nextNode();el && roots.length<64;el=tw.nextNode()) {
          if(!skipShadowTags.has(el.tagName) && el.shadowRoot && !roots.includes(el.shadowRoot)) roots.push(el.shadowRoot);
        }
      } catch {}
    }
    return roots;
  }
  function queryAllDeep(start,sel) {
    const out=[],seen=new Set();
    for(const r of collectDeepRoots(start)) {
      if(r.nodeType===1 && r.matches?.(sel) && !seen.has(r)) {seen.add(r);out.push(r);}
      for(const el of (r.querySelectorAll?.(sel) || [])) {
        if(!seen.has(el)) {seen.add(el);out.push(el);}
      }
    }
    return out;
  }
  function cleanText(root) {
    if(!root) return '';
    const parts=[];
    let len=0;
    const visitedShadows=new Set();
    function walkText(scope) {
      if (!scope || len>=maxText) return;
      if (scope.nodeType===11) {
        if (visitedShadows.has(scope)) return;
        visitedShadows.add(scope);
      }
      const walker=document.createTreeWalker(scope,NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
      for(let node=walker.nextNode();node && len<maxText;node=walker.nextNode()) {
        if (node.nodeType===1) {
          if (skipTags.has(node.tagName) || node.matches?.(secretSel) || isHidden(node)) continue;
          if (node.shadowRoot && !visitedShadows.has(node.shadowRoot)) walkText(node.shadowRoot);
          continue;
        }
        // P2-24: Direct text nodes under a ShadowRoot have parentElement === null and parentNode === ShadowRoot.
        const rawParent=node.parentNode;
        if (rawParent && rawParent.nodeType===1 && rawParent.tagName==='SLOT') {
          const assigned=typeof rawParent.assignedNodes==='function'?rawParent.assignedNodes({flatten:true}):[];
          if (assigned && assigned.length) continue;
        }
        const parent=node.parentElement || (rawParent?.nodeType===11 ? rawParent.host : null);
        if(!parent || skipTags.has(parent.tagName) || parent.closest?.('script,style,noscript,template,svg') || parent.matches?.(secretSel) || isHidden(parent)) continue;
        const chunk=node.nodeValue.replace(/\s+/g,' ');
        if(!chunk.trim()) continue;
        parts.push(chunk.trim());
        len+=chunk.length+1;
      }
    }
    if (root.nodeType===1 && root.shadowRoot) walkText(root.shadowRoot);
    walkText(root);
    return parts.join('\n').slice(0,maxText);
  }
  function extractTable(el) {
    const caption=compact(el.querySelector?.('caption')?.textContent || el.getAttribute?.('aria-label') || '').slice(0,160) || undefined;
    const headers=[];
    const rows=[];
    let totalRows=0;
    if(el.tagName==='TABLE') {
      const theadRow=el.querySelector('thead tr');
      if(theadRow) {
        for(const cell of theadRow.querySelectorAll('th,td')) headers.push(compact(cell.innerText).slice(0,160));
      }
      const trList=Array.from(el.querySelectorAll('tr')).filter(tr=>tr.closest('table')===el && tr!==theadRow && !isHidden(tr));
      if(!headers.length && trList.length) {
        const firstCells=Array.from(trList[0].querySelectorAll('th,td'));
        if(firstCells.length && firstCells.every(c=>c.tagName==='TH')) {
          for(const cell of firstCells) headers.push(compact(cell.innerText).slice(0,160));
          trList.shift();
        }
      }
      for(const tr of trList) {
        const cells=Array.from(tr.querySelectorAll('th,td')).filter(c=>c.closest('tr')===tr && !c.querySelector(secretSel));
        const vals=cells.map(c=>compact(c.innerText).slice(0,300));
        if(!vals.some(Boolean)) continue;
        totalRows++;
        if(rows.length<maxItems) rows.push(vals);
      }
    } else {
      const colHeaders=Array.from(el.querySelectorAll('[role="columnheader"]')).filter(h=>!isHidden(h));
      for(const h of colHeaders) headers.push(compact(h.innerText).slice(0,160));
      const ariaRows=Array.from(el.querySelectorAll('[role="row"]')).filter(r=>!isHidden(r));
      for(const r of ariaRows) {
        const cells=Array.from(r.querySelectorAll('[role="cell"],[role="gridcell"],[role="rowheader"]')).filter(c=>!c.querySelector(secretSel));
        if(!cells.length) continue;
        const vals=cells.map(c=>compact(c.innerText).slice(0,300));
        if(!vals.some(Boolean)) continue;
        totalRows++;
        if(rows.length<maxItems) rows.push(vals);
      }
    }
    return {
      ...(caption?{caption}:{}),
      headers,
      rows,
      total_rows:totalRows,
      ...(totalRows>rows.length?{truncated:true}:{})
    };
  }
  let roots=[];
  if(selector) {
    try {roots=queryAllDeep(document,selector);}
    catch(err) {return {selector_error:String(err.message || err)};}
  } else {
    const main=document.querySelector('main,article,[role="main"]');
    roots=[main || document.body].filter(Boolean);
  }
  const visibleRoots=roots.filter(r=>!isHidden(r));
  const targetRoots=visibleRoots.length?visibleRoots:roots;
  const tables=[];
  const seenTables=new Set();
  const collectTables=scope=>{
    if(!scope) return;
    const candidates=scope.matches?.('table,[role="table"],[role="grid"]')
      ? [scope]
      : queryAllDeep(scope,'table,[role="table"],[role="grid"]');
    for(const tbl of candidates) {
      if(tables.length>=16 || seenTables.has(tbl) || isHidden(tbl)) continue;
      seenTables.add(tbl);
      const parsed=extractTable(tbl);
      if(parsed.headers.length || parsed.rows.length) tables.push(parsed);
    }
  };
  if(tableOnly && !selector) {
    collectTables(document.body);
  } else {
    for(const r of targetRoots) collectTables(r);
  }
  const links=[];
  const seenHref=new Set();
  if(!tableOnly) {
    for(const r of targetRoots) {
      const anchors=r.matches?.('a[href]')?[r]:queryAllDeep(r,'a[href]');
      for(const a of anchors) {
        if(links.length>=maxItems) break;
        if(isHidden(a)) continue;
        const href=a.href;
        if(!/^https?:\/\//i.test(href) || seenHref.has(href)) continue;
        seenHref.add(href);
        links.push({text:compact(a.innerText || a.getAttribute('aria-label') || a.title || href).slice(0,200),href});
      }
      if(links.length>=maxItems) break;
    }
  }
  let items;
  if(selector && !tableOnly) {
    items=[];
    for(let i=0;i<targetRoots.length && items.length<maxItems;i++) {
      const el=targetRoots[i];
      if(el.matches?.(secretSel)) continue;
      const a=el.matches?.('a[href]')?el:queryAllDeep(el,'a[href]')[0];
      const href=a && /^https?:\/\//i.test(a.href)?a.href:undefined;
      items.push({
        index:i,
        tag:el.tagName.toLowerCase(),
        text:cleanText(el).slice(0,2000),
        ...(href?{href}:{})
      });
    }
  }
  const text=tableOnly?'':targetRoots.slice(0,maxItems).map(r=>cleanText(r)).filter(Boolean).join('\n\n').slice(0,maxText);
  return {
    matched_count:targetRoots.length,
    text,
    links,
    tables,
    ...(items?{items}:{})
  };
}

const policyWatchNames=new Set(['desktop-access.txt','runtime-policy.json','desktop-stop.txt']);
const policyCache=new Map();
let policyWatchActive=false,policyWatcher=null,policyWatchEpoch=0,activeBrowserInstances=0;
export function _policyWatcherStateForTest() {
  return {watcher:policyWatcher,active:policyWatchActive,epoch:policyWatchEpoch,cacheSize:policyCache.size};
}
function ensurePolicyWatcher() {
  if (policyWatcher) return;
  try {
    policyWatcher=watch(runtime,{persistent:false},(_,filename)=>{
      policyWatchEpoch++;
      if (!filename) {
        for (const entry of policyCache.values()) entry.dirty=true;
      } else {
        const lower=String(filename).toLowerCase();
        if (policyWatchNames.has(lower)) {
          const entry=policyCache.get(runtime+'\0'+lower);
          if (entry) entry.dirty=true;
        }
      }
    });
    policyWatcher.on('error',()=>{
      policyWatchActive=false;
      const broken=policyWatcher;
      policyWatcher=null;
      try {broken?.close();} catch {}
      policyWatchEpoch++;
      for (const entry of policyCache.values()) entry.dirty=true;
    });
    policyWatchActive=true;
  } catch {
    policyWatchActive=false;
    policyWatcher=null;
  }
}
ensurePolicyWatcher();
async function retryFs(op) {
  for (let attempt=0;;attempt++) {
    try {return await op();}
    catch(error) {
      if (attempt>=3 || !['EPERM','EBUSY','EACCES'].includes(error?.code)) throw error;
      await delay(15*(attempt+1));
    }
  }
}
async function setting(name,fallback,dir=runtime) {
  const normName=String(name).toLowerCase();
  const isStopFile=normName==='desktop-stop.txt';
  const isDefaultDir=resolve(dir)===resolvedRuntime;
  if (isDefaultDir) ensurePolicyWatcher();
  const full=join(dir,name);
  // P0-6: desktop-stop.txt NEVER uses negative (exists:false) caching; always live-stat fail-closed.
  if (isStopFile) {
    try {
      await retryFs(()=>stat(full,{bigint:true}));
      return '1';
    } catch(error) {
      if (error?.code==='ENOENT') return fallback;
      throw error;
    }
  }
  const cacheKey=dir+'\0'+normName;
  for (let race=0;race<3;race++) {
    const startEpoch=policyWatchEpoch;
    const now=Date.now();
    const cached=isDefaultDir?policyCache.get(cacheKey):null;
    const canUseCache=isDefaultDir && policyWatchActive;
    let info;
    try {info=await retryFs(()=>stat(full,{bigint:true}));}
    catch(error) {
      if (error?.code==='ENOENT') {
        if (isDefaultDir && policyWatchEpoch!==startEpoch) {
          policyCache.delete(cacheKey);
          if (race<2) continue;
        } else if (isDefaultDir && policyWatchActive) {
          policyCache.set(cacheKey,{exists:false,mtimeNs:null,size:null,value:fallback,at:Date.now(),dirty:false});
        } else {
          policyCache.delete(cacheKey);
        }
        return fallback;
      }
      policyCache.delete(cacheKey);
      throw error;
    }
    // P0-6: Must verify !cached.dirty + unchanged watcher epoch before considering (mtimeNs,size),
    // and always read small policy files (<=4096B) directly so same-15.625ms-tick same-length overwrites
    // (e.g. 10-byte "autonomous" -> "background") are NEVER served from stale cache.
    if (canUseCache && cached && !cached.dirty && policyWatchEpoch===startEpoch && cached.exists &&
        cached.mtimeNs===info.mtimeNs && cached.size===info.size && Number(info.size)>4096) {
      cached.at=now;
      return cached.value;
    }
    try {
      const value=(await retryFs(()=>readFile(full,'utf8'))).replace(/^\uFEFF/,'').trim();
      if (isDefaultDir && policyWatchEpoch!==startEpoch) {
        policyCache.delete(cacheKey);
        if (race<2) continue;
        return value;
      }
      if (isDefaultDir && policyWatchActive && value) {
        policyCache.set(cacheKey,{exists:true,mtimeNs:info.mtimeNs,size:info.size,value,at:Date.now(),dirty:false});
      } else {
        policyCache.delete(cacheKey);
      }
      return value;
    } catch(error) {
      if (error?.code==='ENOENT') {
        if (isDefaultDir && policyWatchEpoch!==startEpoch) {
          policyCache.delete(cacheKey);
          if (race<2) continue;
        } else if (isDefaultDir && policyWatchActive) {
          policyCache.set(cacheKey,{exists:false,mtimeNs:null,size:null,value:fallback,at:Date.now(),dirty:false});
        } else {
          policyCache.delete(cacheKey);
        }
        return fallback;
      }
      policyCache.delete(cacheKey);
      throw error;
    }
  }
  policyCache.delete(cacheKey);
  return fallback;
}
function parseCsvRows(text,delimiter,maxRows=4,maxCols=16) {
  const rows=[];let row=[],field='',inQuote=false;
  for (let i=0;i<text.length && rows.length<maxRows;i++) {
    const ch=text[i];
    if (inQuote) {
      if (ch==='"') {
        if (text[i+1]==='"') {field+='"';i++;}
        else inQuote=false;
      } else field+=ch;
    } else if (ch==='"' && !field) {
      inQuote=true;
    } else if (ch===delimiter) {
      if (row.length<maxCols) row.push(field.trim().slice(0,80));
      field='';
    } else if (ch==='\r' || ch==='\n') {
      if (ch==='\r' && text[i+1]==='\n') i++;
      if (row.length<maxCols) row.push(field.trim().slice(0,80));
      field='';
      if (row.some(cell=>cell!=='')) rows.push(row);
      row=[];
    } else {
      field+=ch;
    }
  }
  if (rows.length<maxRows && (field || row.length)) {
    if (row.length<maxCols) row.push(field.trim().slice(0,80));
    if (row.some(cell=>cell!=='')) rows.push(row);
  }
  return rows;
}
const XLSX_PREVIEW_SCRIPT=[
  'import json, sys',
  'from contextlib import closing',
  'from openpyxl import load_workbook',
  'def ex(v):',
  '    if v is None or isinstance(v, (bool, int, float)): return v',
  '    return str(v).strip()[:80]',
  'with closing(load_workbook(sys.argv[1], read_only=True, data_only=True, keep_links=False)) as wb:',
  '    sheets = list(wb.sheetnames[:12])',
  '    if not sheets: print("null"); sys.exit(0)',
  '    ws = wb[sheets[0]]',
  '    rows = []',
  '    for r in ws.iter_rows(values_only=True):',
  '        vals = [ex(c) for c in r[:16]]',
  '        if any(v is not None and v != "" for v in vals): rows.append(vals)',
  '        if len(rows) >= 4: break',
  '    if not rows: print("null"); sys.exit(0)',
  '    print(json.dumps({"sheets": sheets, "sheet": sheets[0], "headers": rows[0], "sample_rows": rows[1:4]}, ensure_ascii=False))'
].join('\n');
const PDF_PREVIEW_SCRIPT=[
  'import json, sys',
  'path = sys.argv[1]',
  'try:',
  '    import fitz',
  '    with fitz.open(path) as doc:',
  '        pages = len(doc)',
  '        title = (doc.metadata or {}).get("title") or ""',
  '        chunks = []',
  '        for i in range(min(pages, 2)):',
  '            t = (doc[i].get_text("text") or "").strip()',
  '            if t: chunks.append(t)',
  '            if sum(len(c) for c in chunks) >= 600: break',
  '        preview = "\\n".join(chunks)[:600]',
  '        print(json.dumps({"pages": pages, **({"title": title[:120]} if title else {}), "text_preview": preview}, ensure_ascii=False))',
  'except Exception:',
  '    try:',
  '        from pypdf import PdfReader',
  '        r = PdfReader(path)',
  '        pages = len(r.pages)',
  '        chunks = [(r.pages[i].extract_text() or "").strip() for i in range(min(pages, 2))]',
  '        preview = "\\n".join(c for c in chunks if c)[:600]',
  '        print(json.dumps({"pages": pages, "text_preview": preview}, ensure_ascii=False))',
  '    except Exception:',
  '        print("null")'
].join('\n');
const DOCX_PREVIEW_SCRIPT=[
  'import json, sys, zipfile, xml.etree.ElementTree as ET',
  'path = sys.argv[1]',
  'try:',
  '    import docx',
  '    d = docx.Document(path)',
  '    paras = [p.text.strip() for p in d.paragraphs if p.text and p.text.strip()]',
  '    print(json.dumps({"paragraphs": len(paras), "tables": len(d.tables), "text_preview": "\\n".join(paras[:12])[:600]}, ensure_ascii=False))',
  'except Exception:',
  '    try:',
  '        with zipfile.ZipFile(path) as zf:',
  '            xml_bytes = zf.read("word/document.xml")',
  '        root = ET.fromstring(xml_bytes)',
  '        texts = [el.text.strip() for el in root.iter() if el.tag.endswith("}t") and el.text and el.text.strip()]',
  '        print(json.dumps({"text_preview": " ".join(texts)[:600]}, ensure_ascii=False))',
  '    except Exception:',
  '        print("null")'
].join('\n');
const ZIP_PREVIEW_SCRIPT=[
  'import json, sys, zipfile',
  'with zipfile.ZipFile(sys.argv[1]) as zf:',
  '    infos = [i for i in zf.infolist() if not i.is_dir()]',
  '    total_uncompressed = sum(i.file_size for i in infos)',
  '    entries = [{"name": i.filename[:160], "bytes": i.file_size} for i in infos[:20]]',
  '    print(json.dumps({"file_count": len(infos), "total_uncompressed_bytes": total_uncompressed, "entries": entries, **({"truncated": True} if len(infos) > 20 else {})}, ensure_ascii=False))'
].join('\n');
async function previewDownloadedTable(filePath,size) {
  try {
    if (!size || size>50*1024*1024) return null;
    const ext=extname(filePath).toLowerCase();
    const py=resolveWorkPython();
    if (ext==='.csv' || ext==='.tsv') {
      const fh=await open(filePath,'r');
      let buf;
      try {
        const len=Math.min(size,16384);
        buf=Buffer.alloc(len);
        const {bytesRead}=await fh.read(buf,0,len,0);
        buf=buf.subarray(0,bytesRead);
      } finally {await fh.close();}
      let text;
      if (buf.length>=2 && buf[0]===0xff && buf[1]===0xfe) text=buf.subarray(2).toString('utf16le');
      else if (buf.length>=2 && buf[0]===0xfe && buf[1]===0xff) {
        const swapped=Buffer.from(buf.subarray(2));swapped.swap16();text=swapped.toString('utf16le');
      } else {
        const body=buf.length>=3 && buf[0]===0xef && buf[1]===0xbb && buf[2]===0xbf?buf.subarray(3):buf;
        text=body.toString('utf8');
        if (text.includes('\ufffd')) {
          try {text=new TextDecoder('gb18030').decode(body);} catch {}
        }
      }
      const firstLine=text.split(/\r?\n/,1)[0] || '';
      const delim=ext==='.tsv'?'\t':(['\t',';',','].map(d=>[d,firstLine.split(d).length-1]).sort((a,b)=>b[1]-a[1])[0][1]>0
        ? ['\t',';',','].map(d=>[d,firstLine.split(d).length-1]).sort((a,b)=>b[1]-a[1])[0][0] : ',');
      const rows=parseCsvRows(text,delim,4,16);
      if (!rows.length) return null;
      return {format:ext.slice(1),headers:rows[0],sample_rows:rows.slice(1,4)};
    }
    if (ext==='.xlsx' || ext==='.xlsm') {
      const {stdout}=await run(py,['-I','-B','-X','utf8','-c',XLSX_PREVIEW_SCRIPT,filePath],
        {windowsHide:true,timeout:2500,maxBuffer:65536,encoding:'utf8'});
      const parsed=JSON.parse(stdout.trim() || 'null');
      return parsed?{format:ext.slice(1),...parsed}:null;
    }
    if (ext==='.json' || ext==='.jsonl' || ext==='.ndjson') {
      const fh=await open(filePath,'r');
      let buf;
      try {
        const len=Math.min(size,size<=2*1024*1024 && ext==='.json'?size:65536);
        buf=Buffer.alloc(len);
        const {bytesRead}=await fh.read(buf,0,len,0);
        buf=buf.subarray(0,bytesRead);
      } finally {await fh.close();}
      const raw=buf.toString('utf8').replace(/^\uFEFF/,'').trim();
      if (!raw) return null;
      if (ext==='.json' && size<=2*1024*1024) {
        const parsed=JSON.parse(raw);
        if (Array.isArray(parsed)) {
          const sample=parsed.slice(0,3);
          const keys=sample[0] && typeof sample[0]==='object' && !Array.isArray(sample[0]) ? Object.keys(sample[0]).slice(0,16) : undefined;
          return {format:'json',kind:'array',length:parsed.length,...(keys?{keys}:{}),sample:JSON.stringify(sample).slice(0,800)};
        }
        if (parsed && typeof parsed==='object') {
          return {format:'json',kind:'object',keys:Object.keys(parsed).slice(0,24),sample:JSON.stringify(parsed).slice(0,800)};
        }
        return {format:'json',kind:typeof parsed,sample:String(parsed).slice(0,400)};
      }
      const lines=raw.split(/\r?\n/).filter(l=>l.trim()).slice(0,3);
      const samples=[];
      for (const l of lines) {try {samples.push(JSON.parse(l));} catch {samples.push(l.slice(0,200));}}
      return {format:ext.slice(1),lines_sampled:samples.length,sample:JSON.stringify(samples).slice(0,800)};
    }
    if (ext==='.zip') {
      const {stdout}=await run(py,['-I','-B','-X','utf8','-c',ZIP_PREVIEW_SCRIPT,filePath],
        {windowsHide:true,timeout:2500,maxBuffer:65536,encoding:'utf8'});
      const parsed=JSON.parse(stdout.trim() || 'null');
      return parsed?{format:'zip',...parsed}:null;
    }
    if (ext==='.pdf') {
      const {stdout}=await run(py,['-I','-B','-X','utf8','-c',PDF_PREVIEW_SCRIPT,filePath],
        {windowsHide:true,timeout:3000,maxBuffer:65536,encoding:'utf8'});
      const parsed=JSON.parse(stdout.trim() || 'null');
      return parsed?{format:'pdf',...parsed}:null;
    }
    if (ext==='.docx') {
      const {stdout}=await run(py,['-I','-B','-X','utf8','-c',DOCX_PREVIEW_SCRIPT,filePath],
        {windowsHide:true,timeout:3000,maxBuffer:65536,encoding:'utf8'});
      const parsed=JSON.parse(stdout.trim() || 'null');
      return parsed?{format:'docx',...parsed}:null;
    }
    return null;
  } catch {return null;}
}
const VALID_RUNTIME_POLICY_MODES=new Set([
  'normal','standard','full','supervised','background','parallel','handoff','unrestricted','autonomous','readonly','read_only_validation',''
]);
const READONLY_RUNTIME_POLICY_MODES=new Set(['readonly','read_only_validation']);
export function parseRuntimePolicyMode(policyText) {
  let parsed;
  try {parsed=JSON.parse(stripBom(policyText || '{}') || '{}');}
  catch {return {ok:false,readonly:true,mode:null};}
  if (!parsed || typeof parsed!=='object' || Array.isArray(parsed)) return {ok:false,readonly:true,mode:null};
  if (parsed.mode===undefined || parsed.mode===null) return {ok:true,readonly:false,mode:''};
  if (typeof parsed.mode!=='string') return {ok:false,readonly:true,mode:null};
  const pm=parsed.mode.trim().toLowerCase();
  if (!VALID_RUNTIME_POLICY_MODES.has(pm)) return {ok:false,readonly:true,mode:pm};
  return {ok:true,readonly:READONLY_RUNTIME_POLICY_MODES.has(pm),mode:pm};
}
export async function readWorkPolicyV2(dir=runtime) {
  let rawMode,policy;
  try {
    [rawMode,policy]=await Promise.all([setting('desktop-access.txt',null,dir),setting('runtime-policy.json',null,dir)]);
  } catch {
    return normalizePolicyV2({schema_version:2,mode:'readonly',corrupt:true,corrupt_reason:'policy_read_failed'});
  }
  return resolvePolicyFromTexts(policy,rawMode);
}
export async function accessMode(dir=runtime) {
  let rawMode,policy;
  try {
    [rawMode,policy]=await Promise.all([setting('desktop-access.txt',null,dir),setting('runtime-policy.json',null,dir)]);
  } catch {
    return 'readonly';
  }
  const policyV2=resolvePolicyFromTexts(policy,rawMode);
  if (policyV2.corrupt || policyV2.mode==='readonly') return 'readonly';
  if (policyV2.mode==='autonomous') return 'autonomous';
  const mode=String(rawMode || '').trim().toLowerCase();
  if (mode==='background') return 'background';
  if (mode==='full' || mode==='trusted' || mode==='supervised') return 'full';
  return rawMode===null ? 'full' : (['autonomous','full','background','readonly'].includes(mode)?mode:'full');
}
export async function writePolicy(dir=runtime) {
  let rawMode,policy,stop;
  try {
    [rawMode,policy,stop]=await Promise.all([setting('desktop-access.txt',null,dir),
      setting('runtime-policy.json',null,dir),setting('desktop-stop.txt',null,dir)]);
  } catch {
    throw Error('当前电脑权限已停止网页写入');
  }
  const policyV2=resolvePolicyFromTexts(policy,rawMode);
  check(stop===null && !policyV2.corrupt && policyV2.mode!=='readonly','当前电脑权限已停止网页写入');
  const rawAccess=String(rawMode || '').trim().toLowerCase();
  const leadMode=rawAccess || policyV2.mode;
  return leadMode+'\n'+policyV2.mode+'\n'+JSON.stringify(policyV2.overrides);
}
export function isLoginUrl(address) {
  let extMatch=false;
  if (typeof globalThis.geminiOfficeIsLoginUrl==='function') {
    try {extMatch=!!globalThis.geminiOfficeIsLoginUrl(address);} catch {}
  }
  if (extMatch) return true;
  return policyIsLoginUrl(address);
}
// Fixed read-only AI/page settle probe using a single DOM/Shadow traversal and MutationObserver. No caller-supplied script runs.
export function probeAiPageSettle(opts) {
  const {watchId,containerSelector,maxText=120000,includeText=true,cleanup=false}=opts || {};
  const key=String(watchId || 'default');
  const registry=(window.__goSettleWatchers ||= {});
  const disconnectState=st=>{
    if (!st) return;
    try {st.observer?.disconnect();} catch {}
    if (Array.isArray(st.shadowObservers)) {
      for (const obs of st.shadowObservers) {try {obs.disconnect();} catch {}}
    }
  };
  if (cleanup) {
    if (registry[key]) {
      disconnectState(registry[key]);
      delete registry[key];
    }
    return {cleared:true};
  }
  // Evict oldest watchers if registry accumulates stale keys
  const regKeys=Object.keys(registry);
  if (regKeys.length>16) {
    regKeys.sort((a,b)=>(registry[a]?.lastPollAt || 0)-(registry[b]?.lastPollAt || 0));
    for (const staleKey of regKeys.slice(0,regKeys.length-16)) {
      if (staleKey===key) continue;
      disconnectState(registry[staleKey]);
      delete registry[staleKey];
    }
  }
  let root=null;
  if (containerSelector) {
    try {root=document.querySelector(containerSelector);} catch {}
  }
  if (!root) {
    root=document.querySelector('main,[role="main"]');
    if (!root) {
      const articles=document.querySelectorAll('article');
      root=(articles.length===1?articles[0]:null) || document.body;
    }
  }
  const nowMs=Date.now();
  let state=registry[key];
  const observeOpts={subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:['aria-busy','disabled','data-is-streaming','class']};
  const onMutation=()=>{
    state.lastMutationAt=Date.now();
    state.mutationCount++;
  };
  if (!state || state.root!==root) {
    disconnectState(state);
    state={root,lastMutationAt:nowMs,lastPollAt:nowMs,mutationCount:0,observer:null,shadowObservers:[],observedShadows:typeof WeakSet==='function'?new WeakSet():null};
    if (root && typeof MutationObserver==='function') {
      const obs=new MutationObserver(onMutation);
      try {obs.observe(root,observeOpts);} catch {}
      state.observer=obs;
    }
    registry[key]=state;
  } else {
    state.lastPollAt=nowMs;
  }
  const attachShadowObserver=sr=>{
    if (!sr || typeof MutationObserver!=='function' || !state.observedShadows) return;
    if (state.observedShadows.has(sr) || state.shadowObservers.length>=16) return;
    state.observedShadows.add(sr);
    try {
      const obs=new MutationObserver(onMutation);
      obs.observe(sr,observeOpts);
      state.shadowObservers.push(obs);
    } catch {}
  };
  const isVis=el=>{
    if(!el || !el.isConnected) return false;
    if(typeof el.checkVisibility==='function') {try{return el.checkVisibility({checkVisibilityCSS:true});}catch{}}
    const r=el.getBoundingClientRect?.();
    if (!r) return false;
    return r.width>0 && r.height>0 && getComputedStyle(el).visibility!=='hidden';
  };
  const parentAcrossShadow=el=>el?.parentElement || el?.getRootNode?.()?.host || null;
  const metaString=el=>{
    if (!el) return '';
    const cls=typeof el.className==='string'?el.className:(el.getAttribute?.('class') || '');
    return [el.tagName,el.id,cls,el.getAttribute?.('role'),el.getAttribute?.('data-testid'),el.getAttribute?.('aria-label')].filter(Boolean).join(' ');
  };
  const MEDIA_META_RE=/\b(?:video|audio|media|player|vjs|plyr|ytp|jwplayer|shaka|playback)\b|播放器|视频|音频/i;
  const MEDIA_LABEL_RE=/\b(?:play|pause|mute|unmute|volume|fullscreen|seek|caption|subtitle|video|audio)\b|播放|音量|静音|全屏|视频|音频/i;
  const CHAT_CONTAINER_RE=/(?:chat|composer|prompt|message|conversation|assistant|response|thread|editor|chatbox|ask[-_]?box|send[-_]?bar|input[-_]?bar|input[-_]?box|input[-_]?area|对话|聊天|输入|回复|消息|提问)/i;
  const COMPOSER_INPUT_SEL='textarea,[contenteditable]:not([contenteditable="false"]),[role="textbox"],input[type="text"],input[type="search"],input:not([type])';
  const explicitStopRe=/^(?:stop\s+(?:generating|responding|streaming)|cancel\s+generation|(?:停止|中断|暂停)(?:生成|响应|输出|回答))$/i;
  const explicitStopTidRe=/(?:stop|cancel)[-_]?(?:generat|stream|respond)/;
  const bareStopRe=/^(?:stop|停止|中断)$/i;
  const bareStopTidRe=/^(?:stop[-_]?button|stop[-_]?btn|stop)$/;
  const continueRe=/^(?:continue\s+generating|continue\s+response|继续生成|继续输出)$/i;
  const captchaSrcRe=/(?:challenges\.cloudflare\.com|recaptcha|hcaptcha|turnstile)/i;
  const skipTextTags=new Set(['SCRIPT','STYLE','NOSCRIPT','TEMPLATE','SVG']);

  const isMediaControl=(btn,label)=>{
    if (MEDIA_LABEL_RE.test(label) || MEDIA_META_RE.test(metaString(btn))) return true;
    let cur=parentAcrossShadow(btn);
    for (let depth=0;cur && depth<5 && cur!==document.body && cur!==document.documentElement;depth++,cur=parentAcrossShadow(cur)) {
      const t=String(cur.tagName || '').toUpperCase();
      if (t==='VIDEO' || t==='AUDIO') return true;
      const ms=metaString(cur);
      if (MEDIA_META_RE.test(ms) && !CHAT_CONTAINER_RE.test(ms)) return true;
      try {
        if (cur.querySelector?.('video,audio') && !cur.querySelector?.(COMPOSER_INPUT_SEL)) return true;
      } catch {}
    }
    return false;
  };
  const inChatOrInputContext=btn=>{
    let cur=parentAcrossShadow(btn);
    for (let depth=0;cur && depth<6 && cur!==document.body && cur!==document.documentElement;depth++,cur=parentAcrossShadow(cur)) {
      const t=String(cur.tagName || '').toUpperCase();
      if (t==='FORM') return true;
      if (CHAT_CONTAINER_RE.test(metaString(cur))) return true;
      try {
        if (cur.querySelector?.(COMPOSER_INPUT_SEL)) return true;
      } catch {}
    }
    return false;
  };

  const generatingSignals=[];
  let continueVisible=false;
  let hasStreamingDom=false;
  let intervention=null;
  const bannerParts=[];
  const headings=[];
  let buttonsChecked=0;
  const rootShadowHosts=[];
  const shadowAncestors=typeof WeakSet==='function'?new WeakSet():null;
  const textRoot=root || document.body;

  const inspectButton=btn=>{
    if (buttonsChecked>=400) return;
    buttonsChecked++;
    if (btn.disabled || btn.getAttribute?.('aria-disabled')==='true') return;
    const rawLabel=btn.getAttribute?.('aria-label') || btn.textContent || btn.innerText || btn.getAttribute?.('title') || '';
    const label=String(rawLabel).replace(/\s+/g,' ').trim();
    const tid=String(btn.getAttribute?.('data-testid') || '').toLowerCase();
    const isExplicitStop=explicitStopRe.test(label) || explicitStopTidRe.test(tid);
    const isBareStop=!isExplicitStop && (bareStopRe.test(label) || bareStopTidRe.test(tid));
    const isContinue=!isExplicitStop && !isBareStop && Boolean(label && continueRe.test(label));
    if (!isExplicitStop && !isBareStop && !isContinue) return;
    if (!isVis(btn)) return;
    if (isExplicitStop) {
      if (!isMediaControl(btn,label)) generatingSignals.push('stop_button:'+(label || tid).slice(0,60));
    } else if (isBareStop) {
      if (!isMediaControl(btn,label) && inChatOrInputContext(btn)) {
        generatingSignals.push('stop_button:'+(label || tid).slice(0,60));
      }
    } else if (isContinue) {
      continueVisible=true;
    }
  };

  const classifyMatched=el=>{
    const tag=el.tagName;
    const role=el.getAttribute?.('role') || '';
    if (tag==='BUTTON' || role==='button') inspectButton(el);
    if (!hasStreamingDom && (
      el.getAttribute?.('aria-busy')==='true' ||
      el.getAttribute?.('data-is-streaming')==='true' ||
      el.classList?.contains('result-streaming') ||
      el.classList?.contains('typing-indicator')
    )) {
      if (isVis(el)) {
        hasStreamingDom=true;
        generatingSignals.push('dom_streaming_indicator');
      }
    }
    if (!intervention && (
      el.id==='cf-challenge-running' ||
      (tag==='IFRAME' && captchaSrcRe.test(String(el.getAttribute?.('src') || '')))
    )) {
      if (isVis(el)) intervention='captcha_blocked';
    }
    if (bannerParts.length<64 && (
      tag==='DIALOG' || role==='alert' || role==='status' || role==='dialog' || role==='alertdialog' ||
      el.classList?.contains('error') || el.classList?.contains('toast')
    )) {
      if (isVis(el)) {
        const txt=String(el.innerText || el.textContent || '').trim().slice(0,300);
        if (txt) bannerParts.push(txt);
      }
    }
    if (headings.length<3 && (tag==='H1' || tag==='H2')) {
      if (isVis(el)) {
        const htxt=String(el.innerText || el.textContent || '').trim();
        if (htxt) headings.push(htxt);
      }
    }
  };
  const registerShadowHost=(el,srInRoot)=>{
    if (!srInRoot) return;
    rootShadowHosts.push(el);
    attachShadowObserver(el.shadowRoot);
    if (shadowAncestors) {
      for (let cur=el;cur;cur=parentAcrossShadow(cur)) {
        shadowAncestors.add(cur);
        if (cur===textRoot) break;
      }
    }
  };

  const rootStart=document.documentElement || document.body;
  const hasRealDom=Boolean(rootStart && (rootStart.firstElementChild!==undefined || rootStart.children));
  if (hasRealDom && typeof document.createTreeWalker==='function') {
    // Fast native C++ combined selector + single TreeWalker shadow discovery (zero querySelectorAll('*')).
    const COMBINED_SEL='button,[role="button"],[aria-busy="true"],[data-is-streaming="true"],.result-streaming,.typing-indicator,iframe[src*="challenges.cloudflare.com" i],iframe[src*="recaptcha" i],iframe[src*="hcaptcha" i],iframe[src*="turnstile" i],#cf-challenge-running,[role="alert"],[role="status"],.error,.toast,dialog,[role="dialog"],[role="alertdialog"],h1,h2';
    const scopes=[{scope:document,inRoot:textRoot===document}];
    const seenShadows=typeof WeakSet==='function'?new WeakSet():null;
    for (let i=0;i<scopes.length;i++) {
      const {scope,inRoot}=scopes[i];
      try {
        for (const el of scope.querySelectorAll(COMBINED_SEL)) classifyMatched(el);
      } catch {}
      if (scopes.length<64) {
        try {
          const tw=document.createTreeWalker(scope,1);
          for (let n=tw.nextNode();n;n=tw.nextNode()) {
            const sr=n.shadowRoot;
            if (!sr || (seenShadows && seenShadows.has(sr))) continue;
            seenShadows?.add(sr);
            const srInRoot=inRoot || n===textRoot || Boolean(textRoot?.contains?.(n));
            registerShadowHost(n,srInRoot);
            if (scopes.length<64) scopes.push({scope:sr,inRoot:srInRoot});
          }
        } catch {}
      }
    }
  } else if (hasRealDom) {
    // Single iterative DFS fallback for DOM environments without TreeWalker.
    let shadowCount=0;
    const stack=[{node:rootStart,inRoot:rootStart===textRoot}];
    while (stack.length>0) {
      const frame=stack.pop();
      const el=frame.node;
      const inRoot=frame.inRoot || el===textRoot;
      if (el.nodeType===1) {
        classifyMatched(el);
        if (el.shadowRoot && shadowCount<64) {
          shadowCount++;
          const srInRoot=inRoot || el===textRoot;
          registerShadowHost(el,srInRoot);
          if (el.shadowRoot.firstElementChild!==undefined) {
            for (let c=el.shadowRoot.lastElementChild;c;c=c.previousElementSibling) {
              stack.push({node:c,inRoot:srInRoot});
            }
          } else if (el.shadowRoot.children) {
            const srKids=el.shadowRoot.children;
            for (let i=srKids.length-1;i>=0;i--) stack.push({node:srKids[i],inRoot:srInRoot});
          }
        }
      }
      if (el.lastElementChild!==undefined) {
        for (let c=el.lastElementChild;c;c=c.previousElementSibling) {
          stack.push({node:c,inRoot});
        }
      } else if (el.children) {
        const kids=el.children;
        for (let i=kids.length-1;i>=0;i--) stack.push({node:kids[i],inRoot});
      }
    }
  } else {
    // Minimal DOM stub fallback for headless unit tests without full Element.children tree.
    const safeQsa=sel=>{try{return Array.from(document.querySelectorAll(sel) || []);}catch{return [];}};
    for (const btn of safeQsa('button,[role="button"]')) inspectButton(btn);
    if (safeQsa('[aria-busy="true"],[data-is-streaming="true"],.result-streaming,.typing-indicator').some(isVis)) {
      generatingSignals.push('dom_streaming_indicator');
    }
    if (safeQsa('iframe[src*="challenges.cloudflare.com" i],iframe[src*="recaptcha" i],iframe[src*="hcaptcha" i],iframe[src*="turnstile" i],#cf-challenge-running').some(isVis)) {
      intervention='captcha_blocked';
    }
    for (const el of safeQsa('[role="alert"],[role="status"],.error,.toast,dialog,[role="dialog"],[role="alertdialog"]').slice(0,64)) {
      if (isVis(el)) {
        const txt=String(el.innerText || '').trim().slice(0,300);
        if (txt) bannerParts.push(txt);
      }
    }
    for (const h of safeQsa('h1,h2').slice(0,3)) {
      if (isVis(h)) headings.push(String(h.innerText || '').trim());
    }
  }

  const bannerText=bannerParts.join('\n');
  const titleAndH1=[document.title,...headings].join(' ');
  if (!intervention && /verify\s+you\s+are\s+human|just\s+a\s+moment|attention\s+required|captcha|人机验证|滑动验证|安全验证/i.test(titleAndH1+' '+bannerText)) {
    intervention='captcha_blocked';
  }
  if (!intervention && /rate\s*limit|too\s+many\s+requests|usage\s+limit|quota\s+exceeded|reached\s+(?:your|the)\s+limit|请求过于频繁|达到(?:使用)?上限|次数已达上限|额度已用完|请稍后再试/i.test(bannerText)) {
    intervention='rate_limited';
  }
  if (!intervention && continueVisible) intervention='continue_button_visible';
  if (!intervention && /something\s+went\s+wrong|network\s+error|an\s+error\s+occurred|failed\s+to\s+generate|生成失败|网络错误|请求失败|连接中断/i.test(bannerText)) {
    intervention='generation_error';
  }

  let rawText=String(textRoot?.innerText || document.body?.innerText || '');
  if (rootShadowHosts.length>0 && hasRealDom) {
    const parts=rawText?[rawText]:[];
    let collectedLen=rawText.length;
    const cap=Math.max(maxText*2,240000);
    const walkShadow=node=>{
      if (!node || collectedLen>=cap) return;
      if (node.nodeType===3) {
        const chunk=String(node.nodeValue || '').replace(/\s+/g,' ').trim();
        if (chunk) {parts.push(chunk);collectedLen+=chunk.length+1;}
        return;
      }
      if (node.nodeType===11) {
        for (const c of node.childNodes || []) walkShadow(c);
        return;
      }
      if (node.nodeType!==1) return;
      if (skipTextTags.has(node.tagName) || !isVis(node)) return;
      if (node.tagName==='SLOT') {
        const assigned=typeof node.assignedNodes==='function'?node.assignedNodes({flatten:true}):[];
        if (assigned && assigned.length) return; // Already captured in light-DOM textRoot.innerText
        for (const c of node.childNodes || []) walkShadow(c);
        return;
      }
      if (node.shadowRoot) return; // Nested shadow host is already listed in rootShadowHosts
      if (shadowAncestors && !shadowAncestors.has(node)) {
        const t=String((node.firstElementChild===null?node.textContent:node.innerText) || '').trim();
        if (t) {parts.push(t);collectedLen+=t.length+1;}
        return;
      }
      for (const c of node.childNodes || []) walkShadow(c);
    };
    for (const host of rootShadowHosts) {
      if (collectedLen>=cap) break;
      if (!isVis(host)) continue;
      walkShadow(host.shadowRoot);
    }
    rawText=parts.join('\n');
  }

  const tailText=rawText.length>maxText ? rawText.slice(-maxText) : rawText;
  let h1=0x811c9dc5,h2=0x9e3779b1,h3=0x85ebca6b,h4=0xc2b2ae35;
  for (let i=0;i<tailText.length;i++) {
    const c=tailText.charCodeAt(i);
    h1=Math.imul(h1^c,0x01000193);
    h2=Math.imul(h2^(c+i),0x85ebca6b);
    h3=Math.imul(h3^((c<<5)-c+i),0xc2b2ae35);
    h4=Math.imul(h4^(c*31+i),0x27d4eb2f);
  }
  const textHash=[h1,h2,h3,h4].map(n=>(n>>>0).toString(16).padStart(8,'0')).join('');
  return {
    url:location.href,
    title:String(document.title || '').slice(0,180),
    ...(includeText!==false?{text:tailText}:{}),
    textLen:tailText.length,
    textTotalLen:rawText.length,
    textHash,
    lastMutationAt:state.lastMutationAt,
    mutationCount:state.mutationCount,
    nowMs:Date.now(),
    generating:generatingSignals.length>0,
    generatingSignals:generatingSignals.slice(0,8),
    intervention
  };
}

// Resident stdio Python helper for DPAPI protect/unprotect and in-memory JPEG screenshot compression.
function createWorkHelperClient({idleTimeoutMs=120000}={}) {
  let proc=null,rl=null,idleTimer=null,closed=false,nextId=1;
  const inflight=new Map();
  let queue=Promise.resolve();

  function dropProc(reason) {
    clearTimeout(idleTimer);idleTimer=null;
    const oldProc=proc,oldRl=rl;
    proc=null;rl=null;
    try {oldRl?.close();} catch {}
    for (const [id,item] of inflight) {
      clearTimeout(item.timer);
      item.reject(Error(reason || 'work_helper_closed'));
      inflight.delete(id);
    }
    if (oldProc) void killProcessTree(oldProc);
  }

  function armIdle() {
    clearTimeout(idleTimer);
    if (closed || !proc || inflight.size>0) return;
    idleTimer=setTimeout(()=>{
      if (inflight.size===0) dropProc('work_helper_idle');
    },idleTimeoutMs);
    idleTimer.unref?.();
  }

  function ensureProc() {
    if (closed) throw Error('work_helper_closed');
    if (proc && proc.exitCode===null && proc.signalCode===null && !proc.stdin.destroyed) return proc;
    const py=resolveWorkPython();
    const child=spawn(py,['-I','-B','-u','-X','utf8',workHelperScript],{windowsHide:true,stdio:['pipe','pipe','ignore']});
    proc=child;
    rl=createInterface({input:child.stdout});
    rl.on('line',line=>{
      if (!line) return;
      let msg;
      try {msg=JSON.parse(line);} catch {return;}
      const entry=inflight.get(msg.id);
      if (!entry) return;
      inflight.delete(msg.id);
      clearTimeout(entry.timer);
      armIdle();
      if (msg.ok) entry.resolve(msg);
      else entry.reject(Error(msg.error || 'work_helper_error'));
    });
    child.stdin.on('error',()=>{if (proc===child) dropProc('work_helper_stdin_error');});
    child.once('error',()=>{if (proc===child) dropProc('work_helper_spawn_error');});
    child.once('close',code=>{if (proc===child) dropProc('work_helper_exit_'+code);});
    child.unref?.();
    return child;
  }

  function callOnce(payload,timeoutMs=8000) {
    return new Promise((resolveCall,rejectCall)=>{
      let child;
      try {child=ensureProc();} catch(err) {rejectCall(err);return;}
      clearTimeout(idleTimer);idleTimer=null;
      const id=nextId++;
      const timer=setTimeout(()=>{
        if (!inflight.has(id)) return;
        inflight.delete(id);
        dropProc('work_helper_timeout');
        rejectCall(Error('work_helper_timeout'));
      },timeoutMs);
      timer.unref?.();
      inflight.set(id,{resolve:resolveCall,reject:rejectCall,timer});
      try {
        child.stdin.write(JSON.stringify({...payload,id})+'\n');
      } catch(err) {
        inflight.delete(id);
        clearTimeout(timer);
        dropProc('work_helper_write_error');
        rejectCall(err);
      }
    });
  }

  function call(payload,timeoutMs=8000) {
    const task=queue.catch(()=>{}).then(async()=>{
      try {return await callOnce(payload,timeoutMs);}
      catch(firstErr) {
        if (closed || firstErr?.message==='work_helper_timeout') throw firstErr;
        return await callOnce(payload,timeoutMs);
      }
    });
    queue=task.catch(()=>{});
    return task;
  }

  async function close() {
    closed=true;
    clearTimeout(idleTimer);idleTimer=null;
    const oldProc=proc;
    if (oldProc && !oldProc.stdin.destroyed) {
      try {oldProc.stdin.end(JSON.stringify({op:'shutdown',id:0})+'\n');} catch {}
    }
    dropProc('work_helper_shutdown');
  }

  return {call,close,get pid(){return proc?.pid ?? null;}};
}

export function createWorkHelperPool({size=2,idleTimeoutMs=120000,createClient=createWorkHelperClient}={}) {
  const slotCount=Math.max(1,Number.isInteger(size)?size:2);
  const slots=Array.from({length:slotCount},()=>({client:null,pending:0}));
  let rr=0,closed=false;

  function ensureSlot(idx) {
    if (!slots[idx].client) slots[idx].client=createClient({idleTimeoutMs});
    return slots[idx];
  }

  function pickSlotIndex() {
    for (let i=0;i<slotCount;i++) {
      const idx=(rr+i)%slotCount;
      if (slots[idx].pending===0 && slots[idx].client) {rr=(idx+1)%slotCount;return idx;}
    }
    for (let i=0;i<slotCount;i++) {
      const idx=(rr+i)%slotCount;
      if (slots[idx].pending===0) {rr=(idx+1)%slotCount;return idx;}
    }
    let best=rr%slotCount;
    for (let i=1;i<slotCount;i++) {
      const idx=(rr+i)%slotCount;
      if (slots[idx].pending<slots[best].pending) best=idx;
    }
    rr=(best+1)%slotCount;
    return best;
  }

  async function call(payload,timeoutMs=8000) {
    if (closed) throw Error('work_helper_closed');
    const idx=pickSlotIndex();
    const slot=ensureSlot(idx);
    slot.pending++;
    try {return await slot.client.call(payload,timeoutMs);}
    finally {slot.pending=Math.max(0,slot.pending-1);}
  }

  async function close() {
    closed=true;
    await Promise.allSettled(slots.map(s=>s.client?s.client.close():Promise.resolve()));
  }

  return {
    call,
    close,
    get size() {return slotCount;},
    get pid() {return slots.find(s=>s.client?.pid!=null)?.client?.pid ?? null;},
    get pids() {return slots.map(s=>s.client?.pid ?? null).filter(v=>v!=null);}
  };
}

function isSsoIdpHost(host) {
  return policyIsSsoIdpHost(host);
}
function isSsoIdpUrl(address) {
  return policyIsSsoIdpUrl(address);
}
function safeBusinessUrl(address, {allowLoginPath=false}={}) {
  const url=new URL(address);
  const host=url.hostname.toLowerCase().replace(/\.$/,'');
  // Truly protected host/account/metadata surfaces stay hard-blocked.
  // Third-party AI web apps (chatgpt.com, claude.ai, deepseek.com, kimi, etc.) are permitted.
  const blockedHosts=['gemini.google.com','myaccount.google.com','passwords.google.com',
    'account.microsoft.com','account.live.com',
    '169.254.169.254','[::ffff:169.254.169.254]','metadata.google.internal','metadata.azure.com'];
  const isGeminiControl=host==='gemini.google.com' || host.endsWith('.gemini.google.com');
  check(!isGeminiControl,
    'protected_page：gemini.google.com 属于扩展控制界面，禁止用 browser 读取；查跨会话历史或上次任务请改用 office.project_context({action:"task_threads"|"search_capsules",query?})');
  const isBlocked=blockedHosts.some(h=>host===h || host.endsWith('.'+h));
  const isSso=!allowLoginPath && isSsoIdpHost(host);
  const isGateway=isLoopbackHostname(host) && url.port==='3006';
  check(['https:','http:'].includes(url.protocol) && !url.username && !url.password && !isBlocked && !isSso && !isGateway,
    'protected_page：此页属于账户、控制台或受保护的浏览器页面');
  if (!allowLoginPath) parseUrl(address);
  return url;
}
async function discoverChromiumBrowser(preferredFamily=null) {
  const roots=[process.env.ProgramFiles,process.env['ProgramFiles(x86)'],process.env.LOCALAPPDATA].filter(Boolean);
  const candidates=[
    {family:'chrome',exe:'chrome.exe',rel:'Google/Chrome/Application/chrome.exe'},
    {family:'msedge',exe:'msedge.exe',rel:'Microsoft/Edge/Application/msedge.exe'},
    {family:'brave',exe:'brave.exe',rel:'BraveSoftware/Brave-Browser/Application/brave.exe'},
    {family:'vivaldi',exe:'vivaldi.exe',rel:'Vivaldi/Application/vivaldi.exe'},
    {family:'chromium',exe:'chrome.exe',rel:'Chromium/Application/chrome.exe'},
  ];
  const ordered=preferredFamily?[...candidates.filter(c=>c.family===preferredFamily),...candidates.filter(c=>c.family!==preferredFamily)]:candidates;
  for(const item of ordered) {
    for(const root of roots) {
      const full=join(root,item.rel);
      if(existsSync(full)) return {family:item.family,executablePath:full};
    }
  }
  // Fallback: query Windows Registry App Paths for non-standard install locations.
  for(const item of ordered) {
    if(item.family==='chromium') continue;
    for(const hive of ['HKLM','HKCU']) {
      try {
        const {stdout}=await run('reg.exe',['query',`${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${item.exe}`,'/ve'],
          {windowsHide:true,timeout:2500,encoding:'utf8'});
        const match=stdout.match(/REG_(?:SZ|EXPAND_SZ)\s+(.+)/i);
        const found=match?.[1]?.trim().replace(/^"|"$/g,'');
        if(found && existsSync(found)) return {family:item.family,executablePath:found};
      } catch {}
    }
  }
  return null;
}
const state=()=>process.env.GEMINI_OFFICE_STATE || join(runtime,'office-jobs');
let cleanupAfter=0,cleanupJob;
const retiredFile=(dir,number)=>join(dir,'retired-'+(number%64)+'.idx');
async function expirePageIds(dir,pages) {
  if(cleanupJob) return cleanupJob;
  if(Date.now()<cleanupAfter) return;
  cleanupAfter=Date.now()+3600000;
  cleanupJob=(async()=>{
    const cutoff=Date.now()-7*86400000;
    for(const name of await readdir(dir)) {
      if(!/^[1-9]\d{0,9}\.json$/.test(name)) continue;
      const number=Number.parseInt(name,10),path=join(dir,name);
      if(number<2 || number>=2147483647 || pages.has(-number)) continue;
      const info=await lstat(path);
      if(!info.isFile() || info.mtimeMs>=cutoff) continue;
      let row;
      try {row=JSON.parse(await readFile(path,'utf8'));} catch {continue;}
      if(row.tab_id!==-number || !(row.created_at<cutoff) || pages.has(-number)) continue;
      // Keep a four-byte identity per closed page to prevent stale tab_id reuse.
      const bytes=Buffer.alloc(4);
      bytes.writeUInt32LE(number);
      const archive=await open(retiredFile(dir,number),'a');
      try {await archive.writeFile(bytes);await archive.sync();} finally {await archive.close();}
      await unlink(path);
    }
  })();
  try {await cleanupJob;} finally {cleanupJob=undefined;}
}
async function pageId(origin,pages) {
  const dir=join(state(),'.work-pages');
  await mkdir(dir,{recursive:true});
  await expirePageIds(dir,pages);
  for (let i=0;i<16;i++) {
    const id=-randomInt(2,2147483647);
    let used=false;
    try {
      const data=await readFile(retiredFile(dir,-id));
      if(data.length%4) continue;
      for(let pos=0;pos+4<=data.length;pos+=4) if(data.readUInt32LE(pos)===-id) {used=true;break;}
    } catch(error) {if(error.code!=='ENOENT') throw error;}
    if(used || pages.has(id)) continue;
    let fd;
    try {fd=await open(join(dir,(-id)+'.json'),'wx',0o600);}
    catch(error) {if(error.code==='EEXIST')continue;throw error;}
    try {await fd.writeFile(JSON.stringify({tab_id:id,origin,created_at:Date.now()}));await fd.sync();}
    finally {await fd.close();}
    return id;
  }
  throw Error('工作页编号分配失败');
}

function normalizeSessionId(args) {
  const raw=args?.chat_session_id ?? args?._chat_session_id ?? args?.chatSessionId ?? null;
  if (typeof raw==='string' && raw.trim()) return raw.trim().slice(0,200);
  return 'default';
}
function ledgerDomainFor(sessionId) {
  if (!sessionId || sessionId==='default') return ledgerDomain;
  return ledgerDomain+'-'+createHash('sha256').update(sessionId).digest('hex').slice(0,12);
}

const workDownloadsCache=new Map();
const workDownloadsInFlight=new Map();
const WORK_DOWNLOADS_CACHE_TTL_MS=5*60*1000;

export function clearWorkDownloadsCache() {
  workDownloadsCache.clear();
}

export async function locateWorkDownloads(configuredDownloads,{forceRefresh=false}={}) {
  if(configuredDownloads) return {path:configuredDownloads,alias:isAbsolute(configuredDownloads)};
  const key='default';
  const now=Date.now();
  if (!forceRefresh) {
    const cached=workDownloadsCache.get(key);
    if (cached && now<cached.expiresAt) return {...cached.value};
    const pending=workDownloadsInFlight.get(key);
    if (pending) return pending.then(v=>({...v}));
  }
  const job=(async()=>{
    let result={path:join(homedir(),'Downloads'),alias:false};
    try {
      // Use the same Windows Known Folder (including redirection) as office.files' downloads: paths.
      const script='import json,sys;sys.path.insert(0,sys.argv[1]);from received_files import downloads_folder;print(json.dumps(str(downloads_folder().resolve())))';
      const {stdout}=await run(resolveWorkPython(),['-I','-B','-X','utf8','-c',script,join(runtime,'office')],
        {windowsHide:true,timeout:3000,maxBuffer:16384,encoding:'utf8'});
      const path=JSON.parse(stdout);
      if(isAbsolute(path)) result={path,alias:true};
    } catch { /* Browser-only installations can still save to their historical location. */ }
    workDownloadsCache.set(key,{value:result,expiresAt:Date.now()+WORK_DOWNLOADS_CACHE_TTL_MS});
    return {...result};
  })().finally(()=>{if (workDownloadsInFlight.get(key)===job) workDownloadsInFlight.delete(key);});
  workDownloadsInFlight.set(key,job);
  return job;
}

function normalizeBrowserFamilyFromImageOrBrand(raw) {
  const s=String(raw || '').trim().toLowerCase();
  if (!s) return null;
  if (s==='chrome' || s.endsWith('chrome.exe')) return 'chrome';
  if (s==='edge' || s==='msedge' || s.endsWith('msedge.exe')) return 'msedge';
  if (s==='brave' || s.endsWith('brave.exe')) return 'brave';
  if (s==='vivaldi' || s.endsWith('vivaldi.exe')) return 'vivaldi';
  return null;
}

export async function readPreferredWorkBrowserFamily(ownerDir=runtime) {
  const mainOwner=join(ownerDir,'work-browser-owner.json');
  const legacyOwner=join(ownerDir,'edge-work-owner.json');
  try {
    if (existsSync(mainOwner)) {
      const prev=JSON.parse(await readFile(mainOwner,'utf8'));
      const fam=normalizeBrowserFamilyFromImageOrBrand(prev?.browser?.family || prev?.browser?.image || prev?.edge?.image);
      if (fam) return fam;
    }
  } catch {}
  let legacyFamily=null;
  let legacyMtime=0;
  try {
    if (existsSync(legacyOwner)) {
      const st=await stat(legacyOwner).catch(()=>null);
      legacyMtime=st?.mtimeMs || 0;
      const prev=JSON.parse(await readFile(legacyOwner,'utf8'));
      legacyFamily=normalizeBrowserFamilyFromImageOrBrand(prev?.browser?.family || prev?.browser?.image || prev?.edge?.image);
    }
  } catch {}
  try {
    const receiptPath=join(ownerDir,'office','companion-loaded.json');
    if (existsSync(receiptPath)) {
      const rst=await stat(receiptPath).catch(()=>null);
      if (!legacyFamily || (rst?.mtimeMs || 0)>legacyMtime) {
        const ack=JSON.parse(await readFile(receiptPath,'utf8'));
        const activeFam=normalizeBrowserFamilyFromImageOrBrand(ack?.browser_brand);
        if (activeFam) return activeFam;
      }
    }
  } catch {}
  return legacyFamily;
}

export async function writeWorkBrowserOwner(discovered,ownerDir=runtime) {
  if (!discovered || !discovered.executablePath || !ownerDir) return null;
  const target=join(ownerDir,'work-browser-owner.json');
  const tmp=target+'.'+randomUUID().slice(0,8)+'.tmp';
  const payload={
    version:1,
    browser:{
      family:discovered.family || normalizeBrowserFamilyFromImageOrBrand(discovered.executablePath) || 'chromium',
      image:discovered.executablePath
    },
    updated_at:Date.now()
  };
  try {
    await mkdir(ownerDir,{recursive:true});
    await writeFile(tmp,JSON.stringify(payload,null,2),'utf8');
    await retryFs(()=>rename(tmp,target));
    return target;
  } catch {
    await unlink(tmp).catch(()=>{});
    return null;
  }
}

export function createWorkBrowser({grant,upload,accessMode:accessModeOverride,writePolicy:writePolicyOverride,policyV2:policyV2Override=null,knownActiveRuns=null,getActiveRuns=null,headless=true,chromium:chromiumOverride,persistSessions=true,crashedPageTtlMs=1800000,crashedPageCap=32,sessionSaveDebounceMs=1500,downloadsTempDir=null,reviewTtlMs=3600000,ownerDir=runtime,persistOwner=!chromiumOverride,persistentProfile,profileScope:defaultProfileScope=null,snapshotDiffFreshnessMs=DEFAULT_WORK_SNAPSHOT_DIFF_FRESHNESS_MS,maxPersistentSlots=4}={}) {
  ensurePolicyWatcher();
  activeBrowserInstances++;
  const persistentSlotLimit=Math.max(1,Number.isInteger(maxPersistentSlots)?maxPersistentSlots:4);
  const syncedActiveRuns=new Set();
  function resolveKnownActiveRuns() {
    const out=new Set(syncedActiveRuns);
    const addFrom=src=>{
      if (!src) return;
      if (src instanceof Set || Array.isArray(src)) {
        for (const r of src) if (typeof r==='string' && r.trim()) out.add(r.trim());
      }
    };
    addFrom(knownActiveRuns);
    if (typeof getActiveRuns==='function') {
      try {addFrom(getActiveRuns());} catch {}
    }
    return out;
  }
  function syncActiveRunsFromArgs(args,sessionId) {
    if (!args || typeof args!=='object') return;
    if (Array.isArray(args._active_run_ids)) {
      syncedActiveRuns.clear();
      for (const r of args._active_run_ids) {
        if (typeof r==='string' && r.trim()) syncedActiveRuns.add(r.trim());
      }
    }
    const rawRunId=typeof args.run_id==='string' && args.run_id.trim()
      ? args.run_id.trim()
      : (typeof args._run_id==='string' && args._run_id.trim() ? args._run_id.trim() : null);
    if (rawRunId && args.action!=='close' && args.action!=='cancel') {
      if (!Array.isArray(args._active_run_ids)) {
        syncedActiveRuns.add(rawRunId);
        if (syncedActiveRuns.size>128) syncedActiveRuns.delete(syncedActiveRuns.values().next().value);
      }
      const sess=sessionId ? sessions.get(sessionId) : null;
      if (sess) {
        sess.runId=rawRunId;
        (sess.activeRunIds ||= new Set()).add(rawRunId);
        const pSlot=sess.persistentSlot || slotForContext(sess.context);
        if (pSlot) pSlot.activeRunIds.add(rawRunId);
      }
    }
  }
  const pages=new Map(),queues=new Map();
  const cdpAttachments=new Map(); // cdpId -> {id,browser,cdpUrl,sessionId,tabIds:Set}
  const crashedPages=new Map();
  const rehydratingTabs=new Map();
  const loadedTabJournals=new Set();
  const tabJournalTimers=new Map();
  const sessions=new Map();
  const reviews=new Map();
  let reviewPruneTimer=null;
  const orphanDownloads=new Map(); // sessionId -> DownloadItem[] (e.g. target="_blank" instant downloads)
  const downloadMeta=new WeakMap();
  const seenDownloads=new WeakSet();
  const popupHasDownload=new WeakSet();
  const workHelper=createWorkHelperPool({size:2});
  const reviewStatusForKind=kind=>kind==='login'?'needs_user_login':kind==='destructive'?'needs_destructive_confirmation':'needs_financial_confirmation';
  const challenge=(kind,row,summary,hostRow=null)=>Object.assign(Error(reviewStatusForKind(kind)),{review:{kind,row,summary,...(hostRow?{hostRow}:{})}});
  function createDownloadSlotState(dlTmpDir=null) {
    return {
      browserCdp:null,
      cdpDownloads:new Map(), // guid -> {url, filename, receivedBytes, totalBytes, state, updatedAt, item}
      activeDownloadItems:new Set(), // currently downloading items for bidirectional CDP & disk fallback
      dlTmpDir:dlTmpDir || null,
      ownedDlTmpDir:null
    };
  }
  const legacyBrowserSlot=createDownloadSlotState(downloadsTempDir || null);
  let browser,launching,discoveredBrowser,closing=false;
  const configuredDownloads=process.env.GEMINI_OFFICE_DOWNLOADS;
  let downloadsLocation;
  const getChromium=()=>chromiumOverride || dependency('playwright-core').chromium;
  // Wave 2 (Slice 2C + B-16): Per-scope persistent work profiles (launchPersistentContext) keep IndexedDB, Service Workers,
  // Passkeys and OAuth sessions natively while isolating concurrent sessions by profile_scope (single/default session keeps
  // .work-profile/<family> for full backward compatibility). Review/login shows the SAME window via CDP Browser.setWindowBounds
  // with reference-counted activePersistentReviews so closing session A never hides session B's live login window.
  const persistentMode=resolvePersistentWorkMode({env:process.env,persistSessions,persistentProfile,chromium:chromiumOverride || null});
  const persistentSlots=new Map(); // slotKey -> {scopeKey,isShared,ownerSessionId,ctx,launching,failure,profilePath,browserCdp,cdpDownloads,activeDownloadItems,dlTmpDir,ownedDlTmpDir,activeReviews:Set,lastUsedAt,evicting}
  const activePersistentReviews=new Set(); // B-16: reference-counted active reviewIds across persistent windows
  let persistentCtx=null,persistentLaunching=null,persistentFailure=null,persistentProfilePath=null;
  function getOrCreatePersistentSlot(profileScope) {
    const isShared=!profileScope || profileScope==='default' || profileScope==='shared';
    const slotKey=isShared ? 'default' : profileScope;
    let slot=persistentSlots.get(slotKey);
    if (!slot) {
      slot={
        scopeKey:slotKey,
        isShared,
        ownerSessionId:null,
        ctx:null,
        launching:null,
        failure:null,
        profilePath:null,
        ...createDownloadSlotState(null),
        activeReviews:new Set(),
        activeRunIds:new Set(),
        lastUsedAt:Date.now(),
        evicting:false
      };
      persistentSlots.set(slotKey,slot);
    }
    return slot;
  }
  function slotForContext(ctx) {
    if (!ctx) return null;
    for (const slot of persistentSlots.values()) {
      if (slot.ctx===ctx) return slot;
    }
    return null;
  }
  function pruneCrashedPages(now=Date.now()) {
    for (const [id,item] of crashedPages) {
      if (now-(item.crashedAt || 0)>crashedPageTtlMs) crashedPages.delete(id);
    }
    while (crashedPages.size>crashedPageCap) {
      const oldestKey=crashedPages.keys().next().value;
      crashedPages.delete(oldestKey);
    }
  }
  function recordCrashedPage(entry) {
    crashedPages.delete(entry.id);
    crashedPages.set(entry.id,entry);
    pruneCrashedPages();
  }

  const sessionKey=sessionId=>createHash('sha256').update(sessionId || 'default').digest('hex').slice(0,16);
  const sessionsDir=()=>join(state(),'.work-sessions');
  async function runDpapi(mode,inputBuffer) {
    const op=mode==='protect'?'dpapi_protect':'dpapi_unprotect';
    const res=await workHelper.call({op,data_b64:inputBuffer.toString('base64')},6000);
    return Buffer.from(res.data_b64 || '','base64');
  }
  function sanitizeStorageStateForPlaywright(rawState) {
    if (!rawState || typeof rawState!=='object') return undefined;
    const out={};
    if (Array.isArray(rawState.cookies)) out.cookies=rawState.cookies;
    if (Array.isArray(rawState.origins)) out.origins=rawState.origins;
    return out;
  }
  async function captureContextSessionStorage(ctx) {
    if (!ctx || typeof ctx.pages!=='function') return {};
    const byOrigin={};
    const livePages=ctx.pages().filter(p=>p && !p.isClosed?.());
    for (const pg of livePages) {
      let origin='';
      try {
        const u=new URL(pg.url());
        if (u.protocol!=='http:' && u.protocol!=='https:') continue;
        origin=u.origin;
      } catch {continue;}
      if (!origin || byOrigin[origin]) continue;
      try {
        const entries=await pg.evaluate(sensitiveSrc=>{
          const rx=new RegExp(sensitiveSrc,'i');
          const out=[];
          let totalBytes=0;
          const len=typeof sessionStorage==='object' && sessionStorage ? sessionStorage.length : 0;
          for (let i=0;i<len && out.length<100;i++) {
            const k=sessionStorage.key(i);
            if (!k || k.startsWith('__go_ss_') || rx.test(k)) continue;
            const v=sessionStorage.getItem(k);
            if (typeof v!=='string' || v.length>32768) continue;
            totalBytes+=k.length+v.length;
            if (totalBytes>262144) break;
            out.push({name:k,value:v});
          }
          return out;
        },SENSITIVE_SESSION_STORAGE_KEY_RE.source);
        if (Array.isArray(entries) && entries.length) byOrigin[origin]=entries;
      } catch {}
    }
    return byOrigin;
  }
  async function exportFullStorageState(ctx,priorSessionStorage=null) {
    if (!ctx || typeof ctx.storageState!=='function') return null;
    let baseState;
    try {
      baseState=await ctx.storageState({indexedDB:true});
    } catch {
      baseState=await ctx.storageState();
    }
    if (!baseState || typeof baseState!=='object') return null;
    const captured=await captureContextSessionStorage(ctx);
    const mergedSessionStorage={...(priorSessionStorage && typeof priorSessionStorage==='object'?priorSessionStorage:{}),...captured};
    return Object.keys(mergedSessionStorage).length
      ? {...baseState,sessionStorage:mergedSessionStorage}
      : baseState;
  }
  async function installSessionStorageInit(ctx,sessionStorageMap) {
    if (!ctx || !sessionStorageMap || typeof sessionStorageMap!=='object' || !Object.keys(sessionStorageMap).length) return;
    if (typeof ctx.addInitScript!=='function') return;
    const marker='__go_ss_restored_'+randomUUID().slice(0,8);
    await ctx.addInitScript(({map,markerKey})=>{
      try {
        if (sessionStorage.getItem(markerKey)==='1') return;
        const entries=map[location.origin];
        if (!Array.isArray(entries) || !entries.length) return;
        for (const item of entries) {
          if (item && typeof item.name==='string' && sessionStorage.getItem(item.name)===null) {
            try {sessionStorage.setItem(item.name,String(item.value ?? ''));} catch {}
          }
        }
        try {sessionStorage.setItem(markerKey,'1');} catch {}
      } catch {}
    },{map:sessionStorageMap,markerKey:marker}).catch(()=>{});
  }
  async function saveSessionState(sessionId,storageState) {
    if (!persistSessions || !storageState) return;
    try {
      const dir=sessionsDir();
      await mkdir(dir,{recursive:true});
      const jsonText=JSON.stringify(storageState);
      const stateHash=createHash('sha256').update(jsonText,'utf8').digest('hex');
      const sess=sessions.get(sessionId);
      if (sess && sess.lastSavedHash===stateHash) return;
      const plain=Buffer.from(jsonText,'utf8');
      const encrypted=await runDpapi('protect',plain);
      const target=join(dir,sessionKey(sessionId)+'.state.dpapi');
      const tmp=target+'.'+randomUUID().slice(0,8)+'.tmp';
      await writeFile(tmp,encrypted);
      await retryFs(()=>rename(tmp,target));
      if (sess) sess.lastSavedHash=stateHash;
    } catch {}
  }
  function scheduleSessionStateSave(sessionId,delayMs=sessionSaveDebounceMs) {
    if (!persistSessions || closing) return;
    const id=sessionId || 'default';
    const sess=sessions.get(id);
    if (!sess || !sess.context) return;
    if (sess.saveTimer) clearTimeout(sess.saveTimer);
    sess.saveTimer=setTimeout(()=>{
      sess.saveTimer=null;
      if (closing || !sess.context) return;
      const job=(async()=>{
        try {
          const st=await exportFullStorageState(sess.context,sess.storageState?.sessionStorage);
          if (!st) return;
          sess.storageState=st;
          await saveSessionState(id,st);
        } catch {}
      })();
      sess.savingPromise=job;
      void job.finally(()=>{if (sess.savingPromise===job) sess.savingPromise=null;});
    },Math.max(10,delayMs));
    sess.saveTimer.unref?.();
  }
  async function loadSessionState(sessionId) {
    if (!persistSessions) return null;
    try {
      const target=join(sessionsDir(),sessionKey(sessionId)+'.state.dpapi');
      const encrypted=await readFile(target);
      const plain=await runDpapi('unprotect',encrypted);
      const parsed=JSON.parse(plain.toString('utf8'));
      return parsed && typeof parsed==='object' ? parsed : null;
    } catch {return null;}
  }
  async function saveTabJournal(sessionId) {
    if (!persistSessions) return;
    try {
      const dir=sessionsDir();
      await mkdir(dir,{recursive:true});
      const byId=new Map();
      const now=Date.now();
      for (const crashed of crashedPages.values()) {
        if (crashed.sessionId!==sessionId) continue;
        byId.set(crashed.id,{
          tab_id:crashed.id,origin:crashed.origin,url:crashed.url || crashed.lastUrl || crashed.origin,
          parent:crashed.parent ?? null,updated_at:crashed.crashedAt || now
        });
      }
      for (const r of pages.values()) {
        if (r.sessionId!==sessionId) continue;
        byId.set(r.id,{
          tab_id:r.id,origin:r.origin,url:r.lastUrl || r.origin,
          parent:r.parent ?? null,updated_at:now
        });
      }
      const rows=[...byId.values()];
      const target=join(dir,sessionKey(sessionId)+'.tabs.json');
      const tmp=target+'.'+randomUUID().slice(0,8)+'.tmp';
      await writeFile(tmp,JSON.stringify({session_hash:sessionKey(sessionId),updated_at:now,tabs:rows},null,2),'utf8');
      await retryFs(()=>rename(tmp,target));
    } catch {}
  }
  function scheduleTabJournalSave(sessionId,delayMs=250) {
    if (!persistSessions || closing) return;
    const prev=tabJournalTimers.get(sessionId);
    if (prev) clearTimeout(prev);
    const t=setTimeout(()=>{
      tabJournalTimers.delete(sessionId);
      void saveTabJournal(sessionId);
    },delayMs);
    t.unref?.();
    tabJournalTimers.set(sessionId,t);
  }
  async function loadTabJournal(sessionId) {
    if (!persistSessions || loadedTabJournals.has(sessionId)) return;
    loadedTabJournals.add(sessionId);
    try {
      const target=join(sessionsDir(),sessionKey(sessionId)+'.tabs.json');
      const raw=JSON.parse(await readFile(target,'utf8'));
      if (!raw || !Array.isArray(raw.tabs)) return;
      const now=Date.now();
      const journalTtl=Math.max(crashedPageTtlMs,7*24*3600*1000);
      if (Number.isFinite(raw.updated_at) && now-raw.updated_at>journalTtl) return;
      for (const item of raw.tabs) {
        const tid=item?.tab_id;
        if (!Number.isInteger(tid) || tid>-2 || typeof item?.origin!=='string' || !item.origin) continue;
        if (pages.has(tid) || crashedPages.has(tid)) continue;
        const targetUrl=typeof item.url==='string' && /^https?:\/\//i.test(item.url) ? item.url : item.origin;
        recordCrashedPage({
          id:tid,sessionId,origin:item.origin,url:targetUrl,lastUrl:targetUrl,
          parent:Number.isInteger(item.parent)?item.parent:null,
          crashedAt:now,fromJournal:true
        });
      }
    } catch {}
  }

  async function closeHeadful(job) {
    if (job?.persistentShown) {
      job.persistentShown=false;
      const shownRow=job.persistentRow;
      const pSlot=job.persistentSlot || slotForContext(shownRow?.context);
      job.persistentRow=null;
      job.persistentSlot=null;
      const refKey=job.id || job.receipt?.review_id || null;
      if (refKey) {
        activePersistentReviews.delete(refKey);
        pSlot?.activeReviews?.delete(refKey);
      }
      // B-16: Only move the shared persistent window back offscreen when ZERO reviews hold it open.
      const remainingForWindow=pSlot ? pSlot.activeReviews.size : activePersistentReviews.size;
      if (remainingForWindow===0 && shownRow && !shownRow.page?.isClosed?.()) {
        await setPersistentWindowVisible(shownRow,false).catch(()=>{});
      }
    }
    const hf=job?.headful;
    if (!hf) return;
    job.headful=null;
    const hfBrowser=hf.browser;
    hf.browser=null;
    hf.context=null;
    hf.page=null;
    if (hfBrowser && !hf.disconnected) {
      try {await hfBrowser.close();} catch {}
    }
  }
  function pendingReviewCount() {
    let count=0;
    for (const job of reviews.values()) if (!job.result) count++;
    return count;
  }
  function armReviewPruneTimer() {
    if (reviewPruneTimer) {clearTimeout(reviewPruneTimer);reviewPruneTimer=null;}
    if (closing || reviews.size===0) return;
    const now=Date.now();
    let earliest=Infinity;
    for (const job of reviews.values()) {
      const exp=job.result && job.finishedAt ? Math.min(job.until,job.finishedAt+300000) : job.until;
      if (exp<earliest) earliest=exp;
    }
    const waitMs=Math.max(20,Math.min(60000,(Number.isFinite(earliest)?earliest-now:60000)+10));
    reviewPruneTimer=setTimeout(()=>{
      reviewPruneTimer=null;
      void pruneReviews();
    },waitMs);
    reviewPruneTimer.unref?.();
  }
  async function pruneReviews() {
    const now=Date.now();
    for (const [id,job] of reviews) {
      const deadRow=Boolean(
        job.row?.page?.isClosed?.() &&
        (!job.hostRow || job.hostRow.page?.isClosed?.()) &&
        (!Number.isInteger(job.row?.parent) || !pages.has(job.row.parent))
      );
      if (job.until<=now || (job.result && job.finishedAt && now-job.finishedAt>300000) || (deadRow && !job.running)) {
        reviews.delete(id);
        void closeHeadful(job);
      }
    }
    if (reviews.size>128) {
      for (const [id,job] of reviews) {
        if (job.result) {
          reviews.delete(id);
          void closeHeadful(job);
          if (reviews.size<=128) break;
        }
      }
    }
    armReviewPruneTimer();
  }
  function hold(issue,resume,cancel){
    const {kind,row,summary,hostRow=null}=issue;
    void pruneReviews();
    if (reviews.size>=64) {
      for (const [rid,job] of reviews) {
        if (job.result) {reviews.delete(rid);void closeHeadful(job);}
      }
    }
    check(pendingReviewCount()<64,'等待核对的工作页太多');
    const id=createHash('sha256').update(randomUUID()).digest('hex'),origin=row.origin;
    const receipt={ok:false,surface:'work',tab_id:row.id,origin,review_id:id,summary,
      status:reviewStatusForKind(kind)};
    // 60-minute default hold window so unattended long tasks do not expire before the user returns.
    reviews.set(id,{id,row,hostRow,origin,sessionId:row.sessionId || 'default',until:Date.now()+Math.max(50,reviewTtlMs),resume,cancel,receipt,headful:null,finishedAt:null});
    armReviewPruneTimer();
    return receipt;
  }
  async function openHeadfulForReview(job,{interactive=false}={}) {
    const liveRow=!job.row.page.isClosed?.() ? job.row : (job.hostRow && !job.hostRow.page.isClosed?.() ? job.hostRow : job.row);
    const currentUrl=liveRow.page.url();
    if (job.headful && !job.headful.disconnected && job.headful.page && !job.headful.page.isClosed()) {
      try {
        const cdp=await job.headful.context.newCDPSession(job.headful.page);
        try {
          const {windowId}=await cdp.send('Browser.getWindowForTarget');
          await cdp.send('Browser.setWindowBounds',{windowId,bounds:{windowState:'normal'}});
        } finally {await cdp.detach();}
      } catch {}
      if (interactive) await job.headful.page.bringToFront?.().catch(()=>{});
      return {ok:true,phase:'opened',mode:'headful'};
    }
    const discovered=await resolveBrowserBinary();
    const exportedState=await exportFullStorageState(liveRow.context,sessions.get(liveRow.sessionId)?.storageState?.sessionStorage);
    const chromium=getChromium();
    const hfBrowser=await chromium.launch({
      executablePath:discovered.executablePath,
      headless:false,
      chromiumSandbox:true,
      timeout:18000,
      args:['--no-first-run','--no-default-browser-check','--disable-background-mode','--disable-extensions']
    });
    try {
      const hfCtx=await hfBrowser.newContext({acceptDownloads:true,viewport:null,storageState:sanitizeStorageStateForPlaywright(exportedState)});
      await installSessionStorageInit(hfCtx,exportedState?.sessionStorage);
      hfCtx.setDefaultTimeout(15000);
      const hfPage=await hfCtx.newPage();
      const hf={browser:hfBrowser,context:hfCtx,page:hfPage,disconnected:false,lastState:exportedState,lastUrl:currentUrl};
      const captureProgress=async()=>{
        if (hf.disconnected || !hf.context) return;
        try {
          const livePages=typeof hfCtx.pages==='function'?hfCtx.pages().filter(p=>!p.isClosed?.()):[];
          if (hfPage && !hfPage.isClosed()) {
            hf.lastUrl=hfPage.url();
          } else if (livePages.length) {
            hf.lastUrl=livePages[livePages.length-1].url();
          }
          hf.lastState=(await exportFullStorageState(hfCtx,hf.lastState?.sessionStorage)) || hf.lastState;
        } catch {}
      };
      hfBrowser.once?.('disconnected',()=>{
        hf.disconnected=true;
        hf.browser=null;
        hf.context=null;
        hf.page=null;
      });
      hfPage.on('load',()=>void captureProgress());
      hfPage.on('close',()=>void captureProgress());
      hfPage.on('framenavigated',frame=>{if (frame===hfPage.mainFrame()) void captureProgress();});
      // Track OAuth/SSO popups opened inside the headful review context so cookies & localStorage are captured even on auto-close.
      hfCtx.on('page',popupPage=>{
        popupPage.on('load',()=>void captureProgress());
        popupPage.on('framenavigated',frame=>{if (frame===popupPage.mainFrame()) void captureProgress();});
        popupPage.on('close',()=>void captureProgress());
      });
      job.headful=hf;
      await hfPage.goto(currentUrl,{waitUntil:'domcontentloaded',timeout:18000});
      if (interactive) await hfPage.bringToFront?.().catch(()=>{});
      armReviewPruneTimer();
      return {ok:true,phase:'opened',mode:'headful'};
    } catch (error) {
      job.headful=null;
      await hfBrowser.close().catch(()=>{});
      throw error;
    }
  }
  async function syncHeadfulStateBack(job,targetRowOverride=null) {
    const hf=job.headful;
    if (!hf) return;
    let updatedState=hf.lastState;
    let finalUrl=hf.lastUrl;
    if (!hf.disconnected && hf.page && !hf.page.isClosed()) {
      finalUrl=hf.page.url() || finalUrl;
    }
    // Always attempt latest storageState from headful context even if the OAuth popup page already auto-closed!
    if (!hf.disconnected && hf.context) {
      updatedState=(await exportFullStorageState(hf.context,updatedState?.sessionStorage).catch(()=>null)) || updatedState;
    }
    if (!updatedState) return;
    const row=targetRowOverride || (!job.row.page.isClosed?.() ? job.row : job.hostRow) || job.row;
    const sess=sessions.get(row.sessionId);
    if (sess) sess.storageState=updatedState;
    void saveSessionState(row.sessionId,updatedState);
    // Validate finalUrl strictly before navigating headless tab to it.
    let safeFinalUrl=null;
    if (/^https?:\/\//i.test(finalUrl)) {
      try {safeFinalUrl=safeBusinessUrl(finalUrl,{allowLoginPath:true}).href;} catch {}
    }
    const sessionPages=[...pages.values()].filter(r=>r.sessionId===row.sessionId && !r.page.isClosed?.());
    if (sessionPages.length===1 && sessionPages[0]===row && browser && browser.isConnected()) {
      // Single-tab session: build and navigate freshCtx BEFORE committing to row/sess so any error closes freshCtx with zero leak!
      const oldCtx=row.context;
      const oldCdp=row.cdpSession;
      const oldEmul=row.emulationCdp;
      let freshCtx=null;
      let committed=false;
      try {
        const vp=row.viewport || sess?.viewport || {width:1280,height:800};
        freshCtx=await browser.newContext({
          acceptDownloads:true,
          viewport:{width:vp.width,height:vp.height},
          ...(vp.device_scale_factor?{deviceScaleFactor:vp.device_scale_factor}:{}),
          storageState:sanitizeStorageStateForPlaywright(updatedState)
        });
        await installSessionStorageInit(freshCtx,updatedState?.sessionStorage);
        freshCtx.setDefaultTimeout(10000);
        const freshPage=await freshCtx.newPage();
        if (safeFinalUrl) {
          await freshPage.goto(safeFinalUrl,{waitUntil:'domcontentloaded',timeout:18000});
        }
        // Commit atomically only after newPage() & goto() succeeded.
        attachContextEvents(freshCtx,row.sessionId,sess);
        row.context=freshCtx;
        row.page=freshPage;
        row.cdpSession=null;
        row.emulationCdp=null;
        row.cdpBindingReady=false;
        row.permittedCache=new WeakMap();
        row.lastFrameHashes=new WeakMap();
        row.closedShadowCheckedUrl=null;
        row.hasClosedShadow=false;
        if (safeFinalUrl) row.lastUrl=freshPage.url();
        for (const v of row.views.values()) void clearView(v);
        row.views.clear();
        attachPageEvents(row,freshPage);
        if (sess) sess.context=freshCtx;
        committed=true;
      } finally {
        if (!committed) {
          if (freshCtx) await freshCtx.close().catch(()=>{});
        } else {
          if (oldEmul) await oldEmul.detach?.().catch(()=>{});
          if (oldCdp) await oldCdp.detach?.().catch(()=>{});
          if (oldCtx && oldCtx!==freshCtx) await oldCtx.close().catch(()=>{});
        }
      }
      return;
    }
    // P1-45: Multi-tab session — merge cookies AND seed origin-matched localStorage BEFORE navigation
    // so SPA auth routers do not redirect to /login before localStorage tokens exist (breaking deadlock!).
    if (Array.isArray(updatedState.cookies) && updatedState.cookies.length) {
      await row.context.addCookies(updatedState.cookies);
    }
    if (updatedState.sessionStorage && typeof updatedState.sessionStorage==='object') {
      await installSessionStorageInit(row.context,updatedState.sessionStorage);
    }
    const originMap=Object.fromEntries(
      (updatedState.origins || [])
        .filter(o=>o?.origin && Array.isArray(o.localStorage) && o.localStorage.length)
        .map(o=>[o.origin,o.localStorage])
    );
    const hasOriginLs=Object.keys(originMap).length>0;
    const applyOriginLsInPage=async(targetPage,allowedOrigin)=>{
      const items=originMap[allowedOrigin];
      if (!items?.length || targetPage.isClosed?.()) return false;
      return await targetPage.evaluate(({targetOrigin,entries})=>{
        if (location.origin!==targetOrigin) return false;
        for (const {name,value} of entries) {try {localStorage.setItem(name,value);} catch {}}
        return true;
      },{targetOrigin:allowedOrigin,entries:items}).catch(()=>false);
    };
    if (hasOriginLs) {
      const seedFlag='__goLsSeed_'+randomUUID().slice(0,8);
      const seedInit=({map,flag})=>{
        try {
          if (window[flag]) return;
          const entries=map[location.origin];
          if (!entries) return;
          window[flag]=true;
          for (const {name,value} of entries) {try {localStorage.setItem(name,value);} catch {}}
        } catch {}
      };
      // Register one-shot pre-navigation init script on all live pages of this session (runs BEFORE SPA router!).
      for (const sp of sessionPages) {
        if (typeof sp.page.addInitScript==='function') {
          await sp.page.addInitScript(seedInit,{map:originMap,flag:seedFlag}).catch(()=>{});
        }
        try {
          const curOrig=new URL(sp.page.url()).origin;
          if (originMap[curOrig]) await applyOriginLsInPage(sp.page,curOrig);
        } catch {}
      }
    }
    // Determine best destination URL for target row (if OAuth popup closed and we fell back to hostRow, keep hostRow on app URL).
    let destUrl=safeFinalUrl;
    if (row===job.hostRow && (!destUrl || isLoginUrl(destUrl) || isSsoIdpUrl(destUrl))) {
      destUrl=row.lastUrl || row.origin;
    }
    if (destUrl && !row.page.isClosed?.()) {
      await row.page.goto(destUrl,{waitUntil:'domcontentloaded',timeout:18000});
      row.lastUrl=row.page.url();
      row.permittedCache=new WeakMap();
      // Fallback for mock pages without addInitScript: if already on expected origin and LS wasn't seeded pre-nav, seed & reload once.
      if (hasOriginLs && typeof row.page.addInitScript!=='function') {
        try {
          const expectedOrigin=new URL(destUrl).origin;
          const actualOrigin=new URL(row.page.url()).origin;
          if (actualOrigin===expectedOrigin && originMap[actualOrigin]?.length) {
            await applyOriginLsInPage(row.page,actualOrigin);
            await row.page.reload({waitUntil:'domcontentloaded',timeout:18000});
          }
        } catch {}
      }
    }
  }
  async function review(args,signal){
    await pruneReviews();
    const job=reviews.get(args.id);
    const resolveEffectiveRow=()=>{
      if (!job) return null;
      if (job.row && !job.row.page.isClosed?.()) return job.row;
      if (job.hostRow && !job.hostRow.page.isClosed?.()) return job.hostRow;
      if (Number.isInteger(job.row?.parent)) {
        const parentRow=pages.get(job.row.parent);
        if (parentRow && !parentRow.page.isClosed?.()) return parentRow;
      }
      return null;
    };
    const activeRow=resolveEffectiveRow();
    check(job && job.until>Date.now() && activeRow,'原工作页复核已过期');
    const validOrigin=targetRow=>{
      try {
        const curOrig=new URL(targetRow.page.url()).origin;
        return curOrig===job.origin || (job.hostRow && curOrig===job.hostRow.origin);
      } catch {return false;}
    };
    if(args.decision==='status')return job.receipt;
    if(args.decision==='open'){
      const currentUrl=activeRow.page.url();
      check(validOrigin(activeRow) || job.receipt.status==='needs_user_login' && /^https?:\/\//i.test(currentUrl),'原工作页已离开该来源');
      const interactiveOpen=args.background!==true && args.silent!==true && args.focus!==false;
      const pSlot=slotForContext(activeRow.context);
      if (pSlot && activeRow.context===pSlot.ctx) {
        // Same persistent window, just brought on-screen: login cookies / IndexedDB / passkeys land natively.
        await setPersistentWindowVisible(activeRow,true,{interactive:interactiveOpen});
        const refKey=job.id || args.id;
        job.persistentShown=true;
        job.persistentRow=activeRow;
        job.persistentSlot=pSlot;
        pSlot.activeReviews.add(refKey);
        activePersistentReviews.add(refKey);
        armReviewPruneTimer();
        return {ok:true,phase:'opened',mode:'persistent_window',active_reviews:pSlot.activeReviews.size};
      }
      if (headless) return openHeadfulForReview(job,{interactive:interactiveOpen});
      try {
        const cdp=await activeRow.context.newCDPSession(activeRow.page);
        try {
          const {windowId}=await cdp.send('Browser.getWindowForTarget');
          await cdp.send('Browser.setWindowBounds',{windowId,bounds:{windowState:'normal'}});
        } finally {await cdp.detach();}
      } catch {}
      if (interactiveOpen) await activeRow.page.bringToFront?.().catch(()=>{});
      return {ok:true,phase:'opened'};
    }
    check(['cancel','continue'].includes(args.decision),'未知复核操作');
    if(job.result)return job.result;
    if(job.running)return job.running;
    const key=activeRow.id;
    const prevQueue=queues.get(key) || Promise.resolve();
    const runSerialized=async()=>{
      let keepHeadful=false;
      try {
        if(args.decision==='cancel') {
          await closeHeadful(job);
          return job.cancel?job.cancel():{ok:false,phase:'cancelled'};
        }
        let targetRow=resolveEffectiveRow();
        check(targetRow,'原工作页复核已过期');
        if(job.headful) {
          // If an OAuth popup auto-closed (or was a login popup while hostRow exists), sync into effective/host row cleanly.
          const syncTarget=(targetRow.isLoginPopup && job.hostRow && !job.hostRow.page.isClosed?.() && job.headful.page?.isClosed?.())
            ? job.hostRow : targetRow;
          await syncHeadfulStateBack(job,syncTarget);
          targetRow=resolveEffectiveRow() || syncTarget;
        }
        if(job.receipt.status==='needs_user_login'){
          let loginCleared=false;
          try {
            await permittedFrame(targetRow,targetRow.page.mainFrame(),{force:true});
            loginCleared=true;
          } catch(e) {
            if(e.review?.kind!=='login') throw e;
            // P1-45: OAuth popup may remain open on IdP URL after authenticating hostRow (or auto-closed into hostRow).
            const fallbackHost=(job.hostRow && job.hostRow!==targetRow && !job.hostRow.page.isClosed?.()) ? job.hostRow : null;
            if (fallbackHost) {
              try {
                if (typeof fallbackHost.page.reload==='function') {
                  await fallbackHost.page.reload({waitUntil:'domcontentloaded',timeout:18000}).catch(()=>{});
                }
                await permittedFrame(fallbackHost,fallbackHost.page.mainFrame(),{force:true});
                // Close leftover finished OAuth popup cleanly so it doesn't linger.
                if (targetRow.isLoginPopup && !targetRow.page.isClosed?.()) {
                  targetRow.explicitClose=true;
                  await targetRow.page.close().catch(()=>{});
                }
                targetRow=fallbackHost;
                loginCleared=true;
              } catch(hostErr) {
                if (hostErr.review?.kind!=='login') throw hostErr;
              }
            }
          }
          if (!loginCleared) {
            keepHeadful=true;
            return {ok:false,phase:'pending',summary:'原页面仍在等待身份验证。'};
          }
        }
        await closeHeadful(job);
        check(validOrigin(targetRow) || job.receipt.status==='needs_user_login','原工作页已离开该来源');
        return await job.resume(signal);
      } finally {
        if (!keepHeadful) await closeHeadful(job);
      }
    };
    const wrapped=prevQueue.catch(()=>{}).then(runSerialized)
      .catch(async error=>{
        await closeHeadful(job);
        return {ok:false,phase:'needs_observation',error:error.message};
      });
    queues.set(key,wrapped);
    job.running=wrapped;
    try {
      const res=await wrapped;
      if (res?.phase!=='pending') {
        job.result=res;
        job.finishedAt=Date.now();
      }
      return res;
    } finally {
      job.running=null;
      if (queues.get(key)===wrapped) queues.delete(key);
    }
  }

  const WORK_UPLOAD_MAX_BYTES=100*1024*1024;
  const WORK_EVAL_MAX_BYTES=65536;
  const WORK_EVAL_FILE_MAX_BYTES=4*1024*1024;
  const SECRET_UPLOAD_NAME_RE=/^(?:\.env(?:\..+)?|id_(?:rsa|ed25519|ecdsa|dsa)|.*\.(?:pem|key|pfx|p12|kdbx)|credentials\.json|[._]?netrc|\.git-credentials|\.npmrc|\.pypirc|cookies|login data|web data|local state)$/i;
  const SECRET_UPLOAD_PATH_RE=/(?:^|[\\/])(?:\.ssh|\.aws|\.azure|\.gnupg|\.kube|google[\\/]chrome[\\/]user data|microsoft[\\/]edge[\\/]user data|mozilla[\\/]firefox[\\/]profiles|geminioffice[\\/]office-jobs[\\/]\.work-sessions|windows[\\/]system32[\\/]config)(?:[\\/]|$)/i;
  let blockedOriginsCache={at:0,set:new Set()};
  async function readBlockedOrigins() {
    const now=Date.now();
    if (now-blockedOriginsCache.at<1000) return blockedOriginsCache.set;
    const blocked=new Set();
    for (const file of [join(runtime,'blocked-origins.json'),join(state(),'blocked-origins.json')]) {
      try {
        const raw=JSON.parse((await readFile(file,'utf8')).replace(/^\uFEFF/,''));
        if (Array.isArray(raw)) {
          for (const item of raw) if (typeof item==='string' && item.trim()) blocked.add(item.trim().toLowerCase());
        } else if (raw && typeof raw==='object') {
          if (Array.isArray(raw.blocked)) {
            for (const item of raw.blocked) if (typeof item==='string' && item.trim()) blocked.add(item.trim().toLowerCase());
          }
          for (const [k,v] of Object.entries(raw)) {
            if (v===false && /^https?:\/\//i.test(k)) blocked.add(k.trim().toLowerCase());
          }
        }
      } catch {}
    }
    blockedOriginsCache={at:now,set:blocked};
    return blocked;
  }
  function isWithinDir(targetPath,baseDir) {
    if (!baseDir) return false;
    const rel=relative(resolve(baseDir),resolve(targetPath));
    return rel==='' || (!rel.startsWith('..') && !isAbsolute(rel));
  }
  async function resolveAuthorizedLocalUpload(rawPath,projectRoot) {
    check(typeof rawPath==='string' && rawPath.trim().length>0 && rawPath.length<=4096 && !rawPath.includes('\0'),'上传的本地文件路径无效');
    let candidate=rawPath.trim();
    const aliasMatch=/^(downloads|desktop|documents):(.*)$/i.exec(candidate);
    if (aliasMatch) {
      const alias=aliasMatch[1].toLowerCase();
      const rest=aliasMatch[2].replace(/^[/\\]+/,'');
      let baseDir;
      if (alias==='downloads') baseDir=(await (downloadsLocation??=locateWorkDownloads(configuredDownloads))).path;
      else if (alias==='desktop') baseDir=join(homedir(),'Desktop');
      else baseDir=join(homedir(),'Documents');
      candidate=join(baseDir,rest);
    } else if (!isAbsolute(candidate)) {
      check(typeof projectRoot==='string' && projectRoot.trim() && isAbsolute(projectRoot),'相对上传路径需要 project_root，或请提供完整本地路径');
      candidate=join(projectRoot,candidate);
    }
    const normalized=resolve(candidate);
    const resolvedPath=await realpath(normalized).catch(()=>normalized);
    const filename=basename(resolvedPath);
    check(filename && !globalThis.geminiOfficeSensitiveAttachment(normalized) && !globalThis.geminiOfficeSensitiveAttachment(resolvedPath),
      'credential_protected：禁止上传凭据、密钥或浏览器配置敏感文件');
    const mode=await resolveAccessMode();
    if (mode!=='autonomous' && mode!=='full') {
      const dlDir=(await (downloadsLocation??=locateWorkDownloads(configuredDownloads))).path;
      const allowedRoots=[projectRoot,dlDir,join(homedir(),'Desktop'),join(homedir(),'Documents'),state()].filter(Boolean);
      check(allowedRoots.some(rootDir=>isWithinDir(resolvedPath,rootDir)),
        'upload_scope_denied：后台模式仅允许上传项目目录、下载、桌面或文档中的文件；请在全自动或桌面全权模式上传其他位置');
    }
    const info=await stat(resolvedPath);
    check(info.isFile(),'上传路径不是有效的文件');
    check(info.size<=WORK_UPLOAD_MAX_BYTES,'上传文件超过 100 MiB 上限');
    let sha256;
    if (info.size<=50*1024*1024) {
      const hash=createHash('sha256');
      for await (const chunk of createReadStream(resolvedPath)) hash.update(chunk);
      sha256=hash.digest('hex');
    }
    return {path:resolvedPath,filename,bytes:info.size,...(sha256?{sha256}:{})};
  }
  async function resolveBrowserOutputFile(rawPath,projectRoot) {
    check(typeof rawPath==='string' && rawPath.trim().length>0 && rawPath.length<=4096 && !rawPath.includes('\0'),'output_to_file 需要有效的文件路径');
    let candidate=rawPath.trim();
    check(!candidate.startsWith('\\\\'),'output_to_file 不支持 UNC 网络路径');
    const dlDir=(await (downloadsLocation??=locateWorkDownloads(configuredDownloads))).path;
    const desktopDir=join(homedir(),'Desktop');
    const docsDir=join(homedir(),'Documents');
    const tempDir=tmpdir();
    const aliasMatch=/^(downloads|desktop|documents|temp|project):(.*)$/i.exec(candidate);
    if (aliasMatch) {
      const alias=aliasMatch[1].toLowerCase();
      const rest=aliasMatch[2].replace(/^[/\\]+/,'');
      check(rest.length>0,'output_to_file 需要具体文件名');
      let baseDir;
      if (alias==='downloads') baseDir=dlDir;
      else if (alias==='desktop') baseDir=desktopDir;
      else if (alias==='documents') baseDir=docsDir;
      else if (alias==='temp') baseDir=tempDir;
      else {
        check(typeof projectRoot==='string' && projectRoot.trim() && isAbsolute(projectRoot),'project: 输出路径需要 project_root');
        baseDir=projectRoot;
      }
      candidate=resolve(baseDir,rest);
      check(isWithinDir(candidate,baseDir),`output_to_file 超出 ${alias}: 允许目录`);
    } else if (!isAbsolute(candidate)) {
      check(typeof projectRoot==='string' && projectRoot.trim() && isAbsolute(projectRoot),'相对 output_to_file 路径需要 project_root，或使用 desktop:/downloads:/documents:/temp: 前缀');
      candidate=resolve(projectRoot,candidate);
      check(isWithinDir(candidate,projectRoot),'相对 output_to_file 路径超出 project_root');
    } else {
      candidate=resolve(candidate);
    }
    const filename=basename(candidate);
    check(filename && !SECRET_UPLOAD_NAME_RE.test(filename) && !SECRET_UPLOAD_PATH_RE.test(candidate) && !isWithinDir(candidate,resolvedRuntime),
      'output_to_file 不能写入受保护的运行配置、凭据或浏览器目录');
    const mode=await resolveAccessMode();
    check(mode!=='readonly','电脑权限为只读，output_to_file 写入操作未执行');
    if (mode!=='autonomous' && mode!=='full') {
      const allowedRoots=[projectRoot,dlDir,desktopDir,docsDir,tempDir].filter(Boolean);
      check(allowedRoots.some(rootDir=>isWithinDir(candidate,rootDir)),
        'output_to_file 仅允许写入项目目录、桌面、下载、文档或临时目录');
    }
    let existingInfo=null;
    try {existingInfo=await lstat(candidate);} catch (err) {if (err?.code!=='ENOENT') throw err;}
    if (existingInfo) {
      check(!existingInfo.isSymbolicLink() && existingInfo.isFile(),'output_to_file 目标不是普通文件');
    }
    return candidate;
  }
  async function writeBrowserOutputFile(targetPath,text,{maxPreviewLines=20,maxPreviewChars=2000}={}) {
    const parent=dirname(targetPath);
    await mkdir(parent,{recursive:true});
    const realParent=await realpath(parent).catch(()=>parent);
    const resolvedFinal=join(realParent,basename(targetPath));
    check(!SECRET_UPLOAD_PATH_RE.test(resolvedFinal) && !isWithinDir(resolvedFinal,resolvedRuntime),
      'output_to_file 不能写入受保护的运行配置、凭据或浏览器目录');
    let existingInfo=null;
    try {existingInfo=await lstat(resolvedFinal);} catch (err) {if (err?.code!=='ENOENT') throw err;}
    if (existingInfo) {
      check(!existingInfo.isSymbolicLink() && existingInfo.isFile(),'output_to_file 目标不是普通文件');
    }
    const content=typeof text==='string'?text:String(text ?? '');
    const rawBuf=Buffer.from(content,'utf8');
    const tmpPath=join(realParent,`.${basename(resolvedFinal)}.${randomUUID().slice(0,8)}.tmp`);
    try {
      const fh=await open(tmpPath,'wx',0o600);
      try {
        await fh.writeFile(rawBuf);
        await fh.sync();
      } finally {await fh.close();}
      await rename(tmpPath,resolvedFinal);
    } finally {
      await unlink(tmpPath).catch(()=>{});
    }
    const lines=content.split(/\r?\n/);
    let preview=lines.slice(0,maxPreviewLines).join('\n');
    if (preview.length>maxPreviewChars) preview=preview.slice(0,maxPreviewChars)+'…';
    return {
      output_file:resolvedFinal,
      output_to_file:resolvedFinal,
      output_file_bytes:rawBuf.length,
      output_file_lines:lines.length,
      output_file_sha256:createHash('sha256').update(rawBuf).digest('hex'),
      output_preview:preview
    };
  }
  const resolveWritePolicy=()=>typeof writePolicyOverride==='function'?writePolicyOverride():writePolicy();
  const resolvePolicyV2=async()=>{
    if (typeof policyV2Override==='function') {
      return normalizePolicyV2(await policyV2Override());
    }
    if (typeof accessModeOverride==='function') {
      const raw=await accessModeOverride();
      if (raw && typeof raw==='object' && !Array.isArray(raw)) return normalizePolicyV2(raw);
      const m=String(raw || '').trim().toLowerCase();
      if (m==='autonomous') return normalizePolicyV2({schema_version:2,mode:'autonomous'});
      if (m==='readonly' || m==='read_only_validation') return normalizePolicyV2({schema_version:2,mode:'readonly'});
      if (m==='full' || m==='trusted') {
        return normalizePolicyV2({schema_version:2,mode:'supervised',overrides:{confirm_destructive:false}});
      }
      if (['supervised','background','normal','standard'].includes(m)) {
        return normalizePolicyV2({schema_version:2,mode:'supervised'});
      }
      return normalizePolicyV2({schema_version:2,mode:'readonly'});
    }
    return readWorkPolicyV2();
  };
  const resolveAccessMode=async()=>{
    const raw=typeof accessModeOverride==='function'?await accessModeOverride():await accessMode();
    if (raw && typeof raw==='object' && !Array.isArray(raw)) {
      const norm=normalizePolicyV2(raw);
      if (norm.corrupt || norm.mode==='readonly') return 'readonly';
      return norm.mode==='autonomous'?'autonomous':'full';
    }
    const m=String(raw || '').trim().toLowerCase();
    if (m==='trusted' || m==='supervised') return 'full';
    return ['autonomous','full','background','readonly'].includes(m)?m:'readonly';
  };
  async function evaluateWorkReviewDecision(row,{financial,destructive}) {
    const policyV2=await resolvePolicyV2();
    const decision=reviewDecisionForPolicy({financial,destructive},policyV2);
    if (!decision.required && decision.bypassed_gates.length && row) {
      if (!Array.isArray(row._turnBypassedGates)) row._turnBypassedGates=[];
      for (const g of decision.bypassed_gates) {
        if (!row._turnBypassedGates.includes(g)) row._turnBypassedGates.push(g);
      }
      row._turnPolicyMode=policyV2.mode;
    }
    return decision;
  }
  async function allowed(address,explicit=false,{allowLoginPath=false}={}) {
    const u=safeBusinessUrl(address,{allowLoginPath});
    const blocked=await readBlockedOrigins();
    check(!blocked.has(u.origin.toLowerCase()),'site_disabled：该业务来源已被本地禁用');
    // The native executor supplies a local grant evaluator, including for loopback pages.
    if (typeof grant!=='function') return u;
    let answer;
    try {answer=await grant(u.origin,explicit);}
    catch {throw Error('origin_unapproved：无法核实该业务来源的本地授权');}
    check(answer?.ok && answer.origin===u.origin,'origin_unapproved：该业务来源尚未获得本地授权');
    return u;
  }
  async function resolveBrowserBinary() {
    if (discoveredBrowser) return discoveredBrowser;
    const preferredFamily=await readPreferredWorkBrowserFamily(ownerDir);
    const discovered=await discoverChromiumBrowser(preferredFamily);
    check(discovered,'work_browser_unavailable：未找到可用的 Chromium 浏览器（Chrome / Edge / Brave / Vivaldi）');
    discoveredBrowser=discovered;
    if (persistOwner) {
      await writeWorkBrowserOwner(discovered,ownerDir).catch(()=>{});
    }
    return discovered;
  }
  function syncCdpToItem(rec) {
    const item=rec?.item;
    if (!item || item.status!=='downloading') return;
    const now=rec.updatedAt || Date.now();
    const dt=Math.max(0.05,(now-(rec.startedAt || item.started_at || now))/1000);
    if (rec.receivedBytes>(item.bytes_done || 0)) {
      item.bytes_done=rec.receivedBytes;
      item.speed_bps=Math.round(rec.receivedBytes/dt);
      item.updated_at=now;
    }
    if (rec.totalBytes>0) item.bytes_total=rec.totalBytes;
  }
  function tryBindCdpRecord(guid,rec,dlSlot=legacyBrowserSlot) {
    if (!rec || !dlSlot) return null;
    if (rec.item) {syncCdpToItem(rec);return rec.item;}
    const unbound=[];
    for (const item of dlSlot.activeDownloadItems) {
      if (item.status!=='downloading') continue;
      const meta=downloadMeta.get(item);
      if (meta?.cdpGuid) continue;
      unbound.push({item,meta});
    }
    if (!unbound.length) return null;
    let match=unbound.find(({item,meta})=>
      (rec.url && item.url===rec.url) ||
      (rec.filename && (meta?.rawFilename===rec.filename || item.filename===rec.filename))
    );
    if (!match && unbound.length===1 && Math.abs((rec.startedAt || Date.now())-(unbound[0].item.started_at || 0))<=5000) {
      match=unbound[0];
    }
    if (!match) return null;
    rec.item=match.item;
    if (match.meta) match.meta.cdpGuid=guid;
    syncCdpToItem(rec);
    return match.item;
  }
  async function attachBrowserCdp(launched,dlTmpDir=null,dlSlot=legacyBrowserSlot) {
    if (typeof launched.newBrowserCDPSession!=='function' || !dlSlot) return;
    try {
      const cdp=await launched.newBrowserCDPSession();
      if (dlSlot.browserCdp && dlSlot.browserCdp!==cdp) {
        const prevCdp=dlSlot.browserCdp;
        dlSlot.browserCdp=null;
        void prevCdp.detach?.().catch(()=>{});
      }
      dlSlot.browserCdp=cdp;
      cdp.on('Browser.downloadWillBegin',ev=>{
        if (!ev?.guid) return;
        const now=Date.now();
        const prev=dlSlot.cdpDownloads.get(ev.guid);
        const rec={
          url:ev.url || prev?.url || '',
          filename:ev.suggestedFilename || prev?.filename || '',
          receivedBytes:prev?.receivedBytes || 0,
          totalBytes:prev?.totalBytes || 0,
          state:prev?.state || 'inProgress',
          startedAt:prev?.startedAt || now,
          updatedAt:now,
          item:prev?.item || null
        };
        dlSlot.cdpDownloads.set(ev.guid,rec);
        tryBindCdpRecord(ev.guid,rec,dlSlot);
      });
      cdp.on('Browser.downloadProgress',ev=>{
        if (!ev?.guid) return;
        const now=Date.now();
        const rec=dlSlot.cdpDownloads.get(ev.guid) || {url:'',filename:'',receivedBytes:0,totalBytes:0,startedAt:now,item:null};
        rec.receivedBytes=Math.max(rec.receivedBytes || 0,Number(ev.receivedBytes || 0));
        rec.totalBytes=Number(ev.totalBytes || rec.totalBytes || 0);
        rec.state=ev.state || rec.state;
        rec.updatedAt=now;
        dlSlot.cdpDownloads.set(ev.guid,rec);
        tryBindCdpRecord(ev.guid,rec,dlSlot);
        if (ev.state==='completed' || ev.state==='canceled') {
          setTimeout(()=>dlSlot.cdpDownloads.delete(ev.guid),30000).unref?.();
        }
      });
      if (typeof cdp.send==='function') {
        try {
          await cdp.send('Browser.setDownloadBehavior',{
            behavior:'allowAndName',
            ...(dlTmpDir?{downloadPath:dlTmpDir}:{}),
            eventsEnabled:true
          });
        } catch {
          await cdp.send('Browser.setDownloadBehavior',{behavior:'default',eventsEnabled:true}).catch(()=>{});
        }
      }
    } catch {}
  }
  function attachContextEvents(ctx,sessionId,entry,pSlot=null) {
    // sessionId===null: shared persistent context — popups/downloads resolve their owning session strictly from the opener.
    const sameSession=row=>sessionId==null || row.sessionId===sessionId;
    ctx.on('close',()=>{
      if (entry && entry.context===ctx) entry.context=null;
      const owningSlot=pSlot || slotForContext(ctx);
      if (owningSlot && owningSlot.ctx===ctx) {
        owningSlot.ctx=null;
        for (const rid of owningSlot.activeReviews) activePersistentReviews.delete(rid);
        owningSlot.activeReviews.clear();
        if (owningSlot.browserCdp) {
          const oldCdp=owningSlot.browserCdp;
          owningSlot.browserCdp=null;
          void oldCdp.detach?.().catch(()=>{});
        }
        owningSlot.cdpDownloads.clear();
        owningSlot.activeDownloadItems.clear();
      }
      if (persistentCtx===ctx) persistentCtx=null;
      if (sessionId==null || owningSlot) {
        for (const sess of sessions.values()) if (sess.context===ctx) sess.context=null;
        if (!closing) {
          // Persistent window closed/crashed: keep tab journals so reads transparently rehydrate on the next launch.
          for (const row of pages.values()) {
            if (row.context!==ctx) continue;
            const targetUrl=row.lastUrl || row.origin;
            recordCrashedPage({id:row.id,sessionId:row.sessionId,profileScope:row.profileScope || null,origin:row.origin,url:targetUrl,lastUrl:targetUrl,parent:row.parent,crashedAt:Date.now()});
          }
        }
      }
      for (const [pid,row] of pages) {
        if (row.context===ctx) {
          pages.delete(pid);
          for (const v of row.views.values()) void clearView(v);
        }
      }
    });
    // Capture target="_blank" instant download popups BEFORE domcontentloaded fires.
    ctx.on('page',popupPage=>{
      popupPage.on('download',dl=>{
        popupHasDownload.add(popupPage);
        // If the page is already a tracked row, attachPageEvents will handle it (seenDownloads deduplicates).
        for (const row of pages.values()) {
          if (row.page===popupPage) return;
        }
        void (async()=>{
          let hostRow=null;
          try {
            const openerPage=typeof popupPage.opener==='function' ? await popupPage.opener() : null;
            if (openerPage) {
              for (const row of pages.values()) {
                if (row.page===openerPage && sameSession(row)) {hostRow=row;break;}
              }
            }
          } catch {}
          if (!hostRow) {
            const candidates=[...pages.values()].filter(r=>sameSession(r) && r.context===ctx && !r.page.isClosed());
            if (sessionId!=null) {
              hostRow=candidates[candidates.length-1] || null;
            } else {
              // B-16: On a shared persistent context, NEVER misattribute a popup download across distinct sessions.
              const uniqueSessions=new Set(candidates.map(r=>r.sessionId));
              if (uniqueSessions.size===1) {
                hostRow=candidates[candidates.length-1] || null;
              } else if (uniqueSessions.size>1) {
                let dlOrigin='';
                try {dlOrigin=new URL(dl.url?.() || popupPage.url?.() || '').origin;} catch {}
                if (dlOrigin) {
                  const origCandidates=candidates.filter(r=>r.origin===dlOrigin);
                  if (new Set(origCandidates.map(r=>r.sessionId)).size===1) {
                    hostRow=origCandidates[origCandidates.length-1] || null;
                  }
                }
              }
            }
          }
          if (hostRow) {
            await receiveDownload(hostRow,dl,pSlot);
            return;
          }
          const bucketKey=sessionId ?? (pSlot?.ownerSessionId || 'unattributed');
          const bucket=orphanDownloads.get(bucketKey) || [];
          orphanDownloads.set(bucketKey,bucket);
          const virtualRow={id:null,page:popupPage,origin:'',sessionId:bucketKey,downloads:bucket,requests:new Map(),network:[],downloadEvents:0};
          await receiveDownload(virtualRow,dl,pSlot);
        })();
      });
    });
  }
  async function setPersistentWindowVisible(row,visible,{interactive=false}={}) {
    if (!row?.context || typeof row.context.newCDPSession!=='function') return false;
    const cdp=await row.context.newCDPSession(row.page);
    try {
      const {windowId}=await cdp.send('Browser.getWindowForTarget');
      // Bounds can only change from the 'normal' window state.
      await cdp.send('Browser.setWindowBounds',{windowId,bounds:{windowState:'normal'}}).catch(()=>{});
      await cdp.send('Browser.setWindowBounds',{windowId,bounds:visible
        ? {left:80,top:60,width:1280,height:880}
        : {left:PERSISTENT_WINDOW_OFFSCREEN,top:PERSISTENT_WINDOW_OFFSCREEN}});
    } finally {await cdp.detach?.().catch(()=>{});}
    // Conflict #9: Never steal OS foreground focus in background / non-interactive flows.
    if (visible && interactive) await row.page.bringToFront?.().catch(()=>{});
    return true;
  }
  function isSlotBoundToActiveRun(slot) {
    if (!slot) return false;
    const activeRuns=resolveKnownActiveRuns();
    if (activeRuns.size===0) return false;
    if (slot.activeRunIds?.size) {
      for (const rid of [...slot.activeRunIds]) {
        if (activeRuns.has(rid)) return true;
        slot.activeRunIds.delete(rid);
      }
    }
    for (const sess of sessions.values()) {
      if (sess.persistentSlot!==slot && (!slot.ctx || sess.context!==slot.ctx)) continue;
      if (sess.runId && activeRuns.has(sess.runId)) return true;
      if (sess.activeRunIds?.size) {
        for (const rid of sess.activeRunIds) {
          if (activeRuns.has(rid)) return true;
        }
      }
    }
    if (slot.ctx) {
      for (const row of pages.values()) {
        if (row.context===slot.ctx && row.runId && activeRuns.has(row.runId)) return true;
      }
    }
    return false;
  }
  async function evictIdlePersistentSlots(preserveScopeKey) {
    const liveSlots=[...persistentSlots.values()].filter(s=>s.ctx && !s.evicting);
    const alreadyActive=liveSlots.some(s=>s.scopeKey===preserveScopeKey);
    const needed=liveSlots.length+(alreadyActive?0:1)-persistentSlotLimit;
    if (needed<=0) return 0;
    const candidates=liveSlots
      .filter(s=>s.scopeKey!==preserveScopeKey && !s.launching && s.activeReviews.size===0 && s.activeDownloadItems.size===0 && !isSlotBoundToActiveRun(s))
      .sort((a,b)=>(a.lastUsedAt || 0)-(b.lastUsedAt || 0));
    let evicted=0;
    for (const stale of candidates) {
      if (evicted>=needed) break;
      const sc=stale.ctx;
      if (!sc) continue;
      stale.evicting=true;
      try {
        const affectedSessions=[];
        for (const sess of sessions.values()) {
          if (sess.context===sc || sess.persistentSlot===stale) affectedSessions.push(sess);
        }
        if (persistSessions) {
          for (const sess of affectedSessions) {
            try {
              const st=await exportFullStorageState(sc,sess.storageState?.sessionStorage);
              if (st) {
                sess.storageState=st;
                await saveSessionState(sess.id,st);
              }
            } catch {}
          }
        }
        const savedTabSessions=new Set();
        for (const row of [...pages.values()]) {
          if (row.context!==sc) continue;
          const targetUrl=row.lastUrl || row.origin;
          recordCrashedPage({
            id:row.id,sessionId:row.sessionId,origin:row.origin,
            profileScope:row.profileScope,url:targetUrl,lastUrl:targetUrl,parent:row.parent,crashedAt:Date.now()
          });
          savedTabSessions.add(row.sessionId);
          evictDeadTab(row.id,row);
        }
        for (const sid of savedTabSessions) {
          await saveTabJournal(sid).catch(()=>{});
        }
        stale.ctx=null;
        if (persistentCtx===sc) persistentCtx=null;
        for (const sess of affectedSessions) {
          if (sess.context===sc) sess.context=null;
        }
        if (stale.browserCdp) {
          const oldCdp=stale.browserCdp;
          stale.browserCdp=null;
          await oldCdp.detach?.().catch(()=>{});
        }
        stale.cdpDownloads.clear();
        stale.activeDownloadItems.clear();
        await sc.close?.().catch(()=>{});
        evicted++;
      } finally {
        stale.evicting=false;
      }
    }
    return evicted;
  }
  async function ensurePersistentContext(profileScope='default',{sessionId=null,entry=null}={}) {
    const slot=getOrCreatePersistentSlot(profileScope);
    if (slot.ctx && !slot.evicting) {
      slot.lastUsedAt=Date.now();
      return {ctx:slot.ctx,slot};
    }
    if (slot.launching) return slot.launching;
    const isIsolatedSession=!slot.isShared && typeof sessionId==='string' && sessionId.length>0 && profileScope==='session:'+sessionId;
    const launchPromise=(async()=>{
      check(!closing,'工作浏览器正在关闭');
      const chromium=getChromium();
      check(typeof chromium?.launchPersistentContext==='function','persistent_unsupported：当前浏览器驱动不支持持久化工作配置');
      await evictIdlePersistentSlots(slot.scopeKey);
      const discovered=await resolveBrowserBinary();
      const profileDir=persistentWorkProfileDir(state(),discovered.family,slot.isShared ? null : slot.scopeKey);
      const freshProfile=!existsSync(profileDir);
      await mkdir(profileDir,{recursive:true});
      let dlDir=slot.dlTmpDir;
      if (!dlDir) {
        const baseTmp=downloadsTempDir || join(state(),'.work-downloads-tmp');
        if (slot.isShared) {
          dlDir=join(baseTmp,`shared-${randomUUID().slice(0,8)}`);
          slot.ownedDlTmpDir=dlDir;
        } else {
          const scopeHash=createHash('sha256').update(slot.scopeKey).digest('hex').slice(0,10);
          dlDir=join(baseTmp,`scope-${scopeHash}-${randomUUID().slice(0,6)}`);
          slot.ownedDlTmpDir=dlDir;
        }
        slot.dlTmpDir=dlDir;
      }
      await mkdir(dlDir,{recursive:true}).catch(()=>{});
      const ctx=await chromium.launchPersistentContext(profileDir,{
        executablePath:discovered.executablePath,
        headless:false,
        chromiumSandbox:true,
        acceptDownloads:true,
        downloadsPath:dlDir,
        timeout:18000,
        viewport:{width:1280,height:800},
        args:['--no-first-run','--no-default-browser-check','--disable-background-mode','--disable-extensions',
          `--window-position=${PERSISTENT_WINDOW_OFFSCREEN},${PERSISTENT_WINDOW_OFFSCREEN}`,'--window-size=1280,880',
          '--disable-backgrounding-occluded-windows','--disable-renderer-backgrounding','--disable-background-timer-throttling',
          '--disable-features=CalculateNativeWinOcclusion']
      });
      if (closing) {await ctx.close().catch(()=>{});throw Error('工作浏览器正在关闭');}
      ctx.setDefaultTimeout?.(10000);
      slot.ownerSessionId=isIsolatedSession ? sessionId : null;
      // B-16: Bind isolated persistent context directly to its owning sessionId so downloads/popups never cross-attribute.
      attachContextEvents(ctx,slot.ownerSessionId,isIsolatedSession ? entry : null,slot);
      const owningBrowser=typeof ctx.browser==='function' ? ctx.browser() : null;
      if (owningBrowser) await attachBrowserCdp(owningBrowser,dlDir,slot).catch(()=>{});
      if (freshProfile && persistSessions) {
        // One-time migration: seed the new isolated profile with the legacy session cookies for that exact session.
        try {
          const legacyKey=slot.ownerSessionId || 'default';
          if (slot.isShared || slot.ownerSessionId) {
            const legacy=await loadSessionState(legacyKey);
            if (Array.isArray(legacy?.cookies) && legacy.cookies.length && typeof ctx.addCookies==='function') await ctx.addCookies(legacy.cookies);
          }
        } catch {}
      }
      slot.ctx=ctx;
      slot.profilePath=profileDir;
      slot.lastUsedAt=Date.now();
      if (slot.scopeKey==='default') {
        persistentCtx=ctx;
        persistentProfilePath=profileDir;
      }
      return {ctx,slot};
    })().finally(()=>{
      slot.launching=null;
      if (slot.scopeKey==='default') persistentLaunching=null;
    });
    slot.launching=launchPromise;
    if (slot.scopeKey==='default') persistentLaunching=launchPromise;
    return launchPromise;
  }
  async function startBrowser() {
    if (browser && browser.isConnected()) return browser;
    if (launching) return launching;
    launching=(async()=>{
      check(!closing,'工作浏览器正在关闭');
      const discovered=await resolveBrowserBinary();
      const chromium=getChromium();
      if (!legacyBrowserSlot.dlTmpDir) {
        legacyBrowserSlot.ownedDlTmpDir=join(state(),'.work-downloads-tmp',randomUUID().slice(0,8));
        legacyBrowserSlot.dlTmpDir=legacyBrowserSlot.ownedDlTmpDir;
      }
      await mkdir(legacyBrowserSlot.dlTmpDir,{recursive:true}).catch(()=>{});
      const launchArgs=[
        ...(headless?['--headless=new']:[]),
        '--no-first-run','--no-default-browser-check','--disable-background-mode','--disable-extensions'
      ];
      const launched=await chromium.launch({
        executablePath:discovered.executablePath,
        headless,
        chromiumSandbox:true,
        downloadsPath:legacyBrowserSlot.dlTmpDir,
        timeout:18000,
        args:launchArgs
      });
      launched.on('disconnected',()=>{
        if (browser===launched) {
          browser=undefined;
          legacyBrowserSlot.browserCdp=null;
          legacyBrowserSlot.cdpDownloads.clear();
          legacyBrowserSlot.activeDownloadItems.clear();
          // Preserve crashed tabs & cached storageState so subsequent reads/watches transparently rehydrate!
          const affectedSessions=new Set();
          if (!closing) {
            for (const row of pages.values()) {
              if (slotForContext(row.context)) continue;
              const targetUrl=row.lastUrl || row.origin;
              recordCrashedPage({
                id:row.id,sessionId:row.sessionId,origin:row.origin,
                url:targetUrl,lastUrl:targetUrl,parent:row.parent,crashedAt:Date.now()
              });
              affectedSessions.add(row.sessionId);
            }
            for (const sess of sessions.values()) {
              if (sess.persistent || slotForContext(sess.context)) continue;
              if (sess.saveTimer) {clearTimeout(sess.saveTimer);sess.saveTimer=null;}
              sess.context=null;
            }
          } else {
            sessions.clear();
          }
          for (const [id,row] of [...pages.entries()]) {
            if (!slotForContext(row.context)) pages.delete(id);
          }
          for (const sid of affectedSessions) void saveTabJournal(sid);
        }
      });
      if (closing) {await launched.close();throw Error('工作浏览器正在关闭');}
      browser=launched;
      await attachBrowserCdp(launched,legacyBrowserSlot.dlTmpDir,legacyBrowserSlot);
      return launched;
    })().finally(()=>{launching=undefined;});
    return launching;
  }
  async function ensureContext(sessionId,args=null) {
    const id=sessionId || 'default';
    syncActiveRunsFromArgs(args,id);
    const rawRunId=typeof args?.run_id==='string' && args.run_id.trim()
      ? args.run_id.trim()
      : (typeof args?._run_id==='string' && args._run_id.trim() ? args._run_id.trim() : null);
    const desiredScope=resolveWorkProfileScope(args,id,defaultProfileScope);
    const hasExplicitScope=Boolean(args && (args.profile_scope!=null || args._profile_scope!=null || args.account_scope!=null || args.session_group!=null));
    let entry=sessions.get(id);
    if (entry?.context && (!hasExplicitScope || entry.profileScope===desiredScope)) {
      const now=Date.now();
      entry.lastUsedAt=now;
      if (rawRunId) {
        entry.runId=rawRunId;
        (entry.activeRunIds ||= new Set()).add(rawRunId);
      }
      const pSlot=entry.persistentSlot || slotForContext(entry.context);
      if (pSlot) {
        pSlot.lastUsedAt=now;
        if (rawRunId) pSlot.activeRunIds.add(rawRunId);
      }
      return entry.context;
    }
    if (entry?.creating && (!hasExplicitScope || entry.profileScope===desiredScope)) return entry.creating;
    const effectiveScope=hasExplicitScope ? desiredScope : (entry?.profileScope || desiredScope);
    if (!entry) {
      entry={id,profileScope:effectiveScope,persistentSlot:null,context:null,storageState:null,creating:null,lastUsedAt:Date.now(),loadedDisk:false,runId:rawRunId,activeRunIds:new Set(rawRunId?[rawRunId]:[])};
      sessions.set(id,entry);
    } else {
      if (rawRunId) {
        entry.runId=rawRunId;
        (entry.activeRunIds ||= new Set()).add(rawRunId);
      }
      if (hasExplicitScope && entry.profileScope!==desiredScope) {
        // Explicit profile_scope override for a new open call: isolate without overwriting another scope's slot.
        entry.profileScope=desiredScope;
        entry.context=null;
        entry.persistentSlot=null;
        entry.persistent=false;
      }
    }
    entry.creating=(async()=>{
      const pSlot=getOrCreatePersistentSlot(entry.profileScope);
      const wantLightIsolation=args?.light_isolation===true || args?.ephemeral===true || args?.isolation==='context';
      let sameOriginReusable=false;
      if (!wantLightIsolation && !hasExplicitScope && persistentMode.reason!=='explicit' && args?.persistent!==true && typeof args?.url==='string') {
        let reqOrigin='';
        try {reqOrigin=new URL(args.url).origin;} catch {}
        if (reqOrigin && reqOrigin!=='null') {
          const hasOtherLiveOnOrigin=[...pages.values()].some(r=>r.sessionId!==id && r.origin===reqOrigin && !r.page?.isClosed?.());
          if (hasOtherLiveOnOrigin && typeof getChromium()?.launch==='function') {
            sameOriginReusable=true;
          }
        }
      }
      let persistentSaturated=false;
      if (!wantLightIsolation && !sameOriginReusable && persistentMode.enabled && !pSlot.ctx && !pSlot.launching && !pSlot.failure && !(pSlot.scopeKey==='default' && persistentFailure)) {
        const liveBefore=[...persistentSlots.values()].filter(s=>s.ctx && !s.evicting);
        if (liveBefore.length>=persistentSlotLimit) {
          await evictIdlePersistentSlots(pSlot.scopeKey);
          const liveAfter=[...persistentSlots.values()].filter(s=>s.ctx && !s.evicting);
          if (liveAfter.length>=persistentSlotLimit && typeof getChromium()?.launch==='function') {
            // Conflict #9: All persistent slots are pinned by active runs/reviews/downloads -> use lightweight newContext() on shared Chromium!
            persistentSaturated=true;
          }
        }
      }
      if (!wantLightIsolation && !sameOriginReusable && !persistentSaturated && persistentMode.enabled && !pSlot.failure && !(pSlot.scopeKey==='default' && persistentFailure)) {
        try {
          const {ctx:pCtx,slot}=await ensurePersistentContext(entry.profileScope,{sessionId:id,entry});
          entry.context=pCtx;
          entry.persistent=true;
          entry.persistentSlot=slot;
          entry.lightIsolation=false;
          entry.lastUsedAt=Date.now();
          if (rawRunId) slot.activeRunIds.add(rawRunId);
          return pCtx;
        } catch (error) {
          if (closing) throw error;
          // Clean fallback to the legacy storageState flow (profile locked by another instance, driver lacks support, ...).
          const reason=String(error?.message || error).slice(0,200);
          pSlot.failure=reason;
          if (pSlot.scopeKey==='default') persistentFailure=reason;
        }
      }
      const b=await startBrowser();
      if (!entry.storageState && !entry.loadedDisk) {
        entry.loadedDisk=true;
        entry.storageState=await loadSessionState(id);
      }
      // Evict oldest empty idle contexts when many chat sessions have accumulated.
      if (sessions.size>16) {
        const activeRuns=resolveKnownActiveRuns();
        const candidates=[...sessions.values()]
          .filter(s=>s.id!==id && s.context && !s.persistent && !slotForContext(s.context) && ![...pages.values()].some(r=>r.sessionId===s.id) && !(s.runId && activeRuns.has(s.runId)))
          .sort((a,b)=>a.lastUsedAt-b.lastUsedAt);
        for (const stale of candidates.slice(0,Math.max(1,sessions.size-16))) {
          try {
            const st=await exportFullStorageState(stale.context,stale.storageState?.sessionStorage);
            if (st) void saveSessionState(stale.id,st);
          } catch {}
          sessions.delete(stale.id);
          void stale.context.close().catch(()=>{});
        }
      }
      const vp=entry.viewport || {width:1280,height:800};
      const pwState=sanitizeStorageStateForPlaywright(entry.storageState);
      const ctx=await b.newContext({
        acceptDownloads:true,
        viewport:{width:vp.width,height:vp.height},
        ...(vp.device_scale_factor?{deviceScaleFactor:vp.device_scale_factor}:{}),
        ...(pwState?{storageState:pwState}:{})
      });
      await installSessionStorageInit(ctx,entry.storageState?.sessionStorage);
      ctx.setDefaultTimeout(10000);
      attachContextEvents(ctx,id,entry);
      if (closing) {await ctx.close();throw Error('工作浏览器正在关闭');}
      entry.context=ctx;
      entry.persistent=false;
      entry.lightIsolation=true;
      entry.isolationReason=wantLightIsolation?'explicit':(sameOriginReusable?'same_origin_reuse':(persistentSaturated?'persistent_slots_pinned':'fallback'));
      entry.lastUsedAt=Date.now();
      return ctx;
    })().finally(()=>{entry.creating=null;});
    return entry.creating;
  }
  function retainView(view) {
    if (view) view.inUse=(view.inUse || 0)+1;
    return ()=>{
      if (!view) return;
      view.inUse=Math.max(0,(view.inUse || 1)-1);
      if (view.inUse===0 && view.disposePending) {
        view.disposePending=false;
        void clearView(view);
      }
    };
  }
  async function trimViews(row,choices=false) {
    const group=[...row.views].filter(([id])=>id.startsWith('c')===choices);
    for (const [id,view] of group.slice(0,-4)) {
      row.views.delete(id);
      await clearView(view);
    }
  }
  async function clearView(view) {
    if(!view || view.disposed) return;
    if((view.inUse || 0)>0) {view.disposePending=true;return;}
    view.disposed=true;
    view.disposePending=false;
    await Promise.allSettled([...view.packs,...[...view.items.values()].flatMap(i=>i.handle?[i.handle]:[])].map(h=>h.dispose()));
  }
  function evictOverflowRequests(row,cap=256) {
    if (!row?.requests || row.requests.size<=cap) return;
    // P2-24: Tiered eviction — completed/responded non-stream requests first, then idle non-stream,
    // then pending non-stream POSTs; NEVER evict active SSE/streaming connections unless >cap streams exist.
    const pass=predicate=>{
      for (const [req,meta] of row.requests) {
        if (predicate(meta)) {
          row.requests.delete(req);
          if (row.requests.size<=cap) return true;
        }
      }
      return row.requests.size<=cap;
    };
    if (pass(meta=>!meta?.isSse && !meta?.isStream && meta?.responseReceived)) return;
    if (pass(meta=>!meta?.isSse && !meta?.isStream && !(meta?.method==='POST' && ['fetch','xhr'].includes(meta?.resourceType)))) return;
    if (pass(meta=>!meta?.isSse && !meta?.isStream)) return;
    for (const req of row.requests.keys()) {
      row.requests.delete(req);
      if (row.requests.size<=cap) break;
    }
  }
  async function newWorkPage(ctx) {
    return ctx.newPage();
  }
  function activeRequestsSummary(row,opts={}) {
    const now=Date.now();
    const watchStartedAt=opts.watchStartedAt ?? null;
    const domQuietMs=opts.domQuietMs ?? null;
    const settleMs=opts.settleMs ?? 2000;
    const sseStaleMs=opts.sseStaleMs ?? 30000;
    const streamStaleMs=opts.sseStaleMs ?? 120000;
    const wsStaleMs=opts.wsStaleMs ?? opts.sseStaleMs ?? 60000;
    const preExistingQuietGate=Math.min(Math.max(250,settleMs),1500);
    const wsQuietGate=Math.max(settleMs,2000);
    let activeRequests=0,activeSse=0,activeStream=0,activeWs=0,activeNonSse=0;
    for (const [req,meta] of row.requests) {
      const openedAt=meta.openedAt ?? meta.at;
      const isStreaming=Boolean(meta.isSse || meta.isStream);
      const pendingPost=Boolean(!meta.responseReceived && meta.method==='POST' && ['fetch','xhr'].includes(meta.resourceType));
      if (!isStreaming && !pendingPost && now-meta.at>60000) {
        row.requests.delete(req);
        continue;
      }
      if ((isStreaming || pendingPost) && now-openedAt>1800000) {
        row.requests.delete(req);
        continue;
      }
      activeRequests++;
      if (meta.isSse) {
        const preExisting=watchStartedAt!=null && openedAt<watchStartedAt-500;
        const stalePreExisting=preExisting && (domQuietMs==null || domQuietMs>=preExistingQuietGate);
        const staleIdle=domQuietMs!=null && domQuietMs>=sseStaleMs && (now-openedAt)>=sseStaleMs;
        if (!stalePreExisting && !staleIdle) activeSse++;
      } else if (meta.isStream) {
        const preExisting=watchStartedAt!=null && openedAt<watchStartedAt-500;
        const stalePreExisting=preExisting && (domQuietMs==null || domQuietMs>=preExistingQuietGate);
        const staleIdle=domQuietMs!=null && domQuietMs>=streamStaleMs && (now-openedAt)>=streamStaleMs;
        if (!stalePreExisting && !staleIdle) activeStream++;
      } else if (pendingPost && watchStartedAt!=null && openedAt>=watchStartedAt-5000 && (now-openedAt)<streamStaleMs) {
        activeStream++;
        activeNonSse++;
      } else {
        activeNonSse++;
      }
    }
    evictOverflowRequests(row,256);
    if (row.websockets) {
      for (const [ws,wm] of row.websockets) {
        if (ws?.isClosed?.()) {
          row.websockets.delete(ws);
          continue;
        }
        const openedDuringWatch=watchStartedAt!=null && wm.openedAt>=watchStartedAt-500;
        const activityDuringWatch=watchStartedAt!=null && wm.lastActivityAt>=watchStartedAt-5000;
        const awaitingReply=wm.lastSentAt!=null &&
          (watchStartedAt==null || wm.lastSentAt>=watchStartedAt-5000) &&
          (wm.lastRecvAt==null || wm.lastRecvAt<wm.lastSentAt) &&
          (now-wm.lastSentAt)<wsStaleMs;
        const recentlyActive=(openedDuringWatch || activityDuringWatch) && (now-wm.lastActivityAt)<wsQuietGate;
        const freshOpenWaiting=openedDuringWatch && wm.framesRecv===0 && (now-wm.openedAt)<wsStaleMs;
        if (awaitingReply || recentlyActive || freshOpenWaiting) activeWs++;
      }
    }
    return {activeRequests,activeSse,activeStream,activeWs,activeNonSse};
  }
  function resolveDialogPolicy(stepObj,batchArgs) {
    const rawPolicy=stepObj?.dialog_action!==undefined ? stepObj.dialog_action : batchArgs?.dialog_action;
    const rawPrompt=stepObj?.prompt_text!==undefined ? stepObj.prompt_text : batchArgs?.prompt_text;
    const rawTimeout=stepObj?.dialog_timeout_ms!==undefined ? stepObj.dialog_timeout_ms : batchArgs?.dialog_timeout_ms;
    if (rawPolicy===undefined && rawPrompt===undefined) {
      return {action:'dismiss',prompt_text:undefined,explicit:false};
    }
    let action;
    let promptText=rawPrompt;
    let timeoutMs=rawTimeout;
    if (typeof rawPolicy==='string') {
      action=rawPolicy.trim().toLowerCase();
    } else if (rawPolicy && typeof rawPolicy==='object' && !Array.isArray(rawPolicy)) {
      action=typeof rawPolicy.action==='string'?rawPolicy.action.trim().toLowerCase():undefined;
      if (rawPolicy.prompt_text!==undefined) promptText=rawPolicy.prompt_text;
      if (rawPolicy.timeout_ms!==undefined) timeoutMs=rawPolicy.timeout_ms;
    } else if (rawPolicy!==undefined) {
      throw Error('dialog_action 需为 accept、dismiss 或 pause');
    }
    if (promptText!==undefined) {
      check(typeof promptText==='string' && promptText.length<=1000,'prompt_text 需为不超过 1000 字的字符串');
    }
    if (timeoutMs!==undefined) {
      check(Number.isFinite(Number(timeoutMs)) && Number(timeoutMs)>=200 && Number(timeoutMs)<=300000,'dialog_timeout_ms 范围为 200 至 300000 毫秒');
      timeoutMs=Math.round(Number(timeoutMs));
    }
    if (!action) {
      action=promptText!==undefined?'accept':'dismiss';
    }
    check(action==='accept' || action==='dismiss' || action==='pause','dialog_action 仅支持 accept、dismiss 或 pause');
    return {action,prompt_text:promptText,timeout_ms:timeoutMs,explicit:true};
  }
  function pushDiagEvent(bucket,item,cap=50) {
    if (!Array.isArray(bucket)) return;
    bucket.push(item);
    if (bucket.length>cap) bucket.shift();
  }
  function clearPendingDialog(row,{dismiss=false}={}) {
    const pd=row?.pendingDialog;
    if (!pd) return;
    if (pd.timer) {clearTimeout(pd.timer);pd.timer=null;}
    row.pendingDialog=null;
    if (!pd.resolved) {
      pd.resolved=true;
      if (dismiss) void pd.dialog?.dismiss?.().catch(()=>{});
    }
  }
  const frameStates=new WeakMap();
  function frameState(frame) {
    if (!frameStates.has(frame)) frameStates.set(frame,{id:'wf-'+randomUUID(),generation:0});
    return frameStates.get(frame);
  }
  function documentId(frame) {
    const state=frameState(frame);
    return state.id+'.'+state.generation;
  }
  function observedDocument(frame,rootId,expectedId) {
    check(expectedId===documentId(frame),'frame_changed：观察期间文档已更换');
    const state=frameState(frame);
    if (rootId!=null && state.root!=null && rootId!==state.root) state.generation++;
    state.root=rootId;
    return documentId(frame);
  }
  function frameIdentity(frame) {
    return {frame_id:frameState(frame).id,document_id:documentId(frame)};
  }
  function attachPageEvents(row,page) {
    page.on('framenavigated',frame=>{
      if (row.page===page) {
        frameState(frame).generation++;
        frameState(frame).root=undefined;
        row.permittedCache?.delete?.(frame);
        if (frame===page.mainFrame()) {
          row.permittedCache=new WeakMap();
          row.closedShadowCheckedUrl=null;
          row.hasClosedShadow=false;
          const nextUrl=frame.url();
          if (/^https?:\/\//i.test(nextUrl)) {
            row.lastUrl=nextUrl;
            scheduleTabJournalSave(row.sessionId);
            scheduleSessionStateSave(row.sessionId);
          }
        }
      }
    });
    page.on('load',()=>{
      if (row.page===page) {
        row.permittedCache=new WeakMap();
        scheduleSessionStateSave(row.sessionId);
      }
    });
    page.on('console',msg=>{
      if (row.page!==page) return;
      try {
        const rawType=String(msg?.type?.() || '').toLowerCase();
        const levelMap={error:'error',assert:'error',warning:'warn',warn:'warn',log:'log',info:'info',debug:'debug',trace:'debug',dir:'log',table:'log'};
        const level=levelMap[rawType];
        if (!level) return;
        const loc=typeof msg.location==='function'?msg.location():null;
        const safeLocUrl=loc?.url?sanitizeDiagUrl(loc.url):undefined;
        const isDev=isSafeLoopbackUrl(row.lastUrl || row.origin);
        pushDiagEvent(row.diagnostics?.console,{
          kind:'console',level,
          message:sanitizeDiagText(msg?.text?.(),{loopback:isDev}),
          ...(safeLocUrl?{url:safeLocUrl}:{}),
          ...(Number.isInteger(loc?.lineNumber)?{line:loc.lineNumber}:{}),
          ts:Date.now()
        },100);
      } catch {}
    });
    page.on('pageerror',err=>{
      if (row.page!==page) return;
      try {
        const isDev=isSafeLoopbackUrl(row.lastUrl || row.origin);
        let stackText;
        if (typeof err?.stack==='string' && err.stack.trim()) {
          const lines=err.stack.replace(/\r\n?/g,'\n').split('\n');
          const frameLines=[];
          let frameCount=0;
          for (const line of lines) {
            if (/^\s*at\s+/i.test(line) || /@https?:\/\//i.test(line)) {
              if (frameCount>=12) break;
              frameCount++;
            }
            frameLines.push(line);
            if (frameLines.length>=16) break;
          }
          stackText=sanitizeDiagText(frameLines.join('\n'),{maxLen:2000});
        }
        pushDiagEvent(row.diagnostics?.pageerrors,{
          kind:'pageerror',
          name:String(err?.name || 'Error').slice(0,80),
          message:sanitizeDiagText(err?.message || String(err),{loopback:isDev}),
          ...(stackText?{stack:stackText}:{}),
          ts:Date.now()
        });
      } catch {}
    });
    page.on('websocket',ws=>{
      if (row.page!==page) return;
      if (!row.websockets) row.websockets=new Map();
      const now=Date.now();
      const wm={url:String(ws?.url?.() || ''),openedAt:now,lastSentAt:null,lastRecvAt:null,lastActivityAt:now,framesSent:0,framesRecv:0};
      row.websockets.set(ws,wm);
      if (row.websockets.size>32) {
        const oldest=row.websockets.keys().next().value;
        row.websockets.delete(oldest);
      }
      ws?.on?.('framesent',()=>{
        const t=Date.now();
        wm.lastSentAt=t;wm.lastActivityAt=t;wm.framesSent++;
      });
      ws?.on?.('framereceived',()=>{
        const t=Date.now();
        wm.lastRecvAt=t;wm.lastActivityAt=t;wm.framesRecv++;
      });
      ws?.on?.('close',()=>row.websockets.delete(ws));
      ws?.on?.('socketerror',errMsg=>{
        row.websockets.delete(ws);
        pushDiagEvent(row.diagnostics?.ws_errors,{
          kind:'ws_error',
          url:sanitizeDiagUrl(wm.url),
          error:sanitizeDiagText(errMsg || 'websocket_error'),
          ts:Date.now()
        });
      });
    });
    page.on('request',request=>{
      if (row.page!==page) return;
      const now=Date.now();
      row.requests.set(request,{
        at:now,openedAt:now,isSse:false,isStream:false,sseAt:null,responseReceived:false,
        method:String(request.method?.() || 'GET').toUpperCase(),
        resourceType:String(request.resourceType?.() || '')
      });
      if (row.requests.size>256) evictOverflowRequests(row,256);
      const watch=row.downloadWatch;
      if (watch) {
        const url=request.url();
        watch.started.set(url,(watch.started.get(url) || 0)+1);
        const previous=request.redirectedFrom();
        if(request.isNavigationRequest() && !previous) watch.navigations.add(url);
        if(previous && (watch.href===previous.url() || watch.redirects.has(previous.url()) ||
           !watch.href && previous.isNavigationRequest() && watch.started.has(previous.url()))) watch.redirects.add(url);
        if(previous && watch.earlier.has(previous.url())) watch.earlier.add(url);
      }
    });
    page.on('response',response=>{
      if (row.page!==page) return;
      try{
        const req=response.request();
        const hdrs=response.headers?.() || {};
        const ct=String(hdrs['content-type'] || '').toLowerCase();
        const te=String(hdrs['transfer-encoding'] || '').toLowerCase();
        const hasCl=hdrs['content-length']!=null && hdrs['content-length']!=='';
        const status=typeof response.status==='function'?response.status():200;
        const meta=row.requests.get(req);
        if (meta) {
          meta.responseReceived=true;
          if (ct.includes('text/event-stream') || ct.includes('ndjson') || ct.includes('jsonl') || ct.includes('stream+json')) {
            meta.isSse=true;
            meta.sseAt=Date.now();
          } else if (te.includes('chunked') && !hasCl && status>=200 && status<300 && ['fetch','xhr'].includes(meta.resourceType) && !ct.includes('octet-stream')) {
            meta.isStream=true;
            meta.streamAt=Date.now();
          }
        }
        if (hdrs['set-cookie']) scheduleSessionStateSave(row.sessionId);
        const address=new URL(response.url());
        if(['http:','https:'].includes(address.protocol)){
          const respRec={
            url:response.url(),
            safeUrl:address.origin+address.pathname,
            method:String(req.method?.() || 'GET').toUpperCase(),
            resource:req.resourceType?.() || '',
            status:response.status(),
            ts:Date.now()
          };
          if (row.recentResponses) {
            row.recentResponses.push(respRec);
            if (row.recentResponses.length>60) row.recentResponses.shift();
          }
          if (row.responseWaiters?.size) {
            for (const fn of [...row.responseWaiters]) {try {fn(respRec,response);} catch {}}
          }
          if(row.network.length>=120)row.network.shift();
          row.network.push({
            ...(address.origin!==row.origin?{origin:address.origin}:{}),
            path:address.pathname.split('/').map(s=>s.length>40?'…':s).join('/').slice(0,240),
            method:req.method(),resource:req.resourceType(),status:response.status()
          });
          if (response.status()>=400) {
            const httpErr={
              kind:'http_error',
              status:response.status(),
              method:String(req.method?.() || 'GET').toUpperCase(),
              resource:String(req.resourceType?.() || ''),
              url:sanitizeDiagUrl(response.url()),
              ts:Date.now()
            };
            pushDiagEvent(row.diagnostics?.http_errors,httpErr);
            const isTextLike=!ct || /(?:json|text\/|xml|javascript|ecmascript|graphql|problem\+|x-www-form-urlencoded)/i.test(ct);
            const clNum=hasCl?Number(hdrs['content-length']):NaN;
            if (isTextLike && typeof response.text==='function' && !(Number.isFinite(clNum) && clNum>65536)) {
              const bodyPromise=Promise.resolve().then(()=>response.text()).then(rawBody=>{
                if (typeof rawBody==='string' && rawBody.length>0) {
                  httpErr.body_preview=sanitizeDiagText(rawBody.slice(0,8192),{maxLen:8192});
                }
              }).catch(()=>{});
              if (row.pendingDiagBodies) {
                row.pendingDiagBodies.add(bodyPromise);
                void bodyPromise.finally(()=>row.pendingDiagBodies.delete(bodyPromise));
              }
            }
          }
        }
      }catch{}
      const watch=row.downloadWatch,url=response.url();
      if(!watch || response.status()<300 || response.status()>=400 || watch.earlier.has(url) ||
          url!==watch.href && !watch.redirects.has(url) && (watch.href || !response.request().isNavigationRequest() || !watch.started.has(url))) return;
      const destination=response.headers().location;
      if(destination) {try {watch.redirects.add(new URL(destination,url).href);} catch {}}
    });
    const notifyNetIdle=()=>{
      if (row.networkIdleHooks?.size && activeRequestsSummary(row).activeNonSse===0) {
        for (const fn of [...row.networkIdleHooks]) {try {fn();} catch {}}
      }
    };
    page.on('requestfinished',request=>{if (row.page===page) {row.requests.delete(request);notifyNetIdle();}});
    page.on('requestfailed',request=>{
      if (row.page!==page) return;
      row.requests.delete(request);
      notifyNetIdle();
      try {
        const address=new URL(request.url());
        if(['http:','https:'].includes(address.protocol)){
          const errText=sanitizeDiagText(request.failure()?.errorText || 'request_failed').slice(0,120);
          if(row.network.length>=120)row.network.shift();
          row.network.push({
            ...(address.origin!==row.origin?{origin:address.origin}:{}),
            path:address.pathname.split('/').map(s=>s.length>40?'…':s).join('/').slice(0,240),
            method:request.method(),resource:request.resourceType(),status:0,
            error:errText
          });
          pushDiagEvent(row.diagnostics?.http_errors,{
            kind:'http_error',
            status:0,
            method:String(request.method?.() || 'GET').toUpperCase(),
            resource:String(request.resourceType?.() || ''),
            url:sanitizeDiagUrl(request.url()),
            error:errText,
            ts:Date.now()
          });
        }
      } catch {}
    });
    page.on('dialog',dialog=>{
      if (row.page!==page) return;
      const policy=row.activeDialogPolicy || {action:'dismiss',prompt_text:undefined,explicit:false};
      const dtype=String(dialog.type?.() || 'dialog');
      const message=String(dialog.message?.() || '').slice(0,500);
      const defVal=typeof dialog.defaultValue==='function'?String(dialog.defaultValue() || '').slice(0,200):'';
      if (policy.action==='pause') {
        clearPendingDialog(row,{dismiss:true});
        const dialogId=randomUUID().slice(0,12);
        const timeoutMs=policy.timeout_ms ?? 60000;
        const pendingObj={
          id:dialogId,dialog,type:dtype,message,default_value:defVal,
          created_at:Date.now(),timeout_ms:timeoutMs,resolved:false,timer:null,actionPromise:null
        };
        pendingObj.timer=setTimeout(()=>{
          if (!pendingObj.resolved) {
            pendingObj.resolved=true;
            if (row.pendingDialog===pendingObj) row.pendingDialog=null;
            void dialog.dismiss().catch(()=>{});
          }
        },timeoutMs);
        pendingObj.timer.unref?.();
        row.pendingDialog=pendingObj;
        const pauseRec={
          id:dialogId,type:dtype,kind:'dialog',message,
          ...(defVal?{default_value:defVal}:{}),
          action:'paused',explicit:true,timeout_ms:timeoutMs,ts:Date.now()
        };
        if (row.network.length>=120) row.network.shift();
        row.network.push(pauseRec);
        if (Array.isArray(row.activeDialogEvents)) row.activeDialogEvents.push(pauseRec);
        if (Array.isArray(row.stepDialogEvents)) row.stepDialogEvents.push(pauseRec);
        row.onDialogPaused?.({
          id:dialogId,type:dtype,message,default_value:defVal,timeout_ms:timeoutMs
        });
        return;
      }
      const accept=policy.action==='accept';
      const usedPrompt=accept && dtype==='prompt' && policy.prompt_text!==undefined ? policy.prompt_text : undefined;
      const rec={
        type:dtype,
        kind:'dialog',
        message,
        ...(defVal?{default_value:defVal}:{}),
        action:accept?'accept':'dismiss',
        ...(usedPrompt!==undefined?{prompt_text:usedPrompt}:{}),
        explicit:Boolean(policy.explicit),
        ts:Date.now()
      };
      if (row.network.length>=120) row.network.shift();
      row.network.push(rec);
      if (Array.isArray(row.activeDialogEvents)) row.activeDialogEvents.push(rec);
      if (Array.isArray(row.stepDialogEvents)) row.stepDialogEvents.push(rec);
      void Promise.resolve().then(()=>{
        if (accept) {
          return usedPrompt!==undefined ? dialog.accept(usedPrompt) : dialog.accept();
        }
        return dialog.dismiss();
      }).catch(()=>{});
    });
    page.on('download',download=>{if (row.page===page) void receiveDownload(row,download);});
    page.on('crash',()=>{
      if (row.page!==page) return;
      clearPendingDialog(row,{dismiss:false});
      if (row.emulationCdp) {const es=row.emulationCdp;row.emulationCdp=null;void es.detach?.().catch(()=>{});}
      let lastUrl=row.lastUrl;
      if (!lastUrl) {
        try {
          const u=page.url();
          if (/^https?:\/\//i.test(u)) lastUrl=u;
        } catch {}
      }
      const targetUrl=lastUrl || row.origin;
      if (!row.isCdpAttached) {
        recordCrashedPage({
          id:row.id,origin:row.origin,sessionId:row.sessionId,
          url:targetUrl,lastUrl:targetUrl,parent:row.parent,crashedAt:Date.now()
        });
      }
      pages.delete(row.id);
      if (row.cdpSession) {const s=row.cdpSession;row.cdpSession=null;void s.detach?.().catch(()=>{});}
      for (const v of row.views.values()) void clearView(v);
      row.views.clear();
      row.requests.clear();
      row.websockets?.clear();
      void saveTabJournal(row.sessionId);
    });
    page.on('close',()=>{
      if (row.page!==page) return;
      clearPendingDialog(row,{dismiss:false});
      if (row.emulationCdp) {const es=row.emulationCdp;row.emulationCdp=null;void es.detach?.().catch(()=>{});}
      pages.delete(row.id);
      if (row.cdpSession) {const s=row.cdpSession;row.cdpSession=null;void s.detach?.().catch(()=>{});}
      for(const v of row.views.values()) void clearView(v);
      row.views.clear();
      row.requests.clear();
      row.websockets?.clear();
      if (!row.explicitClose && !closing && !row.isCdpAttached) {
        const targetUrl=row.lastUrl || row.origin;
        recordCrashedPage({
          id:row.id,origin:row.origin,sessionId:row.sessionId,
          url:targetUrl,lastUrl:targetUrl,parent:row.parent,crashedAt:Date.now()
        });
      } else {
        crashedPages.delete(row.id);
      }
      void saveTabJournal(row.sessionId);
    });
    page.on('popup',popup=>{
      if (row.page!==page) return;
      popup.on('download',()=>{popupHasDownload.add(popup);});
      const isBlankUrl=u=>!u || u==='about:blank';
      const settlePopup=(async()=>{
        try {
          await popup.waitForLoadState('domcontentloaded',{timeout:15000});
        } catch(loadErr) {
          // Give slow OAuth/SSO or heavy target="_blank" popups grace: if an http(s) URL is already committed, validate & keep it instead of killing.
          const curUrl=String(popup.url?.() || '');
          if (!/^https?:\/\//i.test(curUrl)) throw loadErr;
        }
        // P1-47: window.open('') lands on about:blank immediately while opener JS assigns popup.location asynchronously;
        // wait gracefully for navigation off about:blank instead of killing the popup immediately!
        let popUrl=String(popup.url?.() || '');
        if (isBlankUrl(popUrl) && !popupHasDownload.has(popup) && !popup.isClosed?.()) {
          const graceUntil=Date.now()+3500;
          await new Promise(resolve=>{
            let settled=false,pollTimer=null,graceTimer=null;
            const finish=()=>{
              if (settled) return;
              settled=true;
              clearInterval(pollTimer);
              clearTimeout(graceTimer);
              popup.off?.('framenavigated',onNav);
              popup.off?.('close',finish);
              popup.off?.('download',finish);
              resolve();
            };
            const checkNow=()=>{
              if (popupHasDownload.has(popup) || popup.isClosed?.()) {finish();return;}
              const cur=String(popup.url?.() || '');
              if (!isBlankUrl(cur)) finish();
            };
            const onNav=fr=>{
              if (!fr || fr===popup.mainFrame?.()) checkNow();
            };
            popup.on?.('framenavigated',onNav);
            popup.once?.('close',finish);
            popup.once?.('download',finish);
            pollTimer=setInterval(checkNow,35);
            pollTimer.unref?.();
            graceTimer=setTimeout(finish,Math.max(50,graceUntil-Date.now()));
            graceTimer.unref?.();
            checkNow();
          });
          popUrl=String(popup.url?.() || '');
          if (popupHasDownload.has(popup) || popup.isClosed?.()) return null;
          if (/^https?:\/\//i.test(popUrl)) {
            await popup.waitForLoadState?.('domcontentloaded',{timeout:8000}).catch(()=>{});
            popUrl=String(popup.url?.() || '');
          }
        }
        if (popupHasDownload.has(popup) || popup.isClosed?.()) return null;
        const loginPopup=isLoginUrl(popUrl);
        let u;
        if (loginPopup) {
          u=safeBusinessUrl(popUrl,{allowLoginPath:true});
          const blocked=await readBlockedOrigins();
          check(!blocked.has(u.origin.toLowerCase()),'site_disabled：该业务来源已被本地禁用');
        } else {
          u=await allowed(popUrl,true,{allowLoginPath:true});
        }
        const childRow=await track(popup,u.origin,row.id,row.sessionId,row.context);
        childRow.lastUrl=popUrl;
        childRow.isLoginPopup=loginPopup;
        let title='';
        try {title=(await popup.title()).slice(0,180);} catch {}
        const rec={tab_id:childRow.id,url:popUrl,origin:u.origin,title,is_login:loginPopup,row:childRow};
        if (Array.isArray(row.activePopupEvents)) row.activePopupEvents.push(rec);
        return rec;
      })().catch(async()=>{
        if (!popupHasDownload.has(popup) && !popup.isClosed?.()) {
          await popup.close().catch(()=>{});
        }
        return null;
      });
      row.pendingPopups.add(settlePopup);
      void settlePopup.finally(()=>row.pendingPopups.delete(settlePopup));
    });
  }
  async function track(page,origin,parent=null,sessionId='default',ctx=null,fixedId=null) {
    const id=fixedId ?? await pageId(origin,pages);
    const resolvedCtx=ctx || page.context();
    const row={
      id,page,origin,lastUrl:origin,parent,sessionId,
      profileScope:sessions.get(sessionId)?.profileScope || resolveWorkProfileScope(null,sessionId,defaultProfileScope),
      context:resolvedCtx,
      views:new Map(),viewSeq:0,lastControlsHash:null,lastViewId:null,lastSnapUrl:null,lastSnapAt:0,lastSnapAccessMode:null,
      lastSnapScope:'',lastSnapViewportOnly:false,lastSnapControls:null,lastMainTextHash:null,lastTextOffset:null,
      lastFrameHashes:new WeakMap(),
      diffAnchorViews:null,diffAnchorUrl:null,diffAnchorScope:null,diffAnchorViewportOnly:false,
      diffSlotRemoved:new Set(),diffSlotMeta:new Map(),diffSlotValidSince:new Map(),
      permittedCache:new WeakMap(),
      cdpSession:null,emulationCdp:null,viewport:null,cdpBindingReady:false,hasClosedShadow:false,closedShadowCheckedUrl:null,
      isCdpAttached:false,cdpAttachmentId:null,
      downloads:[],requests:new Map(),websockets:new Map(),
      diagnostics:{console:[],pageerrors:[],http_errors:[],ws_errors:[]},
      pendingDiagBodies:new Set(),
      recentResponses:[],responseWaiters:new Set(),downloadHooks:new Set(),networkIdleHooks:new Set(),
      network:[],downloadEvents:0,settleStarts:new Map(),
      pendingPopups:new Set(),activePopupEvents:null,isLoginPopup:false,
      activeDialogPolicy:null,activeDialogEvents:null,stepDialogEvents:null,
      pendingDialog:null,onDialogPaused:null,explicitClose:false
    };
    pages.set(id,row);
    const trackedSlot=slotForContext(resolvedCtx);
    if (trackedSlot) trackedSlot.lastUsedAt=Date.now();
    attachPageEvents(row,page);
    void saveTabJournal(sessionId);
    return row;
  }
  async function receiveDownload(row,download,contextSlot=null) {
    if(seenDownloads.has(download)) return;
    seenDownloads.add(download);
    // Ephemeral and persistent contexts can share the same profile name.
    const dlSlot=contextSlot || slotForContext(row.context) || legacyBrowserSlot;
    const slotDlTmpDir=dlSlot.dlTmpDir;
    const ordinal=++row.downloadEvents;
    if (row.downloadHooks?.size) {
      for (const fn of [...row.downloadHooks]) {try {fn(ordinal);} catch {}}
    }
    const rawFilename=download.suggestedFilename();
    const filename=basename(rawFilename).replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').replace(/[. ]+$/,'') || 'download';
    const startedAt=Date.now();
    const url=download.url();
    const item={id:randomUUID(),filename,url,status:'downloading',bytes_done:0,bytes_total:null,speed_bps:0,started_at:startedAt,updated_at:startedAt};
    const meta={startedAt,completedAt:null,rawFilename,cdpGuid:null,tempPath:typeof download.tempPath==='string'?download.tempPath:null};
    downloadMeta.set(item,meta);
    dlSlot.activeDownloadItems.add(item);
    // Bidirectional binding to per-slot CDP download telemetry (strictly isolated per browser slot).
    for (const [guid,rec] of dlSlot.cdpDownloads) {
      if (!rec.item && tryBindCdpRecord(guid,rec,dlSlot)===item) break;
    }
    const watch=row.downloadWatch;
    if (watch && ordinal>watch.before && Date.now()<=watch.until && (!watch.filename || watch.filename===filename)) {
      if (watch.earlier.has(url) || (watch.started.get(url) || 0)>1) watch.ambiguous=true;
      else if (watch.href===url || watch.redirects.has(url) || !watch.href && (watch.started.has(url) ||
               url.startsWith('blob:'+watch.origin+'/') || url.startsWith('data:'))) watch.items.push(item);
      else if (!watch.exactLinkOnly && !watch.earlierNavigation && (!watch.downloadLink || watch.htmlFilename===filename || !watch.htmlFilename) &&
               watch.navigations.size<=1 &&
               (!watch.href || !watch.navigations.size || watch.navigations.has(watch.href)) &&
               /^https?:\/\//i.test(url) && download.page()===row.page) {
        watch.items.push(item);
        watch.timeMatched=true;
      }
      if(watch.items.includes(item)) watch.settleAt=watch.timeMatched || !watch.href && !watch.filename?
        Math.min(watch.until,Date.now()+600):Date.now()+260;
      if(watch.items.length>1) watch.ambiguous=true;
    }
    if(row.downloads.length>=100) {
      const oldest=row.downloads.findIndex(d=>d.status!=='downloading');
      if(oldest>=0) row.downloads.splice(oldest,1);
    }
    row.downloads.push(item);
    let destPath=null;
    let diskProbeBusy=false;
    const probeDiskProgress=async()=>{
      if (diskProbeBusy || item.status!=='downloading') return;
      diskProbeBusy=true;
      try {
        let observedSize=0;
        const candidates=[];
        if (meta.tempPath) candidates.push(meta.tempPath);
        if (meta.cdpGuid && slotDlTmpDir) {
          candidates.push(join(slotDlTmpDir,meta.cdpGuid));
          candidates.push(join(slotDlTmpDir,meta.cdpGuid+'.crdownload'));
        }
        if (destPath) candidates.push(destPath);
        for (const cand of candidates) {
          const info=await stat(cand).catch(()=>null);
          if (info?.isFile() && info.size>observedSize) observedSize=info.size;
        }
        if (observedSize<=item.bytes_done && slotDlTmpDir) {
          const names=await readdir(slotDlTmpDir).catch(()=>[]);
          const otherGuids=new Set();
          const otherNames=new Set();
          for (const other of dlSlot.activeDownloadItems) {
            if (other===item) continue;
            const om=downloadMeta.get(other);
            if (om?.cdpGuid) {
              otherGuids.add(om.cdpGuid);
              otherGuids.add(om.cdpGuid+'.crdownload');
            }
            if (other.filename) {
              otherNames.add(other.filename.toLowerCase());
              otherNames.add((other.filename+'.crdownload').toLowerCase());
            }
            if (om?.rawFilename) {
              otherNames.add(om.rawFilename.toLowerCase());
              otherNames.add((om.rawFilename+'.crdownload').toLowerCase());
            }
          }
          const fnLower=filename.toLowerCase();
          const rawLower=String(meta.rawFilename || '').toLowerCase();
          const tempBase=meta.tempPath ? basename(meta.tempPath).toLowerCase() : '';
          const extLower=extname(fnLower);
          const stemLower=extLower ? fnLower.slice(0,-extLower.length) : fnLower;
          const matchesOwnFile=name=>{
            if (otherGuids.has(name)) return false;
            if (meta.cdpGuid && (name===meta.cdpGuid || name===meta.cdpGuid+'.crdownload')) return true;
            const lower=name.toLowerCase();
            if (tempBase && (lower===tempBase || lower===tempBase+'.crdownload')) return true;
            const stripped=lower.endsWith('.crdownload') ? lower.slice(0,-'.crdownload'.length) : lower;
            if (stripped===fnLower || (rawLower && stripped===rawLower)) return true;
            // Match Chromium auto-deduped names like "report (1).csv.crdownload" when not owned by another active download.
            if (!otherNames.has(lower) && stemLower && stripped.startsWith(stemLower+' (') && stripped.endsWith(extLower)) {
              const mid=stripped.slice(stemLower.length+2,extLower?-extLower.length:undefined);
              if (/^\d+\)$/.test(mid)) return true;
            }
            // P2-24: NEVER match unrelated generic .crdownload files while multiple downloads are active!
            return dlSlot.activeDownloadItems.size===1 && !otherNames.has(lower);
          };
          for (const name of names) {
            if (!matchesOwnFile(name)) continue;
            const full=join(slotDlTmpDir,name);
            const info=await stat(full).catch(()=>null);
            if (!info?.isFile() || info.mtimeMs<startedAt-5000) continue;
            if (info.size>observedSize) observedSize=info.size;
          }
        }
        if (observedSize>(item.bytes_done || 0) && item.status==='downloading') {
          const now=Date.now();
          const dt=Math.max(0.05,(now-startedAt)/1000);
          item.bytes_done=observedSize;
          item.speed_bps=Math.round(observedSize/dt);
          item.updated_at=now;
        }
      } finally {
        diskProbeBusy=false;
      }
    };
    const diskProbeTimer=setInterval(()=>void probeDiskProgress(),600);
    diskProbeTimer.unref?.();
    try {
      const location=await (downloadsLocation??=locateWorkDownloads(configuredDownloads));
      const dir=join(location.path,'GeminiOffice',item.id);
      await mkdir(dir,{recursive:true});
      const path=join(dir,/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(filename)?'_'+filename:filename);
      destPath=path;
      await download.saveAs(path);
      const size=(await stat(path)).size;
      const largeFile=size>50*1024*1024;
      let sha256=null,preview=null;
      if (!largeFile) {
        const hash=createHash('sha256');
        for await(const chunk of createReadStream(path)) hash.update(chunk);
        sha256=hash.digest('hex');
        preview=await previewDownloadedTable(path,size);
      }
      const completedAt=Date.now();
      const dt=Math.max(0.05,(completedAt-startedAt)/1000);
      const source=location.alias?'downloads:GeminiOffice/'+item.id+'/'+basename(path):undefined;
      Object.assign(item,{
        status:'completed',path,...(source?{source}:{}),
        bytes:size,bytes_done:size,bytes_total:size,speed_bps:Math.round(size/dt),updated_at:completedAt,
        sha256,...(largeFile?{large_file:true}:{}),...(preview?{preview}:{})
      });
      meta.completedAt=completedAt;
    } catch(error) {
      const failedAt=Date.now();
      Object.assign(item,{status:'failed',error:error.message,updated_at:failedAt});
      meta.completedAt=failedAt;
    } finally {
      clearInterval(diskProbeTimer);
      dlSlot.activeDownloadItems.delete(item);
    }
  }
  function evictDeadTab(id,row) {
    if (!row) return;
    if (pages.get(id)===row) pages.delete(id);
    if (row.cdpSession) {const s=row.cdpSession;row.cdpSession=null;void s.detach?.().catch(()=>{});}
    for (const v of row.views.values()) void clearView(v);
    row.views.clear();
    row.requests.clear();
    row.websockets?.clear();
  }
  async function rehydrateTab(id,sessionId='default') {
    const inflight=rehydratingTabs.get(id);
    if (inflight) {
      check(inflight.sessionId===sessionId,'page_session_mismatch：该工作页属于其他会话，不能跨会话访问');
      return await inflight.promise;
    }
    pruneCrashedPages();
    const crashed=crashedPages.get(id);
    if (!crashed) return null;
    check(crashed.sessionId===sessionId,'page_session_mismatch：该工作页属于其他会话，不能跨会话访问');
    const targetUrl=crashed.url || crashed.lastUrl || crashed.origin;
    const safeUrl=safeBusinessUrl(targetUrl,{allowLoginPath:true});
    const job=(async()=>{
      const ctx=await ensureContext(sessionId,crashed.profileScope ? {profile_scope:crashed.profileScope} : null);
      const page=await newWorkPage(ctx);
      const dismissBootDialog=d=>{void d.dismiss?.().catch(()=>{});};
      page.on?.('dialog',dismissBootDialog);
      let committed=false;
      try {
        await page.goto(safeUrl.href,{waitUntil:'domcontentloaded',timeout:18000});
        check(!closing && !page.isClosed?.(),'工作浏览器正在关闭');
        page.off?.('dialog',dismissBootDialog);
        const row=await track(page,crashed.origin,crashed.parent,sessionId,ctx,id);
        crashedPages.delete(id);
        row.lastUrl=page.url();
        committed=true;
        void saveTabJournal(sessionId);
        return {row,rehydrated:true,previous_url:targetUrl,current_url:page.url()};
      } finally {
        page.off?.('dialog',dismissBootDialog);
        if (!committed) await page.close?.().catch(()=>{});
      }
    })();
    rehydratingTabs.set(id,{sessionId,promise:job});
    try {return await job;}
    finally {if (rehydratingTabs.get(id)?.promise===job) rehydratingTabs.delete(id);}
  }
  function touchRowSlot(row) {
    if (!row) return;
    const now=Date.now();
    const pSlot=row.context ? slotForContext(row.context) : null;
    if (pSlot) pSlot.lastUsedAt=now;
    const sess=row.sessionId ? sessions.get(row.sessionId) : null;
    if (sess) {
      sess.lastUsedAt=now;
      if (sess.persistentSlot) sess.persistentSlot.lastUsedAt=now;
    }
  }
  function locate(id,sessionId='default') {
    check(Number.isInteger(id) && id<=-2,'请提供专用工作页返回的 tab_id');
    const row=pages.get(id);
    if (row && row.page.isClosed?.()) {
      evictDeadTab(id,row);
      throw Error('page_reopen_required：该工作页已关闭，原写入可按编号查询');
    }
    check(row,'page_reopen_required：该工作页已关闭，原写入可按编号查询');
    check(row.sessionId===sessionId,'page_session_mismatch：该工作页属于其他会话，不能跨会话访问');
    touchRowSlot(row);
    return row;
  }
  async function locateOrRehydrate(id,sessionId='default') {
    check(Number.isInteger(id) && id<=-2,'请提供专用工作页返回的 tab_id');
    pruneCrashedPages();
    const existing=pages.get(id);
    if (existing) {
      if (!existing.page.isClosed?.()) {
        check(existing.sessionId===sessionId,'page_session_mismatch：该工作页属于其他会话，不能跨会话访问');
        touchRowSlot(existing);
        return {row:existing,rehydrated:false};
      }
      evictDeadTab(id,existing);
    }
    if (rehydratingTabs.has(id)) return await rehydrateTab(id,sessionId);
    if (!crashedPages.has(id)) await loadTabJournal(sessionId);
    if (crashedPages.has(id)) return await rehydrateTab(id,sessionId);
    throw Error('page_reopen_required：该工作页已关闭，原写入可按编号查询');
  }
  async function ensureRowCdp(row) {
    if (row.cdpSession) return row.cdpSession;
    if (typeof row.context?.newCDPSession!=='function') return null;
    try {
      const cdp=await row.context.newCDPSession(row.page);
      row.cdpSession=cdp;
      row.cdpBindingReady=false;
      cdp.on?.('Runtime.bindingCalled',ev=>{
        if (ev?.name==='__goCredDirty') {
          row.permittedCache=new WeakMap();
        }
      });
      return cdp;
    } catch {return null;}
  }
  async function boundedCdpSend(cdp,method,params={},timeoutMs=600) {
    let timer;
    try {
      return await Promise.race([
        cdp.send(method,params),
        new Promise((_,reject)=>{
          timer=setTimeout(()=>reject(Error('cdp_timeout:'+method)),timeoutMs);
          timer.unref?.();
        })
      ]);
    } finally {clearTimeout(timer);}
  }
  async function ensureCredDirtyBinding(row,frame) {
    const cdp=await ensureRowCdp(row);
    if (!cdp) return false;
    try {
      if (!row.cdpBindingReady) {
        await boundedCdpSend(cdp,'Runtime.enable',{},400);
        await boundedCdpSend(cdp,'Runtime.addBinding',{name:'__goCredDirty'},400);
        row.cdpBindingReady=true;
      }
      const installed=await boundedFrameEval(frame,()=>{
        if (typeof document==='undefined' || typeof MutationObserver!=='function') return false;
        if (typeof globalThis.__goCredDirty!=='function') return false;
        const key=Symbol.for('__goCredWatchV1');
        if (document[key]?.active) return true;
        const state={active:true,observers:[],seen:new WeakSet()};
        const notify=()=>{try {globalThis.__goCredDirty(location.href);} catch {}};
        const isRiskNode=n=>{
          if (!n || n.nodeType!==1) return false;
          const t=n.tagName;
          if (t==='INPUT' || t==='FORM' || t==='DIALOG' || t==='CANVAS' || t==='IFRAME' || t==='FRAME') return true;
          if (n.shadowRoot) return true;
          try {return Boolean(n.querySelector?.('input[type=password],input[autocomplete*=password i],input[autocomplete=one-time-code i],input[autocomplete^="cc-" i],dialog,[role=dialog],canvas,iframe'));} catch {return true;}
        };
        const attach=root=>{
          if (!root || state.seen.has(root)) return;
          const target=root===document?(document.documentElement || document):root;
          if (!target) return;
          try {
            const mo=new MutationObserver(recs=>{
              let dirty=false;
              for (const r of recs) {
                if (r.type==='attributes') {dirty=true;break;}
                for (const a of (r.addedNodes || [])) {
                  if (a.nodeType===1 && a.shadowRoot) attach(a.shadowRoot);
                  if (isRiskNode(a)) {dirty=true;break;}
                }
                if (dirty) break;
              }
              if (dirty) notify();
            });
            mo.observe(target,{childList:true,subtree:true,attributes:true,attributeFilter:['type','autocomplete','hidden','style','class','aria-hidden','open']});
            state.seen.add(root);
            state.observers.push(mo);
          } catch {}
        };
        attach(document);
        try {Object.defineProperty(document,key,{value:state,configurable:true});} catch {document[key]=state;}
        return state.observers.length>0;
      },undefined,350);
      return installed===true;
    } catch {return false;}
  }
  async function permittedFrame(row,frame,{force=false}={}) {
    const address=row.page.url(),urlNow=new URL(address);
    const isElectronLocal=row.isCdpAttached && ['file:','app:','vscode-webview:','chrome-extension:'].includes(urlNow.protocol);
    if(isLoginUrl(address) || (!isElectronLocal && urlNow.origin!==row.origin && isSsoIdpHost(urlNow.hostname)))
      throw challenge('login',row,'请在原工作页完成身份验证。');
    let top;
    if (isElectronLocal) {
      top={origin:urlNow.origin && urlNow.origin!=='null'?urlNow.origin:(urlNow.protocol+'//local'),href:urlNow.href};
    } else {
      const current=safeBusinessUrl(address,{allowLoginPath:false});
      top=await allowed(address,current.origin!==row.origin);
    }
    check(!frame.isDetached(),'frame_changed：框架已经更换');
    const frameAddress=frame.url();
    const isMain=frame===row.page.mainFrame();
    const frameIsLogin=isLoginUrl(frameAddress) || isSsoIdpUrl(frameAddress);
    if (!isMain && frameIsLogin)
      throw challenge('login',row,'请在原工作页完成身份验证。');
    let url;
    if (isMain) {
      url=top;
    } else {
      let fProto='';
      try {fProto=new URL(frameAddress).protocol;} catch {}
      if (row.isCdpAttached && ['file:','app:','vscode-webview:','chrome-extension:'].includes(fProto)) {
        url={origin:fProto+'//local',href:frameAddress};
      } else {
        url=await allowed(frameAddress,safeBusinessUrl(frameAddress).origin!==top.origin);
      }
    }
    const modeNow=await resolveAccessMode();
    if (!force && row.permittedCache) {
      const cached=row.permittedCache.get(frame);
      if (cached && cached.watcherActive && cached.docUrl===frameAddress && cached.topUrl===address &&
          cached.origin===url.origin && cached.mode===modeNow && (Date.now()-cached.at)<2500) {
        if (isMain) row.origin=top.origin;
        return url.origin;
      }
    }
    const surface=await frame.evaluate(globalThis.geminiOfficeCredentialSurface,{isLoginUrl:frameIsLogin});
    if(surface.protectedForm) {
      row.permittedCache?.delete?.(frame);
      throw challenge('login',row,'请在原工作页完成身份验证。');
    }
    check(address===row.page.url() && frameAddress===frame.url(),'frame_changed：观察期间页面已导航');
    if (isMain) row.origin=top.origin;
    if (row.permittedCache && !frameIsLogin) {
      const watcherActive=await ensureCredDirtyBinding(row,frame);
      if (watcherActive) {
        row.permittedCache.set(frame,{docUrl:frameAddress,topUrl:address,origin:url.origin,mode:modeNow,at:Date.now(),watcherActive:true});
      }
    }
    return url.origin;
  }
  function compactWorkControl(ref,frameIndex,info) {
    const out={ref};
    if (frameIndex>0) out.frame=frameIndex;
    if (info.name!==undefined) out.name=info.name;
    if (info.tag) out.tag=info.tag;
    if (info.type) out.type=info.type;
    if (info.role) out.role=info.role;
    if (info.enabled===false) out.enabled=false;
    if (info.context) out.context=info.context;
    if (info.checked!==undefined) out.checked=info.checked;
    if (info.pressed!==undefined) out.pressed=info.pressed;
    if (info.expanded!==undefined) out.expanded=info.expanded;
    if (info.selected!==undefined) out.selected=info.selected;
    if (info.text && info.text!==info.name) out.text=info.text;
    if (info.value!==undefined) out.value=info.value;
    if (info.files!==undefined) out.files=info.files;
    if (info.hidden_file_input) out.hidden_file_input=true;
    if (info.options!==undefined) out.options=info.options;
    if (info.sensitive_action) out.sensitive_action=true;
    if (info.financial) out.financial=true;
    if (info.destructive) out.destructive=true;
    if (info.financial_summary) out.financial_summary=info.financial_summary;
    if (info.cdp_hybrid) out.cdp_hybrid=true;
    if (info.closed_shadow) out.closed_shadow=true;
    if (Array.isArray(info.point_1000)) out.point_1000=info.point_1000;
    if (Array.isArray(info.rect_1000) && info.rect_1000.length===4) out.rect_1000=info.rect_1000;
    return out;
  }
  async function boundedFrameEval(frame,fn,arg,timeoutMs=500) {
    let timer;
    try {
      return await Promise.race([
        frame.evaluate(fn,arg),
        new Promise((_,reject)=>{
          timer=setTimeout(()=>reject(Error('frame_eval_timeout')),timeoutMs);
          timer.unref?.();
        })
      ]);
    } finally {clearTimeout(timer);}
  }
  async function spaHydrationSettle(row,signal) {
    const top=row.page.mainFrame();
    const capMs=1000,quietGoalMs=200;
    const start=Date.now();
    const probeFn=({selector,cleanup})=>{
      if (typeof document==='undefined') return {done:true,mock:true};
      const key=Symbol.for('__goSpaHydrate');
      let st=document[key];
      if (cleanup) {
        if (st?.mo) {try {st.mo.disconnect();} catch {}}
        delete document[key];
        return {cleaned:true};
      }
      const now=Date.now();
      if (!st) {
        st={installedAt:now,lastMutationAt:now,mutations:0,mo:null};
        if (typeof MutationObserver==='function' && (document.documentElement || document.body)) {
          try {
            const mo=new MutationObserver(recs=>{
              if (recs.length) {st.mutations+=recs.length;st.lastMutationAt=Date.now();}
            });
            mo.observe(document.documentElement || document.body,{childList:true,subtree:true,characterData:true});
            st.mo=mo;
          } catch {}
        }
        document[key]=st;
      } else if (st.mo) {
        const recs=st.mo.takeRecords();
        if (recs.length) {st.mutations+=recs.length;st.lastMutationAt=now;}
      }
      const interactiveCount=document.querySelectorAll(selector).length;
      const textLen=((document.body?.innerText || '').trim()).length;
      const hasScripts=(document.scripts?.length || 0)>0;
      return {
        readyState:document.readyState,
        interactiveCount,
        textLen,
        hasScripts,
        mutations:st.mutations,
        quietMs:now-st.lastMutationAt,
        ageMs:now-st.installedAt
      };
    };
    try {
      let poll=0;
      while (Date.now()-start<capMs) {
        signal?.throwIfAborted();
        if (top.isDetached?.()) return;
        let res;
        try {res=await boundedFrameEval(top,probeFn,{selector:controls,cleanup:false},600);} catch {return;}
        if (!res || res.done) return;
        const hasContent=res.interactiveCount>=3 || res.textLen>=120;
        const netIdle=activeRequestsSummary(row).activeNonSse===0;
        if (res.readyState==='complete' && netIdle && res.mutations===0 && (hasContent || !res.hasScripts)) {
          if (poll>=1 || res.ageMs>=25) return;
          await delay(25);
          poll++;
          continue;
        }
        if (hasContent && res.quietMs>=quietGoalMs && (netIdle || Date.now()-start>=600)) return;
        const remaining=capMs-(Date.now()-start);
        if (remaining<=0) break;
        await delay(Math.min(40,remaining));
        poll++;
      }
    } finally {
      if (!top.isDetached?.()) {
        await boundedFrameEval(top,probeFn,{selector:controls,cleanup:true},400).catch(()=>{});
      }
    }
  }
  // Wave 1: Single event-driven in-page MO Promise merged with download & network-idle wakeup (zero 25ms/40ms polling loops!).
  async function postActMicroSettle(row,signal,{minMs=80,maxMs=550,quietMs=100,abortOnDownload=false,dlEvBefore=null}={}) {
    signal?.throwIfAborted();
    if (abortOnDownload && dlEvBefore!=null && row.downloadEvents>dlEvBefore) return {reason:'download'};
    const top=row.page.mainFrame();
    if (top.isDetached?.()) return {reason:'detached'};
    const start=Date.now();
    const inPageSettleFn=({minW,quietW,maxW})=>{
      if (typeof document==='undefined') return {done:true,mock:true};
      return new Promise(resolve=>{
        const t0=Date.now();
        let done=false,mutations=0,obs=null,quietTimer=null,maxTimer=null;
        const finish=reason=>{
          if (done) return;
          done=true;
          if (quietTimer) {clearTimeout(quietTimer);quietTimer=null;}
          if (maxTimer) {clearTimeout(maxTimer);maxTimer=null;}
          if (obs) try {obs.disconnect();} catch {}
          resolve({done:true,mutations,reason,elapsed:Date.now()-t0});
        };
        const armQuiet=()=>{
          if (done) return;
          if (quietTimer) clearTimeout(quietTimer);
          const elapsed=Date.now()-t0;
          const wait=Math.max(12,mutations>0?quietW:Math.max(0,minW-elapsed),Math.max(0,minW-elapsed));
          quietTimer=setTimeout(()=>{
            if (done) return;
            if (obs) {
              const recs=obs.takeRecords();
              if (recs.length) {mutations+=recs.length;armQuiet();return;}
            }
            if (document.readyState==='loading' && Date.now()-t0<maxW) {armQuiet();return;}
            finish('quiet');
          },wait);
        };
        if (typeof MutationObserver==='function' && (document.documentElement || document.body)) {
          try {
            obs=new MutationObserver(recs=>{
              if (!recs.length) return;
              mutations+=recs.length;
              armQuiet();
            });
            obs.observe(document.documentElement || document.body,{
              childList:true,subtree:true,characterData:true,attributes:true,
              attributeFilter:['class','style','hidden','disabled','aria-expanded','aria-checked','aria-selected','aria-busy','open']
            });
          } catch {obs=null;}
        }
        maxTimer=setTimeout(()=>finish('max'),maxW);
        armQuiet();
      });
    };
    const racers=[];
    const cleanups=[];
    const domPromise=boundedFrameEval(top,inPageSettleFn,{minW:minMs,quietW:quietMs,maxW:maxMs},maxMs+300).catch(()=>({done:true,reason:'eval_err'}));
    if (abortOnDownload && row.downloadHooks) {
      racers.push(new Promise(resolve=>{
        if (dlEvBefore!=null && row.downloadEvents>dlEvBefore) {resolve({reason:'download'});return;}
        const onDl=()=>{resolve({reason:'download'});};
        row.downloadHooks.add(onDl);
        cleanups.push(()=>row.downloadHooks.delete(onDl));
      }));
    }
    if (signal) {
      racers.push(new Promise((_,reject)=>{
        if (signal.aborted) {reject(signal.reason || Error('Aborted'));return;}
        const onAbort=()=>reject(signal.reason || Error('Aborted'));
        signal.addEventListener('abort',onAbort,{once:true});
        cleanups.push(()=>signal.removeEventListener('abort',onAbort));
      }));
    }
    const netIdleWait=()=>{
      if (activeRequestsSummary(row).activeNonSse===0) return Promise.resolve({reason:'net_idle'});
      const rem=Math.max(20,maxMs-(Date.now()-start));
      return new Promise(resolve=>{
        let t;
        const done=r=>{clearTimeout(t);row.networkIdleHooks?.delete(onIdle);resolve(r);};
        const onIdle=()=>done({reason:'net_idle'});
        row.networkIdleHooks?.add(onIdle);
        cleanups.push(()=>{clearTimeout(t);row.networkIdleHooks?.delete(onIdle);});
        t=setTimeout(()=>done({reason:'net_max'}),rem);
        t.unref?.();
        if (activeRequestsSummary(row).activeNonSse===0) done({reason:'net_idle'});
      });
    };
    const settledCore=domPromise.then(async res=>{
      if (res?.mock) {
        if (abortOnDownload && dlEvBefore!=null && row.downloadEvents===dlEvBefore && minMs>0) {
          const waitBudget=activeRequestsSummary(row).activeNonSse>0 ? maxMs : minMs;
          await new Promise(resolve=>{
            let t=setTimeout(resolve,waitBudget);
            t.unref?.();
            cleanups.push(()=>clearTimeout(t));
          });
        }
        return res;
      }
      if (activeRequestsSummary(row).activeNonSse>0 && Date.now()-start<maxMs) {
        await netIdleWait();
      }
      return res;
    });
    racers.push(settledCore);
    try {
      return await Promise.race(racers);
    } finally {
      for (const fn of cleanups) {try {fn();} catch {}}
    }
  }
  function createCdpHybridHandle(row,backendNodeId,initialInfo) {
    let disposed=false;
    const ensureLiveCdp=async()=>{
      const cdp=await ensureRowCdp(row);
      check(cdp,'cdp_unavailable：无法连接 CDP 会话操作闭合 Shadow DOM 控件');
      return cdp;
    };
    const getCenter=async cdp=>{
      await boundedCdpSend(cdp,'DOM.scrollIntoViewIfNeeded',{backendNodeId},600).catch(()=>{});
      const {quads}=await boundedCdpSend(cdp,'DOM.getContentQuads',{backendNodeId},600);
      const q=quads?.[0];
      check(q && q.length===8,'目标控件当前没有可见点击区域');
      const x=Math.round((Math.min(q[0],q[2],q[4],q[6])+Math.max(q[0],q[2],q[4],q[6]))/2);
      const y=Math.round((Math.min(q[1],q[3],q[5],q[7])+Math.max(q[1],q[3],q[5],q[7]))/2);
      return {x,y};
    };
    return {
      isCdpHybrid:true,
      backendNodeId,
      async dispose() {disposed=true;},
      async evaluate(fn,arg) {
        if (fn===inspectControls) {
          if (disposed) return null;
          const cdp=await ensureRowCdp(row);
          if (!cdp) return {...initialInfo};
          try {
            const {nodes}=await boundedCdpSend(cdp,'Accessibility.getPartialAXTree',{backendNodeId,fetchRelatives:false},500);
            const ax=nodes?.find(n=>!n.ignored && n.backendDOMNodeId===backendNodeId);
            if (!ax) return null;
            const disabled=Boolean(ax.properties?.find(p=>p.name==='disabled')?.value?.value);
            const axName=String(ax.name?.value || '').trim();
            const axVal=ax.value?.value!=null?String(ax.value.value):undefined;
            return {...initialInfo,name:axName || initialInfo.name,enabled:!disabled,...(axVal!==undefined?{value:axVal}:{})};
          } catch {return {...initialInfo};}
        }
        const cdp=await ensureLiveCdp();
        const {object}=await boundedCdpSend(cdp,'DOM.resolveNode',{backendNodeId},600);
        check(object?.objectId,'目标控件已离开文档');
        try {
          const res=await boundedCdpSend(cdp,'Runtime.callFunctionOn',{
            objectId:object.objectId,
            functionDeclaration:`function(arg){return (${fn.toString()})(this,arg);}`,
            arguments:arg!==undefined?[{value:arg}]:[],
            returnByValue:true
          },800);
          if (res?.exceptionDetails) throw Error(res.exceptionDetails.text || 'cdp_eval_failed');
          return res?.result?.value;
        } finally {
          await boundedCdpSend(cdp,'Runtime.releaseObject',{objectId:object.objectId},300).catch(()=>{});
        }
      },
      async scrollIntoViewIfNeeded() {
        const cdp=await ensureLiveCdp();
        await boundedCdpSend(cdp,'DOM.scrollIntoViewIfNeeded',{backendNodeId},600).catch(()=>{});
      },
      async click() {
        const cdp=await ensureLiveCdp();
        const {x,y}=await getCenter(cdp);
        if (typeof row.page.mouse?.click==='function') await row.page.mouse.click(x,y);
        else {await row.page.mouse.move(x,y);await row.page.mouse.down();await row.page.mouse.up();}
      },
      async hover() {
        const cdp=await ensureLiveCdp();
        const {x,y}=await getCenter(cdp);
        await row.page.mouse.move(x,y);
      },
      async fill(val) {
        const cdp=await ensureLiveCdp();
        await boundedCdpSend(cdp,'DOM.focus',{backendNodeId},500);
        await row.page.keyboard.press('Control+a');
        if (val) {
          if (typeof row.page.keyboard.insertText==='function') await row.page.keyboard.insertText(val);
          else await boundedCdpSend(cdp,'Input.insertText',{text:val},600);
        } else {
          await row.page.keyboard.press('Backspace');
        }
      },
      async press(chord) {
        const cdp=await ensureLiveCdp();
        await boundedCdpSend(cdp,'DOM.focus',{backendNodeId},500).catch(()=>{});
        await row.page.keyboard.press(chord);
      },
      async setInputFiles(path) {
        const cdp=await ensureLiveCdp();
        await boundedCdpSend(cdp,'DOM.setFileInputFiles',{backendNodeId,files:[path]},800);
      },
      async selectOption() {throw Error('闭合 Shadow DOM 下拉框请使用点击展开并选择选项');}
    };
  }
  async function collectCdpHybridControls(row,topFrame,topDoc,topOrigin,existingEntries,{limit=24}={}) {
    const cdp=await ensureRowCdp(row);
    if (!cdp) return {extra:[],hasClosedShadow:false};
    try {
      const docRes=await boundedCdpSend(cdp,'DOM.getDocument',{depth:-1,pierce:true},600);
      const rootNode=docRes?.root;
      if (!rootNode) return {extra:[],hasClosedShadow:false};
      const closedShadowNodeIds=new Set();
      const closedSecretIds=new Set();
      const svgCanvasIds=new Set();
      const tagByBackendId=new Map();
      let closedLoginSubmit=false;
      const walkDom=(node,inClosed)=>{
        if (!node) return;
        const tag=String(node.localName || node.nodeName || '').toLowerCase();
        const bid=node.backendNodeId;
        const attrs={};
        if (Array.isArray(node.attributes)) {
          for (let i=0;i+1<node.attributes.length;i+=2) attrs[String(node.attributes[i]).toLowerCase()]=String(node.attributes[i+1] || '');
        }
        if (bid) {
          tagByBackendId.set(bid,{tag,type:(attrs.type || '').toLowerCase(),attrs});
          if (inClosed) {
            closedShadowNodeIds.add(bid);
            const isSecInput=tag==='input' && (
              (attrs.type || '').toLowerCase()==='password' ||
              /password|one-time-code|^cc-/i.test(attrs.autocomplete || '')
            );
            if (isSecInput) closedSecretIds.add(bid);
            if ((tag==='button' || (tag==='input' && attrs.type==='submit')) &&
                /login|sign.?in|登录|登入/i.test(attrs['aria-label'] || attrs.value || '')) {
              closedLoginSubmit=true;
            }
          }
          if ((tag==='svg' || tag==='canvas') && (attrs.role || attrs['aria-label'] || attrs.title || attrs.onclick || attrs.tabindex==='0')) {
            svgCanvasIds.add(bid);
          }
        }
        if (Array.isArray(node.shadowRoots)) {
          for (const sr of node.shadowRoots) {
            walkDom(sr,inClosed || sr.shadowRootType==='closed');
          }
        }
        if (Array.isArray(node.children)) {
          for (const ch of node.children) walkDom(ch,inClosed);
        }
        if (node.contentDocument && !inClosed) {
          // Do not pierce cross-origin iframe documents without permittedFrame checks.
        }
      };
      walkDom(rootNode,false);
      const hasClosedShadow=closedShadowNodeIds.size>0;
      const hasSvgCanvasBlindSpot=svgCanvasIds.size>0;
      row.hasClosedShadow=hasClosedShadow;
      row.hasSvgCanvasBlindSpot=hasSvgCanvasBlindSpot;
      row.closedShadowCheckedUrl=topDoc;
      if (closedSecretIds.size>0 && closedLoginSubmit) {
        throw challenge('login',row,'闭合组件内包含登录表单，请在原工作页完成身份验证。');
      }
      if (!hasClosedShadow && !hasSvgCanvasBlindSpot) {
        row.lastCdpHybrid={doc:topDoc,extra:[]};
        return {extra:[],hasClosedShadow:false};
      }
      const axRes=await boundedCdpSend(cdp,'Accessibility.getFullAXTree',{},600);
      const axNodes=axRes?.nodes || [];
      const axInteractive=new Set(['button','link','textbox','searchbox','checkbox','radio','switch','combobox','listbox','option','tab','menuitem','menuitemcheckbox','menuitemradio','slider','spinbutton','treeitem']);
      const existingNameKeys=new Set(existingEntries.map(e=>`${e.info.role || ''}|${(e.info.name || '').trim().toLowerCase()}`));
      const vp=await boundedFrameEval(topFrame,()=>typeof innerWidth==='number'?{w:innerWidth,h:innerHeight}:{w:1280,h:800},undefined,250).catch(()=>({w:1280,h:800}));
      const candidates=[];
      const seenBid=new Set();
      const maxCandidates=Math.min(48,Math.max(limit*2,limit));
      for (const n of axNodes) {
        if (candidates.length>=maxCandidates) break;
        if (n.ignored || !n.backendDOMNodeId || seenBid.has(n.backendDOMNodeId)) continue;
        const bid=n.backendDOMNodeId;
        if (closedSecretIds.has(bid)) continue;
        const inClosed=closedShadowNodeIds.has(bid);
        const isSvgCanv=svgCanvasIds.has(bid);
        if (!inClosed && !isSvgCanv) continue;
        const role=String(n.role?.value || '').toLowerCase();
        const isEditable=Boolean(n.properties?.find(p=>p.name==='editable')?.value?.value);
        const isProtected=Boolean(n.properties?.find(p=>p.name==='protected')?.value?.value);
        if (isProtected) continue;
        if (!axInteractive.has(role) && !isEditable && !isSvgCanv) continue;
        const domInfo=tagByBackendId.get(bid) || {tag:'div',type:'',attrs:{}};
        const name=String(n.name?.value || domInfo.attrs['aria-label'] || domInfo.attrs.title || (isSvgCanv?domInfo.tag:'')).replace(/\s+/g,' ').trim().slice(0,200);
        if (!name) continue;
        if ((isEditable || role==='textbox' || role==='searchbox') && isSensitiveFieldName(name)) continue;
        const dedupKey=`${role}|${name.toLowerCase()}`;
        if (!inClosed && existingNameKeys.has(dedupKey)) continue;
        seenBid.add(bid);
        candidates.push({n,bid,inClosed,role,domInfo,name});
      }
      // Wave 2: Resolve DOM.getContentQuads concurrently via Promise.all instead of serial awaits!
      const quadResults=await Promise.all(candidates.map(async cand=>{
        try {
          const res=await boundedCdpSend(cdp,'DOM.getContentQuads',{backendNodeId:cand.bid},250);
          return {ok:true,quads:res?.quads};
        } catch {
          return {ok:false,quads:null};
        }
      }));
      const extra=[];
      const vw=Math.max(1,vp.w),vh=Math.max(1,vp.h);
      for (let ci=0;ci<candidates.length && extra.length<limit;ci++) {
        const {n,bid,inClosed,role,domInfo,name}=candidates[ci];
        const qr=quadResults[ci];
        let box=null,point1000=null,rect1000=null;
        const q=qr?.quads?.[0];
        if (q && q.length===8) {
          const left=Math.min(q[0],q[2],q[4],q[6]),right=Math.max(q[0],q[2],q[4],q[6]);
          const topY=Math.min(q[1],q[3],q[5],q[7]),botY=Math.max(q[1],q[3],q[5],q[7]);
          if (right-left<2 || botY-topY<2) continue;
          box={x:Math.round(left),y:Math.round(topY),w:Math.round(right-left),h:Math.round(botY-topY)};
          const cx=Math.max(0,Math.min(1000,Math.round(((left+right)/2)/vw*1000)));
          const cy=Math.max(0,Math.min(1000,Math.round(((topY+botY)/2)/vh*1000)));
          point1000=[cx,cy];
          const rx1=Math.max(0,Math.min(1000,Math.round(left/vw*1000)));
          const ry1=Math.max(0,Math.min(1000,Math.round(topY/vh*1000)));
          const rx2=Math.max(rx1,Math.min(1000,Math.round(right/vw*1000)));
          const ry2=Math.max(ry1,Math.min(1000,Math.round(botY/vh*1000)));
          rect1000=[rx1,ry1,rx2,ry2];
        }
        const disabled=Boolean(n.properties?.find(p=>p.name==='disabled')?.value?.value);
        const val=n.value?.value!=null?String(n.value.value).slice(0,1200):undefined;
        const resolvedRole=role==='generic' || role==='none' || role==='img' ? 'button' : role;
        const risk=classifyActionRisk({name,tag:domInfo.tag || 'div',type:domInfo.type || '',role:resolvedRole,clickable:true});
        const isFin=risk.financial;
        const isDes=risk.destructive;
        const info={
          name,
          tag:domInfo.tag || 'div',
          type:domInfo.type || '',
          role:resolvedRole,
          enabled:!disabled,
          text:name,
          ...(val!==undefined?{value:val}:{}),
          sensitive_action:risk.sensitive_action,
          financial:isFin,
          destructive:isDes,
          ...(risk.sensitive_action ? {financial_summary:name,review_context:[name]} : {}),
          cdp_hybrid:true,
          ...(inClosed?{closed_shadow:true}:{}),
          ...(point1000?{point_1000:point1000}:{}),
          ...(rect1000?{rect_1000:rect1000}:{}),
          ...(box?{_box:box}:{})
        };
        const handle=createCdpHybridHandle(row,bid,info);
        extra.push({pack:null,index:-1,handle,frame:topFrame,frameIndex:0,doc:topDoc,origin:topOrigin,info});
      }
      row.lastCdpHybrid={doc:topDoc,extra};
      return {extra,hasClosedShadow};
    } catch(err) {
      if (err?.review) throw err;
      return {extra:[],hasClosedShadow:false};
    }
  }
  function controlIdentityKey(frameIdx,info) {
    if (info._id || info._testid) return JSON.stringify([frameIdx,info._rowKey||'',info._id?'id':'tid',info._id||info._testid]);
    return null;
  }
  function controlExactSig(compactItem) {
    const {ref:_r,...rest}=compactItem;
    return JSON.stringify(rest);
  }
  function normalizeControlFilter({query=null,role=null,region1000=null}={}) {
    const queryNorm=typeof query==='string' && query.trim() ? query.replace(/\s+/g,' ').trim() : null;
    let roleNorm=null;
    if (typeof role==='string' && role.trim()) {
      const parts=role.split(',').map(s=>s.trim().toLowerCase()).filter(Boolean);
      if (parts.length) roleNorm=parts;
    } else if (Array.isArray(role) && role.length) {
      const parts=role.map(s=>String(s || '').trim().toLowerCase()).filter(Boolean);
      if (parts.length) roleNorm=parts;
    }
    let regionNorm=null;
    if (region1000!==undefined && region1000!==null) {
      check(Array.isArray(region1000) && region1000.length===4,'region_1000 需为 [x1,y1,x2,y2]');
      const nums=region1000.map(Number);
      check(nums.every(Number.isFinite) && nums[0]>=0 && nums[1]>=0 && nums[2]<=1000 && nums[3]<=1000 && nums[2]>nums[0] && nums[3]>nums[1],
        'region_1000 范围无效 (0–1000)');
      regionNorm=nums;
    }
    return {queryNorm,roleNorm,regionNorm,hasFilter:Boolean(queryNorm || roleNorm || regionNorm)};
  }
  function scoreControlRowNode(info,{queryNorm,roleNorm,regionNorm}) {
    if (roleNorm && roleNorm.length) {
      const rSet=new Set(roleNorm);
      const rName=String(info?.role || '').toLowerCase();
      const tName=String(info?.tag || '').toLowerCase();
      const tpName=String(info?.type || '').toLowerCase();
      const isTextInput=tName==='textarea' || (tName==='input' && ['','text','search','email','url','tel','number'].includes(tpName));
      const roleMatched=rSet.has(rName) || rSet.has(tName) ||
        ((rSet.has('textbox') || rSet.has('edit') || rSet.has('input')) && (rName==='textbox' || rName==='searchbox' || isTextInput)) ||
        (rSet.has('searchbox') && tName==='input' && tpName==='search') ||
        ((rSet.has('combobox') || rSet.has('select')) && (rName==='combobox' || tName==='select')) ||
        (rSet.has('button') && (rName==='button' || tName==='button' || (tName==='input' && ['button','submit','reset'].includes(tpName)))) ||
        ((rSet.has('link') || rSet.has('a')) && (rName==='link' || tName==='a'));
      if (!roleMatched) return 0;
    }
    if (regionNorm) {
      const raw=info?._rawRect1000 || info?.rect_1000;
      if (!Array.isArray(raw) || raw.length!==4) return 0;
      const [rx1,ry1,rx2,ry2]=regionNorm;
      const [ax1,ay1,ax2,ay2]=raw;
      if (!(ax2>rx1 && ax1<rx2 && ay2>ry1 && ay1<ry2)) return 0;
    }
    if (!queryNorm) return 1;
    const qLower=queryNorm.toLowerCase();
    const tokens=qLower.split(/\s+/).filter(Boolean);
    const nm=String(info?.name || '').toLowerCase();
    const hay=`${nm} ${String(info?.text || '').toLowerCase()} ${String(info?.value || '').toLowerCase()} ${String(info?.context || '').toLowerCase()} ${String(info?._id || '').toLowerCase()} ${String(info?._testid || '').toLowerCase()} ${String(info?.role || '').toLowerCase()}`;
    if (nm===qLower) return 100;
    if (nm.startsWith(qLower)) return 80;
    if (nm.includes(qLower)) return 60;
    if (hay.includes(qLower)) return 45;
    if (tokens.length>1 && tokens.every(tok=>hay.includes(tok))) {
      return 30+tokens.filter(tok=>nm.includes(tok)).length*5;
    }
    return 0;
  }
  async function snapshot(row,signal,offset=0,{diffOnly=false,scope=null,frameSpec=null,includeViewportOnly=false,inViewport=false,controlOffset=0,query=null,role=null,region1000=null,limit=null}={}) {
    check(Number.isInteger(offset) && offset>=0 && offset<=1000000,'正文偏移超出范围');
    check(Number.isSafeInteger(controlOffset) && controlOffset>=0 && controlOffset<=1000000,'控件偏移超出范围');
    const scopeSel=typeof scope==='string' && scope.trim() ? scope.trim() : null;
    if (scopeSel) check(scopeSel.length<=240,'scope 选择器不能超过 240 字');
    const filterSpec=normalizeControlFilter({query,role,region1000});
    const {queryNorm,roleNorm,regionNorm,hasFilter}=filterSpec;
    const effectiveLimit=Number.isInteger(limit) && limit>=1 ? Math.min(180,limit) : (hasFilter ? 30 : 180);
    const focusFrame=frameSpec!=null?await resolveTargetFrame(row,frameSpec):null;
    const scopeKey=JSON.stringify([scopeSel,focusFrame?documentId(focusFrame):null,controlOffset,queryNorm,roleNorm,regionNorm,effectiveLimit]);
    const vpOnly=Boolean(includeViewportOnly || inViewport);
    signal?.throwIfAborted();
    const top=row.page.mainFrame();
    const topDoc=top.url(),topOrigin=await permittedFrame(row,top);
    const snapAccessMode=await resolveAccessMode().catch(()=>null);
    row.viewSeq=(row.viewSeq || 0)+1;
    const view={id:'v'+row.viewSeq,items:new Map(),packs:[],inUse:0,disposePending:false,disposed:false};
    const rawEntries=[],sigRows=[],text=[],frames=[];
    let skipped=0,total=0,textTruncated=false,totalCanvasCount=0,totalUnfilteredControls=0,totalMatchedControls=0,anyMoreControls=false;
    const textVersions=[];
    const explicitDiff=diffOnly===true;
    const autoDiff=diffOnly==='auto';
    const snapNow=Date.now();
    const baselineMatches=Boolean(
      row.lastSnapUrl===topDoc &&
      row.lastSnapScope===scopeKey &&
      row.lastSnapViewportOnly===vpOnly &&
      (!snapAccessMode || !row.lastSnapAccessMode || row.lastSnapAccessMode===snapAccessMode) &&
      row.lastControlsHash &&
      Array.isArray(row.lastSnapControls) &&
      row.lastViewId &&
      row.views.has(row.lastViewId)
    );
    const baselineFresh=Boolean(
      baselineMatches &&
      (!Number.isFinite(row.lastSnapAt) || row.lastSnapAt<=0 || (snapNow-row.lastSnapAt)<=snapshotDiffFreshnessMs)
    );
    // Wave 2: Same URL + scope 2nd+ snapshot defaults to incremental delta unless caller explicitly requests diff_only:false.
    const effectiveDiffOnly=explicitDiff || (autoDiff && baselineFresh);
    const sameSnapContext=Boolean(
      effectiveDiffOnly && row.lastSnapUrl===topDoc && row.lastSnapScope===scopeKey && row.lastSnapViewportOnly===vpOnly
    );
    try {
      const allFrames=row.page.frames();
      const targetFrames=focusFrame?[focusFrame]:allFrames.slice(0,12);
      skipped=focusFrame?0:allFrames.length-targetFrames.length;
      // Wave 1: Parallel cross-frame collection via Promise.allSettled + in-page prevControlsHash zero-serialization short-circuit!
      const frameTasks=targetFrames.map(async(f,fi)=>{
        signal?.throwIfAborted();
        const origin=f===top?topOrigin:await permittedFrame(row,f);
        const doc=f.url(),docId=documentId(f);
        const prevFr=row.lastFrameHashes?.get(f) || null;
        const canShortCircuit=Boolean(prevFr && prevFr.docId===docId && prevFr.doc===doc && prevFr.scopeKey===scopeKey && prevFr.vpOnly===vpOnly && prevFr.hash);
        const frameLimit=fi===0?effectiveLimit:Math.min(60,effectiveLimit);
        const pack=await f.evaluateHandle(inspectControls,{
          selector:controls,
          limit:frameLimit,controlOffset,
          riskPolicy:runtimeRiskPolicySpec(),
          ...(scopeSel?{scope:scopeSel}:{}),
          ...(vpOnly?{includeViewportOnly:true,inViewport:true}:{}),
          ...(queryNorm?{query:queryNorm}:{}),
          ...(roleNorm?{role:roleNorm}:{}),
          ...(regionNorm?{region1000:regionNorm}:{}),
          ...(canShortCircuit?{prevControlsHash:prevFr.hash}:{})
        });
        try {
          const batch=await pack.evaluate((v,{start,offset:off,prevHash})=>{
            const hitUnchanged=Boolean(v.unchanged || (prevHash && v.controlsHash && v.controlsHash===prevHash));
            return {
              selector_error:v.selector_error,rootId:v.rootId,
              controlsHash:v.controlsHash || null,
              unchanged:hitUnchanged,
              rows:hitUnchanged?null:v.rows,
              rowCount:Array.isArray(v.rows)?v.rows.length:0,hasMoreControls:v.hasMoreControls===true,
              filteredInPage:v.filteredInPage===true,
              totalControlCount:Number.isInteger(v.totalControlCount)?v.totalControlCount:null,
              matchedControlCount:Number.isInteger(v.matchedControlCount)?v.matchedControlCount:null,
              canvasCount:Number.isInteger(v.canvasCount)?v.canvasCount:0,
              length:v.text.length,textHash:v.textHash,
              text:v.text.slice(Math.max(0,off-start),Math.max(0,off+5500-start))
            };
          },{start:0,offset:fi===0?offset:0,prevHash:canShortCircuit?prevFr.hash:null});
          if (batch.selector_error) throw Error('selector_invalid：CSS 选择器格式无效：'+batch.selector_error);
          check(docId===documentId(f) && doc===f.url(),'frame_changed：观察期间页面已导航');
          const currentId=observedDocument(f,batch.rootId,docId);
          check(!focusFrame || currentId===docId,'frame_changed：观察目标文档已更换');
          return {f,fi,origin,doc,docId:currentId,pack,batch,prevFr};
        } catch(err) {
          await pack.dispose?.().catch(()=>{});
          throw err;
        }
      });
      const settledFrames=await Promise.allSettled(frameTasks);
      view.packs.push(...settledFrames.filter(r=>r.status==='fulfilled').map(r=>r.value.pack));
      const nextFrameHashes=new WeakMap();
      let allFramesHashShortCircuited=settledFrames.length>0;
      for (let idx=0;idx<settledFrames.length;idx++) {
        const res=settledFrames[idx];
        const f=targetFrames[idx];
        if (res.status==='rejected') {
          if (f===top || focusFrame) throw res.reason;
          skipped++;
          allFramesHashShortCircuited=false;
          continue;
        }
        const {origin,doc,docId,pack,batch,prevFr}=res.value;
        check(docId===documentId(f) && !f.isDetached?.(),'frame_changed：观察期间文档已更换');
        const frameIndex=allFrames.indexOf(f);
        const frameInfo={index:frameIndex,origin,...frameIdentity(f),name:f.name?.() || '',url:sanitizeDiagUrl(doc)};
        frames.push(frameInfo);
        textVersions.push([doc,batch.textHash]);
        totalCanvasCount+=Number(batch.canvasCount || 0);
        if(batch.length>=160000)textTruncated=true;
        let chunkText=batch.text;
        if (batch.length) {
          const frameStart=total+(total?1:0);
          if (frameIndex>0 && offset>0 && offset<frameStart+batch.length) {
            chunkText=await pack.evaluate((v,{start,offset:off})=>v.text.slice(Math.max(0,off-start),Math.max(0,off+5500-start)),{start:frameStart,offset});
          } else if (frameIndex>0 && offset===0) {
            const alreadyLen=text.reduce((s,t)=>s+t.length,0);
            const remBudget=Math.max(0,5500-alreadyLen-(total?1:0));
            chunkText=chunkText.slice(0,remBudget);
          } else if (frameIndex>0) {
            chunkText='';
          }
          if (total && total>=offset && total<offset+5500) text.push('\n');
          if (total) total++;
          total+=batch.length;
          if (chunkText) text.push(chunkText);
        }
        const rawFrameRows=(batch.unchanged && Array.isArray(prevFr?.rows)) ? prevFr.rows : (batch.rows || []);
        if (!batch.unchanged) allFramesHashShortCircuited=false;
        if (batch.controlsHash) {
          nextFrameHashes.set(f,{doc,docId,scopeKey,vpOnly,hash:batch.controlsHash,rows:rawFrameRows});
        }
        let indexedRows=rawFrameRows.map((info,index)=>({info,index}));
        let frameHasMore=batch.hasMoreControls===true;
        let frameTotal=batch.totalControlCount ?? rawFrameRows.length;
        let frameMatched=batch.matchedControlCount ?? rawFrameRows.length;
        if (hasFilter && !batch.filteredInPage) {
          const scored=[];
          for (const item of indexedRows) {
            const sc=scoreControlRowNode(item.info,filterSpec);
            if (sc>0) scored.push({...item,score:sc});
          }
          if (queryNorm && scored.length>1) scored.sort((a,b)=>(b.score-a.score) || (a.index-b.index));
          frameMatched=scored.length;
          frameHasMore=scored.length>controlOffset+effectiveLimit;
          indexedRows=scored.slice(controlOffset,controlOffset+effectiveLimit);
        }
        totalUnfilteredControls+=frameTotal;
        totalMatchedControls+=frameMatched;
        const remainingSlots=Math.max(0,effectiveLimit-rawEntries.length);
        const takeRows=indexedRows.slice(0,remainingSlots);
        const frameNextOffset=(frameHasMore || takeRows.length<indexedRows.length)?controlOffset+takeRows.length:null;
        if (frameNextOffset!==null) anyMoreControls=true;
        Object.assign(frameInfo,{control_offset:controlOffset,returned_control_count:takeRows.length,
          next_control_offset:frameNextOffset});
        for (const {index,info} of takeRows) {
          const tempRef=view.id+'/'+(rawEntries.length+1);
          const compactItem=compactWorkControl(tempRef,frameIndex,info);
          const {ref:_omitRef,...sigItem}=compactItem;
          Object.assign(sigItem,{document_id:docId,node:info._nodeId});
          if(info._rowKey)sigItem._rowKey=info._rowKey;
          sigRows.push(sigItem);
          rawEntries.push({pack,index,frame:f,frameIndex,doc,docId,origin,info,compact:compactItem,sig:JSON.stringify(sigItem)});
        }
      }
      // Wave 2: Lazy CDP hybrid perception — short-circuit skip when allFramesHashShortCircuited on same topDoc,
      // and skip on subsequent snapshots of light-DOM pages with no closed shadow / SVG / canvas blind spots.
      const cdpHybridEligible=controlOffset===0 && (!focusFrame || focusFrame===top) && !scopeSel;
      const cdpShortCircuited=Boolean(cdpHybridEligible && allFramesHashShortCircuited && row.closedShadowCheckedUrl===topDoc);
      const needCdpHybrid=Boolean(
        cdpHybridEligible &&
        !cdpShortCircuited &&
        rawEntries.length<effectiveLimit &&
        (row.closedShadowCheckedUrl!==topDoc || row.hasClosedShadow || row.hasSvgCanvasBlindSpot || totalCanvasCount>0 || rawEntries.length===0)
      );
      let hybridExtra=null;
      if (cdpShortCircuited && row.hasClosedShadow && row.lastCdpHybrid?.doc===topDoc && Array.isArray(row.lastCdpHybrid.extra)) {
        hybridExtra=row.lastCdpHybrid.extra;
      } else if (needCdpHybrid) {
        const hybrid=await collectCdpHybridControls(row,top,topDoc,topOrigin,rawEntries,{limit:Math.min(24,effectiveLimit-rawEntries.length)});
        hybridExtra=hybrid.extra;
      }
      if (Array.isArray(hybridExtra) && hybridExtra.length && rawEntries.length<effectiveLimit) {
        for (const h of hybridExtra) {
          if (rawEntries.length>=effectiveLimit) break;
          if (hasFilter && scoreControlRowNode(h.info,filterSpec)<=0) continue;
          const tempRef=view.id+'/'+(rawEntries.length+1);
          const compactItem=compactWorkControl(tempRef,h.frameIndex,h.info);
          const {ref:_omitRef,...sigItem}=compactItem;
          Object.assign(sigItem,{document_id:documentId(top),node:h.handle?.backendNodeId});
          sigRows.push(sigItem);
          rawEntries.push({...h,docId:documentId(top),compact:compactItem,sig:JSON.stringify(sigItem)});
        }
      }
      check(!top.isDetached() && top.url()===topDoc,'frame_changed：观察期间页面已导航');
      // B8 fix: fetch title BEFORE mutating row.views or clearing prevView so a failed title() never caches a disposed view.
      const pageTitle=(await row.page.title()).slice(0,180);
      const mainText=text.join('');
      const mainTextHash=createHash('sha256').update(mainText).digest('hex');
      const mainTextUnchanged=Boolean(sameSnapContext && row.lastMainTextHash===mainTextHash && row.lastTextOffset===offset);
      const controlsHash=createHash('sha256').update(JSON.stringify([frames,sigRows])).digest('hex');
      const nextTextOffset=total>offset+5500 && offset+5500<=1000000?offset+5500:null;
      const textSource={url:topDoc,text_revision:createHash('sha256').update(JSON.stringify(textVersions)).digest('hex'),
        text_truncated:textTruncated||(!nextTextOffset&&total>offset+5500)};

      if (!focusFrame) row.observedFrames=new Map();
      for (const meta of frames) (row.observedFrames ??= new Map()).set(meta.index,{frame:allFrames[meta.index],docId:meta.document_id});
      if (sameSnapContext && row.lastControlsHash===controlsHash && row.lastViewId && row.views.has(row.lastViewId)) {
        const prevId=row.lastViewId;
        const prevView=row.views.get(prevId);
        const prevMeta=row.lastSnapControls;
        const remapped=new Map();
        for (let i=0;i<rawEntries.length;i++) {
          const entry=rawEntries[i];
          const slot=prevMeta?.[i]?.slot ?? (i+1);
          remapped.set(prevId+'/'+slot,{pack:entry.pack,index:entry.index,...(entry.handle?{handle:entry.handle}:{}),frame:entry.frame,doc:entry.doc,docId:entry.docId,origin:entry.origin,info:entry.info});
        }
        view.id=prevId;
        view.items=remapped;
        row.views.delete(prevId);
        row.views.set(prevId,view);
        row.lastFrameHashes=nextFrameHashes;
        row.lastMainTextHash=mainTextHash;
        row.lastTextOffset=offset;
        row.lastSnapAt=Date.now();
        row.lastSnapAccessMode=snapAccessMode;
        await clearView(prevView);
        return {ok:true,surface:'work',tab_id:row.id,view:prevId,origin:row.origin,...textSource,
          title:pageTitle,controls_unchanged:true,diff_mode:'delta',control_count:rawEntries.length,
          ...(allFramesHashShortCircuited?{hash_short_circuited:true}:{}),
          frames,skipped_frames:skipped,
          ...(scopeSel?{scope:scopeSel}:{}),
          ...(mainTextUnchanged?{main_text_unchanged:true}:{main_text:mainText}),
          text_offset:offset,next_text_offset:nextTextOffset};
      }

      // Compute true structural control-level delta when diffOnly is requested on same URL + scope + includeViewportOnly (P1-45).
      const canDelta=Boolean(sameSnapContext && Array.isArray(row.lastSnapControls));
      const items=[];
      const snapMeta=[];
      const addedControls=[],changedControls=[],removedRefs=[];
      const removedSlots=[];
      const changedSlots=new Set();
      let unchangedCount=0;
      if (canDelta) {
        const prevList=row.lastSnapControls;
        const prevByKey=new Map();
        const prevBySig=new Map();
        const usedPrev=new Set();
        let maxSlot=row.diffMaxSlot||0;
        for (let i=0;i<prevList.length;i++) {
          const p=prevList[i];
          if (p.slot>maxSlot) maxSlot=p.slot;
          if (p.idKey && !prevByKey.has(p.idKey)) prevByKey.set(p.idKey,i);
          const arr=prevBySig.get(p.sig) || [];
          arr.push(i);
          prevBySig.set(p.sig,arr);
        }
        const matchedPrevIdx=new Array(rawEntries.length).fill(-1);
        // Pass 1: exact stable id/data-testid match
        for (let i=0;i<rawEntries.length;i++) {
          const idKey=controlIdentityKey(rawEntries[i].docId,rawEntries[i].info);
          if (idKey && prevByKey.has(idKey)) {
            const pi=prevByKey.get(idKey);
            if (!usedPrev.has(pi)) {usedPrev.add(pi);matchedPrevIdx[i]=pi;}
          }
        }
        // Pass 2: exact unchanged signature match
        for (let i=0;i<rawEntries.length;i++) {
          if (matchedPrevIdx[i]>=0) continue;
          const bucket=prevBySig.get(rawEntries[i].sig);
          if (bucket) {
            const pi=bucket.find(idx=>!usedPrev.has(idx));
            if (pi!==undefined) {usedPrev.add(pi);matchedPrevIdx[i]=pi;}
          }
        }
        // Pass 3: positional + same (frameIndex, tag, type, role) match for dynamic labels/values
        for (let i=0;i<rawEntries.length;i++) {
          if (matchedPrevIdx[i]>=0) continue;
          const e=rawEntries[i];
          const p=prevList[i];
          if (p && !usedPrev.has(i) && p.docId===e.docId && p.node===e.info._nodeId && p.rowKey===e.info._rowKey && p.frameIndex===e.frameIndex && p.tag===e.info.tag && p.type===e.info.type && p.role===e.info.role) {
            usedPrev.add(i);matchedPrevIdx[i]=i;
          }
        }
        // Assign stable slot numbers to matched controls and fresh slots (> maxSlot) to added controls.
        for (let i=0;i<rawEntries.length;i++) {
          const e=rawEntries[i];
          const pi=matchedPrevIdx[i];
          const slot=pi>=0 ? prevList[pi].slot : ++maxSlot;
          const ref=view.id+'/'+slot;
          const compactItem=compactWorkControl(ref,e.frameIndex,e.info);
          items.push(compactItem);
          view.items.set(ref,{pack:e.pack,index:e.index,...(e.handle?{handle:e.handle}:{}),frame:e.frame,doc:e.doc,docId:e.docId,origin:e.origin,info:e.info});
          snapMeta.push({slot,ref,frameIndex:e.frameIndex,tag:e.info.tag,type:e.info.type,role:e.info.role,rowKey:e.info._rowKey,docId:e.docId,node:e.info._nodeId,idKey:controlIdentityKey(e.docId,e.info),sig:e.sig});
          if (pi<0) {addedControls.push(compactItem);changedSlots.add(slot);}
          else if (prevList[pi].sig!==e.sig) {changedControls.push(compactItem);changedSlots.add(slot);}
          else unchangedCount++;
        }
        for (let pi=0;pi<prevList.length;pi++) {
          if (!usedPrev.has(pi)) {
            removedRefs.push(prevList[pi].ref);
            removedSlots.push(prevList[pi].slot);
          }
        }
      } else {
        for (let i=0;i<rawEntries.length;i++) {
          const e=rawEntries[i];
          const slot=i+1;
          const ref=view.id+'/'+slot;
          const compactItem=compactWorkControl(ref,e.frameIndex,e.info);
          items.push(compactItem);
          view.items.set(ref,{pack:e.pack,index:e.index,...(e.handle?{handle:e.handle}:{}),frame:e.frame,doc:e.doc,docId:e.docId,origin:e.origin,info:e.info});
          snapMeta.push({slot,ref,frameIndex:e.frameIndex,tag:e.info.tag,type:e.info.type,role:e.info.role,rowKey:e.info._rowKey,docId:e.docId,node:e.info._nodeId,idKey:controlIdentityKey(e.docId,e.info),sig:e.sig});
        }
      }

      row.views.set(view.id,view);
      row.lastControlsHash=controlsHash;
      row.lastViewId=view.id;
      row.lastSnapUrl=topDoc;
      row.lastSnapAt=Date.now();
      row.lastSnapAccessMode=snapAccessMode;
      row.lastSnapScope=scopeKey;
      row.lastSnapViewportOnly=vpOnly;
      row.lastSnapControls=snapMeta;
      row.diffMaxSlot=Math.max(canDelta?row.diffMaxSlot||0:0,...snapMeta.map(m=>m.slot));
      row.lastFrameHashes=nextFrameHashes;
      row.lastMainTextHash=mainTextHash;
      row.lastTextOffset=offset;
      // P1-45: Maintain stable diff_only anchor chain so unchanged v1/slot refs NEVER hit view_expired on round 5+
      // while full (non-diffOnly) snapshots still reset the chain and mutated slots advance their minimum valid view!
      const curViewNum=Number(view.id.slice(1)) || 0;
      if (canDelta && row.diffAnchorViews && row.diffAnchorUrl===topDoc && row.diffAnchorScope===scopeKey && row.diffAnchorViewportOnly===vpOnly) {
        row.diffAnchorViews.add(view.id);
        row.diffSlotValidSince ??= new Map();
        for (const rSlot of removedSlots) {
          row.diffSlotRemoved.add(rSlot);
          row.diffSlotValidSince.delete(rSlot);
        }
        for (const m of snapMeta) {
          row.diffSlotRemoved.delete(m.slot);
          if (changedSlots.has(m.slot) || !row.diffSlotValidSince.has(m.slot)) {
            row.diffSlotValidSince.set(m.slot,curViewNum);
          }
          if (!row.diffSlotMeta.has(m.slot) || changedSlots.has(m.slot)) {
            row.diffSlotMeta.set(m.slot,{frameIndex:m.frameIndex,tag:m.tag,type:m.type,role:m.role});
          }
        }
      } else {
        row.diffAnchorViews=new Set([view.id]);
        row.diffAnchorUrl=topDoc;
        row.diffAnchorScope=scopeKey;
        row.diffAnchorViewportOnly=vpOnly;
        row.diffSlotRemoved=new Set();
        row.diffSlotMeta=new Map(snapMeta.map(m=>[m.slot,{frameIndex:m.frameIndex,tag:m.tag,type:m.type,role:m.role}]));
        row.diffSlotValidSince=new Map(snapMeta.map(m=>[m.slot,curViewNum]));
      }
      await trimViews(row);

      const filterMeta={
        ...(hasFilter?{filtered:true,control_count:items.length,total_control_count:totalUnfilteredControls,matched_control_count:totalMatchedControls,control_offset:controlOffset,next_control_offset:anyMoreControls?controlOffset+items.length:null}:{}),
        ...(totalCanvasCount>0?{canvas_count:totalCanvasCount}:{})
      };
      const useDeltaPayload=canDelta && (addedControls.length+changedControls.length)<=Math.max(40,Math.floor(items.length*0.6));
      if (useDeltaPayload) {
        return {ok:true,surface:'work',tab_id:row.id,view:view.id,origin:row.origin,...textSource,
          title:pageTitle,controls_unchanged:false,diff_mode:'delta',
          control_count:items.length,unchanged_count:unchangedCount,
          added_controls:addedControls,changed_controls:changedControls,removed_refs:removedRefs,
          frames,skipped_frames:skipped,
          ...filterMeta,
          ...(scopeSel?{scope:scopeSel}:{}),
          ...(mainTextUnchanged?{main_text_unchanged:true}:{main_text:mainText}),
          text_offset:offset,next_text_offset:nextTextOffset};
      }
      return {ok:true,surface:'work',tab_id:row.id,view:view.id,origin:row.origin,...textSource,
        title:pageTitle,controls:items,
        ...(allFramesHashShortCircuited?{hash_short_circuited:true}:{}),
        ...(effectiveDiffOnly?{controls_unchanged:false,diff_mode:'full'}:{}),
        frames,skipped_frames:skipped,
        ...filterMeta,
        ...(scopeSel?{scope:scopeSel}:{}),
        ...(mainTextUnchanged?{main_text_unchanged:true}:{main_text:mainText}),
        text_offset:offset,next_text_offset:nextTextOffset};
    } catch(error) {
      if (row.views.get(view.id)===view) row.views.delete(view.id);
      await clearView(view);
      throw error;
    }
  }
  async function resolveTargetFrame(row,frameSpec) {
    const top=row.page.mainFrame();
    if (frameSpec===undefined || frameSpec===null || frameSpec===0 || frameSpec==='0' || frameSpec==='main' || frameSpec==='top') {
      return top;
    }
    const allFrames=row.page.frames();
    const spec=String(frameSpec).trim();
    if (/^\d+$/.test(spec)) {
      const index=Number(spec),observed=row.observedFrames?.get(index);
      const f=observed?.frame ?? (!row.observedFrames ? allFrames[index] : null);
      check(f && !f.isDetached?.() && (!observed || observed.docId===documentId(f)),
        'frame_changed：框架索引已失效，请重新观察');
      return f;
    }
    if (spec.startsWith('wf-')) {
      const f=allFrames.find(frame=>frameState(frame).id===spec || documentId(frame)===spec);
      check(f && !f.isDetached?.(),'frame_changed：所选框架或文档已经更换');
      return f;
    }
    const named=allFrames.filter(f=>f!==top && f.name?.()===spec);
    const matches=named.length?named:allFrames.filter(f=>f!==top && String(f.url()).includes(spec));
    check(matches.length<=1,'frame_ambiguous：多个框架匹配，请指定快照中的 document_id');
    if (matches.length) return matches[0];
    if (spec && typeof top.evaluateHandle==='function') {
      const owner=await top.evaluateHandle(sel=>{
        let elements;
        try {elements=document.querySelectorAll(sel);} catch {return null;}
        const frames=[...elements].filter(el=>el.matches('iframe,frame'));
        if (frames.length>1) throw Error('frame_ambiguous：请选择唯一的 iframe');
        return frames[0] || null;
      },spec);
      try {
        const cf=await owner.asElement?.()?.contentFrame();
        if (cf && !cf.isDetached?.()) return cf;
      } finally {await owner.dispose?.().catch(()=>{});}
    }
    throw Error('frame_not_found：未找到匹配的框架：'+spec);
  }
  function rowContextMatches(expectedCtx,actualCtx) {
    if (!expectedCtx) return true;
    if (!actualCtx) return false;
    if (actualCtx===expectedCtx) return true;
    const prefixExp=expectedCtx.slice(0,60);
    const prefixAct=actualCtx.slice(0,60);
    return actualCtx.includes(prefixExp) || expectedCtx.includes(prefixAct);
  }
  function isDynamicLabelCompatible(prev,now) {
    if (!prev || !now) return false;
    if (prev.context && now.context && !rowContextMatches(prev.context,now.context)) return false;
    if (prev._id && now._id===prev._id) return true;
    if (prev._testid && now._testid===prev._testid) return true;
    if (prev._box && now._box &&
        Math.abs(prev._box.x-now._box.x)<=24 && Math.abs(prev._box.y-now._box.y)<=24 &&
        Math.abs(prev._box.w-now._box.w)<=80 && Math.abs(prev._box.h-now._box.h)<=40) return true;
    return false;
  }
  async function tryRetargetVirtualizedRef(item) {
    const info=item.info;
    if (!info || typeof item.frame?.evaluateHandle!=='function') return null;
    try {
      // Restore saved window AND inner scrollable container positions so virtualized rows (react-window/AG-Grid/Feishu) remount the item.
      const savedContainers=Array.isArray(info._scrollContainers) ? info._scrollContainers : [];
      const hasSavedScroll=(typeof info._scrollY==='number' && info._scrollY>=0) || savedContainers.length>0;
      if (hasSavedScroll) {
        const moved=await item.frame.evaluate(({winY,containers})=>{
          let changed=false;
          if (typeof winY==='number' && winY>=0 && Math.abs((window.scrollY || 0)-winY)>2) {
            window.scrollTo({top:winY,behavior:'instant'});
            changed=true;
          }
          if (Array.isArray(containers) && containers.length) {
            const norm=v=>String(v || '').replace(/\s+/g,' ').trim();
            const roots=[document];
            const seenR=new Set([document]);
            for (let i=0;i<roots.length && roots.length<512;i++) {
              try {
                const tw=document.createTreeWalker(roots[i],NodeFilter.SHOW_ELEMENT);
                for (let el=tw.nextNode();el && roots.length<512;el=tw.nextNode()) {
                  if (el.shadowRoot && !seenR.has(el.shadowRoot)) {seenR.add(el.shadowRoot);roots.push(el.shadowRoot);}
                }
              } catch {}
            }
            const scrollables=[];
            for (const r of roots) {
              try {
                const tw=document.createTreeWalker(r,NodeFilter.SHOW_ELEMENT);
                for (let n=tw.nextNode();n;n=tw.nextNode()) {
                  const nt=String(n.tagName || '').toLowerCase();
                  if (nt==='html' || nt==='body') continue;
                  if (n.scrollHeight>n.clientHeight+4 || n.scrollWidth>n.clientWidth+4) {
                    const st=getComputedStyle(n);
                    if (/(auto|scroll|overlay)/.test(st.overflowY || '') || /(auto|scroll|overlay)/.test(st.overflowX || '') || n.scrollTop>0 || n.scrollLeft>0) {
                      scrollables.push(n);
                    }
                  }
                }
              } catch {}
            }
            // Restore outermost -> innermost so nested scroll panes settle accurately.
            for (const sc of [...containers].reverse()) {
              let target=null;
              if (sc.id) {
                target=scrollables.find(n=>n.id===sc.id) || null;
              }
              if (!target && sc.testid) {
                target=scrollables.find(n=>n.getAttribute?.('data-testid')===sc.testid) || null;
              }
              if (!target && (sc.role || sc.ariaLabel)) {
                const cands=scrollables.filter(n=>String(n.tagName || '').toLowerCase()===sc.tag &&
                  (n.getAttribute?.('role') || '')===(sc.role || '') &&
                  norm(n.getAttribute?.('aria-label') || '').slice(0,80)===(sc.ariaLabel || ''));
                if (cands.length===1) target=cands[0];
              }
              if (!target && Number.isInteger(sc.nth) && sc.nth>=0 && sc.nth<scrollables.length) {
                const nthEl=scrollables[sc.nth];
                if (String(nthEl.tagName || '').toLowerCase()===sc.tag) target=nthEl;
              }
              if (!target) continue;
              const wantTop=typeof sc.scrollTop==='number' ? sc.scrollTop : 0;
              const wantLeft=typeof sc.scrollLeft==='number' ? sc.scrollLeft : 0;
              if (Math.abs((target.scrollTop || 0)-wantTop)>2 || Math.abs((target.scrollLeft || 0)-wantLeft)>2) {
                target.scrollTop=wantTop;
                target.scrollLeft=wantLeft;
                try {target.dispatchEvent(new Event('scroll',{bubbles:false}));} catch {}
                changed=true;
              }
            }
          }
          return changed;
        },{winY:typeof info._scrollY==='number'?info._scrollY:-1,containers:savedContainers}).catch(()=>false);
        if (moved) await delay(80);
      }
      // P1-45: Strictly verify data-testid/id uniqueness AND row context before retargeting so scrolled-out
      // virtualized table buttons NEVER silently retarget to Row 1!
      const found=await item.frame.evaluateHandle(({sel,targetId,targetTid,tag,type,role,name,ctx})=>{
        const norm=v=>String(v || '').replace(/\s+/g,' ').trim();
        const closestDeep=(el,s)=>{
          for (let cur=el;cur;cur=cur.assignedSlot || cur.parentElement || cur.getRootNode?.()?.host || null) {
            if (cur.matches?.(s)) return cur;
          }
          return null;
        };
        const rowCtxOf=el=>norm(closestDeep(el,'li,tr,[role=row],[role=listitem]')?.innerText || '');
        const ctxMatch=(el)=>{
          if (!ctx) return true;
          const rCtx=rowCtxOf(el);
          if (!rCtx) return false;
          if (rCtx===ctx) return true;
          return rCtx.includes(ctx.slice(0,60)) || ctx.includes(rCtx.slice(0,60));
        };
        const roots=[document];
        const seenRoots=new Set([document]);
        for (let i=0;i<roots.length && roots.length<512;i++) {
          const tw=document.createTreeWalker(roots[i],NodeFilter.SHOW_ELEMENT);
          for (let el=tw.nextNode();el && roots.length<512;el=tw.nextNode()) {
            if (el.shadowRoot && !seenRoots.has(el.shadowRoot)) {
              seenRoots.add(el.shadowRoot);
              roots.push(el.shadowRoot);
            }
          }
        }
        const idMatches=[],tidMatches=[],nameMatches=[];
        for (const r of roots) {
          for (const el of r.querySelectorAll(sel)) {
            if (!el.isConnected) continue;
            const elTag=el.tagName.toLowerCase();
            const elType=String(el.type || '').toLowerCase();
            if (elTag!==tag || elType!==type) continue;
            if (targetId && el.id===targetId) idMatches.push(el);
            if (targetTid && el.getAttribute?.('data-testid')===targetTid) tidMatches.push(el);
            const n=norm(el.getAttribute('aria-label') || Array.from(el.labels || [],l=>l.innerText).join(' ') || el.placeholder || el.title || (!el.isContentEditable && el.innerText) || el.name || el.id).slice(0,200);
            if (n===name) nameMatches.push(el);
          }
        }
        const pickUnique=list=>{
          if (!list.length) return null;
          if (list.length===1) {
            // Even for a single mounted match (e.g., virtualized viewport only renders Row 1 while target was Row 50),
            // verify row context whenever target originally lived inside a row!
            if (ctx && !ctxMatch(list[0])) return null;
            return list[0];
          }
          // Duplicate matches (e.g., repeated data-testid="row-delete" across rows): MUST disambiguate uniquely via ctx!
          if (!ctx) return null;
          const exact=list.filter(el=>rowCtxOf(el)===ctx);
          if (exact.length===1) return exact[0];
          const byCtx=list.filter(ctxMatch);
          if (byCtx.length===1) return byCtx[0];
          return null;
        };
        if (targetId) {
          const m=pickUnique(idMatches);
          if (m) return m;
          // If an explicit id was duplicated or mismatched context, do NOT silently guess another element.
          return null;
        }
        if (targetTid) {
          const m=pickUnique(tidMatches);
          if (m) return m;
          // Duplicate data-testid without unique row-context match -> refuse to guess Row 1!
          return null;
        }
        return pickUnique(nameMatches);
      },{sel:controls,targetId:info._id || null,targetTid:info._testid || null,tag:info.tag,type:info.type || '',role:info.role,name:info.name,ctx:info.context || ''});
      const elHandle=typeof found?.asElement==='function' ? found.asElement() : found;
      if (!elHandle) {await found?.dispose?.().catch(()=>{});return null;}
      const now=await elHandle.evaluate(inspectControls,{riskPolicy:runtimeRiskPolicySpec()}).catch(()=>null);
      if (now && now._rootId===info._rootId && now._rowKey===info._rowKey && now.tag===info.tag && now.type===info.type && now.role===info.role &&
          (!info.context || rowContextMatches(info.context,now.context)) &&
          (now.name===info.name || isDynamicLabelCompatible(info,now))) {
        await item.handle?.dispose?.().catch(()=>{});
        item.handle=elHandle;
        return now;
      }
      await elHandle.dispose?.().catch(()=>{});
      return null;
    } catch {return null;}
  }
  async function reference(row,ref,{allowTextChange=false}={}) {
    check(typeof ref==='string' && ref.length<80,'需传入快照中的 ref');
    const [viewId,slotStr]=ref.split('/');
    let resolvedView=row.views.get(viewId);
    let item=resolvedView?.items.get(ref);
    // P1-45: Resolve stable diff_only anchored refs (e.g. v1/5 after 6+ diff_only rounds) through latest view,
    // strictly only when the slot has NOT been mutated since viewId!
    if (!item && viewId && slotStr && row.diffAnchorViews?.has(viewId) && row.lastViewId && row.views.has(row.lastViewId)) {
      const slotNum=Number(slotStr);
      const reqViewNum=Number(viewId.slice(1)) || 0;
      const validSince=row.diffSlotValidSince?.get(slotNum) ?? 0;
      if (Number.isInteger(slotNum) && !row.diffSlotRemoved?.has(slotNum) && reqViewNum>=validSince) {
        const latestView=row.views.get(row.lastViewId);
        const anchored=latestView?.items.get(row.lastViewId+'/'+slotStr);
        const origMeta=row.diffSlotMeta?.get(slotNum);
        if (anchored && (!origMeta || (anchored.info?.tag===origMeta.tag && anchored.info?.type===origMeta.type && anchored.info?.role===origMeta.role))) {
          resolvedView=latestView;
          item=anchored;
        }
      }
    }
    check(item,'view_expired：请取得新的业务页快照');
    const release=retainView(resolvedView);
    try {
      check(!item.frame.isDetached?.() && item.docId===documentId(item.frame) && item.doc===item.frame.url() && item.origin===await permittedFrame(row,item.frame),'frame_changed：目标文档已经更换');
      if (!item.handle && item.pack) {
        item.handle=await item.pack.evaluateHandle((v,index)=>v.nodes[index],item.index);
      }
      check(item.handle,'view_expired：请取得新的业务页快照');
      let now=await item.handle.evaluate(inspectControls,{riskPolicy:runtimeRiskPolicySpec()});
      let retargeted=false;
      if (!now && !item.handle.isCdpHybrid) {
        // 1-shot scroll-and-retarget recovery for virtualized lists (react-window / AG-Grid / Feishu tables).
        const recovered=await tryRetargetVirtualizedRef(item);
        if (recovered) {now=recovered;retargeted=true;}
      }
      check(now && now._rootId===item.info._rootId && now._rowKey===item.info._rowKey && now.tag===item.info.tag && now.type===item.info.type && now.role===item.info.role &&
        (allowTextChange || now.name===item.info.name || ['status','alert'].includes(now.role) || isDynamicLabelCompatible(item.info,now)),
        'view_changed：目标控件已经变化');
      return {...item,now,view:resolvedView,...(retargeted?{retargeted:true}:{})};
    } finally {
      release();
    }
  }
  function workTarget(row,item,ref) {
    const info=item.now || item.info;
    return {surface:'work',tab_id:row.id,frame_id:frameState(item.frame).id,document_id:item.docId,
      ...(ref?{ref,observation_version:ref.split('/')[0]}:{}),
      element_id:info._nodeId ?? item.handle?.backendNodeId,role:info.role || info.tag,name:info.name};
  }
  async function resolveDirectTarget(row,s) {
    const frameSpec=s.document_id ?? s.frame;
    const scoped=frameSpec!=null;
    const frames=scoped?[await resolveTargetFrame(row,frameSpec)]:row.page.frames();
    const selector=s.selector?.trim(),text=(s.text ?? s.text_contains)?.trim();
    check(selector || text,'target_not_found：需要可见控件的文字或选择器');
    check(s.nth==null || Number.isInteger(s.nth) && s.nth>=0,'nth 需要从 0 开始的整数');
    const packs=[];
    try {
      const scans=await Promise.allSettled(frames.map(async frame=>{
        const doc=frame.url(),docId=documentId(frame);
        let origin;
        try {origin=await permittedFrame(row,frame);}
        catch (err) {
          if (scoped || frame===row.page.mainFrame()) throw err;
          if (err.review || /^(?:origin_unapproved|site_disabled|protected_page)\b/.test(err.message)) return null;
          throw err;
        }
        const pack=await frame.evaluateHandle(inspectControls,{direct:{selector,text,ctrlSel:controls,
          allowHiddenFile:['upload','upload_files'].includes(s.action)},riskPolicy:runtimeRiskPolicySpec()});
        packs.push(pack);
        const meta=await pack.evaluate(v=>({count:v.nodes.length,rank:v.rank,rootId:v.rootId,title:v.title}));
        const currentId=observedDocument(frame,meta.rootId,docId);
        check(!scoped || currentId===docId,'frame_changed：所选文档已更换，请重新观察');
        return {frame,doc,docId:currentId,origin,pack,...meta};
      }));
      const failed=scans.find(r=>r.status==='rejected');
      if (failed) throw failed.reason;
      const scanned=scans.map(r=>r.value).filter(Boolean);
      check(scanned.every(f=>!f.frame.isDetached?.() && documentId(f.frame)===f.docId && f.doc===f.frame.url()) &&
        (scoped || row.page.frames().every(f=>frames.includes(f))),'frame_changed：查找期间框架已更换');
      const found=scanned.filter(f=>f.count>0);
      check(found.length,'target_not_found：未找到匹配的可见目标元素');
      const rank=Math.min(...found.map(f=>f.rank));
      const groups=found.filter(f=>f.rank===rank);
      async function itemAt(group,index) {
        const handle=await group.pack.evaluateHandle((v,i)=>v.nodes[i],index);
        try {
          const now=await handle.evaluate(inspectControls,{riskPolicy:runtimeRiskPolicySpec()});
          check(now && now._rootId===group.rootId && group.docId===documentId(group.frame),'view_changed：匹配的控件已变化');
          return {frame:group.frame,doc:group.doc,docId:group.docId,origin:group.origin,handle,info:now,now};
        } catch (err) {await handle.dispose();throw err;}
      }
      if (groups.length>1 || (groups[0].count>1 && s.nth==null)) {
        // Retain the actual nodes shown in this small choice list. Reordering cannot redirect a chosen ref.
        const view={id:'c'+randomUUID(),packs:[],items:new Map()};
        const candidates=[];
        try {
          for (let i=0;candidates.length<24;i++) {
            const available=groups.filter(g=>i<g.count);
            if (!available.length) break;
            for (const group of available) {
              const item=await itemAt(group,i);
              const ref=view.id+'/'+(view.items.size+1);
              view.items.set(ref,item);
              candidates.push({...workTarget(row,item,ref),frame_name:item.frame.name?.() || '',title:group.title,
                url:sanitizeDiagUrl(item.doc),...(item.now.context?{context:item.now.context}:{}),nth:i});
              if (candidates.length===24) break;
            }
          }
          row.views.set(view.id,view);
          await trimViews(row,true);
        } catch (err) {await clearView(view);throw err;}
        throw Object.assign(Error('target_ambiguous：多个控件匹配，请使用候选 ref，或指定文档后使用 nth'),{
          candidates,candidate_count:groups.reduce((n,g)=>n+g.count,0)});
      }
      const index=s.nth ?? 0;
      check(index<groups[0].count,'target_not_found：指定文档内没有该序号的可见目标');
      return {...await itemAt(groups[0],index),ephemeral:true};
    } finally {await Promise.allSettled(packs.map(p=>p.dispose()));}
  }
  async function expect(row,condition,guard,subject=null,probeOnly=false) {
    const frameSpec=condition?.document_id ?? condition?.frame;
    const scopedFrame=frameSpec!=null?await resolveTargetFrame(row,frameSpec):(condition?.selector!==undefined?subject?.frame:null);
    const scopedId=frameSpec!=null && scopedFrame?documentId(scopedFrame):subject?.docId;
    const resultFrame=()=>{
      if (!scopedFrame) return row.page.mainFrame();
      check(!scopedFrame.isDetached?.() && documentId(scopedFrame)===scopedId,'frame_changed：结果区所属文档已更换');
      return scopedFrame;
    };
    check(condition && typeof condition==='object','请提供要等待的结果');
    const timeout=condition.timeout_ms??3500;
    check(Number.isInteger(timeout) && timeout>=100 && timeout<=6500,'预期结果等待范围无效');
    const hasPageCond=typeof condition.text==='string' && condition.text.trim() ||
      typeof condition.not_text==='string' && condition.not_text.trim() ||
      typeof condition.url==='string' ||
      typeof condition.url_contains==='string' && condition.url_contains.trim() ||
      typeof condition.title_contains==='string' && condition.title_contains.trim() ||
      typeof condition.not_exists==='string' && condition.not_exists.trim();
    if (condition.ref===undefined && condition.selector===undefined) {
      check(condition.value===undefined && condition.changed_from===undefined && hasPageCond,
        '整页等待需要文字、否定文字、消失选择器、标题或 URL 条件');
      const expectedUrl=condition.url===undefined?undefined:parseUrl(condition.url).href;
      const end=Date.now()+timeout;
      do {
        await guard();
        const frame=resultFrame();
        try {
          await permittedFrame(row,frame);
          const before=frame.url();
          const urlOk=(!expectedUrl || expectedUrl===before) && (!condition.url_contains || before.includes(condition.url_contains));
          const titleStr=condition.title_contains ? await row.page.title() : '';
          const titleOk=!condition.title_contains || titleStr.includes(condition.title_contains);
          let domOk=true;
          if (condition.text || condition.not_text || typeof condition.not_exists==='string') {
            domOk=await frame.evaluate(({text,notText,notExistsSel})=>{
              const skipTextTags=new Set(['SCRIPT','STYLE','NOSCRIPT','TEMPLATE','SVG']);
              const nextAnc=el=>el?.assignedSlot || el?.parentElement || el?.getRootNode?.()?.host || null;
              const isVis=el=>{
                if (!el || !el.isConnected) return false;
                if (typeof el.checkVisibility==='function') {
                  try {if (!el.checkVisibility({checkVisibilityCSS:true})) return false;} catch {}
                }
                const seenAnc=new Set();
                for (let cur=el;cur && cur.nodeType===1 && !seenAnc.has(cur);cur=nextAnc(cur)) {
                  seenAnc.add(cur);
                  if (cur.hidden) return false;
                  const st=getComputedStyle(cur);
                  if (st.display==='none' || st.visibility==='hidden') return false;
                }
                const b=el.getBoundingClientRect?.();
                return Boolean(b && b.width>0 && b.height>0);
              };
              const roots=[document];
              const seenRoots=new Set([document]);
              if (typeof document.createTreeWalker==='function' && typeof NodeFilter!=='undefined') {
                for (let i=0;i<roots.length && roots.length<64;i++) {
                  try {
                    const tw=document.createTreeWalker(roots[i],NodeFilter.SHOW_ELEMENT);
                    for (let el=tw.nextNode();el && roots.length<64;el=tw.nextNode()) {
                      if (el.shadowRoot && !seenRoots.has(el.shadowRoot)) {seenRoots.add(el.shadowRoot);roots.push(el.shadowRoot);}
                    }
                  } catch {}
                }
              }
              const collectText=()=>{
                const parts=[];
                const light=document.body?.innerText || '';
                if (light) parts.push(light);
                const visitedSr=new Set();
                const walkSr=node=>{
                  if (!node) return;
                  if (node.nodeType===3) {
                    const chunk=String(node.nodeValue || '').replace(/\s+/g,' ').trim();
                    if (chunk) parts.push(chunk);
                    return;
                  }
                  if (node.nodeType===11) {
                    if (visitedSr.has(node)) return;
                    visitedSr.add(node);
                    for (const c of node.childNodes || []) walkSr(c);
                    return;
                  }
                  if (node.nodeType!==1 || skipTextTags.has(node.tagName) || !isVis(node)) return;
                  if (node.tagName==='SLOT') {
                    const assigned=typeof node.assignedNodes==='function'?node.assignedNodes({flatten:true}):[];
                    if (assigned && assigned.length) return;
                  }
                  if (node.shadowRoot) walkSr(node.shadowRoot);
                  for (const c of node.childNodes || []) walkSr(c);
                };
                for (let i=1;i<roots.length;i++) {
                  const sr=roots[i];
                  if (sr.host && isVis(sr.host)) walkSr(sr);
                }
                return parts.join('\n');
              };
              if (notExistsSel) {
                let anyVis=false;
                for (const r of roots) {
                  for (const el of (r.querySelectorAll?.(notExistsSel) || [])) {
                    if (isVis(el)) {anyVis=true;break;}
                  }
                  if (anyVis) break;
                }
                if (anyVis) return false;
              }
              if (text || notText) {
                const bodyText=collectText();
                if (text && !bodyText.includes(text)) return false;
                if (notText && bodyText.includes(notText)) return false;
              }
              return true;
            },{text:condition.text || null,notText:condition.not_text || null,notExistsSel:typeof condition.not_exists==='string'?condition.not_exists.trim():null});
          }
          if (urlOk && titleOk && domOk && frame.url()===before) {
            return {url:before,...(condition.text?{matched_text:condition.text}:{}),...(condition.not_text?{absent_text:condition.not_text}:{}),...(condition.not_exists?{not_exists:true}:{}),...(condition.title_contains?{title:titleStr}:{})};
          }
        } catch(error) {
          if (!/execution context was destroyed|frame_changed：观察期间页面已导航/i.test(error.message)) throw error;
        }
        if (probeOnly) return null;
        await delay(80);
      } while (Date.now()<end);
      throw Error('expectation_timeout：工作页尚未满足预期条件');
    }
    if (condition.selector!==undefined && condition.ref===undefined) {
      check(typeof condition.selector==='string' && condition.selector.trim() &&
        (condition.not_exists===true || typeof condition.value==='string' || typeof condition.text==='string' || typeof condition.not_text==='string' || typeof condition.changed_from==='string'),
        'selector 等待需要 not_exists 或可比较的值/文字条件');
      const sel=condition.selector.trim();
      const end=Date.now()+timeout;
      do {
        await guard();
        const frame=resultFrame();
        try {
          await permittedFrame(row,frame);
          const probe=await frame.evaluate(({s,notExistsSel})=>{
            const nextAnc=el=>el?.assignedSlot || el?.parentElement || el?.getRootNode?.()?.host || null;
            const isVis=el=>{
              if (!el || !el.isConnected) return false;
              if (typeof el.checkVisibility==='function') {
                try {if (!el.checkVisibility({checkVisibilityCSS:true})) return false;} catch {}
              }
              const seenAnc=new Set();
              for (let cur=el;cur && cur.nodeType===1 && !seenAnc.has(cur);cur=nextAnc(cur)) {
                seenAnc.add(cur);
                if (cur.hidden) return false;
                const st=getComputedStyle(cur);
                if (st.display==='none' || st.visibility==='hidden') return false;
              }
              const b=el.getBoundingClientRect?.();
              return Boolean(b && b.width>0 && b.height>0);
            };
            const roots=[document];
            const seenRoots=new Set([document]);
            for (let i=0;i<roots.length && roots.length<64;i++) {
              try {
                const tw=document.createTreeWalker(roots[i],NodeFilter.SHOW_ELEMENT);
                for (let el=tw.nextNode();el && roots.length<64;el=tw.nextNode()) {
                  if (el.shadowRoot && !seenRoots.has(el.shadowRoot)) {seenRoots.add(el.shadowRoot);roots.push(el.shadowRoot);}
                }
              } catch {}
            }
            if (notExistsSel) {
              for (const r of roots) {
                for (const el of (r.querySelectorAll?.(notExistsSel) || [])) {
                  if (isVis(el)) return {exists:false,blockedByNotExists:true};
                }
              }
            }
            let found=null;
            for (const r of roots) {
              for (const el of (r.querySelectorAll?.(s) || [])) {
                if (isVis(el)) {
                  if (found) throw Error('target_ambiguous：结果选择器匹配多个控件');
                  found=el;
                }
              }
            }
            if (!found) return {exists:false};
            const txt=String(found.innerText ?? found.textContent ?? '').replace(/\s+/g,' ').trim();
            const val=typeof found.value==='string'?found.value:txt;
            return {exists:true,text:txt,value:val};
          },{s:sel,notExistsSel:typeof condition.not_exists==='string' && condition.not_exists.trim() ? condition.not_exists.trim() : null});
          if (probe.blockedByNotExists) {
            if (probeOnly) return null;
            await delay(70);
            continue;
          }
          if (condition.not_exists===true) {
            if (!probe.exists) return {selector:sel,not_exists:true};
          } else if (probe.exists) {
            const actual=probe.value ?? probe.text;
            if ((condition.value===undefined || actual===condition.value) &&
                (condition.text===undefined || probe.text.includes(condition.text)) &&
                (condition.not_text===undefined || !probe.text.includes(condition.not_text)) &&
                (condition.changed_from===undefined || actual!==condition.changed_from && !!actual)) {
              return {selector:sel,document_id:documentId(frame),value:actual.slice(0,1200),text:probe.text.slice(0,1200)};
            }
          }
        } catch(error) {
          if (!/execution context was destroyed|frame_changed：观察期间页面已导航/i.test(error.message)) throw error;
        }
        if (probeOnly) return null;
        await delay(70);
      } while (Date.now()<end);
      throw Error('expectation_timeout：指定选择器尚未满足预期条件');
    }
    check(typeof condition.ref==='string' && condition.url===undefined &&
      (condition.not_exists===true || typeof condition.value==='string' || typeof condition.text==='string' || typeof condition.not_text==='string' || typeof condition.changed_from==='string'),'需要可比较的控件预期值');
    const end=Date.now()+timeout;
    do {
      await guard();
      if (condition.not_exists===true) {
        try {
          await reference(row,condition.ref,{allowTextChange:true});
        } catch(err) {
          if (/view_changed/.test(String(err?.message || ''))) return {ref:condition.ref,not_exists:true};
          throw err;
        }
        if (probeOnly) return null;
        await delay(65);
        continue;
      }
      const {now,docId,frame}=await reference(row,condition.ref,{allowTextChange:true});
      if (frameSpec!=null) check(frame===resultFrame(),'frame_changed：结果引用与指定文档不一致');
      const actual=now.value??now.text;
      if ((condition.value===undefined || actual===condition.value) &&
          (condition.text===undefined || now.text.includes(condition.text)) &&
          (condition.not_text===undefined || !now.text.includes(condition.not_text)) &&
          (condition.changed_from===undefined || actual!==condition.changed_from && !!actual))
        return {ref:condition.ref,document_id:docId,value:actual,text:now.text};
      if (probeOnly) return null;
      await delay(65);
    } while (Date.now()<end);
    throw Error('expectation_timeout：尚未在指定结果区读到预期值');
  }
  const VALID_STEP_ACTIONS=['click','fill','select','press_key','wait','wait_download','wait_response','read','extract','hover','scroll','scroll_until','drag','upload','upload_files','set_viewport','back','forward','reload'];
  function normalizeStep(raw) {
    if (!raw || typeof raw!=='object' || Array.isArray(raw)) return raw;
    const out={...raw};
    if (out.document_id!=null) out.frame=out.document_id;
    if (out.ref===undefined) {
      const refAlias=raw.target ?? raw.element ?? raw.control_ref;
      if (typeof refAlias==='string') out.ref=refAlias;
    }
    const rawAct=typeof (raw.action ?? raw.type ?? raw.op)==='string'
      ? String(raw.action ?? raw.type ?? raw.op).trim().toLowerCase()
      : '';
    let action=rawAct;
    if (['key','keypress','hotkey'].includes(rawAct) || (rawAct==='press' && (typeof raw.key==='string' || typeof raw.value==='string'))) {
      action='press_key';
    } else if (['tap','click_link','click_button','open_link','press'].includes(rawAct) || (rawAct==='download' && typeof out.ref==='string')) {
      action='click';
    } else if (['type','input','set_value','enter_text'].includes(rawAct)) {
      action='fill';
    } else if (['wait_for_download','await_download','download'].includes(rawAct)) {
      action='wait_download';
    } else if (['wait_for_response','await_response'].includes(rawAct)) {
      action='wait_response';
    } else if (['read_text','get_text','read_value','read_field'].includes(rawAct)) {
      action='read';
    } else if (['extract_text','extract_table'].includes(rawAct)) {
      action='extract';
      if (rawAct==='extract_table' && out.table===undefined) out.table=true;
    } else if (rawAct==='go_back') {
      action='back';
    } else if (rawAct==='go_forward') {
      action='forward';
    } else if (rawAct==='refresh') {
      action='reload';
    } else if (!action) {
      if (typeof raw.click==='string') {action='click';out.ref??=raw.click;}
      else if (typeof raw.fill==='string') {action='fill';out.ref??=raw.fill;}
    }
    if (action==='fill' && out.value===undefined && typeof raw.text==='string' && (out.ref!==undefined || out.selector!==undefined)) out.value=raw.text;
    if (action==='press_key' && out.value===undefined && typeof raw.key==='string') out.value=raw.key;
    if ((action==='scroll' || action==='scroll_until') && out.value===undefined && typeof raw.direction==='string') out.value=raw.direction;
    if (action==='select' && out.value===undefined && typeof raw.option==='string') out.value=raw.option;
    if ((action==='upload' || action==='upload_files') && out.path===undefined && typeof raw.file_path==='string') out.path=raw.file_path;
    if ((action==='upload' || action==='upload_files') && out.paths===undefined) {
      const arr=Array.isArray(raw.files)?raw.files:(Array.isArray(raw.upload_files)?raw.upload_files:null);
      if (arr) out.paths=arr;
    }
    if (action==='click' && out.click_count===undefined && Number.isInteger(raw.clicks)) out.click_count=raw.clicks;
    if (action==='drag' && out.point_1000===undefined && Array.isArray(raw.from_point_1000)) out.point_1000=raw.from_point_1000;
    out.action=action;
    return out;
  }
  function normalizeWorkClickOpts(s) {
    const button=String(s.button || 'left').trim().toLowerCase();
    check(['left','right','middle'].includes(button),'click button 仅支持 left、right 或 middle');
    const rawCount=s.click_count ?? s.clicks ?? 1;
    const clickCount=Number(rawCount);
    check(Number.isInteger(clickCount) && clickCount>=1 && clickCount<=3,'click_count 需为 1、2 或 3');
    const modAlias={alt:'Alt',control:'Control',ctrl:'Control',meta:'Meta',cmd:'Meta',win:'Meta',shift:'Shift'};
    const modifiers=[];
    if (s.modifiers!==undefined) {
      check(Array.isArray(s.modifiers) && s.modifiers.length<=4,'modifiers 需为不超过 4 项的数组');
      for (const m of s.modifiers) {
        const canon=modAlias[String(m || '').trim().toLowerCase()];
        check(Boolean(canon),'不支持的点击修饰键：'+m);
        if (!modifiers.includes(canon)) modifiers.push(canon);
      }
    }
    return {button,clickCount,modifiers};
  }
  function parseWorkScrollSpec(s) {
    const hasDeltaX=s.delta_x!==undefined && s.delta_x!==null;
    const hasDeltaY=s.delta_y!==undefined && s.delta_y!==null;
    const rawDir=s.direction!==undefined ? s.direction : s.value;
    const dir=rawDir!==undefined && rawDir!==null && String(rawDir).trim() ? String(rawDir).trim().toLowerCase() : null;
    if (dir) check(['up','down','left','right'].includes(dir),'滚动方向使用 up、down、left 或 right');
    if (hasDeltaX) check(Number.isFinite(Number(s.delta_x)) && Math.abs(Number(s.delta_x))<=10000,'delta_x 需在 -10000 至 10000 之间');
    if (hasDeltaY) check(Number.isFinite(Number(s.delta_y)) && Math.abs(Number(s.delta_y))<=10000,'delta_y 需在 -10000 至 10000 之间');
    check(Boolean(dir || hasDeltaX || hasDeltaY),'滚动需要 direction (up/down/left/right) 或 delta_x/delta_y');
    const dx=hasDeltaX?Math.round(Number(s.delta_x)):0;
    const dy=hasDeltaY?Math.round(Number(s.delta_y)):0;
    const horizontal=Boolean(hasDeltaX || dir==='left' || dir==='right');
    return {dir:dir || (horizontal?(dx<0?'left':'right'):(dy<0?'up':'down')),horizontal,hasDeltaX,hasDeltaY,dx,dy};
  }
  async function applyRowViewport(row,opts) {
    const width=Number(opts?.width);
    const height=Number(opts?.height);
    check(Number.isInteger(width) && width>=320 && width<=3840,'viewport width 需为 320 至 3840 之间的整数');
    check(Number.isInteger(height) && height>=240 && height<=2160,'viewport height 需为 240 至 2160 之间的整数');
    let dsf=null;
    if (opts?.device_scale_factor!==undefined && opts?.device_scale_factor!==null) {
      const n=Number(opts.device_scale_factor);
      check(Number.isFinite(n) && n>=0.5 && n<=4,'device_scale_factor 需为 0.5 至 4 之间的数值');
      dsf=n;
    }
    if (typeof row.page.setViewportSize==='function') {
      await row.page.setViewportSize({width,height});
    }
    if (dsf!==null && typeof row.context?.newCDPSession==='function') {
      try {
        if (!row.emulationCdp) row.emulationCdp=await row.context.newCDPSession(row.page);
        await row.emulationCdp.send('Emulation.setDeviceMetricsOverride',{
          width,height,deviceScaleFactor:dsf,mobile:false
        });
      } catch {}
    } else if (row.emulationCdp) {
      try {
        await row.emulationCdp.send('Emulation.clearDeviceMetricsOverride');
      } catch {}
      const oldEmul=row.emulationCdp;
      row.emulationCdp=null;
      await oldEmul.detach?.().catch(()=>{});
    }
    for (const v of row.views.values()) void clearView(v);
    row.views.clear();
    row.viewport={width,height,...(dsf!==null?{device_scale_factor:dsf}:{})};
    const sess=sessions.get(row.sessionId);
    if (sess) sess.viewport=row.viewport;
    let actualDpr=dsf ?? 1;
    try {
      const m=await row.page.mainFrame().evaluate(()=>({w:innerWidth,h:innerHeight,dpr:typeof devicePixelRatio==='number'?devicePixelRatio:1}));
      if (Number.isFinite(m?.dpr)) actualDpr=m.dpr;
    } catch {}
    return {width,height,device_scale_factor:actualDpr};
  }
  async function dispatchWorkHtml5DragAtPoints(frame,sx,sy,tx,ty) {
    return await frame.evaluate(({x1,y1,x2,y2})=>{
      const deep=(px,py)=>{
        let root=document,el=null;
        for (let d=0;d<16;d++) {
          const h=root?.elementFromPoint?.(px,py);
          if (!h || h===el) break;
          el=h;
          if (el.shadowRoot) root=el.shadowRoot; else break;
        }
        return el;
      };
      const rawSrc=deep(x1,y1) || document.body;
      const src=rawSrc.closest?.('[draggable="true"]') || rawSrc;
      const dst=deep(x2,y2) || document.body;
      const dt=typeof DataTransfer==='function'?new DataTransfer():null;
      const mk=(type,cx,cy)=>{
        if (typeof DragEvent==='function') {
          return new DragEvent(type,{clientX:cx,clientY:cy,bubbles:true,cancelable:true,composed:true,...(dt?{dataTransfer:dt}:{})});
        }
        const ev=new Event(type,{bubbles:true,cancelable:true,composed:true});
        try {Object.defineProperty(ev,'dataTransfer',{value:dt});} catch {}
        return ev;
      };
      src.dispatchEvent(mk('dragstart',x1,y1));
      src.dispatchEvent(mk('drag',x1,y1));
      dst.dispatchEvent(mk('dragenter',x2,y2));
      dst.dispatchEvent(mk('dragover',x2,y2));
      dst.dispatchEvent(mk('drop',x2,y2));
      src.dispatchEvent(mk('dragend',x2,y2));
      return {data_types:dt?Array.from(dt.types || []):[],events:['dragstart','drag','dragenter','dragover','drop','dragend']};
    },{x1:sx,y1:sy,x2:tx,y2:ty});
  }
  function isWorkOptionalRecoverableError(err) {
    if (!err || err.review) return false;
    const msg=String(err.message || err);
    if (/credential_protected|origin_unapproved|site_disabled|upload_scope_denied|point_inspect_failed|active_element_inspect_failed|操作已取消|权限已经变更|permission|needs_user_login|needs_financial|needs_destructive|Aborted|AbortError/i.test(msg)) return false;
    return /target_not_found|view_expired|view_changed|expectation_timeout|scroll_until_not_found|wait_response_timeout|不可操作|未找到|no_match|not_found|detached|frame_changed/i.test(msg);
  }
  function sanitizeResponseUrl(rawUrl) {
    try {
      const u=new URL(String(rawUrl || ''));
      const path=u.pathname.split('/').map(seg=>seg.length>40?'…':seg).join('/').slice(0,240);
      return u.origin+path;
    } catch {return '';}
  }
  function parseWorkResponseSpec(s) {
    const rawRegex=typeof (s.url_regex ?? s.url_pattern)==='string' ? String(s.url_regex ?? s.url_pattern).trim() : '';
    const rawContains=typeof (s.url_contains ?? s.url ?? s.match)==='string' ? String(s.url_contains ?? s.url ?? s.match).trim() : '';
    check(Boolean(rawRegex || rawContains),'wait_response 需要 url_regex/url_pattern 或 url_contains/url 条件');
    let regex=null;
    if (rawRegex) {
      check(rawRegex.length<=240,'wait_response url_regex 过长');
      try {regex=new RegExp(rawRegex);} catch {throw Error('wait_response url_regex 无效');}
    }
    const timeout=s.timeout_ms ?? 6500;
    check(Number.isInteger(timeout) && timeout>=100 && timeout<=30000,'wait_response 超时范围为 100 至 30000 毫秒');
    const methodFilter=typeof s.method==='string' && s.method.trim() ? s.method.trim().toUpperCase() : null;
    const statusSpec=s.status ?? s.status_code ?? s.status_codes ?? s.expected_status;
    let statusPredicate=code=>code>=200 && code<400;
    if (typeof statusSpec==='number' && Number.isInteger(statusSpec)) {
      statusPredicate=code=>code===statusSpec;
    } else if (Array.isArray(statusSpec) && statusSpec.length) {
      const allowedCodes=new Set(statusSpec.map(Number).filter(Number.isInteger));
      check(allowedCodes.size>0,'wait_response status 列表无效');
      statusPredicate=code=>allowedCodes.has(code);
    } else if (typeof statusSpec==='string' && statusSpec.trim()) {
      const st=statusSpec.trim().toLowerCase();
      const rangeM=/^(\d{3})\s*-\s*(\d{3})$/.exec(st);
      if (st==='2xx' || st==='ok') statusPredicate=code=>code>=200 && code<300;
      else if (st==='3xx') statusPredicate=code=>code>=300 && code<400;
      else if (st==='4xx') statusPredicate=code=>code>=400 && code<500;
      else if (st==='5xx') statusPredicate=code=>code>=500 && code<600;
      else if (rangeM) {const lo=Number(rangeM[1]),hi=Number(rangeM[2]);statusPredicate=code=>code>=lo && code<=hi;}
      else if (/^\d{3}$/.test(st)) {const num=Number(st);statusPredicate=code=>code===num;}
      else if (st==='any') statusPredicate=()=>true;
      else throw Error('wait_response status 条件无效');
    }
    const matches=rec=>{
      if (!rec) return false;
      const urlStr=String(rec.url || '');
      const safeStr=String(rec.safeUrl || '');
      if (regex && !regex.test(urlStr) && !regex.test(safeStr)) return false;
      if (rawContains && !urlStr.includes(rawContains) && !safeStr.includes(rawContains)) return false;
      if (methodFilter && String(rec.method || '').toUpperCase()!==methodFilter) return false;
      if (!statusPredicate(Number(rec.status))) return false;
      return true;
    };
    return {regex,rawContains,methodFilter,timeout,matches};
  }
  function armWorkResponseWaiter(row,rawStep) {
    const s=normalizeStep(rawStep);
    if (!s || s.action!=='wait_response') return null;
    let spec;
    try {spec=parseWorkResponseSpec(s);} catch {return null;}
    const sinceTs=Date.now();
    let settled=false,matched=null;
    const listeners=new Set();
    const resolveWith=rec=>{
      if (settled) return;
      settled=true;
      matched=rec;
      cleanup();
      for (const fn of listeners) {try {fn(rec);} catch {}}
      listeners.clear();
    };
    const waiter=rec=>{if (spec.matches(rec)) resolveWith(rec);};
    row.responseWaiters?.add(waiter);
    let pwPromise=null;
    if (typeof row.page?.waitForResponse==='function') {
      pwPromise=row.page.waitForResponse(resp=>{
        try {
          const urlStr=String(resp.url?.() || '');
          const rec={
            url:urlStr,
            safeUrl:sanitizeResponseUrl(urlStr),
            method:String(resp.request?.()?.method?.() || 'GET').toUpperCase(),
            resource:String(resp.request?.()?.resourceType?.() || ''),
            status:Number(resp.status?.() || 0),
            ts:Date.now()
          };
          return spec.matches(rec);
        } catch {return false;}
      },{timeout:spec.timeout+3000}).then(resp=>{
        const urlStr=String(resp.url?.() || '');
        resolveWith({
          url:urlStr,
          safeUrl:sanitizeResponseUrl(urlStr),
          method:String(resp.request?.()?.method?.() || 'GET').toUpperCase(),
          resource:String(resp.request?.()?.resourceType?.() || ''),
          status:Number(resp.status?.() || 0),
          ts:Date.now(),
          via:'playwright_waitForResponse'
        });
      }).catch(()=>{});
    }
    const cleanup=()=>{row.responseWaiters?.delete(waiter);};
    return {
      row,sinceTs,spec,
      getMatched:()=>matched,
      onMatch:fn=>{if (settled && matched) fn(matched); else listeners.add(fn);},
      cancel:()=>{settled=true;listeners.clear();cleanup();}
    };
  }
  async function waitWorkResponse(row,s,guard,preArmed=null) {
    const spec=parseWorkResponseSpec(s);
    await guard();
    await permittedFrame(row,row.page.mainFrame());
    const useArmed=preArmed && preArmed.row===row ? preArmed : null;
    const formatEv=rec=>({
      url:rec.safeUrl || sanitizeResponseUrl(rec.url),
      method:rec.method || 'GET',
      status:rec.status,
      ...(rec.resource?{resource:rec.resource}:{}),
      ...(rec.via?{via:rec.via}:{})
    });
    if (useArmed?.getMatched()) {
      useArmed.cancel();
      return formatEv(useArmed.getMatched());
    }
    const sinceTs=useArmed ? useArmed.sinceTs : (Date.now()-250);
    const recentHit=(row.recentResponses || []).slice().reverse().find(r=>r.ts>=sinceTs && spec.matches(r));
    if (recentHit) {
      useArmed?.cancel();
      return formatEv(recentHit);
    }
    let timer=null,guardTimer=null,pwDone=false;
    const cleanups=[];
    try {
      const hit=await new Promise((resolve,reject)=>{
        let finished=false;
        const done=(err,val)=>{
          if (finished) return;
          finished=true;
          if (timer) {clearTimeout(timer);timer=null;}
          if (guardTimer) {clearInterval(guardTimer);guardTimer=null;}
          if (err) reject(err); else resolve(val);
        };
        if (useArmed) {
          useArmed.onMatch(rec=>done(null,rec));
        }
        const onEvent=rec=>{if (spec.matches(rec)) done(null,rec);};
        row.responseWaiters?.add(onEvent);
        cleanups.push(()=>row.responseWaiters?.delete(onEvent));
        if (!useArmed && typeof row.page?.waitForResponse==='function') {
          row.page.waitForResponse(resp=>{
            try {
              const urlStr=String(resp.url?.() || '');
              const rec={
                url:urlStr,
                safeUrl:sanitizeResponseUrl(urlStr),
                method:String(resp.request?.()?.method?.() || 'GET').toUpperCase(),
                resource:String(resp.request?.()?.resourceType?.() || ''),
                status:Number(resp.status?.() || 0),
                ts:Date.now()
              };
              return spec.matches(rec);
            } catch {return false;}
          },{timeout:spec.timeout}).then(resp=>{
            pwDone=true;
            const urlStr=String(resp.url?.() || '');
            done(null,{
              url:urlStr,
              safeUrl:sanitizeResponseUrl(urlStr),
              method:String(resp.request?.()?.method?.() || 'GET').toUpperCase(),
              resource:String(resp.request?.()?.resourceType?.() || ''),
              status:Number(resp.status?.() || 0),
              ts:Date.now(),
              via:'playwright_waitForResponse'
            });
          }).catch(err=>{
            if (!finished && !pwDone && /Target page, context or browser has been closed/i.test(String(err?.message || ''))) {
              done(err);
            }
          });
        }
        guardTimer=setInterval(()=>{
          void guard().catch(err=>done(err));
        },250);
        guardTimer.unref?.();
        timer=setTimeout(()=>done(Error('wait_response_timeout：等待指定后端响应超时 ('+spec.timeout+'ms)')),spec.timeout);
        timer.unref?.();
      });
      await guard();
      await permittedFrame(row,row.page.mainFrame());
      return formatEv(hit);
    } finally {
      useArmed?.cancel();
      for (const fn of cleanups) {try {fn();} catch {}}
    }
  }
  async function checkWorkStepCondition(row,s,guard) {
    const hasIfExists=s.if_exists!==undefined && s.if_exists!==null && s.if_exists!==false;
    const hasIfText=s.if_text!==undefined && s.if_text!==null && s.if_text!==false;
    if (!hasIfExists && !hasIfText) return {met:true};
    await guard();
    const resolveCondFrame=async fIdx=>fIdx!=null ? await resolveTargetFrame(row,fIdx) : row.page.mainFrame();
    if (hasIfExists) {
      const spec=s.if_exists===true
        ? {ref:s.ref,selector:s.selector,text:s.text ?? s.text_contains}
        : (typeof s.if_exists==='string'
          ? (/^v\d+\/\d+$/.test(s.if_exists.trim()) ? {ref:s.if_exists.trim()} : {selector:s.if_exists.trim()})
          : (s.if_exists && typeof s.if_exists==='object' ? s.if_exists : null));
      check(spec && (spec.ref || spec.selector || spec.text),'if_exists 条件需要 ref、selector 或 text');
      if (spec.ref) {
        try {
          await reference(row,spec.ref,{allowTextChange:true});
        } catch(err) {
          if (err?.review) throw err;
          if (/view_expired|view_changed|frame_changed/i.test(String(err?.message || ''))) {
            return {met:false,condition:'if_exists',target:spec.ref};
          }
          throw err;
        }
      } else {
        const targetFrame=await resolveCondFrame(spec.frame ?? s.frame);
        await permittedFrame(row,targetFrame);
        const found=await targetFrame.evaluate(({sel,txt})=>{
          const norm=v=>String(v || '').replace(/\s+/g,' ').trim();
          const roots=[document];
          const seen=new Set([document]);
          if (typeof document.createTreeWalker==='function' && typeof NodeFilter!=='undefined') {
            for (let i=0;i<roots.length && roots.length<32;i++) {
              try {
                const tw=document.createTreeWalker(roots[i],NodeFilter.SHOW_ELEMENT);
                for (let el=tw.nextNode();el && roots.length<32;el=tw.nextNode()) {
                  if (el.shadowRoot && !seen.has(el.shadowRoot)) {seen.add(el.shadowRoot);roots.push(el.shadowRoot);}
                }
              } catch {}
            }
          }
          const vis=el=>{
            if (!el || !el.isConnected) return false;
            const r=el.getBoundingClientRect?.();
            return Boolean(r && r.width>0 && r.height>0 && getComputedStyle(el).visibility!=='hidden');
          };
          if (sel) {
            for (const r of roots) {
              let list=[];
              try {list=r.querySelectorAll(sel);} catch {return false;}
              for (const el of list) {
                if (!vis(el)) continue;
                if (!txt || norm(el.innerText ?? el.textContent ?? '').includes(txt)) return true;
              }
            }
            return false;
          }
          if (txt) {
            let bodyText=document.body?.innerText || '';
            for (let i=1;i<roots.length;i++) bodyText+='\n'+(roots[i].textContent || '');
            return bodyText.includes(txt);
          }
          return false;
        },{sel:typeof spec.selector==='string'?spec.selector.trim():null,txt:typeof spec.text==='string'?spec.text.trim():null});
        if (!found) return {met:false,condition:'if_exists',target:spec.selector || spec.text};
      }
    }
    if (hasIfText) {
      const spec=typeof s.if_text==='string'
        ? {text:s.if_text}
        : (s.if_text && typeof s.if_text==='object' ? s.if_text : null);
      check(spec && typeof spec.text==='string' && spec.text.length>0,'if_text 条件需要非空字符串');
      if (spec.ref) {
        try {
          const {now}=await reference(row,spec.ref,{allowTextChange:true});
          const actual=String(now.text ?? now.value ?? now.name ?? '');
          if (!actual.includes(spec.text)) return {met:false,condition:'if_text',target:spec.text};
        } catch(err) {
          if (err?.review) throw err;
          return {met:false,condition:'if_text',target:spec.text};
        }
      } else {
        const targetFrame=await resolveCondFrame(spec.frame ?? s.frame);
        await permittedFrame(row,targetFrame);
        const matched=await targetFrame.evaluate(({sel,needle})=>{
          const roots=[document];
          const seen=new Set([document]);
          if (typeof document.createTreeWalker==='function' && typeof NodeFilter!=='undefined') {
            for (let i=0;i<roots.length && roots.length<32;i++) {
              try {
                const tw=document.createTreeWalker(roots[i],NodeFilter.SHOW_ELEMENT);
                for (let el=tw.nextNode();el && roots.length<32;el=tw.nextNode()) {
                  if (el.shadowRoot && !seen.has(el.shadowRoot)) {seen.add(el.shadowRoot);roots.push(el.shadowRoot);}
                }
              } catch {}
            }
          }
          if (sel) {
            for (const r of roots) {
              let list=[];
              try {list=r.querySelectorAll(sel);} catch {return false;}
              for (const el of list) {
                const b=el.getBoundingClientRect?.();
                if (!b || b.width<=0 || b.height<=0 || getComputedStyle(el).visibility==='hidden') continue;
                if (String(el.innerText ?? el.textContent ?? '').includes(needle)) return true;
              }
            }
            return false;
          }
          let out=document.body?.innerText || '';
          for (let i=1;i<roots.length;i++) out+='\n'+(roots[i].textContent || '');
          return out.includes(needle);
        },{sel:typeof spec.selector==='string'?spec.selector.trim():null,needle:spec.text});
        if (!matched) return {met:false,condition:'if_text',target:spec.text};
      }
    }
    return {met:true};
  }
  async function step(row,s,guard,recordDispatch,project,next,approval,preArmedResponse=null) {
    let dispatchTarget;
    const begin=()=>recordDispatch(dispatchTarget);
    const readOutcome=async subject=>{
      try {return await expect(row,s.expect,guard,subject);}
      catch (error) {throw Object.assign(error,{dispatched:true,target:dispatchTarget});}
    };
    s=normalizeStep(s);
    next=next?normalizeStep(next):next;
    check(s && VALID_STEP_ACTIONS.includes(s.action),
      '未知工作页动作（支持：'+VALID_STEP_ACTIONS.join('/')+'）');
    if (s.action==='wait_download') {
      const watch=row.downloadWatch;
      const timeout=s.timeout_ms??6500;
      check(Number.isInteger(timeout) && timeout>=100 && timeout<=15000,'下载等待范围为 100 至 15000 毫秒');
      if (!watch) {
        const matchName=s.filename;
        check(matchName===undefined || typeof matchName==='string' && matchName && matchName===basename(matchName),'请提供本次导出的文件名');
        const startAt=Date.now(),end=startAt+timeout,idleEnd=startAt+Math.min(timeout,600),recentWindow=60000;
        do {
          await guard();
          const now=Date.now();
          const candidates=row.downloads.filter(d=>{
            const meta=downloadMeta.get(d);
            const age=now-(meta?.completedAt ?? meta?.startedAt ?? 0);
            return age<=recentWindow && (!matchName || d.filename===matchName);
          });
          const latest=candidates[candidates.length-1];
          if (latest?.status==='completed') return {action:s.action,status:'verified',evidence:{...latest}};
          if (latest?.status==='failed') throw Error('download_failed：本次文件保存失败');
          const activeDownload=row.downloads.some(d=>d.status==='downloading' && (!matchName || d.filename===matchName));
          const reqSummary=activeRequestsSummary(row);
          if (!activeDownload && reqSummary.activeNonSse===0 && now>=idleEnd) break;
          await delay(60);
        } while (Date.now()<end);
        throw Error('download_pending：当前标签页尚未观察到新的导出文件。请先点击导出按钮或用 downloads 查看历史记录');
      }
      const end=Date.now()+timeout;
      do {
        await guard();
        check(!watch.ambiguous && watch.items.length<=1,'download_ambiguous：同一时间有多项可能的导出，保留原记录');
        const item=watch.items[0];
        if (item?.status==='failed') throw Error('download_failed：本次文件保存失败');
        if (item?.status==='completed' && Date.now()>=(watch.settleAt || 0)) return {action:s.action,status:'verified',evidence:{...item}};
        await delay(80);
      } while (Date.now()<end);
      throw Error('download_pending：已派发导出，尚未核对本次文件。可按原编号或 downloads 查询');
    }
    row.downloadWatch=undefined;
    if(['back','forward','reload'].includes(s.action)) {
      if(s.action!=='reload') {
        const session=await row.context.newCDPSession(row.page);
        try {
          const history=await session.send('Page.getNavigationHistory');
          const entry=history.entries[history.currentIndex+(s.action==='back'?-1:1)];
          check(entry,'没有可前往的历史页面');
          await allowed(entry.url,parseUrl(entry.url).origin!==row.origin);
        } finally {await session.detach();}
      }
      await guard();await begin();
      const method={back:'goBack',forward:'goForward',reload:'reload'}[s.action];
      // A back/forward cache restore commits without a new DOMContentLoaded event.
      await row.page[method]({waitUntil:'commit',timeout:10000});
      const origin=await permittedFrame(row,row.page.mainFrame());
      return {action:s.action,status:'verified',origin};
    }
    if (s.action==='wait') return {action:'wait',status:'verified',evidence:await expect(row,s.expect || {
      ref:s.ref,selector:s.selector,text:s.text ?? s.value,
      ...(s.not_text!==undefined?{not_text:s.not_text}:{}),
      ...(s.not_exists!==undefined?{not_exists:s.not_exists}:{}),
      ...(s.url!==undefined?{url:s.url}:{}),
      ...(s.url_contains!==undefined?{url_contains:s.url_contains}:{}),
      ...(s.title_contains!==undefined?{title_contains:s.title_contains}:{}),
      ...(s.changed_from!==undefined?{changed_from:s.changed_from}:{}),
      timeout_ms:s.timeout_ms
    },guard)};
    if (s.action==='wait_response') {
      const ev=await waitWorkResponse(row,s,guard,preArmedResponse);
      return {action:'wait_response',status:'verified',evidence:ev};
    }
    if (s.action==='read') {
      await guard();
      if (s.ref) {
        const target=await reference(row,s.ref,{allowTextChange:true});
        return {
          action:'read',target:workTarget(row,target,s.ref),dispatched:false,
          status:'verified',
          ...(s.key?{key:s.key}:{}),
          evidence:{
            ref:s.ref,
            text:target.now.text ?? '',
            ...(target.now.value!==undefined?{value:target.now.value}:{}),
            ...(target.now.name?{name:target.now.name}:{}),
            tag:target.now.tag,
            role:target.now.role
          }
        };
      }
      const targetFrame=s.frame!=null ? await resolveTargetFrame(row,s.frame) : row.page.mainFrame();
      const frameDoc=targetFrame.url();
      await permittedFrame(row,targetFrame);
      const sel=typeof s.selector==='string' && s.selector.trim() ? s.selector.trim() : null;
      const maxChars=Math.min(Math.max(100,Number(s.max_text ?? s.limit ?? s.max_chars) || 12000),64000);
      const maxItems=Math.min(Math.max(1,Number(s.max_items) || 50),500);
      const extracted=await targetFrame.evaluate(extractStructuredDom,{
        selector:sel,
        tableOnly:s.table===true,
        maxItems,
        maxText:maxChars
      });
      if (extracted.selector_error) throw Error('selector_invalid：CSS 选择器格式无效：'+extracted.selector_error);
      if (sel && extracted.matched_count===0) throw Error('target_not_found：未找到可读的目标元素 ('+sel+')');
      await permittedFrame(row,targetFrame);
      check(!targetFrame.isDetached() && targetFrame.url()===frameDoc,'frame_changed：读取期间页面已导航');
      return {
        action:'read',
        status:'verified',
        ...(s.key?{key:s.key}:{}),
        evidence:{
          ...(sel?{selector:sel}:{}),
          matched_count:extracted.matched_count,
          text:String(extracted.text || '').slice(0,maxChars),
          ...(s.table===true || s.include_tables===true?{tables:extracted.tables}:{}),
          ...(extracted.items?{items:extracted.items}:{})
        }
      };
    }
    if (s.action==='extract') {
      await guard();
      const maxChars=Math.min(Math.max(200,Number(s.max_text ?? s.limit ?? s.max_chars) || 24000),64000);
      const ext=await extract(row,{
        selector:s.selector,
        table:s.table===true,
        max_items:s.max_items ?? 100,
        frame:s.frame
      },null);
      await guard();
      return {
        action:'extract',
        status:'verified',
        ...(s.key?{key:s.key}:{}),
        evidence:{
          ...(ext.selector?{selector:ext.selector}:{}),
          table_only:ext.table_only,
          matched_count:ext.matched_count,
          text:String(ext.text || '').slice(0,maxChars),
          tables:ext.tables,
          links:Array.isArray(ext.links)?ext.links.slice(0,30):[],
          ...(ext.items?{items:ext.items}:{})
        }
      };
    }
    if (s.action==='scroll_until') {
      const dir=String(s.direction || s.value || 'down').toLowerCase();
      check(['up','down'].includes(dir),'scroll_until 滚动方向使用 up 或 down');
      const maxScrolls=s.max_scrolls??8;
      check(Number.isInteger(maxScrolls) && maxScrolls>=1 && maxScrolls<=25,'max_scrolls 需为 1 至 25 的整数');
      const sel=typeof s.selector==='string' && s.selector.trim() ? s.selector.trim() : null;
      const needle=typeof (s.text_contains ?? s.text)==='string' && (s.text_contains ?? s.text).trim() ? (s.text_contains ?? s.text).trim() : null;
      check(Boolean(sel || needle || s.ref),'scroll_until 需要 selector、text/text_contains 或 ref');
      const frame=s.frame!=null ? await resolveTargetFrame(row,s.frame) : row.page.mainFrame();
      await permittedFrame(row,frame);
      await guard();await begin();
      const findInFrame=()=>frame.evaluate(({sel,needle})=>{
        const norm=v=>String(v || '').replace(/\s+/g,' ').trim();
        const roots=[document];
        const skip=new Set(['SCRIPT','STYLE','NOSCRIPT','LINK','META','BR','HR','IMG','INPUT','TEXTAREA','SELECT','OPTION','SVG','PATH','VIDEO','AUDIO','CANVAS','IFRAME']);
        for (let i=0;i<roots.length && roots.length<64;i++) {
          try {
            const tw=document.createTreeWalker(roots[i],NodeFilter.SHOW_ELEMENT);
            for (let el=tw.nextNode();el && roots.length<64;el=tw.nextNode()) if (!skip.has(el.tagName) && el.shadowRoot && !roots.includes(el.shadowRoot)) roots.push(el.shadowRoot);
          } catch {}
        }
        const vis=el=>{
          if (!el || !el.isConnected) return false;
          const r=el.getBoundingClientRect?.();
          return Boolean(r && r.width>0 && r.height>0 && getComputedStyle(el).visibility!=='hidden');
        };
        if (sel) {
          for (const r of roots) {
            for (const el of (r.querySelectorAll?.(sel) || [])) {
              if (vis(el)) {
                el.scrollIntoView({block:'center',behavior:'instant'});
                return {found:true,matched_text:norm(el.innerText || el.getAttribute?.('aria-label') || '').slice(0,200),y:Math.round(scrollY)};
              }
            }
          }
        }
        if (needle) {
          for (const r of roots) {
            for (const el of (r.querySelectorAll?.('button,a,[role="button"],[role="option"],[role="listitem"],li,tr,td,p,span,div,h1,h2,h3,h4') || [])) {
              if (!vis(el) || el.childElementCount>5) continue;
              const t=norm(el.innerText || el.getAttribute?.('aria-label') || '');
              if (t && t.includes(needle)) {
                el.scrollIntoView({block:'center',behavior:'instant'});
                return {found:true,matched_text:t.slice(0,200),y:Math.round(scrollY)};
              }
            }
          }
          if (String(document.body?.innerText || '').includes(needle)) {
            return {found:true,matched_text:needle,y:Math.round(scrollY)};
          }
        }
        return {found:false,y:Math.round(scrollY)};
      },{sel,needle});
      for (let i=0;i<=maxScrolls;i++) {
        await guard();
        await permittedFrame(row,frame);
        if (s.ref) {
          try {
            const refRes=await reference(row,s.ref,{allowTextChange:true});
            await refRes.handle.scrollIntoViewIfNeeded();
            return {action:'scroll_until',status:'verified',evidence:{found:true,scrolls:i,ref:s.ref}};
          } catch {}
        } else {
          const hit=await findInFrame();
          if (hit?.found) {
            return {action:'scroll_until',status:'verified',evidence:{found:true,scrolls:i,matched_text:hit.matched_text,position:hit.y}};
          }
        }
        if (i===maxScrolls) break;
        const stepScroll=await frame.evaluate(direction=>{
          const se=document.scrollingElement || document.documentElement || document.body;
          const prevWin=Math.round(scrollY);
          const maxWin=Math.max(0,(se?.scrollHeight || 0)-innerHeight);
          const winEdge=direction==='up'?prevWin<=0:prevWin>=maxWin-1;
          if (!winEdge && maxWin>1) {
            window.scrollBy({top:(direction==='up'?-1:1)*Math.max(80,Math.round(innerHeight*0.8)),behavior:'instant'});
            const nextWin=Math.round(scrollY);
            return {moved:nextWin!==prevWin,position:nextWin,atEdge:false};
          }
          let best=null,bestArea=0;
          const cx=Math.floor(innerWidth/2),cy=Math.floor(innerHeight/2);
          const consider=el=>{
            if (!el || !el.isConnected || el===document.documentElement || el===document.body) return;
            if (el.scrollHeight<=el.clientHeight+1) return;
            if (!/auto|scroll|overlay/i.test(getComputedStyle(el).overflowY)) return;
            const r=el.getBoundingClientRect();
            if (r.width<80 || r.height<80) return;
            const area=r.width*r.height*((r.left<=cx && r.right>=cx && r.top<=cy && r.bottom>=cy)?2:1);
            if (area>bestArea) {bestArea=area;best=el;}
          };
          for (let cur=document.elementFromPoint?.(cx,cy);cur;cur=cur.parentElement) consider(cur);
          if (!best) for (const el of document.querySelectorAll('main,[role="main"],section,div')) consider(el);
          if (!best) return {moved:false,position:prevWin,atEdge:true};
          const prev=Math.round(best.scrollTop),maxTop=Math.max(0,best.scrollHeight-best.clientHeight);
          const edge=direction==='up'?prev<=0:prev>=maxTop-1;
          if (!edge) best.scrollBy({top:(direction==='up'?-1:1)*Math.max(80,Math.round(best.clientHeight*0.8)),behavior:'instant'});
          const next=Math.round(best.scrollTop);
          return {moved:next!==prev,position:next,atEdge:edge};
        },dir);
        await delay(90);
        if (!stepScroll.moved && stepScroll.atEdge) {
          await delay(120);
          if (!s.ref) {
            const late=await findInFrame();
            if (late?.found) return {action:'scroll_until',status:'verified',evidence:{found:true,scrolls:i+1,matched_text:late.matched_text,position:late.y}};
          }
          break;
        }
      }
      throw Error('scroll_until_not_found：滚动后仍未找到目标内容');
    }
    if (s.action==='set_viewport') {
      await guard();
      await permittedFrame(row,row.page.mainFrame());
      await begin();
      const vpRes=await applyRowViewport(row,s);
      return {action:'set_viewport',status:'verified',evidence:vpRes};
    }
    if (Array.isArray(s.point_1000) && s.point_1000.length===2 && ['click','hover','drag','scroll'].includes(s.action)) {
      const [px,py]=s.point_1000.map(Number);
      check(Number.isFinite(px) && Number.isFinite(py) && px>=0 && px<=1000 && py>=0 && py<=1000,'point_1000 需为 0–1000 的 [x,y] 坐标');
      const top=row.page.mainFrame();
      await permittedFrame(row,top);
      const vp=await top.evaluate(()=>typeof innerWidth==='number'?{w:innerWidth,h:innerHeight}:{w:1280,h:800});
      const cx=Math.round(px/1000*Math.max(1,vp.w)),cy=Math.round(py/1000*Math.max(1,vp.h));
      // Fail-closed recursive hit-test safety check via Playwright frame.evaluate(inspectControls) (CDP Runtime.callFunctionOn, CSP-safe).
      const inspectPointInFrame=async(targetFrame,x,y,depth=0)=>{
        check(depth<8,'point_inspect_failed：嵌套框架层级过深，已阻止坐标操作');
        if (depth>0) await permittedFrame(row,targetFrame);
        let hit;
        try {
          hit=await targetFrame.evaluate(inspectControls,{point:{x,y},riskPolicy:runtimeRiskPolicySpec()});
        } catch (err) {
          if (err?.review) throw err;
          throw Error('point_inspect_failed：无法校验目标坐标元素安全性：'+String(err?.message || err).slice(0,180));
        }
        check(hit && hit.ok===true,'point_inspect_failed：坐标命中安全校验失败（'+(hit?.error || 'invalid_result')+'）');
        check(!hit.secret,'credential_protected：禁止操作凭据字段');
        if (hit.iframe) {
          const info=hit.iframe;
          let childFrame=null;
          let iframeHandle=null;
          try {
            iframeHandle=await targetFrame.evaluateHandle(({x:hx,y:hy})=>{
              const vw=typeof innerWidth==='number' && innerWidth>0 ? innerWidth : hx+1;
              const vh=typeof innerHeight==='number' && innerHeight>0 ? innerHeight : hy+1;
              const pxClamped=Math.max(0,Math.min(hx,vw-1)),pyClamped=Math.max(0,Math.min(hy,vh-1));
              let root=document,el=null;
              for (let d=0;d<16;d++) {
                const h=root?.elementFromPoint?.(pxClamped,pyClamped);
                if (!h || h===el) break;
                el=h;
                if (el.shadowRoot) root=el.shadowRoot; else break;
              }
              const tag=String(el?.tagName || '').toLowerCase();
              return (tag==='iframe' || tag==='frame') ? el : null;
            },{x,y});
            const elHandle=typeof iframeHandle?.asElement==='function' ? iframeHandle.asElement() : null;
            if (elHandle && typeof elHandle.contentFrame==='function') {
              childFrame=await elHandle.contentFrame();
            }
          } catch (err) {
            if (err?.review) throw err;
            throw Error('point_inspect_failed：无法定位目标 iframe 框架：'+String(err?.message || err).slice(0,180));
          } finally {
            await iframeHandle?.dispose?.().catch(()=>{});
          }
          if (!childFrame && typeof targetFrame.childFrames==='function') {
            for (const cf of targetFrame.childFrames()) {
              if (cf.isDetached?.()) continue;
              let fe=null;
              try {
                fe=typeof cf.frameElement==='function' ? await cf.frameElement() : null;
                if (!fe) continue;
                const box=await fe.evaluate(el=>{
                  const r=el.getBoundingClientRect();
                  return {left:r.left,top:r.top,width:r.width,height:r.height};
                });
                if (Math.abs(box.left-info.left)<=2 && Math.abs(box.top-info.top)<=2 &&
                    Math.abs(box.width-info.width)<=2 && Math.abs(box.height-info.height)<=2) {
                  childFrame=cf;
                  break;
                }
              } catch {} finally {
                await fe?.dispose?.().catch(()=>{});
              }
            }
          }
          check(childFrame && !childFrame.isDetached?.(),'point_inspect_failed：无法进入目标 iframe 校验元素安全性，已阻止操作');
          const cxChild=Math.round(info.childX);
          const cyChild=Math.round(info.childY);
          if (cxChild<0 || cyChild<0 || (info.contentW>0 && cxChild>=info.contentW) || (info.contentH>0 && cyChild>=info.contentH)) {
            await permittedFrame(row,childFrame);
            return {hitInfo:{ok:true,hit:true,secret:false,desc:null},frame:childFrame};
          }
          return await inspectPointInFrame(childFrame,cxChild,cyChild,depth+1);
        }
        return {hitInfo:hit,frame:targetFrame};
      };
      const {hitInfo,frame:hitFrame}=await inspectPointInFrame(top,cx,cy);
      const pointSubject={frame:hitFrame,docId:documentId(hitFrame),now:hitInfo?.desc || {}};
      if(s.document_id!=null || s.frame!=null) {
        check(await resolveTargetFrame(row,s.document_id ?? s.frame)===hitFrame,'frame_changed：坐标位于其他文档');
      }
      let dragDest=null;
      let dragEndHit=null;
      let dragEndFrame=null;
      if (s.action==='drag') {
        const to=s.to_point_1000;
        check(Array.isArray(to) && to.length===2,'drag 需要 to_point_1000 [x2,y2]');
        const [tx,ty]=to.map(Number);
        check(Number.isFinite(tx) && Number.isFinite(ty) && tx>=0 && tx<=1000 && ty>=0 && ty<=1000,'to_point_1000 需为 0–1000 的 [x,y] 坐标');
        const x2=Math.round(tx/1000*Math.max(1,vp.w)),y2=Math.round(ty/1000*Math.max(1,vp.h));
        const endRes=await inspectPointInFrame(top,x2,y2);
        dragEndHit=endRes.hitInfo;
        dragEndFrame=endRes.frame;
        dragDest={tx,ty,x2,y2};
      }
      if (s.action==='click' && hitInfo?.desc && (hitInfo.desc.financial || hitInfo.desc.sensitive_action || hitInfo.desc.destructive)) {
        const isFinancial=Boolean(hitInfo.desc.financial);
        const isDestructive=Boolean(hitInfo.desc.destructive || (!isFinancial && hitInfo.desc.sensitive_action));
        const reviewDecision=await evaluateWorkReviewDecision(row,{financial:isFinancial,destructive:isDestructive});
        if (reviewDecision.required) {
          const kind=isFinancial?'finance':'destructive';
          const summary=hitInfo.desc.financial_summary || hitInfo.desc.name || (isFinancial?'敏感支付操作确认':'敏感删除操作确认');
          const fingerprint=createHash('sha256').update(JSON.stringify([row.id,row.page.url(),hitFrame.url(),'point_1000',s.point_1000,s.action,summary,hitInfo.desc.review_context])).digest('hex');
          if (approval!==fingerprint) {
            const error=challenge(kind,row,summary);
            error.review.fingerprint=fingerprint;throw error;
          }
        }
      } else if (s.action==='drag') {
        // P0-9: Micro-drags (e.g. 2px) synthesize real trusted click events in Chromium; check BOTH start & end endpoints.
        const startDesc=hitInfo?.desc;
        const endDesc=dragEndHit?.desc;
        const startSensitive=Boolean(startDesc && (startDesc.financial || startDesc.sensitive_action || startDesc.destructive));
        const endSensitive=Boolean(endDesc && (endDesc.financial || endDesc.sensitive_action || endDesc.destructive));
        if (startSensitive || endSensitive) {
          const isFinancial=Boolean((startSensitive && startDesc.financial) || (endSensitive && endDesc.financial));
          const isDestructive=Boolean((startSensitive && startDesc.destructive) || (endSensitive && endDesc.destructive) || (!isFinancial && (startSensitive || endSensitive)));
          const reviewDecision=await evaluateWorkReviewDecision(row,{financial:isFinancial,destructive:isDestructive});
          if (reviewDecision.required) {
            const kind=isFinancial?'finance':'destructive';
            const summaries=[...new Set([
              startSensitive ? (startDesc.financial_summary || startDesc.name) : '',
              endSensitive ? (endDesc.financial_summary || endDesc.name) : ''
            ].filter(Boolean))];
            const summary=summaries.join(' / ').slice(0,360) || (isFinancial?'敏感支付操作确认':'敏感删除操作确认');
            const reviewContexts=[
              startSensitive ? startDesc.review_context : null,
              endSensitive ? endDesc.review_context : null
            ];
            const fingerprint=createHash('sha256').update(JSON.stringify([
              row.id,row.page.url(),hitFrame.url(),dragEndFrame?.url?.() || hitFrame.url(),
              'point_1000_drag',s.point_1000,s.to_point_1000,s.action,summary,reviewContexts
            ])).digest('hex');
            if (approval!==fingerprint) {
              const error=challenge(kind,row,summary);
              error.review.fingerprint=fingerprint;throw error;
            }
          }
        }
      }
      dispatchTarget={...workTarget(row,pointSubject),point_1000:[px,py]};
      const previousMatch=s.action==='click' && s.expect?await expect(row,s.expect,guard,pointSubject,true):null;
      await guard();await begin();
      let pointEvidence={point_1000:[px,py]};
      if (s.action==='hover') {
        await row.page.mouse.move(cx,cy);
      } else if (s.action==='scroll') {
        const spec=parseWorkScrollSpec(s);
        const dx=spec.horizontal?(spec.hasDeltaX?spec.dx:(spec.dir==='left'?-1:1)*Math.max(80,Math.round(vp.w*0.8))):0;
        const dy=!spec.horizontal?(spec.hasDeltaY?spec.dy:(spec.dir==='up'?-1:1)*Math.max(80,Math.round(vp.h*0.8))):(spec.hasDeltaY?spec.dy:0);
        await row.page.mouse.move(cx,cy);
        await row.page.mouse.wheel(dx,dy);
        if (spec.horizontal) {
          pointEvidence={...pointEvidence,direction:spec.dir,delta_x:dx};
        }
      } else if (s.action==='drag') {
        const {tx,ty,x2,y2}=dragDest;
        if (String(s.drag_mode || '').toLowerCase()==='html5') {
          const h5=await dispatchWorkHtml5DragAtPoints(top,cx,cy,x2,y2);
          pointEvidence={point_1000:[px,py],to_point_1000:[tx,ty],drag_mode:'html5',data_types:h5.data_types,events:h5.events};
        } else {
          await row.page.mouse.move(cx,cy);
          await row.page.mouse.down();
          try {await row.page.mouse.move(x2,y2,{steps:8});}
          finally {await row.page.mouse.up();}
          pointEvidence={point_1000:[px,py],to_point_1000:[tx,ty]};
        }
      } else {
        const clickOpts=normalizeWorkClickOpts(s);
        const isDefaultClick=clickOpts.button==='left' && clickOpts.clickCount===1 && !clickOpts.modifiers.length;
        if (isDefaultClick) {
          if (typeof row.page.mouse.click==='function') {
            await row.page.mouse.click(cx,cy);
          } else {
            await row.page.mouse.move(cx,cy);
            await row.page.mouse.down();
            await row.page.mouse.up();
          }
        } else {
          const heldMods=[];
          try {
            for (const m of clickOpts.modifiers) {
              await row.page.keyboard.down(m);
              heldMods.push(m);
            }
            if (typeof row.page.mouse.click==='function') {
              await row.page.mouse.click(cx,cy,{button:clickOpts.button,clickCount:clickOpts.clickCount});
            } else {
              await row.page.mouse.move(cx,cy);
              for (let c=0;c<clickOpts.clickCount;c++) {
                await row.page.mouse.down({button:clickOpts.button});
                await row.page.mouse.up({button:clickOpts.button});
              }
            }
          } finally {
            for (const m of heldMods.reverse()) await row.page.keyboard.up(m).catch(()=>{});
          }
          pointEvidence={
            ...pointEvidence,
            ...(clickOpts.button!=='left'?{button:clickOpts.button}:{}),
            ...(clickOpts.clickCount>1?{click_count:clickOpts.clickCount}:{}),
            ...(clickOpts.modifiers.length?{modifiers:clickOpts.modifiers}:{})
          };
        }
      }
      await guard();
      await permittedFrame(row,row.page.mainFrame());
      if (hitFrame!==top && !hitFrame.isDetached?.()) {
        await permittedFrame(row,hitFrame);
      }
      if (dragEndFrame && dragEndFrame!==top && dragEndFrame!==hitFrame && !dragEndFrame.isDetached?.()) {
        await permittedFrame(row,dragEndFrame);
      }
      if (s.expect) pointEvidence={...pointEvidence,result:await readOutcome(pointSubject),
        ...(previousMatch?{already_satisfied:true}:{})};
      return {action:s.action,status:s.expect && !previousMatch?'verified':'dispatched',dispatched:true,
        target:dispatchTarget,evidence:pointEvidence};
    }
    if (s.action==='drag' && !s.ref && !s.selector && !s.text && !s.text_contains) {
      throw Error('drag 需要 point_1000+to_point_1000 或 ref/selector+to_ref/to_selector');
    }
    if (s.action==='scroll' && !s.ref && !s.selector && !s.text && !s.text_contains) {
      const spec=parseWorkScrollSpec(s);
      const frame=row.page.mainFrame();
      await permittedFrame(row,frame);
      if (spec.horizontal) {
        const metricsX=()=>frame.evaluate(()=>{
          const se=document.scrollingElement || document.documentElement || document.body;
          const sw=se?se.scrollWidth:0;
          let rootHiddenX=false;
          try {
            const ovSe=se ? String(getComputedStyle(se).overflowX || '') : '';
            const ovBody=document.body ? String(getComputedStyle(document.body).overflowX || '') : '';
            rootHiddenX=/^(?:hidden|clip)$/i.test(ovSe) || (/^(?:hidden|clip)$/i.test(ovBody) && sw<=innerWidth+1);
          } catch {}
          return {x:Math.round(scrollX),width:innerWidth,height:innerHeight,maxX:Math.max(0,sw-innerWidth),rootHiddenX};
        });
        const scrollInnerX=deltaPx=>frame.evaluate(({dir,explicitDelta})=>{
          let best=null,bestArea=0;
          const cx=Math.floor(innerWidth/2),cy=Math.floor(innerHeight/2);
          const roots=[document];
          const seenRoots=new Set([document]);
          if (typeof document.createTreeWalker==='function' && typeof NodeFilter!=='undefined') {
            for (let i=0;i<roots.length && roots.length<32;i++) {
              try {
                const tw=document.createTreeWalker(roots[i],NodeFilter.SHOW_ELEMENT);
                for (let el=tw.nextNode();el && roots.length<32;el=tw.nextNode()) {
                  if (el.shadowRoot && !seenRoots.has(el.shadowRoot)) {seenRoots.add(el.shadowRoot);roots.push(el.shadowRoot);}
                }
              } catch {}
            }
          }
          const consider=(el,boost=1)=>{
            if (!el || !el.isConnected || el===document.documentElement || el===document.body) return;
            if (el.scrollWidth<=el.clientWidth+1) return;
            const ov=String(getComputedStyle(el).overflowX || '');
            if (!/^(?:auto|scroll|overlay)$/i.test(ov)) return;
            const r=el.getBoundingClientRect();
            if (r.width<60 || r.height<40) return;
            const coversCenter=(r.left<=cx && r.right>=cx && r.top<=cy && r.bottom>=cy)?2:1;
            const area=r.width*r.height*coversCenter*boost;
            if (area>bestArea) {bestArea=area;best=el;}
          };
          let cur=document.elementFromPoint?.(cx,cy);
          while (cur) {consider(cur,1.5);cur=cur.parentElement || cur.getRootNode?.()?.host || null;}
          if (!best) {
            for (const r of roots) {
              for (const el of (r.querySelectorAll?.('main,[role="main"],section,div,article,table,pre') || [])) consider(el,1);
            }
          }
          if (!best) return null;
          const prev=Math.round(best.scrollLeft);
          const maxLeft=Math.max(0,best.scrollWidth-best.clientWidth);
          const delta=explicitDelta!==null?explicitDelta:((dir==='left'?-1:1)*Math.max(1,best.clientWidth-2));
          const edge=delta<0?prev<=0:prev>=maxLeft-1;
          if (!edge) best.scrollBy({left:delta,behavior:'instant'});
          const next=Math.round(best.scrollLeft);
          return {moved:next!==prev,position:next,delta,atEdge:edge};
        },{dir:spec.dir,explicitDelta:spec.hasDeltaX?spec.dx:null}).catch(()=>null);
        const before=await metricsX();
        const dx=spec.hasDeltaX?spec.dx:((spec.dir==='left'?-1:1)*Math.max(1,before.width-2));
        await guard();await begin();
        if (before.maxX<=1 || before.rootHiddenX) {
          const inner=await scrollInnerX(dx);
          if (inner) {
            return {action:'scroll',status:inner.moved || inner.atEdge?'verified':'dispatched',
              position:inner.position,scroll_x:inner.position,delta_x:inner.delta,direction:spec.dir,at_edge:inner.atEdge,inner_container:true};
          }
          return {action:'scroll',status:'verified',position:before.x,scroll_x:before.x,delta_x:dx,direction:spec.dir,at_edge:true};
        }
        await row.page.mouse.move(Math.floor(before.width/2),Math.floor(before.height/2));
        await row.page.mouse.wheel(dx,0);
        let after=await metricsX();
        const atEdge=dx<0?before.x===0:before.x>=before.maxX-1;
        const until=Date.now()+300;
        while (!atEdge && after.x===before.x && Date.now()<until) {await delay(30);await guard();after=await metricsX();}
        if (!atEdge && after.x===before.x) {
          await permittedFrame(row,frame);await guard();
          await frame.evaluate(delta=>window.scrollBy({left:delta,behavior:'instant'}),dx);
          after=await metricsX();
        }
        if (after.x===before.x && !atEdge) {
          await permittedFrame(row,frame);await guard();
          const inner=await scrollInnerX(dx);
          if (inner) {
            return {action:'scroll',status:inner.moved || inner.atEdge?'verified':'dispatched',
              position:inner.position,scroll_x:inner.position,delta_x:inner.delta,direction:spec.dir,at_edge:inner.atEdge,inner_container:true};
          }
        }
        return {action:'scroll',status:after.x!==before.x || atEdge?'verified':'dispatched',
          position:after.x,scroll_x:after.x,delta_x:dx,direction:spec.dir,at_edge:atEdge};
      }
      const metrics=()=>frame.evaluate(()=>{
        const se=document.scrollingElement || document.documentElement || document.body;
        const sh=se?se.scrollHeight:0;
        let rootHidden=false;
        try {
          const ovSe=se ? String(getComputedStyle(se).overflowY || '') : '';
          const ovBody=document.body ? String(getComputedStyle(document.body).overflowY || '') : '';
          rootHidden=/^(?:hidden|clip)$/i.test(ovSe) || (/^(?:hidden|clip)$/i.test(ovBody) && sh<=innerHeight+1);
        } catch {}
        return {y:Math.round(scrollY),height:innerHeight,width:innerWidth,max:Math.max(0,sh-innerHeight),rootHidden};
      });
      const scrollInnerContainer=()=>frame.evaluate(direction=>{
        let best=null,bestArea=0;
        const cx=Math.floor(innerWidth/2),cy=Math.floor(innerHeight/2);
        const roots=[document];
        const seenRoots=new Set([document]);
        if (typeof document.createTreeWalker==='function' && typeof NodeFilter!=='undefined') {
          for (let i=0;i<roots.length && roots.length<32;i++) {
            try {
              const tw=document.createTreeWalker(roots[i],NodeFilter.SHOW_ELEMENT);
              for (let el=tw.nextNode();el && roots.length<32;el=tw.nextNode()) {
                if (el.shadowRoot && !seenRoots.has(el.shadowRoot)) {seenRoots.add(el.shadowRoot);roots.push(el.shadowRoot);}
              }
            } catch {}
          }
        }
        const consider=(el,boost=1)=>{
          if (!el || !el.isConnected || el===document.documentElement || el===document.body) return;
          if (el.scrollHeight<=el.clientHeight+1) return;
          const ov=String(getComputedStyle(el).overflowY || '');
          if (!/^(?:auto|scroll|overlay)$/i.test(ov)) return;
          const r=el.getBoundingClientRect();
          if (r.width<80 || r.height<80) return;
          const coversCenter=(r.left<=cx && r.right>=cx && r.top<=cy && r.bottom>=cy)?2:1;
          const area=r.width*r.height*coversCenter*boost;
          if (area>bestArea) {bestArea=area;best=el;}
        };
        // Prioritize open modal/dialog scrollable body if present
        for (const r of roots) {
          for (const dlg of (r.querySelectorAll?.('dialog[open],[role="dialog"],[aria-modal="true"]') || [])) {
            const dr=dlg.getBoundingClientRect?.();
            if (!dr || dr.width<=0 || dr.height<=0 || getComputedStyle(dlg).visibility==='hidden') continue;
            consider(dlg,3);
            for (const sub of dlg.querySelectorAll('*')) consider(sub,3);
          }
        }
        if (!best) {
          let cur=document.elementFromPoint?.(cx,cy);
          while (cur) {
            consider(cur,1.5);
            cur=cur.parentElement || cur.getRootNode?.()?.host || null;
          }
        }
        if (!best) {
          for (const r of roots) {
            for (const el of (r.querySelectorAll?.('main,[role="main"],section,div,article,ul,ol,table,tbody') || [])) consider(el,1);
          }
        }
        if (!best) return null;
        const prev=Math.round(best.scrollTop);
        const maxTop=Math.max(0,best.scrollHeight-best.clientHeight);
        const edge=direction==='up'?prev<=0:prev>=maxTop-1;
        const delta=(direction==='up'?-1:1)*Math.max(1,best.clientHeight-2);
        if (!edge) best.scrollBy({top:delta,behavior:'instant'});
        const next=Math.round(best.scrollTop);
        return {moved:next!==prev,position:next,atEdge:edge};
      },s.value).catch(()=>null);
      const before=await metrics(),dy=(s.value==='up'?-1:1)*Math.max(1,before.height-2);
      await guard();await begin();
      // Wave 1: For 100vh SPAs (before.max <= 1 or root overflow hidden), jump straight into inner scrollable container at 0ms — zero 1000ms wheel spin!
      if (before.max<=1 || before.rootHidden) {
        const inner=await scrollInnerContainer();
        if (inner) {
          return {action:'scroll',status:inner.moved || inner.atEdge?'verified':'dispatched',position:inner.position,at_edge:inner.atEdge,inner_container:true};
        }
        return {action:'scroll',status:'verified',position:before.y,at_edge:true};
      }
      await row.page.mouse.move(Math.floor(before.width/2),Math.floor(before.height/2));
      await row.page.mouse.wheel(0,dy);
      let after=await metrics();
      const atEdge=dy<0?before.y===0:before.y>=before.max-1;
      const until=Date.now()+300;
      while(!atEdge && after.y===before.y && Date.now()<until) {await delay(30);await guard();after=await metrics();}
      if(!atEdge && after.y===before.y) {
        await permittedFrame(row,frame);await guard();
        await frame.evaluate(delta=>window.scrollBy({top:delta,behavior:'instant'}),dy);
        after=await metrics();
      }
      if (after.y===before.y && !atEdge) {
        await permittedFrame(row,frame);await guard();
        const inner=await scrollInnerContainer();
        if (inner) {
          return {action:'scroll',status:inner.moved || inner.atEdge?'verified':'dispatched',position:inner.position,at_edge:inner.atEdge,inner_container:true};
        }
      }
      return {action:'scroll',status:after.y!==before.y || atEdge?'verified':'dispatched',position:after.y,at_edge:atEdge};
    }
    if (s.action==='press_key' && !s.ref && !s.selector && !s.text && !s.text_contains) {
      const key=globalThis.geminiOfficeFieldKey(s.value);
      const top=row.page.mainFrame();
      await permittedFrame(row,top);
      // P0-9: Fail-closed inspection of document.activeElement (recursing across Shadow DOM and iframes)
      // to block credential fields on any targetless key and enforce finance/destructive review on Enter/Space.
      const inspectActiveElementInFrame=async(targetFrame,depth=0)=>{
        check(depth<8,'active_element_inspect_failed：嵌套框架层级过深，已阻止无目标按键');
        if (depth>0) await permittedFrame(row,targetFrame);
        let hit;
        try {
          hit=await targetFrame.evaluate(inspectControls,{activeElement:true,riskPolicy:runtimeRiskPolicySpec()});
        } catch (err) {
          if (err?.review) throw err;
          throw Error('active_element_inspect_failed：无法校验当前焦点元素安全性：'+String(err?.message || err).slice(0,180));
        }
        check(hit && hit.ok===true,'active_element_inspect_failed：当前焦点安全校验失败（'+(hit?.error || 'invalid_result')+'）');
        check(!hit.secret,'credential_protected：禁止向凭据字段发送按键');
        if (hit.iframe) {
          const info=hit.iframe;
          let childFrame=null;
          let iframeHandle=null;
          try {
            if (typeof targetFrame.evaluateHandle==='function') {
              iframeHandle=await targetFrame.evaluateHandle(()=>{
                let el=document.activeElement || null;
                const seen=new Set();
                while (el && el.shadowRoot && el.shadowRoot.activeElement && !seen.has(el.shadowRoot)) {
                  seen.add(el.shadowRoot);
                  el=el.shadowRoot.activeElement;
                }
                const tag=String(el?.tagName || '').toLowerCase();
                return (tag==='iframe' || tag==='frame') ? el : null;
              });
              const elHandle=typeof iframeHandle?.asElement==='function' ? iframeHandle.asElement() : null;
              if (elHandle && typeof elHandle.contentFrame==='function') {
                childFrame=await elHandle.contentFrame();
              }
            }
          } catch (err) {
            if (err?.review) throw err;
            throw Error('active_element_inspect_failed：无法定位焦点所在 iframe：'+String(err?.message || err).slice(0,180));
          } finally {
            await iframeHandle?.dispose?.().catch(()=>{});
          }
          if (!childFrame && typeof targetFrame.childFrames==='function') {
            for (const cf of targetFrame.childFrames()) {
              if (cf.isDetached?.()) continue;
              let fe=null;
              try {
                fe=typeof cf.frameElement==='function' ? await cf.frameElement() : null;
                if (!fe) continue;
                const box=await fe.evaluate(el=>{
                  const r=el.getBoundingClientRect();
                  return {left:r.left,top:r.top,width:r.width,height:r.height};
                });
                if (Math.abs(box.left-info.left)<=2 && Math.abs(box.top-info.top)<=2 &&
                    Math.abs(box.width-info.width)<=2 && Math.abs(box.height-info.height)<=2) {
                  childFrame=cf;
                  break;
                }
              } catch {} finally {
                await fe?.dispose?.().catch(()=>{});
              }
            }
          }
          check(childFrame && !childFrame.isDetached?.(),'active_element_inspect_failed：无法进入焦点 iframe 校验元素安全性，已阻止按键');
          return await inspectActiveElementInFrame(childFrame,depth+1);
        }
        return {hitInfo:hit,frame:targetFrame};
      };
      const {hitInfo:activeHit,frame:activeFrame}=await inspectActiveElementInFrame(top);
      const activeSubject={frame:activeFrame,docId:documentId(activeFrame),info:activeHit.desc || {}};
      for (const constraint of [s.frame,s.document_id]) if (constraint!=null)
        check(await resolveTargetFrame(row,constraint)===activeFrame,'frame_changed：当前焦点与指定文档不一致');
      dispatchTarget=workTarget(row,activeSubject);
      if (key.code==='Enter' || key.code==='Space') {
        const activeDesc=activeHit?.desc && (activeHit.desc.financial || activeHit.desc.sensitive_action || activeHit.desc.destructive)
          ? activeHit.desc : null;
        const formDesc=key.code==='Enter' && activeHit?.formSubmitDesc &&
          (activeHit.formSubmitDesc.financial || activeHit.formSubmitDesc.sensitive_action || activeHit.formSubmitDesc.destructive)
          ? activeHit.formSubmitDesc : null;
        const sensitiveDesc=(activeDesc?.financial ? activeDesc : null) ||
          (formDesc?.financial ? formDesc : null) || activeDesc || formDesc;
        if (sensitiveDesc) {
          const isFinancial=Boolean(sensitiveDesc.financial);
          const isDestructive=Boolean(sensitiveDesc.destructive || (!isFinancial && sensitiveDesc.sensitive_action));
          const reviewDecision=await evaluateWorkReviewDecision(row,{financial:isFinancial,destructive:isDestructive});
          if (reviewDecision.required) {
            const kind=isFinancial?'finance':'destructive';
            const summary=sensitiveDesc.financial_summary || sensitiveDesc.name || (isFinancial?'敏感支付操作确认':'敏感删除操作确认');
            const fingerprint=createHash('sha256').update(JSON.stringify([
              row.id,row.page.url(),activeFrame.url(),'activeElement',s.action,key.chord,summary,sensitiveDesc.review_context
            ])).digest('hex');
            if (approval!==fingerprint) {
              const error=challenge(kind,row,summary);
              error.review.fingerprint=fingerprint;throw error;
            }
          }
        }
      }
      const previousMatch=s.expect?await expect(row,s.expect,guard,activeSubject,true):null;
      await guard();await begin();
      await row.page.keyboard.press(key.chord);
      await guard();
      await permittedFrame(row,row.page.mainFrame());
      if (activeFrame!==top && !activeFrame.isDetached?.()) {
        await permittedFrame(row,activeFrame);
      }
      const evidence={key:key.chord,...(s.expect?{result:await readOutcome(activeSubject)}:{}),...(previousMatch?{already_satisfied:true}:{})};
      return {action:'press_key',status:s.expect && !previousMatch?'verified':'dispatched',dispatched:true,target:dispatchTarget,evidence};
    }
    const target=s.ref ? await reference(row,s.ref) : await resolveDirectTarget(row,s);
    if (s.ref && (s.frame!=null || s.document_id!=null)) {
      check(target.frame===await resolveTargetFrame(row,s.document_id ?? s.frame),'frame_changed：引用与指定文档不一致');
    }
    if (s.frame!=null && s.document_id!=null) {
      check(target.frame===await resolveTargetFrame(row,s.frame),'frame_changed：框架与文档约束不一致');
    }
    const identity=workTarget(row,target,s.ref);
    dispatchTarget=identity;
    const el=target.handle;
    const releaseTargetView=retainView(target.view);
    try {
    check(target.now.enabled,'目标控件当前不可操作');
    if(target.now.financial || target.now.sensitive_action || target.now.destructive){
      const isFinancial=Boolean(target.now.financial);
      const isDestructive=Boolean(target.now.destructive || (!isFinancial && target.now.sensitive_action));
      const reviewDecision=await evaluateWorkReviewDecision(row,{financial:isFinancial,destructive:isDestructive});
      if (reviewDecision.required) {
        const kind=isFinancial?'finance':'destructive';
        const summary=target.now.financial_summary || target.now.name || (isFinancial?'敏感支付操作确认':'敏感删除操作确认');
        const fingerprint=createHash('sha256').update(JSON.stringify([row.id,row.page.url(),target.docId,identity.element_id,s.ref || s.selector || s.text,s.action,s.value,
          summary,target.now.review_context])).digest('hex');
        if(approval!==fingerprint){
          const error=challenge(kind,row,summary);
          error.review.fingerprint=fingerprint;throw error;
        }
      }
    }
    await guard();
    let evidence;
    const previousMatch=['click','press_key'].includes(s.action) && s.expect ? await expect(row,s.expect,guard,target,true) : null;
    let transfer;
    const waitDownload=next?.action==='wait_download';
    if (waitDownload || target.now.tag==='a' && (s.action==='click' || s.action==='press_key')) {
      check(s.action==='click' || s.action==='press_key','下载等待需要紧跟触发导出的控件操作');
      check(!waitDownload || next.filename===undefined || typeof next.filename==='string' && next.filename && next.filename===basename(next.filename),
        '请提供本次导出的文件名');
      const link=await el.evaluate(control=>{
        const link=control.closest('a[href]');
        const rawHref=String(link?.getAttribute('href') || '').trim();
        const usable=Boolean(link && rawHref && !rawHref.startsWith('#') && !/^javascript:/i.test(rawHref));
        return usable?
          {href:link.href,downloadLink:link.hasAttribute('download'),htmlFilename:link.download}:{href:null,downloadLink:false};
      });
      if (waitDownload || link.downloadLink) {
        transfer={...link,exactLinkOnly:!waitDownload,origin:target.origin || row.origin,filename:waitDownload?next.filename:undefined,
          items:[],started:new Map(),redirects:new Set(),navigations:new Set()};
      }
    }
    async function beginTrigger() {
      await begin();
      if (transfer) {
        const liveReqs=[...row.requests.keys()];
        transfer.earlier=new Set(liveReqs.map(request=>request.url()));
        transfer.earlierNavigation=liveReqs.some(request=>request.isNavigationRequest());
        transfer.before=row.downloadEvents;
        transfer.until=Date.now()+Math.min(next?.timeout_ms??6500,15000);
        row.downloadWatch=transfer;
      }
    }
    if (s.action==='fill') {
      check(typeof s.value==='string' && s.value.length<=16000,'输入文字无效或过长');
      const append=s.append===true;
      const rawDelay=s.delay_ms!==undefined && s.delay_ms!==null ? Number(s.delay_ms) : 0;
      check(Number.isFinite(rawDelay) && rawDelay>=0 && rawDelay<=1000,'delay_ms 需为 0 至 1000 毫秒');
      const delayMs=Math.round(rawDelay);
      const fieldValue=e=>{
        if (!e.isConnected) return null;
        return {editable:!!e.isContentEditable && !('value' in e),actual:'value' in e?e.value:(e.innerText ?? e.textContent ?? '')};
      };
      const readField=async()=>{
        const field=await el.evaluate(fieldValue);
        if (field) return field;
        check(!target.frame.isDetached?.() && target.docId===documentId(target.frame),'frame_changed：字段所在文档已更换');
        const successor={...target,handle:null};
        check(await tryRetargetVirtualizedRef(successor),'view_changed：已派发输入，请核对重绘后的字段');
        try {
          const read=await successor.handle.evaluate(fieldValue);
          check(read,'view_changed：字段在回读期间再次更换');
          return read;
        } finally {await successor.handle.dispose();}
      };
      const stripZw=t=>String(t || '').replace(/[\u200b\ufeff]/g,'');
      const normCe=t=>stripZw(t).replace(/\r\n/g,'\n').replace(/\u00a0/g,' ').trimEnd();
      // Wave 2 (Slice 2C): Monaco / CodeMirror / Quill / ProseMirror / Slate / Lexical keep internal editor state —
      // drive them through the shared kernel (native editor API or Selection/beforeinput) instead of raw DOM writes.
      const richKind=domKernel?.richEditorKind ? await el.evaluate(domKernel.richEditorKind).catch(()=>null) : null;
      const useRichKernel=Boolean(richKind && (
        ['monaco','codemirror6','codemirror5','quill'].includes(richKind) ||
        (!delayMs && ['prosemirror','slate','lexical'].includes(richKind))
      ));
      if (useRichKernel) {
        await begin();
        const rich=await el.evaluate(domKernel.setRichText,{value:s.value,append}).catch(error=>({ok:false,error:String(error?.message || error)}));
        check(rich?.ok,'字段回读与输入不符（富文本编辑器 '+richKind+'：'+String(rich?.error || 'readback_mismatch').slice(0,80)+'）');
        evidence={matched:true,observed_value:String(rich.value ?? '').slice(0,500),characters:s.value.length,
          rich_editor:richKind,via:rich.via,...(append?{appended:true}:{})};
      } else if (append || delayMs>0) {
        const beforeField=await readField();
        const priorVal=append?String(beforeField.actual ?? ''):'';
        const expectedValue=append?(priorVal+s.value):s.value;
        await begin();
        await el.click();
        if (append) {
          await el.evaluate(e=>{
            e.focus?.();
            if ('value' in e && typeof e.setSelectionRange==='function') {
              const n=String(e.value || '').length;
              try {e.setSelectionRange(n,n);} catch {}
            } else if (e.isContentEditable && typeof window.getSelection==='function') {
              const sel=window.getSelection();
              const range=document.createRange();
              range.selectNodeContents(e);
              range.collapse(false);
              sel.removeAllRanges();
              sel.addRange(range);
            }
          });
        } else {
          await row.page.keyboard.press('Control+a');
          await row.page.keyboard.press('Backspace');
        }
        if (delayMs>0) {
          if (typeof row.page.keyboard?.type==='function') {
            await row.page.keyboard.type(s.value,{delay:delayMs});
          } else if (typeof el.type==='function') {
            await el.type(s.value,{delay:delayMs});
          } else if (typeof row.page.keyboard?.insertText==='function') {
            for (const ch of Array.from(s.value)) {
              await row.page.keyboard.insertText(ch);
              await delay(delayMs);
            }
          }
        } else if (s.value) {
          if (typeof row.page.keyboard?.insertText==='function') await row.page.keyboard.insertText(s.value);
          else if (typeof el.type==='function') await el.type(s.value);
        }
        const readback=await readField();
        const expectedCe=normCe(expectedValue);
        if (readback.editable) {
          const actualCe=normCe(readback.actual);
          check(actualCe===expectedCe,'字段回读与输入不符');
          evidence={matched:actualCe===expectedCe,observed_value:actualCe.slice(0,500),characters:s.value.length,
            ...(append?{appended:true}:{}),...(delayMs>0?{delay_ms:delayMs}:{})};
        } else {
          const actualRaw=String(readback.actual ?? '');
          const normLine=t=>stripZw(t).replace(/\r\n/g,'\n');
          const exact=actualRaw===expectedValue || normLine(actualRaw)===normLine(expectedValue);
          check(exact,'字段回读与输入不符');
          evidence={matched:exact,observed_value:actualRaw.slice(0,500),characters:s.value.length,
            ...(append?{appended:true}:{}),...(delayMs>0?{delay_ms:delayMs}:{})};
        }
      } else {
      await begin();
      // A lost renderer reply or an application that reverted the value can follow a real input event.
      // Only read the field after this attempt; replaying input could run the application's handlers twice.
      const fillError=await el.fill(s.value).then(()=>null,error=>error);
      const readback=await readField();
      if (readback.editable) {
        const actualCe=normCe(readback.actual);
        if(actualCe!==normCe(s.value)) throw fillError || Error('字段回读与输入不符');
        evidence={matched:true,observed_value:actualCe.slice(0,500),characters:s.value.length};
      } else {
        const actualRaw=String(readback.actual ?? '');
        const normLine=t=>stripZw(t).replace(/\r\n/g,'\n');
        const exact=actualRaw===s.value || normLine(actualRaw)===normLine(s.value);
        let okMatch=exact;
        if (!okMatch && /^[+-]?\d{1,3}([,\u00a0 _]\d{3})+(\.\d+)?$/.test(actualRaw))
          okMatch=actualRaw.replace(/[,\u00a0 _]/g,'')===s.value;
        if (!okMatch && target.now.type==='tel' && /^[+\d() -]+$/.test(actualRaw) && /^[+\d() -]+$/.test(s.value))
          okMatch=actualRaw.replace(/[() -]/g,'')===s.value.replace(/[() -]/g,'');
        if(!okMatch) throw fillError || Error('字段回读与输入不符');
        evidence={matched:exact,observed_value:actualRaw.slice(0,500),...(!exact?{normalized:true}:{}),characters:s.value.length};
      }
      }
    } else if (s.action==='select') {
      check(target.now.tag==='select' && typeof s.value==='string','请选择实际下拉选项');
      const choice=await el.evaluate((select,wanted)=>{
        const matches=Array.from(select.options || []).filter(o=>!o.disabled && !o.parentElement?.disabled &&
          (o.value===wanted || o.label===wanted));
        return matches.length===1?{value:matches[0].value,label:matches[0].label,index:matches[0].index}:null;
      },s.value);
      check(choice,'当前下拉框没有唯一匹配的可选项');
      await begin();await el.selectOption(choice);
      const after=await el.evaluate(select=>({value:select.value,connected:select.isConnected,
        selected:Array.from(select.selectedOptions,o=>o.label)}));
      check(after.connected && after.value===choice.value && after.selected.length===1 && after.selected[0]===choice.label,'选项回读不符');
      evidence={value:after.value,selected:after.selected};
    } else if (s.action==='click') {
      check(target.now.type!=='file','文件选择需使用 upload');
      const clickOpts=normalizeWorkClickOpts(s);
      const isDefaultClick=clickOpts.button==='left' && clickOpts.clickCount===1 && !clickOpts.modifiers.length;
      await beginTrigger();
      if (isDefaultClick) {
        await el.click();
      } else {
        await el.click({
          ...(clickOpts.button!=='left'?{button:clickOpts.button}:{}),
          ...(clickOpts.clickCount>1?{clickCount:clickOpts.clickCount}:{}),
          ...(clickOpts.modifiers.length?{modifiers:clickOpts.modifiers}:{})
        });
        evidence={
          ...(clickOpts.button!=='left'?{button:clickOpts.button}:{}),
          ...(clickOpts.clickCount>1?{click_count:clickOpts.clickCount}:{}),
          ...(clickOpts.modifiers.length?{modifiers:clickOpts.modifiers}:{})
        };
      }
    } else if (s.action==='press_key') {
      const key=globalThis.geminiOfficeFieldKey(s.value);
      await beginTrigger();await el.press(key.chord);
    } else if (s.action==='hover') {
      await begin();await el.hover();
    } else if (s.action==='drag') {
      let destTarget=null,tx=0,ty=0;
      const srcBox=await el.boundingBox?.().catch(()=>null);
      check(srcBox && srcBox.width>0 && srcBox.height>0,'target_not_found：无法获取拖拽起点位置');
      const sx=Math.round(srcBox.x+srcBox.width/2),sy=Math.round(srcBox.y+srcBox.height/2);
      try {
        if (s.to_ref) {
          destTarget=await reference(row,s.to_ref);
          const db=await destTarget.handle.boundingBox?.().catch(()=>null);
          check(db && db.width>0 && db.height>0,'target_not_found：无法获取拖拽终点位置');
          tx=Math.round(db.x+db.width/2);ty=Math.round(db.y+db.height/2);
        } else if (typeof s.to_selector==='string' && s.to_selector.trim()) {
          destTarget=await resolveDirectTarget(row,{selector:s.to_selector,frame:s.frame,action:'drag'});
          const db=await destTarget.handle.boundingBox?.().catch(()=>null);
          check(db && db.width>0 && db.height>0,'target_not_found：无法获取拖拽终点位置');
          tx=Math.round(db.x+db.width/2);ty=Math.round(db.y+db.height/2);
        } else if (Array.isArray(s.to_point_1000) && s.to_point_1000.length===2) {
          const [ptx,pty]=s.to_point_1000.map(Number);
          check(Number.isFinite(ptx) && Number.isFinite(pty) && ptx>=0 && ptx<=1000 && pty>=0 && pty<=1000,'to_point_1000 需为 0–1000 的 [x,y] 坐标');
          const vp=await row.page.mainFrame().evaluate(()=>typeof innerWidth==='number'?{w:innerWidth,h:innerHeight}:{w:1280,h:800});
          tx=Math.round(ptx/1000*Math.max(1,vp.w));ty=Math.round(pty/1000*Math.max(1,vp.h));
        } else {
          throw Error('drag 需要 to_ref、to_selector 或 to_point_1000');
        }
        if (destTarget?.now && (destTarget.now.financial || destTarget.now.sensitive_action || destTarget.now.destructive)) {
          const isFin=Boolean(destTarget.now.financial);
          const isDest=Boolean(destTarget.now.destructive || (!isFin && destTarget.now.sensitive_action));
          const reviewDecision=await evaluateWorkReviewDecision(row,{financial:isFin,destructive:isDest});
          if (reviewDecision.required) {
            const kind=isFin?'finance':'destructive';
            const summary=destTarget.now.financial_summary || destTarget.now.name || (isFin?'敏感支付操作确认':'敏感删除操作确认');
            const fp=createHash('sha256').update(JSON.stringify([row.id,row.page.url(),destTarget.doc,s.to_ref || s.to_selector,'drag_dest',summary,destTarget.now.review_context])).digest('hex');
            if (approval!==fp) {
              const err=challenge(kind,row,summary);
              err.review.fingerprint=fp;throw err;
            }
          }
        }
        await begin();
        if (String(s.drag_mode || '').toLowerCase()==='html5') {
          const h5=await dispatchWorkHtml5DragAtPoints(target.frame || row.page.mainFrame(),sx,sy,tx,ty);
          evidence={dragged:true,drag_mode:'html5',data_types:h5.data_types,events:h5.events};
        } else {
          await row.page.mouse.move(sx,sy);
          await row.page.mouse.down();
          try {await row.page.mouse.move(tx,ty,{steps:8});}
          finally {await row.page.mouse.up();}
          evidence={dragged:true};
        }
      } finally {
        if (destTarget?.ephemeral) await destTarget.handle?.dispose?.().catch(()=>{});
      }
    } else if (s.action==='scroll') {
      await begin();await el.scrollIntoViewIfNeeded();
      if(s.value || s.direction || s.delta_x!==undefined || s.delta_y!==undefined) {
        const spec=parseWorkScrollSpec(s);
        await guard();
        const scrolled=await el.evaluate((node,sp)=>{
          if (sp.horizontal) {
            for(let cur=node;cur;cur=cur.parentElement || cur.getRootNode?.()?.host || null) {
              if(cur.scrollWidth>cur.clientWidth+1 && /auto|scroll|overlay/i.test(getComputedStyle(cur).overflowX)) {
                const dx=sp.hasDeltaX?sp.dx:((sp.dir==='left'?-1:1)*cur.clientWidth);
                const before=Math.round(cur.scrollLeft);
                cur.scrollBy({left:dx,behavior:'instant'});
                return {position:Math.round(cur.scrollLeft),scroll_x:Math.round(cur.scrollLeft),delta_x:dx,changed:Math.round(cur.scrollLeft)!==before};
              }
            }
            const dx=sp.hasDeltaX?sp.dx:((sp.dir==='left'?-1:1)*innerWidth);
            const before=Math.round(scrollX);
            window.scrollBy({left:dx,behavior:'instant'});
            return {position:Math.round(scrollX),scroll_x:Math.round(scrollX),delta_x:dx,changed:Math.round(scrollX)!==before};
          }
          for(let cur=node;cur;cur=cur.parentElement || cur.getRootNode?.()?.host || null) {
            if(cur.scrollHeight>cur.clientHeight+1 && /auto|scroll|overlay/i.test(getComputedStyle(cur).overflowY)) {
              const dy=sp.hasDeltaY?sp.dy:((sp.dir==='up'?-1:1)*cur.clientHeight);
              const before=Math.round(cur.scrollTop);
              cur.scrollBy({top:dy,behavior:'instant'});
              return {position:Math.round(cur.scrollTop),changed:Math.round(cur.scrollTop)!==before};
            }
          }
          const dy=sp.hasDeltaY?sp.dy:((sp.dir==='up'?-1:1)*innerHeight);
          const before=Math.round(scrollY);
          window.scrollBy({top:dy,behavior:'instant'});
          return {position:Math.round(scrollY),changed:Math.round(scrollY)!==before};
        },spec);
        if (spec.horizontal) evidence=scrolled;
      }
    } else {
      const isFileInput=target.now.type==='file';
      const performUploadBatch=async fileList=>{
        for (const file of fileList) {
          check(!globalThis.geminiOfficeSensitiveAttachment(file.filename) && !globalThis.geminiOfficeSensitiveAttachment(file.path), 'credential_protected：禁止上传敏感附件');
        }
        check(Array.isArray(fileList) && fileList.length>=1 && fileList.length<=20,'单次可上传 1 至 20 个文件');
        await guard();
        if (s.ref) await reference(row,s.ref);
        await begin();
        const pathArgs=fileList.length===1 ? fileList[0].path : fileList.map(f=>f.path);
        if (isFileInput) {
          const probeKey='__goUploadProbe_'+randomUUID().replace(/-/g,'');
          await el.evaluate((e,key)=>{
            const root=(typeof e.getRootNode==='function'?e.getRootNode():null) || e.ownerDocument || e;
            const rec={fired:false,files:[]};
            const onEv=ev=>{
              if (ev.target!==e && !(typeof ev.composedPath==='function' && ev.composedPath().includes(e))) return;
              rec.fired=true;
              const list=Array.from(e.files || [],f=>({name:f.name,size:f.size}));
              if (list.length) rec.files=list;
            };
            root.addEventListener?.('input',onEv,{capture:true});
            root.addEventListener?.('change',onEv,{capture:true});
            e[key]={rec,cleanup:()=>{
              root.removeEventListener?.('input',onEv,{capture:true});
              root.removeEventListener?.('change',onEv,{capture:true});
              delete e[key];
            }};
          },probeKey).catch(()=>{});
          try {
            await el.setInputFiles(pathArgs);
            const result=await el.evaluate((e,key)=>{
              const postFiles=Array.from(e.files || [],f=>({name:f.name,size:f.size}));
              const entry=e[key];
              const observed=entry?{fired:entry.rec.fired,files:entry.rec.files}:{fired:false,files:[]};
              if (entry) entry.cleanup();
              return {postFiles,observed};
            },probeKey);
            const matchesAll=list=>Array.isArray(list) && fileList.every(file=>list.some(f=>f.name===file.filename && (file.bytes==null || f.size===file.bytes)));
            const postMatched=matchesAll(result?.postFiles);
            const preResetMatched=!postMatched && Boolean(result?.observed?.fired) && matchesAll(result?.observed?.files);
            check(postMatched || preResetMatched,'页面附件回读不符');
            const primary=fileList[0];
            if (fileList.length===1) {
              return {filename:primary.filename,bytes:primary.bytes,...(primary.sha256?{sha256:primary.sha256}:{}),...(preResetMatched?{cleared_on_change:true}:{})};
            }
            return {
              count:fileList.length,
              files:fileList.map(f=>({filename:f.filename,bytes:f.bytes,...(f.sha256?{sha256:f.sha256}:{})})),
              ...(preResetMatched?{cleared_on_change:true}:{})
            };
          } finally {
            await el.evaluate((e,key)=>{try{e[key]?.cleanup?.();}catch{}},probeKey).catch(()=>{});
          }
        }
        // Visible upload trigger (button/label/dropzone): intercept filechooser on click.
        const chooserPromise=row.page.waitForEvent('filechooser',{timeout:3000});
        chooserPromise.catch(()=>{});
        await el.click();
        const chooser=await chooserPromise;
        await chooser.setFiles(pathArgs);
        if (fileList.length===1) {
          const primary=fileList[0];
          return {filename:primary.filename,bytes:primary.bytes,...(primary.sha256?{sha256:primary.sha256}:{}),via:'filechooser'};
        }
        return {
          count:fileList.length,
          files:fileList.map(f=>({filename:f.filename,bytes:f.bytes,...(f.sha256?{sha256:f.sha256}:{})})),
          via:'filechooser'
        };
      };
      if (s.artifact) {
        check(typeof upload==='function','上传需要已核验的办公成品');
        evidence=await upload(s.artifact,file=>performUploadBatch([file]),project);
      } else if (Array.isArray(s.paths) && s.paths.length) {
        check(s.paths.length<=20,'单次最多上传 20 个文件');
        const resolvedFiles=[];
        for (const item of s.paths) {
          const rawP=typeof item==='string'?item:(typeof item?.path==='string'?item.path:'');
          resolvedFiles.push(await resolveAuthorizedLocalUpload(rawP,project));
        }
        evidence=await performUploadBatch(resolvedFiles);
      } else if (typeof s.path==='string' && s.path.trim()) {
        const localFile=await resolveAuthorizedLocalUpload(s.path,project);
        evidence=await performUploadBatch([localFile]);
      } else {
        throw Error('upload / upload_files 需要 artifact、本地文件 path 或 paths/files 数组');
      }
    }
    await guard();
    await permittedFrame(row,row.page.mainFrame());
    let verified=(s.action==='fill' && (evidence?.matched || evidence?.normalized)) || s.action==='select' || (['upload','upload_files'].includes(s.action) && evidence?.via!=='filechooser') ||
      s.action==='scroll' && evidence?.changed===true;
    if (s.action==='click' && !s.expect) {
      const keys=['checked','pressed','expanded','selected'].filter(k=>target.now[k]!==undefined);
      if (keys.length && documentId(target.frame)===target.docId) {
        const after=await el.evaluate(inspectControls).catch(()=>null);
        const key=keys.find(k=>after?.[k]!==undefined && JSON.stringify(after[k])!==JSON.stringify(target.now[k]));
        if (key) {evidence={...evidence,property:key,before:target.now[key],after:after[key]};verified=true;}
      }
    }
    if (s.expect) {
      evidence={...evidence,result:await readOutcome(target)};
      verified=!previousMatch;
      if (previousMatch) evidence.already_satisfied=true;
    }
    return {action:s.action,status:verified?'verified':'dispatched',dispatched:true,target:identity,...(target.retargeted?{retargeted:true}:{}),...(evidence?{evidence}:{})};
    } finally {
      releaseTargetView();
      if (target.ephemeral) await el?.dispose?.().catch(()=>{});
    }
  }
  async function evaluateScript(row,args,signal) {
    signal?.throwIfAborted();
    await resolveWritePolicy();
    const rawOutFile=args.output_to_file;
    const outTarget=rawOutFile!==undefined && rawOutFile!==null && rawOutFile!==''
      ? await resolveBrowserOutputFile(rawOutFile,args.project_root)
      : null;
    const code=args.script ?? args.expression ?? args.code;
    check(typeof code==='string' && code.trim().length>=1 && code.length<=32768,'eval 需要 1–32768 字的有效 JS 表达式或脚本（script/expression）');
    const timeoutMs=Math.min(Math.max(500,Number(args.timeout_ms) || 10000),30000);
    const targetFrame=await resolveTargetFrame(row,args.frame);
    const frameDoc=targetFrame.url();
    const frameOrigin=await permittedFrame(row,targetFrame);
    signal?.throwIfAborted();
    const AsyncFn=Object.getPrototypeOf(async function(){}).constructor;
    let isExpr=false;
    try {new AsyncFn('return (\n'+code+'\n);');isExpr=true;}
    catch {
      // Validate as async function body so syntax errors fail clearly before touching the page.
      new AsyncFn(code);
    }
    const body=isExpr?`return (\n${code}\n);`:code;
    const evalMaxBytes=outTarget?WORK_EVAL_FILE_MAX_BYTES:WORK_EVAL_MAX_BYTES;
    const evalMaxArray=outTarget?50000:500;
    // Pass as string expression to Playwright frame.evaluate (runs via CDP Runtime.evaluate, bypassing page CSP).
    const wrapped=`(async()=>{
      const __raw=await (async()=>{\n${body}\n})();
      const __seen=new WeakSet();
      const __norm=(v,d=0)=>{
        if(v===undefined) return null;
        if(v===null||typeof v==='boolean'||typeof v==='string') return v;
        if(typeof v==='number') return Number.isFinite(v)?v:String(v);
        if(typeof v==='bigint') return v.toString();
        if(typeof v==='function') return '[Function '+(v.name||'anonymous')+']';
        if(typeof v==='symbol') return String(v);
        if(d>10) return '[MaxDepth]';
        if(v instanceof Error) return {name:v.name,message:v.message};
        if(v instanceof Date) return v.toISOString();
        if(v instanceof RegExp) return String(v);
        if(typeof Element==='function'&&v instanceof Element){
          const id=v.id?'#'+v.id:'';
          const cls=typeof v.className==='string'&&v.className.trim()?'.'+v.className.trim().split(/\\s+/).slice(0,3).join('.'):'';
          return '<'+v.tagName.toLowerCase()+id+cls+'>';
        }
        if(typeof v==='object'){
          if(v instanceof BigInt) return v.toString();
          if(__seen.has(v)) return '[Circular]';
          __seen.add(v);
          try {
            if(Array.isArray(v)) return v.slice(0,${evalMaxArray}).map(x=>__norm(x,d+1));
            if(v instanceof Map) return Array.from(v.entries()).slice(0,2000).map(([k,val])=>[__norm(k,d+1),__norm(val,d+1)]);
            if(v instanceof Set) return Array.from(v.values()).slice(0,2000).map(val=>__norm(val,d+1));
            const out={};
            for(const k of Object.keys(v).slice(0,500)){try{out[k]=__norm(v[k],d+1);}catch{out[k]='[Unreadable]';}}
            return out;
          } finally {__seen.delete(v);}
        }
        return String(v);
      };
      const __val=__norm(__raw);
      const __json=JSON.stringify(__val,(_,x)=>typeof x==='bigint'?x.toString():x);
      const __bytes=new TextEncoder().encode(__json).length;
      if(__bytes<=${evalMaxBytes}) return {ok:true,value:__val,value_type:__raw===undefined?'undefined':Array.isArray(__raw)?'array':typeof __raw,bytes:__bytes};
      return {ok:true,truncated:true,total_bytes:__bytes,preview:__json.slice(0,${evalMaxBytes-4096}),message:'eval 返回超过 ${outTarget?'4 MiB':'64 KB'}，已截断；请在脚本中筛选字段或分页后重读'};
    })()`;
    let timer,onAbort;
    let outcome;
    try {
      const evalPromise=Promise.resolve().then(()=>targetFrame.evaluate(wrapped));
      evalPromise.catch(()=>{});
      const racers=[
        evalPromise,
        new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('eval 执行超时 ('+timeoutMs+'ms)')),timeoutMs);timer.unref?.();})
      ];
      if (signal) {
        racers.push(new Promise((_,reject)=>{
          if (signal.aborted) {reject(signal.reason || Error('Aborted'));return;}
          onAbort=()=>reject(signal.reason || Error('Aborted'));
          signal.addEventListener('abort',onAbort,{once:true});
        }));
      }
      outcome=await Promise.race(racers);
      signal?.throwIfAborted();
    } finally {
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort',onAbort);
    }
    await permittedFrame(row,targetFrame);
    scheduleSessionStateSave(row.sessionId);
    if (outTarget) {
      const serialized=outcome.truncated
        ? String(outcome.preview || '')
        : (typeof outcome.value==='string' ? outcome.value : JSON.stringify(outcome.value,null,2)+'\n');
      const fileMeta=await writeBrowserOutputFile(outTarget,serialized);
      return {
        ok:true,
        surface:'work',
        tab_id:row.id,
        origin:frameOrigin || row.origin,
        ...(args.frame!=null?{frame:args.frame}:{}),
        url:targetFrame.url() || frameDoc,
        value_type:outcome.value_type,
        ...(outcome.truncated?{truncated:true,total_bytes:outcome.total_bytes,message:outcome.message}:{}),
        ...fileMeta
      };
    }
    return {
      ...outcome,
      surface:'work',
      tab_id:row.id,
      origin:frameOrigin || row.origin,
      ...(args.frame!=null?{frame:args.frame}:{}),
      url:targetFrame.url() || frameDoc
    };
  }
  async function extract(row,args,signal) {
    signal?.throwIfAborted();
    const rawOutFile=args.output_to_file;
    let outTarget=null;
    if (rawOutFile!==undefined && rawOutFile!==null && rawOutFile!=='') {
      await resolveWritePolicy();
      outTarget=await resolveBrowserOutputFile(rawOutFile,args.project_root);
    }
    const selector=args.selector;
    check(selector===undefined || typeof selector==='string' && selector.trim().length>=1 && selector.length<=240,'selector 需为 1–240 字的有效 CSS 选择器');
    const tableOnly=args.table===true;
    const maxItems=args.max_items??100;
    check(Number.isInteger(maxItems) && maxItems>=1 && maxItems<=500,'max_items 需为 1 至 500 的整数');
    const targetFrame=await resolveTargetFrame(row,args.frame);
    const frameDoc=targetFrame.url();
    const frameOrigin=await permittedFrame(row,targetFrame);
    signal?.throwIfAborted();
    const extracted=await targetFrame.evaluate(extractStructuredDom,{
      selector:selector?selector.trim():null,
      tableOnly,
      maxItems,
      maxText:outTarget?WORK_EVAL_FILE_MAX_BYTES:120000
    });
    if (extracted.selector_error) throw Error('selector_invalid：CSS 选择器格式无效：'+extracted.selector_error);
    await permittedFrame(row,targetFrame);
    check(!targetFrame.isDetached() && targetFrame.url()===frameDoc,'frame_changed：提取期间页面已导航');
    const title=(await row.page.title()).slice(0,180);
    if (outTarget) {
      const extLow=extname(outTarget).toLowerCase();
      let payloadText='';
      if (extLow==='.json') {
        payloadText=JSON.stringify({
          url:frameDoc,
          title,
          selector:selector?selector.trim():null,
          table_only:tableOnly,
          matched_count:extracted.matched_count,
          text:extracted.text,
          links:extracted.links,
          tables:extracted.tables,
          ...(extracted.items?{items:extracted.items}:{})
        },null,2)+'\n';
      } else if ((extLow==='.csv' || extLow==='.tsv') && Array.isArray(extracted.tables) && extracted.tables.length) {
        const delim=extLow==='.tsv'?'\t':',';
        const esc=cell=>{
          const s=String(cell ?? '');
          if (delim==='\t') return s.replace(/[\t\r\n]+/g,' ');
          return /[",\r\n]/.test(s)?`"${s.replace(/"/g,'""')}"`:s;
        };
        const outLines=[];
        for (let ti=0;ti<extracted.tables.length;ti++) {
          const tbl=extracted.tables[ti];
          if (extracted.tables.length>1) outLines.push(`# Table ${ti+1}`);
          if (Array.isArray(tbl?.headers) && tbl.headers.length) outLines.push(tbl.headers.map(esc).join(delim));
          for (const r of (Array.isArray(tbl?.rows)?tbl.rows:[])) {
            outLines.push((Array.isArray(r)?r:[r]).map(esc).join(delim));
          }
        }
        payloadText=outLines.join('\n')+'\n';
      } else {
        const parts=[];
        if (extracted.text) parts.push(extracted.text);
        if (Array.isArray(extracted.tables) && extracted.tables.length && (tableOnly || !extracted.text)) {
          for (let ti=0;ti<extracted.tables.length;ti++) {
            const tbl=extracted.tables[ti];
            const tLines=[`--- Table ${ti+1} ---`];
            if (Array.isArray(tbl?.headers) && tbl.headers.length) tLines.push(tbl.headers.join('\t'));
            for (const r of (Array.isArray(tbl?.rows)?tbl.rows:[])) {
              tLines.push((Array.isArray(r)?r:[r]).map(v=>String(v ?? '').replace(/[\t\r\n]+/g,' ')).join('\t'));
            }
            parts.push(tLines.join('\n'));
          }
        }
        payloadText=parts.join('\n\n')+(parts.length?'\n':'');
      }
      const fileMeta=await writeBrowserOutputFile(outTarget,payloadText);
      return {
        ok:true,
        surface:'work',
        tab_id:row.id,
        origin:frameOrigin || row.origin,
        ...(args.frame!=null?{frame:args.frame}:{}),
        url:frameDoc,
        title,
        selector:selector?selector.trim():null,
        table_only:tableOnly,
        matched_count:extracted.matched_count,
        tables_count:Array.isArray(extracted.tables)?extracted.tables.length:0,
        links_count:Array.isArray(extracted.links)?extracted.links.length:0,
        ...fileMeta
      };
    }
    return {
      ok:true,
      surface:'work',
      tab_id:row.id,
      origin:frameOrigin || row.origin,
      ...(args.frame!=null?{frame:args.frame}:{}),
      url:frameDoc,
      title,
      selector:selector?selector.trim():null,
      table_only:tableOnly,
      matched_count:extracted.matched_count,
      text:extracted.text,
      links:extracted.links,
      tables:extracted.tables,
      ...(extracted.items?{items:extracted.items}:{})
    };
  }
  async function settlePendingDiagBodies(row,maxWaitMs=250) {
    if (!row?.pendingDiagBodies?.size) return;
    const pending=[...row.pendingDiagBodies];
    let timer;
    try {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise(res=>{timer=setTimeout(res,maxWaitMs);timer.unref?.();})
      ]);
    } finally {clearTimeout(timer);}
  }
  function filterConsoleDiag(entries,args={}) {
    const list=Array.isArray(entries)?entries:[];
    if (args?.include_logs===true) return list;
    if (Array.isArray(args?.levels) && args.levels.length>0) {
      const normalized=new Set(args.levels.map(l=>String(l || '').trim().toLowerCase()).map(l=>l==='warning'?'warn':l).filter(Boolean));
      if (normalized.has('all')) return list;
      return list.filter(e=>normalized.has(e?.level));
    }
    return list.filter(e=>e?.level==='error' || e?.level==='warn');
  }
  function shouldAttachDiagnostics(args,row) {
    if (args?.include_diagnostics===false) return false;
    if (args?.include_diagnostics===true) return true;
    return isSafeLoopbackUrl(row?.lastUrl || row?.origin);
  }
  async function buildInlineDiagnostics(row,args={}) {
    await settlePendingDiagBodies(row,250);
    const diag=row?.diagnostics || {console:[],pageerrors:[],http_errors:[],ws_errors:[]};
    const allConsole=diag.console || [];
    const consoleErrors=allConsole.filter(e=>e.level==='error' || e.level==='warn').slice(-10);
    const logEntries=allConsole.filter(e=>e.level==='log' || e.level==='info' || e.level==='debug').slice(-10);
    const pageErrors=(diag.pageerrors || []).slice(-10);
    const httpErrors=(diag.http_errors || []).slice(-10);
    const wsErrors=(diag.ws_errors || []).slice(-5);
    const includeLogs=args?.include_logs===true ||
      (Array.isArray(args?.levels) && args.levels.some(l=>['all','log','info','debug'].includes(String(l || '').trim().toLowerCase()))) ||
      isSafeLoopbackUrl(row?.lastUrl || row?.origin);
    return {
      console_errors:consoleErrors,
      page_errors:pageErrors,
      http_errors:httpErrors,
      ...(wsErrors.length?{ws_errors:wsErrors}:{}),
      ...(includeLogs?{last_logs:logEntries}:{}),
      counts:{
        console_errors:consoleErrors.length,
        page_errors:pageErrors.length,
        http_errors:httpErrors.length,
        ws_errors:wsErrors.length,
        logs:logEntries.length
      }
    };
  }
  const PLAN_VALID_OPS=new Set([
    'assert_context','click','fill','type','focus_and_type','select','press_key',
    'hover','scroll','wait_until','read','submit','submit_and_verify'
  ]);
  function normalizePlanFuzzyText(text) {
    return String(text || '')
      .normalize('NFKC')
      .replace(/[，。！？：；、“”‘’（）【】]/g,ch=>({
        '，':',','。':'.','！':'!','？':'?','：':':','；':';','、':',',
        '“':'"','”':'"','‘':"'",'’':"'",'（':'(','）':')','【':'[','】':']'
      }[ch] || ch))
      .replace(/\s+/g,' ')
      .trim()
      .toLowerCase();
  }
  function planFuzzySimilarity(actualRaw,expectedRaw) {
    const a=normalizePlanFuzzyText(actualRaw);
    const e=normalizePlanFuzzyText(expectedRaw);
    if (!e) return 1;
    if (!a) return 0;
    if (a.includes(e)) return 1;
    const aCompact=a.replace(/\s+/g,'');
    const eCompact=e.replace(/\s+/g,'');
    if (aCompact.includes(eCompact)) return 1;
    if (eCompact.length<2 || aCompact.length<2) return 0;
    const bigrams=s=>{
      const m=new Map();
      for (let i=0;i<s.length-1;i++) {
        const bg=s.slice(i,i+2);
        m.set(bg,(m.get(bg) || 0)+1);
      }
      return m;
    };
    const eb=bigrams(eCompact);
    const ab=bigrams(aCompact);
    let hits=0;
    for (const [bg,cnt] of eb) hits+=Math.min(cnt,ab.get(bg) || 0);
    return hits/Math.max(1,eCompact.length-1);
  }
  async function listPermittedPlanFrames(row) {
    const out=[];
    const top=row.page.mainFrame();
    if (top && !top.isDetached?.()) out.push(top);
    const allFrames=typeof row.page.frames==='function' ? row.page.frames() : [];
    for (const f of allFrames) {
      if (!f || f===top || f.isDetached?.() || out.length>=12) continue;
      const fUrl=String(f.url?.() || '');
      if (!fUrl || fUrl==='about:blank' || fUrl.startsWith('javascript:')) continue;
      try {
        await permittedFrame(row,f);
        out.push(f);
      } catch {}
    }
    return out;
  }
  async function capturePlanState(row) {
    const top=row.page.mainFrame();
    const url=String(row.page.url?.() || top.url?.() || '');
    const title=String(await row.page.title?.().catch(()=>'') || '').slice(0,180);
    try {
      const frames=await listPermittedPlanFrames(row);
      const textParts=[];
      const allControls=[];
      for (let fi=0;fi<frames.length && allControls.length<400;fi++) {
        const frame=frames[fi];
        if (frame.isDetached?.()) continue;
        const dom=await frame.evaluate(({ctrlSel,secretSel,secretNameSpec,maxControls,frameIdx})=>{
          if (typeof document==='undefined') return null;
          const secretNameRe=new RegExp(secretNameSpec.source,secretNameSpec.flags);
          const norm=v=>String(v || '').replace(/\s+/g,' ').trim();
          const isSecret=el=>{
            if (!el || el.nodeType!==1) return false;
            if (el.matches?.(secretSel)) return true;
            const tag=String(el.tagName || '').toLowerCase();
            const type=String(el.type || '').toLowerCase();
            if ((tag==='input' || tag==='textarea' || el.isContentEditable) && !['button','submit','reset','checkbox','radio','file'].includes(type)) {
              const labelTxt=Array.from(el.labels || [],l=>l.innerText || l.textContent).join(' ');
              const sig=norm([el.getAttribute?.('aria-label'),labelTxt,el.placeholder,el.name,el.id].filter(Boolean).join(' '));
              if (secretNameRe.test(sig)) return true;
            }
            return false;
          };
          const vis=el=>{
            if (!el || !el.isConnected) return false;
            const r=el.getBoundingClientRect?.();
            if (!r || r.width<=0 || r.height<=0) return false;
            const st=getComputedStyle(el);
            return st.display!=='none' && st.visibility!=='hidden';
          };
          const roots=[document];
          const seenRoots=new Set([document]);
          const skipShadowTags=new Set(['SCRIPT','STYLE','LINK','META','TITLE','NOSCRIPT','SVG','PATH','IMG','BR','HR']);
          for (let ri=0;ri<roots.length && roots.length<512;ri++) {
            try {
              const tw=document.createTreeWalker(roots[ri],NodeFilter.SHOW_ELEMENT);
              for (let el=tw.nextNode();el && roots.length<512;el=tw.nextNode()) {
                if (!skipShadowTags.has(el.tagName) && el.shadowRoot && !seenRoots.has(el.shadowRoot)) {
                  seenRoots.add(el.shadowRoot);
                  roots.push(el.shadowRoot);
                }
              }
            } catch {}
          }
          const pieces=[];
          const bodyTxt=norm(document.body?.innerText || '');
          if (bodyTxt) pieces.push(bodyTxt);
          for (let ri=1;ri<roots.length;ri++) {
            const sr=roots[ri];
            const host=sr.host;
            if (host && !vis(host)) continue;
            const srChunks=[];
            for (const ch of (sr.children || [])) {
              const ct=String(ch.tagName || '').toUpperCase();
              if (ct==='STYLE' || ct==='SCRIPT' || ct==='LINK' || ct==='SLOT') continue;
              if (!vis(ch)) continue;
              const t=norm(ch.innerText || ch.textContent || '');
              if (t) srChunks.push(t);
            }
            if (srChunks.length) pieces.push(srChunks.join(' '));
          }
          const rawText=norm(pieces.join(' ')).slice(0,8000);
          const controls=[];
          const seenEl=new Set();
          const seenKeys=new Map();
          const keyPrefix=frameIdx>0 ? `f${frameIdx}:` : '';
          for (const root of roots) {
            if (controls.length>=maxControls) break;
            const nodes=root.querySelectorAll ? Array.from(root.querySelectorAll(ctrlSel)) : [];
            for (let i=0;i<nodes.length && controls.length<maxControls;i++) {
              const el=nodes[i];
              if (seenEl.has(el) || !vis(el) || isSecret(el)) continue;
              seenEl.add(el);
              const tag=String(el.tagName || '').toLowerCase();
              const type=String(el.type || '').toLowerCase();
              const role=el.getAttribute?.('role') || ({button:'button',select:'combobox',textarea:'textbox',a:'link'}[tag] || tag);
              const lbl=norm(el.getAttribute?.('aria-label') || Array.from(el.labels || [],l=>l.innerText || l.textContent).join(' ') || el.placeholder || (!el.isContentEditable && el.innerText) || el.name || el.id || '').slice(0,120);
              const baseKey=keyPrefix+(el.id ? ('#'+el.id) : (el.getAttribute?.('data-testid') ? ('tid:'+el.getAttribute('data-testid')) : (`${role}|${lbl}`)));
              const dup=seenKeys.get(baseKey) || 0;
              seenKeys.set(baseKey,dup+1);
              const key=dup>0 ? `${baseKey}#${dup}` : baseKey;
              const val=type==='file'?undefined:(typeof el.value==='string'?el.value.slice(0,400):(el.isContentEditable?norm(el.textContent).slice(0,400):undefined));
              const checked=['checkbox','radio'].includes(type)?Boolean(el.checked):(el.hasAttribute?.('aria-checked')?el.getAttribute('aria-checked'):undefined);
              const selected=tag==='select'?Array.from(el.selectedOptions || [],o=>norm(o.label || o.value)):undefined;
              controls.push({key,role,name:lbl,disabled:Boolean(el.disabled || el.getAttribute?.('aria-disabled')==='true'),...(val!==undefined?{value:val}:{}),...(checked!==undefined?{checked}:{}),...(selected?{selected}:{})});
            }
          }
          return {text:rawText,controls};
        },{ctrlSel:controls,secretSel:secret,secretNameSpec:BROWSER_RISK_POLICY_SPEC.secretName,maxControls:400-allControls.length,frameIdx:fi}).catch(()=>null);
        if (dom) {
          if (dom.text) textParts.push(dom.text);
          if (Array.isArray(dom.controls)) allControls.push(...dom.controls);
        }
      }
      const combinedText=textParts.join(' ').slice(0,12000);
      return {
        url,title,text:combinedText,
        textHash:createHash('sha256').update(combinedText).digest('hex'),
        controls:allControls
      };
    } catch {}
    return {url,title,text:'',textHash:createHash('sha256').update('').digest('hex'),controls:[]};
  }
  function computeDirtyReport(before,after) {
    const urlChanged=before.url!==after.url;
    const titleChanged=before.title!==after.title;
    const textChanged=before.textHash!==after.textHash;
    const prevMap=new Map((before.controls || []).map(c=>[c.key,c]));
    const nextMap=new Map((after.controls || []).map(c=>[c.key,c]));
    const addedControls=[],removedControls=[],changedControls=[];
    for (const [k,cur] of nextMap) {
      const old=prevMap.get(k);
      if (!old) {
        if (addedControls.length<30) addedControls.push({key:cur.key,role:cur.role,name:cur.name,...(cur.value!==undefined?{value:cur.value}:{})});
      } else {
        const oldSig=JSON.stringify([old.name,old.disabled,old.value,old.checked,old.selected]);
        const curSig=JSON.stringify([cur.name,cur.disabled,cur.value,cur.checked,cur.selected]);
        if (oldSig!==curSig && changedControls.length<30) {
          changedControls.push({
            key:cur.key,role:cur.role,name:cur.name,
            before:{...(old.value!==undefined?{value:old.value}:{}),...(old.checked!==undefined?{checked:old.checked}:{}),...(old.selected!==undefined?{selected:old.selected}:{}),disabled:old.disabled},
            after:{...(cur.value!==undefined?{value:cur.value}:{}),...(cur.checked!==undefined?{checked:cur.checked}:{}),...(cur.selected!==undefined?{selected:cur.selected}:{}),disabled:cur.disabled}
          });
        }
      }
    }
    for (const [k,old] of prevMap) {
      if (!nextMap.has(k) && removedControls.length<30) {
        removedControls.push({key:old.key,role:old.role,name:old.name});
      }
    }
    const changedCount=addedControls.length+removedControls.length+changedControls.length;
    return {
      changed:Boolean(urlChanged || titleChanged || textChanged || changedCount>0),
      url_changed:urlChanged,
      title_changed:titleChanged,
      text_changed:textChanged,
      added_controls:addedControls,
      removed_controls:removedControls,
      changed_controls:changedControls,
      changed_count:changedCount
    };
  }
  async function verifyPlanContext(row,checkSpec={}) {
    const failures=[];
    const top=row.page.mainFrame();
    const url=String(row.page.url?.() || top.url?.() || '');
    const title=String(await row.page.title?.().catch(()=>'') || '');
    const observed={url,title};
    const frames=await listPermittedPlanFrames(row);
    if (typeof checkSpec.url==='string' && checkSpec.url && url!==checkSpec.url) {
      failures.push(`url_mismatch: expected=${checkSpec.url}, actual=${url}`);
    }
    if (typeof checkSpec.url_contains==='string' && checkSpec.url_contains && !url.includes(checkSpec.url_contains)) {
      failures.push(`url_contains_mismatch: expected substring=${checkSpec.url_contains}, actual=${url}`);
    }
    if (typeof checkSpec.title_contains==='string' && checkSpec.title_contains && !title.toLowerCase().includes(checkSpec.title_contains.toLowerCase())) {
      failures.push(`title_mismatch: expected=${checkSpec.title_contains}, actual=${title}`);
    }
    const wantedText=checkSpec.text_fuzzy ?? checkSpec.text_contains ?? checkSpec.expected_text ?? checkSpec.expected_target ?? checkSpec.context_text ?? null;
    const minSim=typeof checkSpec.min_similarity==='number' ? checkSpec.min_similarity : 0.85;
    const exactMode=checkSpec.exact===true;
    let targetText='';
    if (typeof checkSpec.selector==='string' && checkSpec.selector.trim()) {
      const selTrim=checkSpec.selector.trim();
      let selRead={exists:false,text:''};
      for (const frame of frames) {
        if (frame.isDetached?.()) continue;
        const hit=await frame.evaluate(({sel,secretSel,secretNameSpec})=>{
          if (typeof document==='undefined') return {exists:false,text:''};
          const secretNameRe=new RegExp(secretNameSpec.source,secretNameSpec.flags);
          const norm=v=>String(v || '').replace(/\s+/g,' ').trim();
          const isSecret=el=>{
            if (!el || el.nodeType!==1) return false;
            if (el.matches?.(secretSel)) return true;
            const tag=String(el.tagName || '').toLowerCase();
            const type=String(el.type || '').toLowerCase();
            if ((tag==='input' || tag==='textarea' || el.isContentEditable) && !['button','submit','reset','checkbox','radio','file'].includes(type)) {
              const lbl=Array.from(el.labels || [],l=>l.innerText || l.textContent).join(' ');
              const sig=norm([el.getAttribute?.('aria-label'),lbl,el.placeholder,el.name,el.id].filter(Boolean).join(' '));
              if (secretNameRe.test(sig)) return true;
            }
            return false;
          };
          const roots=[document];
          const seenR=new Set([document]);
          for (let i=0;i<roots.length && roots.length<512;i++) {
            try {
              const tw=document.createTreeWalker(roots[i],NodeFilter.SHOW_ELEMENT);
              for (let n=tw.nextNode();n && roots.length<512;n=tw.nextNode()) {
                if (n.shadowRoot && !seenR.has(n.shadowRoot)) {seenR.add(n.shadowRoot);roots.push(n.shadowRoot);}
              }
            } catch {}
          }
          for (const r of roots) {
            let el=null;
            try {el=r.querySelector?.(sel) || null;} catch {continue;}
            if (!el || !el.isConnected) continue;
            const val=(el.tagName==='INPUT' || el.tagName==='TEXTAREA' || el.tagName==='SELECT') && !isSecret(el)
              ? String(el.value ?? '')
              : '';
            return {exists:true,text:norm(el.innerText || el.textContent || val || '')};
          }
          return {exists:false,text:''};
        },{sel:selTrim,secretSel:secret,secretNameSpec:BROWSER_RISK_POLICY_SPEC.secretName}).catch(()=>({exists:false,text:''}));
        if (hit.exists) {selRead=hit;break;}
      }
      observed.selector_exists=selRead.exists;
      observed.target_text=selRead.text.slice(0,300);
      if (!selRead.exists) {
        failures.push(`selector_not_found: ${checkSpec.selector}`);
      } else {
        targetText=selRead.text;
      }
    } else if (wantedText!=null || checkSpec.not_text!=null) {
      const parts=[];
      for (const frame of frames) {
        if (frame.isDetached?.()) continue;
        const txt=await frame.evaluate(()=>{
          if (typeof document==='undefined') return '';
          const norm=v=>String(v || '').replace(/\s+/g,' ').trim();
          const roots=[document];
          const seenR=new Set([document]);
          for (let i=0;i<roots.length && roots.length<512;i++) {
            try {
              const tw=document.createTreeWalker(roots[i],NodeFilter.SHOW_ELEMENT);
              for (let n=tw.nextNode();n && roots.length<512;n=tw.nextNode()) {
                if (n.shadowRoot && !seenR.has(n.shadowRoot)) {seenR.add(n.shadowRoot);roots.push(n.shadowRoot);}
              }
            } catch {}
          }
          const chunks=[];
          const bt=norm(document.body?.innerText || '');
          if (bt) chunks.push(bt);
          for (let ri=1;ri<roots.length;ri++) {
            for (const ch of (roots[ri].children || [])) {
              const ct=String(ch.tagName || '').toUpperCase();
              if (ct==='STYLE' || ct==='SCRIPT' || ct==='LINK' || ct==='SLOT') continue;
              const t=norm(ch.innerText || ch.textContent || '');
              if (t) chunks.push(t);
            }
          }
          return norm(chunks.join(' ')).slice(0,16000);
        }).catch(()=>'');
        if (txt) parts.push(txt);
      }
      targetText=parts.join(' ').slice(0,16000);
      observed.target_text=targetText.slice(0,300);
    }
    if (wantedText!=null && String(wantedText).trim()) {
      const w=String(wantedText);
      const matched=exactMode ? targetText.includes(w) : planFuzzySimilarity(targetText,w)>=minSim;
      if (!matched) {
        failures.push(`target_context_mismatch: expected="${w.slice(0,80)}", observed="${targetText.slice(0,120)}"`);
      }
    }
    if (typeof checkSpec.not_text==='string' && checkSpec.not_text.trim()) {
      if (targetText.toLowerCase().includes(checkSpec.not_text.trim().toLowerCase())) {
        failures.push(`forbidden_text_present: ${checkSpec.not_text}`);
      }
    }
    if (typeof checkSpec.draft_selector==='string' && checkSpec.draft_selector.trim()) {
      const draftSelTrim=checkSpec.draft_selector.trim();
      let draftRead={exists:false,value:''};
      for (const frame of frames) {
        if (frame.isDetached?.()) continue;
        const hit=await frame.evaluate(({sel,secretSel,secretNameSpec})=>{
          if (typeof document==='undefined') return {exists:false,value:''};
          const secretNameRe=new RegExp(secretNameSpec.source,secretNameSpec.flags);
          const norm=v=>String(v || '').replace(/\s+/g,' ').trim();
          const isSecret=el=>{
            if (!el || el.nodeType!==1) return false;
            if (el.matches?.(secretSel)) return true;
            const tag=String(el.tagName || '').toLowerCase();
            const type=String(el.type || '').toLowerCase();
            if ((tag==='input' || tag==='textarea' || el.isContentEditable) && !['button','submit','reset','checkbox','radio','file'].includes(type)) {
              const lbl=Array.from(el.labels || [],l=>l.innerText || l.textContent).join(' ');
              const sig=norm([el.getAttribute?.('aria-label'),lbl,el.placeholder,el.name,el.id].filter(Boolean).join(' '));
              if (secretNameRe.test(sig)) return true;
            }
            return false;
          };
          const roots=[document];
          const seenR=new Set([document]);
          for (let i=0;i<roots.length && roots.length<512;i++) {
            try {
              const tw=document.createTreeWalker(roots[i],NodeFilter.SHOW_ELEMENT);
              for (let n=tw.nextNode();n && roots.length<512;n=tw.nextNode()) {
                if (n.shadowRoot && !seenR.has(n.shadowRoot)) {seenR.add(n.shadowRoot);roots.push(n.shadowRoot);}
              }
            } catch {}
          }
          for (const r of roots) {
            let el=null;
            try {el=r.querySelector?.(sel) || null;} catch {continue;}
            if (!el || !el.isConnected || isSecret(el)) continue;
            const val=typeof el.value==='string'?el.value:String(el.innerText || el.textContent || '');
            return {exists:true,value:val};
          }
          return {exists:false,value:''};
        },{sel:draftSelTrim,secretSel:secret,secretNameSpec:BROWSER_RISK_POLICY_SPEC.secretName}).catch(()=>({exists:false,value:''}));
        if (hit.exists) {draftRead=hit;break;}
      }
      observed.draft_value=draftRead.value.slice(0,300);
      if (!draftRead.exists) {
        failures.push(`draft_selector_not_found: ${checkSpec.draft_selector}`);
      } else if (checkSpec.expected_draft!=null) {
        const expDraft=String(checkSpec.expected_draft);
        const draftOk=exactMode ? draftRead.value===expDraft : planFuzzySimilarity(draftRead.value,expDraft)>=minSim;
        if (!draftOk) failures.push(`draft_mismatch: expected="${expDraft.slice(0,80)}", actual="${draftRead.value.slice(0,120)}"`);
      }
    }
    return {ok:failures.length===0,failures,observed};
  }
  async function runPlanWaitUntil(row,waitSpec,guard) {
    if (!waitSpec || typeof waitSpec!=='object') return {met:true,elapsed_ms:0};
    const timeoutMs=Math.min(Math.max(50,Number(waitSpec.timeout_ms) || 3000),15000);
    const start=Date.now();
    const top=row.page.mainFrame();
    if (Number.isFinite(Number(waitSpec.visual_settle_ms)) && Number(waitSpec.visual_settle_ms)>0) {
      await delay(Math.min(Number(waitSpec.visual_settle_ms),1500));
    }
    const pollBackoff=[100,150,150,200];
    let pollIdx=0;
    while (true) {
      await guard();
      let met=true;
      const url=String(row.page.url?.() || top.url?.() || '');
      const title=String(await row.page.title?.().catch(()=>'') || '');
      if (typeof waitSpec.url_contains==='string' && !url.includes(waitSpec.url_contains)) met=false;
      if (met && typeof waitSpec.title_contains==='string' && !title.toLowerCase().includes(waitSpec.title_contains.toLowerCase())) met=false;
      if (met && (waitSpec.selector || waitSpec.not_exists || waitSpec.text || waitSpec.text_contains || waitSpec.not_text)) {
        const frames=await listPermittedPlanFrames(row);
        const sel=waitSpec.selector || null;
        const notSel=typeof waitSpec.not_exists==='string'?waitSpec.not_exists:null;
        const txt=waitSpec.text ?? waitSpec.text_contains ?? null;
        const notTxt=waitSpec.not_text || null;
        let selFound=!sel,notSelClear=true,txtFound=!txt,notTxtClear=true;
        for (const frame of frames) {
          if (frame.isDetached?.()) continue;
          const probe=await frame.evaluate(({sel:s,notSel:ns,wantText})=>{
            if (typeof document==='undefined') return {selFound:false,notSelVisible:false,text:''};
            const norm=v=>String(v || '').replace(/\s+/g,' ').trim();
            const isVis=el=>{
              if (!el || !el.isConnected) return false;
              const r=el.getBoundingClientRect?.();
              if (!r || r.width<=0 || r.height<=0) return false;
              const st=getComputedStyle(el);
              return st.display!=='none' && st.visibility!=='hidden';
            };
            const roots=[document];
            const seenR=new Set([document]);
            for (let i=0;i<roots.length && roots.length<512;i++) {
              try {
                const tw=document.createTreeWalker(roots[i],NodeFilter.SHOW_ELEMENT);
                for (let n=tw.nextNode();n && roots.length<512;n=tw.nextNode()) {
                  if (n.shadowRoot && !seenR.has(n.shadowRoot)) {seenR.add(n.shadowRoot);roots.push(n.shadowRoot);}
                }
              } catch {}
            }
            let foundSel=false,foundNotSel=false;
            for (const r of roots) {
              if (s && !foundSel) {
                try {const el=r.querySelector?.(s);if (el && isVis(el)) foundSel=true;} catch {}
              }
              if (ns && !foundNotSel) {
                try {const el=r.querySelector?.(ns);if (el && isVis(el)) foundNotSel=true;} catch {}
              }
            }
            let text='';
            if (wantText) {
              const chunks=[];
              const bt=norm(document.body?.innerText || '');
              if (bt) chunks.push(bt);
              for (let ri=1;ri<roots.length;ri++) {
                for (const ch of (roots[ri].children || [])) {
                  const ct=String(ch.tagName || '').toUpperCase();
                  if (ct==='STYLE' || ct==='SCRIPT' || ct==='LINK' || ct==='SLOT') continue;
                  const t=norm(ch.innerText || ch.textContent || '');
                  if (t) chunks.push(t);
                }
              }
              text=norm(chunks.join(' '));
            }
            return {selFound:foundSel,notSelVisible:foundNotSel,text};
          },{sel,notSel,wantText:Boolean(txt || notTxt)}).catch(()=>({selFound:false,notSelVisible:false,text:''}));
          if (sel && probe.selFound) selFound=true;
          if (notSel && probe.notSelVisible) notSelClear=false;
          if (txt && probe.text.toLowerCase().includes(String(txt).toLowerCase())) txtFound=true;
          if (notTxt && probe.text.toLowerCase().includes(String(notTxt).toLowerCase())) notTxtClear=false;
        }
        if (!selFound || !notSelClear || !txtFound || !notTxtClear) met=false;
      }
      if (met) return {met:true,elapsed_ms:Date.now()-start};
      const remaining=timeoutMs-(Date.now()-start);
      if (remaining<=0) {
        throw Error('wait_until_timeout：在 '+timeoutMs+'ms 内未达到等待条件');
      }
      const stepDelay=pollBackoff[Math.min(pollIdx++,pollBackoff.length-1)];
      await delay(Math.min(stepDelay,Math.max(25,remaining)));
    }
  }
  async function waitPlanExpectDelta(row,beforeState,deltaSpec,guard,trackedInputSelector=null) {
    const timeoutMs=Math.min(Math.max(50,Number(deltaSpec.timeout_ms) || 2500),15000);
    const start=Date.now();
    const minSim=typeof deltaSpec.min_similarity==='number' ? deltaSpec.min_similarity : 0.85;
    const pollBackoff=[100,150,150,200];
    let pollIdx=0;
    while (true) {
      await guard();
      const nowState=await capturePlanState(row);
      const diff=computeDirtyReport(beforeState,nowState);
      let ok=true;
      const reasons=[];
      const newTextTarget=deltaSpec.new_text_fuzzy ?? deltaSpec.new_text ?? deltaSpec.new_text_contains ?? null;
      if (newTextTarget!=null) {
        const needle=String(newTextTarget);
        const presentNow=planFuzzySimilarity(nowState.text,needle)>=minSim;
        const wasPresent=deltaSpec.require_new===true ? planFuzzySimilarity(beforeState.text,needle)>=minSim : false;
        let clearedFallback=false;
        if ((!presentNow || wasPresent) && (deltaSpec.or_input_cleared===true || deltaSpec.input_cleared===true)) {
          const prevInputs=(beforeState.controls || []).filter(c=>typeof c.value==='string' && c.value.trim().length>0);
          const nowMap=new Map((nowState.controls || []).map(c=>[c.key,c]));
          clearedFallback=prevInputs.some(c=>nowMap.has(c.key) && String(nowMap.get(c.key).value || '').trim()==='');
        }
        if ((!presentNow || wasPresent) && !clearedFallback) {ok=false;reasons.push('new_text_pending');}
      }
      if (ok && deltaSpec.url_changed===true && !diff.url_changed) {ok=false;reasons.push('url_unchanged');}
      if (ok && typeof deltaSpec.url_contains==='string' && !nowState.url.includes(deltaSpec.url_contains)) {ok=false;reasons.push('url_contains_pending');}
      if (ok && deltaSpec.input_cleared===true) {
        let cleared=false;
        if (trackedInputSelector) {
          const frames=await listPermittedPlanFrames(row);
          let foundAny=false;
          for (const frame of frames) {
            if (frame.isDetached?.()) continue;
            const probe=await frame.evaluate(sel=>{
              const roots=[document];
              const seenR=new Set([document]);
              for (let i=0;i<roots.length && roots.length<512;i++) {
                try {
                  const tw=document.createTreeWalker(roots[i],NodeFilter.SHOW_ELEMENT);
                  for (let n=tw.nextNode();n && roots.length<512;n=tw.nextNode()) {
                    if (n.shadowRoot && !seenR.has(n.shadowRoot)) {seenR.add(n.shadowRoot);roots.push(n.shadowRoot);}
                  }
                } catch {}
              }
              for (const r of roots) {
                try {
                  const el=r.querySelector?.(sel);
                  if (el) return {found:true,val:String(el.value ?? el.textContent ?? '').trim()};
                } catch {}
              }
              return {found:false,val:''};
            },trackedInputSelector).catch(()=>({found:false,val:''}));
            if (probe.found) {foundAny=true;cleared=probe.val==='';break;}
          }
          if (!foundAny) cleared=true;
        } else {
          const prevInputs=(beforeState.controls || []).filter(c=>typeof c.value==='string' && c.value.trim().length>0);
          const nowMap=new Map((nowState.controls || []).map(c=>[c.key,c]));
          cleared=prevInputs.some(c=>nowMap.has(c.key) && String(nowMap.get(c.key).value || '').trim()==='');
        }
        if (!cleared) {ok=false;reasons.push('input_not_cleared');}
      }
      if (ok && deltaSpec.controls_changed===true && diff.changed_count===0) {ok=false;reasons.push('controls_unchanged');}
      if (ok && deltaSpec.any_change===true && !diff.changed) {ok=false;reasons.push('no_change');}
      if (ok) return {verified:true,elapsed_ms:Date.now()-start,dirty:diff};
      const remaining=timeoutMs-(Date.now()-start);
      if (remaining<=0) {
        return {verified:false,elapsed_ms:Date.now()-start,reasons,dirty:diff};
      }
      const stepDelay=pollBackoff[Math.min(pollIdx++,pollBackoff.length-1)];
      await delay(Math.min(stepDelay,Math.max(25,remaining)));
    }
  }
  function matchesIrreversibleSubmitHint(rawText) {
    const s=String(rawText || '').trim();
    if (!s) return false;
    return IRREVERSIBLE_SUBMIT_HINT_RE.test(s) && !READ_DETAILS_RE.test(s);
  }
  async function probeClickTargetSubmitLabel(row,normTranslated) {
    if (!normTranslated || normTranslated.action!=='click') return '';
    if (typeof normTranslated.ref==='string' && normTranslated.ref) {
      const [viewId]=normTranslated.ref.split('/');
      const item=row.views?.get(viewId)?.items?.get(normTranslated.ref);
      const info=item?.info;
      if (info) return String(info.name || info.text || '');
    }
    if (typeof normTranslated.text==='string' && normTranslated.text) return normTranslated.text;
    if (typeof normTranslated.selector==='string' && normTranslated.selector.trim()) {
      const frames=await listPermittedPlanFrames(row);
      for (const frame of frames) {
        if (frame.isDetached?.()) continue;
        const lbl=await frame.evaluate(sel=>{
          const norm=v=>String(v || '').replace(/\s+/g,' ').trim();
          const roots=[document];
          const seenR=new Set([document]);
          for (let i=0;i<roots.length && roots.length<512;i++) {
            try {
              const tw=document.createTreeWalker(roots[i],NodeFilter.SHOW_ELEMENT);
              for (let n=tw.nextNode();n && roots.length<512;n=tw.nextNode()) {
                if (n.shadowRoot && !seenR.has(n.shadowRoot)) {seenR.add(n.shadowRoot);roots.push(n.shadowRoot);}
              }
            } catch {}
          }
          for (const r of roots) {
            try {
              const el=r.querySelector?.(sel);
              if (!el || !el.isConnected) continue;
              return norm(el.getAttribute?.('aria-label') || el.title || el.innerText || el.textContent || el.value || '');
            } catch {}
          }
          return '';
        },normTranslated.selector.trim()).catch(()=>'');
        if (lbl) return lbl;
      }
    }
    return '';
  }
  async function probePlanCandidate(row,{query=null,role=null,region1000=null}={}) {
    const filterSpec=normalizeControlFilter({query,role,region1000});
    const {queryNorm,roleNorm,regionNorm}=filterSpec;
    const frames=await listPermittedPlanFrames(row);
    const token=randomUUID().slice(0,12);
    const roleSet=Array.isArray(roleNorm) ? roleNorm : null;
    const qLower=queryNorm ? queryNorm.toLowerCase() : null;
    const qTokens=qLower ? qLower.split(/\s+/).filter(Boolean) : [];
    const hits=[];
    for (let fi=0;fi<frames.length;fi++) {
      const frame=frames[fi];
      if (frame.isDetached?.()) continue;
      const res=await frame.evaluate(({ctrlSel,secretSel,secretNameSpec,qLower:ql,qTokens:qt,roleSet:rs,regionNorm:reg,tok})=>{
        if (typeof document==='undefined') return null;
        const secretNameRe=new RegExp(secretNameSpec.source,secretNameSpec.flags);
        const norm=v=>String(v==null?'':v).replace(/\s+/g,' ').trim();
        const isSecret=el=>{
          if (!el || el.nodeType!==1) return false;
          if (el.matches?.(secretSel)) return true;
          const tag=String(el.tagName || '').toLowerCase();
          const type=String(el.type || '').toLowerCase();
          if ((tag==='input' || tag==='textarea' || el.isContentEditable) && !['button','submit','reset','checkbox','radio','file'].includes(type)) {
            const lbl=Array.from(el.labels || [],l=>l.innerText || l.textContent).join(' ');
            const sig=norm([el.getAttribute?.('aria-label'),lbl,el.placeholder,el.name,el.id].filter(Boolean).join(' '));
            if (secretNameRe.test(sig)) return true;
          }
          return false;
        };
        const vw=typeof innerWidth==='number' && innerWidth>0 ? innerWidth : (document.documentElement?.clientWidth || 1280);
        const vh=typeof innerHeight==='number' && innerHeight>0 ? innerHeight : (document.documentElement?.clientHeight || 800);
        const roots=[document],seenR=new Set([document]);
        const skipShadowTags=new Set(['SCRIPT','STYLE','LINK','META','TITLE','NOSCRIPT','SVG','PATH','IMG','BR','HR']);
        for (let i=0;i<roots.length && roots.length<256;i++) {
          try {
            const tw=document.createTreeWalker(roots[i],NodeFilter.SHOW_ELEMENT);
            for (let n=tw.nextNode();n && roots.length<256;n=tw.nextNode()) {
              if (!skipShadowTags.has(n.tagName) && n.shadowRoot && !seenR.has(n.shadowRoot)) {
                seenR.add(n.shadowRoot);roots.push(n.shadowRoot);
              }
            }
          } catch {}
        }
        let bestEl=null,bestScore=0,bestName='';
        const seenEl=new Set();
        for (const r of roots) {
          const nodes=r.querySelectorAll ? Array.from(r.querySelectorAll(ctrlSel)) : [];
          for (let i=0;i<nodes.length;i++) {
            const el=nodes[i];
            if (seenEl.has(el) || !el.isConnected || isSecret(el)) continue;
            seenEl.add(el);
            const rect=el.getBoundingClientRect?.();
            if (!rect || rect.width<=0 || rect.height<=0) continue;
            const st=getComputedStyle(el);
            if (st.display==='none' || st.visibility==='hidden') continue;
            const tag=String(el.tagName || '').toLowerCase();
            const type=String(el.type || '').toLowerCase();
            const elRole=String(el.getAttribute?.('role') || ({button:'button',summary:'button',select:'combobox',textarea:'textbox',output:'status',a:'link'}[tag]) ||
              (['checkbox','radio'].includes(type)?type:((st.cursor==='pointer' || el.hasAttribute?.('onclick')) && !['input','textarea','select'].includes(tag)?'button':tag))).toLowerCase();
            if (rs && rs.length) {
              const roleMatch=rs.some(want=>elRole===want || tag===want || (want==='textbox' && (tag==='input' || tag==='textarea' || el.isContentEditable)));
              if (!roleMatch) continue;
            }
            if (reg) {
              const rx1=Math.max(0,Math.min(1000,Math.round((rect.left/vw)*1000)));
              const ry1=Math.max(0,Math.min(1000,Math.round((rect.top/vh)*1000)));
              const rx2=Math.max(rx1,Math.min(1000,Math.round((rect.right/vw)*1000)));
              const ry2=Math.max(ry1,Math.min(1000,Math.round((rect.bottom/vh)*1000)));
              if (rx2<=reg[0] || rx1>=reg[2] || ry2<=reg[1] || ry1>=reg[3]) continue;
            }
            const labelledBy=el.getAttribute?.('aria-labelledby')?.split(/\s+/).map(id=>el.getRootNode?.().getElementById?.(id)?.textContent || '').join(' ').trim();
            const labelTxt=Array.from(el.labels || [],l=>l.innerText || l.textContent).join(' ');
            const name=norm(el.getAttribute?.('aria-label') || labelledBy || labelTxt || el.placeholder || el.title || (!el.isContentEditable && (el.innerText || el.textContent)) || el.name || el.id || '').slice(0,200);
            const hay=norm([name,el.placeholder,el.title,el.getAttribute?.('data-testid'),el.id].filter(Boolean).join(' ')).toLowerCase();
            let score=10;
            if (ql) {
              const nLow=name.toLowerCase();
              if (nLow===ql) score=100;
              else if (nLow.startsWith(ql)) score=85;
              else if (nLow.includes(ql)) score=70;
              else if (hay.includes(ql)) score=55;
              else if (qt.length>1 && qt.every(t=>hay.includes(t))) score=45;
              else continue;
            }
            if (score>bestScore) {
              bestScore=score;bestEl=el;bestName=name;
              if (score>=100) break;
            }
          }
          if (bestScore>=100) break;
        }
        if (!bestEl) return null;
        bestEl.setAttribute('data-go-plan-hit',tok);
        return {score:bestScore,name:bestName};
      },{ctrlSel:controls,secretSel:secret,secretNameSpec:BROWSER_RISK_POLICY_SPEC.secretName,qLower,qTokens,roleSet,regionNorm,tok:token}).catch(()=>null);
      if (res && res.score>0) hits.push({frame,score:res.score,name:res.name});
    }
    const clearMarker=async(targetFrames)=>{
      for (const fr of targetFrames) {
        if (fr.isDetached?.()) continue;
        await fr.evaluate(tok=>{
          if (typeof document==='undefined') return;
          const roots=[document],seen=new Set([document]);
          for (let i=0;i<roots.length && roots.length<256;i++) {
            try {
              for (const el of (roots[i].querySelectorAll?.(`[data-go-plan-hit="${tok}"]`) || [])) {
                el.removeAttribute('data-go-plan-hit');
              }
              const tw=document.createTreeWalker(roots[i],NodeFilter.SHOW_ELEMENT);
              for (let n=tw.nextNode();n && roots.length<256;n=tw.nextNode()) {
                if (n.shadowRoot && !seen.has(n.shadowRoot)) {seen.add(n.shadowRoot);roots.push(n.shadowRoot);}
              }
            } catch {}
          }
        },token).catch(()=>{});
      }
    };
    if (!hits.length) return null;
    hits.sort((a,b)=>b.score-a.score);
    const winner=hits[0];
    if (hits.length>1) {
      await clearMarker(hits.slice(1).map(h=>h.frame));
    }
    return {
      selector:`[data-go-plan-hit="${token}"]`,
      name:winner.name,
      frame:winner.frame,
      cleanup:()=>clearMarker([winner.frame])
    };
  }
  async function executeRunPlan(row,args,signal,{guard,begin,checkpoint,done,approval}) {
    check(Array.isArray(args.steps) && args.steps.length>=1 && args.steps.length<=24,'run_plan 需要 1 至 24 个步骤');
    const runPlanPolicy=await resolvePolicyV2();
    const requirePreSubmit=runPlanPolicy?.overrides?.require_pre_submit_check!==false;
    const bypassedGates=new Set();
    const beforePlanState=await capturePlanState(row);
    let aborted=false,abortPhase='completed',abortReason=null;
    let lastFilledSelector=null;
    const isRecoverableCandidateError=err=>{
      if (!err || err.review || err.dispatched===true) return false;
      return /target_not_found|view_changed|view_expired|target_ambiguous|未找到|不可操作/i.test(String(err.message || err));
    };
    const runSinglePlanStep=async(planStep,stepIdx)=>{
      await guard();
      const op=String(planStep?.op || planStep?.action || '').trim().toLowerCase();
      check(PLAN_VALID_OPS.has(op),'未知 run_plan 动作：'+op);
      const rawCandidates=Array.isArray(planStep.try_targets) && planStep.try_targets.length
        ? planStep.try_targets
        : (Array.isArray(planStep.submit?.try_targets) && planStep.submit.try_targets.length
            ? planStep.submit.try_targets
            : [{
                ...(planStep.ref?{ref:planStep.ref}:{}),
                ...(planStep.selector?{selector:planStep.selector}:{}),
                ...(planStep.role?{role:planStep.role}:{}),
                ...(planStep.name?{name:planStep.name}:{}),
                ...(planStep.name_contains?{name_contains:planStep.name_contains}:{}),
                ...(planStep.query?{query:planStep.query}:{}),
                ...(planStep.point_1000?{point_1000:planStep.point_1000}:{}),
                ...(planStep.key?{key:planStep.key}:{}),
                ...(planStep.region_1000?{region_1000:planStep.region_1000}:{}),
                ...((op==='click' || op==='submit' || op==='submit_and_verify' || op==='hover')
                  ? {...(planStep.text?{text:planStep.text}:{}),...(planStep.text_contains?{text_contains:planStep.text_contains}:{})}
                  : {})
              }]);
      const clickHintTexts=(op==='click' || op==='submit' || op==='submit_and_verify')
        ? [
            planStep.text,planStep.text_contains,planStep.name,planStep.name_contains,planStep.query,planStep.label,
            ...rawCandidates.flatMap(c=>[c?.text,c?.text_contains,c?.name,c?.name_contains,c?.query,c?.label,
              typeof c?.selector==='object' ? c.selector?.name : null,
              typeof c?.selector==='object' ? c.selector?.name_contains : null,
              typeof c?.selector==='object' ? c.selector?.query : null])
          ]
        : [];
      let isSubmitOp=op==='submit' || op==='submit_and_verify' || planStep.irreversible===true ||
        (op==='click' && clickHintTexts.some(matchesIrreversibleSubmitHint));
      const preCheck=planStep.pre_submit_check ?? (isSubmitOp ? args.pre_submit_check : (args.pre_submit_check ?? null));
      const hasPreCheck=Boolean(preCheck && typeof preCheck==='object' && Object.keys(preCheck).length>0);
      let preSubmitVerified=false;
      if (isSubmitOp && !hasPreCheck) {
        if (requirePreSubmit) {
          aborted=true;
          abortPhase='pre_submit_check_required';
          abortReason='pre_submit_check_required：不可逆提交步骤必须提供 pre_submit_check 核验目标/上下文';
          done.push({index:stepIdx,op,status:'blocked',dispatched:false,submitted:false,reason:abortReason});
          await checkpoint(false,'pre_submit_check_required');
          return false;
        }
        // Arbitration I: In autonomous mode (require_pre_submit_check=false), bypass missing pre_submit_check with audit record.
        bypassedGates.add('pre_submit_check');
      }
      if (hasPreCheck && (planStep.pre_submit_check || isSubmitOp)) {
        const preRes=await verifyPlanContext(row,preCheck);
        if (!preRes.ok) {
          aborted=true;
          abortPhase='pre_submit_mismatch';
          abortReason='pre_submit_mismatch：提交前目标或上下文核验未通过 ('+preRes.failures.join('; ')+')';
          done.push({
            index:stepIdx,op,status:'aborted',dispatched:false,submitted:false,
            reason:abortReason,failures:preRes.failures,observed:preRes.observed
          });
          await checkpoint(false,'pre_submit_mismatch');
          return false;
        }
        preSubmitVerified=true;
      }
      if (op==='assert_context') {
        let ctxRes=await verifyPlanContext(row,planStep);
        if (!ctxRes.ok && Array.isArray(planStep.else_branch) && planStep.else_branch.length) {
          for (const [bi,sub] of planStep.else_branch.entries()) {
            const okSub=await runSinglePlanStep(sub,`${stepIdx}.else.${bi}`);
            if (!okSub) return false;
          }
          ctxRes=await verifyPlanContext(row,planStep);
        }
        if (!ctxRes.ok) {
          aborted=true;
          abortPhase='context_mismatch';
          abortReason='context_mismatch：上下文断言失败 ('+ctxRes.failures.join('; ')+')';
          done.push({index:stepIdx,op,status:'aborted',dispatched:false,reason:abortReason,failures:ctxRes.failures,observed:ctxRes.observed});
          await checkpoint(false,'context_mismatch');
          return false;
        }
        done.push({index:stepIdx,op,status:'verified',observed:ctxRes.observed});
        return true;
      }
      if (op==='wait_until') {
        const wRes=await runPlanWaitUntil(row,planStep.wait_until || planStep,guard);
        done.push({index:stepIdx,op,status:'verified',wait_until:wRes});
        return true;
      }
      const beforeStepState=planStep.expect_delta ? await capturePlanState(row) : null;
      let stepExecRes=null,matchedIdx=-1,lastErr=null;
      const attemptErrors=[];
      for (let ci=0;ci<rawCandidates.length;ci++) {
        const cand=rawCandidates[ci] || {};
        let normTranslated=null;
        let probeCleanup=null;
        try {
          let translated=null;
          if (cand.key && (op==='submit' || op==='submit_and_verify' || op==='press_key')) {
            translated={action:'press_key',value:String(cand.key)};
          } else {
            let targetPatch={};
            if (cand.ref) {
              targetPatch={ref:cand.ref};
            } else if (typeof cand.selector==='string' && cand.selector.trim()) {
              targetPatch={selector:cand.selector.trim()};
            } else if (Array.isArray(cand.point_1000) && cand.point_1000.length===2) {
              targetPatch={point_1000:cand.point_1000};
            } else if ((cand.selector && typeof cand.selector==='object') || cand.role || cand.name || cand.name_contains || cand.query || cand.region_1000) {
              const selObj=(cand.selector && typeof cand.selector==='object') ? cand.selector : cand;
              const qStr=selObj.name ?? selObj.name_contains ?? selObj.query ?? cand.query ?? null;
              const rVal=selObj.role ?? cand.role ?? null;
              const regVal=selObj.region_1000 ?? cand.region_1000 ?? null;
              // Wave 2: Lightweight selector probe across permitted frames (replaces full snapshot() per candidate!).
              const probed=await probePlanCandidate(row,{query:qStr,role:rVal,region1000:regVal});
              if (probed) {
                targetPatch={selector:probed.selector};
                probeCleanup=probed.cleanup;
              } else if (row.hasClosedShadow) {
                const filteredSnap=await snapshot(row,signal,0,{query:qStr,role:rVal,region1000:regVal,limit:5});
                const hit=filteredSnap?.controls?.[0];
                check(hit && hit.ref,'target_not_found：候选目标未匹配到可见控件');
                targetPatch={ref:hit.ref};
              } else {
                check(false,'target_not_found：候选目标未匹配到可见控件');
              }
            } else if (typeof (cand.text ?? cand.text_contains)==='string' && (cand.text ?? cand.text_contains).trim()) {
              targetPatch={text:(cand.text ?? cand.text_contains).trim()};
            }
            const mappedAction=({
              focus_and_type:'fill',
              type:'fill',
              fill:'fill',
              click:'click',
              submit:'click',
              submit_and_verify:'click',
              select:'select',
              press_key:'press_key',
              hover:'hover',
              scroll:'scroll',
              read:'read'
            })[op];
            const val=planStep.text ?? planStep.value;
            translated={
              action:mappedAction,
              ...targetPatch,
              ...(mappedAction==='fill' ? {value:String(val ?? ''),...(planStep.replace===false?{append:true}:{})} : {}),
              ...(mappedAction==='select' ? {value:val} : {}),
              ...(mappedAction==='press_key' ? {value:String(cand.key ?? planStep.key ?? val ?? 'Enter')} : {}),
              ...(mappedAction==='scroll' ? {direction:planStep.direction || 'down',amount:planStep.amount} : {})
            };
          }
          normTranslated=normalizeStep(translated);
          // Guard click steps targeting irreversible submit/pay/send buttons via selector/ref even when no text hint was in the step spec!
          if (op==='click' && !isSubmitOp) {
            const probedLabel=await probeClickTargetSubmitLabel(row,normTranslated);
            if (matchesIrreversibleSubmitHint(probedLabel)) {
              isSubmitOp=true;
              if (!hasPreCheck) {
                if (requirePreSubmit) {
                  aborted=true;
                  abortPhase='pre_submit_check_required';
                  abortReason='pre_submit_check_required：不可逆提交控件（'+probedLabel.slice(0,40)+'）必须提供 pre_submit_check 核验目标/上下文';
                  done.push({index:stepIdx,op,status:'blocked',dispatched:false,submitted:false,reason:abortReason});
                  await checkpoint(false,'pre_submit_check_required');
                  return false;
                }
                bypassedGates.add('pre_submit_check');
              } else if (!planStep.pre_submit_check) {
                const latePre=await verifyPlanContext(row,preCheck);
                if (!latePre.ok) {
                  aborted=true;
                  abortPhase='pre_submit_mismatch';
                  abortReason='pre_submit_mismatch：提交前目标或上下文核验未通过 ('+latePre.failures.join('; ')+')';
                  done.push({
                    index:stepIdx,op,status:'aborted',dispatched:false,submitted:false,
                    reason:abortReason,failures:latePre.failures,observed:latePre.observed
                  });
                  await checkpoint(false,'pre_submit_mismatch');
                  return false;
                }
                preSubmitVerified=true;
              }
            }
          }
          stepExecRes=await step(row,normTranslated,guard,begin,args.project_root,undefined,approval);
          if ((op==='fill' || op==='type' || op==='focus_and_type') && typeof cand.selector==='string') {
            lastFilledSelector=cand.selector.trim();
          }
          matchedIdx=ci;
          break;
        } catch(err) {
          if (err?.review && normTranslated) {
            // Keep probe marker alive while awaiting review approval so resume finds the exact element!
            probeCleanup=null;
            err.review.runPlanResume={
              stepIdx,op,planStep,normTranslated,matchedIdx:ci,isSubmitOp,
              beforeStepState,lastFilledSelector,attemptErrors:[...attemptErrors]
            };
          }
          if (!isRecoverableCandidateError(err)) throw err;
          lastErr=err;
          attemptErrors.push({index:ci,error:String(err.message || err).slice(0,140)});
        } finally {
          if (probeCleanup) await probeCleanup().catch(()=>{});
        }
      }
      if (matchedIdx<0) {
        if (planStep.optional===true) {
          done.push({index:stepIdx,op,status:'skipped',skipped:true,optional:true,attempts:attemptErrors});
          return true;
        }
        throw lastErr || Error('target_not_found：所有 try_targets 均未命中');
      }
      let waitOut=null;
      if (planStep.wait_until && typeof planStep.wait_until==='object') {
        waitOut=await runPlanWaitUntil(row,planStep.wait_until,guard);
      }
      let deltaOut=null;
      if (planStep.expect_delta && typeof planStep.expect_delta==='object') {
        deltaOut=await waitPlanExpectDelta(row,beforeStepState,planStep.expect_delta,guard,lastFilledSelector);
      }
      const finalStep={
        index:stepIdx,op,
        ...(stepExecRes || {}),
        matched_target_index:matchedIdx,
        ...(attemptErrors.length?{fallback_attempts:attemptErrors}:{}),
        ...(isSubmitOp?{submitted:true,pre_submit_verified:preSubmitVerified,...(!preSubmitVerified && bypassedGates.has('pre_submit_check')?{pre_submit_bypassed:true}:{})}:{}),
        ...(waitOut?{wait_until:waitOut}:{}),
        ...(deltaOut?{delta_verified:deltaOut.verified,delta:deltaOut.dirty}:{})
      };
      if (deltaOut && !deltaOut.verified) {
        aborted=true;
        abortPhase='expect_delta_failed';
        abortReason='expect_delta_failed：操作后未观测到预期变化 ('+(deltaOut.reasons || []).join(', ')+')';
        finalStep.status='unconfirmed';
        done.push(finalStep);
        await checkpoint(false,'expect_delta_failed');
        return false;
      }
      done.push(finalStep);
      await checkpoint(false,'needs_review');
      return true;
    };
    for (let i=0;i<args.steps.length;i++) {
      const okStep=await runSinglePlanStep(args.steps[i],i);
      if (!okStep) break;
    }
    if (Array.isArray(row?._turnBypassedGates)) {
      for (const g of row._turnBypassedGates) bypassedGates.add(g);
    }
    const afterPlanState=await capturePlanState(row);
    const dirty=computeDirtyReport(beforePlanState,afterPlanState);
    return {aborted,abortPhase,abortReason,dirty,bypassedGates:[...bypassedGates],policyMode:runPlanPolicy?.mode || null};
  }
  async function mutate(args,signal,sessionId='default') {
    const {request_id:rawRequest,chat_session_id:_cs1,_chat_session_id:_cs2,chatSessionId:_cs3,...spec}=args;
    const request=(typeof rawRequest==='string' && rawRequest.length>0)
      ? rawRequest
      : (args.action==='reload' ? 'reload-'+randomUUID().slice(0,8) : rawRequest);
    check(typeof request==='string' && request.length>0,'写入需要稳定的 request_id');
    const domain=ledgerDomainFor(sessionId);
    const existingStatus=await batchStatus({request_id:request,action:'status'},domain);
    let prelocated=null,revision=null;
    if (existingStatus.phase==='not_found') {
      try {
        revision=await resolveWritePolicy();
        if (args.action==='open') {
          safeBusinessUrl(args.url,{allowLoginPath:isLoginUrl(args.url)});
        } else {
          prelocated=await locateOrRehydrate(args.tab_id,sessionId);
          if (prelocated.rehydrated && args.action==='act') {
            throw Error('view_expired：工作浏览器已自动恢复重连，请重新观察快照后再操作');
          }
          if (args.action==='navigate') {
            safeBusinessUrl(args.url,{allowLoginPath:isLoginUrl(args.url)});
          } else if (args.action==='run_plan') {
            check(Array.isArray(args.steps) && args.steps.length>=1 && args.steps.length<=24,'run_plan 需要 1 至 24 个步骤');
            for (const ps of args.steps) {
              const op=String(ps?.op || ps?.action || '').trim().toLowerCase();
              check(PLAN_VALID_OPS.has(op),'未知 run_plan 动作：'+op);
            }
          } else if (args.action==='act') {
            check(Array.isArray(args.steps) && args.steps.length>=1 && args.steps.length<=24,'网页批次需要 1 至 24 步');
            resolveDialogPolicy(null,args);
            for (const rawStep of args.steps) {
              const ns=normalizeStep(rawStep);
              check(ns && VALID_STEP_ACTIONS.includes(ns.action),
                '未知工作页动作（支持：'+VALID_STEP_ACTIONS.join('/')+'）');
              if (ns.action==='wait_response') parseWorkResponseSpec(ns);
              resolveDialogPolicy(ns,args);
            }
          }
        }
      } catch(error) {
        return {ok:false,phase:'rejected',request_id:request,error:String(error.message || error).slice(0,300)};
      }
    }
    const ledger=await beginBatch({request_id:request,steps:[spec]},domain);
    if (ledger.existing) return ledger.existing;
    const done=[];let pending=null,row,initialRow=null;
    const visitedRows=new Set();
    const actDialogs=[],actPopups=[];
    const openedTabsSummary=()=>actPopups.map(({row:_r,...rest})=>rest);
    const snapOpts=()=>({
      diffOnly:args.include_snapshot==='diff_only' || args.diff_only===true,
      scope:args.scope || args.selector || null,frameSpec:args.document_id ?? args.frame,
      includeViewportOnly:args.include_viewport_only===true
    });
    const checkpoint=(ok,phase,more={})=>{
      const opened=openedTabsSummary();
      return ledger.save({ok,phase,...(row?{tab_id:row.id}:{}),completed:done,
        ...(pending?{pending_step:pending}:{}),...(actDialogs.length?{dialogs:actDialogs}:{}),
        ...(opened.length?{opened_tabs:opened}:{}),...more});
    };
    const settlePendingPopups=async(targetRow,maxWaitMs=1200)=>{
      if (!targetRow?.pendingPopups?.size) return;
      const pend=[...targetRow.pendingPopups];
      let timer;
      try {
        await Promise.race([
          Promise.allSettled(pend),
          new Promise(res=>{timer=setTimeout(res,maxWaitMs);timer.unref?.();})
        ]);
      } finally {clearTimeout(timer);}
    };
    let shouldMicroSettle=false;
    let settledAfterAct=false;
    let followedTabId=null;
    let armedResponseWaiter=null;
    let actPreMeta=null;
    let actNormalizedSteps=null;
    let actStepTargetRisk=new Map();
    const isIrreversibleActItem=(stepSpec,stepResult,idx)=>{
      if (!stepResult) return false;
      if (stepResult.evidence?.already_satisfied===true) return true;
      const tgt=stepResult.target || {};
      if (tgt.financial===true || tgt.destructive===true || tgt.sensitive_action===true) return true;
      const riskMemo=actStepTargetRisk.get(idx);
      if (riskMemo && (riskMemo.financial || riskMemo.destructive || riskMemo.sensitive_action || matchesIrreversibleSubmitHint(riskMemo.name))) return true;
      if (matchesIrreversibleSubmitHint(tgt.name) || matchesIrreversibleSubmitHint(tgt.text)) return true;
      if (stepSpec && (matchesIrreversibleSubmitHint(stepSpec.text) || matchesIrreversibleSubmitHint(stepSpec.text_contains) || matchesIrreversibleSubmitHint(stepSpec.name))) return true;
      if (stepSpec?.action==='press_key' && /\benter\b/i.test(String(stepSpec.value || ''))) {
        const hadEarlierFill=Array.isArray(actNormalizedSteps) && actNormalizedSteps.slice(0,idx).some(ps=>ps && (ps.action==='fill' || ps.action==='type'));
        if (hadEarlierFill) return true;
      }
      return false;
    };
    try {
      revision ??= await resolveWritePolicy();
      const guard=async()=>{signal?.throwIfAborted();check(!ledger.cancelled() && await resolveWritePolicy()===revision,'操作已取消或权限已经变更');};
      await guard();
      if (args.action==='open') {
        const u=await allowed(args.url,false,{allowLoginPath:isLoginUrl(args.url)});
        const ctx=await ensureContext(sessionId,args);
        await guard();pending={action:'open'};await checkpoint(false,'needs_review');
        const page=await newWorkPage(ctx);
        row=await track(page,u.origin,null,sessionId,ctx);
        const openRunId=typeof args.run_id==='string' && args.run_id.trim() ? args.run_id.trim() : (sessions.get(sessionId)?.runId || null);
        if (openRunId) row.runId=openRunId;
        visitedRows.add(row);
        try {
          const initVp=args.viewport && typeof args.viewport==='object'
            ? args.viewport
            : (args.width!==undefined && args.height!==undefined ? {width:args.width,height:args.height,device_scale_factor:args.device_scale_factor} : null);
          if (initVp) await applyRowViewport(row,initVp);
          await page.goto(u.href,{waitUntil:'domcontentloaded',timeout:18000});
          row.lastUrl=page.url();
          await permittedFrame(row,page.mainFrame());
        } catch(error) {
          if(!error.review) {row.explicitClose=true;await page.close().catch(()=>{});row=null;}
          throw error;
        }
        void saveTabJournal(sessionId);
        scheduleSessionStateSave(sessionId);
        done.push({action:'open',status:'verified',origin:row.origin});
      } else {
        const located=prelocated || await locateOrRehydrate(args.tab_id,sessionId);
        row=located.row;
        initialRow=row;
        visitedRows.add(row);
        if (located.rehydrated && args.action==='act') {
          throw Error('view_expired：工作浏览器已自动恢复重连，请重新观察快照后再操作');
        }
        await permittedFrame(row,row.page.mainFrame());
        if (args.action==='navigate') {
          const u=await allowed(args.url,new URL(args.url).origin!==row.origin,{allowLoginPath:isLoginUrl(args.url)});await guard();
          pending={action:'navigate'};await checkpoint(false,'needs_review');
          await row.page.goto(u.href,{waitUntil:'domcontentloaded',timeout:18000});
          row.lastUrl=row.page.url();
          await permittedFrame(row,row.page.mainFrame());
          void saveTabJournal(sessionId);
          scheduleSessionStateSave(sessionId);
          done.push({action:'navigate',status:'verified',origin:row.origin});
        } else if (args.action==='reload') {
          await guard();pending={action:'reload'};await checkpoint(false,'needs_review');
          await row.page.reload({waitUntil:'domcontentloaded',timeout:18000});
          row.lastUrl=row.page.url();
          await permittedFrame(row,row.page.mainFrame());
          void saveTabJournal(sessionId);
          scheduleSessionStateSave(sessionId);
          done.push({action:'reload',status:'verified',origin:row.origin});
        } else if (args.action==='close') {
          await guard();pending={action:'close'};await checkpoint(false,'needs_review');
          if (row.isCdpAttached) {
            await detachCdpRow(row);
            done.push({action:'close',status:'verified',detached:true,host_preserved:true});
          } else {
            row.explicitClose=true;
            await row.page.close();check(row.page.isClosed(),'工作页关闭未获确认');done.push({action:'close',status:'verified'});
          }
        } else if (args.action==='run_plan') {
          row._turnBypassedGates=[];
          row._turnPolicyMode=null;
          row.activeDialogEvents=actDialogs;
          row.activePopupEvents=actPopups;
          const planBegin=async target=>{await guard();pending={action:'run_plan',...(target?{target}:{})};await checkpoint(false,'needs_review');await guard();};
          const planOutcome=await executeRunPlan(row,args,signal,{guard,begin:planBegin,checkpoint,done,approval:undefined});
          pending=null;
          scheduleSessionStateSave(sessionId);
          const bypassMeta={
            ...(planOutcome.bypassedGates?.length?{bypassed_gates:planOutcome.bypassedGates,_bypassed_gates:planOutcome.bypassedGates}:{}),
            ...(planOutcome.policyMode?{policy_mode:planOutcome.policyMode}:{})
          };
          if (planOutcome.aborted) {
            const abortReceipt=await checkpoint(false,planOutcome.abortPhase,{
              aborted:true,
              submitted:false,
              error:planOutcome.abortReason,
              dirty:planOutcome.dirty,
              ...bypassMeta
            });
            return abortReceipt;
          }
          const planReceipt=await checkpoint(true,'completed',{dirty:planOutcome.dirty,...bypassMeta});
          if (args.include_snapshot===true || args.include_snapshot==='diff_only') {
            try {return {...planReceipt,snapshot:await snapshot(row,signal,0,snapOpts())};}
            catch(error) {return {...planReceipt,snapshot_error:error.message};}
          }
          return planReceipt;
        } else {
          row._turnBypassedGates=[];
          row._turnPolicyMode=null;
          check(Array.isArray(args.steps) && args.steps.length>=1 && args.steps.length<=24,'网页批次需要 1 至 24 步');
          const steps=args.steps.map(normalizeStep);
          actNormalizedSteps=steps;
          for (const [si,st] of steps.entries()) {
            if (st?.ref && typeof st.ref==='string') {
              const [vid]=st.ref.split('/');
              const info=row.views?.get(vid)?.items?.get(st.ref)?.info;
              if (info) {
                actStepTargetRisk.set(si,{
                  name:info.name || info.text || '',
                  financial:Boolean(info.financial),
                  destructive:Boolean(info.destructive),
                  sensitive_action:Boolean(info.sensitive_action)
                });
              }
            }
          }
          const mayNeedScopedPromote=args.include_snapshot!==false && steps.some(st=>st && ['click','press_key','scroll','drag','hover'].includes(st.action));
          if (mayNeedScopedPromote) {
            // Wave 2: Zero full-page capturePlanState traversal before act! Reuse cached snapshot hashes when available.
            const curSnapOpts=snapOpts();
            const curScopeKey=JSON.stringify([curSnapOpts.scope || null,null,0,null,null,null,180]);
            const curVpOnly=Boolean(curSnapOpts.includeViewportOnly);
            const curUrl=String(row.page.url?.() || '');
            const curTitle=String(await row.page.title?.().catch(()=>'') || '').slice(0,180);
            const hasSnapBaseline=Boolean(
              curSnapOpts.frameSpec==null &&
              row.lastControlsHash &&
              row.lastSnapUrl===curUrl &&
              row.lastSnapScope===curScopeKey &&
              Boolean(row.lastSnapViewportOnly)===curVpOnly
            );
            let lightPreSig=null;
            if (!hasSnapBaseline) {
              lightPreSig=await row.page.mainFrame().evaluate(()=>{
                if (typeof document==='undefined') return null;
                const txt=String(document.body?.innerText || '').replace(/\s+/g,' ').trim();
                let h=2166136261;
                for (let i=0;i<Math.min(txt.length,4000);i++) {h^=txt.charCodeAt(i);h=Math.imul(h,16777619);}
                const cnt=document.querySelectorAll('button,a[href],input:not([type=hidden]),select,textarea,[role=button],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[role=switch]').length;
                const ae=document.activeElement;
                const aeSig=ae && ae!==document.body ? `${ae.tagName}|${ae.id || ''}|${ae.getAttribute?.('aria-expanded') || ''}|${ae.checked ?? ''}` : '';
                return `${txt.length}:${h>>>0}:${cnt}:${aeSig}`;
              }).catch(()=>null);
            }
            actPreMeta={
              url:curUrl,
              title:curTitle,
              controlsHash:hasSnapBaseline?row.lastControlsHash:null,
              mainTextHash:hasSnapBaseline?row.lastMainTextHash:null,
              hasSnapBaseline,
              lightPreSig
            };
          }
          const dlBaselineByRow=new Map([[row,{events:row.downloadEvents,ids:new Set(row.downloads.map(d=>d.id))}]]);
          const hadBareTrigger=steps.some((st,idx)=>st && (st.action==='click' || st.action==='press_key') && steps[idx+1]?.action!=='wait_download');
          const lastStep=steps[steps.length-1];
          shouldMicroSettle=Boolean(
            steps.some(st=>st && (['click','select','drag'].includes(st.action) || (st.action==='press_key' && /^(enter|space)$/i.test(String(st.value || ''))))) &&
            !['wait','wait_download','wait_response'].includes(lastStep?.action)
          );
          row.activeDialogEvents=actDialogs;
          row.activePopupEvents=actPopups;
          for (const [index,s] of steps.entries()) {
            await guard();
            const preArmedForCurrent=s.action==='wait_response' ? armedResponseWaiter : null;
            if (s.action==='wait_response') {
              armedResponseWaiter=null;
            } else if (armedResponseWaiter) {
              armedResponseWaiter.cancel();
              armedResponseWaiter=null;
            }
            const cond=await checkWorkStepCondition(row,s,guard);
            if (!cond.met) {
              preArmedForCurrent?.cancel();
              done.push({action:s.action,status:'skipped',skipped:true,reason:'condition_not_met',condition:cond.condition,...(cond.target?{target:cond.target}:{})});
              pending=null;
              await checkpoint(false,'needs_review');
              continue;
            }
            const popupsBeforeStep=actPopups.length;
            const begin=async target=>{await guard();pending={index,action:s.action,...(target?{target}:{})};await checkpoint(false,'needs_review');await guard();};
            const stepDialogs=[];
            row.activeDialogPolicy=resolveDialogPolicy(s,args);
            row.stepDialogEvents=stepDialogs;
            // Lookahead arming: if the very next step is wait_response, arm Playwright waitForResponse + responseWaiters BEFORE triggering this step!
            let nextArmed=null;
            if (s.action!=='wait_response' && steps[index+1]?.action==='wait_response') {
              nextArmed=armWorkResponseWaiter(row,steps[index+1]);
            }
            let stepRes;
            let skippedOptional=false;
            let pausedDialogInfo=null;
            let stepPromise=null;
            try {
              if (row.activeDialogPolicy?.action==='pause') {
                let resolvePaused;
                const pausedPromise=new Promise(res=>{resolvePaused=res;});
                row.onDialogPaused=info=>{pausedDialogInfo=info;resolvePaused({__dialogPaused:true,info});};
                stepPromise=Promise.resolve().then(()=>step(row,s,guard,begin,args.project_root,steps[index+1],undefined,preArmedForCurrent));
                const raced=await Promise.race([
                  stepPromise.then(value=>({__dialogPaused:false,value})),
                  pausedPromise
                ]);
                if (raced?.__dialogPaused) {
                  stepPromise.catch(()=>{});
                  if (row.pendingDialog) row.pendingDialog.actionPromise=stepPromise;
                } else {
                  stepRes=raced.value;
                }
              } else {
                stepRes=await step(row,s,guard,begin,args.project_root,steps[index+1],undefined,preArmedForCurrent);
              }
            } catch(err) {
              if (s.optional===true && !pending && err?.dispatched!==true && isWorkOptionalRecoverableError(err)) {
                nextArmed?.cancel();
                nextArmed=null;
                skippedOptional=true;
                stepRes={action:s.action,status:'skipped',skipped:true,optional:true,reason:String(err.message || err).slice(0,180)};
              } else {
                nextArmed?.cancel();
                throw err;
              }
            } finally {
              row.onDialogPaused=null;
              row.activeDialogPolicy=null;
              row.stepDialogEvents=null;
            }
            if (pausedDialogInfo) {
              nextArmed?.cancel();
              if (armedResponseWaiter) {armedResponseWaiter.cancel();armedResponseWaiter=null;}
              done.push({action:s.action,status:'awaiting_dialog',pending_dialog:pausedDialogInfo});
              pending=null;
              return await checkpoint(true,'awaiting_dialog',{
                pending_dialog:pausedDialogInfo,
                remaining_steps:steps.length-(index+1),
                next:'页面弹出阻塞对话框，请调用 action:"dialog_respond" 传入 tab_id 与 accept:true/false（或 dialog_action:"accept"|"dismiss"，prompt 可附 prompt_text）决策。'
              });
            }
            if (stepDialogs.length) stepRes={...stepRes,dialogs:stepDialogs};
            done.push(stepRes);pending=null;await checkpoint(false,'needs_review');
            if (skippedOptional) continue;
            armedResponseWaiter=nextArmed;
            // Wait briefly for any popup triggered by this step so OAuth popups pause cleanly & follow_new_tab can switch immediately.
            const wantsFollow=Boolean(args.follow_new_tab===true || s.follow_new_tab===true);
            if (wantsFollow && (s.action==='click' || s.action==='press_key') && actPopups.length===popupsBeforeStep && !row.pendingPopups?.size && typeof row.page?.once==='function') {
              await new Promise(resolve=>{
                let settled=false;
                const done=()=>{if (!settled) {settled=true;clearTimeout(t);row.page.off?.('popup',onPop);row.downloadHooks?.delete(onDl);resolve();}};
                const onPop=()=>setImmediate(done);
                const onDl=()=>done();
                row.page.once('popup',onPop);
                row.downloadHooks?.add(onDl);
                const t=setTimeout(done,250);
                t.unref?.();
              });
            }
            await settlePendingPopups(row,1200);
            const newPopups=actPopups.slice(popupsBeforeStep);
            const loginPop=newPopups.find(p=>p.is_login && p.row && !p.row.page.isClosed?.());
            if (loginPop) {
              armedResponseWaiter?.cancel();
              armedResponseWaiter=null;
              // P1-45: Pass hostRow so review() can recover cleanly if the OAuth popup auto-closes after login!
              throw challenge('login',loginPop.row,'新弹出的登录/SSO 窗口需要您完成身份验证。',row);
            }
            if ((args.follow_new_tab===true || s.follow_new_tab===true) && newPopups.length) {
              const latestPop=newPopups[newPopups.length-1];
              if (latestPop?.row && !latestPop.row.page.isClosed?.()) {
                row.activeDialogEvents=null;
                row.activePopupEvents=null;
                row.activeDialogPolicy=null;
                row.stepDialogEvents=null;
                row.downloadWatch=undefined;
                row=latestPop.row;
                visitedRows.add(row);
                // P1-46: Track new popup row's downloads from baseline 0 so downloads bound to switched tabs are never lost!
                if (!dlBaselineByRow.has(row)) {
                  dlBaselineByRow.set(row,{events:0,ids:new Set()});
                }
                row.activeDialogEvents=actDialogs;
                row.activePopupEvents=actPopups;
                followedTabId=row.id;
                if (armedResponseWaiter && armedResponseWaiter.row!==row) {
                  armedResponseWaiter.cancel();
                  armedResponseWaiter=steps[index+1]?.action==='wait_response' ? armWorkResponseWaiter(row,steps[index+1]) : null;
                }
              }
            }
          }
          if (armedResponseWaiter) {armedResponseWaiter.cancel();armedResponseWaiter=null;}
          scheduleSessionStateSave(sessionId);
          // Wave 1: Merge bare download probe & postActMicroSettle into ONE event-driven settle Promise!
          const curBase=dlBaselineByRow.get(row) || {events:0,ids:new Set()};
          const anyNewDownloadYet=()=>{
            for (const [r,base] of dlBaselineByRow) {
              if (r.downloadEvents>base.events || r.downloads.some(d=>!base.ids.has(d.id))) return true;
            }
            return false;
          };
          const needDownloadProbe=hadBareTrigger && !anyNewDownloadYet();
          const needMicroSettle=shouldMicroSettle && args.include_snapshot!==false;
          if (needDownloadProbe || needMicroSettle) {
            await postActMicroSettle(row,signal,{
              minMs:needDownloadProbe?80:60,
              maxMs:needMicroSettle?550:250,
              quietMs:100,
              abortOnDownload:needDownloadProbe,
              dlEvBefore:curBase.events
            });
            settledAfterAct=true;
          }
          const newDownloads=[];
          const seenDlIds=new Set();
          for (const [r,base] of dlBaselineByRow) {
            for (const d of r.downloads) {
              if (!base.ids.has(d.id) && !seenDlIds.has(d.id)) {
                seenDlIds.add(d.id);
                newDownloads.push(d);
              }
            }
          }
          if (newDownloads.length) {
            const settleUntil=Date.now()+5000;
            while (newDownloads.some(d=>d.status==='downloading') && Date.now()<settleUntil) {
              await delay(30);
              await guard();
            }
            const dlSnapshot=newDownloads.map(d=>({...d}));
            const triggers=done.filter(item=>['click','press_key'].includes(item.action));
            const file=dlSnapshot.length===1 && dlSnapshot[0].status==='completed'?dlSnapshot[0]:null;
            if (triggers.length===1 && file && triggers[0].status==='dispatched' && triggers[0].target?.tab_id===row.id &&
                row.downloadWatch?.items?.includes(newDownloads[0]) && !row.downloadWatch.ambiguous) {
              triggers[0].status='verified';
              triggers[0].evidence={...triggers[0].evidence,download:{id:file.id,sha256:file.sha256,bytes:file.bytes}};
            }
            await guard();pending=null;
            const phase=done.every(s=>s.status==='verified' || s.status==='skipped')?'completed':'dispatched';
            const receipt=await checkpoint(true,phase,{downloads:dlSnapshot,...(followedTabId!=null?{followed_tab_id:followedTabId}:{})});
            const inlineDiag=shouldAttachDiagnostics(args,row)?await buildInlineDiagnostics(row,args):null;
            if (args.include_snapshot!==false) {
              try {return {...receipt,...(inlineDiag?{diagnostics:inlineDiag}:{}),snapshot:await snapshot(row,signal,0,snapOpts())};} catch(error) {return {...receipt,...(inlineDiag?{diagnostics:inlineDiag}:{}),snapshot_error:error.message};}
            }
            return inlineDiag?{...receipt,diagnostics:inlineDiag}:receipt;
          }
        }
      }
      await guard();pending=null;
      let precomputedSnap=null;
      let precomputedSnapErr=null;
      if (args.action==='act' && args.include_snapshot!==false) {
        if (shouldMicroSettle && !settledAfterAct) {
          await postActMicroSettle(row,signal);
          settledAfterAct=true;
        }
        const hasDispatched=done.some(s=>s?.status==='dispatched');
        const hasIrreversibleDispatched=hasDispatched && done.some((item,idx)=>item?.status==='dispatched' && isIrreversibleActItem(actNormalizedSteps?.[idx],item,idx));
        if (hasDispatched && !hasIrreversibleDispatched && actPreMeta) {
          // Wave 2: Single post-act snapshot() derives structural delta via controlsHash / mainTextHash — ZERO redundant capturePlanState calls!
          try {precomputedSnap=await snapshot(row,signal,0,snapOpts());}
          catch(error) {precomputedSnapErr=error;}
          const snapDeltaCount=countSnapshotDelta(precomputedSnap);
          const reasons=[];
          if (followedTabId!=null) reasons.push('followed_new_tab');
          const postUrl=precomputedSnap?.url || String(row.page.url?.() || '');
          const postTitle=precomputedSnap?.title || '';
          if (postUrl && postUrl!==actPreMeta.url) reasons.push('url_changed');
          if (postTitle && actPreMeta.title && postTitle!==actPreMeta.title) reasons.push('title_changed');
          if (actDialogs.length>0) reasons.push('dialog_triggered');
          if (snapDeltaCount>0) {
            reasons.push('controls_changed');
          } else if (actPreMeta.hasSnapBaseline && precomputedSnap) {
            if (precomputedSnap.controls_unchanged!==true && row.lastControlsHash && row.lastControlsHash!==actPreMeta.controlsHash) {
              reasons.push('controls_changed');
            } else if (precomputedSnap.main_text_unchanged!==true && actPreMeta.mainTextHash && row.lastMainTextHash && row.lastMainTextHash!==actPreMeta.mainTextHash) {
              reasons.push('dom_text_changed');
            }
          } else if (actPreMeta.lightPreSig!==null) {
            const lightPostSig=await row.page.mainFrame().evaluate(()=>{
              if (typeof document==='undefined') return null;
              const txt=String(document.body?.innerText || '').replace(/\s+/g,' ').trim();
              let h=2166136261;
              for (let i=0;i<Math.min(txt.length,4000);i++) {h^=txt.charCodeAt(i);h=Math.imul(h,16777619);}
              const cnt=document.querySelectorAll('button,a[href],input:not([type=hidden]),select,textarea,[role=button],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[role=switch]').length;
              const ae=document.activeElement;
              const aeSig=ae && ae!==document.body ? `${ae.tagName}|${ae.id || ''}|${ae.getAttribute?.('aria-expanded') || ''}|${ae.checked ?? ''}` : '';
              return `${txt.length}:${h>>>0}:${cnt}:${aeSig}`;
            }).catch(()=>null);
            if (lightPostSig!==null && lightPostSig!==actPreMeta.lightPreSig) {
              reasons.push('controls_changed');
            }
          }
          // Scoped structural DOM/URL/target-control change ONLY (NEVER global pixel diff alone, NEVER irreversible submit/send/pay without readback).
          if (reasons.length>0) {
            for (let di=0;di<done.length;di++) {
              const item=done[di];
              if (item?.status==='dispatched' && !isIrreversibleActItem(actNormalizedSteps?.[di],item,di)) {
                item.status='verified';
                item.evidence={...(item.evidence || {}),auto_promoted:true,scoped_delta:reasons};
              }
            }
          }
        }
      }
      const phase=done.every(s=>s.status==='verified' || s.status==='skipped')?'completed':'dispatched';
      const actBypassed=Array.isArray(row?._turnBypassedGates) && row._turnBypassedGates.length ? [...row._turnBypassedGates] : null;
      const receipt=await checkpoint(true,phase,{
        ...(followedTabId!=null?{followed_tab_id:followedTabId}:{}),
        ...(actBypassed?{bypassed_gates:actBypassed,_bypassed_gates:actBypassed}:{}),
        ...(actBypassed && row?._turnPolicyMode?{policy_mode:row._turnPolicyMode}:{})
      });
      if (args.include_snapshot!==false && args.action!=='close') {
        if (args.action==='open' || args.action==='navigate' || args.action==='reload') {
          await spaHydrationSettle(row,signal);
        } else if (args.action==='act' && shouldMicroSettle && !settledAfterAct) {
          await postActMicroSettle(row,signal);
        }
        const inlineDiag=shouldAttachDiagnostics(args,row)?await buildInlineDiagnostics(row,args):null;
        if (precomputedSnap) return {...receipt,...(inlineDiag?{diagnostics:inlineDiag}:{}),snapshot:precomputedSnap};
        if (precomputedSnapErr) return {...receipt,...(inlineDiag?{diagnostics:inlineDiag}:{}),snapshot_error:precomputedSnapErr.message};
        try {return {...receipt,...(inlineDiag?{diagnostics:inlineDiag}:{}),snapshot:await snapshot(row,signal,0,snapOpts())};} catch(error) {return {...receipt,...(inlineDiag?{diagnostics:inlineDiag}:{}),snapshot_error:error.message};}
      }
      if (args.action!=='close' && shouldAttachDiagnostics(args,row)) {
        const inlineDiag=await buildInlineDiagnostics(row,args);
        return {...receipt,diagnostics:inlineDiag};
      }
      return receipt;
    } catch(error) {
      if(error.review&&row){
        const index=done.length,initial=pending,cancel=()=>checkpoint(false,'cancelled',{reason:'用户取消了该步骤'});
        const reviewRow=error.review.row || row;
        const held=hold(error.review,async freshSignal=>{
          const guard=async()=>{freshSignal?.throwIfAborted();check(!ledger.cancelled()&&await resolveWritePolicy()===revision,'权限或任务已改变');};
          await guard();
          const planResume=args.action==='run_plan' ? error.review.runPlanResume : null;
          if(error.review.kind==='finance' || error.review.kind==='destructive'){
            check((args.action==='act' || args.action==='run_plan')&&!initial,'原步骤已派发，需重新核对');
            const resumeStep=planResume ? planResume.normTranslated : normalizeStep(args.steps[index]);
            const resumeStepIdx=planResume ? planResume.stepIdx : index;
            const begin=async target=>{await guard();pending={index:resumeStepIdx,action:resumeStep.action,...(target?{target}:{})};await checkpoint(false,'needs_review');await guard();};
            // P1-46: Preserve dialog_action / prompt_text policy & dialog event capture when re-running approved step!
            const resumeStepDialogs=[];
            row.activeDialogPolicy=resolveDialogPolicy(resumeStep,args);
            row.activeDialogEvents=actDialogs;
            row.stepDialogEvents=resumeStepDialogs;
            try{
              let resumedRes=await step(row,resumeStep,guard,begin,args.project_root,undefined,error.review.fingerprint);
              if (resumeStepDialogs.length) resumedRes={...resumedRes,dialogs:resumeStepDialogs};
              if (planResume) {
                let waitOut=null;
                if (planResume.planStep?.wait_until && typeof planResume.planStep.wait_until==='object') {
                  waitOut=await runPlanWaitUntil(row,planResume.planStep.wait_until,guard);
                }
                let deltaOut=null;
                if (planResume.planStep?.expect_delta && typeof planResume.planStep.expect_delta==='object') {
                  const baseState=planResume.beforeStepState || await capturePlanState(row);
                  deltaOut=await waitPlanExpectDelta(row,baseState,planResume.planStep.expect_delta,guard,planResume.lastFilledSelector);
                }
                const finalStep={
                  index:planResume.stepIdx,
                  op:planResume.op,
                  ...(resumedRes || {}),
                  matched_target_index:planResume.matchedIdx,
                  ...(planResume.attemptErrors?.length?{fallback_attempts:planResume.attemptErrors}:{}),
                  ...(planResume.isSubmitOp?{submitted:true,pre_submit_verified:true}:{}),
                  ...(waitOut?{wait_until:waitOut}:{}),
                  ...(deltaOut?{delta_verified:deltaOut.verified,delta:deltaOut.dirty}:{})
                };
                if (deltaOut && !deltaOut.verified) {
                  finalStep.status='unconfirmed';
                  done.push(finalStep);
                  pending=null;
                  return checkpoint(false,'expect_delta_failed',{
                    aborted:true,
                    error:'expect_delta_failed：操作后未观测到预期变化 ('+(deltaOut.reasons || []).join(', ')+')',
                    dirty:deltaOut.dirty
                  });
                }
                done.push(finalStep);
              } else {
                done.push(resumedRes);
              }
            }
            catch(e){return checkpoint(false,'needs_observation',{error:String(e.message).slice(0,220)});}
            finally {
              row.activeDialogPolicy=null;
              row.activeDialogEvents=null;
              row.stepDialogEvents=null;
            }
          }
          pending=null;
          const snapRow=!reviewRow.page.isClosed?.() ? reviewRow : (!row.page.isClosed?.() ? row : (initialRow && !initialRow.page.isClosed?.() ? initialRow : row));
          const snap=await snapshot(snapRow,freshSignal);
          // A new page observation is required before any remaining actions.
          const isMultiStep=args.action==='act' || args.action==='run_plan';
          const remaining=isMultiStep
            ? (planResume && Number.isInteger(planResume.stepIdx)
                ? Math.max(0,args.steps.length-(planResume.stepIdx+1))
                : Math.max(0,args.steps.length-done.length))
            : 0;
          return checkpoint(true,isMultiStep&&(initial||remaining>0)?'needs_observation':'completed',
            {snapshot:snap,remaining_steps:remaining});
        },cancel);
        return checkpoint(false,'awaiting_user',held);
      }
      return checkpoint(false,pending || done.length?'needs_review':'rejected',{error:String(error.message || error).slice(0,300),
        ...(error.dispatched===true?{dispatched:true,target:error.target}:{}),
        ...(error.candidates?{candidates:error.candidates,candidate_count:error.candidate_count,dispatched:false}:{})});
    }
    finally {
      if (armedResponseWaiter) {armedResponseWaiter.cancel();armedResponseWaiter=null;}
      // P1-46: Clean event arrays & dialog policies across EVERY visited intermediate hop row!
      for (const r of new Set([...visitedRows,initialRow,row].filter(Boolean))) {
        r.downloadWatch=undefined;
        r.activeDialogPolicy=null;
        r.activeDialogEvents=null;
        r.activePopupEvents=null;
        r.stepDialogEvents=null;
        r.onDialogPaused=null;
      }
    }
  }
  async function detachCdpAttachment(cdpId) {
    const att=cdpAttachments.get(cdpId);
    if (!att) return {ok:true,detached:false,host_preserved:true};
    cdpAttachments.delete(cdpId);
    for (const tid of [...att.tabIds]) {
      const r=pages.get(tid);
      if (r && r.cdpAttachmentId===cdpId) {
        clearPendingDialog(r,{dismiss:true});
        if (r.emulationCdp) {const es=r.emulationCdp;r.emulationCdp=null;await es.detach?.().catch(()=>{});}
        if (r.cdpSession) {const cs=r.cdpSession;r.cdpSession=null;await cs.detach?.().catch(()=>{});}
        for (const v of r.views.values()) void clearView(v);
        r.views.clear();
        r.requests.clear();
        r.websockets?.clear();
        pages.delete(tid);
      }
    }
    att.tabIds.clear();
    // Playwright's browser.close() on a connectOverCDP handle ONLY closes the CDP WebSocket client;
    // it NEVER kills the host Electron / WebView2 process (we never call page.close() or killProcessTree!).
    const cdpBrowser=att.browser;
    att.browser=null;
    if (cdpBrowser) {
      if (typeof cdpBrowser.disconnect==='function') await cdpBrowser.disconnect().catch(()=>{});
      else if (typeof cdpBrowser.close==='function') await cdpBrowser.close().catch(()=>{});
    }
    return {ok:true,cdp_id:cdpId,detached:true,host_preserved:true};
  }
  async function detachCdpRow(row) {
    if (!row?.isCdpAttached) return {ok:true,detached:false,host_preserved:true};
    const cdpId=row.cdpAttachmentId;
    clearPendingDialog(row,{dismiss:true});
    if (row.emulationCdp) {const es=row.emulationCdp;row.emulationCdp=null;await es.detach?.().catch(()=>{});}
    if (row.cdpSession) {const cs=row.cdpSession;row.cdpSession=null;await cs.detach?.().catch(()=>{});}
    for (const v of row.views.values()) void clearView(v);
    row.views.clear();
    row.requests.clear();
    row.websockets?.clear();
    pages.delete(row.id);
    const att=cdpAttachments.get(cdpId);
    if (att) {
      att.tabIds.delete(row.id);
      if (att.tabIds.size===0) {
        await detachCdpAttachment(cdpId);
      }
    }
    return {ok:true,tab_id:row.id,cdp_id:cdpId,detached:true,host_preserved:true};
  }
  async function attachCdpEndpoint(args,sessionId='default') {
    const rawUrl=args.cdp_url ?? args.url;
    const parsed=assertSafeLocalCdpUrl(rawUrl);
    const mode=await resolveAccessMode();
    check(mode!=='readonly','cdp_policy_denied：当前只读模式不允许 attach_cdp，需 background 以上权限授权');
    await resolveWritePolicy();
    const timeoutMs=Math.min(Math.max(1000,Number(args.timeout_ms) || 10000),30000);
    const chromium=getChromium();
    check(typeof chromium?.connectOverCDP==='function','cdp_unavailable：当前 Playwright 运行时不支持 connectOverCDP');
    const cdpBrowser=await chromium.connectOverCDP(parsed.href,{timeout:timeoutMs});
    const cdpId='cdp-'+randomUUID().slice(0,8);
    const att={id:cdpId,browser:cdpBrowser,cdpUrl:parsed.origin,sessionId,tabIds:new Set()};
    cdpAttachments.set(cdpId,att);
    cdpBrowser.once?.('disconnected',()=>{
      if (cdpAttachments.get(cdpId)!==att) return;
      cdpAttachments.delete(cdpId);
      for (const tid of [...att.tabIds]) {
        const r=pages.get(tid);
        if (r && r.cdpAttachmentId===cdpId) {
          clearPendingDialog(r,{dismiss:false});
          pages.delete(tid);
        }
      }
      att.tabIds.clear();
    });
    const contexts=typeof cdpBrowser.contexts==='function' ? cdpBrowser.contexts() : [];
    const allPages=[];
    for (const ctx of contexts) {
      if (typeof ctx.pages==='function') {
        for (const pg of ctx.pages()) {
          if (pg && !pg.isClosed?.()) allPages.push({ctx,pg});
        }
      }
    }
    const urlFilter=typeof args.match==='string' && args.match.trim() ? args.match.trim().toLowerCase() : null;
    const attachedTabs=[];
    let primaryRow=null;
    for (const {ctx,pg} of allPages) {
      const pgUrl=String(pg.url?.() || 'about:blank');
      if (pgUrl==='about:blank' && allPages.length>1) continue;
      let origin='cdp://local';
      try {
        const u=new URL(pgUrl);
        const host=u.hostname.toLowerCase().replace(/\.$/,'');
        if (PROTECTED_CDP_HOSTS.some(h=>host===h || host.endsWith('.'+h)) ||
            (LOOPBACK_CDP_HOSTS.has(host) && u.port==='3006')) {
          continue;
        }
        origin=u.origin && u.origin!=='null' ? u.origin : (u.protocol+'//local');
      } catch {}
      let title='';
      try {title=String(await pg.title()).slice(0,180);} catch {}
      if (urlFilter && !pgUrl.toLowerCase().includes(urlFilter) && !title.toLowerCase().includes(urlFilter)) continue;
      const row=await track(pg,origin,null,sessionId,ctx);
      row.isCdpAttached=true;
      row.cdpAttachmentId=cdpId;
      row.lastUrl=pgUrl;
      att.tabIds.add(row.id);
      if (!primaryRow) primaryRow=row;
      attachedTabs.push({tab_id:row.id,origin,url:sanitizeDiagUrl(pgUrl),title,cdp_id:cdpId});
    }
    return {
      ok:true,surface:'work',attached:true,cdp_id:cdpId,cdp_url:parsed.origin,
      ...(primaryRow?{tab_id:primaryRow.id}:{}),
      tabs:attachedTabs,
      host_preserved_on_detach:true
    };
  }
  async function respondPendingDialog(args,sessionId='default',signal=null) {
    await resolveWritePolicy();
    check(Number.isInteger(args.tab_id),'dialog_respond 需要目标 tab_id');
    const row=pages.get(args.tab_id);
    check(row && row.sessionId===sessionId && !row.page.isClosed?.(),'target_not_found：未找到对应的工作标签页');
    const pending=row.pendingDialog;
    if (!pending || pending.resolved) {
      return {ok:false,surface:'work',tab_id:row.id,error:'no_pending_dialog：当前标签页没有等待决策的 JS 弹窗'};
    }
    if (args.dialog_id && args.dialog_id!==pending.id) {
      return {ok:false,surface:'work',tab_id:row.id,error:'dialog_id_mismatch：目标弹窗编号已过期'};
    }
    let shouldAccept=false;
    if (typeof args.accept==='boolean') {
      shouldAccept=args.accept;
    } else if (typeof (args.dialog_action ?? args.decision)==='string') {
      const d=String(args.dialog_action ?? args.decision).trim().toLowerCase();
      check(d==='accept' || d==='dismiss','dialog_respond 需要 accept:true/false 或 dialog_action:"accept"|"dismiss"');
      shouldAccept=d==='accept';
    } else {
      throw Error('dialog_respond 需要 accept:true/false 或 dialog_action:"accept"|"dismiss"');
    }
    const promptText=args.prompt_text;
    if (promptText!==undefined) {
      check(typeof promptText==='string' && promptText.length<=1000,'prompt_text 需为不超过 1000 字的字符串');
    }
    if (pending.timer) {clearTimeout(pending.timer);pending.timer=null;}
    pending.resolved=true;
    row.pendingDialog=null;
    const usedPrompt=shouldAccept && pending.type==='prompt' && promptText!==undefined ? promptText : undefined;
    if (shouldAccept) {
      if (usedPrompt!==undefined) await pending.dialog.accept(usedPrompt);
      else await pending.dialog.accept();
    } else {
      await pending.dialog.dismiss();
    }
    if (pending.actionPromise) {
      let settleTimer;
      await Promise.race([
        pending.actionPromise.catch(()=>{}),
        new Promise(res=>{settleTimer=setTimeout(res,2000);settleTimer.unref?.();})
      ]).finally(()=>clearTimeout(settleTimer));
    }
    await permittedFrame(row,row.page.mainFrame());
    const out={
      ok:true,surface:'work',tab_id:row.id,
      dialog:{
        id:pending.id,type:pending.type,message:pending.message,
        action:shouldAccept?'accept':'dismiss',
        ...(usedPrompt!==undefined?{prompt_text:usedPrompt}:{})
      }
    };
    if (args.include_snapshot===true) {
      try {out.snapshot=await snapshot(row,signal);} catch(err) {out.snapshot_error=err.message;}
    }
    return out;
  }
  async function probeSettle(tabId,opts={},sessionId='default') {
    const {row,rehydrated}=await locateOrRehydrate(tabId,sessionId);
    const top=row.page.mainFrame();
    try {
      await permittedFrame(row,top);
    } catch(error) {
      if (error.review?.kind==='login') {
        return {
          ok:true,tab_id:row.id,origin:row.origin,rehydrated,
          url:row.page.url(),generating:false,generating_signals:[],
          intervention:'needs_user_login',
          text:'',text_len:0,text_sha256:createHash('sha256').update('').digest('hex'),
          active_requests:0,active_sse:0,ts:Date.now()
        };
      }
      throw error;
    }
    const watchKey=String(opts.watch_id || opts.watchId || 'default');
    const now=Date.now();
    const watchStartedAt=Number.isFinite(opts.started_at)?opts.started_at:(row.settleStarts.get(watchKey) ?? now);
    if (!row.settleStarts.has(watchKey)) row.settleStarts.set(watchKey,watchStartedAt);
    const includeText=opts.include_text!==false;
    const probe=await top.evaluate(probeAiPageSettle,{
      watchId:watchKey,
      containerSelector:opts.container_selector || opts.containerSelector || null,
      maxText:opts.max_text || 120000,
      includeText
    });
    const quietMs=Math.max(0,(probe.nowMs || Date.now())-(probe.lastMutationAt || Date.now()));
    const reqs=activeRequestsSummary(row,{
      watchStartedAt,
      domQuietMs:quietMs,
      settleMs:opts.settle_ms,
      sseStaleMs:opts.sse_stale_ms,
      wsStaleMs:opts.ws_stale_ms
    });
    const textSha=includeText
      ? createHash('sha256').update(probe.text || '').digest('hex')
      : (probe.textHash || createHash('sha256').update('').digest('hex'));
    const extraSignals=[];
    if (reqs.activeSse>0) extraSignals.push(`active_sse:${reqs.activeSse}`);
    if (reqs.activeStream>0) extraSignals.push(`active_stream:${reqs.activeStream}`);
    if (reqs.activeWs>0) extraSignals.push(`active_ws:${reqs.activeWs}`);
    return {
      ok:true,
      tab_id:row.id,
      origin:row.origin,
      rehydrated,
      url:probe.url,
      title:probe.title,
      ...(includeText?{text:probe.text}:{}),
      text_len:probe.textLen,
      text_sha256:textSha,
      ...(probe.textHash?{text_hash:probe.textHash}:{}),
      last_mutation_at:probe.lastMutationAt,
      mutation_count:probe.mutationCount,
      quiet_ms:quietMs,
      generating:Boolean(probe.generating || reqs.activeSse>0 || reqs.activeStream>0 || reqs.activeWs>0),
      generating_signals:[...(probe.generatingSignals || []),...extraSignals],
      intervention:probe.intervention || null,
      active_requests:reqs.activeRequests,
      active_sse:reqs.activeSse,
      active_stream:reqs.activeStream,
      active_ws:reqs.activeWs,
      ts:Date.now()
    };
  }
  async function clearSettle(tabId,opts={},sessionId='default') {
    const watchKey=String(opts.watch_id || opts.watchId || 'default');
    const row=pages.get(tabId);
    if (!row || row.sessionId!==sessionId || row.page.isClosed()) return {ok:true,cleared:false};
    row.settleStarts.delete(watchKey);
    try {
      await row.page.mainFrame().evaluate(probeAiPageSettle,{watchId:watchKey,cleanup:true});
      return {ok:true,cleared:true};
    } catch {return {ok:true,cleared:false};}
  }
  function downloadSnapshot(tabId=null,sessionId='default') {
    const orphans=(orphanDownloads.get(sessionId) || []).map(d=>({tab_id:null,...d}));
    if (tabId==null) {
      const list=[...pages.values()].filter(r=>r.sessionId===sessionId).flatMap(r=>r.downloads.map(d=>({tab_id:r.id,...d}))).concat(orphans);
      return {ok:true,downloads:list,active_count:list.filter(d=>d.status==='downloading').length};
    }
    const row=pages.get(tabId);
    if (!row || row.sessionId!==sessionId) {
      return {ok:true,tab_id:tabId,downloads:orphans,active_count:orphans.filter(d=>d.status==='downloading').length};
    }
    const list=row.downloads.map(d=>({tab_id:row.id,...d})).concat(orphans);
    return {ok:true,tab_id:row.id,downloads:list,active_count:list.filter(d=>d.status==='downloading').length};
  }
  async function call(args,signal,opts={}) {
    const sessionId=normalizeSessionId(args);
    syncActiveRunsFromArgs(args,sessionId);
    const domain=ledgerDomainFor(sessionId);
    if (args.action==='_probe_settle') return probeSettle(args.tab_id,args,sessionId);
    if (args.action==='_clear_settle') return clearSettle(args.tab_id,args,sessionId);
    if (args.action==='_download_snapshot') return downloadSnapshot(args.tab_id ?? null,sessionId);
    if (args.action==='status' || args.action==='cancel') return batchStatus({request_id:args.request_id,action:args.action},domain);
    if (args.action==='attach_cdp' || (args.action==='attach' && args.cdp_url)) {
      return attachCdpEndpoint(args,sessionId);
    }
    if (args.action==='detach_cdp') {
      if (args.cdp_id) {
        const id=String(args.cdp_id);
        if (cdpAttachments.get(id)?.sessionId===sessionId) return detachCdpAttachment(id);
      }
      if (Number.isInteger(args.tab_id)) {
        const r=pages.get(args.tab_id);
        if (r?.isCdpAttached && r.sessionId===sessionId) return detachCdpRow(r);
      }
      return {ok:true,detached:false,host_preserved:true};
    }
    if (args.action==='tabs') {
      pruneCrashedPages();
      await loadTabJournal(sessionId);
      const tabs=[];
      for (const [id,row] of [...pages.entries()]) {
        if (row.page.isClosed?.()) {
          evictDeadTab(id,row);
          continue;
        }
        if (row.sessionId!==sessionId) continue;
        try {
          await permittedFrame(row,row.page.mainFrame());
          tabs.push({tab_id:row.id,surface:'work',origin:row.origin,title:(await row.page.title()).slice(0,180),parent_tab_id:row.parent});
        } catch(err) {
          if (row.page.isClosed?.()) {
            evictDeadTab(id,row);
            continue;
          }
          if (err?.review?.kind==='login') {
            tabs.push({tab_id:row.id,surface:'work',origin:row.origin,url:row.page.url(),parent_tab_id:row.parent,needs_user_login:true});
          }
        }
      }
      for (const crashed of crashedPages.values()) {
        if (crashed.sessionId===sessionId) {
          tabs.push({tab_id:crashed.id,surface:'work',origin:crashed.origin,url:crashed.url || crashed.lastUrl,parent_tab_id:crashed.parent,status:'crashed_rehydratable'});
        }
      }
      return {ok:true,tabs};
    }
    if (writes.has(args.action)) {
      const key=args.action==='open'?'open:'+sessionId:args.tab_id;
      const previous=queues.get(key) || Promise.resolve();
      const job=previous.catch(()=>{}).then(()=>{signal?.throwIfAborted();return mutate(args,signal,sessionId);});
      queues.set(key,job);
      try {return await job;} finally {if(queues.get(key)===job)queues.delete(key);}
    }
    // P1-47 & B-21: Serialize snapshot, set_viewport, screenshot, eval, extract and dialog_respond on the per-tab
    // queue so they never race with concurrent clicks/fills, dispose live act JSHandles, or tear SoM/privacy overlays!
    if (['snapshot','set_viewport','screenshot','eval','extract','dialog_respond'].includes(args.action) && !opts.skipQueue && Number.isInteger(args.tab_id) && args.tab_id<=-2) {
      const key=args.tab_id;
      const previous=queues.get(key) || Promise.resolve();
      const job=previous.catch(()=>{}).then(()=>{
        signal?.throwIfAborted();
        return call(args,signal,{skipQueue:true});
      }).finally(()=>{if(queues.get(key)===job) queues.delete(key);});
      queues.set(key,job);
      if (!signal) return job;
      // The caller can leave immediately. The queue tail belongs to the underlying
      // operation, which may still be behind a click or disposing snapshot handles.
      return new Promise((resolveCall,rejectCall)=>{
        const onAbort=()=>rejectCall(signal.reason || Error('Aborted'));
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort',onAbort,{once:true});
        job.then(
          value=>{signal.removeEventListener('abort',onAbort);resolveCall(value);},
          error=>{signal.removeEventListener('abort',onAbort);rejectCall(error);}
        );
      });
    }
    if (args.action==='dialog_respond') {
      return respondPendingDialog(args,sessionId,signal);
    }
    if (args.action==='downloads' && args.tab_id==null) {
      return downloadSnapshot(null,sessionId);
    }
    const {row,rehydrated}=await locateOrRehydrate(args.tab_id,sessionId);
    const expected=()=>!args.expected_url||row.page.url()===args.expected_url;
    const stale=()=>({ok:false,status:'needs_new_observation',message:'专用工作页已跳转，请重新读取所选页面。'});
    if(!expected())return stale();
    if (args.action==='set_viewport') {
      await resolveWritePolicy();
      await permittedFrame(row,row.page.mainFrame());
      const vpRes=await applyRowViewport(row,args);
      return {ok:true,surface:'work',tab_id:row.id,origin:row.origin,...(rehydrated?{rehydrated:true}:{}),viewport:vpRes};
    }
    if(args.action==='diagnostics' || args.action==='console_logs' || args.action==='network_errors'){
      await permittedFrame(row,row.page.mainFrame());
      if(!expected())return stale();
      check(!args.response_id,'请使用当前工作页的已脱敏请求摘要');
      await settlePendingDiagBodies(row,250);
      const needle=typeof args.match==='string' && args.match.trim() ? args.match.trim() : null;
      const matchEntry=item=>!needle || JSON.stringify(item).includes(needle);
      const diag=row.diagnostics || {console:[],pageerrors:[],http_errors:[],ws_errors:[]};
      const consoleEv=filterConsoleDiag(diag.console || [],args).filter(matchEntry);
      const pageErrEv=(diag.pageerrors || []).filter(matchEntry);
      const httpErrEv=(diag.http_errors || []).filter(matchEntry);
      const wsErrEv=(diag.ws_errors || []).filter(matchEntry);
      const netEv=(row.network || []).filter(x=>!needle || String(x.path || x.message || '').includes(needle));
      if(args.action==='console_logs'){
        return {
          ok:true,surface:'work',tab_id:row.id,origin:row.origin,...(rehydrated?{rehydrated:true}:{}),
          console:consoleEv.slice(-40),
          pageerrors:pageErrEv.slice(-20),
          counts:{console:consoleEv.length,pageerrors:pageErrEv.length}
        };
      }
      if(args.action==='network_errors'){
        const failedNet=netEv.filter(x=>Number(x.status)>=400 || x.failed || x.error);
        return {
          ok:true,surface:'work',tab_id:row.id,origin:row.origin,...(rehydrated?{rehydrated:true}:{}),
          http_errors:httpErrEv.slice(-30),
          ws_errors:wsErrEv.slice(-20),
          failed_requests:failedNet.slice(-30),
          counts:{http_errors:httpErrEv.length,ws_errors:wsErrEv.length,failed_requests:failedNet.length}
        };
      }
      return {
        ok:true,surface:'work',tab_id:row.id,origin:row.origin,...(rehydrated?{rehydrated:true}:{}),
        diagnostics:{
          console:consoleEv,
          pageerrors:pageErrEv,
          http_errors:httpErrEv,
          ws_errors:wsErrEv,
          counts:{
            console:consoleEv.length,
            pageerrors:pageErrEv.length,
            http_errors:httpErrEv.length,
            ws_errors:wsErrEv.length
          }
        },
        events:[...consoleEv,...pageErrEv,...httpErrEv,...wsErrEv,...netEv]
      };
    }
    if(args.action==='network'){
      await permittedFrame(row,row.page.mainFrame());
      if(!expected())return stale();
      check(!args.response_id,'请使用当前工作页的已脱敏请求摘要');
      return {ok:true,tab_id:row.id,origin:row.origin,...(rehydrated?{rehydrated:true}:{}),events:row.network.filter(x=>!args.match||String(x.path || x.message || '').includes(args.match))};
    }
    if (args.action==='downloads') return {...downloadSnapshot(row.id,sessionId),...(rehydrated?{rehydrated:true}:{})};
    if (args.action==='snapshot') {
      const explicitDiffOpt=
        args.diff_only===false || args.include_snapshot==='full' ? false
        : (args.include_snapshot==='diff_only' || args.diff_only===true ? true : 'auto');
      const snap=await snapshot(row,signal,args.text_offset??0,{
        diffOnly:explicitDiffOpt,
        scope:args.scope || args.selector || null,frameSpec:args.document_id ?? args.frame,
        includeViewportOnly:args.include_viewport_only===true,
        inViewport:args.in_viewport===true,
        controlOffset:args.control_offset??0,
        query:args.query ?? null,
        role:args.role ?? null,
        region1000:args.region_1000 ?? null,
        limit:args.limit ?? args.max_controls ?? null
      });
      if (args.include_screenshot===true) {
        const ctrlCount=Array.isArray(snap.controls)?snap.controls.length:(snap.control_count ?? 0);
        const wantsSom=args.visual_marks===true || (args.visual_marks!==false && ((snap.canvas_count || 0)>0 || ctrlCount<5));
        const shot=await captureWorkScreenshot(row,{
          ...args,
          region_1000:undefined,
          selector:undefined,
          visual_marks:wantsSom
        },expected,stale,rehydrated);
        if (shot && shot._image) {
          const out={
            ...snap,
            _image:shot._image,
            ...(shot.capture_via?{capture_via:shot.capture_via}:{}),
            ...(Array.isArray(shot.marks)?{marks:shot.marks,marks_drawn:true}:{})
          };
          return rehydrated?{...out,rehydrated:true}:out;
        }
      }
      return rehydrated?{...snap,rehydrated:true}:snap;
    }
    if (args.action==='extract') {
      const ext=await extract(row,args,signal);
      return rehydrated?{...ext,rehydrated:true}:ext;
    }
    if (args.action==='eval') {
      const evaluated=await evaluateScript(row,args,signal);
      return rehydrated?{...evaluated,rehydrated:true}:evaluated;
    }
    async function removeSomOverlay(targetRow) {
      // Shared kernel remover (contains el.remove()); falls back to an inline remover if the kernel is unavailable.
      const remover=domKernel?.removeSomOverlay || (()=>{
        if (typeof document==='undefined') return;
        const el=document.getElementById('__go_som_overlay__');
        if (el) el.remove();
      });
      await targetRow.page.mainFrame().evaluate(remover).catch(()=>{});
    }
    async function injectSomOverlay(targetRow,{maxMarks=60,frames=null}={}) {
      const top=targetRow.page.mainFrame();
      const rawVp=await top.evaluate(()=>({
        vw:typeof innerWidth==='number' && innerWidth>0 ? innerWidth : (document.documentElement?.clientWidth || 1280),
        vh:typeof innerHeight==='number' && innerHeight>0 ? innerHeight : (document.documentElement?.clientHeight || 800)
      })).catch(()=>null);
      const vp={
        vw:Number(rawVp?.vw)>0 ? Number(rawVp.vw) : 1280,
        vh:Number(rawVp?.vh)>0 ? Number(rawVp.vh) : 800
      };
      const clamp=v=>Math.max(0,Math.min(1000,Math.round(v)));
      const targetFrames=Array.isArray(frames) && frames.length ? frames : await listPermittedPlanFrames(targetRow);
      const collectFrameMarks=async(frame,offsetX,offsetY,cap)=>{
        return frame.evaluate(({ctrlSel,secretSel,secretNameSpec,maxMarks:lim,ox,oy,vw,vh})=>{
          if (typeof document==='undefined') return {marks:[],canvases:[]};
          const secretNameRe=new RegExp(secretNameSpec.source,secretNameSpec.flags);
          const norm=v=>String(v || '').replace(/\s+/g,' ').trim();
          const fvw=typeof innerWidth==='number' && innerWidth>0 ? innerWidth : (document.documentElement?.clientWidth || vw);
          const fvh=typeof innerHeight==='number' && innerHeight>0 ? innerHeight : (document.documentElement?.clientHeight || vh);
          const isSecret=el=>{
            if (!el || el.nodeType!==1) return false;
            if (el.matches?.(secretSel)) return true;
            const tag=String(el.tagName || '').toLowerCase();
            const type=String(el.type || '').toLowerCase();
            if ((tag==='input' || tag==='textarea' || el.isContentEditable) && !['button','submit','reset','checkbox','radio','file'].includes(type)) {
              const lbl=Array.from(el.labels || [],l=>l.innerText || l.textContent).join(' ');
              const sig=norm([el.getAttribute?.('aria-label'),lbl,el.placeholder,el.name,el.id].filter(Boolean).join(' '));
              if (secretNameRe.test(sig)) return true;
            }
            return false;
          };
          const roots=[document];
          const seenR=new Set([document]);
          const skipShadowTags=new Set(['SCRIPT','STYLE','LINK','META','TITLE','NOSCRIPT','SVG','PATH','IMG','BR','HR']);
          for (let ri=0;ri<roots.length && roots.length<512;ri++) {
            try {
              const tw=document.createTreeWalker(roots[ri],NodeFilter.SHOW_ELEMENT);
              for (let n=tw.nextNode();n && roots.length<512;n=tw.nextNode()) {
                if (!skipShadowTags.has(n.tagName) && n.shadowRoot && !seenR.has(n.shadowRoot)) {
                  seenR.add(n.shadowRoot);
                  roots.push(n.shadowRoot);
                }
              }
            } catch {}
          }
          const marks=[];
          const canvases=[];
          const seen=new Set();
          for (const root of roots) {
            if (marks.length>=lim) break;
            const nodes=root.querySelectorAll ? Array.from(root.querySelectorAll(ctrlSel)) : [];
            for (const el of nodes) {
              if (marks.length>=lim) break;
              if (seen.has(el) || !el.isConnected || isSecret(el)) continue;
              const r=el.getBoundingClientRect?.();
              if (!r || r.width<4 || r.height<4 || r.bottom<=0 || r.right<=0 || r.top>=fvh || r.left>=fvw) continue;
              const st=getComputedStyle(el);
              if (st.display==='none' || st.visibility==='hidden' || st.opacity==='0') continue;
              const gl=ox+r.left,gt=oy+r.top,gr=ox+r.right,gb=oy+r.bottom;
              if (gb<=0 || gr<=0 || gt>=vh || gl>=vw) continue;
              seen.add(el);
              const tag=String(el.tagName || '').toLowerCase();
              const type=String(el.type || '').toLowerCase();
              const role=el.getAttribute?.('role') || ({button:'button',select:'combobox',textarea:'textbox',a:'link'}[tag] || (['checkbox','radio'].includes(type)?type:tag));
              const name=norm(el.getAttribute?.('aria-label') || Array.from(el.labels || [],l=>l.innerText || l.textContent).join(' ') || el.placeholder || el.title || (!el.isContentEditable && el.innerText) || el.name || el.id || '').slice(0,80);
              marks.push({
                role,name,
                left:Math.max(0,gl),top:Math.max(0,gt),
                right:Math.min(vw,gr),bottom:Math.min(vh,gb)
              });
            }
            if (canvases.length<2 && root.querySelectorAll) {
              for (const c of root.querySelectorAll('canvas')) {
                if (canvases.length>=2) break;
                const r=c.getBoundingClientRect?.();
                if (!r || r.width<32 || r.height<32 || r.bottom<=0 || r.right<=0 || r.top>=fvh || r.left>=fvw) continue;
                const st=getComputedStyle(c);
                if (st.display==='none' || st.visibility==='hidden') continue;
                canvases.push({left:ox+r.left,top:oy+r.top,width:r.width,height:r.height});
              }
            }
          }
          return {marks,canvases};
        },{ctrlSel:controls,secretSel:secret,secretNameSpec:BROWSER_RISK_POLICY_SPEC.secretName,maxMarks:cap,ox:offsetX,oy:offsetY,vw:vp.vw,vh:vp.vh}).catch(()=>({marks:[],canvases:[]}));
      };
      const computeFrameOffset=async frame=>{
        let ox=0,oy=0,cur=frame;
        for (let depth=0;cur && cur!==top && depth<8;depth++) {
          let fe=null;
          try {fe=typeof cur.frameElement==='function' ? await cur.frameElement() : null;} catch {}
          if (!fe) break;
          try {
            const box=await fe.evaluate(el=>{
              const r=el.getBoundingClientRect?.();
              const st=getComputedStyle(el);
              const bl=parseFloat(st.borderLeftWidth || '0') || 0;
              const bt=parseFloat(st.borderTopWidth || '0') || 0;
              return r ? {x:r.left+bl,y:r.top+bt,ok:r.width>0 && r.height>0 && st.display!=='none' && st.visibility!=='hidden'} : null;
            });
            if (!box || !box.ok) return null;
            ox+=box.x;oy+=box.y;
          } finally {await fe.dispose?.().catch(()=>{});}
          cur=typeof cur.parentFrame==='function' ? cur.parentFrame() : null;
        }
        return {ox,oy};
      };
      const rawMarks=[];
      const allCanvases=[];
      for (let fi=0;fi<targetFrames.length && rawMarks.length<maxMarks;fi++) {
        const f=targetFrames[fi];
        if (!f || f.isDetached?.()) continue;
        let ox=0,oy=0;
        if (f!==top) {
          const off=await computeFrameOffset(f);
          if (!off) continue;
          ox=off.ox;oy=off.oy;
        }
        const collected=await collectFrameMarks(f,ox,oy,maxMarks-rawMarks.length);
        for (const m of collected.marks || []) {
          if (rawMarks.length>=maxMarks) break;
          const w=Math.max(2,m.right-m.left),h=Math.max(2,m.bottom-m.top);
          const x1=clamp((m.left/vp.vw)*1000),y1=clamp((m.top/vp.vh)*1000);
          const x2=Math.max(x1,clamp((m.right/vp.vw)*1000)),y2=Math.max(y1,clamp((m.bottom/vp.vh)*1000));
          rawMarks.push({
            id:rawMarks.length+1,
            rect_1000:[x1,y1,x2,y2],
            role:m.role,
            name:m.name,
            ...(fi>0?{frame:fi}:{}),
            _px:{left:m.left,top:m.top,width:w,height:h}
          });
        }
        for (const c of collected.canvases || []) {
          if (allCanvases.length<2) allCanvases.push(c);
        }
      }
      // Add coarse grid marks for visible Canvas/WebGL surfaces or sparse (<5 controls) pages
      if (allCanvases.length>0) {
        for (const r of allCanvases.slice(0,2)) {
          const cols=3,rows=3,cw=r.width/cols,ch=r.height/rows;
          for (let gy=0;gy<rows && rawMarks.length<maxMarks;gy++) {
            for (let gx=0;gx<cols && rawMarks.length<maxMarks;gx++) {
              const l=r.left+gx*cw,t=r.top+gy*ch;
              const x1=clamp((l/vp.vw)*1000),y1=clamp((t/vp.vh)*1000);
              const x2=Math.max(x1,clamp(((l+cw)/vp.vw)*1000)),y2=Math.max(y1,clamp(((t+ch)/vp.vh)*1000));
              rawMarks.push({
                id:rawMarks.length+1,
                rect_1000:[x1,y1,x2,y2],
                role:'canvas_grid',
                name:`canvas[${gy+1},${gx+1}]`,
                _px:{left:Math.max(0,l),top:Math.max(0,t),width:Math.max(4,cw),height:Math.max(4,ch)}
              });
            }
          }
        }
      } else if (rawMarks.length<5) {
        const cols=3,rows=3,cw=vp.vw/cols,ch=vp.vh/rows;
        for (let gy=0;gy<rows && rawMarks.length<maxMarks;gy++) {
          for (let gx=0;gx<cols && rawMarks.length<maxMarks;gx++) {
            const l=gx*cw,t=gy*ch;
            rawMarks.push({
              id:rawMarks.length+1,
              rect_1000:[clamp((l/vp.vw)*1000),clamp((t/vp.vh)*1000),clamp(((l+cw)/vp.vw)*1000),clamp(((t+ch)/vp.vh)*1000)],
              role:'grid_cell',
              name:`grid[${gy+1},${gx+1}]`,
              _px:{left:l,top:t,width:cw,height:ch}
            });
          }
        }
      }
      // Wave 2 (Slice 2C): shared CSP/TrustedTypes-safe CSSOM overlay (style.setProperty only, isolated shadow root).
      // Removal always happens in captureWorkScreenshot's finally (Contract 9); auto_remove_ms is a last-resort guard.
      if (domKernel?.drawSomOverlay) {
        return top.evaluate(domKernel.drawSomOverlay,rawMarks);
      }
      return top.evaluate(marks=>{
        if (typeof document==='undefined') return {marks:[],injected:false};
        const prev=document.getElementById('__go_som_overlay__');
        if (prev) prev.remove();
        const overlay=document.createElement('div');
        overlay.id='__go_som_overlay__';
        overlay.setAttribute('data-go-som','1');
        overlay.style.cssText='position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none !important;z-index:2147483647;margin:0;padding:0;overflow:hidden;';
        const palette=['#e11d48','#2563eb','#059669','#d97706','#7c3aed'];
        for (const m of marks) {
          const color=palette[(m.id-1)%palette.length];
          const box=document.createElement('div');
          box.style.cssText=`position:fixed;left:${Math.round(m._px.left)}px;top:${Math.round(m._px.top)}px;width:${Math.max(2,Math.round(m._px.width))}px;height:${Math.max(2,Math.round(m._px.height))}px;border:1.5px solid ${color};box-sizing:border-box;pointer-events:none;`;
          const tag=document.createElement('span');
          tag.textContent=String(m.id);
          tag.style.cssText=`position:absolute;left:-1px;top:-1px;background:${color};color:#fff;font:700 11px/13px monospace;padding:1px 3px;border-radius:2px;pointer-events:none;`;
          box.appendChild(tag);
          overlay.appendChild(box);
        }
        (document.documentElement || document.body)?.appendChild(overlay);
        return {
          injected:true,
          marks:marks.map(({_px,...cleanMark})=>cleanMark)
        };
      },rawMarks);
    }
    async function hasVisibleSecretInputsInFrames(targetRow,permittedFrames) {
      for (const f of permittedFrames) {
        if (f.isDetached?.()) continue;
        const found=await f.evaluate(sel=>{
          if (typeof document==='undefined' || !document.querySelectorAll) return false;
          const roots=[document];
          const seenR=new Set([document]);
          for (let i=0;i<roots.length && roots.length<512;i++) {
            try {
              const tw=document.createTreeWalker(roots[i],NodeFilter.SHOW_ELEMENT);
              for (let n=tw.nextNode();n && roots.length<512;n=tw.nextNode()) {
                if (n.shadowRoot && !seenR.has(n.shadowRoot)) {seenR.add(n.shadowRoot);roots.push(n.shadowRoot);}
              }
            } catch {}
          }
          for (const r of roots) {
            for (const el of (r.querySelectorAll?.(sel) || [])) {
              if (!el.isConnected) continue;
              const rect=el.getBoundingClientRect?.();
              if (!rect || rect.width<=0 || rect.height<=0) continue;
              const st=getComputedStyle(el);
              if (st.display!=='none' && st.visibility!=='hidden') return true;
            }
          }
          return false;
        },secret).catch(()=>true);
        if (found) return true;
      }
      return false;
    }
    async function tryCaptureCdpWebp(targetRow,{fullPage=false,clipOpt=null,quality=75}={}) {
      const cdp=await ensureRowCdp(targetRow);
      if (!cdp || typeof cdp.send!=='function') return null;
      let baseClip=null;
      let captureBeyond=false;
      if (fullPage) {
        const metrics=await boundedCdpSend(cdp,'Page.getLayoutMetrics',{},2500);
        const content=metrics?.cssContentSize || metrics?.contentSize;
        const vp=metrics?.cssVisualViewport || metrics?.visualViewport;
        const fw=Math.max(1,Math.min(Number(content?.width || vp?.clientWidth || 1280),4000));
        const fh=Math.max(1,Math.min(Number(content?.height || vp?.clientHeight || 800),12000));
        baseClip={x:0,y:0,width:fw,height:fh,scale:Math.min(1,1440/Math.max(fw,fh))};
        captureBeyond=true;
      } else if (clipOpt) {
        const metrics=await boundedCdpSend(cdp,'Page.getLayoutMetrics',{},2500).catch(()=>null);
        const vp=metrics?.cssVisualViewport || metrics?.visualViewport || {pageX:0,pageY:0};
        baseClip={
          x:(Number(vp.pageX) || 0)+clipOpt.x,
          y:(Number(vp.pageY) || 0)+clipOpt.y,
          width:clipOpt.width,
          height:clipOpt.height,
          scale:1
        };
        captureBeyond=true;
      }
      const tiers=[[quality,1],[54,1],[42,0.75]];
      for (const [q,scaleFactor] of tiers) {
        const params={format:'webp',quality:q,fromSurface:true};
        if (baseClip) {
          params.clip={...baseClip,scale:(baseClip.scale || 1)*scaleFactor};
          if (captureBeyond) params.captureBeyondViewport=true;
        } else if (scaleFactor<1) {
          const metrics=await boundedCdpSend(cdp,'Page.getLayoutMetrics',{},2000).catch(()=>null);
          const vp=metrics?.cssVisualViewport || metrics?.visualViewport;
          if (vp && vp.clientWidth>0 && vp.clientHeight>0) {
            params.clip={x:vp.pageX || 0,y:vp.pageY || 0,width:vp.clientWidth,height:vp.clientHeight,scale:scaleFactor};
          }
        }
        const shot=await boundedCdpSend(cdp,'Page.captureScreenshot',params,9000);
        if (!shot || typeof shot.data!=='string' || !shot.data.length) return null;
        const head=Buffer.from(shot.data.slice(0,24),'base64');
        const isWebp=head.length>=12 && head.subarray(0,4).toString('ascii')==='RIFF' && head.subarray(8,12).toString('ascii')==='WEBP';
        if (!isWebp) return null;
        const calcBytes=Math.floor(shot.data.length*3/4)-(shot.data.endsWith('==')?2:shot.data.endsWith('=')?1:0);
        if (calcBytes>0 && calcBytes<=585000) {
          return {data:shot.data,mimeType:'image/webp',bytes:calcBytes,via:'cdp_webp'};
        }
      }
      return null;
    }
    async function captureWorkScreenshot(targetRow,shotArgs,expectedFn,staleFn,wasRehydrated) {
      await permittedFrame(targetRow,targetRow.page.mainFrame());
      const fullPage=shotArgs.full_page===true;
      let clipOpt=null;
      if (shotArgs.clip!==undefined) {
        check(!fullPage,'full_page 与 clip 不能同时使用');
        check(shotArgs.clip && typeof shotArgs.clip==='object' && !Array.isArray(shotArgs.clip),'clip 需为 {x,y,width,height} 对象');
        const x=Number(shotArgs.clip.x),y=Number(shotArgs.clip.y),width=Number(shotArgs.clip.width),height=Number(shotArgs.clip.height);
        check([x,y,width,height].every(Number.isFinite) && x>=0 && y>=0 && width>0 && height>0,'clip 坐标或宽高无效');
        clipOpt={x,y,width,height};
      } else if (shotArgs.region_1000!==undefined) {
        check(!fullPage,'full_page 与 region_1000 不能同时使用');
        check(Array.isArray(shotArgs.region_1000) && shotArgs.region_1000.length===4,'region_1000 需为 [x1,y1,x2,y2]');
        const [x1,y1,x2,y2]=shotArgs.region_1000.map(Number);
        check([x1,y1,x2,y2].every(Number.isFinite) && x1>=0 && y1>=0 && x2<=1000 && y2<=1000 && x2>x1 && y2>y1,'region_1000 范围无效 (0–1000)');
        const vp=await targetRow.page.mainFrame().evaluate(()=>typeof innerWidth==='number'?{w:innerWidth,h:innerHeight}:{w:1280,h:800}).catch(()=>({w:1280,h:800}));
        clipOpt={x:Math.round(x1/1000*vp.w),y:Math.round(y1/1000*vp.h),width:Math.max(1,Math.round((x2-x1)/1000*vp.w)),height:Math.max(1,Math.round((y2-y1)/1000*vp.h))};
      } else if (typeof shotArgs.selector==='string' && shotArgs.selector.trim()) {
        check(!fullPage,'full_page 与 selector 区域截图不能同时使用');
        const selBox=await targetRow.page.mainFrame().evaluate(sel=>{
          let el=null;
          try {el=document.querySelector(sel);} catch {return null;}
          if (!el && typeof document.createTreeWalker==='function' && typeof NodeFilter!=='undefined') {
            const roots=[document],seen=new Set([document]);
            for (let i=0;i<roots.length && roots.length<64 && !el;i++) {
              try {
                const tw=document.createTreeWalker(roots[i],NodeFilter.SHOW_ELEMENT);
                for (let n=tw.nextNode();n && roots.length<64 && !el;n=tw.nextNode()) {
                  if (n.shadowRoot && !seen.has(n.shadowRoot)) {
                    seen.add(n.shadowRoot);roots.push(n.shadowRoot);
                    try {el=n.shadowRoot.querySelector(sel);} catch {}
                  }
                }
              } catch {}
            }
          }
          if (!el || !el.isConnected) return null;
          el.scrollIntoView({block:'nearest',behavior:'instant'});
          const r=el.getBoundingClientRect();
          if (r.width<=0 || r.height<=0) return null;
          // P1-47: Intersect bounding rect with viewport [0, innerWidth] x [0, innerHeight] so negative x/y trims width/height cleanly instead of shifting!
          const vw=typeof innerWidth==='number' && innerWidth>0 ? innerWidth : Math.ceil(r.right);
          const vh=typeof innerHeight==='number' && innerHeight>0 ? innerHeight : Math.ceil(r.bottom);
          const left=Math.max(0,Math.min(vw,r.left));
          const top=Math.max(0,Math.min(vh,r.top));
          const right=Math.max(left,Math.min(vw,r.right));
          const bottom=Math.max(top,Math.min(vh,r.bottom));
          const width=Math.round(right-left);
          const height=Math.round(bottom-top);
          if (width<=0 || height<=0) return null;
          return {x:Math.round(left),y:Math.round(top),width,height};
        },shotArgs.selector.trim());
        check(selBox,'target_not_found：未找到可截图的可见元素 ('+shotArgs.selector.trim()+')');
        clipOpt=selBox;
      }
      const masks=[targetRow.page.mainFrame().locator(secret)];
      const permittedFrames=[targetRow.page.mainFrame()];
      const markedFrames=[];
      const unpermittedIframeTokensByFrame=new Map();
      const unpermittedIframeOriginsByFrame=new Map();
      const privacyMaskedFrames=[];
      let privacyMaskToken=null;
      let privacyMaskedApplied=false;
      let somMarks=null;
      let somInjected=false;
      const cleanupWorkPrivacyMask=async()=>{
        if (!privacyMaskToken || !privacyMaskedFrames.length) return;
        const tok=privacyMaskToken;
        const framesToClear=privacyMaskedFrames.splice(0);
        const remover=domKernel?.removePrivacyMask || (t=>{
          if (typeof document==='undefined') return 0;
          let n=0;
          for (const el of document.querySelectorAll('#__go_privacy_mask__')) {
            if (!t || el.getAttribute('data-go-privacy-mask')===String(t)) {el.remove();n++;}
          }
          return n;
        });
        for (const f of framesToClear) {
          if (f.isDetached?.()) continue;
          await f.evaluate(remover,tok).catch(()=>{});
        }
      };
      try {
        for(const f of targetRow.page.frames().slice(1)) {
          if (f.isDetached?.()) continue;
          const fUrl=String(f.url?.() || '');
          if (!fUrl || fUrl==='about:blank') {
            let skipBlank=false;
            try {
              const fe=typeof f.frameElement==='function'?await f.frameElement():null;
              if (fe) {
                try {
                  const invisible=await fe.evaluate(el=>{
                    if (!el.isConnected) return true;
                    const r=el.getBoundingClientRect();
                    const st=getComputedStyle(el);
                    return r.width<=0 || r.height<=0 || st.display==='none' || st.visibility==='hidden';
                  });
                  if (invisible) skipBlank=true;
                } finally {await fe.dispose?.().catch(()=>{});}
              }
              if (!skipBlank) {
                const empty=await f.evaluate(()=>!(document.body?.innerText || '').trim() && !document.querySelector('input,img,canvas,svg')).catch(()=>false);
                if (empty) skipBlank=true;
              }
            } catch {}
            if (skipBlank) continue;
          }
          try {await permittedFrame(targetRow,f);masks.push(f.locator(secret));permittedFrames.push(f);}
          catch {
            let maskedSpecific=false;
            const parent=typeof f.parentFrame==='function'?(f.parentFrame() || targetRow.page.mainFrame()):targetRow.page.mainFrame();
            try {
              const fe=typeof f.frameElement==='function'?await f.frameElement():null;
              if (fe && parent) {
                const tok=randomUUID().slice(0,12);
                await fe.evaluate((el,t)=>el.setAttribute('data-go-mask',t),tok);
                markedFrames.push({fe,tok,parent});
                const list=unpermittedIframeTokensByFrame.get(parent) || [];
                list.push(tok);
                unpermittedIframeTokensByFrame.set(parent,list);
                masks.push(parent.locator(`[data-go-mask="${tok}"]`));
                maskedSpecific=true;
              } else if (fe) {
                await fe.dispose?.().catch(()=>{});
              }
            } catch {}
            // Never fall back to masking all 'iframe,frame' (which blanks out entire ERP workspaces).
            if (!maskedSpecific && /^https?:\/\//i.test(fUrl)) {
              try {
                const orig=new URL(fUrl).origin;
                const escaped=orig.replace(/["\\]/g,'\\$&');
                masks.push(targetRow.page.locator(`iframe[src^="${escaped}"],frame[src^="${escaped}"]`));
                const oList=unpermittedIframeOriginsByFrame.get(parent) || [];
                oList.push(orig);
                unpermittedIframeOriginsByFrame.set(parent,oList);
              } catch {}
            }
          }
        }
        const wantsSom=shotArgs.visual_marks===true || shotArgs.annotate===true;
        if (wantsSom) {
          const somRes=await injectSomOverlay(targetRow,{maxMarks:60,frames:permittedFrames}).catch(()=>null);
          if (somRes?.injected) {
            somInjected=true;
            somMarks=somRes.marks || [];
          }
        }
        const preferFormat=String(shotArgs.format || 'webp').toLowerCase()==='jpeg'?'jpeg':'webp';
        let outB64=null,outMime='image/jpeg',outBytes=0,captureVia=null;
        // Wave 2: Native CDP WebP capture directly via Playwright CDP session — including pages with secret inputs
        // or cross-origin iframes via CSP-safe local CSSOM privacy masking (eliminates JPEG -> Pillow double-transcode!).
        // Falls back fail-closed to Playwright screenshot(mask) if CSS masking fails verification or CDP WebP fails.
        if (preferFormat==='webp') {
          const hasUnpermittedFrames=markedFrames.length>0 || masks.length>permittedFrames.length;
          const hasSecrets=hasUnpermittedFrames ? true : await hasVisibleSecretInputsInFrames(targetRow,permittedFrames);
          let cdpMaskSafe=!hasUnpermittedFrames && !hasSecrets;
          if (!cdpMaskSafe && domKernel?.applyPrivacyMask) {
            privacyMaskToken='wpm-'+randomUUID().slice(0,12);
            const acceptedOrigins=[...new Set(permittedFrames.map(pf=>{
              try {return new URL(pf.url()).origin;} catch {return '';}
            }).filter(Boolean))];
            let allConfirmed=true;
            for (const pf of permittedFrames) {
              if (pf.isDetached?.()) continue;
              const maskIframeTokens=unpermittedIframeTokensByFrame.get(pf) || [];
              const maskIframeOrigins=unpermittedIframeOriginsByFrame.get(pf) || [];
              const mr=await pf.evaluate(domKernel.applyPrivacyMask,{
                token:privacyMaskToken,
                fullPage,
                maskSecrets:true,
                maskCrossOriginIframes:hasUnpermittedFrames,
                maskIframeTokens,
                maskIframeOrigins,
                acceptedOrigins,
                secretSelector:secret,
                secretName:BROWSER_RISK_POLICY_SPEC.secretName,
                auto_remove_ms:10000
              }).catch(()=>null);
              if (mr && mr.masked===true && mr.token===privacyMaskToken) {
                privacyMaskedFrames.push(pf);
              } else {
                allConfirmed=false;
                break;
              }
            }
            if (allConfirmed && privacyMaskedFrames.length>0) {
              cdpMaskSafe=true;
              privacyMaskedApplied=true;
            } else {
              await cleanupWorkPrivacyMask();
            }
          }
          if (cdpMaskSafe) {
            const cdpShot=await tryCaptureCdpWebp(targetRow,{
              fullPage,
              clipOpt,
              quality:Number.isInteger(shotArgs.quality)?Math.max(20,Math.min(95,shotArgs.quality)):75
            }).catch(()=>null);
            if (cdpShot) {
              outB64=cdpShot.data;
              outMime=cdpShot.mimeType;
              outBytes=cdpShot.bytes;
              captureVia=cdpShot.via;
            } else if (privacyMaskedApplied) {
              await cleanupWorkPrivacyMask();
              privacyMaskedApplied=false;
            }
          }
        }
        if (!outB64) {
          const shotOpts={type:'jpeg',quality:65,mask:masks,timeout:10000,...(fullPage?{fullPage:true}:{}),...(clipOpt?{clip:clipOpt}:{})};
          let rawBuf=await targetRow.page.screenshot(shotOpts);
          outBytes=rawBuf ? rawBuf.length : 0;
          const isJpegBuf=Boolean(rawBuf && rawBuf.length>=2 && rawBuf[0]===0xff && rawBuf[1]===0xd8);
          const isPngBuf=Boolean(rawBuf && rawBuf.length>=4 && rawBuf[0]===0x89 && rawBuf[1]===0x50 && rawBuf[2]===0x4e && rawBuf[3]===0x47);
          const isWebpBuf=Boolean(rawBuf && rawBuf.length>=12 && rawBuf.subarray(0,4).toString('ascii')==='RIFF' && rawBuf.subarray(8,12).toString('ascii')==='WEBP');
          if (isWebpBuf) outMime='image/webp';
          else if (isPngBuf) outMime='image/png';
          // Wave 1 fallback: End-to-end WebP encoding via resident work-helper.py when CDP WebP was unavailable.
          const shouldUseHelper=Boolean(rawBuf && (rawBuf.length>585000 || (preferFormat==='webp' && (isJpegBuf || isPngBuf) && rawBuf.length>1024)));
          if (shouldUseHelper) {
            try {
              const compressed=await workHelper.call({
                op:'compress_image',
                data_b64:rawBuf.toString('base64'),
                max_bytes:585000,
                qualities:rawBuf.length>585000?[52,40,28]:[72,56,42],
                prefer_format:preferFormat,
                always_convert:preferFormat==='webp'
              },8000);
              if (compressed?.data_b64) {
                const calcBytes=Number.isInteger(compressed.bytes)
                  ? compressed.bytes
                  : Math.floor(compressed.data_b64.length*3/4)-(compressed.data_b64.endsWith('==')?2:compressed.data_b64.endsWith('=')?1:0);
                if (calcBytes<=585000 || rawBuf.length>585000) {
                  outB64=compressed.data_b64;
                  outBytes=calcBytes;
                  outMime=compressed.mime_type || (compressed.format==='webp'?'image/webp':'image/jpeg');
                }
              }
            } catch {
              if (rawBuf.length>585000) {
                rawBuf=await targetRow.page.screenshot({...shotOpts,quality:26});
                outBytes=rawBuf ? rawBuf.length : 0;
                outMime='image/jpeg';
              }
            }
          }
          if (!outB64 && rawBuf) {
            outB64=rawBuf.toString('base64');
            outBytes=rawBuf.length;
          }
        }
        await permittedFrame(targetRow,targetRow.page.mainFrame());
        if(!expectedFn())return staleFn();
        check(outB64 && outBytes<=585000,'业务页截图过大，请缩小窗口');
        const inlineDiag=shouldAttachDiagnostics(shotArgs,targetRow)?await buildInlineDiagnostics(targetRow,shotArgs):null;
        return {
          ok:true,tab_id:targetRow.id,origin:targetRow.origin,
          ...(wasRehydrated?{rehydrated:true}:{}),
          ...(inlineDiag?{diagnostics:inlineDiag}:{}),
          ...(captureVia?{capture_via:captureVia}:{}),
          ...(privacyMaskedApplied?{privacy_masked:true}:{}),
          ...(somMarks?{marks:somMarks,marks_drawn:true}:{}),
          _image:{mimeType:outMime,data:outB64}
        };
      } finally {
        await cleanupWorkPrivacyMask();
        if (somInjected) await removeSomOverlay(targetRow);
        for (const {fe,tok} of markedFrames) {
          await fe.evaluate((el,t)=>{if(el.getAttribute('data-go-mask')===t) el.removeAttribute('data-go-mask');},tok).catch(()=>{});
          await fe.dispose?.().catch(()=>{});
        }
      }
    }
    if (args.action==='screenshot') {
      return captureWorkScreenshot(row,args,expected,stale,rehydrated);
    }
    throw Error('专用工作页不支持这个动作');
  }
  return {async call(args,signal){
    try{return await call(args,signal);}
    catch(e){
      if(e.review?.kind!=='login')throw e;
      return hold(e.review,freshSignal=>call(args,freshSignal,{skipQueue:true}));
    }
  },review,probeSettle,clearSettle,downloadSnapshot,sessionMode:(sessionId='default')=>{
    const id=typeof sessionId==='string' && sessionId.trim() ? sessionId.trim() : 'default';
    const sess=sessions.get(id);
    const scope=sess?.profileScope || resolveWorkProfileScope(null,id,defaultProfileScope);
    const slotKey=(!scope || scope==='default' || scope==='shared') ? 'default' : scope;
    const slot=sess?.persistentSlot || persistentSlots.get(slotKey) || (id==='default' ? persistentSlots.get('default') : null);
    const activeCtx=slot?.ctx || (id==='default' ? persistentCtx : null);
    const profile=slot?.profilePath || (id==='default' ? persistentProfilePath : null);
    const failure=slot?.failure || (slotKey==='default' ? persistentFailure : null);
    return {
      persistent:Boolean(activeCtx),
      enabled:persistentMode.enabled,
      reason:failure?'fallback:'+failure:persistentMode.reason,
      profile_scope:scope,
      ...(slot?{active_reviews:slot.activeReviews.size}:{active_reviews:activePersistentReviews.size}),
      ...(profile?{profile}:{})
    };
  },hasPages:()=>{
    pruneCrashedPages();
    for (const [id,row] of [...pages.entries()]) {
      if (row.page.isClosed?.()) evictDeadTab(id,row);
    }
    return pages.size>0;
  },async close(){
    if (!closing) {
      closing=true;
      activeBrowserInstances=Math.max(0,activeBrowserInstances-1);
    }
    if (reviewPruneTimer) {clearTimeout(reviewPruneTimer);reviewPruneTimer=null;}
    rehydratingTabs.clear();
    for (const timer of tabJournalTimers.values()) clearTimeout(timer);
    tabJournalTimers.clear();
    for (const job of reviews.values()) await closeHeadful(job);
    reviews.clear();
    for (const cdpId of [...cdpAttachments.keys()]) {
      await detachCdpAttachment(cdpId).catch(()=>{});
    }
    for (const row of pages.values()) {
      clearPendingDialog(row,{dismiss:true});
      if (row.emulationCdp) {
        const es=row.emulationCdp;
        row.emulationCdp=null;
        await es.detach?.().catch(()=>{});
      }
      if (row.cdpSession) {
        const s=row.cdpSession;
        row.cdpSession=null;
        await s.detach?.().catch(()=>{});
      }
    }
    if(launching) await launching.catch(()=>{});
    for (const sess of sessions.values()) {
      if (sess.saveTimer) {clearTimeout(sess.saveTimer);sess.saveTimer=null;}
      if (sess.savingPromise) await sess.savingPromise.catch(()=>{});
      if (sess.creating) await sess.creating.catch(()=>{});
      if (sess.context && !slotForContext(sess.context)) {
        try {
          const st=await exportFullStorageState(sess.context,sess.storageState?.sessionStorage);
          if (st) await saveSessionState(sess.id,st);
        } catch {}
        await sess.context.close().catch(()=>{});
      }
    }
    sessions.clear();
    if (persistentLaunching) await persistentLaunching.catch(()=>{});
    const closedPersistentCtxs=new Set();
    for (const slot of persistentSlots.values()) {
      if (slot.launching) await slot.launching.catch(()=>{});
      if (slot.ctx && !closedPersistentCtxs.has(slot.ctx)) {
        const sc=slot.ctx;
        slot.ctx=null;
        closedPersistentCtxs.add(sc);
        await sc.close().catch(()=>{});
      }
      slot.activeReviews.clear();
      if (slot.browserCdp) {
        const scdp=slot.browserCdp;
        slot.browserCdp=null;
        await scdp.detach?.().catch(()=>{});
      }
      slot.cdpDownloads.clear();
      slot.activeDownloadItems.clear();
      if (slot.ownedDlTmpDir) {
        await rm(slot.ownedDlTmpDir,{recursive:true,force:true}).catch(()=>{});
        slot.ownedDlTmpDir=null;
      }
    }
    persistentSlots.clear();
    activePersistentReviews.clear();
    if (persistentCtx && !closedPersistentCtxs.has(persistentCtx)) {
      const shared=persistentCtx;
      persistentCtx=null;
      await shared.close().catch(()=>{});
    } else {
      persistentCtx=null;
    }
    crashedPages.clear();
    loadedTabJournals.clear();
    legacyBrowserSlot.cdpDownloads.clear();
    legacyBrowserSlot.activeDownloadItems.clear();
    if (legacyBrowserSlot.browserCdp) {
      await legacyBrowserSlot.browserCdp.detach?.().catch(()=>{});
      legacyBrowserSlot.browserCdp=null;
    }
    if(browser) await browser.close().catch(()=>{});
    browser=undefined;
    await workHelper.close();
    if(legacyBrowserSlot.ownedDlTmpDir) {
      await rm(legacyBrowserSlot.ownedDlTmpDir,{recursive:true,force:true}).catch(()=>{});
      legacyBrowserSlot.ownedDlTmpDir=null;
    }
    if(activeBrowserInstances===0 && policyWatcher) {try {policyWatcher.close();} catch {} policyWatcher=null;policyWatchActive=false;}
  }};
}

export function countSnapshotDelta(snap) {
  if (!snap || typeof snap!=='object') return 0;
  const topCount=
    (Array.isArray(snap.added_controls)?snap.added_controls.length:0)+
    (Array.isArray(snap.changed_controls)?snap.changed_controls.length:0)+
    (Array.isArray(snap.removed_refs)?snap.removed_refs.length:0);
  if (topCount>0) return topCount;
  const legacy=snap.delta;
  if (legacy && typeof legacy==='object') {
    return (Array.isArray(legacy.added)?legacy.added.length:0)+
      (Array.isArray(legacy.changed)?legacy.changed.length:0)+
      (Array.isArray(legacy.removed)?legacy.removed.length:0);
  }
  return 0;
}
