// The dev server supplies only a fixture. All subsequent changes are made
// through Workbench, optionally in DRAFTWAY_BUILD_URL, in a fresh Edge profile.
const assert = require('node:assert/strict');
const playwright = require('playwright');

async function makeFixture() {
  const c = await import('/src/next/core.ts');
  const {retainReply} = await import('/src/next/retained-reply.ts');
  const work = c.createWorkspace('编辑器发布', 'project');
  const archive = c.createWorkspace('可用性研究', 'project');
  const [, issue, task] = work.nodes;
  Object.assign(issue, {title:'阅读位置恢复策略', body:'比较段落锚点和固定像素偏移。'});
  Object.assign(task, {title:'回归测试折叠段落', task:true});
  const [, research, other] = archive.nodes;
  Object.assign(research, {title:'阅读行为研究'});
  Object.assign(other, {title:'整理访谈逐字稿', task:true});
  const excerpt = '只引用这段关于导航的观察。';
  const note = {...research, id:'notes-doc', title:'访谈手记', kind:'document',
    body:'记录对象和日期单独保存。\r\n'+excerpt};
  archive.nodes.push(note);
  let state = {...c.initialWorkbench(), activeId:work.id, spaces:[work, archive]};
  const yesterday = Date.now() - 86400000;

  function session(space, node, id, title, answer, status='succeeded') {
    const at = yesterday + state.sessions.length * 60000;
    state = c.createSession(state, space.id, node.id, id, at, 'codex', title);
    const next = state.sessions.at(-1);
    if (answer) {
      next.messages.push(
        {role:'user', id:id+'-user', text:title, at:at+1000},
        {role:'assistant', id:id+'-assistant', text:answer, at:at+2000},
      );
      state.runs.push({sessionId:id, id, state:status, outcome:status, startedAt:at+1000, dueAt:at+2000});
    }
    return next;
  }
  function report(space, node, id, title, body) {
    const origin = session(space, node, id, title, body);
    const message = origin.messages.at(-1);
    const nodeId = id+'-result';
    state = retainReply(state, {sessionId:id, message, nodeId, parentId:node.id, title, at:message.at+1000});
    return {nodeId, title, body};
  }

  const evidence = report(work, issue, 'local', '长会话复测记录', '字号改变后，按消息标识定位能回到上次阅读的段落。');
  const source = report(archive, research, 'remote', '访谈结论', '参与者希望保留上次阅读的段落，并单独标出新增消息。');
  session(archive, other, 'unrelated', '研究组待确认', '请确认下轮访谈时间。', 'needs_input');
  session(work, task, 'waiting', '确认回归范围', '请确认是否覆盖双栏阅读。', 'needs_input');
  const draft = '请补充使用键盘展开折叠段落的步骤。';
  session(work, issue, 'notes', '补充测试步骤').draft = draft;
  state = c.selectWorkspaceTab(state, work.id);
  return {key:c.shellStorageKey, value:JSON.stringify(c.parseWorkbench(state)), evidence, source, draft, note, excerpt,
    workId:work.id, workName:work.name, archiveId:archive.id, issueId:issue.id, issueTitle:issue.title,
    taskTitle:task.title, otherTitle:other.title};
}

(async()=>{
  const browser = await playwright.chromium.launch({channel:'msedge', headless:true});
  const page = await browser.newPage({viewport:{width:1366, height:840}});
  const errors = [];
  page.on('pageerror', error=>errors.push(error.message));
  page.setDefaultTimeout(15000);
  page.setDefaultNavigationTimeout(90000);
  const shot = name=>page.screenshot({path:'artifacts/continuity-'+name+'.png', animations:'disabled'});
  const button = (name, scope=page)=>scope.getByRole('button', {name, exact:true});
  const dialog = name=>page.getByRole('dialog', {name, exact:true});
  const field = (scope, name)=>scope.getByLabel(name, {exact:true});
  const saved = ()=>page.locator('.shell-status').getByText('已保存到本机', {exact:true}).waitFor();
  const inspector = page.getByRole('complementary', {name:'节点详情'});
  const view = page.locator('.session-view:visible');
  const selected = title=>inspector.getByRole('heading', {name:title, exact:true}).waitFor();
  const inspect = async title=>{
    const node = page.locator('.graph-node:visible').filter({has:button('查看'+title+'详情')});
    await node.hover();
    await button('查看'+title+'详情', node).click();
    await selected(title);
  };
  const updateBody = async(title, text)=>{
    await selected(title);
    await field(inspector, '节点正文').fill(text);
    await field(inspector, '节点正文').blur();
    await saved();
  };
  try {
    await page.goto(process.env.NORTHSTAR_URL || 'http://127.0.0.1:1420/next.html');
    await saved();
    const f = await page.evaluate(makeFixture);
    if (process.env.DRAFTWAY_BUILD_URL) {
      await page.goto(process.env.DRAFTWAY_BUILD_URL);
      await saved();
    }
    await page.evaluate(({key, value})=>localStorage.setItem(key, value), f);
    const reload = async()=>{await page.reload(); await saved();};
    const snapshot = async()=>{
      await saved();
      return page.evaluate(key=>JSON.parse(localStorage.getItem(key)), f.key);
    };
    const target = state=>state.spaces.find(w=>w.id===f.workId).nodes.find(node=>node.id===f.issueId);
    await reload();
    assert.equal((await snapshot()).activeId, f.workId);
    await inspect(f.issueTitle);

    // Change the evidence itself between decisions. History and restoration
    // must read the original snapshot, not whatever the source says today.
    const first = '以消息标识恢复阅读位置。';
    const second = '暂时保留像素偏移方案。';
    const amended = '折叠段落后，旧消息可能暂时不可见。';
    const confirm = async(action, text, reason, evidenceId=f.evidence.nodeId)=>{
      await button(action, inspector).click();
      const form = dialog(action);
      if (action==='修订判断') assert.equal(await field(form,'判断内容').inputValue(), first);
      await field(form, '判断内容').fill(text);
      assert.ok(await button('确认判断', form).isDisabled());
      await field(form, '判断依据').fill(reason);
      await field(form, '证据节点').selectOption(evidenceId);
      await button('确认判断', form).click();
      await form.waitFor({state:'hidden'});
      await inspector.getByText(text, {exact:true}).waitFor();
    };
    await confirm('记录判断', first, '调整字号后，段落仍能准确定位。');
    const original = target(await snapshot()).decisions[0];
    assert.equal(original.evidence.body, f.evidence.body);
    await inspect(f.evidence.title);
    await updateBody(f.evidence.title, amended);
    await inspect(f.issueTitle);
    await confirm('修订判断', second, '先验证折叠场景，降低发布风险。');
    await reload();
    await selected(f.issueTitle);
    await button('判断历史', inspector).click();
    const history = dialog('判断历史');
    const evidence = history.getByRole('region', {name:'证据快照'});
    await evidence.getByText(amended, {exact:true}).waitFor();
    await button('第 1 版', history).click();
    await evidence.getByText(f.evidence.body, {exact:true}).waitFor();
    await history.getByText(/原文已变化/).waitFor();
    await shot('history');
    await button('恢复为新版', history).click();
    const restore = dialog('恢复判断');
    await field(restore, '判断依据').fill('折叠消息先展开再定位，保留原判断。');
    await button('确认恢复', restore).click();
    await restore.waitFor({state:'hidden'});
    await inspector.getByText(first, {exact:true}).waitFor();
    const decisions = target(await snapshot()).decisions;
    assert.deepEqual(decisions.map(d=>d.text), [first, second, first]);
    assert.deepEqual(decisions[0], original);
    assert.equal(decisions[1].evidence.body, amended);
    assert.notEqual(decisions[2].id, original.id);
    assert.equal(decisions[2].fromId, original.id);
    assert.deepEqual(decisions[2].evidence, original.evidence);

    // Previewing or attaching another workspace's result must never send it.
    const add = '引用其他工作区的产物';
    await button(add, inspector).click();
    const picker = dialog(add);
    assert.equal(await button('预览 '+f.evidence.title, picker).count(), 0);
    await field(picker, '搜索工作区、标题或正文').fill('新增消息');
    await button('预览 '+f.source.title, picker).click();
    assert.equal(await field(picker,'引用预览').inputValue(), f.source.body);
    assert.equal(target(await snapshot()).references?.length||0, 0);
    await shot('preview');
    await button('加入引用', picker).click();
    await picker.waitFor({state:'hidden'});
    const stored = await snapshot();
    const [ref] = target(stored).references;
    assert.equal(stored.sessions.length, 5);
    assert.equal(stored.runs.length, 4);
    assert.equal(ref.workspaceId, f.archiveId);
    assert.equal(ref.nodeId, f.source.nodeId);
    assert.equal(ref.body, f.source.body);
    await button(add, inspector).click();
    await button('预览 '+f.source.title, picker).click();
    assert.ok(await button('加入引用', picker).isDisabled());
    await page.keyboard.press('Escape');
    await picker.waitFor({state:'hidden'});
    const openRef = button('查看引用 '+f.source.title, inspector);
    const preview = dialog('引用快照');
    await openRef.click();
    await button('查看来源', preview).click();
    const newer = '新增访谈需要单独验证手机端操作。';
    await updateBody(f.source.title, newer);
    assert.equal((await snapshot()).activeId, f.archiveId);
    await button(f.workName, page.getByRole('navigation', {name:'工作区', exact:true})).click();
    await selected(f.issueTitle);
    await openRef.click();
    await preview.getByText(/来源已更新/).waitFor();
    assert.equal(await field(preview, '快照正文').inputValue(), f.source.body);
    await shot('snapshot');
    await button('引用到新草稿', preview).click();
    await preview.waitFor({state:'hidden'});
    const draft = await field(view, '会话消息').inputValue();
    assert.ok(draft.includes(f.source.body) && !draft.includes(newer));
    const drafted = await snapshot();
    const created = drafted.sessions.at(-1);
    assert.equal(drafted.sessions.length, 6);
    assert.equal(drafted.runs.length, 4);
    assert.equal(created.workspaceId, f.workId);
    assert.equal(created.nodeId, f.issueId);
    assert.equal(created.draft, draft);
    assert.equal(created.messages.length, 0);
    assert.ok(!created.queuedMessages?.length);
    assert.equal(drafted.sessions.find(item=>item.id==='notes').draft, f.draft);
    await shot('draft');

    // Simulate the next visit. Verify the actual destination after each jump.
    await reload();
    const resume = dialog('继续工作');
    const row = (kind, text)=>resume.locator('button[data-kind="'+kind+'"]').filter({hasText:text});
    const jump = async(kind, text)=>{
      if (!await resume.isVisible()) await button('继续工作').click();
      await row(kind, text).click();
      await resume.waitFor({state:'hidden'});
    };
    await button('继续工作').click();
    await row('last',created.title).waitFor();
    await row('decision',first).waitFor();
    await row('attention','确认回归范围').waitFor();
    await row('task',f.taskTitle).waitFor();
    await row('draft','补充测试步骤').waitFor();
    await row('result',f.evidence.title).waitFor();
    const visible = await resume.innerText();
    for (const unrelated of ['研究组待确认', f.otherTitle, second]) assert.ok(!visible.includes(unrelated));
    await shot('resume');
    const find = field(resume, '搜索工作进度');
    await find.fill('研究组待确认');
    assert.equal(await resume.locator('button[data-kind]').count(), 0);
    await find.fill('先展开再定位');
    assert.equal(await resume.locator('button[data-kind]').count(), 1);
    await find.press('Enter');
    await resume.waitFor({state:'hidden'});
    await selected(f.issueTitle);
    await inspector.getByText(first, {exact:true}).waitFor();
    await openRef.waitFor();
    await shot('inspector');
    await page.keyboard.press('Control+Shift+j');
    await resume.waitFor();
    await jump('result',f.evidence.title);
    await selected(f.evidence.title);
    assert.equal(await field(inspector, '节点正文').inputValue(), amended);
    await jump('task', f.taskTitle);
    await selected(f.taskTitle);
    await jump('attention', '确认回归范围');
    await view.locator('[data-message-id="waiting-user"]').waitFor();
    await button('继续模拟',view).waitFor();
    await jump('draft', '补充测试步骤');
    assert.equal(await field(view, '会话消息').inputValue(), f.draft);
    await jump('decision', first);
    await selected(f.issueTitle);
    const common = '按阅读场景分别验证正常、折叠和分栏布局。';
    await button('从节点发起并行任务', inspector).click();
    const parallel = dialog('并行任务');
    await field(parallel, '共同任务').fill(common);
    await button('关闭弹窗', parallel).click();
    await reload();
    await button('继续工作').click();
    await resume.getByRole('navigation', {name:'进度分类'}).getByRole('button', {name:/未发草稿/}).click();
    assert.equal(await resume.locator('button[data-kind="draft"]').count(), 3);
    await jump('draft', common);
    assert.equal(await field(parallel, '共同任务').inputValue(), common);
    await parallel.getByText(f.issueTitle, {exact:true}).waitFor();
    await button('关闭弹窗', parallel).click();
    await openRef.click();
    await button('移除引用',preview).click();
    await button('确认移除',preview).click();
    await preview.waitFor({state:'hidden'});
    await reload();
    const last = await snapshot();
    assert.equal(target(last).references?.length||0, 0);
    assert.deepEqual(target(last).decisions, decisions);
    assert.equal(last.spaces.find(w=>w.id===f.archiveId).nodes.find(n=>n.id===f.source.nodeId).body, newer);
    assert.equal(last.sessions.find(item=>item.id===created.id).draft, draft);
    assert.equal(last.runs.length, 4);

    // A Windows line break takes two code units in the source and only one
    // in the textarea. Selecting the last line must not leak the first line.
    await button(add, inspector).click();
    await button('预览 '+f.note.title, picker).click();
    const text = field(picker,'引用预览');
    await text.focus();
    await text.evaluate(el=>el.setSelectionRange(el.value.lastIndexOf('\n')+1,el.value.length));
    await button('引用选段', picker).click();
    const [excerpt] = target(await snapshot()).references;
    assert.equal(excerpt.body, f.excerpt);
    assert.equal(excerpt.excerpt, true);
    await confirm('修订判断', '定位后单独显示新消息。', '保留阅读位置并提供继续阅读入口。', 'reference:'+excerpt.id);
    const openExcerpt = button('查看引用 '+f.note.title, inspector);
    await openExcerpt.click();
    await button('查看来源', preview).click();
    await selected(f.note.title);
    await button('删除节点及子节点', inspector).click();
    await saved();
    await button(f.workName, page.getByRole('navigation', {name:'工作区', exact:true})).click();
    await saved();
    await reload();
    await openExcerpt.click();
    await preview.getByText('来源已移除', {exact:true}).waitFor();
    assert.equal(await field(preview,'快照正文').inputValue(), f.excerpt);
    assert.equal(await button('查看来源', preview).count(), 0);
    await button('移除引用', preview).click();
    await button('确认移除', preview).click();
    await preview.waitFor({state:'hidden'});
    await saved();
    await reload();
    await button('判断历史', inspector).click();
    await evidence.getByText(f.excerpt, {exact:true}).waitFor();
    assert.equal(await button('打开证据节点', evidence).count(), 0);
    const afterDeletion = await snapshot();
    assert.equal(afterDeletion.runs.length, 4);
    assert.equal(target(afterDeletion).references?.length||0, 0);
    assert.equal(target(afterDeletion).decisions.at(-1).evidence.referenceId, excerpt.id);
    await shot('evidence');
    assert.deepEqual(errors, []);
    console.log('PASS: two workspaces, decision history, full and partial cross-project snapshots, source changes and deletion, unsent draft, five resume destinations');
  } catch (error) {
    await shot('failure');
    console.error(errors, (await page.locator('body').innerText()).slice(-1400));
    throw error;
  } finally {
    await browser.close();
  }
})().catch(error=>{console.error(error); process.exitCode=1;});
