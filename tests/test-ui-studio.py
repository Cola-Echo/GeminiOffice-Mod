"""Offline Chromium checks. Run with Python and Playwright's Chromium installed."""
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


UI = Path(__file__).resolve().parents[1] / 'auto-insert'


def open_page(browser, width, height, theme='light'):
    page = browser.new_page(viewport={'width': width, 'height': height}, color_scheme=theme,
                            reduced_motion='reduce', service_workers='block')
    page.set_default_timeout(3000)

    def route(request):
        name = request.request.url.rsplit('/', 1)[-1]
        if name in ('card-studio.html', 'card-studio.js', 'card-studio.css'):
            request.fulfill(path=UI / name)
        else:
            request.abort()

    page.route('**/*', route)
    page.add_init_script("""window.chrome = {runtime: {
        connect: () => ({onDisconnect: {addListener() {}}, postMessage() {}}),
        sendMessage: async q => {
            if (q.skill_params?.action === 'init') return window.allowCreate
                ? {ok:true,source_dir:'demo'} : {ok:false,error:'模拟创建失败'};
            if (q.skill_params?.action === 'load_project') return {
                ok:true,source_dir:'demo',output_dir:'mock',
                card:{name:'示例',first_mes:'开场',alternate_greetings:[],lorebook_entries:[],regex_scripts:[]},
                validation:{valid:true,errors:[],warnings:[],advisories:[],token_report:{permanent_total_tokens:120}}
            };
            if (q.op === 'subagent_get_config') return {ok:true,profiles:[
                {id:'sample',name:'示例模型',model:'demo',enabled:true}
            ]};
            return {ok:true,projects:[],profiles:[],agents:[],prefs:{}};
        }
    }}""")
    page.goto('https://studio.invalid/card-studio.html')
    return page


def check_studio(browser, width, height, theme):
    page = open_page(browser, width, height, theme)
    expect(page.locator('.cs-new-card.cs-btn-primary:visible')).to_have_count(1)
    expect(page.locator('.cs-new-card:visible')).to_have_count(2 if width > 1090 else 1)
    start = page.locator('#cs-agent .cs-new-card')
    start.focus()
    page.keyboard.press('Enter')
    dialog = page.get_by_role('dialog', name='新建角色卡')
    expect(dialog.get_by_label('角色名')).to_be_focused()
    page.keyboard.press('Shift+Tab')
    expect(dialog.get_by_text('关闭', exact=True)).to_be_focused()
    page.keyboard.press('Shift+Tab')
    expect(dialog.get_by_text('创建工程', exact=True)).to_be_focused()
    page.keyboard.press('Tab')
    expect(dialog.get_by_text('关闭', exact=True)).to_be_focused()
    dialog.locator('summary').click()
    assert page.locator('.cs-modal-body').evaluate('e => e.scrollWidth <= e.clientWidth')
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
    page.keyboard.press('Escape')
    expect(dialog).to_have_count(0)
    expect(start).to_be_focused()
    page.get_by_text('打开已有工程', exact=True).click()
    expect(page.locator('.cs-dropzone')).to_be_focused()
    side = page.locator('#cs-sidebar .cs-new-card')
    side.click()
    dialog.get_by_text('取消', exact=True).click()
    expect(side).to_be_focused()
    side.click()
    page.mouse.click(2, 2)
    expect(side).to_be_focused()
    if width <= 1090:
        page.locator('.cs-views [data-view=editor]').click()
        page.locator('.cs-editor-create').click()
        expect(dialog.get_by_label('角色名')).to_be_focused()
        dialog.get_by_label('角色名').fill('示例人物')
        dialog.get_by_text('创建工程', exact=True).click()
        expect(dialog.get_by_role('alert')).to_have_text('模拟创建失败')
        expect(dialog.get_by_role('alert')).to_be_focused()
        expect(dialog.get_by_label('角色名')).to_have_value('示例人物')
        dialog.get_by_text('关闭', exact=True).click()
        expect(page.locator('.cs-editor-create')).to_be_focused()
    if width == 375:
        page.evaluate('window.allowCreate = true')
        page.locator('.cs-editor-create').click()
        dialog.locator('textarea').fill('编写示例')
        dialog.get_by_text('创建工程', exact=True).click()
        expect(page.locator('#cs-composer')).to_be_focused()
        assert '编写示例' in page.locator('#cs-composer').input_value()
        export = page.get_by_text('导出', exact=True)
        export.click()
        page.keyboard.press('Escape')
        expect(export).to_be_focused()
    page.close()


def check_draft(browser):
    page = open_page(browser, 1090, 768)
    page.evaluate("""() => {
        document.body.replaceChildren();
        window.GeminiOfficeWorkspace = {context: {listWebModels: async () => ({models:[]})}};
    }""")
    page.add_script_tag(path=UI / 'subagent-settings.js')
    page.evaluate("GeminiOfficeSubagentSettings.mount(document.body, {mode:'minimal',sections:['subagent']})")
    page.get_by_text('+ 新增模型', exact=True).click()
    field = page.locator('input[placeholder^=模型标识]')
    page.locator('[data-vendor=custom]').click()
    field.fill('sample-draft')
    name = page.locator('input[placeholder^=显示名称]')
    name.fill('示例档案')
    for label in ['专属子代理角色', '按角色分派模型']:
        toggle = page.get_by_text(label, exact=True)
        for expanded in ('true', 'false'):
            toggle.click()
            expect(toggle).to_be_focused()
            expect(toggle).to_have_attribute('aria-expanded', expanded)
            expect(field).to_have_value('sample-draft')
            expect(name).to_have_value('示例档案')
    page.get_by_text('专属子代理角色', exact=True).click()
    page.get_by_text('+ 新建角色', exact=True).click()
    expect(field).to_have_value('sample-draft')
    expect(name).to_have_value('示例档案')
    page.locator('.go-mod-form').first.get_by_text('取消', exact=True).click()
    page.get_by_text('+ 新增模型', exact=True).click()
    expect(field).to_have_value('')
    page.close()


if __name__ == '__main__':
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        for size in [(1440, 900, 'light'), (1091, 768, 'dark'), (1090, 768, 'light'),
                     (768, 600, 'light'), (375, 667, 'dark'), (320, 568, 'light')]:
            check_studio(browser, *size)
        check_draft(browser)
        browser.close()
    print('[PASS] Card studio focus, responsive actions and model draft retention')
