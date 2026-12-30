"""Run with Python and Playwright Chromium. Routes and extension APIs are local fakes."""
from pathlib import Path
import re
from playwright.sync_api import sync_playwright, expect

SRC = Path(__file__).resolve().parents[1] / 'auto-insert'


def source(name):
    return (SRC / name).read_text(encoding='utf-8-sig')


FAKES = """() => {
  const store = {'office-all-sites':true};
  const state = window.state = {mode:'supervised', write:'fail', offline:false, ops:[], flow:'ide', edits:[], store};
  window.chrome = {runtime:{id:'local',getURL:name=>'/'+name,sendMessage:async q=>{
    if (q.operation==='desktop_status') return state.offline?{ok:false}:{ok:true,access_mode:state.mode};
    if (q.type==='gemini-office:mode') {
      state.ops.push(q.operation);
      if (state.wait) await new Promise(resolve=>state.resolve=resolve);
      if (state.write==='fail') return {ok:false};
      if (state.write==='invalid') return {ok:true,access_mode:'unknown'};
      if (state.write==='ok') state.mode=q.mode;
      return {ok:true,policy_v2:{mode:state.mode}};
    }
    return {ok:true,profiles:[],agents:[],projects:[]};
  }},storage:{local:{get:async()=>({...store}),set:async patch=>{
    if (state.rejectNotify && patch.goOfficeNotify) throw Error('offline');
    state.edits.push(...Object.keys(patch)); Object.assign(store,patch);
  }}}};
  window.geminiOfficeImageReceipts={pickNativeMedia:async()=>{state.picked=true;return {name:'demo'}}};
  let changed=()=>{};
  window.GeminiOfficeWorkspace={
    ready:Promise.resolve(),route:()=>'/app/demo',projectId:()=>'',all:()=>[],get:()=>null,
    folderInfo:()=>null,draftRoute:()=>false,chatRoute:()=>true,chatsForProject:()=>[],onChange:fn=>changed=fn,
    settings:()=>({ideFlow:state.flow==='ide',fold:state.flow==='fold'}),
    setFlowMode:async val=>{if(state.rejectFlow) throw Error('offline');state.edits.push('flow');state.flow=val;changed()},
    composerAppearance:{detailed:false},context:{listWebModels:async()=>({models:[]}),onChange:()=>{},
      state:{turns:8,total:12000,limit:100000,auto:true},levels:[100000,200000]}
  };
  window.GeminiOfficeResilience={getConfig:()=>({profile:state.profile||'balanced'}),
    setConfig:patch=>{state.edits.push('profile');state.profile=patch.profile}};
}"""


def setup(browser, width=1440, height=900, theme='light', touch=False):
    page=browser.new_page(viewport={'width':width,'height':height},has_touch=touch,
                         color_scheme=theme,locale='zh-CN',reduced_motion='reduce',service_workers='block')
    errors=[]
    page.on('pageerror',lambda error:errors.append(str(error)))
    def route(r):
        if r.request.url=='https://demo.invalid/app/demo':
            r.fulfill(content_type='text/html',body='<html lang="zh-CN"><meta charset="utf-8"><body></body></html>')
        elif r.request.url=='https://demo.invalid/conversation.css':
            r.fulfill(content_type='text/css',body=source('conversation.css'))
        else:
            r.abort()
    page.route('**/*',route)
    page.set_default_timeout(3000)
    page.goto('https://demo.invalid/app/demo')
    page.add_style_tag(content=source('conversation.css'))
    page.evaluate(FAKES)
    page.add_script_tag(content=source('subagent-settings.js'))
    panel=source('workspace-panel.js').replace("attachShadow({mode:'closed'})","attachShadow({mode:'open'})")
    page.add_script_tag(content=panel)
    page.locator('.go-launcher').click()
    page.mouse.move(0,0)
    return page,errors


def contrast(button):
    def lum(rgb):
        channels=[int(x)/255 for x in re.findall(r'\d+',rgb)[:3]]
        return sum(k*(n/12.92 if n<=.04045 else ((n+.055)/1.055)**2.4)
                   for k,n in zip([.2126,.7152,.0722],channels))
    colors=button.evaluate('e=>[getComputedStyle(e).backgroundColor,getComputedStyle(e).color]')
    a,b=sorted(map(lum,colors))
    return (b+.05)/(a+.05)


def modes(browser):
    p,errors=setup(browser)
    p.locator('#go-attach-media').click()
    assert p.evaluate('state.picked')
    p.locator('.go-launcher').click()
    p.locator('[data-tab=settings]').click()
    def pick(key,value):
        return p.locator(f'[data-setting="{key}"] [data-choice="{value}"]')
    readonly=pick('preset','readonly')
    badge=p.locator('.go-preset-label')
    feedback=p.locator('.go-mode-feedback')
    expect(pick('view','minimal')).to_have_attribute('aria-pressed','true')
    expect(pick('preset','office')).to_have_attribute('aria-pressed','true')
    p.evaluate('state.wait=true')
    readonly.click()
    expect(readonly).to_be_disabled()
    expect(pick('mode','supervised')).to_be_disabled()
    readonly.evaluate('b=>b.click()')
    p.evaluate('state.wait=false; state.resolve()')
    expect(feedback).to_contain_text('监督确认')
    assert p.evaluate('state.edits.length===0 && state.ops.length===1')
    assert '已切换' not in p.locator('.go-status').inner_text()
    expect(pick('flow','ide')).to_have_attribute('aria-pressed','true')
    p.evaluate('state.offline=true')
    feedback.locator('button').click()
    expect(badge).to_have_text('状态待核实')
    expect(readonly).to_be_disabled()
    expect(p.locator('[data-setting=mode] [aria-pressed=true]')).to_have_count(0)
    p.evaluate('state.offline=false')
    feedback.locator('button').click()
    expect(badge).to_contain_text('日常办公')
    for failure in ('mismatch','invalid'):
        p.evaluate('v=>state.write=v',failure)
        readonly.click()
        expect(feedback).to_contain_text('未更改关联设置')
        assert p.evaluate('state.edits.length===0')
    p.evaluate("state.write='ok';state.rejectNotify=true")
    readonly.click()
    expect(feedback).to_contain_text('桌面提醒未能保存')
    expect(pick('mode','readonly')).to_have_attribute('aria-pressed','true')
    expect(pick('notify','smart')).to_have_attribute('aria-pressed','true')
    expect(badge).to_have_text('自定义')
    p.evaluate('state.rejectNotify=false')
    feedback.locator('button').click()
    expect(feedback).to_be_hidden()
    expect(badge).to_contain_text('只读审阅')
    expect(pick('notify','critical_only')).to_have_attribute('aria-pressed','true')
    pick('flow','expanded').click()
    expect(badge).to_have_text('自定义')
    p.evaluate('state.rejectFlow=true')
    pick('preset','office').click()
    expect(feedback).to_contain_text('过程展示未能保存')
    p.evaluate('state.rejectFlow=false')
    pick('preset','autonomous').click()
    expect(badge).to_contain_text('全自动托管')
    expect(p.locator('[data-go-autonomous-program-exec]')).to_be_visible()
    pick('mode','supervised').click()
    expect(badge).to_have_text('自定义')
    expect(p.locator('[data-go-autonomous-program-exec]')).to_have_count(0)
    pick('preset','office').click()
    expect(badge).to_contain_text('日常办公')
    pick('notify','off').click()
    expect(badge).to_have_text('自定义')
    pick('view','full').click()
    expect(p.locator('[data-go-perm-select]')).to_have_value('supervised')
    expect(pick('view','full')).to_have_attribute('aria-pressed','true')
    p.evaluate("state.write='fail'")
    p.locator('[data-go-perm-select]').press('End')
    expect(p.locator('[data-go-perm-select]')).to_have_value('supervised')
    expect(feedback).to_contain_text('未更改关联设置')
    pick('view','minimal').click()
    expect(badge).to_have_text('自定义')
    expect(pick('view','minimal')).to_have_attribute('aria-pressed','true')
    p.locator('.go-model-settings > summary').click()
    p.get_by_text('+ 新增模型',exact=True).first.click()
    draft=p.locator('input[placeholder^=模型标识]').first
    draft.fill('example')
    p.get_by_text('专属子代理角色',exact=True).first.click()
    pick('flow','fold').click()
    expect(draft).to_have_value('example')
    assert not errors,errors
    p.close()
    print('PASS mode failure, retry, interlock, mismatched mode, partial saves, custom preferences, views and attachment')


def layouts(browser):
    for width,height,theme,touch in [(1440,900,'light',False),(1024,768,'dark',False),
                                    (320,568,'light',True),(375,667,'dark',True),(812,375,'light',True)]:
        p,errors=setup(browser,width,height,theme,touch)
        btn=p.locator('.go-proj-toolbar .go-primary').first
        normal=contrast(btn)
        btn.hover()
        hovered=contrast(btn)
        assert min(normal,hovered)>=4.5,(width,normal,hovered)
        p.locator('[data-tab=settings]').click()
        expect(p.locator('.go-preset-label')).to_contain_text('日常办公')
        assert p.locator('.go-panel-content').evaluate('e=>e.scrollWidth<=e.clientWidth+1'),width
        if touch:
            assert p.locator('[data-setting=preset] button').first.bounding_box()['height']>=44
        assert not errors,errors
        print(f'PASS {width}x{height} {theme} contrast {normal:.2f} / {hovered:.2f}')
        p.close()


if __name__=='__main__':
    with sync_playwright() as playwright:
        browser=playwright.chromium.launch()
        modes(browser)
        layouts(browser)
        browser.close()
