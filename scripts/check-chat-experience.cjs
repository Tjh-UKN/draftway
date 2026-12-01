const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
let playwright;
try { playwright = require('playwright'); } catch {
  playwright = require(require.resolve('playwright', {paths: [path.join(process.env.USERPROFILE, '.cache/codex-runtimes/codex-primary-runtime/dependencies/node')]}));
}

(async () => {
  const browser = await playwright.chromium.launch({channel: 'msedge', headless: true});
  const page = await browser.newPage({viewport: {width: 1400, height: 860}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.goto(process.env.NORTHSTAR_URL || 'http://127.0.0.1:1420/next.html');
    await page.locator('.shell-status').getByText('已保存到本机', {exact: true}).waitFor();
    await page.evaluate(async () => {
      const core = await import('/src/next/core.ts');
      const state = core.createSession(core.initialWorkbench(), 'design', null, 'qa-chat', 1, 'codex', '会话体验验证');
      const messages = [];
      for (let index = 0; index < 24; index++) {
        messages.push({id: 'prompt-' + index, role: 'user', text: '历史指令 ' + index, at: Date.now()});
        messages.push({id: 'reply-' + index, role: 'assistant', text: '这是本轮的结构化回复。', at: Date.now()});
      }
      messages.at(-2).text = '最后一条指令\n' + Array(17).fill('这是一条用于验证折叠和搜索的历史指令。').join('\n') + '\n测试折叠关键字';
      messages.at(-1).text = '这是可以引用的段落。\n\n```js\nconst ready = true;\n```';
      state.sessions[0].messages = messages;
      state.runs = [{id:'legacy',sessionId:'qa-chat',state:'succeeded',outcome:'succeeded',startedAt:1,dueAt:2}];
      state.artifacts = [{id:'legacy-artifact',sessionId:'qa-chat',runId:'legacy',title:'旧版自动副本',text:messages.at(-1).text}];
      localStorage.setItem(core.shellStorageKey, JSON.stringify(state));
    });
    await page.reload();
    const draft = page.getByRole('textbox', {name: '会话消息', exact: true});
    const log = page.getByRole('log', {name: '会话记录'});
    const lastPrompt = log.locator('[data-message-id="prompt-23"]');
    const fold = lastPrompt.getByRole('button', {name: '展开消息'});
    await fold.click();
    assert.equal(await lastPrompt.getByRole('button', {name: '收起消息'}).getAttribute('aria-expanded'), 'true');
    await lastPrompt.getByRole('button', {name: '收起消息'}).click();
    assert.equal(await log.getByText('旧版自动副本', {exact:true}).count(), 0);
    const lastReply = log.locator('[data-message-id="reply-23"]');
    await lastPrompt.getByRole('button', {name:'折叠本轮回复'}).click();
    await lastReply.waitFor({state:'hidden'});
    await draft.press('Control+f');
    await page.getByRole('textbox', {name:'查找会话内容'}).fill('可以引用的段落');
    await lastReply.waitFor();
    await page.getByRole('button', {name:'关闭查找'}).click();
    await lastReply.waitFor({state:'hidden'});
    await page.reload();
    const unfold=lastPrompt.getByRole('button', {name:'展开本轮回复'});
    await unfold.waitFor();
    assert.equal(await unfold.getAttribute('aria-expanded'),'false');
    await unfold.press('Enter');
    await lastReply.waitFor();
    await draft.press('ArrowUp');
    assert.match(await draft.inputValue(), /^最后一条指令/);
    await draft.press('ArrowUp');
    assert.equal(await draft.inputValue(), '历史指令 22');
    await draft.press('ArrowDown');
    await draft.press('ArrowDown');
    assert.equal(await draft.inputValue(), '');

    await draft.press('Control+f');
    await page.getByRole('textbox', {name: '查找会话内容'}).fill('测试折叠关键字');
    await page.getByRole('search').getByText('1 / 1', {exact: true}).waitFor();
    assert.equal(await lastPrompt.locator('.message-text').getAttribute('class'), 'message-text');
    await page.getByRole('button', {name: '关闭查找'}).click();
    await page.getByRole('navigation', {name: '跳转到历史消息'}).getByRole('button', {name: '跳到：历史指令 0', exact: true}).click();
    await log.locator('[data-message-id="prompt-0"]').waitFor();
    await page.getByRole('button', {name: '回到最新消息'}).click();
    const reply = log.locator('[data-message-id="reply-23"] .markdown-content p').first();
    await reply.waitFor();
    await reply.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await page.getByRole('button', {name: '添加到对话'}).click();
    assert.equal(await draft.inputValue(), '> 这是可以引用的段落。');
    await draft.press('Shift+Enter');
    await draft.press('End');
    await draft.press('a');
    assert.equal(await draft.inputValue(), '> 这是可以引用的段落。\na');

    const width = page.getByRole('button', {name: '会话宽度'});
    const normalWidth = (await draft.boundingBox()).width;
    await width.click();
    await page.getByRole('menuitemradio', {name: '加宽'}).click();
    assert.equal(await page.locator('.session-view:visible').getAttribute('data-chat-width'), 'wide');
    assert.ok((await draft.boundingBox()).width > normalWidth + 150);
    await page.reload();
    assert.equal(await draft.inputValue(), '> 这是可以引用的段落。\na');
    assert.equal(await page.locator('.session-view:visible').getAttribute('data-chat-width'), 'wide');
    await log.locator('[data-message-id="reply-23"] .chat-code-block header').getByText('js', {exact:true}).waitFor();
    await log.locator('[data-message-id="reply-23"] .hljs-keyword').getByText('const', {exact:true}).waitFor();
    fs.mkdirSync('artifacts/chat-experience', {recursive: true});
    await page.screenshot({path: 'artifacts/chat-experience/transcript.png'});
    await page.setViewportSize({width: 960, height: 690});
    await page.evaluate(async () => {
      const [core,docking] = await Promise.all([import('/src/next/core.ts'),import('/src/next/docking.ts')]);
      const state = JSON.parse(localStorage.getItem(core.shellStorageKey));
      const space = state.spaces.find(space=>space.id==='design');
      space.dock = docking.splitDockGroup(space.dock,space.dock.activeGroupId,'row','qa-right-pane');
      localStorage.setItem(core.shellStorageKey,JSON.stringify(state));
    });
    await page.reload();
    await draft.waitFor();
    const box = await draft.boundingBox();
    assert.ok(box.width<390&&box.x>=0&&box.x+box.width<=960&&box.y+box.height<=690,JSON.stringify(box));

    await page.evaluate(async () => {
      const {mount} = await import('/scripts/chat-experience-fixture.tsx');
      const container = document.createElement('div');
      document.getElementById('root').style.display = 'none';
      document.body.append(container);
      mount(container);
    });
    const queue = page.getByRole('region', {name: '消息队列'});
    const second = queue.getByRole('listitem').filter({hasText:'继续整理结果'});
    await second.getByRole('button', {name:'移动排队消息'}).press('ArrowUp');
    assert.match(await queue.getByRole('listitem').first().innerText(), /继续整理结果/);
    await second.getByRole('button', {name:'编辑排队消息'}).click();
    await queue.getByRole('textbox', {name:'编辑排队消息'}).fill('只整理当前结果');
    await queue.getByRole('button', {name:'保存'}).click();
    assert.match(await queue.getByRole('listitem').first().innerText(), /只整理当前结果/);
    await page.getByRole('button', {name:'模型：测试模型 0'}).click();
    await page.getByRole('textbox', {name:'搜索模型'}).fill('模型 7');
    await page.getByRole('menuitemradio', {name:'测试模型 7'}).click();
    await page.getByRole('button', {name:'推理强度：低'}).click();
    await page.getByRole('menuitemradio', {name:'高 深入'}).click();
    await page.getByRole('button', {name:'模型：测试模型 7'}).waitFor();
    await page.getByRole('button', {name:'推理强度：高'}).waitFor();
    await page.getByRole('group', {name:'使用什么格式？'}).press('2');
    await page.getByRole('group', {name:'包含哪些结果？'}).press('2');
    await page.getByRole('button', {name:'提交'}).click();
    await page.getByRole('alert').getByText('Error: 验证重试', {exact:true}).waitFor();
    await page.getByRole('button', {name:'提交'}).click();
    await page.getByLabel('测试回答').getByText(/当前结果/).waitFor();
    const answer = await page.getByLabel('测试回答').textContent();
    assert.deepEqual(JSON.parse(answer), {answers:{format:{answers:['表格']},scope:{answers:['当前结果']}}});
    await draft.fill('插话会失败');
    await draft.press('Control+Enter');
    await page.getByRole('alert').filter({hasText:'模拟轮次已结束'}).waitFor();
    assert.equal(await draft.inputValue(),'插话会失败');
    await draft.fill('先把会话标题改短');
    await draft.press('Control+Enter');
    await page.getByLabel('插话回执').filter({hasText:'先把会话标题改短'}).waitFor();
    assert.equal(await draft.inputValue(),'');
    await draft.fill('独立的草稿');
    await draft.press('Control+Shift+Enter');
    await page.getByLabel('插话回执').filter({hasText:'只整理当前结果'}).waitFor();
    assert.equal(await draft.inputValue(),'独立的草稿');
    await draft.fill('');
    await draft.press('Control+Enter');
    await page.getByLabel('插话回执').filter({hasText:'先检查文档'}).waitFor();
    assert.equal(await queue.count(),0);
    assert.deepEqual(errors, []);
    console.log('PASS: transcript, folding, search, prompt recall, history rail, quoting, drafts, layout, queue, model menu, interactive questions and steering shortcuts');
  } finally {
    await browser.close();
  }
})().catch(error => {console.error(error); process.exitCode = 1;});
