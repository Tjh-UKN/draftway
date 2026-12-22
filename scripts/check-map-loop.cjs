// Fresh Edge profile. Vite creates the initial snapshot only. Every action after
// loading it goes through the Workbench UI, optionally from the production build.
const assert = require('node:assert/strict');
const playwright = require('playwright');

async function makeFixture() {
  const c = await import('/src/next/core.ts');
  const workspace = c.createWorkspace('发布评审', 'project');
  const [, source, experiment] = workspace.nodes;
  source.title = '反馈与决策';
  source.body = '核对试用反馈，整理本轮结论。';
  experiment.title = '并行验证';
  experiment.body = '分别核对两条发布路径。';
  let s = {...c.initialWorkbench(), activeId: workspace.id, spaces: [workspace]};
  const now = Date.now();
  const answer = '## 本轮结论\n\n切换会话后应保留阅读位置。先恢复上次阅读的段落，再提示新消息。\n\n| 场景 | 预期 |\n| --- | --- |\n| 返回旧对话 | 保留位置 |\n\n```js\nconst keep = true;\n```';
  const excerpt = '把跨工作区搜索加入回归测试。';
  const draft = '请保留这段尚未发出的草稿。';
  s = c.createSession(s, workspace.id, source.id, 'research', now - 60000, 'codex', '试用反馈分析');
  const session = s.sessions.at(-1);
  session.draft = draft;
  session.messages.push(
    {id:'findings-user', role:'user', at:now - 54000, text:'请汇总这次试用中最关键的发现。'},
    {id:'findings-assistant', role:'assistant', at:now - 50000, text:answer},
    {id:'followup-user', role:'user', at:now - 49000, text:'还有哪些需要验证？'},
    {id:'followup-assistant', role:'assistant', at:now - 40000, text:'还要检查搜索结果能否定位到原文。\n\n' + excerpt},
  );
  for (const [id, offset] of [['findings', 54000], ['followup', 49000]]) {
    s.runs.push({id, sessionId:session.id, state:'succeeded', outcome:'succeeded', startedAt:now-offset, dueAt:now-offset+1000});
  }
  s = c.createSession(s, workspace.id, source.id, 'waiting', now - 30000, 'pi', '量化验收标准');
  s.sessions.at(-1).messages.push(
    {id:'waiting-user', role:'user', at:now - 29000, text:'列出还需确认的验收标准。'},
    {id:'waiting-assistant', role:'assistant', at:now - 26000, text:'需要确认目标设备和样本量。'},
  );
  s.runs.push({id:'waiting', sessionId:'waiting', state:'needs_input', outcome:'needs_input', startedAt:now-29000, dueAt:now-26000});
  s = c.selectWorkspaceTab(s, workspace.id);
  return {key:c.shellStorageKey, value:JSON.stringify(c.parseWorkbench(s)), answer, excerpt, draft,
    sourceId:source.id, experimentId:experiment.id};
}

(async () => {
  const browser = await playwright.chromium.launch({channel:'msedge', headless:true});
  const page = await browser.newPage({viewport:{width:1366, height:840}});
  const errors = [];
  page.on('pageerror', error=>errors.push(error.message));
  page.setDefaultTimeout(15000);
  page.setDefaultNavigationTimeout(90000);
  const button = (name, scope=page)=>scope.getByRole('button', {name, exact:true});
  const shot = name=>page.screenshot({path:'artifacts/map-loop-'+name+'.png', animations:'disabled'});
  const saved = ()=>page.locator('.shell-status').getByText('已保存到本机', {exact:true}).waitFor();
  const inspector = page.getByRole('complementary', {name:'节点详情'});
  const view = page.locator('.session-view:visible');
  const message = id=>view.locator('[data-message-id="'+id+'"]');
  const inspect = async id=>{
    const node = page.locator('.graph-node[data-node-id="'+id+'"]');
    await node.hover();
    await node.locator('.graph-node-details').click();
    await inspector.waitFor();
  };
  try {
    await page.goto(process.env.NORTHSTAR_URL || 'http://127.0.0.1:1420/next.html');
    await saved();
    const fixture = await page.evaluate(makeFixture);
    if (process.env.DRAFTWAY_BUILD_URL) {
      await page.goto(process.env.DRAFTWAY_BUILD_URL);
      await saved();
    }
    await page.evaluate(({key, value})=>localStorage.setItem(key, value), fixture);
    const reload = async ()=>{await page.reload(); await saved();};
    const snapshot = async ()=>{
      await saved();
      return page.evaluate(key=>JSON.parse(localStorage.getItem(key)), fixture.key);
    };
    const checkBatch = (state,sentId)=>{
      assert.equal(state.runs.length, sentId?4:3);
      for (const item of state.sessions.slice(2)) {
        assert.equal(item.nodeId, fixture.experimentId);
        assert.equal(item.integrationId, 'demo-agent');
        assert.equal(item.messages.length, item.id===sentId?2:0);
        assert.ok(!item.queuedMessages?.length);
      }
    };
    await reload();
    const waiting = button('打开反馈与决策的待输入会话 1');
    await waiting.waitFor();
    await shot('map');
    await button('折叠分支').click();
    const collapsed = button('打开发布评审的待输入会话 1');
    await collapsed.waitFor();
    assert.match(await collapsed.getAttribute('title'), /含折叠分支/);
    await button('展开分支').click();
    await waiting.click();
    await message('waiting-user').waitFor();
    await button('继续模拟', view).waitFor();
    await page.getByRole('tab', {name:'工作区', exact:true}).click();

    await inspect(fixture.experimentId);
    await page.screenshot({path:'artifacts/loop-map.png', animations:'disabled'});
    await button('从节点发起并行任务', inspector).click();
    const launch = page.getByRole('dialog', {name:'并行任务'});
    await launch.getByText(/并行验证/).waitFor();
    const common = launch.getByLabel('共同任务');
    assert.equal(await common.inputValue(), '');
    await common.fill('核对发布条件');
    await button('带入节点正文', launch).click();
    assert.equal(await common.inputValue(), '核对发布条件\n\n分别核对两条发布路径。');
    assert.ok(await button('已加入正文', launch).isDisabled());
    const edited = '核对发布条件\n\n分别核对两条发布路径，标注阻塞项。';
    await common.fill(edited);
    await launch.getByLabel('独立指令 1').fill('检查安装路径');
    await launch.getByLabel('独立指令 2').fill('检查自动更新');
    await button('关闭弹窗',launch).click();
    await button('并行任务').click();
    assert.equal(await common.inputValue(),'');
    await page.keyboard.press('Escape');
    await button('从节点发起并行任务', inspector).click();
    assert.equal(await common.inputValue(),edited);
    assert.equal(await launch.getByLabel('独立指令 2').inputValue(),'检查自动更新');
    await shot('launch');
    await button('创建草稿 × 2', launch).click();
    await button('查看并行批次', view).waitFor();
    const prepared = await snapshot();
    const workers = prepared.sessions.slice(2);
    assert.deepEqual(workers.map(item=>item.draft), [edited+'\n\n检查安装路径', edited+'\n\n检查自动更新']);
    assert.equal(prepared.spaces[0].nodes.find(node=>node.id===fixture.experimentId).body, '分别核对两条发布路径。');
    assert.ok(workers[0].parallelBatch && workers[1].parallelBatch===workers[0].parallelBatch);
    checkBatch(prepared);
    await button('查看并行批次', view).click();
    await page.getByText(/收到文字回复后即可汇总/).waitFor();
    assert.equal(await button('汇总到草稿').count(),0);
    await page.keyboard.press('Escape');
    await button('发送消息',view).click();
    await view.getByText('模拟执行已完成。',{exact:true}).waitFor();
    await button('查看并行批次', view).click();
    await button('汇总到草稿').waitFor();
    await shot('batch');
    await button('汇总到草稿').click();
    await page.locator('.sidebar-chats button').filter({hasText:'汇总 · 核对发布条件'}).waitFor();
    const summarized = await snapshot();
    checkBatch(summarized,workers[0].id);
    assert.equal(summarized.sessions.length, 5);
    const summary = summarized.sessions.at(-1);
    assert.equal(summary.sourceBatch, workers[0].parallelBatch);
    assert.ok(!summary.parallelBatch && workers.every(item=>summary.draft.includes(item.draft)));
    assert.ok(summary.draft.includes('模拟执行已完成。'));

    // Keep the earlier of two answers. Returning to the latest answer would
    // be an incorrect jump even though both answers belong to the same chat.
    await page.locator('.sidebar-chats button').filter({hasText:'试用反馈分析'}).click();
    const first = message('findings-assistant');
    const keep = button('保留到地图', first);
    const show = button('查看地图产物', first);
    await first.hover();
    assert.equal(await button('保留到地图', message('findings-user')).count(), 0);
    await keep.click();
    await show.waitFor();
    const notice = view.getByRole('status').filter({hasText:'已保留到地图'});
    await notice.waitFor();
    const noticeBox = await notice.boundingBox();
    const draftBox = await view.getByLabel('会话消息').boundingBox();
    assert.ok(noticeBox.y + noticeBox.height <= draftBox.y);
    await shot('kept');
    const kept = await snapshot();
    const products = state=>state.spaces[0].nodes.filter(node=>node.kind==='artifact');
    assert.equal(products(kept).length, 1);
    const [product] = products(kept);
    assert.equal(product.parentId, fixture.sourceId);
    assert.equal(product.body, fixture.answer);
    assert.equal(product.sourceMessage.sessionId, 'research');
    assert.equal(product.sourceMessage.messageId, 'findings-assistant');
    await reload();
    await show.click();
    const back = button('回到原消息', inspector);
    await back.waitFor();
    assert.equal(await inspector.getByLabel('节点正文').inputValue(), fixture.answer);
    await shot('product');
    await button('阅读产物', inspector).click();
    const reader = page.getByRole('dialog',{name:'本轮结论'});
    await reader.locator('article table').waitFor();
    await reader.locator('article pre').waitFor();
    const tableWidth = (await reader.locator('article table').boundingBox()).width;
    const articleWidth = (await reader.locator('article').boundingBox()).width;
    assert.ok(tableWidth > articleWidth * .85);
    assert.equal(await reader.locator('article h2').count(), 0);
    assert.equal(await reader.getByLabel('复制产物正文').evaluate(node=>getComputedStyle(node).opacity), '1');
    await shot('reader');
    await page.keyboard.press('Escape');
    await reader.waitFor({state:'hidden'});
    await inspect(fixture.sourceId);
    const output = inspector.getByRole('region',{name:'产出区'});
    await output.getByRole('button',{name:/本轮结论/}).waitFor();
    await shot('outputs');
    await output.getByRole('button',{name:/本轮结论/}).click();
    await back.waitFor();
    await back.click();
    await view.locator('[data-message-id="findings-assistant"][data-jump=true]').waitFor();
    assert.equal(await view.getByLabel('会话消息').inputValue(), fixture.draft);
    await shot('origin');
    await show.click();
    await button('创建下一步', inspector).click();
    const title = page.getByLabel('节点标题', {exact:true});
    await title.fill('复测阅读位置恢复');
    await title.press('Enter');
    await button('编辑复测阅读位置恢复标题').waitFor();
    await saved();
    await reload();
    await button('编辑复测阅读位置恢复标题').waitFor();
    await shot('next');
    const last = await snapshot();
    assert.equal(products(last).length, 1);
    assert.equal(products(last)[0].id, product.id);
    const child = last.spaces[0].nodes.find(node=>node.title==='复测阅读位置恢复');
    assert.ok(child?.task && child.parentId===product.id);
    assert.equal(last.sessions.find(item=>item.id==='research').draft, fixture.draft);
    checkBatch(last,workers[0].id);

    // Use the browser's DOM selection on rendered text, not the full Markdown.
    await page.locator('.sidebar-chats button').filter({hasText:'试用反馈分析'}).click();
    const paragraph = message('followup-assistant').locator('.markdown-content p').filter({hasText:fixture.excerpt});
    await paragraph.scrollIntoViewIfNeeded();
    await paragraph.evaluate(node=>window.getSelection().selectAllChildren(node));
    await button('保留选段').waitFor();
    await shot('excerpt');
    await button('保留选段').click();
    await page.waitForFunction(key=>JSON.parse(localStorage.getItem(key)).spaces[0].nodes
      .some(node=>node.sourceMessage?.excerpt), fixture.key);
    await reload();
    const excerpts = products(await snapshot());
    assert.equal(excerpts.length, 2);
    const excerpt = excerpts.find(node=>node.sourceMessage.messageId==='followup-assistant');
    assert.equal(excerpt.parentId, fixture.sourceId);
    assert.equal(excerpt.sourceMessage.excerpt, fixture.excerpt);
    assert.equal(excerpt.body, fixture.excerpt);
    assert.deepEqual(errors, []);
    console.log('PASS: map activity and collapse, node-bound parallel drafts and summary, keep answer and excerpt, restored source jump, next task');
  } catch (error) {
    await shot('failure');
    console.error(errors, (await page.locator('body').innerText()).slice(-1200));
    throw error;
  } finally {
    await browser.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
