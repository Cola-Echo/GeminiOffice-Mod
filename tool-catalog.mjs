import './auto-insert/native-protocol.js';

export const PUBLIC_SWARM_ACTIONS=Object.freeze(['create','spawn','status','post','read','wait','post_and_wait','claim_files','merge','kill','respawn','soft_stop']);
export const PUBLIC_SUBAGENT_ACTIONS=Object.freeze(['run','status','cancel','list']);

// SuperAssistant indexes only the first sentence and the first 120 UTF-16 units.
// Full parameter schemas still travel through MCP discovery.
const descriptions={
  office:{
    tool_help:'查询任意 office/windows 工具的精简参数定义、必填项与 1 条最小合法示例，传 {tool:"office.deliver"}。',
    files:'文件管理 list/find/read_text/write_text/mkdir/grep，查 PDF/DOCX/XLSX/PPTX 正文用 content_scope=documents，复制移动 copy/move/rename，回收站 trash，压缩包 archive_list/extract/compress。',
    web_fetch:'抓取公开网页/接口或本机服务，支持 GET/POST/PUT/PATCH/DELETE/HEAD 与 save_path 流式断点下载（支持大文件与 async_wait）。',
    exec_pty:'常驻 ConPTY 终端：执行命令并保留目录/环境变量/venv，省略 session_id 自动新建，复用同一 ID 延续会话。',
    write_stdin:'向常驻终端写入输入、发 Ctrl+C 中断、读取增量输出，或关闭并终止整个进程树，传 {session_id}。',
    apply_patch:'免转义多文件补丁（支持 V4A/unified diff、apply/undo/checkpoints），原子写入并保留 .bak 回滚。',
    plan:'记录或读取当前任务的步骤计划与工作记忆（memory/working_memory，最多 256 步，只读模式亦可记录），持久化支持超长任务接续。',
    read_spill:'分页读取或检索被截断落盘的长工具回执，传 {spill_id,offset,limit} 或加 query 关键词检索。',
    wait:'非阻塞异步等待引擎（start/status/cancel/list/extend），支持大文件下载、网页/桌面回复收敛、PTY/进程与复合等待。',
    swarm:'单窗口多标签页协作，总并发 ≤ 5（1 个协调者、最多 4 个成员）。支持共享消息板、租约和合并，协调者可用 soft_stop 暂停成员，用 respawn 按原权限恢复。',
    subagent:'一键上下文隔离子代理与多步工具托管执行器（支持已启用 API 模型并发池自动容灾与网页后台标签页，支持 tasks[] 并行扇出与只读缓存），可后台无头跑完几十步读写/改码/终端/表格工具并只返回精简结论。传 {task|tasks[], role?:"executor|code|research|extract|verify|image", profile?, backend?:"auto|web_flash|openai_compat", max_rounds?, max_concurrency?, requires_vision?}。',
    ask_user:'弹出结构化交互卡片向用户提问（别名 AskUserQuestion），支持 1-4 题单选/多选、推荐角标与自定义输入，点选后直返当前回合。',
    query:'直接查数用 {sources,queries}，无需 job_id 或成品文件。返回末张表的列、类型、行数和分页结果。',
    git:'结构化 Git 查询与受控变更（status/diff/log/branch/show/blame/stash/worktree 及受控 add/commit/reset/clean/push）。',
    code_context:'代码项目传 {project_root} 查 Git、checkpoints/undo 和 checks。mode:"tree" 列目录，mode:"read",paths 批读源码，diff 查改动。',
    code_patch:'多文件改码传 {project_root,files:[{path,base_sha256,edits:[{old_text,new_text}]}]}，新文件用 create_text。可 preview:true。',
    browser:'后台工作页与日常页 open/snapshot/act/run_plan/reload，支持过滤(query/role/in_viewport/limit)与标号截图(visual_marks)。',
    code_exec:'本机命令/脚本：传 {command} 跑 PowerShell，或 {argv} 跑程序，或 {language,script}；同号查 status。',
    python_script:'Python 脚本或常驻状态化 REPL（stateful:true, session_key, python_env）；有成品传 outputs 并自动回读。',
    code_check:'后台测代码传 {target:"npm:test",args?}（project_root 与 run_id 可省自动继承/生成）。同号 action:"status" 看输出。',
    browser_workflow:'业务网页传 source_url、key、value，多单用 values。浏览用 browse，填表用 draft，正式提交用 submit_record。',
    project_context:'项目内列目录、search 检索、skill_query 找技能、document 读说明、save_skill/delete_skill/run_skill 读写并一键执行参数化技能脚本，以及 search_capsules/task_threads 跨会话回忆。',
    recent_files:'列收到的资料传 {location:"downloads"}。也支持 desktop、wechat，可加 directory、name_contains、offset。',
    inspect:'预览传 {path}，按原文加 find_text，编号用 find_id。扫描 PDF 或图片加 ocr:true，指定 PDF 页图用 render_page。',
    inspect_many:'查多份传 {paths:["文件1","文件2"],find_id:"编号"}。也可用 requests 分别给文件设置预览参数。',
    lookup_records:'表格按编号传 {keys:["001"],sources:[{path:"表.xlsx",key:"编号",fields:["金额"]}]}，结果区分缺号和重号。',
    resolve_record:'联查传 {key:"编号",value:"001",source:{path:"表.xlsx"}}。网页来源用 browser_row 或 url，关联列用 joins。',
    form_batch:'按当前网页控件准备多字段填写和回读，传 {tabId,fields:[{index:1,value:"原值"}]}。可指定 review 或 mode="read"。',
    batch:'传 {steps:[{tool,args}]}。相邻读取并行，变更顺序执行，可将 code_patch 和 code_check 同批。未完成步骤见 not_started。',
    deliver:'生成 Excel/Word 成品（job_id 可省）；支持 summary 汇总或 sources/queries（默认 DuckDB 精确数值汇总）。',
    fill_template:'按键回填 Excel 传 {job_id,template:{path,key},source:{path,key},fields:[{source,target}],filename}。',
    publish:'发布已有成品传 {job_id,output_path}，多成品可加 filename。更新已有文件用 overwrite:true，回执含备份路径。',
    checkpoint:'记录已核实进度传 {job_id,goal,state:"in_progress",completed,next}，可用状态 needs_input 或 done。',
    status:'列任务传 {}，核验指定任务传 {job_id}，项目内加 project_root。',
    resume:'恢复已记录的报表作业传 {job_id}，已完成时回读原有成品。',
    open_output:'打开已生成的文件传 {job_id,filename}，表格可加 sheet、cell、application:"wps"。',
    verify:'核验文件传 {paths:["完整路径"]}，核验窗口传 {window_title,wait_seconds}。',
    runtime_status:'查看本机版本、服务模式和已接入的办公能力，传 {}。'
  },
  'desktop-commander':{
    get_config:'读文件目录、读写限制与终端设置，传 {}。',
    set_config_value:'修改 Desktop Commander 的指定设置传 {key,value}，先用 get_config 核实当前值。',
    read_file:'读本机文件传 {path}，分段用 offset、length；表格原文及编号优先 office.inspect。',
    read_multiple_files:'同时读取多份本地文本传 {paths:["文件1","文件2"]}。多份表格用 office.inspect_many。',
    write_file:'写文本传 {path,content}，覆盖用 mode:"rewrite"，追加用 mode:"append"。',
    write_pdf:'生成 PDF 传 {path,content}，从原 PDF 创建新版本可指定 outputPath。',
    create_directory:'创建文件夹传 {path}，项目内相对路径从项目根目录解析。',
    list_directory:'列目录传 {path,depth:1}，查看子目录可增大 depth。',
    move_file:'移动或重命名本机文件传 {source,destination}。',
    start_search:'搜索传 {path,pattern,searchType:"content"}，文件名用 files，字面匹配用 literalSearch:true，以 sessionId 取结果。',
    get_more_search_results:'读取搜索结果传 {sessionId}，翻页可加 offset、length。',
    stop_search:'结束指定的搜索传 {sessionId}。',
    list_searches:'列出已有搜索会话传 {}。',
    get_file_info:'查看文件或目录的大小、类型及时间传 {path}。',
    edit_block:'替换文本传 {file_path,old_string,new_string}，表格区域可用 range 与 content。',
    start_process:'运行本机命令传 {command,timeout_ms}，可加 shell。较长作业用返回的 pid 继续读输出。',
    read_process_output:'读取运行结果传 {pid}，可加 offset、length、timeout_ms。',
    interact_with_process:'向已有交互进程发送输入传 {pid,input}，可设置 timeout_ms。',
    force_terminate:'结束已启动的终端会话传 {pid}，PID 来自 list_sessions。',
    list_sessions:'列出本工具启动的终端会话和 PID 传 {}。',
    list_processes:'查看本机进程及资源占用传 {}。',
    kill_process:'结束指定本机进程传 {pid}，先核实进程身份。',
    get_usage_stats:'查看 Desktop Commander 使用统计传 {}。',
    get_recent_tool_calls:'读取近期调用摘要传 {maxResults:10}，可加 toolName、since。',
    give_feedback_to_desktop_commander:'打开 Desktop Commander 自身的反馈入口，传 {}。'
  },
  windows:{
    Window:'桌面 snapshot/act/status/read_text/watch/rebind；read_text 完整无截断读长文本，watch 零抢焦点异步等待回复收敛。',
    Screen:'截取全屏、活动窗口或指定 hwnd/区域，支持 save_path 保存或 copy_to_clipboard；纯查看可直接回传图像。',
    Clipboard:'读写本机剪贴板（read/write/restore），写入前自动加密快照，可用 restore 完整还原原剪贴板。',
    ControlStatus:'读取桌面权限模式（全自动/桌面全权/后台/只读）、前台键鼠归属及急停状态，传 {}。归还桌面传 {release:true}。',
    App:'打开或唤起应用用 {mode:"launch",name,include_snapshot:true}，也支持 open_target 打开文件/网址、notify 系统通知与 find/launch_status。'
  }
};
export const TOOL_VIEW_MODES=Object.freeze(['tier1','legacy']);
export function normalizeToolViewMode(raw) {
  return String(raw ?? '').trim().toLowerCase()==='legacy'?'legacy':'tier1';
}

export const TIER1_PRIMITIVES=Object.freeze([
  Object.freeze({
    alias:'shell',
    canonical:'office.exec_pty',
    alternates:Object.freeze(['office.write_stdin','office.code_exec','office.python_script']),
    label:'终端/命令',
    compactSig:'{command?,action?:run|start|list|status|logs|stop,mode?:pty|pipe,cwd?,shell?,session_id?,chars?,yield_ms?}'
  }),
  Object.freeze({
    alias:'fs',
    canonical:'office.files',
    alternates:Object.freeze(['office.project_context','office.code_context']),
    label:'文件/搜/符号',
    compactSig:'{action:list|find|read_text|read_ranges|bulk_summary|write_text|grep|symbols|mkdir|copy|move|rename|trash,path?,items?,directory?,pattern?,start_line?,end_line?,content_scope?}'
  }),
  Object.freeze({
    alias:'apply_patch',
    canonical:'office.apply_patch',
    alternates:Object.freeze(['office.code_patch']),
    label:'补丁改码',
    compactSig:'{patch,cwd?,preview?,request_id?}'
  }),
  Object.freeze({
    alias:'git',
    canonical:'office.git',
    fallbackCanonical:'office.code_context',
    alternates:Object.freeze(['office.code_context']),
    label:'Git',
    compactSig:'{action|mode:status|diff|log|show|blame|branch|stash|worktree,directory?,path?,staged?}'
  }),
  Object.freeze({
    alias:'http',
    canonical:'office.web_fetch',
    alternates:Object.freeze([]),
    label:'HTTP/下载',
    compactSig:'{url,method?,headers?,body?,format?:markdown|raw_html|text,save_path?,async_wait?}'
  }),
  Object.freeze({
    alias:'wait',
    canonical:'office.wait',
    alternates:Object.freeze([]),
    label:'异步等待',
    compactSig:'{action:start|status|cancel|list|extend,kind:http_port_ready|process_exit|pty_regex|file_change|download_*|web_settle|window_settle|composite,inline_wait_ms?}'
  }),
  Object.freeze({
    alias:'plan',
    canonical:'office.plan',
    alternates:Object.freeze([]),
    label:'DAG计划',
    compactSig:'{action:set|get|clear,steps:[{step,status,outputs?}],explanation?}'
  }),
  Object.freeze({
    alias:'verify',
    canonical:'office.verify',
    alternates:Object.freeze(['office.code_check']),
    label:'工程核验',
    compactSig:'{paths?|checks:[{kind:file|command_exit_zero|http_endpoint|process_running|browser_state|window_text,...}]}'
  }),
  Object.freeze({
    alias:'browser',
    canonical:'office.browser',
    alternates:Object.freeze(['office.browser_workflow']),
    label:'浏览器',
    compactSig:'{action:tabs|open|attach|snapshot|act|extract|eval|screenshot|diagnostics|console_logs|network_errors,surface?:work|daily,tab_id?,url?,steps?,request_id?}'
  }),
  Object.freeze({
    alias:'desktop',
    canonical:'windows.Window',
    alternates:Object.freeze(['windows.App','windows.Screen','windows.Clipboard','windows.ControlStatus']),
    label:'桌面/应用/截屏',
    compactSig:'{action:snapshot|act|list|read_text|watch|mode:launch|find|switch|scope:full|window,hwnd?,match?,steps?,request_id?}'
  }),
  Object.freeze({
    alias:'subagent',
    canonical:'office.subagent',
    alternates:Object.freeze(['office.swarm']),
    label:'子代理',
    compactSig:'{task?,tasks?:[{task,role?,profile?}],role?:executor|code|research|extract|verify|image,profile?,backend?:auto|web_flash|openai_compat,max_rounds?,requires_vision?,max_concurrency?}'
  }),
  Object.freeze({
    alias:'ask_user',
    canonical:'office.ask_user',
    alternates:Object.freeze([]),
    label:'结构化提问',
    compactSig:'{questions:[{header?,question,multi_select?,options:[{label,description?,recommended?}]}]}'
  })
]);

export const TIER1_ALIAS_MAP=globalThis.GeminiOfficeProtocol.TIER1_ALIAS_MAP;

export const TIER2_DOMAIN_INDEX=Object.freeze([
  Object.freeze({
    group:'办公',
    tools:Object.freeze(['office.deliver','office.fill_template','office.query','office.inspect','office.inspect_many','office.lookup_records','office.publish','office.recent_files','office.open_output','office.python_script'])
  }),
  Object.freeze({
    group:'辅助',
    tools:Object.freeze(['office.batch','office.subagent','office.swarm','office.code_exec','office.code_check','office.read_spill','office.write_stdin','windows.Clipboard'])
  })
]);

export const EXTERNAL_TOOL_RE=/^ext\.([a-z0-9][a-z0-9_-]{0,31})\.([A-Za-z0-9_.-]{1,64})$/;

export function isExternalToolName(name) {
  return typeof name==='string' && EXTERNAL_TOOL_RE.test(name.trim());
}

export function isTier1Alias(name) {
  if (typeof name!=='string') return false;
  return Object.hasOwn(TIER1_ALIAS_MAP,name.trim().toLowerCase());
}

export function resolveToolAlias(name,args={},availableTools=null) {
  const resolved=globalThis.GeminiOfficeProtocol.resolveToolAlias(name,args,{knownTools:availableTools});
  return {...resolved,isExternal:isExternalToolName(resolved.canonical)};
}

export function compactCatalog(namespace,tools) {
  for (const tool of tools) {
    const text=descriptions[namespace]?.[tool.name];
    if (text) tool.description=text;
  }
  return tools;
}

export const PRIMARY_NATIVE_TOOLS=new Set([
  'windows.Screen','windows.Clipboard','windows.Window','windows.App','windows.ControlStatus',
  'office.tool_help','office.batch','office.verify','office.recent_files','office.open_output',
  'office.files','office.web_fetch','office.inspect','office.inspect_many','office.query','office.deliver',
  'office.fill_template','office.project_context','office.code_context','office.git','office.python_script',
  'office.code_exec','office.code_patch','office.code_check','office.publish','office.browser','office.status','office.wait',
  'office.exec_pty','office.write_stdin','office.apply_patch','office.plan','office.read_spill','office.swarm','office.subagent','office.ask_user',
  'office.lookup_records','office.checkpoint','office.runtime_status','office.browser_workflow'
]);

export const runtimeStatusTool={name:'runtime_status',description:'查看本机连接版本、图片回传协议和当前是否为只读验收。工具兼容性与 Gemini 模型名称无关。',inputSchema:{type:'object',properties:{},additionalProperties:false}};
