// Opt-in Windows test against live data. Run npm run desktop:next:build first.
// Both GitHub and GitCode need readable credentials and at least one open PR
// from the configured account. The first GitHub PR shown needs a readable file diff.
// Keep localhost port 9461 free. The screenshot is saved under the debug target.
const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const assert = require('node:assert/strict');
const playwright = require('playwright');
const delay = ms=>new Promise(resolve=>setTimeout(resolve,ms));
(async()=>{
  const target=process.env.CARGO_TARGET_DIR || 'src-tauri/target';
  const root=fs.mkdtempSync(path.resolve(target,'debug/pr-monitor-qa-'));
  console.log('QA',root);
  const env={...process.env,NORTHSTAR_DATA_DIR:root,WEBVIEW2_USER_DATA_FOLDER:path.join(root,'webview'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:'--remote-debugging-port=9461'};
  const app=spawn(path.resolve(target,'debug/northstar.exe'),[],{env,windowsHide:true,stdio:'ignore'});
  let browser,page;
  const invoke=(cmd,args={})=>page.evaluate(([cmd,args])=>window.__TAURI_INTERNALS__.invoke(cmd,args),[cmd,args]);
  try{
    for(let i=0;i<80&&!page;i++){
      if(app.exitCode!==null)throw Error('Preview process exited');
      try{
        browser??=await playwright.chromium.connectOverCDP('http://127.0.0.1:9461',{timeout:1500});
        page=browser.contexts()[0].pages().find(p=>p.url().includes('tauri.localhost/next.html'));
      }catch{}
      if(!page)await delay(500);
    }
    assert(page,'missing preview page');
    page.setDefaultTimeout(30000);
    const errors=[];page.on('pageerror',e=>errors.push(e.message));
    const btn=(name,scope=page)=>scope.getByRole('button',{name,exact:true});
    const panel=page.getByRole('dialog',{name:'我的 PR'});
    await btn('我的 PR').waitFor();
    assert.equal(path.resolve((await invoke('load_workspace')).dataPath),root);
    await btn('我的 PR').click();
    await panel.locator('.pr-refresh:enabled').waitFor({timeout:150000});
    const snapshot=await invoke('pr_monitor');
    console.log('sources',Object.entries(snapshot.sources).map(([k,v])=>[k,v.pulls.length,v.error]));
    const all=Object.values(snapshot.sources).flatMap(s=>s.pulls);
    const open=all.filter(p=>p.state==='open');
    assert.equal(await panel.locator('.pr-row').count(),open.length);
    assert(open.some(p=>p.platform==='GitHub')&&open.some(p=>p.platform==='GitCode'),
      'Configure GitHub and GitCode accounts that each have an open PR');
    assert.equal((await invoke('background_snapshot')).notices.filter(n=>n.target.kind==='pull').length,0);
    await panel.screenshot({path:path.join(root,'monitor.png')});
    await btn('查找本机 Codex 会话',panel).click();
    await btn('重新查找本机 Codex 会话',panel).waitFor({timeout:60000});
    console.log('Codex matches among open PRs',await panel.locator('.pr-row').filter({hasText:'提及'}).count());
    await panel.locator('.pr-tabs button').filter({hasText:'全部'}).click();
    console.log('Codex matches across all PRs',await panel.locator('.pr-row').filter({hasText:'提及'}).count());
    await panel.locator('.pr-tabs button').filter({hasText:'进行中'}).click();
    await panel.locator('.pr-create summary').click();
    await btn('创建会话并带入草稿',panel).click();
    await page.getByLabel('会话消息',{exact:true}).waitFor();
    const draft=await page.getByLabel('会话消息',{exact:true}).inputValue();
    const linked=Object.entries((await invoke('pr_monitor')).links).find(([url,ids])=>draft.includes(url)&&ids.length===1);
    assert(linked,'draft linked to PR');
    await btn('我的 PR').click();
    await btn('解除关联',panel).click();
    await btn('解除关联',panel).waitFor({state:'hidden'});
    await panel.getByLabel('选择会话').selectOption(linked[1][0]);
    await btn('关联',panel).click();
    await btn('解除关联',panel).waitFor();
    await panel.locator('.pr-detail section').nth(3).locator('.pr-between button').first().click();
    assert.equal(await page.getByLabel('会话消息',{exact:true}).inputValue(),draft);
    await btn('我的 PR').click();
    await panel.getByLabel('平台',{exact:true}).selectOption('GitCode');
    assert.equal(await panel.locator('.pr-row').count(),open.filter(p=>p.platform==='GitCode').length);
    await panel.getByLabel('平台',{exact:true}).selectOption('GitHub');
    await panel.locator('.pr-row').first().click();
    await btn('查看文件与差异',panel).click();
    await panel.getByText(/已读取 \d+ 个文件/).waitFor({timeout:90000});
    await panel.locator('.pr-detail section').nth(2).locator('.pr-check').first().click();
    await panel.locator('pre').waitFor();
    await btn('关闭弹窗',panel).click();
    await btn('插件').click();
    const plugin=page.locator('.plugin-card').filter({hasText:'我的 PR'});
    await btn('停用',plugin).click();
    await btn('启用',plugin).waitFor();
    assert.equal((await invoke('pr_monitor')).enabled,false);
    await btn('启用',plugin).click();await btn('停用',plugin).waitFor();
    await btn('关闭弹窗',page.getByRole('dialog',{name:'插件'})).click();
    await btn('我的 PR').click();
    await panel.locator('.pr-row').first().waitFor();
    assert.equal(await panel.locator('.pr-row').count(),open.length);
    assert.deepEqual(errors,[]);
    console.log('PR monitor UI passed',open.length);
  }finally{
    if(page)await invoke('quit_app').catch(()=>{});
    if(browser)await browser.close().catch(()=>{});
    app.unref();
  }
})().catch(e=>{console.error(e);process.exitCode=1});
