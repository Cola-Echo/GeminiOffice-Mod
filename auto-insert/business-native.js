// Read-only projections and MV3 chrome.scripting interactions for record, draft and browse contracts.
// Zero debugger/CDP dependency (Contract 1 compliant).
function businessProjection(task) {
  try {
    const document=globalThis.document;
    const visible = el => el.checkVisibility({checkOpacity:true, checkVisibilityCSS:true}) && !el.closest('[hidden],[inert],[aria-hidden="true"]');
    const words = el => el.innerText.trim().replace(/\s+/g,' ');
    const only = (items, label) => {
      if (items.length !== 1) throw Error(label+'匹配 '+items.length+' 项');
      return items[0];
    };
    const selector = css => only([...document.querySelectorAll(css)].filter(visible),css);
    const applyAct = (el, act) => {
      if (!act) return el;
      if (!el || el.nodeType !== 1) return {ok:false,found:false};
      if (act.action === 'click') {
        try { el.scrollIntoView?.({block:'center',inline:'center'}); } catch {}
        try { el.focus?.(); } catch {}
        const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : {left:0,top:0,width:0,height:0};
        const cx = Math.round(rect.left + rect.width / 2);
        const cy = Math.round(rect.top + rect.height / 2);
        const common = {bubbles:true,cancelable:true,composed:true,view:globalThis.window,clientX:cx,clientY:cy,button:0,buttons:1};
        try {
          if (typeof PointerEvent === 'function') el.dispatchEvent(new PointerEvent('pointerdown', {...common,pointerId:1,pointerType:'mouse',isPrimary:true}));
          el.dispatchEvent(new MouseEvent('mousedown', common));
          if (typeof PointerEvent === 'function') el.dispatchEvent(new PointerEvent('pointerup', {...common,buttons:0,pointerId:1,pointerType:'mouse',isPrimary:true}));
          el.dispatchEvent(new MouseEvent('mouseup', {...common,buttons:0}));
        } catch {}
        el.click();
        return {ok:true,found:true,dispatched:true};
      }
      if (act.action === 'select') {
        if (el.tagName !== 'SELECT') throw Error('控件不是下拉选择框');
        const targetVal = String(act.value ?? '');
        const opt = [...el.options].find(o => o.value === targetVal || o.textContent.trim() === targetVal);
        if (!opt) throw Error('未找到匹配的下拉选项：'+targetVal);
        el.focus?.();
        el.value = opt.value;
        el.dispatchEvent(new Event('input', {bubbles:true,composed:true}));
        el.dispatchEvent(new Event('change', {bubbles:true,composed:true}));
        return {ok:true,found:true,dispatched:true};
      }
      if (act.action === 'fill') {
        const val = String(act.value ?? '');
        el.focus?.();
        const proto = el.tagName === 'TEXTAREA'
          ? globalThis.HTMLTextAreaElement?.prototype
          : globalThis.HTMLInputElement?.prototype;
        const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
        if (setter) setter.call(el, val);
        else el.value = val;
        el.dispatchEvent(new Event('input', {bubbles:true,composed:true}));
        el.dispatchEvent(new Event('change', {bubbles:true,composed:true}));
        return {ok:true,found:true,dispatched:true};
      }
      throw Error('不支持的业务控件操作：'+String(act.action));
    };
    // Queue the next read in the target document behind validation scheduled by a field edit.
    if (task.lookup==='settle') return new Promise(resolve=>setTimeout(()=>resolve(true),80));
    if (task.lookup==='receipt_watch') {
      const watches=globalThis.goBusinessReceiptWatches ||= new Map();
      const key=task.watchId;
      const prior=watches.get(key);
      if (task.watchAction==='read') return prior?.published;
      if (task.watchAction==='stop') {
        if (prior?.timer) clearTimeout(prior.timer);
        prior?.observer?.disconnect();
        watches.delete(key);
        return;
      }
      if (prior) {
        if (prior.timer) clearTimeout(prior.timer);
        prior.observer?.disconnect();
        watches.delete(key);
      }
      const text=node=>(node?.textContent || '').trim().replace(/\s+/g,' ');
      const sample={published:null,observer:null,timer:null};
      const cleanup=()=>{
        if (sample.timer) {clearTimeout(sample.timer);sample.timer=null;}
        try {sample.observer?.disconnect();} catch {}
        if (watches.get(key)===sample) watches.delete(key);
      };
      sample.observer=new MutationObserver(records=>{
        const region=document.querySelector(task.review.result_selector);
        if(!region) return;
        let relevant=null;
        for(const r of records) {
          if(region.contains(r.target) || [...r.addedNodes].some(n=>n?.contains?.(region))) {
            if(!relevant) relevant=[];
            relevant.push(r);
          }
        }
        if(!relevant) return;
        const rendered=words(region);
        for(const r of relevant) {
          if(!rendered.startsWith(task.review.success_text) || r.type==='characterData' && r.oldValue===task.before ||
              [...r.removedNodes].some(n=>text(n)===task.before) && [...r.addedNodes].some(n=>text(n)===rendered)) sample.published=rendered;
        }
      });
      sample.observer.observe(document.documentElement,{childList:true,subtree:true,characterData:true,characterDataOldValue:true});
      // Self-expiring safety timeout prevents leaked document observers if SW/CDP disconnects before stop.
      sample.timer=setTimeout(cleanup,60000);
      watches.set(key,sample);return;
    }
    if (task.op === 'record') {
      const keys=task.values || [task.value];
      if (!Array.isArray(keys) || keys.length<1 || keys.length>12) throw Error('一次读取 1–12 个编号');
      const requested=new Set(keys);
      const tables = [];
      for (const table of document.querySelectorAll('table')) {
        if (!visible(table)) continue;
        const component=table.closest('.el-table,.ant-table');
        const title = (table.caption && words(table.caption)) || table.getAttribute('aria-label') || component?.getAttribute('aria-label') || '';
        if (task.table && title !== task.table) continue;
        const head = [...table.rows].find(visible);
        if (!head) continue;
        const columns = [...head.cells];
        const visibleColumns = columns.map((cell,i)=>visible(cell)?i:-1).filter(i=>i>=0);
        const headers = visibleColumns.map(i=>words(columns[i]));
        const keyColumn=headers.indexOf(task.key);
        if (keyColumn===-1) continue;
        if (columns.length>64 || (table.tHead && [...table.tHead.rows].filter(visible).length>1) ||
            headers.some(h=>!h || h.length>128) || new Set(headers).size!==headers.length ||
            columns.some(c=>c.colSpan!==1 || c.rowSpan!==1 || c.querySelector('table')))
          throw Error('需要唯一、可核对的单行表头');
        let bodyTable=table;
        if (component && table.closest('.el-table__header-wrapper,.ant-table-header')) {
          const bodyTables=[...component.querySelectorAll('.el-table__body-wrapper table,.ant-table-body table')]
            .filter(t=>visible(t) && t.closest('.el-table,.ant-table')===component && !t.parentElement.closest('table'));
          bodyTable=only(bodyTables,'同一组件的表体');
        }
        if (bodyTable.rows.length>15001) throw Error('页面超出扫描范围');
        const visibleSet=new Set(visibleColumns);
        const hits = new Map();
        for (const row of bodyTable.rows) {
          if (row===head || !visible(row) || row.closest('tfoot')) continue;
          const cells = [...row.cells];
          if (cells.length!==columns.length || cells.some((c,i)=>visible(c)!==visibleSet.has(i) ||
              c.colSpan!==1 || c.rowSpan!==1 || c.querySelector('table')))
            throw Error('表头和数据列无法逐列核对，请检查隐藏、合并或嵌套单元格');
          const key=words(cells[visibleColumns[keyColumn]]);
          if (!requested.has(key)) continue;
          if (hits.has(key)) {hits.get(key).count++;continue;}
          const values = visibleColumns.map(i=>words(cells[i]));
          if (values.some(v => v.length > 4096)) throw Error('来源字段太长');
          hits.set(key,{count:1,row:row.rowIndex+(bodyTable===table?1:2),values:Object.fromEntries(headers.map((h,j)=>[h,values[j]]))});
        }
        tables.push({table:title,hits});
      }
      // ARIA grid/treegrid/table fallback for modern non-<table> data grids (MUI, AG-Grid, Radix, etc.).
      for (const grid of document.querySelectorAll('[role=grid],[role=treegrid],[role=table]')) {
        if (grid.tagName==='TABLE' || !visible(grid) || grid.querySelector('table')) continue;
        const title = grid.getAttribute('aria-label') ||
          grid.getAttribute('aria-labelledby')?.split(/\s+/).map(id=>document.getElementById(id)?.textContent?.trim()).filter(Boolean).join(' ') || '';
        if (task.table && title !== task.table) continue;
        const ownRows=[...grid.querySelectorAll('[role=row]')].filter(r=>visible(r) && r.closest('[role=grid],[role=treegrid],[role=table]')===grid);
        if (!ownRows.length) continue;
        const headerRows=ownRows.filter(r=>r.querySelector('[role=columnheader]'));
        const head=headerRows[0] || ownRows[0];
        const cellSelector='[role=columnheader],[role=rowheader],[role=gridcell],[role=cell]';
        const columns=[...head.querySelectorAll(cellSelector)].filter(c=>c.closest('[role=row]')===head);
        const visibleColumns=columns.map((c,i)=>visible(c)?i:-1).filter(i=>i>=0);
        const headers=visibleColumns.map(i=>words(columns[i]));
        const keyColumn=headers.indexOf(task.key);
        if (keyColumn===-1) continue;
        if (columns.length>64 || headerRows.length>1 ||
            headers.some(h=>!h || h.length>128) || new Set(headers).size!==headers.length ||
            columns.some(c=>(Number(c.getAttribute('aria-colspan'))||1)!==1 || (Number(c.getAttribute('aria-rowspan'))||1)!==1 || c.querySelector('table,[role=grid],[role=treegrid],[role=table]')))
          throw Error('需要唯一、可核对的单行表头');
        if (ownRows.length>15001) throw Error('页面超出扫描范围');
        const visibleSet=new Set(visibleColumns);
        const hits=new Map();
        let rowIdx=0;
        for (const row of ownRows) {
          rowIdx++;
          if (row===head) continue;
          const cells=[...row.querySelectorAll(cellSelector)].filter(c=>c.closest('[role=row]')===row);
          if (cells.length!==columns.length || cells.some((c,i)=>visible(c)!==visibleSet.has(i) ||
              (Number(c.getAttribute('aria-colspan'))||1)!==1 || (Number(c.getAttribute('aria-rowspan'))||1)!==1 || c.querySelector('table,[role=grid],[role=treegrid],[role=table]')))
            throw Error('表头和数据列无法逐列核对，请检查隐藏、合并或嵌套单元格');
          const key=words(cells[visibleColumns[keyColumn]]);
          if (!requested.has(key)) continue;
          if (hits.has(key)) {hits.get(key).count++;continue;}
          const values=visibleColumns.map(i=>words(cells[i]));
          if (values.some(v=>v.length>4096)) throw Error('来源字段太长');
          hits.set(key,{count:1,row:Number(row.getAttribute('aria-rowindex')) || rowIdx,values:Object.fromEntries(headers.map((h,j)=>[h,values[j]]))});
        }
        tables.push({table:title,hits});
      }
      const found = only(tables,'包含编号列的表格');
      const records=keys.map(key=>{
        const hit=found.hits.get(key);
        if (hit?.count===1) return {ok:true,key,row:hit.row,values:hit.values};
        return {ok:false,key,status:'needs_review',reason:'当前表中的编号匹配 '+(hit?.count || 0)+' 项'};
      });
      const page={ok:true,url:location.href,table:found.table,scope:'rendered_table'};
      return task.values ? {...page,records} : {...page,...records[0]};
    }
    const formScope=()=>{
      if (!task.form_title) return document;
      const forms=[...document.querySelectorAll('form,[role=form]')].filter(el=>{
        if (!visible(el)) return false;
        const byId=el.getAttribute('aria-labelledby')?.split(/\s+/).map(id=>document.getElementById(id)?.textContent.trim()).join(' ');
        const headings=[...el.querySelectorAll('legend,h1,h2,h3,h4,[role=heading]')].filter(h=>visible(h) && h.closest('form,[role=form]')===el);
        return [el.getAttribute('aria-label'),byId,...headings.map(words)].includes(task.form_title);
      });
      return only(forms,task.form_title);
    };
    const field = item => {
      let control;
      const root=formScope();
      if (item.label) {
        const matches = [...root.querySelectorAll('input,select,textarea,[role=combobox],[aria-haspopup=listbox],.ant-select[aria-label],.el-select[aria-label]')].filter(el => visible(el) &&
          (el.getAttribute('aria-label') === item.label || el.getAttribute('aria-labelledby')?.split(/\s+/).map(id=>document.getElementById(id)?.textContent.trim()).join(' ')===item.label || [...el.labels || []].some(l => {
            const copy=l.cloneNode(true);
            copy.querySelectorAll('input,select,textarea').forEach(child=>child.remove());
            return copy.textContent.trim() === item.label;
          })));
        control = only([...new Set(matches.map(el=>el.closest('.ant-select,.el-select') || el))],item.label);
      } else control = only([...root.querySelectorAll(item.selector)].filter(visible),item.selector);
      if (task.form_title && control.closest('form,[role=form]')!==root) throw Error('字段属于不同业务表单');
      if (control.matches('.el-select,.ant-select,[role=combobox],[aria-haspopup=listbox]') && !control.matches('select') && !control.closest('[aria-disabled=true],.is-disabled,.ant-select-disabled,:disabled')) return control;
      if (!control.matches('textarea,select:not([multiple]),input') || control.matches(':disabled,[readonly]') ||
        (control.tagName === 'INPUT' && !['text','number','email','tel','search','url','date'].includes(control.type)))
        throw Error('字段不是可写的普通表单控件');
      return control;
    };
    const custom=el=>el.matches('.el-select,.ant-select,[role=combobox],[aria-haspopup=listbox]') && el.tagName!=='SELECT';
    const valueOf=el=>{
      if(!custom(el)) return el.value;
      const selected=el.querySelector('.ant-select-selection-item,.el-select__selected-item:not(.is-transparent),[data-selected=true]')?.textContent?.trim();
      if(selected) return selected;
      const valueText=el.getAttribute('aria-valuetext');
      if(valueText) return valueText;
      if(typeof el.value==='string' && el.tagName==='INPUT') return el.value;
      const activeId=el.getAttribute('aria-activedescendant');
      if(activeId) {
        const activeEl=document.getElementById(activeId);
        if(activeEl) return words(activeEl);
      }
      if(!el.matches('.ant-select,.el-select') && el.matches('button,[aria-haspopup=listbox],[role=combobox]')) return words(el);
      return el.value || '';
    };
    if(task.lookup==='field') {
      const el=field(task.item);
      if(task.info) return {actual:valueOf(el),custom:custom(el),select:el.tagName==='SELECT'};
      const target=custom(el)?(el.matches('[role=combobox],[aria-haspopup=listbox]')?el:el.querySelector('[role=combobox],[aria-haspopup=listbox]') || el):el;
      return applyAct(target,task._act);
    }
    if(task.lookup==='option') {
      const container=field(task.item), combo=container.matches('[role=combobox],[aria-haspopup=listbox]')?container:container.querySelector('[role=combobox],[aria-haspopup=listbox]') || container;
      const owns=combo.getAttribute('aria-controls') || combo.getAttribute('aria-owns'), list=owns && document.getElementById(owns);
      const roots=list?[list.closest('[role=listbox],[role=menu],.el-select-dropdown,.ant-select-dropdown') || list]:[...document.querySelectorAll('[role=listbox],[role=menu],.el-select-dropdown,.ant-select-dropdown')].filter(visible);
      const values=[...new Set(roots.flatMap(root=>[...root.querySelectorAll('[role=option],[role=menuitemradio],[role=menuitem],.ant-select-item-option,.el-select-dropdown__item')]))]
        .filter(el=>visible(el) && !el.matches('[aria-disabled=true],.is-disabled,.ant-select-item-option-disabled,[data-disabled]') && words(el)===task.item.value);
      const match=values.length===1?values[0]:null;
      return applyAct(match,task._act);
    }
    if (task.op==='browse') {
      const labels={search:/^(搜索|查询|search|query)$/i,filter:/^(筛选|应用筛选|filter|apply filters)$/i,
        next:/^(下一页|next(?: page)?)$/i,previous:/^(上一页|previous(?: page)?|prev)$/i,
        details:/^(详情|明细|查看详情|查看明细|view details|details)$/i,refresh:/^(刷新|刷新列表|refresh|reload list)$/i,
        reset:/^(清空筛选|重置筛选|重置条件|clear filters|reset filters)$/i,
        export:/^(导出(?:报表|明细|excel|表格)|下载报表|export (?:report|excel))$/i};
      const name=el=>(el.getAttribute('aria-label') || (el.tagName==='INPUT'?el.value:words(el)) || el.title || '').trim().replace(/(?<=[\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/g,'');
      const actionOf=el=>{
        if (el.getAttribute('role')==='tab') return 'tab';
        if (el.closest('th[aria-sort],[role=columnheader][aria-sort]')) return 'sort';
        if (el.hasAttribute('aria-expanded') && el.hasAttribute('aria-controls') && document.getElementById(el.getAttribute('aria-controls'))) return 'expand';
        return Object.keys(labels).find(k=>labels[k].test(name(el)));
      };
      const scope=task.scope?selector(task.scope):document;
      const items=[...scope.querySelectorAll('button,[role=button],[role=tab],a[href],input[type=button],input[type=submit],th[aria-sort],[role=columnheader][aria-sort]')]
        .filter(el=>visible(el) && !el.matches(':disabled,[aria-disabled=true],.is-disabled,.disabled') && name(el) &&
          !(el.matches('th,[role=columnheader]') && el.querySelector('button,[role=button]')));
      if (task.action==='controls') {
        const choices=items.map(el=>({action:actionOf(el),button:name(el).slice(0,160)})).filter(x=>x.action);
        return {ok:true,status:'observed',controls:choices.slice(0,60),total:choices.length};
      }
      const region=()=>task.region?selector(task.region):document.querySelector('main,[role=main]') || document.body;
      const read=()=>words(region()).slice(0,3200);
      if (task.action==='observe') return {ok:true,status:'observed',text:read()};
      const control=only(items.filter(el=>actionOf(el)===task.action && (!task.button || name(el)===task.button)),'业务操作按钮');
      if (control.form && control.type==='submit' && !['search','filter'].includes(task.action)) throw Error('请选择明确的业务操作按钮');
      if(task.probeState) return {name:name(control),state:task.action==='expand'?control.getAttribute('aria-expanded'):
        task.action==='tab'?control.getAttribute('aria-selected'):task.action==='sort'?control.closest('[aria-sort]')?.getAttribute('aria-sort'):'',
        text:read(),busy:region().getAttribute('aria-busy')==='true'};
      return applyAct(control,task._act);
    }
    const controls = () => {
      const all = task.fields.map(field);
      if (new Set(all).size !== all.length) throw Error('多个字段指向同一控件');
      return all;
    };
    const button = () => {
      const root=formScope();
      const el = only([...root.querySelectorAll('button,[role=button],input[type=button],input[type=submit]')].filter(el =>
        visible(el) && (!task.form_title || el.closest('form,[role=form]')===root && (!el.form || el.form===root)) &&
        (el.getAttribute('aria-label') || (el.tagName==='INPUT'?el.value:words(el)))===task.review.button),'业务单据按钮');
      if (el.matches(':disabled,[aria-disabled=true]') || el.form && el.type !== 'button' && !task.submit_record && !/^(保存草稿|save draft)$/i.test(task.review.button))
        throw Error('请选择可用的草稿核对或保存按钮');
      return el;
    };
    const resultText = () => {
      const matches=[...document.querySelectorAll(task.review.result_selector)].filter(visible);
      if (matches.length > 1) throw Error('草稿回执区域不唯一');
      const text=matches.length ? words(matches[0]) : '';
      if (text.length > 4096) throw Error('请指定更精确的草稿回执区域');
      return text;
    };
    const valuesMatch = () => controls().every((el,i)=>valueOf(el) === task.fields[i].value);
    if (task.lookup==='button') return applyAct(button(),task._act);
    if (task.lookup==='state') {
      const before=resultText(),matched=valuesMatch();button();
      return {before,matched};
    }
    throw Error('未知业务读取请求');
  } catch (err) {
    return {__goBusinessError:String(err?.message || err || '业务文档已变化')};
  }
}

function businessPause(ms) {
  return new Promise(resolve=>setTimeout(resolve,ms));
}

function businessScriptTarget(frame) {
  if (frame.documentId) return {tabId:frame.tabId,documentIds:[frame.documentId]};
  return {tabId:frame.tabId,frameIds:[Number.isInteger(frame.frameId)?frame.frameId:0]};
}

async function assertBusinessDocument(frame) {
  if (!chrome.scripting?.executeScript) {
    throw Error('scripting_unavailable：当前扩展环境不支持 scripting 注入，请改用 office.browser 工具操作该页面');
  }
  const tab=await chrome.tabs.get(frame.tabId);
  if (!tab || tab.incognito || (frame.topUrl && tab.url!==frame.topUrl)) {
    throw Error('工作文档已经导航');
  }
  if (frame.documentId && typeof workDocument==='function' && frame.frameId===0) {
    const live=await workDocument(frame.tabId);
    if (!live?.documentId || live.documentId!==frame.documentId || live.origin!==frame.origin) {
      throw Error('业务文档已变化，请重新观察');
    }
  }
}

async function projectBusiness(frame,task,actSpec=null) {
  await assertBusinessDocument(frame);
  const payload=actSpec?{...task,_act:actSpec}:task;
  const injected=await chrome.scripting.executeScript({
    target:businessScriptTarget(frame),
    func:businessProjection,
    args:[payload]
  });
  const first=Array.isArray(injected)?injected[0]:null;
  if (!first) throw Error('业务文档已变化或框架已卸载');
  const val=first.result;
  if (val && typeof val==='object' && typeof val.__goBusinessError==='string') {
    throw Error(val.__goBusinessError);
  }
  await assertBusinessDocument(frame);
  return val;
}

async function businessFrame(tabId,task) {
  if (!chrome.scripting?.executeScript) {
    throw Error('scripting_unavailable：当前扩展环境不支持 scripting 注入，请改用 office.browser 工具操作该页面');
  }
  const tab=await chrome.tabs.get(tabId);
  if (!tab?.url || tab.incognito) throw Error('业务标签页不可用');
  let topDoc=null;
  if (typeof workDocument==='function') {
    topDoc=await workDocument(tabId);
  } else {
    const [r]=await chrome.scripting.executeScript({
      target:{tabId,frameIds:[0]},
      func:()=>({url:location.href,origin:location.origin})
    });
    if (r?.result?.url) topDoc={documentId:r.documentId || null,url:r.result.url,origin:r.result.origin};
  }
  if (!topDoc?.url) throw Error('业务文档尚未就绪');
  if (topDoc.url!==task.url) throw Error('工作文档已经导航');
  const top={tabId,frameId:0,documentId:topDoc.documentId || null,url:topDoc.url,topUrl:topDoc.url,origin:topDoc.origin || new URL(topDoc.url).origin};
  if (!task.frame_selector) return top;
  const [resolved]=await chrome.scripting.executeScript({
    target:businessScriptTarget(top),
    func:css=>{
      const found=[...document.querySelectorAll(css)].filter(el=>el.tagName==='IFRAME' && el.checkVisibility());
      if (found.length!==1) return {error:'业务框架必须唯一'};
      const el=found[0];
      return {src:el.src || el.getAttribute('src') || '',name:el.name || ''};
    },
    args:[task.frame_selector]
  });
  const info=resolved?.result;
  if (!info || info.error) throw Error(info?.error || '未找到唯一工作框架');
  const allFrames=await chrome.scripting.executeScript({
    target:{tabId,allFrames:true},
    func:()=>({url:location.href,origin:location.origin,name:window.name || ''})
  });
  const candidates=(allFrames || []).filter(f=>
    f.frameId!==0 && f.result?.origin===top.origin &&
    (!info.name || f.result.name===info.name) &&
    (!info.src || f.result.url===info.src)
  );
  if (candidates.length!==1) throw Error('请选择目标页面内的同源工作框架');
  const picked=candidates[0];
  return {tabId,frameId:picked.frameId,documentId:picked.documentId || null,url:picked.result.url,topUrl:top.url,origin:picked.result.origin};
}

async function nativeBusiness(frame,task) {
  if (!chrome.scripting?.executeScript) {
    return {
      ok:false,
      status:'needs_review',
      code:'scripting_unavailable',
      reason:'当前扩展环境不支持 scripting 注入，请改用 office.browser 工具操作该页面',
      suggested_tool:'office.browser'
    };
  }
  const inspect=(extra={},actSpec=null)=>projectBusiness(frame,{...task,...extra},actSpec);
  const status=()=>inspect({lookup:'state'});
  let clicked=false,watchId;
  const watch=watchAction=>inspect({lookup:'receipt_watch',watchId,watchAction});
  const checkNotForeground=async()=>{
    const page=typeof markedTab==='function'?await markedTab(frame.tabId):await chrome.tabs.get(frame.tabId);
    if (page?.active && !task.work_page && chrome.windows?.get) {
      const win=await chrome.windows.get(page.windowId).catch(()=>null);
      if (win?.focused) throw Error('前台正在显示此业务页');
    }
  };
  const actOn=async(extra,action,value,onDispatch)=>{
    await checkNotForeground();
    const res=await inspect(extra,{action,value});
    if (res?.dispatched && typeof onDispatch==='function') onDispatch();
    return res;
  };
  const setField=async item=>{
    const info=await inspect({lookup:'field',item,info:true});
    if (info.actual===item.value) return 0;
    if (info.custom) {
      await actOn({lookup:'field',item},'click');
      let picked=false;const end=Date.now()+1500;
      do {
        const res=await actOn({lookup:'option',item},'click');
        if (res?.found && res?.dispatched) {picked=true;break;}
        await businessPause(50);
      } while(Date.now()<end);
      if (!picked) throw Error('未观察到唯一可见选项');
    } else {
      await actOn({lookup:'field',item},info.select?'select':'fill',item.value);
    }
    return 1;
  };
  try {
    if (task.op==='record') return await inspect();
    if (task.op==='browse') {
      if (['controls','observe'].includes(task.action)) return await inspect();
      const before=await inspect({probeState:true});
      if (['tab','expand'].includes(task.action) && before.state==='true')
        return {ok:true,clicked:false,status:'already_selected',text:before.text};
      for (const item of task.filters || []) await setField(item);
      for (const item of task.filters || []) if ((await inspect({lookup:'field',item,info:true})).actual!==item.value) throw Error('筛选条件读值不一致');
      await actOn({},'click',undefined,()=>{clicked=true;});
      if (task.action==='export') return {ok:true,status:'export_requested',clicked};
      const end=Date.now()+4500;
      do {
        const now=await inspect({probeState:true});
        if (!now.busy && (now.state!==before.state || now.text!==before.text)) return {ok:true,status:'result_changed',clicked,text:now.text};
        await businessPause(90);
      } while(Date.now()<end);
      return {ok:true,status:'clicked_result_unchanged',clicked,text:(await inspect({probeState:true})).text};
    }
    let state=await status(),writes=0;
    if (task.op==='prepare') {
      for (let pass=0;!state.matched && pass<3;pass++) {
        for (const item of task.fields) writes+=await setField(item);
        await inspect({lookup:'settle'});state=await status();
      }
      if (!state.matched) throw Error('业务字段回读存在差异');
      return {ok:true,writes,before:state.before};
    }
    const before=task.before || '',needFresh=task.op==='review' || task.requireChange;
    let changed=false;
    if (task.op==='review') {
      if (!state.matched || state.before!==before) throw Error('点击前业务字段或回执已变化');
      if (before) {watchId=crypto.randomUUID();await watch('start');}
      await actOn({lookup:'button'},'click',undefined,()=>{clicked=true;});
    }
    const end=Date.now()+(clicked?4500:500);
    do {
      state=await status();
      const receipt=state.before;
      if (!receipt.startsWith(task.review.success_text)) changed=true;
      if (receipt.startsWith(task.review.success_text) && state.matched && (!needFresh || !before || !receipt.startsWith(before) || changed || watchId && (await watch('read'))===receipt))
        return {ok:true,status:'verified',receipt,matched_fields:task.fields.length};
      await businessPause(100);
    } while(Date.now()<end);
    return {ok:false,status:'review_pending',reason:'业务回执待核实，使用原编号读取'};
  } catch(error) {return {ok:false,status:'needs_review',reason:error.message,clicked};}
  finally {if (watchId) await watch('stop').catch(()=>{});}
}
