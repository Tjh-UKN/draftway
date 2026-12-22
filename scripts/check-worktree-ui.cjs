// Run against a Vite dev server. Replace its app entry before loading, then mock every IPC call.
const assert=require('node:assert/strict');
const path=require('node:path');
const playwright = require('playwright');

(async()=>{
  const browser=await playwright.chromium.launch({channel:'msedge',headless:true});
  const page=await browser.newPage({viewport:{width:960,height:640}});
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.setDefaultTimeout(12000);
  const button=name=>page.getByRole('button',{name,exact:true});
  const toggle=name=>page.getByRole('radio',{name,exact:true});
  const checkbox=name=>page.getByRole('checkbox',{name,exact:true});
  const file=path=>checkbox('选择文件 '+path);
  const calls=cmd=>page.evaluate(key=>window.worktreeTest.calls.filter(c=>c.cmd===key).map(c=>c.args),cmd);
  const set=values=>page.evaluate(values=>{Object.assign(window.worktreeTest,values);},values);
  const edit=(id,values)=>page.evaluate(([id,values])=>{Object.assign(window.worktreeTest.changes[id],values);},[id,values]);
  const assertAlert=message=>page.getByRole('alert').filter({hasText:message}).waitFor();
  const patch=text=>page.getByLabel('文件差异').filter({hasText:text}).waitFor();
  const fits=async()=>{
    const ok=await page.getByRole('dialog').evaluate(dialog=>{
      const {left,right,top,bottom}=dialog.getBoundingClientRect();
      return left>=0&&right<=innerWidth&&top>=0&&bottom<=innerHeight&&dialog.scrollWidth<=dialog.clientWidth+1;
    });
    assert.ok(ok,'Dialog must fit the minimum window width');
  };
  try{
    await page.route('**/next.html',async route=>{
      const response=await route.fetch();
      const html=await response.text();
      assert.match(html,/src="\/src\/next\/entry\.tsx"/);
      await route.fulfill({response,body:html.replace('/src/next/entry.tsx','/scripts/worktree-ui-fixture.tsx')});
    });
    await page.goto(process.env.NORTHSTAR_URL||'http://127.0.0.1:1420/next.html',{timeout:90000});
    await assertAlert('模拟探测错误');
    const common=page.getByLabel('共同任务');
    await common.fill('同一任务');
    assert.ok(await button('创建草稿 × 2').isDisabled());
    await button('重新检查').click();
    await page.getByText('未跟踪 1',{exact:true}).waitFor();
    await fits();
    assert.equal(await page.locator('input[type=radio]:checked').count(),0);
    assert.ok(await button('创建草稿 × 2').isDisabled());
    await page.evaluate(()=>{window.worktreeTest.probe.git=false;});
    await button('刷新仓库状态').click();
    await page.getByText('当前目录未启用 Git').waitFor();
    assert.equal(await page.getByRole('radio').count(),0);
    assert.ok(await button('创建草稿 × 2').isEnabled());
    await page.evaluate(()=>{Object.assign(window.worktreeTest.probe,{git:true,tracked:0});});
    await button('刷新仓库状态').click();
    await page.getByText('已跟踪修改 0',{exact:true}).waitFor();
    assert.ok(await toggle('从当前提交开始').isChecked());
    await page.evaluate(()=>{window.worktreeTest.probe.tracked=2;});
    await button('刷新仓库状态').click();
    await page.getByText('已跟踪修改 2',{exact:true}).waitFor();
    assert.equal(await page.locator('input[type=radio]:checked').count(),0);
    await toggle('共享工作目录').check();
    await page.getByText(/所有 Agent 共用原目录/).waitFor();
    await toggle('继承已跟踪的修改').check();
    await page.getByLabel('独立指令 1').fill('分析根因');
    await page.getByLabel('独立指令 2').fill('复核证据');
    await page.getByLabel('创建后立即发送').check();
    await button('并行发送 × 2').click();
    await page.getByText('正在准备任务…',{exact:true}).waitFor();
    await page.keyboard.press('Escape');
    assert.ok(await common.isDisabled());
    assert.ok(await button('取消').isDisabled());
    assert.equal((await calls('worktree_prepare')).length,1);
    await page.evaluate(()=>window.worktreeTest.failPrepare());
    await assertAlert('模拟创建失败');
    assert.equal(await common.inputValue(),'同一任务');
    assert.ok(await toggle('继承已跟踪的修改').isChecked());
    assert.deepEqual(await page.evaluate(()=>window.worktreeTest.starts),[]);
    await button('并行发送 × 2').click();
    await button('查看方案 1').waitFor();
    const prepared=await calls('worktree_prepare');
    assert.equal(prepared.length,2);
    const {mode,head,workers,workspaceId,cwd}=prepared[1];
    assert.deepEqual([mode,head,workspaceId,cwd],['tracked','abcd1234'.repeat(5),'mock-workspace','X:/mock/original']);
    assert.equal(workers.length,2);
    const [first,second]=workers;
    assert.notEqual(first.id,second.id);
    assert.deepEqual(await page.evaluate(()=>window.worktreeTest.starts),[
      {id:first.id,text:'同一任务\n\n分析根因',cwd:'X:/mock/isolated-0'},
      {id:second.id,text:'同一任务\n\n复核证据',cwd:'X:/mock/isolated-1'},
    ]);

    // Scanning an entire batch is opt-in. Switching from the hub to a peer
    // must use that peer's identity, not the last focused session.
    await button('查看总览').click();
    await button('并行批次').click();
    const batches=page.getByRole('navigation',{name:'并行批次列表'}).getByRole('button');
    const batchSearch=page.getByLabel('搜索并行批次');
    await page.getByText(/共享工作目录/).waitFor();
    assert.equal(await batches.count(),2);
    assert.equal(await button('检查改动').count(),0);
    await batchSearch.press('ArrowDown');
    await button('检查改动').waitFor();
    await batchSearch.fill('分析根因');
    await batches.first().waitFor();
    assert.equal(await batches.count(),1);
    await batchSearch.fill('no-such-session');
    await batches.first().waitFor({state:'hidden'});
    await batchSearch.clear();
    await button('检查改动').waitFor();
    assert.deepEqual(await calls('worktree_batch_changes'),[]);
    assert.deepEqual(await calls('worktree_review'),[]);
    await set({scanError:first.id});
    await button('检查改动').click();
    await page.getByText('模拟目录不可用').waitFor();
    assert.equal(await page.getByText(/无路径重叠/).count(),0);
    await set({scanError:''});
    await button('检查改动').click();
    await page.getByText('1 个重叠文件',{exact:true}).click();
    await page.getByText('shared.ts',{exact:true}).waitFor();
    assert.deepEqual(await calls('worktree_batch_changes'),[{batch:'batch-a'},{batch:'batch-a'}]);
    await fits();
    await button('打开会话 '+second.title).click();
    await button('返回批次').click();
    await button('审查 '+first.title).waitFor();
    assert.equal(await page.evaluate(()=>window.worktreeTest.opened),second.id);
    await button('审查 '+first.title).click();
    await patch('+test/agent-0 / shared.ts');
    await assertAlert('模拟同一行改动');
    await fits();
    await page.getByText(/也修改了此路径的会话.*复核证据/).waitFor();
    const apply=button('检查并应用'),remove=button('移除工作树');
    assert.ok(await apply.isDisabled());
    assert.ok(await remove.isDisabled());
    await page.getByRole('navigation',{name:'工作树改动'}).getByRole('button',{name:/shared\.ts/}).press('ArrowDown');
    await patch('+test/agent-0 / model.ts');
    await page.getByText(/同批其他会话/).click();
    await button('审查 '+second.title).click();
    await patch('+test/agent-1 / shared.ts');
    const diffs=await calls('worktree_diff');
    assert.deepEqual(diffs.map(d=>[d.id,d.path,d.digest]),[
      [first.id,'shared.ts','v1'],[first.id,'model.ts','v1'],[second.id,'shared.ts','v1'],
    ]);
    assert.equal((await calls('worktree_apply')).length,0);
    await set({conflict:'',clean:true});
    await button('刷新').click();
    await apply.click();
    await button('确认应用到原目录').waitFor();
    for(const [guard,text] of [['running','请等本轮结束'],['needs_input','请等本轮结束'],['readOnly','当前工作区为只读'],['queued','请先处理本会话的排队消息']]){
      await page.evaluate(value=>window.worktreeTest.setGuard(value),guard);
      await page.getByRole('status').filter({hasText:text}).waitFor();
      await apply.waitFor();
      assert.ok(await apply.isDisabled());
      assert.ok(await remove.isDisabled());
    }
    await page.evaluate(()=>window.worktreeTest.setGuard(''));
    await set({clean:false});
    await button('刷新').click();
    await page.getByText(/工作树有未提交的改动/).waitFor();
    await edit(second.id,{digest:'v2'});
    await apply.click();
    await assertAlert('工作树有新改动');
    assert.equal((await calls('worktree_apply')).length,0);
    await apply.click();
    await button('取消').click();
    assert.equal((await calls('worktree_apply')).length,0);
    await apply.click();
    await button('确认应用到原目录').click();
    await assertAlert('模拟应用失败');
    assert.ok(await apply.isDisabled());
    await button('刷新').click();
    await apply.click();
    await button('确认应用到原目录').click();
    await button('已应用').waitFor();
    assert.ok(await button('已应用').isDisabled());
    assert.ok(await remove.isDisabled());
    const expected={id:second.id,digest:'v2'};
    assert.deepEqual(await calls('worktree_apply'),[expected,expected]);
    await button('保留工作树').click();

    // A shared path conflicts. First preflight it on its own, then switch to
    // the safe path. A stale partial selection must never broaden its scope.
    await set({conflict:'模拟同一行改动'});
    await button('查看方案 1').click();
    await assertAlert('模拟同一行改动');
    const all=checkbox('全选文件');
    const confirm=button('确认应用到原目录');
    assert.ok(await all.isChecked());
    await all.uncheck();
    assert.ok(await apply.isDisabled());
    await file('shared.ts').check();
    await apply.click();
    await assertAlert('模拟同一行改动');
    assert.deepEqual((await calls('worktree_review')).at(-1),{id:first.id,paths:['shared.ts']});
    assert.equal((await calls('worktree_apply')).length,2);
    await file('shared.ts').uncheck();
    await file('model.ts').check();
    await edit(first.id,{digest:'v3'});
    await apply.click();
    await assertAlert('工作树有新改动');
    assert.ok(await apply.isDisabled());
    assert.ok(!await file('model.ts').isChecked()&&!await file('shared.ts').isChecked());
    await file('model.ts').check();
    await apply.click();
    await confirm.waitFor();
    await assertAlert(/将 1 个文件.*其余 1 个文件/);
    assert.ok(await all.evaluate(input=>input.indeterminate));
    await fits();
    const subset={id:first.id,paths:['model.ts']};
    assert.deepEqual((await calls('worktree_review')).at(-1),subset);
    assert.ok(await all.isDisabled()&&await file('shared.ts').isDisabled()&&await file('model.ts').isDisabled());
    await confirm.click();
    await file('model.ts').waitFor({state:'detached'});
    await file('shared.ts').waitFor();
    await page.getByText(/增量基线.*已应用 1 次/).waitFor();
    assert.ok(!await file('shared.ts').isChecked());
    assert.ok(await apply.isDisabled());
    assert.deepEqual((await calls('worktree_apply')).at(-1),{...subset,digest:'v3'});
    await set({conflict:''});
    await button('刷新').click();
    await all.check();
    await apply.click();
    await confirm.click();
    await button('已应用').waitFor();
    assert.deepEqual((await calls('worktree_apply')).at(-1),{id:first.id,digest:'v3.next'});

    // An edit made after applying a result must be reviewable again.
    await edit(first.id,{paths:['model.ts'],digest:'v4'});
    await button('刷新').click();
    await patch('+test/agent-0 / model.ts');
    await all.check();
    await apply.click();
    await confirm.click();
    await button('已应用').waitFor();
    assert.deepEqual(await calls('worktree_apply'),[
      expected,expected,{...subset,digest:'v3'},{id:first.id,digest:'v3.next'},{id:first.id,digest:'v4'},
    ]);
    await button('保留工作树').click();
    await button('查看方案 2').click();
    await button('已应用').waitFor();
    await set({clean:true});
    await button('刷新').click();
    await remove.click();
    await button('取消').click();
    assert.deepEqual(await calls('worktree_remove'),[]);
    await remove.click();
    await button('确认移除工作树').click();
    await button('查看方案 2').click();
    await page.getByText(/工作树已移除/).waitFor();
    assert.deepEqual(await calls('worktree_remove'),[{id:second.id,digest:'v2.next'}]);
    await button('关闭弹窗').click();
    await button('返回批次').click();
    await button('打开会话 '+second.title).waitFor();
    assert.equal(await button('审查 '+second.title).count(),0);
    await button('检查改动').click();
    await page.getByText(/无路径重叠/).waitFor();
    assert.deepEqual(errors,[]);
    console.log('PASS: mocked worktree UI, launch guards, batch search, overlap scan, peer review, conflict and stale selection, incremental and full apply, cleanup');
  }catch(error){
    console.error(errors,await page.locator('body').innerText().catch(()=>''));
    throw error;
  }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
