import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cpSync, mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import express from 'express';
import { WebSocket } from 'ws';
import { installViewer } from '../lib/viewer.js';
import { Leases } from '../lib/leases.js';

const token = 'test-only-peer-token-at-least-32-characters';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const metadata = () => ({ catalog: { read: async () => [], close() {} }, t3: { async close() {} } });
async function fixture(t, install = installViewer) {
  const leases = new Leases();
  const lease = leases.claim('test task');
  let acquired = 0, released = 0;
  const tcp = createServer(socket => { socket.write('RFB 003.008\n'); socket.on('error', () => {}); socket.on('data', data => socket.write(data)); });
  tcp.listen(0, '127.0.0.1'); await new Promise(resolve => tcp.once('listening', resolve));
  const nest = { ready: async () => true, windows: async () => [] };
  const streams = { async acquire(n, generation) {
    assert.equal(n, lease.desktop); assert.equal(generation, lease.generation); acquired++;
    return { endpoint: { host: '127.0.0.1', port: tcp.address().port }, release() { released++; } };
  }, async close() {} };
  const app = express(), origins = [];
  const attach = install(app, { host: 'hub', leases, nest, token, origins, streams, ...metadata() });
  const listener = app.listen(0, '127.0.0.1'); attach(listener);
  await new Promise(resolve => listener.once('listening', resolve));
  const base = `http://127.0.0.1:${listener.address().port}`; origins.push(base);
  const clients = [];
  t.after(async () => { clients.forEach(ws => ws.terminate()); await wait(20); await attach.close(); listener.closeAllConnections(); await new Promise(resolve => listener.close(resolve)); await new Promise(resolve => tcp.close(resolve)); });
  const socket = (path, headers = { Origin: base }) => { const ws = new WebSocket(base.replace('http:', 'ws:') + path, { headers }); clients.push(ws); ws.on('error', () => {}); return ws; };
  const rejected = (path, headers) => new Promise((resolve, reject) => {
    const ws = socket(path, headers);
    ws.once('unexpected-response', (_req, res) => { resolve(res.statusCode); res.resume(); ws.terminate(); });
    ws.once('open', () => reject(new Error('unexpected admission')));
  });
  return { base, leases, lease, socket, rejected, counts: () => ({ acquired, released }) };
}

test('tailnet viewer needs no password; listing never starts streaming or leaks agent handles', async t => {
  const f = await fixture(t);
  const res = await fetch(f.base + '/api/desktops'); assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.hosts, [{ id: 'hub', online: true }]);
  assert.equal(body.desktops[0].owner, 'test task');
  assert.equal(JSON.stringify(body).includes(f.lease.handle), false);
  assert.equal(JSON.stringify(body).includes(token), false);
  assert.deepEqual(f.counts(), { acquired: 0, released: 0 });
  assert.equal((await fetch(f.base + '/api/desktops', { headers: { Origin: 'https://evil.test' } })).status, 403);
  assert.equal((await fetch(f.base + '/hypr-desktop/viewer/desktops')).status, 401);
  assert.equal((await fetch(f.base + '/hypr-desktop/viewer/desktops', { headers: { Authorization: `Bearer ${token}` } })).status, 200);
  assert.equal((await fetch(f.base + '/viewer/desktops')).status, 401);
  assert.equal((await fetch(f.base + '/viewer/desktops', { headers: { Authorization: `Bearer ${token}` } })).status, 200);
  assert.equal((await fetch(f.base + '/favicon.svg')).status, 200);
  const manifestRes = await fetch(f.base + '/manifest.webmanifest');
  assert.equal(manifestRes.status, 200); assert.match(manifestRes.headers.get('content-type'), /^application\/manifest\+json/);
  const manifest = await manifestRes.json();
  assert.deepEqual(manifest.icons.map(i => [i.sizes, i.purpose]), [['192x192', 'any'], ['512x512', 'any'], ['512x512', 'maskable']]);
  for (const icon of manifest.icons) { const r = await fetch(f.base + icon.src); assert.equal(r.status, 200, icon.src); assert.equal(r.headers.get('content-type'), 'image/png'); }
  assert.equal((await fetch(f.base + '/apple-touch-icon.png')).status, 200);
  const html = await (await fetch(f.base + '/')).text(); assert.ok(!html.includes('id="login"'));
});

test('stream opens only on Watch; closing it leaves desktop ownership intact', async t => {
  const f = await fixture(t);
  const path = `/view/hub/1?generation=${f.lease.generation}`;
  const info = await (await fetch(f.base + `/api/desktops/hub/1/connect?generation=${f.lease.generation}`)).json();
  assert.equal(info.password, ''); assert.equal(f.counts().acquired, 0);
  assert.equal(await f.rejected(path, { Origin: 'https://evil.test' }), 403);
  assert.equal(await f.rejected(path, {}), 403);
  const ws = f.socket(path);
  const message = await new Promise(resolve => ws.once('message', resolve)); assert.match(message.toString(), /^RFB/);
  assert.equal(f.counts().acquired, 1);
  ws.close(); await new Promise(resolve => ws.once('close', resolve)); await wait(20);
  assert.equal(f.counts().released, 1); assert.equal(f.leases.status().length, 1);
});

test('stale links and active streams cannot follow a reused desktop number', async t => {
  const f = await fixture(t);
  const path = `/view/hub/1?generation=${f.lease.generation}`;
  const ws = f.socket(path); await new Promise(resolve => ws.once('message', resolve));
  f.leases.release(f.lease.handle); f.leases.claim('replacement');
  await new Promise(resolve => ws.once('close', resolve));
  assert.equal(await f.rejected(path, { Origin: f.base }), 404);
  assert.equal((await fetch(f.base + `/api/desktops/hub/1/connect?generation=${f.lease.generation}`)).status, 404);
  assert.equal(f.counts().released, 1);
});

test('peer streams require agent authentication even though the web UI is passwordless', async t => {
  const f = await fixture(t), path = `/hypr-desktop/viewer/stream/1?generation=${f.lease.generation}`;
  assert.equal(await f.rejected(path, {}), 403);
  assert.equal(await f.rejected(path, { Authorization: 'Bearer wrong' }), 403);
  const ws = f.socket(path.replace('/hypr-desktop', ''), { Authorization: `Bearer ${token}` });
  assert.match((await new Promise(resolve => ws.once('message', resolve))).toString(), /^RFB/);
});

test('fleet discovery and relay distinguish hosts, keep tokens server-side, and stop remote streams on close', async t => {
  const f = await fixture(t);
  const app = express(), leases = new Leases(), origins = [];
  const attach = installViewer(app, { host: 'hub', leases, nest: {}, origins, token, ...metadata(),
    peers: [{ id: 'desktop-a', url: f.base, token }, { id: 'desktop-b', url: 'http://127.0.0.1:1', token }] });
  const server = app.listen(0, '127.0.0.1'); attach(server);
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`; origins.push(base);
  t.after(async () => { await attach.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const result = await (await fetch(base + '/api/desktops')).json();
  assert.deepEqual(result.hosts, [{ id: 'hub', online: true }, { id: 'desktop-a', online: true }, { id: 'desktop-b', online: false }]);
  assert.equal(result.desktops[0].host, 'desktop-a'); assert.equal(result.desktops[0].desktop, 1);
  assert.ok(!JSON.stringify(result).includes(token)); assert.equal(f.counts().acquired, 0);
  const info = await (await fetch(base + `/api/desktops/desktop-a/1/connect?generation=${f.lease.generation}`)).json();
  assert.equal(info.password, '');
  const ws = new WebSocket(base.replace('http:', 'ws:') + `/view/desktop-a/1?generation=${f.lease.generation}`, { headers: { Origin: base } });
  ws.on('error', () => {}); t.after(() => ws.terminate());
  assert.match((await new Promise(resolve => ws.once('message', resolve))).toString(), /^RFB/);
  const echoed = new Promise(resolve => ws.once('message', resolve)); ws.send(Buffer.from('relay bytes'));
  assert.equal((await echoed).toString(), 'relay bytes');
  assert.equal(f.counts().acquired, 1);
  ws.close(); await new Promise(resolve => ws.once('close', resolve)); await wait(50);
  assert.equal(f.counts().released, 1); assert.equal(f.leases.status().length, 1);
});


test('installed viewers serve their assets from a hidden application-data directory', async t => {
  const temporary = mkdtempSync(join(tmpdir(), 'installed-viewer-'));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const root = join(temporary, '.local/share/agent-desktop/package');
  mkdirSync(join(root, 'mcp'), { recursive: true });
  cpSync(fileURLToPath(new URL('../../package.json', import.meta.url)), join(root, 'package.json'));
  cpSync(fileURLToPath(new URL('../lib', import.meta.url)), join(root, 'mcp/lib'), { recursive: true });
  for (const directory of ['node_modules', 'shared'])
    symlinkSync(fileURLToPath(new URL('../../' + directory, import.meta.url)), join(root, directory), 'dir');
  cpSync(fileURLToPath(new URL('../../app', import.meta.url)), join(root, 'app'), { recursive: true });
  cpSync(fileURLToPath(new URL('../viewer', import.meta.url)), join(root, 'mcp/viewer'), { recursive: true });
  const { installViewer: installed } = await import(pathToFileURL(join(root, 'mcp/lib/viewer.js')));
  const f = await fixture(t, installed);
  for (const path of ['/vendor/marked.js', '/vendor/purify.js']) {
    const response = await fetch(f.base + path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('content-type'), /javascript/, path);
    assert.ok((await response.text()).length > 1000, path);
  }
  const { serve } = await import(pathToFileURL(join(root, 'app/server.mjs')));
  const companion = await serve({ token: 'fixture', ...metadata() });
  t.after(() => companion.close());
  for (const path of ['vendor/marked.js', 'vendor/purify.js', 'activity.js', 'audio.js', 'font.woff2']) {
    const response = await fetch(companion.url + path);
    assert.equal(response.status, 200, path);
    assert.ok((await response.arrayBuffer()).byteLength > 100, path);
  }
});
