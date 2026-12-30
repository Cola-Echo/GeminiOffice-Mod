"""Offline Chromium regression checks. Requires Python Playwright and its Chromium browser."""
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


UI = Path(__file__).resolve().parents[1] / 'auto-insert'


def questions(page):
    card = page.locator('.go-ide-card')
    choices = card.locator('button.go-ide-opt')
    other = card.locator('.go-ide-other-input')
    submit = card.locator('.go-ide-btn-primary')

    def ask(**data):
        page.evaluate('data => {window.reply = GeminiOfficeIDE.askUserQuestion(data)}', data)

    ask(question='选择格式', options=['PDF', '表格'])
    choices.nth(1).click()
    expect(choices.nth(1)).to_be_focused()
    page.keyboard.press('Tab')
    expect(other).to_be_focused()
    assert card.evaluate('e => e.scrollWidth <= e.clientWidth')
    expect(choices.nth(1)).to_have_attribute('aria-pressed', 'true')
    submit.click()
    assert page.evaluate('reply')['answers'] == {'q1': '表格'}

    ask(question='选择格式', options=['(recommended) PDF', '表格'])
    expect(card.locator('.go-ide-pill-rec')).to_have_text('推荐')
    submit.click()
    expect(card.get_by_role('alert')).to_be_visible()
    expect(choices.first).to_be_focused()
    card.locator('.go-ide-btn-ghost').click()
    assert page.evaluate('reply')['skipped']

    ask(questions=[{'question': '说明'}, {'question': '列名', 'options': ['甲', '乙'], 'multi_select': True}])
    submit.click()
    choices.first.click()
    choices.nth(1).click()
    other.fill('丙')
    submit.click()
    expect(other).to_be_focused()
    expect(other).to_have_attribute('aria-invalid', 'true')
    other.fill('复核')
    other.press('Enter')
    expect(other).to_have_value('丙')
    submit.click()
    assert page.evaluate('reply')['answers'] == {'q1': '复核', 'q2': ['甲', '乙', '丙']}

    ask(question='选择格式', options=['PDF', '表格'])
    choices.first.click()
    other.fill('   ')
    other.press('Enter')
    expect(card.get_by_role('alert')).to_be_visible()
    expect(choices.first).to_have_attribute('aria-pressed', 'false')
    other.fill('  图像  ')
    choices.nth(1).click()
    expect(other).to_have_value('  图像  ')
    card.get_by_role('button', name='使用其他答案').click()
    submit.click()
    result = page.evaluate('reply')
    assert result['answers']['q1'] == result['items'][0]['custom_text'] == '图像'

    ask(question='跳过此题', options=['甲'])
    page.keyboard.press('Escape')
    assert page.evaluate('reply') == {'ok': True, 'skipped': True, 'answers': {}, 'items': []}


def plan(page):
    def update(*statuses):
        page.evaluate('''statuses => GeminiOfficeIDE.updatePlan({steps:statuses.map((status,i) =>
            ({id:'item'+i,step:'步骤'+i,status}))})''', statuses)

    page.evaluate("GeminiOfficeIDE.updateTask({runId:'demo',phase:'responses'})")
    update('working', 'pending', 'pending')  # The host may create the transcript later.
    page.evaluate('''() => {
      document.documentElement.dataset.goIdeFlow = '1';
      document.body.innerHTML = '<chat-window style="display:block"><div class="chat-history" style="overflow:auto;height:580px">' +
        '<div style="height:780px"></div><div class="conversation-container"><model-response>开始处理</model-response></div>' +
        '<footer style="height:4px"></footer></div><input-area-v2 style="display:block;height:80px"><textarea></textarea></input-area-v2></chat-window>';
      const h = document.querySelector('.chat-history'); h.scrollTop = h.scrollHeight;
    }''')
    bar = page.locator('.go-live-steps')
    expect(page.locator('.chat-history > .conversation-container + .go-live-steps + footer')).to_have_count(1)
    expect(bar).to_be_in_viewport()
    assert bar.evaluate("e => getComputedStyle(e).position === 'static' && e.hasAttribute('data-go-ui')")
    expect(bar.locator('button, [role=tab], [role=dialog], input')).to_have_count(0)
    rows = bar.locator('li')
    count = bar.get_by_role('status')
    expect(count).to_have_text('完成 0/3')
    expect(rows).to_have_count(3)
    expect(rows.first).to_have_attribute('data-status', 'in_progress')
    expect(rows.last).to_be_in_viewport()
    rows.first.evaluate('e => {window.firstRow = e}')
    page.locator('textarea').focus()
    update('completed', 'active', 'pending')
    expect(page.locator('textarea')).to_be_focused()
    expect(count).to_have_text('完成 1/3')
    assert rows.first.evaluate('e => e === firstRow')
    check = rows.first.locator('svg path').get_attribute('d')
    assert check and not rows.last.locator('svg path').get_attribute('d')
    expect(rows.first.locator('.go-live-step-text')).to_have_css('text-decoration-line', 'line-through')
    assert len(set(rows.evaluate_all('es => es.map(e => getComputedStyle(e).color)'))) == 3
    expect(rows.nth(1).locator('.go-live-step-status')).to_have_text('进行中')
    page.evaluate("GeminiOfficeIDE.recordTaskStep('demo',{id:'call',round:1,status:'done',verb:'读取'})")
    expect(count).to_have_text('完成 1/3')
    update('finished', 'done', 'skipped')
    expect(count).to_have_text('完成 2/3')
    assert rows.nth(1).locator('svg path').get_attribute('d') == check
    assert rows.last.locator('svg path').get_attribute('d') != check
    update('waiting', 'error', 'blocked', 'skipped')
    expect(bar.locator('.go-live-step-status')).to_have_text(['待确认', '失败', '受阻', '跳过'])
    assert all(path.get_attribute('d') != check for path in bar.locator('svg path').all())
    page.evaluate('GeminiOfficeIDE.openTaskDrawer()')
    drawer = page.locator('.go-task-section:has(.go-task-plan)')
    expect(drawer.locator('.go-task-count')).to_have_text('完成 0/4 · 跳过 1 · 失败 1 · 受阻 1')
    update('done', 'done')
    expect(drawer.locator('li[data-status=completed]')).to_have_count(2)
    page.evaluate('GeminiOfficeIDE.closeDrawers()')
    expect(rows).to_have_count(2)
    expect(count).to_have_text('完成 2/2')
    # A restored aggregate is not an extra completed item.
    page.evaluate('''GeminiOfficeIDE.updatePlan({completedCount:3,skippedCount:1,totalCount:8,hiddenPendingCount:3,
        steps:[{step:'已完成 3 步，已跳过 1 步',status:'completed',summary:true},{step:'继续核对',status:'active'},
               {step:'另有 3 步待办已折叠',summary:true}]})''')
    expect(count).to_have_text('完成 3/8')
    expect(bar.locator('li[data-status=completed]')).to_have_count(0)
    expect(bar.locator('[data-status=summary] svg').first).to_be_hidden()
    page.evaluate('''() => {window.reply = GeminiOfficeIDE.askUserQuestion({question:'选择格式',options:['甲','乙']})}''')
    card = page.get_by_role('dialog')
    expect(card).to_be_visible()
    page.wait_for_function('''() => document.querySelector('.go-live-steps').getBoundingClientRect().bottom <=
        document.querySelector('.go-ide-card').getBoundingClientRect().top''')
    other = card.locator('.go-ide-other-input')
    other.fill('测试格式')
    update('done', 'running', 'pending')
    expect(other).to_be_focused()
    expect(other).to_have_value('测试格式')
    page.keyboard.press('Escape')
    expect(card).to_have_count(0)
    page.evaluate('''() => {
      const history = document.querySelector('.chat-history');
      history.querySelector('footer').insertAdjacentHTML('beforebegin','<article><div class="conversation-container">下一轮</div></article>');
    }''')
    expect(page.locator('.chat-history > article + .go-live-steps + footer')).to_have_count(1)
    page.evaluate('''() => {
      const h = document.querySelector('.chat-history'); h.scrollTop = 12;
      GeminiOfficeIDE.updatePlan({steps:Array.from({length:40},(_,i) => ({step:i===0?'<b>示例</b>'+'x'.repeat(230):'步骤'+i,
        status:i===34?'in_progress':'pending'}))});
    }''')
    expect(rows).to_have_count(40)
    expect(bar.locator('b')).to_have_count(0)
    assert bar.evaluate('e => [e,e.lastChild].every(n => n.scrollWidth <= n.clientWidth)')
    assert page.locator('.chat-history').evaluate('e => e.scrollTop') == 12
    assert rows.nth(34).evaluate('''e => {const a=e.getBoundingClientRect(), b=e.parentElement.getBoundingClientRect();
        return a.top>=b.top && a.bottom<=b.bottom}''')
    page.evaluate('''() => {
      document.querySelector('.chat-history').outerHTML = '<div class="chat-history"><div class="conversation-container">重建</div></div>';
    }''')
    expect(page.locator('.chat-history > .go-live-steps')).to_have_count(1)
    expect(rows).to_have_count(40)
    page.evaluate('''() => {
      const h = document.querySelector('.chat-history');
      window.originalList = h.querySelector('.go-live-steps'); h.replaceWith(h.cloneNode(true));
    }''')
    page.wait_for_function('() => originalList.isConnected')
    expect(bar).to_have_count(1)
    page.evaluate('''() => {
      document.querySelector('.chat-history').style.minHeight = '1400px';
      document.querySelector('input-area-v2').style.cssText = 'position:fixed;bottom:0;height:80px';
      GeminiOfficeIDE.refreshLayout();
    }''')
    page.wait_for_function('''() => document.querySelector('.go-live-steps').style.getPropertyValue('--go-plan-inset') === '80px' ''')
    page.evaluate("GeminiOfficeIDE.updateTask({runId:'demo',phase:'responses',plan:null})")
    expect(bar).to_have_count(0)
    update('pending')
    page.evaluate("GeminiOfficeIDE.updateTask({runId:'new',phase:'responses'})")
    expect(bar).to_have_count(0)
    update('pending')
    page.evaluate('GeminiOfficeIDE.updatePlan({steps:[]})')
    expect(bar).to_have_count(0)
    page.evaluate('''() => {
      document.querySelector('chat-window').remove();
      delete document.documentElement.dataset.goIdeFlow;
    }''')



def plan_navigation(page):
    page.route('https://chat.example.test/**', lambda route: route.fulfill(
        content_type='text/html', body='<!doctype html><main><input-area-v3></input-area-v3></main>'))
    page.goto('https://chat.example.test/app')
    page.evaluate('''() => {
      window.project = 'one';
      window.GeminiOfficeWorkspace = {loaded:true, get:()=>({root:''}), projectId:()=>project,
          onChange:cb=>{window.syncProject = cb}};
      window.GeminiOfficeNative = {currentRouteRunId:'run'};
      window.go = path => {history.pushState({},'',path);document.dispatchEvent(new Event('gemini-office:route'))};
      window.pushPlan = () => GeminiOfficeIDE.updateTask({runId:'run',projectId:'one',
          plan:{steps:[{step:'当前会话',status:'running'}]}});
    }''')
    page.add_script_tag(path=UI / 'ide-widgets.js')
    page.evaluate('pushPlan()')
    bar = page.locator('.go-live-steps')
    expect(page.locator('main > .go-live-steps + input-area-v3')).to_have_count(1)
    page.evaluate("go('/app/first')")  # Promotion from a draft keeps the same run.
    expect(bar).to_have_count(1)
    page.evaluate("go('/app/second')")
    expect(bar).to_have_count(0)
    page.evaluate('pushPlan()')
    expect(bar).to_have_count(1)
    page.evaluate("() => {project = 'two'; syncProject(); pushPlan()}")
    expect(bar).to_have_count(0)


def recipients(page):
    page.evaluate('''async () => {
      window.people = ['alpha', 'beta']; window.sent = []; window.online = true;
      window.panel = GeminiOfficeSwarmPanel.mount(document.body, {
        getOverview: () => online ? {ok: true, swarm_id: 'demo', status: 'active',
          members: people.map(name => ({name, state: 'running'}))} : {ok: false},
        userPost: q => {sent.push(q); return {ok: true}},
        pollIntervalMs: 60000
      });
      panel.setExpanded(true); await panel.refresh();
    }''')
    recipient = page.locator('[data-go-swarm-target]')
    draft = page.locator('[data-go-swarm-input]')
    send = page.locator('[data-go-swarm-send]')
    feedback = page.locator('[data-go-swarm-feedback]')
    expect(send).to_have_text('发送给全体')
    recipient.select_option('alpha')
    draft.fill('检查表格')
    page.evaluate("async () => {people = ['beta']; await panel.refresh(); await panel.refresh()}")
    expect(draft).to_have_value('检查表格')
    expect(recipient).to_have_value('')
    expect(send).to_be_disabled()
    expect(feedback).to_contain_text('重新选择')
    draft.press('Enter')
    page.evaluate("async () => {people.push('alpha'); await panel.refresh()}")
    expect(send).to_be_disabled()
    recipient.select_option('beta')
    page.evaluate("people = ['alpha']")  # The recipient disappeared before the scheduled poll.
    send.click()
    expect(recipient).to_have_value('')
    expect(send).to_be_disabled()
    recipient.select_option('alpha')
    page.evaluate('online = false')
    send.click()
    expect(feedback).to_contain_text('无法核实')
    expect(draft).to_have_value('检查表格')
    page.evaluate('online = true')
    draft.fill('通知 @all')
    send.click()
    expect(feedback).to_contain_text('增加接收人')
    assert page.evaluate('sent') == []
    draft.fill('检查 demo@all.example')
    send.click()
    expect(draft).to_have_value('')
    assert page.evaluate('sent[0].mentions') == ['alpha']
    draft.fill('第二轮')
    page.evaluate("panel.onBoardEvent({kind: 'kill', member: 'alpha'})")
    expect(send).to_be_disabled()
    recipient.select_option('all')
    expect(send).to_have_text('发送给全体')
    send.click()
    assert page.evaluate('sent.map(s => s.mentions)') == [['alpha'], ['all']]
    page.evaluate('panel.destroy()')


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch()
        for width, theme in [(320, 'light'), (1024, 'dark')]:
            page = browser.new_page(viewport={'width': width, 'height': 720}, color_scheme=theme,
                                    service_workers='block', offline=True)
            errors = []
            page.on('pageerror', lambda e: errors.append(str(e)))
            page.set_default_timeout(3000)
            page.set_content('<!doctype html><meta name="color-scheme" content="light dark"><body></body>')
            page.add_style_tag(path=UI / 'conversation.css')
            page.add_script_tag(path=UI / 'ide-widgets.js')
            page.add_script_tag(path=UI / 'swarm-panel.js')
            questions(page)
            plan(page)
            recipients(page)
            plan_navigation(page)
            assert not errors, errors
            page.close()
            print(f'[PASS] {width}px {theme}: questions, inline checklist and recipients')
        browser.close()


if __name__ == '__main__':
    main()
