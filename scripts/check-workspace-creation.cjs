const assert = require('node:assert/strict');
const playwright = require('playwright');

(async () => {
  const browser = await playwright.chromium.launch({headless: true, channel: 'msedge'});
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const byName = (role, name) => page.getByRole(role, {name, exact: true});
    const saved = () => page.locator('.shell-status').getByText('已保存到本机', {exact: true}).waitFor();
    const snapshot = () => page.evaluate(() => JSON.parse(localStorage.getItem('northstar-shell-v2')));
    const activeRowVisible = async name => {
      const nav = byName('navigation', '工作区');
      const row = nav.getByRole('button', {name, exact: true});
      // A locator click auto-scrolls. Check the user's actual view before interacting.
      const [item, list] = await Promise.all([row.boundingBox(), nav.boundingBox()]);
      assert.ok(item && list && item.y >= list.y - 1 && item.y + item.height <= list.y + list.height + 1,
        name + ' must be in view without scrolling');
    };
    async function create(index, grouped = false) {
      await byName('button', grouped ? '管理分组 回归测试' : '新建').click();
      await byName('menuitem', grouped ? '在组内新建工作区' : '新建工作区').click();
      const name = '工作区 ' + index;
      await byName('dialog', '新建工作区').getByLabel('工作区名称').fill(name);
      await byName('button', '创建工作区').click();
      await byName('heading', name).waitFor();
    }
    await page.goto(process.env.NORTHSTAR_URL || 'http://127.0.0.1:1420/next.html');
    await saved();
    assert.equal((await snapshot()).spaces.length, 1);
    for (let i = 2; i <= 21; i++) await create(i);
    await saved();
    await activeRowVisible('工作区 21');
    await page.reload();
    await saved();
    await byName('heading', '工作区 21').waitFor();
    await activeRowVisible('工作区 21');
    await page.keyboard.press('Control+Shift+b');
    await byName('button', '展开侧栏').waitFor();
    await page.keyboard.press('Control+Shift+b');
    await byName('button', '收起侧栏').waitFor();
    await activeRowVisible('工作区 21');
    const before = await snapshot();
    assert.equal(before.spaces.length, 21);
    assert.equal(before.activeId, before.spaces[20].id);
    await byName('button', '新建').click();
    await byName('menuitem', '新建分组').click();
    await byName('dialog', '新建分组').getByLabel('分组名称').fill('回归测试');
    await byName('button', '创建分组').click();
    await create(22, true);
    await saved();
    await activeRowVisible('工作区 22');
    await page.reload();
    await saved();
    await byName('heading', '工作区 22').waitFor();
    await activeRowVisible('工作区 22');
    const after = await snapshot();
    assert.equal(after.spaces.length, 22);
    assert.deepEqual(after.spaces.slice(0, 21).map(w => w.id), before.spaces.map(w => w.id));
    assert.equal(after.activeId, after.spaces[21].id);
    assert.deepEqual(after.workspaceGroups[0].workspaceIds, [after.activeId]);
    assert.deepEqual(errors, []);
    console.log('PASS: workspace 21, grouped workspace 22 and both reloads');
  } finally { await browser.close(); }
})().catch(error => {console.error(error); process.exitCode = 1;});
