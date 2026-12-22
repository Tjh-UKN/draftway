// Use the real blank workbench and a fresh Edge profile, without injecting a graph.
const assert = require('node:assert/strict');
const playwright = require('playwright');

(async () => {
  const browser = await playwright.chromium.launch({channel: 'msedge', headless: true});
  try {
    const page = await browser.newPage({viewport: {width: 1366, height: 768}});
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const button = name => page.getByRole('button', {name, exact: true});
    const title = button('编辑并发排障标题');
    const inspector = page.getByRole('complementary', {name: '节点详情'});
    const settle = () => page.evaluate(() => new Promise(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))));
    async function visible() {
      await settle();
      const node = await page.locator('.graph-node.selected').boundingBox();
      const view = await page.locator('.workspace-graph').boundingBox();
      const panel = await inspector.boundingBox();
      assert.ok(node.x >= view.x && node.y >= view.y);
      assert.ok(node.x + node.width <= panel.x, 'Details covered the selected node');
      assert.ok(node.y + node.height <= view.y + view.height);
    }
    async function inspect() {
      await title.hover();
      await button('查看并发排障详情').click();
      await inspector.waitFor();
      await visible();
    }
    async function close() {
      await button('关闭节点详情').click();
      await inspector.waitFor({state: 'hidden'});
      await settle();
    }
    await page.goto(process.env.DRAFTWAY_BUILD_URL || process.env.NORTHSTAR_URL || 'http://127.0.0.1:1420/next.html');
    await page.getByText('已保存到本机', {exact: true}).waitFor();
    await button('编辑我的工作区标题').hover();
    await button('在我的工作区下添加节点').click();
    const input = page.getByRole('textbox', {name: '节点标题'});
    await input.fill('并发排障');
    await input.press('Enter');
    await settle();
    const before = await title.boundingBox();
    await inspect();
    await close();
    const after = await title.boundingBox();
    assert.ok(Math.abs(after.x - before.x) <= 1 && Math.abs(after.y - before.y) <= 1,
      'Closing the inspector must undo automatic panning');
    await inspect();
    await page.setViewportSize({width: 960, height: 640});
    await visible();
    const initialY = (await title.boundingBox()).y;
    await page.mouse.move(390, 180);
    await page.mouse.wheel(0, 48);
    await page.waitForFunction(y => document.querySelector('.graph-node.selected .map-node-title')
      .getBoundingClientRect().y < y - 20, initialY);
    const panned = await title.boundingBox();
    await close();
    assert.ok(Math.abs((await title.boundingBox()).y - panned.y) <= 1, 'Keep manual panning');
    assert.deepEqual(errors, []);
    console.log('PASS: inspector visibility, resize, camera restoration and manual pan');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
