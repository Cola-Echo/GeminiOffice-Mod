"""Isolated Chromium regression tests. Run with Python + Playwright and Chromium installed."""
from pathlib import Path
from playwright.sync_api import expect, sync_playwright

ASSETS = Path(__file__).resolve().parents[1] / 'auto-insert'

MOCK = """
window.chrome={runtime:{id:'demo',getURL:file=>'/'+file}};
const projects=['季度经营复盘与预算编制','产品说明书','设计规范整理','旧项目'].map(
  (name,i)=>({name,id:'p'+i,rev:'rev'+i,root:'示例目录'+i,archived:i===3}));
const chats=['复核收入与成本数据','整理汇报提纲','导出本周图表','梳理常见问题'].map(
  (title,i)=>({title,path:'/app/demo'+i,project:i<3?'p0':'p1',updatedAt:9-i}));
const folder={skills:[],global_skills:[]};
let activeRoute='/app/demo0',saved,removed,moved;
window.GeminiOfficeWorkspace={
  route:()=>activeRoute,projectId:()=>'p0',ready:Promise.resolve(),
  get:(type,id)=>type==='project'?projects.find(p=>p.id===id):null,
  all:type=>type==='project'?projects:type==='chat'?chats:[],
  draftRoute:()=>false,chatRoute:()=>true,refreshProject:()=>{},onChange:()=>{},syncRoute:()=>{},
  saveProject:async p=>{if(p.name==='拒绝保存')throw Error('模拟错误');saved=p;return {...p,id:p.id||'p4'};},
  deleteProject:async id=>{removed=id;},
  moveChatToProject:async(path,id)=>{moved=[path,id];chats.find(c=>c.path===path).project=id;return {ok:true};},
  chatsForProject:id=>chats.filter(c=>c.project===id),folderInfo:()=>folder,
  settings:()=>({ideFlow:true,fold:true}),composerAppearance:{detailed:false}
};
"""


def open_panel(browser, width, theme='light', touch=False):
    page = browser.new_page(viewport={'width': width, 'height': 680}, color_scheme=theme,
                            has_touch=touch, service_workers='block', locale='zh-CN')
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.set_default_timeout(3000)
    css = (ASSETS / 'conversation.css').read_text('utf-8-sig')
    script = (ASSETS / 'workspace-panel.js').read_text('utf-8-sig')

    def serve(route):
        if route.request.url == 'https://demo.invalid/app/demo0':
            route.fulfill(content_type='text/html', body='<!doctype html><html lang="zh-CN"><body></body></html>')
        elif route.request.url == 'https://demo.invalid/conversation.css':
            route.fulfill(content_type='text/css', body=css)
        else:
            route.abort()

    page.route('**/*', serve)
    page.goto('https://demo.invalid/app/demo0')
    page.add_style_tag(content=css)
    page.add_script_tag(content=MOCK)
    page.add_script_tag(content=script.replace("attachShadow({mode:'closed'})", "attachShadow({mode:'open'})"))
    page.locator('.go-launcher').click()
    page.mouse.move(0, 0)
    return page, errors


def focused(locator):
    return locator.evaluate('el=>el===el.getRootNode().activeElement')


def check_width(page):
    assert page.locator('.go-panel-content').evaluate('el=>el.scrollWidth<=el.clientWidth')


def check_tree(page, touch):
    active = page.locator('.go-project-group').first
    assert active.get_attribute('data-project-id') == 'p0'
    assert active.locator('.go-project-title').evaluate('el=>el.scrollHeight<=el.clientHeight+1')
    assert active.locator('.go-project-actions button').count() == 2
    check_width(page)
    toggle = active.locator('.go-tree-toggle')
    toggle.press('Enter')
    assert focused(toggle) and toggle.get_attribute('aria-expanded') == 'false'
    page.keyboard.press('Tab')
    assert focused(active.locator('[data-go-new-project-chat]'))
    toggle.press('Space')
    assert focused(toggle) and toggle.get_attribute('aria-expanded') == 'true'
    more = active.locator('.go-project-actions .go-more-actions')
    assert more.bounding_box()['width'] >= (44 if touch else 32)
    if touch:
        more.tap()
    else:
        more.press('Enter')
    assert focused(active.locator('[data-go-edit-project]'))
    assert '示例目录0' in active.locator('.go-row-options').inner_text()
    page.keyboard.press('End')
    assert focused(active.locator('[data-go-delete-project]'))
    page.keyboard.press('Enter')
    assert active.locator('[data-go-confirm-delete-project]').count() == 1
    page.keyboard.press('Escape')
    assert focused(active.locator('[data-go-delete-project]'))
    page.keyboard.press('Escape')
    assert focused(more) and page.evaluate('removed===undefined')
    check_width(page)
    row = page.locator('[data-chat-path="/app/demo1"]')
    row.locator('[data-go-move-chat]').press('Enter')
    assert focused(row.locator('[data-move-target="p1"]'))
    assert row.locator('[data-move-target="p3"]').count() == 0
    page.keyboard.press('ArrowDown')
    assert focused(row.locator('[data-move-target="p2"]'))
    page.keyboard.press('Enter')
    assert page.evaluate('moved') == ['/app/demo1', 'p2']
    assert focused(page.locator('[data-project-id="p2"] [data-go-move-chat]'))
    check_width(page)
    search = page.locator('[data-focus="project-search"]')
    search.fill('产品')
    assert active.get_attribute('data-project-id') == 'p1'
    toggle.press('Enter')
    assert focused(toggle) and toggle.get_attribute('aria-expanded') == 'false'
    search.fill('')
    page.locator('[data-focus="show-archived"]').check()
    assert page.locator('[data-project-id="p3"]').count() == 1


def check_draft(page):
    page.locator('[data-focus="new-project"]').click()
    name = page.locator('form input').first
    notes = page.locator('form textarea')
    name.fill('示例项目')
    notes.fill('示例备注')
    page.locator('[data-tab=skills]').click()
    page.locator('[data-tab=projects]').click()
    assert name.input_value() == '示例项目' and notes.input_value() == '示例备注'
    for close in (lambda: page.keyboard.press('Escape'), lambda: page.locator('.go-close').click()):
        close()
        page.locator('.go-launcher').click()
        assert name.input_value() == '示例项目'
    page.get_by_text('放弃草稿', exact=True).click()
    page.locator('[data-focus="new-project"]').click()
    assert name.input_value() == '' and notes.input_value() == ''
    page.get_by_text('取消', exact=True).click()
    page.locator('.go-project-actions .go-more-actions').first.click()
    page.locator('[data-go-edit-project]').click()
    name.fill('拒绝保存')
    page.locator('form button[type=submit]').click()
    page.locator('[data-tab=skills]').click()
    page.locator('[data-tab=projects]').click()
    assert name.input_value() == '拒绝保存'
    name.fill('新名称')
    page.locator('form button[type=submit]').click()
    assert page.evaluate('saved.expectedRev') == 'rev0' and page.locator('form').count() == 0


def check_card_action(page, theme):
    page.evaluate("""() => {
      chrome.runtime.sendMessage = async ({op}) => op === 'card_studio_list_projects'
        ? {ok:true, projects:[{name:'Orion', source_dir:'示例目录 / Orion / src'}]} : {ok:true};
    }""")
    page.locator('[data-tab=cards]').click()
    primary = page.get_by_role('button', name='在制卡 Agent 中打开', exact=True)
    primary.wait_for()
    page.mouse.move(0, 0)
    ink, base, hover = ('#111111', '#a8c7fa', '#c3d8ff') if theme == 'dark' else ('#ffffff', '#1a5fcb', '#185abc')

    def check_colors(background):
        for prop, value in [('color', ink), ('background-color', background)]:
            expect(primary).to_have_css(prop, 'rgb' + str(tuple(bytes.fromhex(value[1:]))))

    check_colors(base)
    primary.hover()
    check_colors(hover)
    page.mouse.move(0, 0)
    primary.press('Tab')
    page.keyboard.press('Shift+Tab')
    assert focused(primary)
    check_colors(base)
    check_width(page)


def check_skills(page):
    page.locator('[data-tab=skills]').click()
    assert page.locator('.go-skill-start').is_visible()
    assert page.locator('.go-skill-legend').is_hidden()
    assert page.get_by_text('新建技能', exact=True).is_visible()
    assert page.get_by_text('导入 SKILL.md', exact=True).is_visible()
    check_width(page)
    search = page.locator('[data-focus="skill-search"]')
    search.fill('未命中')
    page.get_by_text('清除筛选', exact=True).click()
    assert focused(search) and search.input_value() == ''
    search.fill('未命中')
    page.get_by_text('清除筛选', exact=True).click()
    page.evaluate("folder.skills=['skills/demo/SKILL.md']")
    page.locator('[data-focus="skill-source"]').select_option('always')
    page.get_by_text('清除筛选', exact=True).click()
    assert page.locator('.go-skill-card').count() == 1
    assert page.locator('.go-skill-start').is_hidden() and page.locator('.go-skill-legend').is_visible()
    check_width(page)


if __name__ == '__main__':
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        for width, theme, touch in [(320, 'light', True), (375, 'dark', False), (1440, 'light', False)]:
            page, errors = open_panel(browser, width, theme, touch)
            check_tree(page, touch)
            check_draft(page)
            check_skills(page)
            check_card_action(page, theme)
            assert not errors, errors
            page.close()
            print(f'PASS projects, skills and card actions at {width}px ({theme})')
        browser.close()
