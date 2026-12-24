// Shared by the extension and the dedicated work browser. This scope check never grants a site.
// Canonical risk-policy patterns synchronized 100% synchronously with runtime/cua-v2/cua-risk-policy.json
// (MV3 importScripts-safe, locked by verify-contracts.mjs C16 zero-drift gate).

globalThis.geminiOfficeSensitiveAttachment=function(filePath) {
  const UPLOAD_SECRET_NAME_RE=/^(?:\.env(?:\..+)?|id_(?:rsa|ed25519|ecdsa|dsa)|.*\.(?:pem|key|pfx|p12|kdbx)|credentials\.json|[._]?netrc|\.git-credentials|\.npmrc|\.pypirc|cookies|login data|web data|local state)$/i;
  const UPLOAD_SECRET_PATH_RE=/(?:^|[\\/])(?:\.ssh|\.aws|\.azure|\.gnupg|\.kube|google[\\/]chrome[\\/]user data|microsoft[\\/]edge[\\/]user data|mozilla[\\/]firefox[\\/]profiles|geminioffice[\\/]office-jobs[\\/]\.work-sessions|windows[\\/]system32[\\/]config)(?:[\\/]|$)/i;
  const path=String(filePath || '').trim();
  const name=path.split(/[\\/]/).pop();
  const privateDocument=/身份证|护照|社保卡|个人资料|(?:^|[ ._-])(?:passport|social[ _-]security|personal[ _-]profile)(?:[ ._-]|$)/i;
  return !name || privateDocument.test(name) || UPLOAD_SECRET_NAME_RE.test(name) || UPLOAD_SECRET_PATH_RE.test(path);
};

globalThis.geminiOfficeRiskPolicy = (() => {
  const spec = {
    version: '2.0.0',
    secretSelector: 'input[type=password],input[autocomplete*=password i],input[autocomplete=one-time-code i],input[autocomplete^="cc-" i],[autocomplete~="given-name" i],[autocomplete~="additional-name" i],[autocomplete~="family-name" i],[autocomplete~="bday" i],[autocomplete~="street-address" i],[autocomplete~="address-line1" i],[autocomplete~="address-line2" i],[autocomplete~="postal-code" i]',
    secretName: /密码|验证码|动态口令|credit.card.number|card.?number|cvv|cvc|password|passwd|passphrase|one.time.code|\botp\b|身份证(?:号|号码)?|护照(?:号|号码)?|社会保障号|social[ _-]?security(?:[ _-]?(?:number|no))?|passport[ _-]?(?:number|no)|national[ _-]?id(?:[ _-]?(?:number|no))?/i,
    sensitiveStorageKey: /(?:^|[_.:-])(?:password|passwd|pwd|passphrase|credit_?card|card_?number|cvv|cvc|pin_?code|private_?key|client_?secret|api_?secret|otp_?code|sms_?code)(?:$|[_.:-])/i,
    payment: /支付|付款|转账|汇款|打款|充值|提现|扣款|发红包|结算|提交订单|购买|下单|放款|划拨|收银台|\b(?:pay|payment|checkout|purchase|remit|withdraw|billing|charge|transfer)\b/i,
    explicitPayment: /(?:立即|确认|提交|完成|执行|去|同意并)(?:支付|付款|转账|汇款|打款|充值|提现|扣款|结算|购买|下单|放款|划拨)|提交订单|确认订单|发红包|确认扣款|收银台|\b(?:pay|checkout|transfer|remit|withdraw|purchase)\s+now\b|\b(?:confirm|submit|complete|execute|make)\s+(?:payment|transfer|order|checkout|purchase|withdrawal)\b|\b(?:place\s+order|wire\s+transfer|withdraw\s+funds|charge\s+card)\b|^\s*(?:checkout|pay)\s*$/i,
    readDetails: /^(?:查看|查询|检索|浏览|打印|导出|下载|筛选|统计|汇总|分析)(?:.*?(?:支付|付款|转账|汇款|结算|账单|采购|订单|财务|资金|收费|收款|营业额|利润|报表|明细|Excel|CSV))?(?:记录|明细|详情|历史|凭证|列表|报表|账单|单据|数据)?$|^(?:支付|付款|转账|汇款|结算|订单结算|账单|采购|购买|付费|收费|收款|销售|利润|营业额|进销存)(?:记录|明细|详情|历史|凭证|列表|管理|报表|查询|设置|方式|标准|中心|单据|申请|统计|汇总|分析|导出|须知|说明|指南|帮助|升级|方案|套餐)$|^(?:财务|资金|经营|利润|销售|收支)(?:报表|明细|详情|记录|查询|管理|统计|汇总|分析|导出)$|^(?:view|show|print|export|download|list|manage|search|filter|query|report)\s+(?:payment|transfer|billing|order|purchase|sales|profit|revenue|finance|financial|ledger|report)s?(?:\s+(?:history|details|receipt|list|records?|excel|csv))?$|^(?:payment\s+methods?|(?:\w+\s+)?billing(?:\s*(?:&|and)\s*plans?|\s+(?:settings|history|info|details|overview|portal|dashboard|summary|plans?|invoices?))?|purchase\s+(?:history|orders?|details|records?|list|guide|info)|(?:order|payment|transfer|transaction)\s+(?:history|details|records?|list|summary|log)|(?:file|data)\s+transfer|transfer\s+files?|transfer\s+to\s+(?:folder|project|team|group|archive|trash|bin|workspace|directory|channel|board)|git\s+checkout(?:\s+\S+)*|checkout\s+(?:branch|tag|commit|pr|pull\s+request|code|repo)(?:\s+\S+)*|export\s+to\s+excel|upgrade\s+plan|pricing(?:\s+plans?)?)$/i,
    amountOrPayee: /收款[方人户名]|付款[方人]|收款账号|实付|应付|合计|总价|金额|[¥￥$€£]|\b(?:amount|payee|recipient|total|checkout)\b/i,
    financialConfirmContext: /确认(?:支付|付款|转账|汇款|打款|充值|提现|结算|下单|购买|扣款)|(?:支付|付款|转账|汇款|订单)确认|提交支付|收银台|\bcheckout\b|\bconfirm\s+(?:payment|transfer|order|purchase|checkout|withdrawal)\b/i,
    genericConfirm: /^(?:确定|确认|提交|同意|立即提交|确认提交|立即确认|确认无误|下一步|继续|是|ok|confirm|submit|yes|proceed|continue|done)(?:\s*[!！])?$/i,
    destructive: /永久删除|彻底删除|彻底清除|确认删除|批量删除|删除(?:全部|所有)|永久注销|注销(?!登录)|销户|解绑|销毁|清空(?:全部|所有|数据|回收站|账[号户]|库|表)|全部删除|全部清空|强制删除|恢复出厂|卸载|格式化(?:磁盘|分区|驱动器)?|(?:确认|立即|同意)?授权(?:应用|访问|登录|给)|\b(?:permanently\s+delete|delete\s+permanently|confirm\s+(?:delete|remove)|delete\s+(?:my\s+|this\s+|the\s+)?(?:account|user|workspace|organization|org|project|repo|repository|database|all)|close\s+account|remove\s+account|unbind|revoke|grant\s+(?:access|permission)|authorize\s+(?:app|application|access|oauth)|factory\s+reset|uninstall|empty\s+recycle\s+bin|format\s+(?:disk|drive|volume)|wipe\s+all|destroy(?:\s+all)?|purge(?:\s+all)?)\b/i,
    dialogDestructive: /删除|清除|移除|清空|销毁|\b(?:delete|remove|erase|purge|destroy|wipe|clear\s+all)\b/i,
    clearOnly: /^清空$|清空(?:全部|所有|数据|回收站|内容|记录|列表)/,
    filterResetExplicit: /^(?:清空|清除|重置)(?:搜索|查询|过滤|筛选)(?:条件)?$|^(?:clear|reset)\s+(?:search|filters?)$/i,
    filterResetBare: /^(?:清空|清除|重置|clear|reset)$/i,
    ssoIdpHosts: Object.freeze(['accounts.google.com', 'login.microsoftonline.com', 'login.live.com', 'appleid.apple.com', 'auth.openai.com']),
    loginPath: /(?:^|\/)(?:login|signin|sign-in|log-in|auth\/login|cas\/login|user\/signin|user\/login|account\/login|oauth2?\/authorize|sso(?:\/login)?|passport|session\/new)(?:\/|$)/i,
    loginQueryPath: /(?:^|\/)(?:oauth2?|auth|sso|cas)(?:\/|$)/i,
    loginQueryParam: /(?:redirect|return|continue|client_id|response_type)=/i,
    loginHostPrefix: /^(?:sso|login|auth|passport|cas)\./i,
    otp: /短信验证码|手机验证码|验证码|动态口令|动态码|双重验证|双因素|二次验证|安全验证|扫码登录|sms.?code|\botp\b|verification.?code|auth(?:enticator)?.?code|passcode|2fa|two.?factor/i,
    loginPrompt: /登录|登入|身份验证|身份核验|身份认证|\bsign[ -]?in\b|\blog[ -]?in\b/i,
    irreversibleSubmitHint: /(?:确认|立即|最终)提交|提交(?:订单|审批|申请|表单|单据|支付|付款|发布|报销|采购|工单|审核|财务)|确认发送|立即发送|发送(?:消息|邮件|通知|短信|红包|给)?(?=$|[\s!！])|发红包|发布|审批通过|批准|同意并提交|(?:立即|确认|提交|完成|执行)(?:支付|付款|转账|汇款|打款|充值|提现|扣款|结算|购买|下单|放款|划拨)|永久删除|彻底删除|永久注销|注销(?!登录)|销户|销毁|清空(?:全部|所有|数据)|卸载|格式化|\b(?:place\s+order|submit\s+(?:order|payment|form|approval|request|application)|confirm\s+(?:payment|transfer|order|checkout|submit|send)|pay\s+now|wire\s+transfer|send(?:\s+(?:message|email|mail|now|payment|money|funds))?(?=$|[\s!.,])|publish|approve|permanently\s+delete|close\s+account|revoke|uninstall|factory\s+reset)\b/i
  };
  return Object.freeze(spec);
})();

globalThis.geminiOfficeIsCloudMetadataHost = function(rawHost) {
  const host = String(rawHost || '').trim().toLowerCase().replace(/\.$/, '');
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (!bare) return false;
  if (
    bare === '169.254.169.254' ||
    bare === '169.254.170.2' ||
    bare === '100.100.100.200' ||
    bare === 'fd00:ec2::254' ||
    bare === 'metadata' ||
    bare === 'metadata.google.internal' ||
    bare === 'metadata.goog' ||
    bare === 'metadata.azure.internal' ||
    bare === 'instance-data' ||
    bare === 'instance-data.ec2.internal' ||
    bare.endsWith('.metadata.google.internal')
  ) return true;
  if (bare.startsWith('169.254.')) return true;
  if (/^fe80:/i.test(bare)) return true;
  if (bare.startsWith('::ffff:')) {
    const mapped = bare.slice(7);
    if (mapped.startsWith('169.254.') || mapped === '100.100.100.200' || /^a9fe:/i.test(mapped)) return true;
  }
  return false;
};

globalThis.geminiOfficeIsLoginUrl = function(address) {
  try {
    const rp = globalThis.geminiOfficeRiskPolicy;
    const url=address instanceof URL?address:new URL(address);
    const host=url.hostname.toLowerCase().replace(/\.$/,'');
    if(rp.ssoIdpHosts.some(h=>host===h || host.endsWith('.'+h))) return true;
    if(rp.loginHostPrefix.test(host)) return true;
    const path=url.pathname;
    const hashPath=url.hash?url.hash.replace(/^#!?/,'').split('?')[0]:'';
    if(rp.loginPath.test(path) || (hashPath && rp.loginPath.test(hashPath)))
      return true;
    if((rp.loginQueryPath.test(path) || (hashPath && rp.loginQueryPath.test(hashPath))) && rp.loginQueryParam.test(url.search || url.hash))
      return true;
    return false;
  } catch { return false; }
};

globalThis.geminiOfficeWorkUrl = function(address) {
  const url=new URL(address);
  const host=url.hostname.toLowerCase().replace(/\.$/,'');
  const bare=host.startsWith('[') && host.endsWith(']') ? host.slice(1,-1) : host;
  // Truly protected control/account-management surfaces stay hard-blocked.
  // Business-site & trusted third-party AI app login/SSO pages emit needs_user_login via geminiOfficeIsLoginUrl + credentialSurface.
  if (globalThis.geminiOfficeIsCloudMetadataHost(bare))
    throw Error('cloud_metadata_blocked：禁止访问云元数据或链路本地地址');
  const protectedHosts=['gemini.google.com','myaccount.google.com','passwords.google.com',
    'account.microsoft.com','account.live.com'];
  const isGeminiControl=(bare==='gemini.google.com' || bare.endsWith('.gemini.google.com'));
  if (isGeminiControl)
    throw Error('protected_page：gemini.google.com 属于扩展控制界面，禁止用 browser 读取；查跨会话历史或上次任务请改用 office.project_context({action:"task_threads"|"search_capsules",query?})');
  const isLoopback=(bare==='localhost' || bare.endsWith('.localhost') || bare==='::1' || bare==='0:0:0:0:0:0:0:1' || bare==='0.0.0.0' || bare==='::' || /^127\./.test(bare));
  if (!['https:','http:'].includes(url.protocol) || url.username || url.password ||
      protectedHosts.some(h=>bare===h || bare.endsWith('.'+h)) ||
      (isLoopback && url.port==='3006'))
    throw Error('protected_page：此页属于账户、控制台或受保护的浏览器页面');
  return url;
};

// Runs inside the observed frame and returns flags only. An unused optional
// password field in a general form does not make its ordinary fields unreadable.
globalThis.geminiOfficeCredentialSurface=function credentialSurface(opts) {
  const isCredentialInput=el=>{
    if(String(el.tagName).toLowerCase()!=='input') return false;
    if(String(el.type).toLowerCase()==='password') return true;
    const autocomplete=el.getAttribute('autocomplete') || '';
    return /password|^one-time-code$|^cc-/i.test(autocomplete);
  };
  const visible=el=>typeof el.checkVisibility==='function'?el.checkVisibility({checkVisibilityCSS:true,checkOpacity:true}):true;
  const cacheKey=Symbol.for('__goCredShadowRoots');
  const now=Date.now();
  const IDLE_OBSERVER_MS=10000;
  let cache=document[cacheKey];
  if(!cache) {
    cache={roots:[document],at:0,dirty:true,body:document.body,observed:new WeakSet(),observers:[],idleTimer:null};
    try {Object.defineProperty(document,cacheKey,{value:cache,configurable:true});} catch {document[cacheKey]=cache;}
  }
  const disconnectAllObservers=()=>{
    if(cache.idleTimer) {clearTimeout(cache.idleTimer);cache.idleTimer=null;}
    for(const item of cache.observers) {
      try {item.mo.disconnect();} catch {}
    }
    cache.observers=[];
    cache.observed=new WeakSet();
    cache.dirty=true;
  };
  const touchIdleObserverTimer=()=>{
    if(cache.idleTimer) clearTimeout(cache.idleTimer);
    if(!cache.observers.length || typeof setTimeout!=='function') {cache.idleTimer=null;return;}
    cache.idleTimer=setTimeout(disconnectAllObservers,IDLE_OBSERVER_MS);
    if(cache.idleTimer && typeof cache.idleTimer.unref==='function') cache.idleTimer.unref();
  };
  const attachObserver=root=>{
    if(typeof MutationObserver!=='function' || !root || cache.observed.has(root)) return;
    const target=root===document?(document.documentElement || document):root;
    if(!target) return;
    try {
      const mo=new MutationObserver(()=>{cache.dirty=true;});
      mo.observe(target,{childList:true,subtree:true});
      cache.observed.add(root);
      cache.observers.push({root,mo});
    } catch {}
  };
  if(cache.body!==document.body) {cache.dirty=true;cache.body=document.body;}
  if(!cache.dirty && cache.observers.length) {
    for(const item of cache.observers) {
      try {if(item.mo.takeRecords().length) {cache.dirty=true;break;}} catch {}
    }
  }
  let roots;
  if(!cache.dirty && (now-cache.at)<250) {
    roots=cache.roots.filter(r=>r===document || r.host?.isConnected);
    let act=document.activeElement;
    for(let depth=0;act && depth<12;depth++) {
      if(act.shadowRoot) {
        if(!roots.includes(act.shadowRoot)) {
          roots.push(act.shadowRoot);
          attachObserver(act.shadowRoot);
          cache.roots=roots;
        }
        act=act.shadowRoot.activeElement;
      } else break;
    }
  } else {
    // Prune observers on detached shadow roots before rescanning.
    if(cache.observers.length) {
      const live=[];
      for(const item of cache.observers) {
        if(item.root===document || item.root.host?.isConnected) {
          try {item.mo.takeRecords();} catch {}
          live.push(item);
        } else {
          try {item.mo.disconnect();} catch {}
          cache.observed.delete(item.root);
        }
      }
      cache.observers=live;
    }
    roots=[document];
    attachObserver(document);
    const skipShadowTags=new Set(['SCRIPT','STYLE','NOSCRIPT','LINK','META','BR','HR','IMG','INPUT','TEXTAREA','SELECT','OPTION','SVG','PATH','VIDEO','AUDIO','CANVAS','IFRAME']);
    for(let i=0;i<roots.length;i++) {
      const root=roots[i];
      if(typeof document.createTreeWalker==='function' && typeof NodeFilter!=='undefined') {
        const walker=document.createTreeWalker(root,NodeFilter.SHOW_ELEMENT);
        for(let el=walker.nextNode();el;el=walker.nextNode()) {
          if(!skipShadowTags.has(el.tagName) && el.shadowRoot) {
            roots.push(el.shadowRoot);
            attachObserver(el.shadowRoot);
          }
        }
      } else {
        for(const el of root.querySelectorAll('form,dialog,[role=dialog],[role=alertdialog],main,section,div,article,aside,header,footer')) {
          if(el.shadowRoot) {
            roots.push(el.shadowRoot);
            attachObserver(el.shadowRoot);
          }
        }
      }
    }
    cache.roots=roots;
    cache.at=now;
    cache.dirty=false;
  }
  touchIdleObserverTimer();
  const closestAcrossShadow=(node,sel)=>{
    for(let cur=node;cur;cur=cur.parentElement || cur.getRootNode?.()?.host || null) {
      if(cur.matches?.(sel)) return cur;
    }
    return null;
  };
  const all=selector=>roots.flatMap(root=>Array.from(root.querySelectorAll(selector)));
  const fieldLabel=el=>[el.autocomplete,el.name,el.id,el.placeholder,el.getAttribute('aria-label'),
    Array.from(el.labels || [],n=>n.innerText).join(' ')].join(' ');
  const fields=all('input[type],input[autocomplete]').filter(el=>isCredentialInput(el) && visible(el));
  const otpRe=/短信验证码|手机验证码|验证码|动态口令|动态码|sms.?code|otp|verification.?code|auth.?code|2fa|two.?factor/i;
  const otpInputs=all('input:not([type]),input[type=text],input[type=tel],input[type=number]').filter(el=>
    !el.disabled && !el.readOnly && !isCredentialInput(el) && otpRe.test(fieldLabel(el)) && visible(el));
  const hasOtpFlow=otpInputs.length>0 && all('button,input[type=submit],a[role=button]').some(n=>
    visible(n) && /获取验证码|发送验证码|短信登录|验证码登录|登录|验证|verify|sign[ -]?in|log[ -]?in|send code/i.test(n.innerText || n.value || n.getAttribute('aria-label') || ''));
  const qrRe=/扫码登录|扫描.{0,8}二维码.{0,8}(?:登录|验证)|在.{0,10}(?:手机|验证器).{0,12}(?:批准|确认登录)|scan.{0,12}qr.{0,16}(?:sign in|log in|verify)|approve.{0,12}sign.in/i;
  const qrPreRe=/扫码|扫一扫|二维码|批准|确认登录|qr|scan|approve/i;
  const qrCanvasRe=/(?:扫码|扫一扫)(?:登录|登入|验证|授权|绑定)|(?:扫描|扫一扫).{0,10}二维码.{0,10}(?:登录|登入|验证|授权)|二维码(?:登录|登入|验证)|(?:微信|钉钉|企业微信|飞书)(?:扫码)?登录|scan.{0,16}(?:qr.{0,16})?(?:sign.?in|log.?in|verify|auth|login)|qr.{0,16}(?:sign.?in|log.?in|login|verify|auth)|(?:sign.?in|log.?in|login).{0,16}qr/i;
  const qrCanvasPreRe=/扫码|扫一扫|二维码|qr|scan|(?:微信|钉钉|企业微信|飞书)(?:扫码)?登录/i;
  const rootTexts=roots.map(r=>(r===document?(document.body?.textContent || document.documentElement?.textContent || ''):(r.textContent || '')));
  const docText=rootTexts[0] || '';
  const docHasQrCanvasPre=qrCanvasPreRe.test(docText);
  let qrMessage=all('img[alt]').some(el=>qrRe.test((el.getAttribute('alt') || '').slice(0,350)) && visible(el));
  if(!qrMessage) {
    for(let i=0;i<roots.length;i++) {
      if(!qrPreRe.test(rootTexts[i])) continue;
      const found=Array.from(roots[i].querySelectorAll('h1,h2,h3,legend,[role=dialog],[role=alertdialog],p,div')).some(el=>
        el.childElementCount<=4 && qrRe.test((el.innerText || '').slice(0,350)) && visible(el));
      if(found) {qrMessage=true;break;}
    }
  }
  let qrCanvas=false;
  for(let i=0;i<roots.length;i++) {
    const r=roots[i];
    const hasPre=qrCanvasPreRe.test(rootTexts[i]) || (r!==document && (docHasQrCanvasPre || qrCanvasPreRe.test(r.host?.textContent || '')));
    if(!hasPre) continue;
    const found=Array.from(r.querySelectorAll('canvas,svg')).some(el=>{
      if(!visible(el)) return false;
      const rect=el.getBoundingClientRect();
      if(rect.width<64 || rect.height<64 || rect.width>420 || rect.height>420 || Math.abs(rect.width-rect.height)/Math.max(rect.width,rect.height)>0.25) return false;
      // Stay within an explicit login/dialog/form scope (crossing shadow boundaries to reach host/light-DOM login dialogs);
      // never climb to generic section/main on logged-in ERP pages.
      const scope=closestAcrossShadow(el,'dialog,[role=dialog],[role=alertdialog],form,[class*="login" i],[class*="signin" i],[class*="auth" i],[id*="login" i],[id*="signin" i]') || el.parentElement || el.getRootNode?.()?.host;
      const scopeText=(scope?.innerText || scope?.textContent || '').slice(0,400);
      if(qrCanvasRe.test(scopeText)) return true;
      if(r!==document && r.host) {
        const hostText=(r.host.innerText || r.host.textContent || '').slice(0,400);
        if(qrCanvasRe.test(hostText)) return true;
      }
      return false;
    });
    if(found) {qrCanvas=true;break;}
  }
  const isLoginLocation=href=>{
    if(opts && opts.isLoginUrl===true) return true;
    if(typeof globalThis.geminiOfficeIsLoginUrl==='function') {
      try {return !!globalThis.geminiOfficeIsLoginUrl(href);} catch {}
    }
    try {
      const url=new URL(href);
      const host=url.hostname.toLowerCase().replace(/\.$/,'');
      const idpHosts=['accounts.google.com','login.microsoftonline.com','login.live.com','appleid.apple.com','auth.openai.com'];
      if(idpHosts.some(h=>host===h || host.endsWith('.'+h))) return true;
      if(/^(?:sso|login|auth|passport|cas)\./i.test(host)) return true;
      const path=url.pathname;
      const hashPath=url.hash?url.hash.replace(/^#!?/,'').split('?')[0]:'';
      const loginPathRe=/(?:^|\/)(?:login|signin|sign-in|log-in|auth\/login|cas\/login|user\/signin|user\/login|account\/login|oauth2?\/authorize|sso(?:\/login)?|passport|session\/new)(?:\/|$)/i;
      if(loginPathRe.test(path) || (hashPath && loginPathRe.test(hashPath))) return true;
      const queryPathRe=/(?:^|\/)(?:oauth2?|auth|sso|cas)(?:\/|$)/i;
      if((queryPathRe.test(path) || (hashPath && queryPathRe.test(hashPath))) && /(?:redirect|return|continue|client_id|response_type)=/i.test(url.search || url.hash))
        return true;
    } catch {}
    return false;
  };
  const isLoginUrlHit=isLoginLocation(location.href);
  const loginRoute=isLoginUrlHit && all('button,input[type=submit],a,[role=button]').some(n=>
    visible(n) && /sign[ -]?in|log[ -]?in|sso|登录|登入|继续登录|下一步|继续|next|continue/i.test(n.innerText || n.value || n.getAttribute('aria-label') || ''));
  if(!fields.length){
    return {credentialFields:otpInputs.length>0,protectedForm:hasOtpFlow || qrMessage || qrCanvas || loginRoute,loginRoute};
  }
  const ordinaryInputs=all('textarea,select,input:not([type]),input[type=text],input[type=search],input[type=number],input[type=url]').filter(el=>{
    if(!visible(el) || el.disabled || el.readOnly || isCredentialInput(el) || otpInputs.includes(el)) return false;
    return !/user[ -]?name|e-?mail|account|phone|用户名|账号|邮箱|手机/i.test(fieldLabel(el));
  });
  const ordinary=ordinaryInputs.length>0;
  const loginActionCueRe=/sign[ -]?in|log[ -]?in|sign[ -]?up|reset password|verify identity|登录|登入|注册|重置密码|身份验证/i;
  const credentialStep=fields.some(el=>{
    // Non-password secrets (OTP / credit card cc-*), active focus, or explicit login URL always protect the surface.
    if(el.type!=='password' || isLoginUrlHit || el.getRootNode?.()?.activeElement===el) return true;
    const dlg=closestAcrossShadow(el,'dialog,[role=dialog],[role=alertdialog]');
    if(dlg) {
      const dlgOrdinary=Array.from(dlg.querySelectorAll('textarea,select,input:not([type]),input[type=text],input[type=search],input[type=number],input[type=url]')).some(n=>
        visible(n) && !n.disabled && !n.readOnly && !isCredentialInput(n) && !/user[ -]?name|e-?mail|account|phone|用户名|账号|邮箱|手机/i.test(fieldLabel(n)));
      const dlgLoginCue=Array.from(dlg.querySelectorAll('h1,h2,h3,legend,button,input[type=submit]')).some(n=>
        visible(n) && loginActionCueRe.test(n.innerText || n.value || n.getAttribute?.('aria-label') || ''));
      if(dlgLoginCue || !dlgOrdinary) return true;
    }
    const rootNode=el.getRootNode?.();
    const scope=el.form || closestAcrossShadow(el,'section,main') || (rootNode && rootNode!==document ? rootNode : document);
    const hasLoginAction=[...(scope.querySelectorAll?.('h1,h2,legend,button,input[type=submit],[role=button]') || [])].some(n=>
      visible(n) && loginActionCueRe.test(n.innerText || n.value || n.getAttribute?.('aria-label') || ''));
    if(hasLoginAction) return true;
    // Admin/backend settings pages commonly carry an optional/prefilled/new-password input alongside ordinary config
    // fields (e.g. SMTP host/port/webhook) with NO login URL and NO login submit cue: keep credentialFields=true
    // (masked in screenshots & blocked from interaction) without falsely triggering a needs_user_login wall!
    if(ordinary) {
      const scopeOrdinary=[...(scope.querySelectorAll?.('textarea,select,input:not([type]),input[type=text],input[type=search],input[type=number],input[type=url]') || [])].some(n=>
        visible(n) && !n.disabled && !n.readOnly && !isCredentialInput(n) && !/user[ -]?name|e-?mail|account|phone|用户名|账号|邮箱|手机/i.test(fieldLabel(n)));
      if(scopeOrdinary) return false;
    }
    if(el.required || el.value || /(?:current|new)-password/i.test(el.autocomplete)) return true;
    return false;
  });
  return {credentialFields:true,protectedForm:credentialStep || hasOtpFlow || qrMessage || qrCanvas || loginRoute || !ordinary,loginRoute};
};

// Both transports address an element within its observed tab. Describe the key
// once so Playwright and the daily tab send the same physical code and modifiers.
globalThis.geminiOfficeFieldKey=function fieldKey(value) {
  const parts=String(value).trim().split(/\s*\+\s*(?=.)/),raw=parts.pop();
  const aliases=new Map([['ctrl','Control'],['control','Control'],['alt','Alt'],['shift','Shift']]);
  const modifiers=parts.map(part=>aliases.get(part.toLowerCase()));
  if(modifiers.includes(undefined) || new Set(modifiers).size!==modifiers.length) throw Error('组合键修饰符无效');
  const navigation={Enter:13,Tab:9,Escape:27,Backspace:8,Delete:46,Insert:45,Home:36,End:35,PageUp:33,
    PageDown:34,ArrowLeft:37,ArrowUp:38,ArrowRight:39,ArrowDown:40,Space:32};
  const punctuation=[
    ['Backquote',192,'`','~'],['Minus',189,'-','_'],['Equal',187,'=','+'],['BracketLeft',219,'[','{'],
    ['BracketRight',221,']','}'],['Backslash',220,'\\','|'],['Semicolon',186,';',':'],['Quote',222,"'",'"'],
    ['Comma',188,',','<'],['Period',190,'.','>'],['Slash',191,'/','?']
  ];
  const keyName=({esc:'Escape',up:'ArrowUp',down:'ArrowDown',left:'ArrowLeft',right:'ArrowRight'})[raw.toLowerCase()] || raw;
  const named=Object.keys(navigation).find(name=>name.toLowerCase()===keyName.toLowerCase());
  const functionKey=/^f([1-9]|1[0-2])$/i.exec(raw);
  const shiftedDigits=')!@#$%^&*(';
  let code,vk,plain='',shifted='',label;
  if(named) {
    code=label=named;vk=navigation[named];
    plain=shifted=named==='Space'?' ':named==='Enter'?'\r':'';
  } else if(functionKey) {
    code=label='F'+functionKey[1];vk=111+Number(functionKey[1]);
  } else if(/^[a-z]$/i.test(raw)) {
    plain=raw.toLowerCase();shifted=raw.toUpperCase();code='Key'+shifted;vk=shifted.charCodeAt(0);
    if(!modifiers.length && raw===shifted) modifiers.push('Shift');
  } else {
    const digit=/^[0-9]$/.test(raw)?Number(raw):raw.length===1?shiftedDigits.indexOf(raw):-1;
    if(digit>=0) {plain=String(digit);shifted=shiftedDigits[digit];code='Digit'+plain;vk=48+digit;}
    else {
      const pair=punctuation.find(([, ,base,upper])=>raw===base || raw===upper);
      if(!pair) throw Error('无法识别网页按键 '+raw);
      [code,vk,plain,shifted]=pair;
    }
    if(raw===shifted && !modifiers.includes('Shift')) modifiers.push('Shift');
  }
  const character=modifiers.includes('Shift')?shifted:plain;
  const mask=(modifiers.includes('Alt')?1:0)|(modifiers.includes('Control')?2:0)|(modifiers.includes('Shift')?8:0);
  return {label:label || character,code,vk,modifiers:mask,chord:[...modifiers,code].join('+'),text:mask&3?'':character};
};
