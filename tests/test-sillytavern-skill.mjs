import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import vm from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';
import { createSubagentManager } from '../cua-v2/subagent-manager.mjs';
import { SUBAGENT_CONTROL_METHODS } from '../cua-v2/executor-server.mjs';

const execFileAsync = promisify(execFile);

const EMOJI_RE = /\p{Extended_Pictographic}/u;

async function testWorkspaceAlwaysSwitchRuntime() {
  const wsCode = await readFile(resolve('auto-insert/workspace.js'), 'utf8');
  const store = {};
  const listeners = [];

  const skillDoc = '~/.gemini/skills/sillytavern-card/SKILL.md';
  const mockGlobalSkillsReply = {
    ok: true,
    global_skills: [skillDoc],
    global_skill_labels: {
      [skillDoc]: {
        name: '酒馆角色卡与世界书工坊',
        description: 'SillyTavern 全场景写卡工坊',
        activation: 'keywords',
        triggers: ['酒馆', '角色卡', '写卡'],
        scope: 'global',
        builtin: true,
        has_scripts: true
      }
    },
    global_skill_dirs: ['~/.gemini/skills', '~/.agents/skills']
  };

  const sandbox = {
    console,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    Blob,
    crypto: globalThis.crypto,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    Event: class { constructor(type) { this.type = type; } },
    location: { pathname: '/app/testchat123', hash: '', search: '', origin: 'https://gemini.google.com', href: 'https://gemini.google.com/app/testchat123' },
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    navigator: {},
    document: {
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      documentElement: { dataset: {} }
    },
    MutationObserver: class { observe() {} disconnect() {} },
    chrome: {
      runtime: {
        id: 'test-ext-id',
        onMessage: { addListener: () => {} },
        sendMessage: async msg => {
          if (msg?.type === 'gemini-office:project-folder' && msg.operation === 'global_skills') {
            return mockGlobalSkillsReply;
          }
          if (msg?.type === 'gemini-office:project-folder' && msg.operation === 'skill_documents') {
            return {
              ok: true,
              key: '',
              documents: (msg.documents || []).map(d => ({
                document: d,
                skill_dir: 'E:/Workspace/GeminiOffice-Mod/office/builtin_skills/sillytavern-card',
                text: '# 酒馆全场景角色卡工坊正文'
              }))
            };
          }
          return { ok: true, rev: 1, projects: {}, chats: {}, prefs: {} };
        }
      },
      storage: {
        local: {
          getKeys: async () => Object.keys(store),
          get: async keys => {
            if (keys === null) return { ...store };
            const arr = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of arr) if (Object.hasOwn(store, k)) out[k] = store[k];
            return out;
          },
          set: async obj => {
            const changes = {};
            for (const [k, v] of Object.entries(obj)) {
              changes[k] = { oldValue: store[k], newValue: v };
              store[k] = v;
            }
            for (const fn of listeners) fn(changes, 'local');
          },
          remove: async keys => {
            const arr = Array.isArray(keys) ? keys : [keys];
            for (const k of arr) delete store[k];
          }
        },
        onChanged: {
          addListener: fn => listeners.push(fn)
        }
      }
    }
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  sandbox.window = sandbox;

  vm.createContext(sandbox);
  const cloneToVm = val => vm.runInContext(`(${JSON.stringify(val)})`, sandbox);
  const origSend = sandbox.chrome.runtime.sendMessage;
  sandbox.chrome.runtime.sendMessage = async msg => cloneToVm(await origSend(msg));
  const origGet = sandbox.chrome.storage.local.get;
  sandbox.chrome.storage.local.get = async keys => cloneToVm(await origGet(keys));
  const origGetKeys = sandbox.chrome.storage.local.getKeys;
  sandbox.chrome.storage.local.getKeys = async () => cloneToVm(await origGetKeys());

  vm.runInContext(wsCode, sandbox, { filename: 'workspace.js' });
  const ws = sandbox.GeminiOfficeWorkspace;
  await ws.ready;
  await ws.refreshGlobalSkills(true);

  const skillObj = {
    document: skillDoc,
    name: '酒馆角色卡与世界书工坊',
    activation: 'keywords',
    triggers: ['酒馆', '角色卡', '写卡']
  };

  assert.equal(ws.isSkillAlways(skillObj), false);
  assert.equal(ws.effectiveSkillMode(skillObj), 'keywords');
  assert.equal(ws.beforeSend('帮我整理一下本周会议纪要'), null);

  await ws.setSkillAlways(skillObj, true);
  assert.equal(ws.isSkillAlways(skillObj), true);
  assert.equal(ws.effectiveSkillMode(skillObj), 'always');
  assert.equal(store['gemini-office:skill-always-v1']?.[skillDoc], true);

  const alwaysInline = await ws.beforeSend('帮我整理一下本周会议纪要');
  assert.ok(alwaysInline && Array.isArray(alwaysInline.pages) && alwaysInline.pages.length === 1);
  assert.equal(alwaysInline.pages[0].document, skillDoc);
  const planned = ws.plan('帮我整理一下本周会议纪要', false, alwaysInline);
  assert.ok(planned.suffix.includes('自动载入的全局技能 ' + skillDoc));

  await ws.setSkillAlways(skillObj, false);
  assert.equal(ws.isSkillAlways(skillObj), false);
  assert.equal(ws.effectiveSkillMode(skillObj), 'keywords');
  assert.equal(ws.beforeSend('帮我整理一下本周会议纪要'), null);

  const keywordInline = await ws.beforeSend('帮我写一张酒馆角色卡');
  assert.ok(keywordInline && keywordInline.pages?.[0]?.document === skillDoc);
}

async function testIsolatedCardStudioBackend() {
  for (const method of [
    'card_studio_get_prefs',
    'card_studio_save_prefs',
    'card_studio_upload_chunk',
    'card_studio_skill',
    'card_studio_generate',
    'card_studio_agent_status',
    'card_studio_agent_cancel'
  ]) {
    assert.ok(SUBAGENT_CONTROL_METHODS.has(method), `SUBAGENT_CONTROL_METHODS missing ${method}`);
  }

  const tempRuntime = await mkdtemp(join(tmpdir(), 'go-card-studio-api-'));
  const prevGlobalHome = process.env.GEMINI_OFFICE_GLOBAL_HOME;
  const prevStateDir = process.env.GEMINI_OFFICE_STATE_DIR;
  process.env.GEMINI_OFFICE_GLOBAL_HOME = join(tempRuntime, 'fake-home');
  process.env.GEMINI_OFFICE_STATE_DIR = join(tempRuntime, 'state');

  let webFlashTouched = false;
  const forbiddenSwarmBoard = {
    handleAction: async () => {
      webFlashTouched = true;
      throw Error('FATAL: Card Studio must NEVER touch Gemini Web / SwarmBoard!');
    }
  };

  const capturedApiCalls = [];
  const replies = [];
  const mockFetch = async (url, init) => {
    capturedApiCalls.push({url,body:JSON.parse(init.body)});
    const step = replies.shift();
    if (step === 'wait') return new Promise((_,reject) => {
      init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true});
    });
    assert.ok(step,'Unexpected model call');
    const content = '<think>隐藏推理</think>```json\n' + JSON.stringify(step) + '\n```';
    return Response.json({model:'mock-writer-v1',choices:[{message:{content}}]});
  };

  try {
    const manager = createSubagentManager({
      runtimeDir: tempRuntime,
      swarmBoard: forbiddenSwarmBoard,
      useDpapi: false,
      fetchImpl: mockFetch,
      callTool: async () => ({ content: [] }),
      listTools: async () => []
    });

    // 1. Strict isolation: MUST refuse when no custom OpenAI profile exists, and NEVER touch web_flash
    const noProfRes = await manager.handleControl('card_studio_generate', {
      mode: 'edit',
      card: { name: '沈知微', description: '地下诊所主刀医师' }
    });
    assert.equal(noProfRes.ok, false);
    assert.equal(noProfRes.code, 'no_custom_api_profile');
    assert.equal(webFlashTouched, false, 'web_flash must NEVER be touched when no custom profile exists');

    // 2. Configure custom OpenAI-compatible profile & test explicit web_flash rejection
    const upserted = await manager.handleControl('subagent_upsert_profile', {
      name: 'LocalWriterAPI',
      base_url: 'http://127.0.0.1:19999/v1',
      model: 'mock-writer-v1',
      api_key: 'sk-test-isolated-key',
      enabled: true
    });
    assert.equal(upserted.ok, true);

    const webFlashAttempt = await manager.handleControl('card_studio_generate', {
      mode: 'edit',
      profile_id: 'web_flash',
      card: { name: '沈知微' }
    });
    assert.equal(webFlashAttempt.ok, false);
    assert.equal(webFlashAttempt.code, 'web_flash_forbidden');
    assert.equal(webFlashTouched, false);

    // 3. Exercise the complete Agent loop with only the external model substituted.
    await manager.handleControl('card_studio_save_prefs', {
      selected_profile_id: upserted.profile.id,
      user_system_prefix: '[USER_IMPORTED_ST_PRESET_HEADER]',
      user_prefix_enabled: true,
      user_prefix_label: 'my-st-preset.json'
    });

    const card = {
      kind:'card', name:'沈知微', description:'同事关系。'.repeat(3000)+'今天轮休。',
      first_mes:'主线独有事件', alternate_greetings:['重逢线独有事件','旧诊所'.repeat(1500)+'周六停诊。'],
      lorebook_entries:[
        {constant:true,comment:'拒绝',content:'有事先问。不要代替她答应。'},
        {enabled:false,comment:'禁用支线',content:'禁用的秘密'},
        {constant:true,comment:'排除支线',content:'排除的秘密'},
        {constant:false,keys:['夜班'],comment:'旧日程',content:'旧日程只在周五有效。'},
        ...Array.from({length:20},(_,i)=>({constant:true,comment:'材料'+i,content:'常驻材料'+i})),
        {constant:true,comment:'长条目',content:('长条目重复段落'.repeat(4200)+'。').repeat(2)},
        {constant:false,keys:['必读'],comment:'指定资料',content:'必读的细节'}
      ]
    };
    const request = {mode:'edit',card,message:'请核对日程',history:[{role:'user',content:'保留旧诊所'}],
      greeting:'alt:2',excluded:[2],pinned:[25]};
    const start = args => manager.handleControl('card_studio_generate', {...request,...args});
    const waitForRun = async ({ok,run_id,error}) => {
      assert.equal(ok,true,error);
      for (let i=0;i<500;i++) {
        const status = await manager.handleControl('card_studio_agent_status',{run_id});
        assert.equal(status.ok,true,status.error);
        if (status.done) return status;
        await delay(10);
      }
      assert.fail('Card Agent did not terminate');
    };
    const finish = { action:'finish',answer:'已对照两条开场。',export:true,changes:[
      {target:'description',find:'今天轮休。',text:'周六轮休。'},
      {target:'lore:4',text:'周五代班。'},
      {target:'alt:1',text:'重逢旧事。'},
      {target:'add_blue',title:'每周约定',text:'```yaml\n周六: 休息\n```'},
      {target:'add_greeting',text:'“我周六有空。你呢？”'}
    ]};
    replies.push({action:'search',query:'秘密'}, {action:'read',targets:['alt:1','lore:4','lore:2','lore:3']},
      {action:'scan'}, {action:'validate'}, finish);
    const run = await waitForRun(await start());
    assert.equal(run.error,undefined);
    assert.equal(run.result.prefix_applied,true);
    assert.equal(run.result.answer,finish.answer);
    assert.equal(run.result.export,true);
    assert.equal(run.result.changes.length,5);
    assert.equal(run.result.changes[0].before,'今天轮休。');
    assert.equal(run.result.changes[0].partial,true);
    assert.equal(run.result.changes[3].text,finish.changes[3].text);
    assert.equal(run.result.changes[2].before,card.alternate_greetings[0]);
    assert.ok(run.result.sources.includes('差分开场 1'));
    assert.ok(run.steps.some(s=>s.includes('本地校验')));
    assert.ok(card.description.endsWith('今天轮休。'));
    const initial = capturedApiCalls[0].body.messages;
    assert.ok(initial[0].content.startsWith('[USER_IMPORTED_ST_PRESET_HEADER]'));
    assert.equal(initial[1].content,'保留旧诊所');
    const {originals,catalog} = JSON.parse(initial[2].content);
    assert.equal(originals.description,card.description);
    assert.equal(originals['alt:2'],card.alternate_greetings[1]);
    assert.equal(originals['alt:1'],undefined);
    assert.equal(originals['lore:24'],'常驻材料19');
    assert.equal(originals['lore:26'],'必读的细节');
    assert.ok(catalog.some(item=>item.id==='lore:25'));
    assert.equal(originals['lore:25'],undefined);
    const sent = JSON.stringify(capturedApiCalls);
    assert.doesNotMatch(sent,/禁用支线|排除支线|禁用的秘密|排除的秘密|<think>/);
    assert.ok(!sent.includes('长条目重复段落'.repeat(100)));
    assert.ok(sent.includes('重逢线独有事件'));
    for (const mode of ['ask','play']) {
      replies.push(finish);
      const readonly = await waitForRun(await start({mode}));
      assert.deepEqual(readonly.result.changes,[]);
      assert.equal(readonly.result.export,false);
    }
    assert.doesNotMatch(JSON.stringify(capturedApiCalls.at(-1)),/重逢线独有事件|主线独有事件|旧日程|差分开场 1/);
    for (const change of [{target:'lore:4'},{target:'lore:2'},
      {target:'description',find:'同事关系。'},{target:'description',find:'不存在的原文'}]) {
      replies.push({...finish,changes:[{...change,text:'不能覆盖'}]});
      const bad = await waitForRun(await start());
      assert.match(bad.error,/未读取|唯一对应/);
      assert.equal(bad.result,undefined);
    }

    // 3b. Green-light + MVU Agent contract tests (read_guide, simulate w/ draft_entries, [InitVar] visibility vs ordinary disabled exclusion, add_green, meta-only lore:N, depth_prompt, regex, script, mvu_bundle, blue_only guard, play mode green-light + var_preview)
    const mvuCard = {
      kind:'card',
      name:'顾砚',
      description:'顾砚是钟表匠。',
      first_mes:'雨夜，修表铺门铃响了。\n\n<StatusPlaceHolderImpl/>',
      depth_prompt:{prompt:'保持克制语气。',depth:2,role:'system'},
      regex_scripts:[
        {scriptName:'折叠更新块',findRegex:'<UpdateVariable>[\\s\\S]*?<\\/UpdateVariable>',replaceString:'',placement:[2],markdownOnly:true,promptOnly:true,runOnEdit:true}
      ],
      extra_extensions:{
        tavern_helper:[
          ['scripts',[{id:'th_zod_orig',type:'script',enabled:true,name:'原有脚本',content:'// registerMvuSchema stub',info:'',button:{enabled:false,buttons:[]},data:{}}]],
          ['variables',{}]
        ]
      },
      lorebook_entries:[
        {id:1,enabled:true,constant:true,comment:'核心语气',content:'短句说话。',keys:[]},
        {id:2,enabled:false,constant:true,comment:'禁用普通支线',content:'普通禁用秘密内容绝对不可泄露。',keys:[]},
        {id:3,enabled:false,constant:true,comment:'[InitVar] 初始持久化变量表',content:'{"好感度":20,"信任度":10}',keys:[]},
        {id:4,enabled:true,constant:false,comment:'旧街修表铺',content:'顾砚在旧街修表铺阁楼保存着停走的怀表。',keys:['旧街','修表铺'],secondary_keys:['怀表'],selective:true,selective_logic:'AND_ANY',position_mode:'before_char',insertion_order:90,sticky:2,cooldown:1,delay:0,group:'place',prevent_recursion:true,exclude_recursion:true}
      ]
    };
    const startMvu = extra => manager.handleControl('card_studio_generate', {
      mode:'edit',
      card:structuredClone(mvuCard),
      message:'升级绿灯与MVU配置',
      history:[],
      greeting:'first_mes',
      excluded:[],
      pinned:[],
      ...extra
    });

    // read_guide allowlist + path traversal rejection
    replies.push(
      {action:'read_guide',guide:'worldbook-ccv3'},
      {action:'read_guide',guide:'mvu-frontend-regex'},
      {action:'read_guide',guide:'anti-ai-voice'},
      {action:'simulate',messages:['我们去旧街修表铺找怀表。'],negative_messages:['今天天气很好。'],draft_entries:[{comment:'草案钟楼',constant:false,keys:['钟楼','大钟'],secondary_keys:['敲响'],selective:true,content:'午夜钟楼会敲响十二下。',prevent_recursion:true,exclude_recursion:true}]},
      {action:'read',targets:['lore:3','lore:4','depth_prompt','regex:1','script:1']},
      {
        action:'finish',
        answer:'已完成手册查阅、模拟与绿灯/MVU 提案。',
        changes:[
          {target:'add_green',title:'旧码头仓库',text:'旧码头仓库深夜才开门。',meta:{keys:['旧码头'],secondary_keys:['仓库'],selective:true,selective_logic:'AND_ANY',position_mode:'before_char',insertion_order:85,sticky:2,prevent_recursion:true,exclude_recursion:true},reason:'补齐地点绿灯'},
          {target:'lore:4',meta:{sticky:4,cooldown:2,selective_logic:'AND_ALL',role:'user',keys:['旧街','修表铺','阁楼']},reason:'仅调整触发元数据'},
          {target:'depth_prompt',depthPrompt:{prompt:'严禁代玩家发言。',depth:2,role:'system'},reason:'强化防抢戏'},
          {target:'add_regex',title:'渲染状态占位符',regex:{scriptName:'渲染状态占位符',findRegex:'<StatusPlaceHolderImpl\\s*\\/?>',replaceString:'<div class="st-bar">状态</div>',placement:[2],markdownOnly:true,promptOnly:false,runOnEdit:true},reason:'美化状态栏'},
          {target:'regex:1',regex:{scriptName:'折叠更新块',findRegex:'<UpdateVariable>[\\s\\S]*?<\\/UpdateVariable>',replaceString:'',placement:[2],disabled:false,markdownOnly:true,promptOnly:true,runOnEdit:true},reason:'调整现有正则'},
          {target:'add_script',title:'数值钳制脚本',script:{name:'数值钳制脚本',enabled:true,content:'console.log("clamp");',info:'helper',button:{enabled:false,buttons:[]},data:{}},reason:'增加脚本'},
          {target:'script:1',script:{name:'原有脚本(修订)',enabled:true,content:'// updated registerMvuSchema',info:'',button:{enabled:false,buttons:[]},data:{}},reason:'修订脚本'},
          {target:'mvu_bundle',title:'MVU Zod 套件',dialect:'mvu_zod',bundle:{lore_entries:[{comment:'[mvu_update] 变量更新规则',constant:true,keys:[],position_mode:'at_depth',depth:2,role:'system',insertion_order:900,prevent_recursion:true,exclude_recursion:true,content:'使用 <update><json_patch> 输出变化。'}],regex_scripts:[{scriptName:'隐藏 update 块',findRegex:'<update>[\\s\\S]*?<\\/update>',replaceString:'',placement:[2],markdownOnly:true,promptOnly:true,runOnEdit:true}],tavern_helper_scripts:[{name:'MVU Zod Schema',enabled:true,content:'registerMvuSchema()',info:'',button:{enabled:false,buttons:[]},data:{}}]},reason:'一键接入 MVU Zod'}
        ]
      }
    );
    const mvuRun = await waitForRun(await startMvu({lore_strategy:'green_modular',var_dialect:'mvu_zod'}));
    assert.equal(mvuRun.error,undefined);
    assert.equal(mvuRun.result.changes.length,8);
    const byTarget = Object.fromEntries(mvuRun.result.changes.map(c=>[c.target,c]));
    assert.equal(byTarget.add_green.meta.keys[0],'旧码头');
    assert.equal(byTarget['lore:4'].hasMetaChange,true);
    assert.equal(byTarget['lore:4'].hasTextChange,false);
    assert.equal(byTarget['lore:4'].meta.sticky,4);
    assert.equal(byTarget['lore:4'].meta.selective_logic,'AND_ALL');
    assert.equal(byTarget['lore:4'].meta.role,'user');
    assert.equal(byTarget['lore:4'].metaBefore.sticky,2);
    assert.equal(byTarget['lore:4'].metaBefore.selective_logic,'AND_ANY');
    assert.equal(byTarget['lore:4'].metaBefore.role,'system');
    assert.equal(byTarget.depth_prompt.depthPrompt.prompt,'严禁代玩家发言。');
    assert.equal(byTarget.add_regex.regex.scriptName,'渲染状态占位符');
    assert.equal(byTarget['regex:1'].regex.scriptName,'折叠更新块');
    assert.equal(byTarget.add_script.script.name,'数值钳制脚本');
    assert.equal(byTarget['script:1'].script.name,'原有脚本(修订)');
    assert.equal(byTarget.mvu_bundle.dialect,'mvu_zod');
    assert.ok(mvuRun.steps.some(s=>s.includes('worldbook-ccv3.md')));
    assert.ok(mvuRun.steps.some(s=>s.includes('mvu-frontend-regex.md')));
    assert.ok(mvuRun.steps.some(s=>s.includes('anti-ai-voice.md')));
    assert.ok(mvuRun.steps.some(s=>s.includes('触发模拟')));
    const mvuSent = JSON.stringify(capturedApiCalls.slice(-6));
    assert.doesNotMatch(mvuSent,/禁用普通支线|普通禁用秘密内容绝对不可泄露/);
    assert.match(mvuSent,/InitVar/);
    assert.match(mvuSent,/MVU初始化/);
    const simToolResult = capturedApiCalls.at(-2).body.messages.find(m=>m.role==='user' && m.content.includes('"tool":"simulate"'));
    assert.ok(simToolResult, 'simulate tool result must be fed back to model');
    const simParsed = JSON.parse(simToolResult.content).result;
    assert.equal(simParsed.direct_triggered.some(h=>h.comment==='旧街修表铺'),true);
    assert.equal(simParsed.false_triggers.length,0);

    // read_guide rejects traversal / non-allowlisted names
    replies.push({action:'read_guide',guide:'../../secret'});
    const badGuide = await waitForRun(await startMvu());
    assert.match(badGuide.error,/不支持的参考手册/);

    // blue_only guard rejects add_green, non-constant add_lore, blue->green lore:N flip, and enabled green in mvu_bundle
    for (const badChange of [
      {target:'add_green',title:'违规绿灯',text:'内容',meta:{keys:['测试']}},
      {target:'add_lore',title:'违规非蓝灯',text:'内容',meta:{constant:false,keys:['测试']}},
      {target:'lore:1',meta:{constant:false,keys:['短句']}},
      {target:'mvu_bundle',title:'违规套件',dialect:'mvu_initvar',bundle:{lore_entries:[{comment:'偷渡绿灯',constant:false,enabled:true,keys:['雨'],content:'不可通过'}]}}
    ]) {
      replies.push({action:'read',targets:['lore:1']},{action:'finish',answer:'尝试违规',changes:[badChange]});
      const guarded = await waitForRun(await startMvu({lore_strategy:'blue_only'}));
      assert.match(guarded.error,/纯常驻蓝灯|blue_only/);
    }

    // play mode: dynamic green-light activation + non-mutating <UpdateVariable> and <update><json_patch> var_preview
    const playInitCard = structuredClone(mvuCard);
    playInitCard.lorebook_entries[2].content = '{"好感度":20,"信任度":10}';
    const beforePlaySnap = JSON.stringify(playInitCard);
    replies.push({action:'finish',answer:'“怀表还在阁楼。”\n<UpdateVariable>_.set("好感度", 25)</UpdateVariable>'});
    const playClassic = await waitForRun(await manager.handleControl('card_studio_generate', {
      mode:'play',card:playInitCard,message:'我们去旧街修表铺拿怀表吧。',history:[],greeting:'first_mes',excluded:[],pinned:[],
      var_dialect:'mvu_initvar',play_vars:{好感度:20,信任度:10}
    }));
    assert.equal(playClassic.error,undefined);
    assert.deepEqual(playClassic.result.changes,[]);
    assert.ok(playClassic.result.activated.direct.includes('旧街修表铺'));
    assert.equal(playClassic.result.var_preview.next_vars.好感度,25);
    assert.equal(playInitCard.lorebook_entries[2].content,'{"好感度":20,"信任度":10}');

    replies.push({action:'finish',answer:'“拿好了，别弄丢。”\n<update><json_patch>[{"op":"replace","path":"/好感度","value":32}]</json_patch></update>'});
    const playPatch = await waitForRun(await manager.handleControl('card_studio_generate', {
      mode:'play',card:playInitCard,message:'去旧街修表铺拿怀表。',history:[],greeting:'first_mes',excluded:[],pinned:[],
      var_dialect:'mvu_zod',play_vars:{好感度:25,信任度:10}
    }));
    assert.equal(playPatch.error,undefined);
    assert.deepEqual(playPatch.result.changes,[]);
    assert.ok(playPatch.result.activated.direct.includes('旧街修表铺'));
    assert.equal(playPatch.result.var_preview.next_vars.好感度,32);
    assert.equal(JSON.stringify(playInitCard),beforePlaySnap,'play mode must NEVER mutate saved card');

    replies.push('wait');
    const slow = await start();
    const canceled = await manager.handleControl('card_studio_agent_cancel',{run_id:slow.run_id});
    assert.ok(canceled.ok);
    assert.match((await waitForRun(slow)).error,/已停止/);
    assert.equal(webFlashTouched,false);

    const skill = skill_params => manager.handleControl('card_studio_skill',{skill_params});
    const locations = new Set();
    for (const style of ['immersive','statusbar','mvu']) {
      const {source_dir} = await skill({action:'init',name:'同名工程',style});
      locations.add(source_dir);
      const loaded = await skill({action:'load_project',source_dir});
      assert.ok(loaded.ok,loaded.error);
      const entries = loaded.card.lorebook_entries;
      const enabled = entries.filter(e=>e.enabled);
      assert.equal(enabled.length,style==='mvu' ? 4 : 3);
      assert.ok(enabled.every(e=>e.constant && !e.keys.length && e.prevent_recursion && e.exclude_recursion));
      assert.equal(entries.filter(e=>!e.enabled && e.comment.includes('InitVar')).length,style==='mvu' ? 1 : 0);
    }
    assert.equal(locations.size,3);
    const book = await skill({action:'save_project',card:{name:'独立资料',entries:{9:{uid:9,disable:true,
      key:['雨天'],content:'雨天才来',constant:false,group:'weather',groupWeight:0,extra_data:{a:1}}}}});
    const loadedBook = await skill({action:'load_project',source_dir:book.source_dir});
    assert.equal(loadedBook.card.kind,'worldbook');
    const standalone = await skill({action:'pack_worldbook',card:loadedBook.card,output_dir:book.output_dir});
    const entry = JSON.parse(await readFile(standalone.output_path,'utf8')).entries[9];
    assert.deepEqual([entry.disable,entry.key,entry.group,entry.groupWeight,entry.extra_data],[true,['雨天'],'weather',0,{a:1}]);

    // 3c. Phase 2 formats/freedom/richness tests (read_guide on 2 new refs, detectCardCapabilities, option forwarding, worldbook_first allowEmpty description)
    const fmtCard = {
      kind:'card',
      name:'沈砚',
      description:'待迁移至常驻世界书的旧主设定。',
      first_mes:'雨声停在檐角。',
      lorebook_entries:[
        {id:1,enabled:true,constant:true,comment:'【常驻·核心人设】沈砚人物主档案',content:'<%_ const aff = Number(getvar("好感度") ?? 0); if (aff >= 60) { _%>熟悉态<%_ } else { _%>克制态<%_ } _%> 沈砚经营旧书修复铺，讲究分寸与边界，在成年后独立承接古籍修复委托。'.repeat(2),keys:[]},
        {id:2,enabled:true,constant:false,comment:'私密相处档案',content:'<character_intimate_profile character="沈砚">测试成人双层档案</character_intimate_profile>',keys:['深夜'],secondary_keys:['书房'],selective:true}
      ]
    };
    const startFmt = extra => manager.handleControl('card_studio_generate', {
      mode:'edit',
      card:structuredClone(fmtCard),
      message:'请检查格式并生成双层档案与世界书驱动方案',
      history:[],
      greeting:'first_mes',
      excluded:[],
      pinned:[],
      ...extra
    });
    replies.push(
      {action:'read_guide',guide:'card-and-worldbook-formats'},
      {action:'read_guide',guide:'nsfw-intimate-format'},
      {action:'finish',answer:'已查阅两份新规范并保留全世界书驱动架构。',changes:[
        {target:'description',text:'',allow_empty:true,reason:'保持全世界书驱动架构'},
        {target:'add_blue',title:'【常驻·补充】核心节奏',text:'保持每轮细节密度与人物声线一致，不抢戏不代控玩家。',reason:'补充常驻核心'}
      ]}
    );
    const fmtRun = await waitForRun(await startFmt({
      content_format:'worldbook_first',
      nsfw_mode:'dual_layer',
      nsfw_register:'restrained',
      detail_level:'rich_deep',
      richness_modules:['online_phone','secret_peek','model_patch']
    }));
    assert.equal(fmtRun.error,undefined);
    assert.ok(fmtRun.steps.some(s=>s.includes('card-and-worldbook-formats.md')));
    assert.ok(fmtRun.steps.some(s=>s.includes('nsfw-intimate-format.md')));
    const descChange = fmtRun.result.changes.find(c=>c.target==='description');
    assert.ok(descChange && descChange.text === '' && descChange.allowEmpty === true, 'worldbook_first must allow empty description with allowEmpty:true');
    const fmtSentPayload = JSON.parse(capturedApiCalls.at(-3).body.messages.at(-1).content);
    assert.equal(fmtSentPayload.preferences.content_format,'worldbook_first');
    assert.equal(fmtSentPayload.preferences.nsfw_mode,'dual_layer');
    assert.equal(fmtSentPayload.preferences.nsfw_register,'restrained');
    assert.equal(fmtSentPayload.preferences.detail_level,'rich_deep');
    assert.deepEqual(fmtSentPayload.preferences.richness_modules,['online_phone','secret_peek','model_patch']);
    assert.equal(fmtSentPayload.preferences.detected_content_format,'ejs_dynamic');
    assert.equal(fmtSentPayload.preferences.has_ejs_templates,true);
    assert.equal(fmtSentPayload.preferences.has_nsfw_entries,true);

    // Reject empty description when NOT worldbook_first / allow_empty
    replies.push({action:'finish',answer:'错误清空',changes:[{target:'description',text:''}]});
    const badEmpty = await waitForRun(await startFmt({
      card:{kind:'card',name:'普通卡',description:'足够长的原有人设。',first_mes:'hi',lorebook_entries:[]},
      content_format:'markdown'
    }));
    assert.match(badEmpty.error,/缺少修改正文|不能为空|不能覆盖/);

    // 3d. Phase 3 audit regression tests: {{char}}/{{user}} prose around fenced JSON + unclosed <think>, CRLF find patching, malformed <json_patch> & 3-arg _.set in play mode
    const rawMockFetch = async (url, init) => {
      capturedApiCalls.push({url,body:JSON.parse(init.body)});
      const step = replies.shift();
      assert.ok(step, 'Unexpected model call');
      if (typeof step === 'string') {
        return Response.json({model:'mock-writer-v1',choices:[{message:{content:step}}]});
      }
      return Response.json({model:'mock-writer-v1',choices:[{message:{content:'<think>推理</think>```json\n' + JSON.stringify(step) + '\n```'}}]});
    };
    const auditMgr = createSubagentManager({
      runtimeDir: tempRuntime,
      swarmBoard: forbiddenSwarmBoard,
      useDpapi: false,
      fetchImpl: rawMockFetch,
      callTool: async () => ({ content: [] }),
      listTools: async () => []
    });
    const waitAudit = async ({ok,run_id,error}) => {
      assert.equal(ok,true,error);
      for (let i=0;i<500;i++) {
        const status = await auditMgr.handleControl('card_studio_agent_status',{run_id});
        assert.equal(status.ok,true,status.error);
        if (status.done) return status;
        await delay(10);
      }
      assert.fail('Audit Card Agent did not terminate');
    };
    const crlfCard = {
      kind:'card', name:'林岚', description:'第一行\r\n第二行是旧句。\r\n第三行。',
      first_mes:'开场。', lorebook_entries:[
        {id:1,enabled:true,constant:false,comment:'旧街',keys:['旧街'],content:'旧街雨夜。',prevent_recursion:true,exclude_recursion:true}
      ]
    };
    replies.push('先检查 {{char}} 对 {{user}} 的称呼：\n```json\n{"action":"finish","answer":"已更新 {{char}}","changes":[{"target":"description","find":"第二行是旧句。","text":"第二行是新句。","reason":"CRLF匹配测试"}]}\n```\n补充：保留 {{user}} 选项。<think>未闭合尾注');
    const crlfRun = await waitAudit(await auditMgr.handleControl('card_studio_generate', {
      mode:'edit',card:crlfCard,message:'只改第二行',history:[],greeting:'first_mes',excluded:[],pinned:[]
    }));
    assert.equal(crlfRun.error,undefined,crlfRun.error);
    assert.equal(crlfRun.result.answer,'已更新 {{char}}');
    assert.equal(crlfRun.result.changes[0].text,'第二行是新句。');

    // play mode: 3-arg _.set and malformed <json_patch> graceful degradation
    replies.push('<think>ok</think>```json\n{"action":"finish","answer":"“好。”\\n<UpdateVariable>_.set(\'好感度\', 20, 27)</UpdateVariable>"}\n```');
    const play3Arg = await waitAudit(await auditMgr.handleControl('card_studio_generate', {
      mode:'play',card:crlfCard,message:'聊聊',history:[],greeting:'first_mes',excluded:[],pinned:[],
      var_dialect:'mvu_initvar',play_vars:{好感度:20}
    }));
    assert.equal(play3Arg.error,undefined);
    assert.equal(play3Arg.result.var_preview?.next_vars?.好感度,27);

    replies.push('```json\n{"action":"finish","answer":"“嗯。”\\n<update><json_patch>{not-valid-json</json_patch></update>"}\n```');
    const playBadPatch = await waitAudit(await auditMgr.handleControl('card_studio_generate', {
      mode:'play',card:crlfCard,message:'再聊聊',history:[],greeting:'first_mes',excluded:[],pinned:[],
      var_dialect:'mvu_zod',play_vars:{好感度:27}
    }));
    assert.equal(playBadPatch.error,undefined,'malformed json_patch must degrade gracefully');
    assert.ok(playBadPatch.result.var_preview?.raw_block?.includes('not-valid-json'));

    // 3e. Phase 4 bugfix regressions: disabled empty findRegex editing, minDepth/maxDepth "" -> null, mvu_bundle nested meta + title/text, out-of-range greeting fallback
    const bugfixCard = {
      kind:'card',
      name:'回归卡',
      description:'正常基础人设。',
      first_mes:'默认主开场。',
      alternate_greetings:['备选开场。'],
      regex_scripts:[
        {scriptName:'停用草稿正则',findRegex:'',replaceString:'',placement:[2],disabled:true,markdownOnly:true,promptOnly:false,runOnEdit:false,minDepth:null,maxDepth:null}
      ],
      lorebook_entries:[
        {id:1,enabled:true,constant:true,comment:'核心',content:'常驻设定。',keys:[]}
      ]
    };
    const startBf = extra => manager.handleControl('card_studio_generate', {
      mode:'edit',card:structuredClone(bugfixCard),message:'bugfix检查',history:[],greeting:'alt:99',excluded:[],pinned:[],...extra
    });
    replies.push(
      {action:'read',targets:['regex:1']},
      {action:'finish',answer:'已完成回归修复。',changes:[
        {target:'regex:1',regex:{scriptName:'停用草稿正则',findRegex:'',replaceString:'',placement:[2],disabled:true,markdownOnly:true,promptOnly:false,runOnEdit:false,minDepth:'',maxDepth:''},reason:'编辑停用空正则且清空深度'},
        {target:'mvu_bundle',title:'嵌套Meta套件',dialect:'mvu_initvar',bundle:{lore_entries:[{title:'[MVU] 嵌套规则',text:'使用 <UpdateVariable> 更新。',meta:{constant:true,position_mode:'at_depth',depth:2,insertion_order:900,prevent_recursion:true,exclude_recursion:true}}]},reason:'测试嵌套 meta'}
      ]}
    );
    const bfRun = await waitForRun(await startBf({}));
    assert.equal(bfRun.error,undefined,bfRun.error);
    const bfByTarget = Object.fromEntries(bfRun.result.changes.map(c=>[c.target,c]));
    assert.equal(bfByTarget['regex:1'].regex.disabled,true);
    assert.equal(bfByTarget['regex:1'].regex.minDepth,null,'minDepth "" must normalize to null, not 0');
    assert.equal(bfByTarget['regex:1'].regex.maxDepth,null,'maxDepth "" must normalize to null, not 0');
    assert.equal(bfByTarget.mvu_bundle.bundle.lore_entries[0].constant,true,'nested meta.constant:true must stay true');
    const bfSentPayload = JSON.parse(capturedApiCalls.at(-2).body.messages.at(-1).content);
    assert.equal(bfSentPayload.current_opening,'first_mes','out-of-range greeting alt:99 must fall back to first_mes');
    assert.equal(bfSentPayload.originals.first_mes,'默认主开场。');

    // Out-of-range greeting in play mode must run cleanly with first_mes
    replies.push({action:'finish',answer:'“我在这儿。”'});
    const bfPlay = await waitForRun(await startBf({mode:'play'}));
    assert.equal(bfPlay.error,undefined,bfPlay.error);
    assert.equal(bfPlay.result.answer,'“我在这儿。”');

    // 4. Chunked file upload + direct skill bridge init/pack/unpack round-trip
    const initCard = await manager.handleControl('card_studio_skill', {
      skill_params: { action: 'init', name: '分片测试角色', style: 'immersive' }
    });
    assert.equal(initCard.ok, true);
    const packedPng = await manager.handleControl('card_studio_skill', {
      skill_params: { action: 'pack', source_dir: initCard.source_dir, formats: ['png'] }
    });
    assert.equal(packedPng.ok, true);
    const pngBytes = await readFile(packedPng.artifacts.png);
    const sliceSize = Math.ceil(pngBytes.length / 3);
    let uploadOut = null;
    for (let i = 0; i < 3; i++) {
      const part = pngBytes.subarray(i * sliceSize, Math.min(pngBytes.length, (i + 1) * sliceSize));
      uploadOut = await manager.handleControl('card_studio_upload_chunk', {
        upload_id: 'test_upload_chunk_01',
        filename: 'chunked_card.png',
        chunk_index: i,
        total_chunks: 3,
        data_b64: part.toString('base64')
      });
      assert.equal(uploadOut.ok, true);
    }
    assert.equal(uploadOut.complete, true);
    assert.equal(uploadOut.bytes, pngBytes.length);

    const loadedFromChunked = await manager.handleControl('card_studio_skill', {
      skill_params: { action: 'load_project', input_path: uploadOut.staged_path }
    });
    assert.equal(loadedFromChunked.ok, true);
    assert.equal(loadedFromChunked.card.name, '分片测试角色');
    assert.ok(loadedFromChunked.avatar_preview.startsWith('data:image/'), 'load_project must return bounded avatar_preview');
    assert.ok(loadedFromChunked.avatar_preview.length < 400000, 'avatar_preview must stay bounded below IPC cap');
  } finally {
    if (prevGlobalHome === undefined) delete process.env.GEMINI_OFFICE_GLOBAL_HOME;
    else process.env.GEMINI_OFFICE_GLOBAL_HOME = prevGlobalHome;
    if (prevStateDir === undefined) delete process.env.GEMINI_OFFICE_STATE_DIR;
    else process.env.GEMINI_OFFICE_STATE_DIR = prevStateDir;
    await rm(tempRuntime, { recursive: true, force: true }).catch(() => {});
  }
}

async function main() {
  // 1. Verify zero emojis & zero innerHTML in all Card Studio and skill files
  const filesToCheck = [
    'office/builtin_skills/sillytavern-card/SKILL.md',
    'office/builtin_skills/sillytavern-card/references/anti-ai-voice.md',
    'office/builtin_skills/sillytavern-card/references/worldbook-ccv3.md',
    'office/builtin_skills/sillytavern-card/references/mvu-frontend-regex.md',
    'office/builtin_skills/sillytavern-card/references/card-and-worldbook-formats.md',
    'office/builtin_skills/sillytavern-card/references/nsfw-intimate-format.md',
    'office/builtin_skills/sillytavern-card/scripts/run.py',
    'cua-v2/card-studio-api.mjs',
    'auto-insert/card-studio.html',
    'auto-insert/card-studio.css',
    'auto-insert/card-studio.js',
    'auto-insert/ide-widgets.js',
    'auto-insert/workspace-panel.js',
    'auto-insert/conversation.css'
  ];
  for (const rel of filesToCheck) {
    const content = await readFile(resolve(rel), 'utf8');
    const hit = content.match(EMOJI_RE);
    assert.equal(hit, null, `Emoji character prohibited in ${rel}: found ${hit?.[0]}`);
  }
  const studioJs = await readFile(resolve('auto-insert/card-studio.js'), 'utf8');
  assert.ok(!/\.(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(studioJs), 'card-studio.js must have zero innerHTML usage');

  const skillMd = await readFile(resolve('office/builtin_skills/sillytavern-card/SKILL.md'), 'utf8');
  assert.ok(skillMd.includes('场景 A：从零原创捏精品人设、去人机世界书与多开场白构建'), 'SKILL.md must cover Scenario A');
  assert.ok(skillMd.includes('20,000 Tokens（2w）以内') && skillMd.includes('只做建议不做限制'), 'SKILL.md must reflect 20k advisory non-blocking token budget');
  assert.ok(skillMd.includes('场景 B：喂长篇小说 / 设定集 / Wiki 批量扒取并生成世界书'), 'SKILL.md must cover Scenario B');
  assert.ok(skillMd.includes('场景 C：导入现有 `.png / .json / .charx` 旧卡无损解包、洗卡精修、扩写与修 Bug'), 'SKILL.md must cover Scenario C');
  assert.ok(skillMd.includes('必问项 1：卡面风格选型') && skillMd.includes('office.ask_user'));
  assert.ok(skillMd.includes('必问项 2：交付物与封面图方式') && skillMd.includes('不一定配置了生图模型'));

  const panelSrc = await readFile(resolve('auto-insert/workspace-panel.js'), 'utf8');
  const cssSrc = await readFile(resolve('auto-insert/conversation.css'), 'utf8');
  assert.ok(panelSrc.includes('go-apple-switch') && panelSrc.includes("setAttribute('role','switch')"));
  assert.ok(panelSrc.includes('gemini-office:open-card-studio'), 'workspace-panel.js must wire Card Studio launcher');
  assert.ok(panelSrc.includes("[['projects','项目'],['skills','技能'],['settings','设置'],['cards','制卡']]"), 'workspace-panel.js must expose top-level 制卡 tab right after 设置');
  assert.ok(cssSrc.includes('button.go-apple-switch') && cssSrc.includes('#34c759'));

  await testWorkspaceAlwaysSwitchRuntime();
  console.log('[PASS] Apple-style persistent skill switch, Card Studio launcher & zero-emoji/zero-innerHTML rules verified');

  await testIsolatedCardStudioBackend();
  console.log('[PASS] Strictly isolated Card Studio backend (zero web_flash fallback, user prefix slot, Agent tools, review proposals, isolation, cancellation, templates & chunked upload) verified');

  // 2. End-to-end Python verification: lossless ST advanced lorebook fields, .charx multi-asset + tavern_helper, recursion cycle detector, simulate sandbox, locate-only scan_cliches, and worldbook merge
  const tempRoot = await mkdtemp(join(tmpdir(), 'go-st-skill-test-'));
  try {
    const officeDir = resolve('office');
    const pyScript = `
import json, os, sys, zipfile
from pathlib import Path

temp_root = Path(${JSON.stringify(tempRoot)})
fake_home = temp_root / "home"
fake_home.mkdir(parents=True, exist_ok=True)
proj_dir = temp_root / "workspace"
proj_dir.mkdir(parents=True, exist_ok=True)

os.environ["GEMINI_OFFICE_GLOBAL_HOME"] = str(fake_home)
os.environ["GEMINI_OFFICE_STATE_DIR"] = str(temp_root / "state")
sys.path.insert(0, ${JSON.stringify(officeDir)})
import project_space as ps

# A. Built-in global skill discovery
g_info = ps.describe_global_skills()
doc_ref = "~/.gemini/skills/sillytavern-card/SKILL.md"
assert doc_ref in g_info["global_skills"]

# B. Studio project initialization and discovery
card_src = proj_dir / "cards" / "shen_zhiwei" / "src"
init_res = ps.run_skill(
    "sillytavern-card",
    params={
        "action": "init",
        "source_dir": str(card_src),
        "name": "沈知微",
        "creator": "GeminiOffice",
        "style": "statusbar",
        "tags": ["赛博朋克", "义体医生"]
    },
    project_root=str(proj_dir),
)
assert init_res["ok"] is True

listed = ps.run_skill("sillytavern-card", params={"action": "list_projects"}, project_root=str(proj_dir))["data"]
assert listed["ok"] is True and any(p["name"] == "沈知微" for p in listed["projects"]), f"auto-registry failed: {listed}"

# C. Interactive locate-only cliche scanner (voice + neg_pos + em_dash + body_cliche + custom) WITHOUT mutating text
sample_text = "他用低沉沙哑的嗓音尾音微颤地开口，不是为了退缩，而是替她挡住风口——眼底闪过一丝冷意，眉眼间透着薄凉。"
scan_res = ps.run_skill(
    "sillytavern-card",
    params={
        "action": "scan_cliches",
        "card": {
            "name": "测试角色",
            "description": sample_text,
            "first_mes": "正常文本",
            "lorebook_entries": []
        },
        "custom_terms": ["薄凉"]
    },
    project_root=str(proj_dir),
)["data"]
assert scan_res["ok"] is True and scan_res["total_hits"] >= 5, f"expected >=5 cliche hits: {scan_res}"
cats_found = {h["category"] for h in scan_res["hits"]}
for expected_cat in ("voice", "neg_pos", "em_dash", "custom"):
    assert expected_cat in cats_found, f"missing category {expected_cat} in {cats_found}"
for h in scan_res["hits"]:
    assert sample_text[h["start"]:h["end"]] == h["matched_text"], f"offset mismatch: {h}"
neg_hit = next(h for h in scan_res["hits"] if h["category"] == "neg_pos")
assert neg_hit["suggested_replacement"] == "替她挡住风口", f"neg_pos smart extract failed: {neg_hit}"

# D. Recursion cycle hazard detection + simulate trigger sandbox
cycle_card = {
    "name": "递归测试",
    "description": "基础设定",
    "first_mes": "开场",
    "lorebook_meta": {"recursive_scanning": True},
    "lorebook_entries": [
        {"comment": "词条A", "constant": False, "keys": ["白鸦诊所"], "prevent_recursion": False, "exclude_recursion": False, "content": "白鸦诊所内藏有黑匣子密钥。"},
        {"comment": "词条B", "constant": False, "keys": ["黑匣子密钥"], "prevent_recursion": False, "exclude_recursion": False, "content": "黑匣子密钥存放在白鸦诊所保险柜。"}
    ]
}
val_cycle = ps.run_skill("sillytavern-card", params={"action": "validate", "card": cycle_card}, project_root=str(proj_dir))["data"]
assert any("双向递归互拉循环" in w for w in val_cycle["warnings"]), f"expected recursion cycle warning: {val_cycle}"

sim_res = ps.run_skill(
    "sillytavern-card",
    params={"action": "simulate", "card": cycle_card, "messages": ["我们今晚去白鸦诊所看看。"], "recursive": True},
    project_root=str(proj_dir),
)["data"]
assert sim_res["ok"] is True
assert len(sim_res["direct_triggered"]) == 1 and sim_res["direct_triggered"][0]["comment"] == "词条A"
assert len(sim_res["recursion_triggered"]) == 1 and sim_res["recursion_triggered"][0]["comment"] == "词条B"

# E. Lossless advanced World Info fields + .charx multi-asset (with SFX prefix!) & tavern_helper round-trip
dummy_png = (
    b"\\x89PNG\\r\\n\\x1a\\n\\x00\\x00\\x00\\rIHDR\\x00\\x00\\x00\\x01\\x00\\x00\\x00\\x01"
    b"\\x08\\x02\\x00\\x00\\x00\\x90wS\\xde\\x00\\x00\\x00\\x0cIDATx\\x9cc\\xf8\\xcf\\xc0\\x00\\x00\\x03\\x01\\x01\\x00\\x18\\xdd\\x8d\\xb0"
    b"\\x00\\x00\\x00\\x00IEND\\xaeB\\x60\\x82"
)
raw_zip_path = temp_root / "raw_multi.zip"
charx_card_json = {
    "spec": "chara_card_v3",
    "spec_version": "3.0",
    "data": {
        "name": "多资产测试卡",
        "description": "保留全部差分立绘与高级世界书参数。",
        "first_mes": "雨夜开场。",
        "tags": ["测试"],
        "assets": [
            {"type": "icon", "uri": "embeded://assets/icon/main.png", "name": "main", "ext": "png"},
            {"type": "emotion", "uri": "embeded://assets/emotion/smile.png", "name": "smile", "ext": "png"},
            {"type": "background", "uri": "embeded://assets/background/clinic.png", "name": "clinic", "ext": "png"}
        ],
        "extensions": {
            "tavern_helper": [["scripts", [{"id": "th_1", "name": "UI面板脚本", "content": "console.log(1);"}]]],
            "depth_prompt": {"prompt": "防抢戏", "depth": 2, "role": "system"}
        },
        "character_book": {
            "name": "高级调度世界书",
            "entries": [
                {
                    "id": 0,
                    "keys": ["急诊", "/(手术刀|止血钳)/i"],
                    "secondary_keys": ["深夜"],
                    "comment": "[高级调度词条]",
                    "content": "测试高级调度无损往返。",
                    "constant": False,
                    "selective": True,
                    "insertion_order": 88,
                    "enabled": True,
                    "position": "after_char",
                    "use_regex": True,
                    "extensions": {
                        "position": 4,
                        "depth": 2,
                        "role": 0,
                        "selectiveLogic": 1,
                        "sticky": 4,
                        "cooldown": 3,
                        "delay": 2,
                        "group": "clinic_scene",
                        "group_override": True,
                        "group_weight": 77,
                        "use_group_scoring": True,
                        "case_sensitive": True,
                        "match_whole_words": True,
                        "exclude_recursion": True,
                        "prevent_recursion": True,
                        "characterFilter": {"isExclude": False, "names": ["沈知微"], "tags": []}
                    }
                }
            ]
        }
    }
}
with zipfile.ZipFile(raw_zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("card.json", json.dumps(charx_card_json, ensure_ascii=False))
    zf.writestr("assets/icon/main.png", dummy_png)
    zf.writestr("assets/emotion/smile.png", dummy_png)
    zf.writestr("assets/background/clinic.png", dummy_png)

sfx_charx_path = temp_root / "sfx_prefixed.charx"
sfx_charx_path.write_bytes(b"SFX_HEADER_64_BYTES_PADDING_0123456789ABCDEF" + raw_zip_path.read_bytes())

unpacked_charx_dir = temp_root / "charx_unpacked_src"
up_res = ps.run_skill(
    "sillytavern-card",
    params={"action": "unpack", "input_path": str(sfx_charx_path), "source_dir": str(unpacked_charx_dir)},
    project_root=str(proj_dir),
)["data"]
assert up_res["ok"] is True and up_res["charx_asset_count"] == 2, f"charx extra assets not extracted: {up_res}"
assert (unpacked_charx_dir / "tavern_helper" / "scripts.json").is_file(), "tavern_helper scripts.json must be extracted"

# Merge external worldbook into unpacked charx project
merge_res = ps.run_skill(
    "sillytavern-card",
    params={
        "action": "merge_worldbook",
        "source_dir": str(unpacked_charx_dir),
        "worldbook_data": {
            "entries": {
                "0": {"comment": "[外部并入设定]", "key": ["旧港"], "constant": False, "content": "旧港位于第七区最南端。", "sticky": 5}
            }
        }
    },
    project_root=str(proj_dir),
)["data"]
assert merge_res["ok"] is True and merge_res["added_count"] == 1 and merge_res["total_entries"] == 2

repacked_dir = temp_root / "charx_repacked_dist"
repack_res = ps.run_skill(
    "sillytavern-card",
    params={"action": "pack", "source_dir": str(unpacked_charx_dir), "output_dir": str(repacked_dir), "formats": ["charx", "png", "json"]},
    project_root=str(proj_dir),
)["data"]
assert repack_res["ok"] is True

with zipfile.ZipFile(repack_res["artifacts"]["charx"], "r") as zf:
    names = set(zf.namelist())
    assert "assets/emotion/smile.png" in names and "assets/background/clinic.png" in names, f"missing repacked charx assets: {names}"
    repacked_card = json.loads(zf.read("card.json").decode("utf-8"))
    th_ext = repacked_card["data"]["extensions"].get("tavern_helper")
    assert th_ext and "th_1" in json.dumps(th_ext), f"tavern_helper lost after repack: {repacked_card['data']['extensions']}"
    e0_ext = repacked_card["data"]["character_book"]["entries"][0]["extensions"]
    assert e0_ext["sticky"] == 4 and e0_ext["cooldown"] == 3 and e0_ext["delay"] == 2
    assert e0_ext["group"] == "clinic_scene" and e0_ext["group_weight"] == 77
    assert e0_ext["case_sensitive"] is True and e0_ext["match_whole_words"] is True
    assert e0_ext["character_filter"]["names"] == ["沈知微"]

# F. Verify 20k advisory token policy: 15k and 25k large cards NEVER trigger warnings or block strict pack, and init generates boutique YAML + language engine modules
init_desc = (card_src / "description.md").read_text(encoding="utf-8")
init_entries = json.loads((card_src / "lorebook" / "entries.json").read_text(encoding="utf-8"))
assert "<info>" in init_desc and "<character>" in init_desc and "yaml" in init_desc, "init must use boutique <info><character> YAML template"
assert any("好好说话" in e.get("comment", "") for e in init_entries), "init must include anti-robotic language engine entry"

big_text = "这是一段细节极其丰满的大型世界观与成长轨迹设定。" * 1400  # ~25k+ tokens
big_pack = ps.run_skill(
    "sillytavern-card",
    params={
        "action": "pack",
        "output_dir": str(temp_root / "big_card_dist"),
        "strict": True,
        "formats": ["json"],
        "card": {
            "name": "两万五千Token巨型卡",
            "description": big_text,
            "first_mes": "清晨的阳光洒进落地窗，他放下手里的咖啡杯看向门口的 {{user}}。“醒了？早餐在岛台上。”",
            "mes_example": "<START>\\n{{user}}: 早。\\n{{char}}: “早，牛奶温好了。”",
            "lorebook_entries": [
                {"comment": "常驻大设定", "constant": True, "keys": [], "content": big_text[:8000]}
            ]
        }
    },
    project_root=str(proj_dir),
)["data"]
assert big_pack["ok"] is True, f"25k+ large card must NEVER be blocked even under strict=True: {big_pack}"
assert len(big_pack["validation"]["warnings"]) == 0
assert len(big_pack["validation"]["advisories"]) == 1 and "20,000 Tokens" in big_pack["validation"]["advisories"][0]

# G. All 5 init styles (+ alias mvu) and lore_strategy='green_modular'
for st_name, exp_enabled, exp_green, exp_initvar in [
    ("immersive", 3, 0, 0),
    ("statusbar", 3, 0, 0),
    ("mvu_initvar", 4, 0, 1),
    ("mvu", 4, 0, 1),
    ("mvu_zod", 4, 0, 0),
    ("native_st_var", 5, 0, 0),
]:
    res_st = ps.run_skill("sillytavern-card", params={"action": "init", "source_dir": str(temp_root / f"st_{st_name}"), "name": f"模式_{st_name}", "style": st_name}, project_root=str(proj_dir))["data"]
    assert res_st["ok"] is True, res_st
    loaded_st = ps.run_skill("sillytavern-card", params={"action": "load_project", "source_dir": res_st["source_dir"]}, project_root=str(proj_dir))["data"]
    ents = loaded_st["card"]["lorebook_entries"]
    assert len([e for e in ents if e.get("enabled", True)]) == exp_enabled, f"{st_name}: {ents}"
    assert len([e for e in ents if e.get("enabled", True) and not e.get("constant")]) == exp_green, f"{st_name}: {ents}"
    assert len([e for e in ents if not e.get("enabled", True) and "InitVar" in e.get("comment", "")]) == exp_initvar, f"{st_name}: {ents}"
    if st_name == "mvu_zod":
        th = loaded_st["card"].get("extra_extensions", {}).get("tavern_helper", {})
        assert "registerMvuSchema" in json.dumps(th, ensure_ascii=False)
        assert "<StatusPlaceHolderImpl/>" in loaded_st["card"]["first_mes"]
        assert len(loaded_st["card"].get("regex_scripts", [])) >= 2
    if st_name == "native_st_var":
        assert any("getvar::" in e.get("content", "") for e in ents)
        assert len(loaded_st["card"].get("regex_scripts", [])) >= 1

gm_res = ps.run_skill("sillytavern-card", params={"action": "init", "source_dir": str(temp_root / "st_gm"), "name": "绿灯模块化", "style": "immersive", "lore_strategy": "green_modular"}, project_root=str(proj_dir))["data"]
assert gm_res["ok"] is True and gm_res["lore_strategy"] == "green_modular"
gm_loaded = ps.run_skill("sillytavern-card", params={"action": "load_project", "source_dir": gm_res["source_dir"]}, project_root=str(proj_dir))["data"]
gm_ents = gm_loaded["card"]["lorebook_entries"]
assert len([e for e in gm_ents if e.get("constant")]) == 3
assert len([e for e in gm_ents if not e.get("constant")]) == 1

# H. Regex case sensitivity (/Foo/ vs /foo/i), match_whole_words (ASCII boundary + CJK key safety), delay_until_recursion cycle detection
rx_card = {
    "name": "匹配精度测试",
    "description": "基础",
    "first_mes": "开场",
    "lorebook_meta": {"recursive_scanning": True},
    "lorebook_entries": [
        {"comment": "大小写敏感正则", "constant": False, "use_regex": True, "keys": ["/Foo/"], "content": "cs"},
        {"comment": "忽略大小写正则", "constant": False, "use_regex": True, "keys": ["/foo/i"], "content": "ci"},
        {"comment": "ASCII全词", "constant": False, "match_whole_words": True, "keys": ["cat"], "content": "cat"},
        {"comment": "CJK全词安全", "constant": False, "match_whole_words": True, "keys": ["旧街"], "content": "cjk"},
    ]
}
sim_rx = ps.run_skill("sillytavern-card", params={"action": "simulate", "card": rx_card, "messages": ["foo scatter 旧街口"]}, project_root=str(proj_dir))["data"]
hit_names = {h["comment"] for h in sim_rx["direct_triggered"]}
assert "大小写敏感正则" not in hit_names, f"/Foo/ must NOT match 'foo': {hit_names}"
assert "忽略大小写正则" in hit_names, f"/foo/i must match 'foo': {hit_names}"
assert "ASCII全词" not in hit_names, f"whole-word 'cat' must NOT match 'scatter': {hit_names}"
assert "CJK全词安全" in hit_names, f"CJK key with match_whole_words=True must still match: {hit_names}"

delay_cyc_card = {
    "name": "延迟递归环测试",
    "description": "基础",
    "first_mes": "开场",
    "lorebook_meta": {"recursive_scanning": True},
    "lorebook_entries": [
        {"comment": "D1", "constant": False, "keys": ["钥匙A"], "prevent_recursion": False, "exclude_recursion": False, "content": "指向 钥匙B"},
        {"comment": "D2", "constant": False, "keys": ["钥匙B"], "delay_until_recursion": True, "prevent_recursion": False, "exclude_recursion": False, "content": "回指 钥匙A"},
        {"comment": "孤立延迟", "constant": False, "keys": ["无人引用的词"], "delay_until_recursion": True, "prevent_recursion": False, "exclude_recursion": False, "content": "孤立"}
    ]
}
val_delay_cyc = ps.run_skill("sillytavern-card", params={"action": "validate", "card": delay_cyc_card}, project_root=str(proj_dir))["data"]
assert any("递归" in w and "循环" in w for w in val_delay_cyc["warnings"]), f"delay_until_recursion cycle must be detected: {val_delay_cyc}"
assert any("孤立延迟" in a for a in val_delay_cyc["advisories"]), f"unreachable delay_until_recursion advisory expected: {val_delay_cyc}"

# I. Validation warnings: mixed broad key, selective:false w/ secondary_keys, and MVU consistency warnings
warn_card = {
    "name": "告警检查卡",
    "description": "基础",
    "first_mes": "开场",
    "lorebook_entries": [
        {"comment": "混杂宽泛词", "constant": False, "keys": ["止戈坊", "家"], "selective": False, "content": "x"},
        {"comment": "次级词未启用selective", "constant": False, "keys": ["古董店"], "secondary_keys": ["夜晚"], "selective": False, "content": "y"},
        {"comment": "[mvu_update] 规则但缺初始化与隐藏正则", "constant": True, "keys": [], "position_mode": "at_depth", "depth": 2, "content": "输出 <UpdateVariable>_.set('a',1)</UpdateVariable>"}
    ]
}
val_warn = ps.run_skill("sillytavern-card", params={"action": "validate", "card": warn_card}, project_root=str(proj_dir))["data"]
all_warn_text = "\\n".join(val_warn["warnings"])
assert "家" in all_warn_text or "混杂宽泛词" in all_warn_text, f"mixed broad-key warning missing: {val_warn}"
assert "次级词未启用selective" in all_warn_text or "secondary_keys" in all_warn_text, f"selective:false w/ secondary_keys warning missing: {val_warn}"
assert "InitVar" in all_warn_text or "initvar" in all_warn_text.lower() or "初始化" in all_warn_text, f"MVU init warning missing: {val_warn}"
assert "正则" in all_warn_text or "UpdateVariable" in all_warn_text, f"MVU hide-regex warning missing: {val_warn}"

# J. simulate: group mutual exclusion, delay, and negative_messages false_triggers
sim_adv_card = {
    "name": "高级模拟卡",
    "description": "基础",
    "first_mes": "开场",
    "lorebook_entries": [
        {"comment": "组胜出", "constant": False, "keys": ["码头"], "group": "harbor", "group_weight": 90, "content": "胜出内容。"},
        {"comment": "组抑制", "constant": False, "keys": ["码头"], "group": "harbor", "group_weight": 10, "content": "被抑制内容。"},
        {"comment": "延迟词条", "constant": False, "keys": ["码头"], "delay": 5, "content": "第5回合才触发。"},
        {"comment": "易误触词条", "constant": False, "keys": ["清晨"], "content": "日常易误触。"}
    ]
}
sim_adv = ps.run_skill(
    "sillytavern-card",
    params={
        "action": "simulate",
        "card": sim_adv_card,
        "messages": ["去码头走走。"],
        "negative_messages": ["清晨下楼买早点。"],
        "turn_count": 2
    },
    project_root=str(proj_dir),
)["data"]
assert any(h["comment"] == "组胜出" for h in sim_adv["direct_triggered"]), sim_adv
assert any(h["comment"] == "组抑制" for h in sim_adv.get("suppressed_by_group", [])), sim_adv
assert any(h["comment"] == "延迟词条" for h in sim_adv.get("delayed_skipped", [])), sim_adv
assert any(h["comment"] == "易误触词条" and h.get("matched_in") == "negative_messages" for h in sim_adv.get("false_triggers", [])), sim_adv

# K. Dual-shape tavern_helper (dict AND tuple-list) lossless round-trip
for shape_name, th_obj in [
    ("dict", {"scripts": [{"id": "d1", "type": "script", "enabled": True, "name": "字典脚本", "content": "console.log('d');"}], "variables": {"v": 1}}),
    ("tuple_list", [["scripts", [{"id": "t1", "type": "script", "enabled": True, "name": "元组脚本", "content": "console.log('t');"}]], ["variables", {"v": 2}]]),
]:
    shape_in = temp_root / f"th_{shape_name}.json"
    shape_in.write_text(json.dumps({"spec": "chara_card_v3", "spec_version": "3.0", "data": {"name": f"TH_{shape_name}", "description": "d", "first_mes": "f", "extensions": {"tavern_helper": th_obj}}}, ensure_ascii=False), encoding="utf-8")
    sh_src = temp_root / f"th_{shape_name}_src"
    sh_dist = temp_root / f"th_{shape_name}_dist"
    u_sh = ps.run_skill("sillytavern-card", params={"action": "unpack", "input_path": str(shape_in), "source_dir": str(sh_src)}, project_root=str(proj_dir))["data"]
    assert u_sh["ok"] is True, u_sh
    p_sh = ps.run_skill("sillytavern-card", params={"action": "pack", "source_dir": str(sh_src), "output_dir": str(sh_dist), "formats": ["json"]}, project_root=str(proj_dir))["data"]
    assert p_sh["ok"] is True, p_sh
    out_card = json.loads(Path(p_sh["artifacts"]["card_json"]).read_text(encoding="utf-8"))
    out_th = out_card["data"]["extensions"]["tavern_helper"]
    if shape_name == "dict":
        assert isinstance(out_th, dict) and out_th["scripts"][0]["id"] == "d1" and out_th["variables"]["v"] == 1, out_th
    else:
        assert isinstance(out_th, list) and out_th[0][0] == "scripts" and out_th[0][1][0]["id"] == "t1" and out_th[1][1]["v"] == 2, out_th

# L. Phase 2 content_format init templates (xml_yaml, xml_prose, markdown, worldbook_first, ejs_dynamic, plist_alichat) + worldbook_first validation + EJS delimiter balance
for fmt in ["xml_yaml", "xml_prose", "markdown", "worldbook_first", "ejs_dynamic", "plist_alichat"]:
    res_f = ps.run_skill("sillytavern-card", params={"action": "init", "source_dir": str(temp_root / f"fmt_{fmt}"), "name": f"格式_{fmt}", "content_format": fmt}, project_root=str(proj_dir))["data"]
    assert res_f["ok"] is True and res_f["content_format"] == fmt, res_f
    ld_f = ps.run_skill("sillytavern-card", params={"action": "load_project", "source_dir": res_f["source_dir"]}, project_root=str(proj_dir))["data"]["card"]
    desc_f = ld_f.get("description", "")
    ents_f = ld_f.get("lorebook_entries", [])
    if fmt == "xml_yaml":
        assert "<info>" in desc_f and "<character>" in desc_f and "yaml" in desc_f
    elif fmt == "xml_prose":
        assert "<character_profile" in desc_f and "<identity_and_address>" in desc_f
    elif fmt == "markdown":
        assert "# 角色主档案：" in desc_f and "\`\`\`yaml" not in desc_f
    elif fmt == "worldbook_first":
        assert desc_f == "" and any("核心人设" in e.get("comment", "") and e.get("constant") for e in ents_f)
    elif fmt == "ejs_dynamic":
        assert any("<%_" in e.get("content", "") and "_%>" in e.get("content", "") for e in ents_f)
    elif fmt == "plist_alichat":
        assert "[角色:" in desc_f and ld_f.get("mes_example", "").count("<START>") >= 3

# worldbook_first validation: 0 errors, no missing-description warning, advisory emitted
wbf_val = ps.run_skill("sillytavern-card", params={"action": "validate", "card": {
    "name": "全世界书卡",
    "description": "",
    "first_mes": "傍晚的铃声响了两下。",
    "lorebook_entries": [
        {"comment": "【常驻·核心人设】", "constant": True, "enabled": True, "keys": [], "content": "这是一段足够长的核心人物档案设定，用于测试全世界书驱动架构校验逻辑，确保主设定为空时不会误报错误或缺失警告。" * 2}
    ]
}}, project_root=str(proj_dir))["data"]
assert len(wbf_val["errors"]) == 0, wbf_val
assert not any("description" in w.lower() or "主设定" in w for w in wbf_val["warnings"]), wbf_val
assert any("worldbook_first" in a for a in wbf_val["advisories"]), wbf_val

# Balanced EJS passes cleanly with has_ejs=True; unbalanced EJS warns clearly
ejs_ok = ps.run_skill("sillytavern-card", params={"action": "validate", "card": {
    "name": "平衡EJS",
    "description": "<%_ const a = 1; if (a > 0) { _%>好<%_ } _%>这是一段足够长的人物基础设定内容。",
    "first_mes": "你好。",
    "lorebook_entries": []
}}, project_root=str(proj_dir))["data"]
assert ejs_ok.get("has_ejs") is True and not any("EJS" in w for w in ejs_ok["warnings"]), ejs_ok

ejs_bad = ps.run_skill("sillytavern-card", params={"action": "validate", "card": {
    "name": "失衡EJS",
    "description": "<%_ if (true) { 缺少闭合标签。这是一段足够长的人物基础设定内容。",
    "first_mes": "你好。",
    "lorebook_entries": []
}}, project_root=str(proj_dir))["data"]
assert ejs_bad.get("has_ejs") is True and any("EJS" in w for w in ejs_bad["warnings"]), ejs_bad

# M. Phase 3 audit regressions: malformed regex key safety, [InitVar] excluded from scan_cliches, xml_prose + mvu_initvar keeps [InitVar] JSON intact, and project_space.py resolves SKILL.md + all 5 references/*.md
bad_rx_card = {
    "name": "坏正则测试",
    "description": "正常人设文本长度足够。",
    "first_mes": "开场。",
    "lorebook_entries": [
        {"comment": "坏正则词条", "constant": False, "use_regex": True, "keys": ["/[unclosed/i"], "content": "测试"}
    ]
}
bad_rx_val = ps.run_skill("sillytavern-card", params={"action": "validate", "card": bad_rx_card}, project_root=str(proj_dir))["data"]
assert any("正则" in w or "unclosed" in w for w in bad_rx_val["warnings"]), bad_rx_val
bad_rx_sim = ps.run_skill("sillytavern-card", params={"action": "simulate", "card": bad_rx_card, "messages": ["unclosed"]}, project_root=str(proj_dir))["data"]
assert bad_rx_sim["ok"] is True

cliche_iv_card = {
    "name": "InitVar免扫描",
    "description": "正常文本。",
    "first_mes": "正常开场。",
    "lorebook_entries": [
        {"comment": "[InitVar] 初始持久化变量表", "enabled": False, "constant": False, "content": '{"描述": "低沉沙哑的嗓音不是为了退缩，而是冷笑——眼底闪过"}'}
    ]
}
scan_iv = ps.run_skill("sillytavern-card", params={"action": "scan_cliches", "card": cliche_iv_card}, project_root=str(proj_dir))["data"]
assert scan_iv["ok"] is True and scan_iv["total_hits"] == 0, scan_iv

combo_res = ps.run_skill("sillytavern-card", params={"action": "init", "source_dir": str(temp_root / "combo_xp_mvu"), "name": "散文MVU", "content_format": "xml_prose", "style": "mvu_initvar"}, project_root=str(proj_dir))["data"]
assert combo_res["ok"] is True
combo_card = ps.run_skill("sillytavern-card", params={"action": "load_project", "source_dir": combo_res["source_dir"]}, project_root=str(proj_dir))["data"]["card"]
iv_ent = next(e for e in combo_card["lorebook_entries"] if "[InitVar]" in e.get("comment", ""))
json.loads(iv_ent["content"])  # must still be valid JSON, not overwritten by prose!
assert "<language_guidelines" not in iv_ent["content"]

for ref_rel in [
    "~/.gemini/skills/sillytavern-card/SKILL.md",
    "~/.gemini/skills/sillytavern-card/references/anti-ai-voice.md",
    "~/.gemini/skills/sillytavern-card/references/worldbook-ccv3.md",
    "~/.gemini/skills/sillytavern-card/references/mvu-frontend-regex.md",
    "~/.gemini/skills/sillytavern-card/references/card-and-worldbook-formats.md",
    "~/.gemini/skills/sillytavern-card/references/nsfw-intimate-format.md",
]:
    rp = ps.resolve_skill_path(None, ref_rel)
    rp_path = rp[0] if isinstance(rp, tuple) else rp
    assert rp_path and Path(rp_path).is_file() and Path(rp_path).stat().st_size > 100, f"failed resolve {ref_rel}: {rp}"

# N. Phase 4 bugfix regressions: disabled empty regex + JS-only lookbehind regex, position_mode 5/6/7 lossless round-trip, stale tavern_helper/scripts.json cleanup, TavernHelper uppercase alias
rx_bf_card = {
    "name": "正则兼容卡",
    "description": "正常人设内容，足够长度以通过校验。",
    "first_mes": "傍晚好。",
    "regex_scripts": [
        {"scriptName": "停用备用正则", "findRegex": "", "replaceString": "", "placement": [2], "disabled": True, "markdownOnly": True, "promptOnly": False},
        {"scriptName": "JS专属零宽断言", "findRegex": "/(?<=foo+)bar/g", "replaceString": "baz", "placement": [2], "disabled": False, "markdownOnly": True, "promptOnly": False}
    ],
    "lorebook_entries": [
        {"comment": "位置5_before_em", "constant": False, "keys": ["样例前"], "position_mode": "before_em", "content": "before_em 内容"},
        {"comment": "位置6_after_em", "constant": False, "keys": ["样例后"], "position_mode": "after_em", "content": "after_em 内容"},
        {"comment": "位置7_outlet", "constant": False, "keys": ["插槽"], "position_mode": "outlet", "content": "outlet 内容"}
    ]
}
rx_bf_val = ps.run_skill("sillytavern-card", params={"action": "validate", "card": rx_bf_card}, project_root=str(proj_dir))["data"]
assert rx_bf_val["valid"] is True and len(rx_bf_val["errors"]) == 0, rx_bf_val
assert any("停用备用正则" in a for a in rx_bf_val["advisories"]), rx_bf_val
assert not any("停用备用正则" in w for w in rx_bf_val["warnings"]), rx_bf_val
assert any("JS专属零宽断言" in w for w in rx_bf_val["warnings"]), rx_bf_val

rx_bf_src = temp_root / "rx_bf_src"
rx_bf_dist = temp_root / "rx_bf_dist"
sv_bf = ps.run_skill("sillytavern-card", params={"action": "save_project", "source_dir": str(rx_bf_src), "card": rx_bf_card}, project_root=str(proj_dir))["data"]
assert sv_bf["ok"] is True
ld_bf = ps.run_skill("sillytavern-card", params={"action": "load_project", "source_dir": str(rx_bf_src)}, project_root=str(proj_dir))["data"]["card"]
pos_map = {e["comment"]: e["position_mode"] for e in ld_bf["lorebook_entries"]}
assert pos_map == {"位置5_before_em": "before_em", "位置6_after_em": "after_em", "位置7_outlet": "outlet"}, pos_map

pk_bf = ps.run_skill("sillytavern-card", params={"action": "pack", "source_dir": str(rx_bf_src), "output_dir": str(rx_bf_dist), "formats": ["png", "json"]}, project_root=str(proj_dir))["data"]
assert pk_bf["ok"] is True, pk_bf
up_bf = ps.run_skill("sillytavern-card", params={"action": "unpack", "input_path": pk_bf["artifacts"]["png"], "source_dir": str(temp_root / "rx_bf_up")}, project_root=str(proj_dir))["data"]
assert up_bf["ok"] is True
ld_up_bf = ps.run_skill("sillytavern-card", params={"action": "load_project", "source_dir": up_bf["source_dir"]}, project_root=str(proj_dir))["data"]["card"]
pos_map_up = {e["comment"]: e["position_mode"] for e in ld_up_bf["lorebook_entries"]}
assert pos_map_up == {"位置5_before_em": "before_em", "位置6_after_em": "after_em", "位置7_outlet": "outlet"}, pos_map_up

wb_bf = ps.run_skill("sillytavern-card", params={"action": "pack_worldbook", "card": ld_bf, "output_dir": str(rx_bf_dist)}, project_root=str(proj_dir))["data"]
wb_bf_json = json.loads(Path(wb_bf["output_path"]).read_text(encoding="utf-8"))
wb_pos = {v["comment"]: v["position"] for v in wb_bf_json["entries"].values()}
assert wb_pos == {"位置5_before_em": 5, "位置6_after_em": 6, "位置7_outlet": 7}, wb_pos

# Clearing tavern_helper removes stale tavern_helper/scripts.json (no resurrection) + uppercase TavernHelper alias recognized by MVU validation
th_clean_src = temp_root / "th_clean_src"
th_with_script = {"name": "TH清理", "description": "正常人设内容。", "first_mes": "你好。", "extra_extensions": {"tavern_helper": {"scripts": [{"id": "s1", "name": "sc", "content": "registerMvuSchema()"}], "variables": {}}}}
ps.run_skill("sillytavern-card", params={"action": "save_project", "source_dir": str(th_clean_src), "card": th_with_script}, project_root=str(proj_dir))
assert (th_clean_src / "tavern_helper" / "scripts.json").is_file()
th_cleared = {"name": "TH清理", "description": "正常人设内容。", "first_mes": "你好。", "extra_extensions": {}}
ps.run_skill("sillytavern-card", params={"action": "save_project", "source_dir": str(th_clean_src), "card": th_cleared}, project_root=str(proj_dir))
assert not (th_clean_src / "tavern_helper" / "scripts.json").exists(), "stale tavern_helper/scripts.json must be removed"
th_reloaded = ps.run_skill("sillytavern-card", params={"action": "load_project", "source_dir": str(th_clean_src)}, project_root=str(proj_dir))["data"]["card"]
assert "tavern_helper" not in (th_reloaded.get("extra_extensions") or {})

th_upper_val = ps.run_skill("sillytavern-card", params={"action": "validate", "card": {
    "name": "TH大写别名",
    "description": "正常人设内容。",
    "first_mes": "你好。",
    "regex_scripts": [{"scriptName": "hide", "findRegex": "<update>[\\s\\S]*?<\\/update>", "replaceString": "", "placement": [2], "markdownOnly": True, "promptOnly": True}],
    "lorebook_entries": [{"comment": "[mvu_update] 规则", "constant": True, "keys": [], "position_mode": "at_depth", "depth": 2, "content": "输出 <update><json_patch>[]</json_patch></update>"}],
    "extra_extensions": {"TavernHelper": {"scripts": [{"id": "u1", "name": "zod", "content": "registerMvuSchema()"}], "variables": {}}}
}}, project_root=str(proj_dir))["data"]
assert not any("初始化" in w or "InitVar" in w for w in th_upper_val["warnings"]), f"TavernHelper uppercase alias must satisfy MVU init check: {th_upper_val}"

print(json.dumps({"ok": True}))
`;
    const pyFile = join(tempRoot, 'verify_st.py');
    await writeFile(pyFile, pyScript, 'utf8');
    const { stdout } = await execFileAsync('python', [pyFile], { timeout: 60000 });
    const parsed = JSON.parse(stdout.trim());
    assert.equal(parsed.ok, true);
    console.log('[PASS] Lossless ST advanced lorebook scheduling, SFX .charx multi-asset + tavern_helper round-trip, recursion cycle detector, simulate sandbox & locate-only scan_cliches verified');
  } finally {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
