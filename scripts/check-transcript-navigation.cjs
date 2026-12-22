const assert=require('node:assert/strict');
const playwright = require('playwright');

(async()=>{
  const browser=await playwright.chromium.launch({channel:'msedge',headless:true});
  try {
    const page=await browser.newPage();
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.goto(process.env.NORTHSTAR_URL||'http://127.0.0.1:1420/next.html');
    async function mount(delayed=false) {
      await page.locator('.shell-status').waitFor();
      await page.evaluate(async delayed=>{
        const fixture=await import('/scripts/transcript-navigation-fixture.tsx');
        document.querySelector('#root').style.display='none';
        const container=document.createElement('main');
        document.body.append(container);
        fixture.mount(container,delayed);
      },delayed);
    }
    await mount();
    const button=name=>page.getByRole('button',{name,exact:true});
    const row=id=>page.getByRole('log').locator('[data-message-id="'+id+'"]');
    const inView=async id=>page.waitForFunction(id=>{
      const el=document.querySelector('main [data-message-id="'+id+'"]');
      if(!el)return false;
      const viewport=el.closest('[role=log]').getBoundingClientRect();
      const box=el.getBoundingClientRect();
      return box.top>=viewport.top-1&&box.bottom<=viewport.bottom+1;
    },id);
    await inView(999);
    assert.ok(await page.getByRole('log').locator('.message').count()<50);
    await button('轮次目录').click();
    const filter=page.getByRole('textbox',{name:'筛选历史指令'});
    await filter.fill('文件 21');
    await filter.press('Enter');
    await inView(210);
    await row(210).getByRole('button',{name:'复用指令'}).click();
    assert.equal(await page.locator('main output').textContent(),'reuse:检查文件 210');
    await row(211).getByRole('button',{name:'引用整条消息'}).click();
    assert.equal(await page.locator('main output').textContent(),'quote:**答复** 211');
    await row(211).getByRole('button',{name:'从这里新建分支'}).click();
    assert.equal(await page.locator('main output').textContent(),'fork:211');
    await button('队列更新').click();
    await inView(210);
    await button('切换工作区').click();
    await page.getByRole('log').waitFor({state:'hidden'});
    await button('切换工作区').click();
    await inView(210);
    await row(210).getByRole('button',{name:'折叠本轮回复'}).click();
    await row(211).waitFor({state:'hidden'});
    await button('回到最新消息').click();
    await inView(1000);
    await button('查看来源').click();
    await inView(211);
    await button('查找会话内容').click();
    const search=page.getByRole('textbox',{name:'查找会话内容'});
    await search.fill('检查文件 898');
    await inView(898);
    await button('查看来源').click();
    await search.waitFor({state:'hidden'});
    await inView(211);
    const key='draftway-reading-anchor:navigation';
    await row(211).evaluate(message=>{
      const view=message.closest('[role=log]');
      view.scrollTop+=message.getBoundingClientRect().top-view.getBoundingClientRect().top+21;
    });
    await page.waitForFunction(key=>{
      const mark=JSON.parse(localStorage.getItem(key));
      return mark?.messageId==='211'&&Math.abs(mark.inset-21)<2;
    },key);
    const mark=await page.evaluate(key=>JSON.parse(localStorage.getItem(key)),key);
    assert.deepEqual(Object.keys(mark).sort(),['inset','messageId']);
    // Change the number of earlier virtual rows across a real reload. A raw
    // scrollTop would now land on the wrong answer.
    await page.evaluate(()=>localStorage.setItem('draftway-folded-replies:navigation',
      JSON.stringify(Array.from({length:35},(_,i)=>String(2*i)))));
    await page.reload();
    await mount(true);
    await button('读取历史').waitFor();
    assert.deepEqual(await page.evaluate(key=>JSON.parse(localStorage.getItem(key)),key),mark);
    await button('读取历史').click();
    await page.waitForFunction(()=>{
      const row=document.querySelector('main [data-message-id="211"]');
      if(!row)return false;
      const view=row.closest('[role=log]');
      return Math.abs(view.getBoundingClientRect().top-row.getBoundingClientRect().top-21)<2;
    });
    await button('回到最新消息').click();
    await inView(999);
    await page.waitForFunction(key=>localStorage.getItem(key)===null,key);
    await page.reload();
    await mount();
    await inView(999);
    // A source link issued before the native transcript arrives takes precedence.
    await page.reload();
    await page.evaluate(key=>localStorage.setItem(key,JSON.stringify({messageId:'402',inset:18})),key);
    await mount(true);
    await button('查看来源').click();
    await button('读取历史').click();
    await inView(211);
    await page.waitForFunction(key=>JSON.parse(localStorage.getItem(key))?.messageId!=='402',key);
    await inView(211);
    assert.deepEqual(errors,[]);
    console.log('PASS: 1000 messages, directory, quote/reuse/branch, queue updates, remount, folded source, repeated jump, search, reload by message ID + inset, reset to latest, delayed transcript and jump priority');
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
