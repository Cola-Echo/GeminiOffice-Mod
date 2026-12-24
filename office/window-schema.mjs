import {withImageEnvelopes} from '../image-wire.mjs';
import {settleOptions,watchTimeout} from './watch-options.mjs';

const selector={type:'object',minProperties:1,additionalProperties:false,properties:{
  role:{type:'string',maxLength:240},name:{type:'string',maxLength:240},
  name_contains:{type:'string',maxLength:240},automation_id:{type:'string',maxLength:180},
  nth:{type:'integer',minimum:0,maximum:96}}};
const region={type:'array',minItems:4,maxItems:4,items:{type:'integer',minimum:0,maximum:1000},description:'客户区归一化区域 [左,上,右,下]'};
const point1000={type:'array',minItems:2,maxItems:2,items:{type:'integer',minimum:0,maximum:1000}};
const flowTarget={type:'object',additionalProperties:false,minProperties:1,maxProperties:1,properties:{
  selector,ref:{type:'integer',minimum:1},point_1000:point1000}};
const scopedText={type:'object',required:['text'],additionalProperties:false,
  oneOf:[{required:['selector']},{required:['region_1000']}],
  properties:{selector,region_1000:region,text:{type:'string',minLength:1,maxLength:8000}}};
const inputFlow={type:'object',additionalProperties:false,required:['context','field','value'],
  description:'与 steps 二选一。在同一业务对象内写入并读回草稿。提供 submit 和 result 才提交，结果区必须新增一条精确匹配的文字。',
  properties:{context:scopedText,field:flowTarget,value:{type:'string',maxLength:8000},
    read_region_1000:region,replace:{type:'boolean'},route:{enum:['auto','background','foreground']},
    submit:{oneOf:[flowTarget,{type:'object',required:['key'],additionalProperties:false,properties:{key:{type:'string',minLength:1,maxLength:48}}}]},
    result:scopedText,timeout_ms:{type:'integer',minimum:100,maximum:6000}}};
const expect={type:'object',additionalProperties:false,properties:{selector,focused:{const:true},has_focus:{type:'boolean'},
  not_exists:{const:true},not_text:{type:'string',maxLength:240},title_contains:{type:'string',maxLength:240},
  text_contains:{type:'string',maxLength:240},abort_if_text:{type:'string',maxLength:240},
  region_1000:region,visual_change:{const:true},
  value:{type:'string',maxLength:8000},timeout_ms:{type:'integer',minimum:50,maximum:6000}}};
const observedField={type:'object',additionalProperties:false,required:['hwnd','view','ref','value'],
  description:'最后一个 wait 核对另一窗口控件值',
  properties:{hwnd:{type:'integer',minimum:1},view:{type:'string',pattern:'^[a-f0-9]{32}$'},ref:{type:'integer',minimum:1},
    value:{type:'string',minLength:1,maxLength:2000}}};

export const windowTool={
  name:'Window',
  description:'桌面 snapshot/act/run_plan/status/read_text/find_text/watch/rebind；read_text 完整读长文本，find_text 轻量定位文字，watch 零抢焦点异步等待，run_plan 本地声明式微计划。',
  inputSchema:{type:'object',required:['action'],additionalProperties:false,properties:{
    action:{type:'string',enum:['list','find_file','restore','snapshot','read_text','find_text','rebind','watch','act','run_plan','status','cancel']},
    match:{type:'string',maxLength:240},
    text:{type:'string',minLength:1,maxLength:240,description:'find_text 查找文字'},
    control_name:{type:'string',minLength:1,maxLength:240,description:'list 时配合 match 精确找控件'},
    directory:{type:'string',description:'find_file 目录，默认桌面'},
    recursive:{type:'boolean'},
    extensions:{type:'array',items:{type:'string'},maxItems:32},
    query:{type:'string',maxLength:240,description:'snapshot 按控件名或文本过滤'},
    role:{type:'string',maxLength:120,description:'snapshot 按控件角色过滤'},
    in_viewport:{type:'boolean',description:'snapshot 仅保留可视区域内控件'},
    limit:{type:'integer',minimum:1,maximum:131072,description:'snapshot 控件数、find_file/find_text 条数或 read_text 字符上限(默认 32000)'},
    max_controls:{type:'integer',minimum:1,maximum:1000,description:'snapshot 返回控件上限（limit 别名）'},
    offset:{type:'integer',minimum:0},
    hwnd:{type:'integer',minimum:1},
    view:{type:'string',description:'同一次窗口快照的 view'},
    ref:{type:'integer',minimum:1,description:'read_text 指定控件 ref'},
    root_ref:{type:'integer',minimum:1,description:'snapshot 聚焦指定控件子树 ref'},
    selector,
    anchor:{type:'object',additionalProperties:true,description:'窗口语义锚点，供 rebind/watch 自动重绑定'},
    request_id:{type:'string',minLength:1,maxLength:80,pattern:'^[a-zA-Z0-9_-]+$'},
    plan_id:{type:'string',maxLength:80,description:'run_plan 微计划编号'},
    timeout_s:{type:'number',minimum:1,maximum:120,description:'run_plan 执行时限（秒）'},
    assert_context:{type:'object',additionalProperties:true,description:'run_plan 提交前上下文不变量'},
    context_invariant:{type:'object',additionalProperties:true,description:'run_plan 上下文不变量别名'},
    on_occlusion:{type:'object',additionalProperties:true,description:'run_plan 目标遮挡时的本地等待/置顶策略'},
    return_observation:{anyOf:[{type:'boolean'},{type:'string',maxLength:40}],description:'run_plan 失败或完成时返回诊断快照模式'},
    input_flow:inputFlow,
    use_vision:{type:'boolean',description:'返回标号图及 point_1000'},
    use_ocr:{type:'boolean',description:'补充 OCR 文字；read_text/find_text 强制 OCR'},
    use_icons:{type:'boolean',description:'启用 ONNX 图标框检测'},
    region_1000:region,
    high_res:{type:'boolean',description:'高清局部裁图'},
    resolution:{type:'string',enum:['fast','standard','detail'],description:'截图分辨率档位(fast 768/standard 1024/detail 1536)'},
    force_image:{type:'boolean'},
    verbose:{type:'boolean',description:'为 true 时返回完整未折叠控件字段（含 parent_ref、automation_id、patterns）'},
    include_snapshot:{oneOf:[{type:'boolean'},{type:'string',enum:['diff_only','on_error','always']}],description:'act/status 回传快照模式(true/false/"diff_only"/"on_error"/"always")'},
    settle_ms:{type:'integer',minimum:500,maximum:120000,description:'watch 稳定静默毫秒数(默认 1800)'},
    max_wait_ms:watchTimeout,
    ...settleOptions,
    until_regex:{type:'string',maxLength:240,description:'watch 匹配此正则即刻完成'},
    inline_wait_ms:{type:'integer',minimum:0,maximum:15000},
    check_pixels:{type:'boolean'},
    run_id:{type:'string',maxLength:80},
    steps:{type:'array',minItems:1,maxItems:32,items:{type:'object',additionalProperties:false,
      anyOf:[{required:['action']},{required:['op']}],
      allOf:[
        {if:{properties:{action:{enum:['click','triple_click','scroll','wheel','scroll_until']}},required:['action']},
          then:{properties:{modifiers:{maxItems:3,items:{enum:['ctrl','shift','alt']}}}}},
        {if:{properties:{action:{not:{enum:['click','triple_click','scroll','wheel','scroll_until','drag','mouse_down']}}},required:['action']},
          then:{properties:{modifiers:{maxItems:0}}}}
      ],
      properties:{action:{type:'string',enum:['click','triple_click','mouse_down','mouse_up','type','key','key_down','key_up','move','drag','scroll','wheel','scroll_until','wait','wait_until','read','extract','move_window','resize','focus','minimize','maximize','close','toggle','expand','select_item','assert_context','focus_and_type','submit_and_verify','submit','send','hotkey']},
        op:{type:'string',enum:['assert_context','focus_and_type','type','submit_and_verify','submit','send','click','key','hotkey','wait','wait_until','read','extract','scroll','wheel','toggle','expand','select_item','focus']},
        wait_until:{type:'object',additionalProperties:true,description:'run_plan 步骤等待条件配置（如 visual_settle_ms、timeout_ms）'},
        visual_settle_ms:{type:'integer',minimum:0,maximum:8000,description:'wait_until 画面连续静止稳定毫秒数'},
        timeout_ms:{type:'integer',minimum:50,maximum:8000,description:'wait_until 等待超时毫秒数'},
        try_targets:{type:'array',minItems:1,maxItems:12,items:{type:'object',additionalProperties:true}},
        else_branch:{type:'array',maxItems:12,items:{type:'object',additionalProperties:true}},
        assert_context:{type:'object',additionalProperties:true},
        pre_commit_assert:{type:'object',additionalProperties:true},
        expect_delta:{type:'object',additionalProperties:true},
        verify_draft:{type:'object',additionalProperties:true},
        submit:{type:'object',additionalProperties:true},
        ocr_near:{type:'object',additionalProperties:true},
        text_exact:{type:'string',maxLength:2000},
        text_fuzzy:{type:'string',maxLength:2000},
        min_similarity:{type:'number',minimum:0,maximum:1},
        exact:{type:'boolean'},
        commit:{type:'boolean'},
        is_send:{type:'boolean'},
        allow_unverified_send:{type:'boolean'},
        ref:{type:'integer',minimum:1},
        mark:{type:'integer',minimum:1},selector,focused:{const:true},expect,observed_field:observedField,
        optional:{type:'boolean'},
        if_exists:{oneOf:[selector,{type:'integer',minimum:1},{type:'string',minLength:1,maxLength:240},{type:'boolean'}]},
        if_text:{type:'string',minLength:1,maxLength:240},
        region_1000:region,
        limit:{type:'integer',minimum:1,maximum:32000},
        use_ocr:{type:'boolean'},
        x:{type:'integer',minimum:-32768,maximum:32767},
        y:{type:'integer',minimum:-32768,maximum:32767},
        width:{type:'integer',minimum:1,maximum:32767},
        height:{type:'integer',minimum:1,maximum:32767},
        window_loc:{type:'array',minItems:2,maxItems:2,items:{type:'integer',minimum:-32768,maximum:32767}},
        window_size:{type:'array',minItems:2,maxItems:2,items:{type:'integer',minimum:1,maximum:32767}},
        press_enter:{type:'boolean'},
        follow_popup:{type:'boolean'},
        collapse:{type:'boolean',description:'expand 动作传 true 可折叠'},
        route:{type:'string',enum:['auto','background','foreground']},
        point:{type:'array',minItems:2,maxItems:2,items:{type:'integer',minimum:0}},
        point_1000:{type:'array',minItems:2,maxItems:2,items:{type:'integer',minimum:0,maximum:1000}},
        to_point_1000:{type:'array',minItems:2,maxItems:2,items:{type:'integer',minimum:0,maximum:1000}},
        to_hwnd:{type:'integer',minimum:1,description:'drag 可选跨窗落点目标窗口 hwnd'},
        duration_ms:{type:'integer',minimum:40,maximum:2500},click_before_type:{type:'boolean'},
        text:{type:'string',maxLength:32000},replace:{type:'boolean'},
        text_contains:{type:'string',maxLength:240},
        direction:{type:'string',enum:['down','up','left','right']},
        max_scrolls:{type:'integer',minimum:1,maximum:30},
        button:{type:'string',enum:['left','right','middle']},
        modifiers:{type:'array',maxItems:4,uniqueItems:true,items:{type:'string',enum:['ctrl','shift','alt','space']}},
        clicks:{type:'integer',minimum:1,maximum:3},horizontal:{type:'boolean'},
        key:{type:'string',maxLength:48},
        hold_ms:{type:'integer',minimum:20,maximum:5000,description:'key/key_down/mouse_down 按住时长（毫秒）'},
        ticks:{type:'integer',minimum:-10,maximum:10,not:{const:0}}}}}}}
};

export const BROWSER_WAVE1_STEP_ACTIONS=['read','extract','wait_response'];
export const BROWSER_WAVE3_TOP_ACTIONS=['attach_cdp','detach_cdp','set_viewport','dialog_respond','run_plan','reload'];
export const BROWSER_WAVE3_TOP_PROPS={
  control_offset:{type:'integer',minimum:0,maximum:1000000,description:'快照按 frames 中的 document_id 和 next_control_offset 继续读取该文档的控件'},
  table_offset:{type:'integer',minimum:0,maximum:1000000,description:'快照分页读取更多表格的起始偏移（配合 next_table_offset）'},
  output_to_file:{type:'string',maxLength:4096,description:'eval/extract 大结果直接落盘文件路径，仅返回路径与紧凑摘要'},
  cdp_url:{type:'string',maxLength:512,description:'attach_cdp 本机 Electron/WebView2 调试端口 URL（仅允许 127.0.0.1/localhost/[::1]）'},
  cdp_id:{type:'string',maxLength:80,description:'detach_cdp 附着连接编号'},
  width:{type:'integer',minimum:320,maximum:3840,description:'set_viewport 视口宽度（像素）'},
  height:{type:'integer',minimum:240,maximum:2160,description:'set_viewport 视口高度（像素）'},
  device_scale_factor:{type:'number',minimum:0.5,maximum:4,description:'set_viewport 设备缩放比 DPR'},
  accept:{type:'boolean',description:'dialog_respond 是否确认弹窗（true=accept，false=dismiss）'},
  dialog_id:{type:'string',maxLength:80,description:'dialog_respond 可选挂起弹窗编号'},
  dialog_timeout_ms:{type:'integer',minimum:200,maximum:300000,description:'dialog_action:"pause" 自动取消超时（毫秒）'},
  pre_submit_check:{type:'object',additionalProperties:true,description:'run_plan 提交前上下文/草稿强制核验'},
  query:{type:'string',maxLength:240,description:'snapshot 按控件名或文本过滤'},
  role:{type:'string',maxLength:120,description:'snapshot 按控件角色过滤'},
  in_viewport:{type:'boolean',description:'snapshot 仅保留当前视口内控件'},
  limit:{type:'integer',minimum:1,maximum:1000,description:'snapshot 返回控件上限'},
  max_controls:{type:'integer',minimum:1,maximum:1000,description:'snapshot 返回控件上限别名'},
  include_screenshot:{type:'boolean',description:'snapshot 时附带页面截图（Canvas/稀疏页自动叠加标号）'},
  visual_marks:{type:'boolean',description:'screenshot/snapshot 叠加数字标号 (Visual SoM)'},
  annotate:{type:'boolean',description:'screenshot 叠加数字标号别名'}
};
export const BROWSER_WAVE3_STEP_ACTIONS=['upload_files','set_viewport'];
export const BROWSER_WAVE1_STEP_PROPS={
  optional:{type:'boolean',description:'为 true 时目标不存在或条件未满足记为 skipped 继续后续步'},
  if_exists:{anyOf:[{type:'string',minLength:1,maxLength:240},{type:'boolean'},{type:'object',additionalProperties:true}],description:'前置元素存在条件，不满足则跳过本步'},
  if_text:{type:'string',minLength:1,maxLength:240,description:'前置页面文字条件，不包含则跳过本步'},
  url:{type:'string',maxLength:500,description:'wait_response 匹配 URL 子串'},
  url_contains:{type:'string',maxLength:500,description:'wait_response 匹配 URL 子串别名'},
  url_pattern:{type:'string',maxLength:500,description:'wait_response 匹配 URL 模式或正则'},
  url_regex:{type:'string',maxLength:240,description:'wait_response 匹配 URL 正则'},
  status:{anyOf:[{type:'integer',minimum:100,maximum:599},{type:'string',maxLength:16},{type:'array',items:{type:'integer',minimum:100,maximum:599}}],description:'wait_response 期望 HTTP 状态码（如 200、"2xx"、"200-299" 或数组）'},
  status_code:{anyOf:[{type:'integer',minimum:100,maximum:599},{type:'string',maxLength:16}],description:'wait_response 状态码别名'},
  status_codes:{type:'array',items:{type:'integer',minimum:100,maximum:599},description:'wait_response 期望 HTTP 状态码列表'},
  expected_status:{anyOf:[{type:'integer',minimum:100,maximum:599},{type:'string',maxLength:16},{type:'array',items:{type:'integer',minimum:100,maximum:599}}],description:'wait_response 期望状态码别名'},
  method:{type:'string',maxLength:16,description:'wait_response 可选 HTTP 方法'},
  key:{type:'string',maxLength:80,description:'read/extract 可选回读结果键名'},
  table:{type:'boolean',description:'read/extract 优先提取结构化表格'},
  max_items:{type:'integer',minimum:1,maximum:500,description:'read/extract 最大条目数'},
  max_text:{type:'integer',minimum:1,maximum:64000,description:'read/extract 最大返回字符数'},
  limit:{type:'integer',minimum:1,maximum:32000,description:'read/extract 文本字符上限'}
};
export const BROWSER_WAVE3_STEP_PROPS={
  delta_x:{type:'integer',minimum:-10000,maximum:10000,description:'scroll 水平滚动像素增量'},
  delta_y:{type:'integer',minimum:-10000,maximum:10000,description:'scroll 垂直滚动像素增量'},
  button:{type:'string',enum:['left','right','middle'],description:'click 鼠标按键'},
  click_count:{type:'integer',minimum:1,maximum:3,description:'click 连击次数（1=单击/2=双击/3=三击）'},
  modifiers:{type:'array',maxItems:4,uniqueItems:true,items:{type:'string',enum:['Alt','Control','Meta','Shift']},description:'click 组合修饰键'},
  delay_ms:{type:'integer',minimum:0,maximum:1000,description:'fill/type 逐字输入间隔（毫秒）'},
  append:{type:'boolean',description:'fill/type 为 true 时保留原文直接追加'},
  drag_mode:{type:'string',enum:['pointer','html5'],description:'drag 模式（pointer 鼠标拖拽 / html5 DataTransfer 事件）'},
  to_ref:{type:'string',maxLength:120,description:'drag 可选目标元素 ref'},
  to_selector:{type:'string',maxLength:240,description:'drag 可选目标元素 CSS 选择器'},
  files:{type:'array',minItems:1,maxItems:20,items:{type:'string',maxLength:4096},description:'upload_files/upload 本地文件路径数组'},
  paths:{type:'array',minItems:1,maxItems:20,items:{type:'string',maxLength:4096},description:'upload_files/upload 本地文件路径数组别名'},
  upload_files:{type:'array',minItems:1,maxItems:20,items:{type:'string',maxLength:4096},description:'upload_files 本地文件路径数组别名'},
  width:{type:'integer',minimum:320,maximum:3840,description:'set_viewport 视口宽度（像素）'},
  height:{type:'integer',minimum:240,maximum:2160,description:'set_viewport 视口高度（像素）'},
  device_scale_factor:{type:'number',minimum:0.5,maximum:4,description:'set_viewport 设备缩放比 DPR'},
  dialog_timeout_ms:{type:'integer',minimum:200,maximum:300000,description:'dialog_action:"pause" 自动取消超时（毫秒）'}
};
export function enrichBrowserStepSchema(tool) {
  const topProps=tool?.inputSchema?.properties;
  if (topProps) {
    if (Array.isArray(topProps.action?.enum)) {
      for (const act of BROWSER_WAVE3_TOP_ACTIONS) {
        if (!topProps.action.enum.includes(act)) topProps.action.enum.push(act);
      }
    }
    if (Array.isArray(topProps.dialog_action?.enum) && !topProps.dialog_action.enum.includes('pause')) {
      topProps.dialog_action.enum.push('pause');
    }
    for (const [k,schema] of Object.entries(BROWSER_WAVE3_TOP_PROPS)) {
      if (!topProps[k]) topProps[k]=structuredClone(schema);
    }
  }
  const stepProps=tool?.inputSchema?.properties?.steps?.items?.properties;
  if (!stepProps) return tool;
  if (Array.isArray(stepProps.action?.enum)) {
    for (const act of [...BROWSER_WAVE1_STEP_ACTIONS,...BROWSER_WAVE3_STEP_ACTIONS]) {
      if (!stepProps.action.enum.includes(act)) stepProps.action.enum.push(act);
    }
  }
  if (Array.isArray(stepProps.direction?.enum)) {
    for (const dir of ['left','right']) {
      if (!stepProps.direction.enum.includes(dir)) stepProps.direction.enum.push(dir);
    }
  }
  if (Array.isArray(stepProps.dialog_action?.enum) && !stepProps.dialog_action.enum.includes('pause')) {
    stepProps.dialog_action.enum.push('pause');
  }
  for (const [k,schema] of Object.entries({...BROWSER_WAVE1_STEP_PROPS,...BROWSER_WAVE3_STEP_PROPS})) {
    if (!stepProps[k]) stepProps[k]=structuredClone(schema);
  }
  return tool;
}

const PATTERN_TAGS={Invoke:'I',Toggle:'T',ExpandCollapse:'E',SelectionItem:'S',Value:'V',Scroll:'Sc'};
const READABLE_ROLES=new Set(['TextControl','HeaderItemControl','DataItemControl','ListItemControl','StatusBarControl','ProgressBarControl','ToolTipControl','SliderControl']);
const ALWAYS_KEEP_ROLES=new Set(['StatusBarControl','ProgressBarControl','SliderControl']);
const _COMPACT_SEEN_HWNDS=new Set();
const COMPACT_TARGET_MAX_CHARS=3400;
function compactPatterns(patterns) {
  if (!Array.isArray(patterns) || !patterns.length) return undefined;
  return patterns.map(p=>PATTERN_TAGS[p] || p).join('/');
}

export function compactObservation(record,_image,action) {
  const observation=record.snapshot || record;
  if (observation.view && Array.isArray(observation.controls)) {
    const verbose=observation.verbose===true || record.verbose===true;
    const marks=observation.marks || [];
    const markRefs=new Map(marks.filter(m=>m.ref).map(m=>[m.ref,m.mark]));
    const marksDrawn=Boolean(_image) && (observation.marks_drawn===true || (observation.marks_drawn!==false && marks.length>0));
    const rawControls=observation.controls;
    observation.control_count=rawControls.length;
    const nodes=new Map(rawControls.map(control=>[control.ref,control]));
    function staticWindowLabel(row){
      if(!row || row.role!=='TextControl' || row.interactive!==false)return false;
      let parent=nodes.get(row.parent_ref);
      for(let depth=0;parent && depth<24;depth++,parent=nodes.get(parent.parent_ref)){
        if(parent.role==='WindowControl')return true;
        if(!['PaneControl','GroupControl','ToolBarControl'].includes(parent.role))return false;
      }
      return false;
    }
    const windowLabelRefs=new Set();
    const interactiveNames=new Set();
    const valueRefs=[];
    for (const c of rawControls) {
      if (staticWindowLabel(c)) windowLabelRefs.add(c.ref);
      if (c.interactive && c.name) {
        const key=String(c.name).trim().toLowerCase();
        if (key) interactiveNames.add(key);
      }
      if (c.role==='EditControl' && c.enabled!==false && Array.isArray(c.patterns) && c.patterns.includes('Value')) {
        valueRefs.push(c.ref);
      }
    }
    const seenStaticTexts=new Set();
    let staticTextKept=0;
    let staticTextFolded=0;
    const maxStaticTexts=rawControls.length>30 ? 16 : 32;
    const keptRaw=[];
    for (const c of rawControls) {
      if (c.interactive || c.focused || c.value || ALWAYS_KEEP_ROLES.has(c.role) || windowLabelRefs.has(c.ref)) {
        keptRaw.push(c);
        continue;
      }
      if (!c.name || !READABLE_ROLES.has(c.role)) continue;
      if (!verbose && c.role==='TextControl') {
        const trimmed=String(c.name).trim();
        if (!trimmed || /^[\s\W_]{1,2}$/.test(trimmed)) { staticTextFolded++; continue; }
        const parent=nodes.get(c.parent_ref);
        if (parent && parent.interactive && String(parent.name || '').includes(trimmed)) { staticTextFolded++; continue; }
        const norm=trimmed.toLowerCase();
        if (interactiveNames.has(norm) || seenStaticTexts.has(norm)) { staticTextFolded++; continue; }
        if (staticTextKept>=maxStaticTexts) { staticTextFolded++; continue; }
        seenStaticTexts.add(norm);
        staticTextKept++;
      }
      keptRaw.push(c);
    }
    const dense=!verbose && keptRaw.length>45;
    const nameCap=dense ? 48 : 96;
    const valueCap=dense ? 120 : 220;
    const compactRow=({ref,parent_ref,role,name,value,focused,enabled,point_1000,patterns,automation_id})=>{
      const marked=marksDrawn && markRefs.has(ref);
      const pat=verbose ? compactPatterns(patterns) : undefined;
      return {ref,
        ...(verbose && parent_ref!==undefined ? {parent_ref} : {}),
        role:role?.replace(/Control$/,''),
        ...(!marked?{point_1000}:{}),
        ...(verbose && automation_id?{automation_id}:{}),
        ...(pat?{patterns:pat}:{}),
        ...(name?{name:name.slice(0,nameCap),...(name.length>nameCap?{name_truncated:true}:{})}:{}),
        ...(value?{value:value.slice(0,valueCap),...(value.length>valueCap?{value_truncated:true}:{})}:{}),
        ...(windowLabelRefs.has(ref)?{window_label:true}:{}),
        ...(marked?{mark:markRefs.get(ref)}:{}),...(focused?{focused:true}:{}),...(enabled===false?{enabled:false}:{})};
    };
    observation.controls=keptRaw.map(compactRow);
    if (staticTextFolded>0) observation.static_text_folded=staticTextFolded;
    const markTextCap=dense ? 40 : 64;
    observation.marks=marks.filter(m=>!m.ref).map(({mark,source,text,point_1000})=>({
      mark,source,point_1000,...(text?{text:String(text).slice(0,markTextCap)}:{})
    }));
    const isError=record.ok===false || Boolean(record.error) || Boolean(observation.image_error);
    if (action==='restore' && record.ok) {
      observation.next='窗口已恢复，用此 view 续作。';
    } else if (isError) {
      observation.next='请据新快照调整目标重试。';
    } else if (action==='snapshot' && observation.hwnd!=null && !_COMPACT_SEEN_HWNDS.has(observation.hwnd)) {
      if (_COMPACT_SEEN_HWNDS.size>=64) _COMPACT_SEEN_HWNDS.clear();
      _COMPACT_SEEN_HWNDS.add(observation.hwnd);
      observation.next=valueRefs.length
        ? 'act 用此 view；可编辑 ref '+valueRefs.slice(0,4).join(',')+'。'
        : 'act 用此 hwnd/view 与 steps。';
    }
    if (!verbose) {
      const wireLen=()=>{
        const probe={...observation,
          controls:observation.controls.length?encodeControls(observation.controls):observation.controls,
          marks:observation.marks.length?encodeMarks(observation.marks):observation.marks};
        return JSON.stringify(probe).length;
      };
      if (wireLen()>COMPACT_TARGET_MAX_CHARS) {
        // 1. Fold remaining non-window-label static Text rows first.
        const beforeLen=observation.controls.length;
        observation.controls=observation.controls.filter(c=>
          c.role!=='Text' || c.window_label || c.focused || c.value!==undefined
        );
        const droppedText=beforeLen-observation.controls.length;
        if (droppedText>0) observation.static_text_folded=(observation.static_text_folded || 0)+droppedText;
      }
      if (wireLen()>COMPACT_TARGET_MAX_CHARS && observation.marks.length>12) {
        // 2. Prioritize text OCR marks over untexted icon boxes when tight on wire budget.
        const totalMarks=observation.marks.length;
        const ocrOnly=observation.marks.filter(m=>m.source==='OCR' || m.text);
        const iconOnly=observation.marks.filter(m=>m.source!=='OCR' && !m.text);
        observation.marks=[...ocrOnly.slice(0,24),...iconOnly.slice(0,8)];
        if (observation.marks.length<totalMarks) observation.marks_omitted=totalMarks-observation.marks.length;
      }
      if (wireLen()>COMPACT_TARGET_MAX_CHARS && observation.controls.length>24) {
        // 3. Binary-search control count (preserving focused/window_label/Edit first) so single-frame JSON stays <3.5KB.
        const priority=[];
        const rest=[];
        for (const c of observation.controls) {
          if (c.focused || c.window_label || c.role==='Edit') priority.push(c);
          else rest.push(c);
        }
        const ordered=[...priority,...rest];
        let lo=Math.min(ordered.length,Math.max(12,priority.length));
        let hi=ordered.length;
        let best=lo;
        while (lo<=hi) {
          const mid=Math.floor((lo+hi)/2);
          observation.controls=ordered.slice(0,mid);
          if (wireLen()<=COMPACT_TARGET_MAX_CHARS) { best=mid; lo=mid+1; }
          else { hi=mid-1; }
        }
        observation.controls=ordered.slice(0,best);
        if (best<ordered.length) {
          observation.controls_shown=best;
          observation.controls_omitted=ordered.length-best;
        }
      }
    }
  }
}

// Columnar wire encoding for repetitive controls & marks lists (G3 / Wave 1). Column names keep
// original full field names; columns empty for every row are omitted, and trailing empty cells
// of a row are trimmed. Decoding is lossless via decodeControls() / decodeMarks().
export const CONTROL_COLUMNS=['ref','parent_ref','role','name','label','value','point_1000','rect_1000','automation_id','patterns','mark',
  'focused','enabled','disabled','checked','selected','window_label','name_truncated','value_truncated'];
export const MARK_COLUMNS=['mark','id','source','role','name','point_1000','rect_1000','text'];
function encodeColumnar(rows,primaryKey,baseColumns) {
  if (!Array.isArray(rows)) return rows;
  const extra=[];
  for (const row of rows) for (const key of Object.keys(row || {}))
    if (!baseColumns.includes(key) && !extra.includes(key)) extra.push(key);
  const filled=key=>rows.reduce((n,row)=>n+(row?.[key]!==undefined && row?.[key]!==null?1:0),0);
  // Densest columns first so sparse flags land at the end of each row and get trimmed.
  const cols=[...baseColumns,...extra].map((key,index)=>({key,index,count:filled(key)})).filter(c=>c.count>0)
    .sort((a,b)=>(a.key===primaryKey?-1:b.key===primaryKey?1:b.count-a.count || a.index-b.index)).map(c=>c.key);
  const encoded=rows.map(row=>{
    const cells=cols.map(key=>row?.[key]===undefined?null:row[key]);
    let end=cells.length;
    while (end>0 && cells[end-1]===null) end--;
    return cells.slice(0,end);
  });
  return {cols,rows:encoded};
}
function decodeColumnar(table) {
  if (Array.isArray(table) || !table || !Array.isArray(table.cols) || !Array.isArray(table.rows)) return table;
  return table.rows.map(cells=>{
    const row={};
    table.cols.forEach((key,i)=>{if (cells[i]!==undefined && cells[i]!==null) row[key]=cells[i];});
    return row;
  });
}
export function encodeControls(rows) {
  return encodeColumnar(rows,'ref',CONTROL_COLUMNS);
}
export function decodeControls(controls) {
  return decodeColumnar(controls);
}
export function encodeMarks(rows) {
  const pk=Array.isArray(rows) && rows.some(r=>r && r.mark!==undefined)?'mark':'id';
  return encodeColumnar(rows,pk,MARK_COLUMNS);
}
export function decodeMarks(marks) {
  return decodeColumnar(marks);
}
export function columnarObservation(record) {
  for (const target of [record,record?.snapshot]) {
    if (!target || typeof target!=='object') continue;
    const isObs=Boolean(target.view || target.surface || target.tab_id!==undefined || Array.isArray(target.frames));
    if (!isObs) continue;
    if (Array.isArray(target.controls) && target.controls.length) {
      target.controls=encodeControls(target.controls);
    }
    if (Array.isArray(target.marks) && target.marks.length) {
      target.marks=encodeMarks(target.marks);
    }
    if (Array.isArray(target.frames)) {
      for (const frame of target.frames) {
        if (!frame || typeof frame!=='object') continue;
        if (Array.isArray(frame.controls) && frame.controls.length) {
          frame.controls=encodeControls(frame.controls);
        }
        if (Array.isArray(frame.marks) && frame.marks.length) {
          frame.marks=encodeMarks(frame.marks);
        }
      }
    }
  }
  return record;
}

export function formatWindowResult(reply,action,{includeBinaryImageBlock=true,verbose=false}={}) {
  const {_image,_ocr_escalate_hwnd,...record}=reply || {};
  if (verbose===true) {
    record.verbose=true;
    if (record.snapshot && typeof record.snapshot==='object') record.snapshot.verbose=true;
  }
  compactObservation(record,_image,action);
  columnarObservation(record);
  if (action==='list' && Array.isArray(record.windows) && !record.windows.length && !(typeof record.next==='string' ? record.next.trim() : record.next))
    record.next='当前筛选未匹配窗口，可放宽 match，或用 windows.App 的 find、launch，再观察发现的窗口。';
  const content=[{type:'text',text:JSON.stringify(record)}];
  if (_image) content.push({type:'image',..._image});
  const structured=record.phase==='needs_observation' || record.phase==='waiting_external' || record.phase==='needs_intervention' || record.resume_ticket &&
    (['running','waiting_for_foreground'].includes(record.phase) || record.phase==='needs_review' && record.resumable);
  return withImageEnvelopes({isError:!structured && (!!record.error || record.ok===false),content},{includeBinaryImageBlock});
}
