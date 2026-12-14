import express from 'express';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { fixture } from './fixtures/rfb.mjs';

for (const clipboardProvide of [true, false]) test('dashboard paste with extended clipboard ' + clipboardProvide, async () => {
  const app = await fixture(1, { clipboardProvide, qemuKeys: clipboardProvide });
  const browser = await chromium.launch();
  const dashboard = express();
  dashboard.get('/api/desktops', (_, res) => res.json({ hosts: [{ id: 'fixture', online: true }],
    desktops: [{ host: 'fixture', desktop: 1, generation: 'pixels', held: true, ready: true, title: 'Design review' }] }));
  dashboard.post("/api/desktops/fixture/1/activity", (_, res) => res.json({}));
  dashboard.get('/api/desktops/fixture/1/connect', (_, res) => res.json({ generation: 'pixels', password: '', backend: clipboardProvide ? 'hyprland' : 'xvfb' }));
  dashboard.get('/vendor/marked.js', (_, res) => res.sendFile('node_modules/marked/lib/marked.esm.js', { root: process.cwd() }));
  dashboard.get('/vendor/purify.js', (_, res) => res.sendFile('node_modules/dompurify/dist/purify.es.mjs', { root: process.cwd() }));
  dashboard.use('/shared', express.static('shared'));
  dashboard.use('/novnc', express.static('node_modules/@novnc/novnc'));
  dashboard.use(express.static('mcp/viewer'));
  const server = dashboard.listen(0, '127.0.0.1');
  server.on('upgrade', app.upgrade);
  try {
    const page = await browser.newPage({ permissions: ['clipboard-read', 'clipboard-write'] });
    await page.goto('http://127.0.0.1:' + server.address().port);
    page.setDefaultTimeout(5000);
    await page.locator('#agents .row').click();
    await page.locator('.control').first().click();
    await page.locator('.screen canvas').first().click();
    await page.evaluate(() => navigator.clipboard.writeText('Sample 42'));
    await page.keyboard.press('Control+v');
    const peer = app.connections.at(-1);
    const expected = clipboardProvide ? 5 : 20;
    for (let i = 0; i < 100 && peer.input.length < expected; i++) await page.waitForTimeout(20);
    if (clipboardProvide) assert.deepEqual(peer.clipboard, ['Sample 42']);
    else {
      assert.deepEqual(peer.clipboard, []);
      assert.equal(String.fromCodePoint(...peer.input.slice(2).filter(k => k.down).map(k => k.keysym)), 'Sample 42');
    }
    const mark = peer.input.length;
    await page.evaluate(() => { navigator.clipboard.readText = async () => { throw new Error('Denied'); }; });
    await page.keyboard.press('Control+v');
    await page.getByText(/Paste cancelled/).waitFor();
    for (let i = 0; i < 100 && peer.input.length < mark + 2; i++) await page.waitForTimeout(20);
    assert.deepEqual(peer.input.slice(mark), [{ keysym: 0xffe3, down: true }, { keysym: 0xffe3, down: false }]);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.control').getAttribute('aria-pressed'), 'false');
  } finally { await browser.close(); server.close(); await app.close(); }
});
