import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { serve } from '../server.mjs';

test('fleet reconnect preserves tile identity and ordering; attention and Escape use the real UI', async () => {
  const a = { host: 'desktop-a', desktop: 1, generation: 'a', ready: true, title: 'Build editor', threadId: 'thread', agentId: 'hub/thread', sourceHost: 'hub', agentStatus: 'Waiting for you' };
  const b = { host: 'desktop-b', desktop: 1, generation: 'b', ready: true, title: 'Other task' };
  let rows = [a, b], online = true;
  const app = await serve({ fleet: true, desktopURL: 'https://fixture.example', token: 'private', t3: { close: async () => {} },
    request: async url => Response.json(url.endsWith('/agents/fleet') ? { hosts: [{ id: 'desktop-a', online }, { id: 'desktop-b', online: true }], desktops: rows } : { generation: 'a' }) });
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.addInitScript(() => { window.notices = []; window.activeRFB = () => [...document.querySelector('.tile .screen').children].find(el => el.rfb && el.style.opacity !== '0')?.rfb; window.webkit = { messageHandlers: { native: { postMessage: text => window.notices.push(JSON.parse(text)) } } }; });
    // Replace only the VNC transport boundary. Layout, input controls, native
    // bridge, fleet reconciliation, and Chat binding use production code.
    await page.route('**/rfb.js', route => route.fulfill({ contentType: 'text/javascript', body: `export default class RFB extends EventTarget {
      constructor(canvas) { super(); window.rfbs ||= []; window.rfbs.push(this); canvas.rfb=this; const target=document.createElement('canvas'); canvas.append(target); setTimeout(()=>{this.dispatchEvent(new Event('connect'));this.dispatchEvent(new Event('firstframe'));},10); }
      disconnect(){this.dispatchEvent(new Event('disconnect'));}
    }` }));
    await page.goto(app.url);
    await page.waitForFunction(() => document.querySelectorAll('.tile').length === 2 && window.notices.some(n => n.chats?.length === 1));
    assert.deepEqual(await page.locator('.host').allTextContents(), ['desktop-a', 'desktop-b']);
    assert.equal(await page.locator('.attention').count(), 1);
    await page.locator('.tile').first().evaluate(el => { window.originalTile = el; });
    await page.locator('.tile').first().hover();
    await page.locator('.control').first().click();
    await page.locator('.control-note:visible').waitFor();
    await page.waitForFunction(() => window.activeRFB()?.viewOnly === false);
    assert.equal(await page.evaluate(() => window.activeRFB().viewOnly), false);
    await page.locator('.tile').nth(1).hover();
    await page.locator('.control').nth(1).click();
    assert.equal(await page.locator('.control-note:visible').count(), 2);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.control-note:visible').count(), 0);
    assert.equal(await page.evaluate(() => window.activeRFB().viewOnly), true);
    online = false; rows = [b];
    await page.waitForFunction(() => document.querySelector('.agent-status')?.textContent === 'Reconnecting');
    assert.equal(await page.locator('.tile').count(), 2);
    assert.equal(await page.evaluate(() => document.querySelector('.tile') === window.originalTile), true);
    assert.deepEqual(await page.locator('.host').allTextContents(), ['desktop-a', 'desktop-b']);
    assert.equal(await page.locator('.attention').count(), 1, 'network loss does not resolve pending input');
    online = true; rows = [b, { ...a, agentStatus: 'Working' }];
    await page.waitForFunction(() => document.querySelector('.agent-status')?.textContent === 'Working');
    assert.equal(await page.evaluate(() => document.querySelector('.tile') === window.originalTile), true);
    assert.deepEqual(await page.locator('.host').allTextContents(), ['desktop-a', 'desktop-b'], 'server reordering cannot reshuffle tiles');
    assert.equal(await page.locator('.attention').count(), 0);
    await page.waitForFunction(() => window.notices.at(-1)?.chats?.length === 0);
    rows = [b, { ...a, generation: 'new', threadId: null, agentId: null }];
    await page.waitForFunction(() => !window.originalTile.isConnected);
    rows = [b];
    await page.waitForFunction(() => document.querySelectorAll('.tile').length === 1);
    assert.deepEqual(await page.locator('.host').allTextContents(), ['desktop-b']);
  } finally { await browser?.close(); await app.close(); }
});

test('unchanged discovery retries an attention binding after a transient failure', async () => {
  const app = await serve({ fleet: true, desktopURL: 'https://fixture.example', token: 'private', catalog: { close() {} },
    request: async () => Response.json({ hosts: [{ id: 'fixture', online: true }], desktops: [
      { host: 'fixture', desktop: 1, generation: 'g', ready: false, threadId: 'thread', agentId: 'fixture/thread', agentStatus: 'Waiting for you' }
    ] }) });
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    let bindings = 0, unchanged = 0;
    page.on('response', response => { if (response.url().endsWith('/api/desktops') && response.status() === 304) unchanged++; });
    await page.addInitScript(() => { window.notices = []; window.webkit = { messageHandlers: { native: { postMessage: text => window.notices.push(JSON.parse(text)) } } }; });
    await page.route('**/api/chats', route => ++bindings === 1
      ? route.fulfill({ status: 503, json: { error: 'temporarily unavailable' } })
      : route.fulfill({ json: { id: 'recovered' } }));
    await page.goto(app.url);
    await page.waitForFunction(() => window.notices.some(n => n.type === 'attention' && n.chats?.[0]?.id === 'recovered'), null, { timeout: 4000 });
    assert.ok(unchanged > 0, 'the retry happens without a new discovery snapshot');
    assert.ok(bindings >= 2);
  } finally { await browser.close(); await app.close(); }
});

test('a slow chat lookup cannot pin the viewer to an ended desktop on another host', async t => {
  const app = await serve({ fleet: true, token: 'test', request: async () => Response.json({ hosts: [], desktops: [] }) });
  const browser = await chromium.launch();
  t.after(async () => { await browser.close(); await app.close(); });
  const page = await browser.newPage();
  let row = { host: 'remote', desktop: 1, generation: 'old', ready: false, agentId: 'agent',
    title: 'First desktop', threadId: 'thread', agentStatus: 'Waiting for you' };
  await page.route('**/api/desktops', route => route.fulfill({ json: { desktops: [row] } }));
  const pending = new Promise(resolve => page.route('**/api/chats', route => resolve(route)));
  await page.goto(app.url);
  const chat = await pending;
  await page.getByText('First desktop', { exact: true }).waitFor({ timeout: 3000 });
  row = { host: 'local', desktop: 1, generation: 'new', ready: false, title: 'New desktop' };
  await page.getByText('New desktop', { exact: true }).waitFor({ timeout: 5000 });
  assert.equal(await page.locator('.tile').count(), 1);
  assert.equal(await page.locator('#inventory').textContent(), 'local · Desktop 1');
  await chat.fulfill({ json: { id: 'obsolete' } });
  assert.equal(await page.locator('.control').getAttribute('aria-pressed'), 'false');
});
