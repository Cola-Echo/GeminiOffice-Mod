import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import '../auto-insert/native-protocol.js';

const { explicitPlanSteps } = globalThis.GeminiOfficeProtocol;
const cn = ['检查现有代码', '修复列表焦点', '运行回归测试'];
const en = ['inspect the code', 'fix the menu', 'run the tests'];
const positive = [
  ['1. 检查现有代码 2. 修复列表焦点 3. 修复列表焦点 4. 运行回归测试', cn],
  ['请按顺序执行：1. 检查功能 2. 修复问题 3. 跑测试', ['检查功能','修复问题','跑测试']],
  ['先检查代码，再修复问题，最后验证', ['检查代码','修复问题','验证']],
  ['请完成以下三项任务：\n1、检查现有代码\n2、修复列表焦点\n3、运行回归测试。', cn],
  ['一、检查现有代码；二、修复列表焦点；三、运行回归测试', cn],
  ['（1）检查现有代码 （2）修复列表焦点 （3）运行回归测试', cn],
  ['请先检查现有代码，再修复列表焦点，最后运行回归测试。', cn],
  ['先检查现有代码再修复列表焦点最后运行回归测试', cn],
  ['Please complete these steps:\n1. inspect the code\n2. fix the menu\n3. run the tests.', en],
  ['1) inspect the code 2) fix the menu 3) run the tests', en],
  ['First inspect the code, then fix the menu, and finally run the tests.', en],
  ['- inspect the code\n- fix the menu\n- run the tests\n- update the docs', [...en, 'update the docs']],
  ['先读取资料，然后整理数据，最后导出报告。', ['读取资料', '整理数据', '导出报告']]
];
for (const [input, expected] of positive) assert.deepEqual(explicitPlanSteps(input), expected, input);

const negative = [
  '1. 检查代码有何意义 2. 修复问题需要多久 3. 运行测试是否必要',
  '1. 修改文件 2. 保存文件 3. 关闭文件', '1. 写入文件 2. 保存文件 3. 导出文件',
  undefined, null, {}, '', '继续', '请修复列表焦点并测试', '给我做个报告，包含目录、图表和摘要',
  '1. 修复列表焦点\n2. 运行回归测试', '1. 王华\n2. 李平\n3. 赵安',
  '1. 读取 a.txt\n2. 读取 b.txt\n3. 读取 c.txt', '先读取 A，再读取 B，最后汇总数据',
  '1. Read a.md\n2. Open b.md\n3. View c.md', '先打开文件，再点击保存，最后关闭文件',
  '1. 检查接口\n2. 检查接口\n3. 检查接口', '1. 检查代码\n3. 修复问题\n4. 运行测试',
  '1. 如何检查？\n2. 怎么修复？\n3. 如何测试？', '先检查现有代码，再修复列表焦点，最后运行回归测试吗',
  '示例：1. 检查代码 2. 修改代码 3. 运行测试', '“先检查问题，再修改代码，最后运行测试”',
  '~~~js\n1. read data\n2. edit data\n3. run tests\n~~~', '1. read(a)\n2. edit(b)\n3. run(c)',
  '1. read a\n2. do not edit b\n3. run tests', '先检查问题，再修改代码，最后等我批准后运行测试',
  '1. 检查项目\n2. 不要修改代码\n3. 运行测试', '1. 检查项目\n2. 修复问题\n3. 运行测试\n只需解释'
];
for (const input of negative) assert.deepEqual(explicitPlanSteps(input), [], String(input));
console.log('PASS explicit plan steps (' + positive.length + ' requests, ' + negative.length + ' exclusions)');

const protocol = globalThis.GeminiOfficeProtocol;
const token = 'test1234';
const tool = (name, actions) => ({name, inputSchema: {type: 'object', properties: {action: {type: 'string', enum: actions}}}});
const catalog = {tools: [tool('office.plan', ['set','get','clear']), tool('office.files',['read_text']),
  tool('office.ask_user',[]), tool('office.subagent',[])], environment: {}};
const intent = '请先检查现有代码，再修复列表焦点，最后运行回归测试。';
function guide({cat=catalog, opts={}, grant={}, first=true, allowed=[], gem=false}={}) {
  let steps, parts;
  const options = {intent, humanTurn:true, onInitialPlan: s=>{steps=s;}, onGuideParts: p=>{parts=p;}, ...opts};
  const text = gem ? protocol.buildGemCompactDynamicTurn1({catalog:cat, token, allowed, grant, opts:options})
    : protocol.guide(cat, token, '', first, allowed, grant, options);
  return {text, steps, parts};
}
const expected = cn.map((step,i)=>({step, status:i?'pending':'in_progress'}));
for(const mode of [{},{opts:{toolViewMode:'legacy'}},{gem:true},{first:false}]) {
  const {text,steps,parts} = guide(mode);
  assert.deepEqual(steps,expected);
  assert.ok(text.includes('执行或委派前先直接调用 office.plan'));
  if(parts) {
    assert.ok(!parts.staticGuide.includes('修复列表焦点'));
    assert.ok(parts.dynamicGuide.includes('修复列表焦点'));
  }
  if(mode.first!==false)assert.deepEqual(protocol.packets(text,token).find(c=>c.name==='office.plan')?.args.steps,expected);
}
for(const mode of [
  {allowed:['office.files']}, {grant:{reviewOnly:true}}, {grant:{explainOnly:true}}, {grant:{readOnlyPrompt:true}},
  {cat:{...catalog,readonly_operations:{'office.plan':{action:['get']}}}},
  {opts:{readonlyHelpers:['office.plan']}}, {first:false,opts:{humanTurn:false}}, {opts:{skipPlanning:true}},
  ...['不要列清单','无需计划','不要用工具','Do not plan','No checklist','Skip planning'].map(intent=>({opts:{intent}}))
]) {
  const {text,steps} = guide(mode);
  assert.equal(steps,undefined);
  assert.ok(!text.includes('执行或委派前先直接调用'),JSON.stringify(mode));
}
for(const input of ['给我做一套销售分析工作簿','修复这个问题','什么是数据透视表？','1. 检查项目\n2. 修复问题']) {
  const {text,steps} = guide({opts:{intent:input}});
  assert.equal(steps,undefined);
  assert.ok(text.includes('预计至少 3 项') && text.includes('不按工具调用次数'));
}
assert.equal(guide({opts:{continuing:true}}).steps,undefined);
const resumed = guide({opts:{hasPlan:true}});
assert.equal(resumed.steps,undefined);
assert.ok(resumed.text.includes('沿用当前待办'));
console.log('PASS dynamic plan guidance and exclusions');

// Exercise the same dispatcher and checkpoint logic without a live web session.
const source = readFileSync(new URL('../auto-insert/native-mcp-engine.js',import.meta.url),'utf8').replaceAll('\r','');
const functions = ['packetSignature','planChatKey','mayTrackPlan','withInitialPlan','readyWave','storedCall',
  'rememberRoundPackets','restoreRoundPackets','completedRoundCalls','swarmWorktreeRoots','repairProjectMatches','taskSurfaceProjectId'];
const context = {
  protocol,catalog,crypto:globalThis.crypto,MAX_CALLS_PER_ROUND:120,save:async()=>{},pendingSteers:()=>[],
  toolAllowed:(owner,name,call)=>protocol.isToolCallAllowed(owner,call||name,context.catalog),
  resolveWaveMaxConcurrency:()=>4, runningSetFor:()=>new Set(),pageCatalogScope:()=>'',catalogEpoch:0,
  isExecuteWaveV2:()=>false,swarmClient:()=>null
};
const engine = runInNewContext(functions.map(name=>{
  const start=source.indexOf('function '+name+'(');
  assert.ok(start>0,name);
  return source.slice(source.lastIndexOf('\n',start)+1,source.indexOf('\n  }',start)+4);
}).join('\n')+'\n({'+functions.join(',')+'})',context);
const read = {id:'read', name:'office.files', args:{action:'read_text',path:'demo.txt'}};
const fresh = ()=>({intent,runId:'demo',round:1,grant:{},calls:{},initialPlan:{steps:guide().steps}});
const packet={stable:true};
const owner=fresh();
const prep=(o,calls=[read],p=packet)=>engine.withInitialPlan(o,calls,p);
assert.equal(prep(owner,[read],{stable:false}),null);
assert.equal(prep(owner,[]).length,0);
for(const overrides of [{stopped:true},{cancelledAfter:true},{readbackOnlyRound:1},{activePlan:{steps:expected}},
  {grant:{reviewOnly:true}},{allowed:['office.files']},{readonlyHelpers:['office.plan']},{initialPlan:null}]) {
  assert.equal(prep({...fresh(),...overrides}).length,1);
}
for(const call of [{name:'office.ask_user'},{name:'office.plan',args:{action:'clear'}},
  {name:'office.batch',args:{steps:[{tool:'office.plan'}]}}])assert.equal(prep(fresh(),[call,read]).length,2);
for(const flag of ['hasMalformed','hasUnclosed'])assert.equal(prep(fresh(),[read],{...packet,[flag]:true}).length,1);
const calls=prep(owner), plan=calls[0];
assert.equal(plan.name,'office.plan');
assert.equal(plan.args.expected_revision,'absent');
assert.deepEqual(plan.args.steps,expected);
assert.equal(engine.planChatKey(owner,plan,'chat:x'),'run:demo');
assert.equal(engine.planChatKey({...owner,runId:'second'},plan,'chat:x'),'run:second');
assert.equal(engine.planChatKey(fresh(),{id:'manual'},'chat:x'),'chat:x');
assert.equal(prep(fresh(),calls).length,2);
assert.equal(prep(fresh(),[{id:'x',name:'unknown'}]).length,1);
assert.deepEqual(Array.from(await engine.readyWave(fresh(),[read,plan],true),c=>c.id),[plan.id]);
assert.deepEqual(Array.from(await engine.readyWave(fresh(),[read,{...plan,depends_on:['read']}],true),c=>c.id),['read']);
engine.rememberRoundPackets(owner,calls,true,false);
const ready=async (stable=true)=>Array.from(await engine.readyWave(owner,calls,stable),c=>c.id);
assert.deepEqual(await ready(false),[]);
assert.deepEqual(await ready(),[plan.id]);
owner.calls[plan.id]={name:plan.name,phase:'issued',signature:engine.packetSignature(plan)};
assert.deepEqual(await ready(),[]);
for(const ok of [false,true]){
  Object.assign(owner.calls[plan.id],{phase:'done',ok,content:['{}']});
  if(ok)owner.activePlan={steps:expected,chat_key:'run:demo'};
  assert.deepEqual(await ready(),['read']);
  assert.equal(prep(structuredClone(owner))[0].id,plan.id);
  assert.equal(engine.restoreRoundPackets(owner,[read])[0].id,plan.id);
}
assert.equal(engine.planChatKey(owner,{id:'update'},'chat:x'),'run:demo');
owner.calls.read={name:read.name,phase:'done',ok:true,content:['ok'],signature:engine.packetSignature(read)};
assert.deepEqual(Array.from(engine.completedRoundCalls(owner),c=>c.id),[plan.id,'read']);
const ws={loaded:true,projectId:()=> 'project-id',get:()=>({root:'E:/demo'})};
assert.equal(engine.taskSurfaceProjectId({project:'E:/demo',projectId:'project-id'},ws),'project-id');
assert.equal(engine.taskSurfaceProjectId({project:'E:/demo',projectId:'different'},ws),'different');
assert.equal(engine.taskSurfaceProjectId({project:'e:/DEMO/'},ws),'project-id');
assert.equal(engine.taskSurfaceProjectId({project:'E:/other'},ws),null);
context.swarmClient=()=>({getIdentity:()=>({registered:true,workspace_mode:'worktree',worktree_path:'E:/tree',board_project_root:'E:/demo'})});
assert.equal(engine.taskSurfaceProjectId({project:'E:/tree'},ws),'project-id');
console.log('PASS automatic plan dispatch, recovery, retries, and project isolation');
