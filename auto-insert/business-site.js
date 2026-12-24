const button=document.querySelector('button'), output=document.querySelector('output');
const isProgramPage=location.hash.startsWith('#program-');
const MODE_OPS={
  autonomous:'desktop_autonomous',
  full:'desktop_full',
  background:'desktop_parallel',
  readonly:'desktop_readonly'
};
const MODE_DESCS={
  autonomous:'自动执行已授权的操作，受限步骤不弹窗',
  full:'高风险操作先确认',
  background:'默认后台静默执行，涉及本机程序或前台切换需确认',
  readonly:'仅允许读取查看与核验，禁止一切写入与操作'
};
const RISK_META={
  finance:{label:'资金/转账风险',cls:'risk-finance'},
  destructive:{label:'高危系统操作',cls:'risk-destructive'},
  program:{label:'本机程序执行',cls:'risk-program'}
};
const PHASE_LABELS={
  done:'已完成',
  passed:'已完成',
  approved:'已批准',
  running:'运行中',
  working:'执行中',
  starting:'正在启动',
  pending:'等待确认',
  cancelled:'已取消',
  denied:'已拒绝',
  expired:'已过期',
  failed:'执行失败',
  needs_review:'待核对',
  not_found:'已结束或未找到'
};
const TERMINAL_STATUSES=new Set(['done','passed','cancelled','denied','expired','failed','not_found']);

function normalizeMode(raw) {
  if (raw==='trusted') return 'full';
  return Object.hasOwn(MODE_OPS,raw)?raw:'background';
}

async function callNative(message) {
  if (typeof chrome.runtime?.sendMessage==='function') {
    let reply=null;
    try {
      reply=await chrome.runtime.sendMessage({type:'gemini-office:native-proxy',request:message});
    } catch {reply=null;}
    if (reply && reply.proxied===true) {
      if (reply.ok===false && reply.proxyError) throw Error(reply.proxyError);
      return reply.result;
    }
  }
  return chrome.runtime.sendNativeMessage('com.gemini_office.folders',message);
}

if (isProgramPage) {
  document.body.classList.add('program-view');
  document.title='本机程序执行审核';
  const heading=document.querySelector('#panel-heading');
  if (heading) heading.textContent='本机程序执行审核';
  for (const sel of ['#site-controls','#sites-fieldset','#exports-fieldset']) {
    const node=document.querySelector(sel);
    if (node) node.hidden=true;
  }
}

if (!isProgramPage) (async()=>{
  const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
  const rawUrl=typeof tab?.url==='string'?tab.url.trim():'';
  let url=null;
  if (rawUrl) {
    try {url=new URL(rawUrl);} catch {url=null;}
  }
  if (!url) {
    button.hidden=true;
    output.textContent='当前标签页不是普通业务网页，请在目标业务网页上打开此面板，或在下方调整全局权限。';
    return;
  }
  if (url.protocol==='chrome-extension:' || url.protocol==='extension:') {
    button.hidden=true;
    output.textContent='请在目标业务网页上点击扩展图标授权单站，或在下方调整全局工作网站与电脑权限。';
    return;
  }
  if (url.protocol==='chrome:' || url.protocol==='edge:' || url.protocol==='about:' || url.protocol==='devtools:') {
    button.hidden=true;
    output.textContent='浏览器内置页面不支持网页办公联动，请切换到普通业务网页后再授权，或在下方调整全局权限。';
    return;
  }
  if (tab.incognito || !['http:','https:'].includes(url.protocol)) throw Error('请在普通业务网页上打开此面板');
  const prefix='business-site:', key=prefix+url.origin;
  const origins=[url.protocol+'//'+url.hostname+'/*'];
  document.querySelector('#site').textContent=url.origin;
  const stored=await chrome.storage.local.get([key,'office-all-sites']);
  let saved=stored[key];
  let allSitesEnabled=stored['office-all-sites']!==false;
  const hostPerm=await chrome.permissions.contains({origins}).catch(()=>false);
  let enabled=url.hostname!=='gemini.google.com' && hostPerm && saved!==false && (allSitesEnabled || saved===true);
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(url.href)));
  const hold='business-pending:'+[...new Uint8Array(hash)].map(b=>b.toString(16).padStart(2,'0')).join('');
  const pending=(await chrome.storage.local.get(hold))[hold];
  const section=document.querySelector('section');
  section.hidden=!pending;
  document.querySelector('#release').onclick=async()=>{
    if ((await chrome.storage.local.get(hold))[hold]===pending) await chrome.storage.local.remove(hold);
    section.hidden=true;
    output.textContent='已解除本页占用，原单据仍保留核对记录';
  };
  const work=document.querySelector('#work-tab');
  const attach=document.querySelector('#attach-work-tab');
  const dataButton=document.querySelector('#enable-work-data');
  if (dataButton) {
    dataButton.onclick=async event=>{
      if (!event.isTrusted || url.hostname==='gemini.google.com' || !enabled || (await chrome.tabs.get(tab.id)).url!==url.href) return;
      await chrome.storage.local.set({[key]:true});saved=true;show();
    };
  }
  attach.onclick=async e=>{
    if (!e.isTrusted || !enabled) return;
    try {
      const current=await chrome.tabs.get(tab.id);
      if (current.url!==url.href || current.incognito || url.hostname==='gemini.google.com') throw Error('页面已变化，请重新打开面板');
      await chrome.storage.session.set({['business-work-tab:'+tab.id]:url.origin});
      const [frame]=await chrome.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},func:()=>location.origin});
      if (frame?.documentId && frame.result===url.origin) await chrome.storage.local.set({['business-work-tab:'+tab.id]:{
        origin:url.origin,documentId:frame.documentId,url:url.href,title:current.title}});
      output.textContent='当前标签页已可在 Gemini 的工作页列表中使用。';
    } catch(error) {output.textContent=error.message;}
  };
  work.onclick=async()=>{
    work.disabled=true;
    try {
      const tabs=(await chrome.tabs.query({})).filter(t=>!t.incognito && t.url===url.href);
      const marks=await chrome.storage.session.get(tabs.map(t=>'business-work-tab:'+t.id));
      const existing=tabs.find(t=>marks['business-work-tab:'+t.id]===url.origin);
      if (existing) {output.textContent='已有 Gemini 工作页 #'+existing.id+'，使用时请让它保持在后台。';return;}
      const win=chrome.windows?.get?await chrome.windows.get(tab.windowId).catch(()=>null):null;
      const createOpts={url:url.href,active:false,...(!win || win.type==='normal'?{windowId:tab.windowId}:{})};
      const target=await chrome.tabs.create(createOpts);
      await chrome.storage.session.set({['business-work-tab:'+target.id]:url.origin});
      output.textContent='Gemini 工作页 #'+target.id+' 已在后台打开。';
    } catch (e) {output.textContent=e.message;} finally {work.disabled=false;}
  };
  function show() {
    const controlPage=url.hostname==='gemini.google.com';
    button.hidden=controlPage;button.disabled=controlPage;button.textContent=enabled?'停用本站':'启用本站';
    work.hidden=!enabled || controlPage;attach.hidden=!enabled || controlPage;
    // All non-blocklisted sites have report/export observation enabled automatically (opt-out model).
    if (dataButton) dataButton.hidden=true;
    if (!controlPage && !output.textContent) {
      output.textContent=enabled?'本站已自动启用（可点击停用加入排除名单）':'本站已停用';
    }
  }
  show();
  button.onclick=async()=>{
    button.disabled=true;
    try {
      if (enabled) {
        // Store opt-out blocklist flag in chrome.storage.local; never call chrome.permissions.remove on required host_permissions.
        await chrome.storage.local.set({[key]:false});
        saved=false;enabled=false;
      } else {
        const hasPerm=await chrome.permissions.contains({origins}).catch(()=>false);
        if (!hasPerm && !(await chrome.permissions.request({origins}).catch(()=>false))) throw Error('本站尚未获得浏览器授权');
        await chrome.storage.local.set({[key]:true});
        await chrome.runtime.sendMessage({type:'gemini-office:site-enabled'}).catch(()=>{});
        saved=true;enabled=true;
      }
      output.textContent=enabled?'本站已启用':'本站已停用（已加入排除名单）';
    } catch (e) {output.textContent=e.message;} finally {show();}
  };
})().catch(e=>{output.textContent=e.message;button.hidden=true;});

// Permission changes originate in the extension's own controls.
(async()=>{
  const mode=document.querySelector('#office-mode'), status=document.querySelector('#desktop-state');
  const desc=document.querySelector('#desktop-mode-desc');
  if(desc)for(const opt of mode.options){
    const name=document.createElement('dt'),detail=document.createElement('dd');
    name.textContent=opt.textContent;detail.textContent=MODE_DESCS[opt.value];
    desc.append(name,detail);
  }
  const access=async(operation)=>{
    const info=await callNative({operation});
    if (!info?.ok) throw Error(info?.error || '本机权限未就绪');
    const resolved=normalizeMode(info.access_mode);
    mode.value=resolved;
    document.querySelector('#desktop-resume').hidden=!info.desktop_stopped;
    status.textContent=info.desktop_stopped?'已由组合键停止桌面操作':'';
    if (operation!=='desktop_status') {
      try {
        const tabs=await chrome.tabs?.query?.({url:'https://gemini.google.com/*'});
        if (Array.isArray(tabs)) {
          for (const t of tabs) {
            if (Number.isInteger(t.id)) {
              chrome.tabs.sendMessage(t.id,{type:'gemini-office:mode-changed',status:info}).catch(()=>{});
            }
          }
        }
      } catch {}
    }
  };
  mode.onchange=e=>{
    if (!e.isTrusted) return;
    const op=MODE_OPS[mode.value];
    if (op) access(op).catch(x=>status.textContent=x.message);
  };
  document.querySelector('#desktop-action').onclick=e=>{if(e.isTrusted) access(mode.value==='readonly'?'desktop_readonly':'desktop_parallel').catch(x=>status.textContent=x.message);};
  document.querySelector('#desktop-resume').onclick=e=>{if(e.isTrusted) access('desktop_resume').catch(x=>status.textContent=x.message);};
  const all=document.querySelector('#all-sites'), origins=['http://*/*','https://*/*'];
  const isAllSitesActive=async()=>{
    const stored=await chrome.storage.local.get('office-all-sites');
    if (stored['office-all-sites']===false) return false;
    return chrome.permissions.contains({origins}).catch(()=>false);
  };
  const render=async()=>{
    if (!all) return;
    all.textContent=(await isAllSitesActive())?'停用默认全站访问':'启用默认全站访问';
  };
  if (all) {
    all.onclick=async e=>{
      if (!e.isTrusted) return;
      const enabled=await isAllSitesActive();
      // Never call chrome.permissions.remove on required host_permissions; persist opt-out flag instead.
      if (enabled) {
        await chrome.storage.local.set({'office-all-sites':false});
        if (output) output.textContent='已停用默认全站访问（仅手动启用的站点可用）';
      } else {
        const hasPerm=await chrome.permissions.contains({origins}).catch(()=>false);
        if (!hasPerm && !(await chrome.permissions.request({origins}).catch(()=>false))) {
          if (output) output.textContent='请在当前浏览器的扩展详情中允许站点访问，再继续原任务。';
          return;
        }
        await chrome.storage.local.set({'office-all-sites':true});
        await chrome.runtime.sendMessage({type:'gemini-office:site-enabled'}).catch(()=>{});
        if (output) output.textContent='已启用默认全站访问（可在各站点面板单独停用）';
      }
      await render();
    };
  }
  if (!isProgramPage) await render();
  await access('desktop_status');
})().catch(err=>document.querySelector('#desktop-state').textContent=err.message);

if (!isProgramPage) (async()=>{
  const btn=document.querySelector('#track-exports'), grant={permissions:['downloads']};
  if (!btn) return;
  const isTracking=async()=>{
    const stored=await chrome.storage.local.get('office-track-exports');
    if (stored['office-track-exports']===false) return false;
    return chrome.permissions.contains(grant).catch(()=>false);
  };
  const refresh=async()=>{btn.textContent=(await isTracking())?'关闭工作页导出跟踪':'开启工作页导出跟踪';};
  btn.onclick=async event=>{
    if(!event.isTrusted) return;
    // downloads is a required manifest permission; store opt-out preference in chrome.storage.local.
    if(await isTracking()) {
      await chrome.storage.local.set({'office-track-exports':false});
      if (output) output.textContent='已暂停工作页导出跟踪';
    } else {
      const hasPerm=await chrome.permissions.contains(grant).catch(()=>false);
      if (!hasPerm) {
        if (output) output.textContent='当前浏览器未授予下载权限，请核对扩展安装状态。';
        return;
      }
      await chrome.storage.local.set({'office-track-exports':true});
      if (output) output.textContent='已开启工作页导出跟踪';
    }
    await refresh();
  };
  await refresh();
})().catch(e=>{if(output)output.textContent=e.message;});

if (!isProgramPage) (async()=>{
  const host=document.querySelector('#office-approvals');
  const approvals=await chrome.storage.session.get(null);
  for(const [key,item] of Object.entries(approvals)) {
    if(!key.startsWith('office-browser-approval:') || item.approved || item.financial) continue;
    const panel=document.createElement('fieldset'),label=document.createElement('legend'),btn=document.createElement('button');
    label.textContent=item.origin+' · '+(item.summary || item.label);panel.append(label);
    let input;
    if(item.artifact) {
      const file=document.createElement('p');file.textContent=item.artifact.filename+' · '+item.artifact.bytes+' 字节 · SHA-256 '+item.artifact.sha256;
      panel.append(file);
    } else if(item.upload) {input=document.createElement('input');input.type='file';panel.append(input);}
    btn.textContent=item.upload?'授权上传选定文件':'确认本次操作';panel.append(btn);host.append(panel);
    btn.onclick=async event=>{
      if(!event.isTrusted) return;
      const original=(await chrome.storage.session.get(key))[key];
      if(original?.signature!==item.signature || original.label!==item.label || original.origin!==item.origin ||
          original.reviewKey!==item.reviewKey) {btn.textContent='内容已变化，请重开面板核对';return;}
      let file;
      if(input) {
        const chosen=input.files?.[0];
        if(!chosen || chosen.size>4*1024*1024) {btn.textContent='请选择 4 MiB 以内的文件';return;}
        if(globalThis.geminiOfficeSensitiveAttachment(chosen.name)) {btn.textContent='禁止上传凭据或密钥附件';return;}
        const reader=new FileReader();
        const data=await new Promise((resolve,reject)=>{reader.onload=()=>resolve(reader.result.split(',')[1]);reader.onerror=reject;reader.readAsDataURL(chosen);});
        file={name:chosen.name,mime:chosen.type,data};
      }
      try {
        // Evict stale already-approved/expired upload grants before writing a multi-MB payload.
        const allSess=await chrome.storage.session.get(null);
        const stale=Object.entries(allSess)
          .filter(([k,v])=>k!==key && k.startsWith('office-browser-approval:') && (v?.until && v.until<Date.now()))
          .map(([k])=>k);
        if (stale.length) await chrome.storage.session.remove(stale);
        await chrome.storage.session.set({[key]:{...item,approved:true,...(file?{file}:{})}});
        label.textContent='已确认，可用原操作编号继续';btn.disabled=true;
      } catch (err) {
        btn.textContent=/quota/i.test(String(err?.message))?'临时存储空间不足，请先关闭其他待确认上传后重试':(err?.message || '确认失败');
      }
    };
  }
})().catch(e=>document.querySelector('#office-approvals').textContent=e.message);

function extractRiskKind(request,spec) {
  const raw=String(request?.risk_kind || request?.risk_level || spec?.risk_kind || spec?.risk_level || '').toLowerCase();
  if (raw==='finance' || raw==='financial' || spec?.financial) return 'finance';
  if (raw==='destructive' || spec?.destructive) return 'destructive';
  return 'program';
}
function extractSummary(request,spec) {
  const direct=request?.reason_summary || request?.summary || request?.intent ||
    spec?.reason_summary || spec?.summary || spec?.intent || '';
  if (typeof direct==='string' && direct.trim()) return direct.trim();
  if (spec?.tool==='exec_pty') return '请求在终端中执行以下本机命令';
  if (spec?.script) return '请求执行以下本机脚本';
  if (Array.isArray(spec?.argv) && spec.argv.length) return '请求执行以下命令行程序';
  return '请求执行本机程序';
}
function extractCommandPreview(request,spec) {
  const direct=request?.command_preview || spec?.command_preview;
  if (typeof direct==='string' && direct.trim()) return direct;
  if (typeof spec?.command==='string' && spec.command.trim()) return spec.command;
  if (typeof spec?.script==='string' && spec.script.trim()) return spec.script;
  if (Array.isArray(spec?.argv) && spec.argv.length) {
    return spec.argv.map(arg=>{
      const s=String(arg);
      return /\s/.test(s)?JSON.stringify(s):s;
    }).join(' ');
  }
  return '';
}
function describeRuntime(spec) {
  if (spec?.tool==='exec_pty') return '交互终端 (PTY)';
  if (spec?.language) return String(spec.language);
  if (spec?.script) return 'Python 脚本';
  if (Array.isArray(spec?.argv)) return '本机命令行';
  return '';
}
function formatPhase(phase) {
  const key=String(phase || '').toLowerCase();
  return PHASE_LABELS[key] || (phase ? String(phase) : '已提交');
}

(async()=>{
  const root=document.querySelector('#office-approvals');
  const id=location.hash.match(/^#program-([0-9a-f]{64})$/)?.[1];
  const native=message=>callNative(message);
  let list=null, loadError='';
  try {
    list=await native(id?{operation:'program_review',approval_id:id}:{operation:'program_reviews'});
  } catch (err) {
    loadError=err?.message || '无法读取本机程序审批记录';
  }
  const requests=Array.isArray(list?.requests)?list.requests:[];
  let pageUnloaded=false;
  window.addEventListener('pagehide',()=>{pageUnloaded=true;});

  async function pollApprovalStatus(requestId,runId,statusNode,btn) {
    for (let attempt=0;attempt<16 && !pageUnloaded;attempt++) {
      await new Promise(r=>setTimeout(r,1500));
      if (pageUnloaded) return;
      try {
        const res=await native({operation:'program_approval_status',approval_id:requestId,request_id:requestId,run_id:runId || ''});
        if (!res?.ok) continue;
        const st=String(res.status || res.phase || '').toLowerCase();
        if (!st) continue;
        const label=formatPhase(st);
        statusNode.textContent='当前状态：'+label;
        if (st==='done' || st==='passed') {
          btn.textContent='已批准 · '+label;
          return;
        }
        if (TERMINAL_STATUSES.has(st)) {
          btn.textContent='状态：'+label;
          return;
        }
        btn.textContent='已批准 · '+label;
      } catch {
        return;
      }
    }
  }

  for (const request of requests) {
    const spec=request?.spec || {};
    const panel=document.createElement('details');
    panel.className='program-card';
    if (request?.id) panel.id='program-'+request.id;
    const title=document.createElement('summary');
    const riskKind=extractRiskKind(request,spec);
    const risk=RISK_META[riskKind] || RISK_META.program;
    const badge=document.createElement('span');
    badge.className='risk-badge '+risk.cls;
    badge.textContent=risk.label;
    const titleText=document.createElement('span');
    titleText.className='program-summary-title';
    titleText.textContent='审核本机程序'+(spec.run_id?' · '+spec.run_id:'');
    title.append(badge,titleText);
    panel.append(title);

    const reason=document.createElement('p');
    reason.className='program-reason';
    reason.textContent=extractSummary(request,spec);
    panel.append(reason);

    const metaRows=[];
    const runtimeLabel=describeRuntime(spec);
    if (runtimeLabel) metaRows.push(['执行方式',runtimeLabel]);
    if (spec.project) metaRows.push(['所属项目',String(spec.project)]);
    if (spec.directory || spec.cwd) metaRows.push(['工作目录',String(spec.directory || spec.cwd)]);
    if (Array.isArray(spec.inputs) && spec.inputs.length) metaRows.push(['输入路径',spec.inputs.join('、')]);
    if (spec.output_path) metaRows.push(['输出路径',String(spec.output_path)]);
    else if (Array.isArray(spec.outputs) && spec.outputs.length) metaRows.push(['输出声明',spec.outputs.join('、')]);
    if (metaRows.length) {
      const dl=document.createElement('dl');
      dl.className='program-meta';
      for (const [k,v] of metaRows) {
        const dt=document.createElement('dt');dt.textContent=k;
        const dd=document.createElement('dd');dd.textContent=v;
        dl.append(dt,dd);
      }
      panel.append(dl);
    }

    const previewText=extractCommandPreview(request,spec);
    if (previewText) {
      const previewLabel=document.createElement('div');
      previewLabel.className='program-preview-label';
      previewLabel.textContent=spec.script?'脚本内容预览':'命令内容预览';
      const preview=document.createElement('pre');
      preview.className='program-preview';
      preview.textContent=previewText;
      panel.append(previewLabel,preview);
    }

    const rawDetails=document.createElement('details');
    rawDetails.className='program-raw';
    const rawSummary=document.createElement('summary');
    rawSummary.textContent='查看原始技术参数 (JSON)';
    const rawPre=document.createElement('pre');
    rawPre.textContent=JSON.stringify(spec,null,2);
    rawDetails.append(rawSummary,rawPre);
    panel.append(rawDetails);

    const remember=document.createElement('input');remember.type='checkbox';
    const trust=document.createElement('input');trust.type='checkbox';
    const checks=document.createElement('div');checks.className='program-checks';
    if (list?.can_remember && spec.script && !spec.interactive && !spec.overwrite) {
      const label=document.createElement('label');label.append(remember,'在此项目记住相同脚本、输入路径和输出声明');
      checks.append(label);
    }
    if (list?.can_trust_project && spec.project) {
      const label=document.createElement('label');
      label.append(trust,'信任项目 '+spec.project+' 的新脚本及开发命令。桌面全权或全自动时以当前 Windows 用户运行，可访问该用户的文件。');
      checks.append(label);
    }
    if (checks.childElementCount) panel.append(checks);

    const actionsRow=document.createElement('div');actionsRow.className='program-actions';
    const btn=document.createElement('button');
    btn.type='button';btn.className='program-approve-btn';
    const initialStatus=String(request.status || '').toLowerCase();
    const alreadyApproved=!!request.approved || ['approved','done','passed'].includes(initialStatus);
    btn.textContent=alreadyApproved?'已批准'+(initialStatus && initialStatus!=='approved'?' · '+formatPhase(initialStatus):''):'同意执行此版本';
    btn.disabled=alreadyApproved;
    const statusNode=document.createElement('span');
    statusNode.className='program-status';
    statusNode.setAttribute('role','status');
    if (alreadyApproved) statusNode.textContent='此审批已确认，可返回原 Gemini 对话查看进展。';
    actionsRow.append(btn,statusNode);
    panel.append(actionsRow);
    root.append(panel);
    if (id) {panel.open=true;panel.scrollIntoView?.();}

    btn.onclick=async e=>{
      if(!e.isTrusted || !panel.open) return;
      btn.disabled=true;
      btn.textContent='正在提交批准…';
      statusNode.textContent='';
      try {
        const answer=await chrome.runtime.sendMessage({type:'gemini-office:approve-program',id:request.id,
          remember:remember.checked,trust_project:trust.checked});
        if (!answer?.ok) throw Error(answer?.error || '确认失败');
        const resume=answer.resume;
        const phase=String(resume?.phase || resume?.status || '').toLowerCase();
        const phaseText=formatPhase(phase);
        if (resume?.ok || ['done','passed','approved','running','working','starting'].includes(phase)) {
          btn.textContent='已批准 · '+phaseText;
          statusNode.textContent=TERMINAL_STATUSES.has(phase)
            ? '执行已结束，可返回原 Gemini 对话继续。'
            : '已通知原任务继续执行，正在同步状态…';
          if (phase && !TERMINAL_STATUSES.has(phase)) {
            void pollApprovalStatus(request.id,spec.run_id,statusNode,btn);
          }
        } else {
          btn.textContent='已批准 · '+(resume?.error || phaseText || '请查看原任务状态');
          statusNode.textContent='审批已记录，请返回原对话核对状态。';
        }
      } catch (error) {
        btn.textContent='重试：同意执行此版本';
        statusNode.textContent=error?.message || '确认失败';
        btn.disabled=false;
      }
    };
  }

  if (isProgramPage && !requests.length) {
    const empty=document.createElement('div');
    empty.className='program-empty';
    if (id) {
      let fallbackText=loadError || '该本机程序审批已处理或已过期，请返回原 Gemini 对话查看任务状态。';
      try {
        const st=await native({operation:'program_approval_status',approval_id:id,request_id:id});
        if (st?.ok && st.status) {
          const statusLabel=formatPhase(st.status);
          const extra=st.reason_summary?'（'+st.reason_summary+'）':'';
          fallbackText='审批状态：'+statusLabel+extra+'。可返回原 Gemini 对话查看最新结果。';
        }
      } catch {}
      empty.textContent=fallbackText;
    } else {
      empty.textContent=loadError || '当前没有待审核的本机程序。';
    }
    root.append(empty);
  }

  for (const grant of list?.remembered || []) {
    const row=document.createElement('div');row.className='grant-row';
    const label=document.createElement('span');label.textContent='已记住脚本 · '+grant.name;
    const btn=document.createElement('button');btn.type='button';
    btn.textContent='取消记住';
    btn.onclick=async e=>{if(e.isTrusted && (await native({operation:'forget_program',approval_id:grant.id}))?.ok) row.remove();};
    row.append(label,btn);root.append(row);
  }
  for (const project of list?.trusted_projects || []) {
    const row=document.createElement('div');row.className='grant-row';
    const label=document.createElement('span');label.textContent='已信任项目 · '+project.path;
    const btn=document.createElement('button');btn.type='button';
    btn.textContent='撤销项目信任';
    btn.onclick=async e=>{if(e.isTrusted && (await native({operation:'untrust_project',approval_id:project.id}))?.ok) row.remove();};
    row.append(label,btn);root.append(row);
  }
})().catch(()=>{});
