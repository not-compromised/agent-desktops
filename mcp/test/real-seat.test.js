import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { Leases } from '../lib/leases.js';
import { createLifecycle } from '../lib/lifecycle.js';
import { buildServer } from '../lib/server.js';
import { child, createRealSeat, layoutBox, realSeatConfig } from '../lib/real-seat.js';
import { spawnSync } from 'node:child_process';

const BRAVE = { address: '0xb1', pid: 100, class: 'brave-browser', title: 'Cloudflare', mapped: true, at: [10, 310], size: [2540, 1420], workspace: { id: 1 }, focusHistoryID: 1, floating: false };
const T3 = { address: '0xc1', pid: 200, class: 'com.t3tools.T3Code', title: 'T3', mapped: true, at: [2560, 518], size: [1920, 1080], workspace: { id: 2 }, focusHistoryID: 0, floating: false };
const VAULT = { address: '0xd1', pid: 300, class: 'com.bitwarden.desktop', title: 'Vault', mapped: true, at: [800, 600], size: [600, 500], workspace: { id: 1 }, focusHistoryID: 2, floating: true };

function fakeDesktop() {
  const world = {
    clients: [BRAVE, T3],
    monitors: [
      { name: 'A', x: 0, y: 300, width: 2560, height: 1440, scale: 1, transform: 0, activeWorkspace: { id: 1 }, specialWorkspace: { id: 0 } },
      { name: 'B', x: 2560, y: 518, width: 1920, height: 1080, scale: 1, transform: 0, activeWorkspace: { id: 2 }, specialWorkspace: { id: 0 } }
    ],
    active: T3,
    cursor: { x: 3000, y: 900 },
    binds: [{ modmask: 64, key: 'Return', dispatcher: 'exec', mouse: false }, { modmask: 0, key: 'Print', dispatcher: 'exec', mouse: false },
      { modmask: 4, key: 'Return', dispatcher: 'exec', mouse: false }, { modmask: 68, key: 'ESCAPE', dispatcher: 'exec', arg: 'agent-desktop real-seat stop', mouse: false }],
    answers: [],
    popups: [],
    overlays: [],
    input: [],
    signals: [],
    holdTyping: false,
    keyboardHook: null,
    clientsGate: null
  };
  const ui = (seat, args) => {
    let finish;
    const done = new Promise(resolve => { finish = resolve; });
    const record = { args, answer: finish, stopped: false };
    const stop = () => { record.stopped = true; finish('deny'); };
    (args[0] === 'consent' ? world.popups : world.overlays).push(record);
    return { done, stop };
  };
  const system = {
    async seat() { return { signature: 'real', display: 'wayland-1' }; },
    async hypr(_seat, what) {
      await Promise.resolve();
      if (what === 'clients' && world.clientsGate) await world.clientsGate;
      return { clients: world.clients, monitors: world.monitors, activewindow: world.active, cursorpos: world.cursor, binds: world.binds,
        devices: { keyboards: [{ main: true, layout: 'us', variant: '', options: '' }] } }[what];
    },
    async focus(_seat, address) { world.active = world.clients.find(c => c.address === address); },
    async capture(_seat, rect, scale) { world.input.push(['capture', rect, scale]); return Buffer.from('png'); },
    async pointer(_seat, ticket, args, signal) {
      world.input.push(['pointer', ticket, args]);
      world.signals.push(signal);
      const move = args.indexOf('move');
      if (move >= 0) world.cursor = { x: Number(args[move + 1]) + 0, y: Number(args[move + 2]) + 300 };
      const target = world.clients.find(c => c.address === BRAVE.address);
      if (target) world.active = target;
    },
    async keyboard(_seat, ticket, args, input, signal) {
      world.input.push(['keyboard', ticket, args, input]);
      world.signals.push(signal);
      world.keyboardHook?.();
      if (world.holdTyping) await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('helper killed')), { once: true }));
    }
  };
  return { world, system, ui };
}

function setup(options = {}) {
  const runtime = mkdtempSync(join(tmpdir(), 'real-seat-'));
  const { world, system, ui } = fakeDesktop();
  let clock = 1_000_000;
  const notices = [];
  const seat = createRealSeat({ system: { ...system, ui }, runtime, logFile: join(runtime, 'state/real-seat.log'), host: 'testbox',
    privateClasses: ['com.bitwarden.desktop'], now: () => clock, pollMs: 5, notify: async (title, body) => { notices.push([title, body]); }, ...options });
  const dir = join(runtime, 'agent-desktop/real-seat');
  const log = () => existsSync(join(runtime, 'state/real-seat.log')) ? readFileSync(join(runtime, 'state/real-seat.log'), 'utf8').trim().split('\n').map(JSON.parse) : [];
  return { seat, world, runtime, dir, log, notices, advance: ms => { clock += ms; }, cleanup: () => { seat.close(); rmSync(runtime, { recursive: true, force: true }); } };
}

const tick = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));

async function allowed(t, minutes = 30) {
  const claim = t.seat.claim({ owner: 'Cloudflare thread: create a token', window_class: 'brave-browser', minutes });
  await tick(1);
  t.world.popups.at(-1).answer('allow');
  return claim;
}

test('nothing reaches the real screen until the owner clicks Allow', async () => {
  const t = setup();
  try {
    const claim = t.seat.claim({ owner: 'Cloudflare thread: create a token', window_class: 'brave-browser', minutes: 20 });
    await tick(1);
    assert.equal(t.world.popups.length, 1);
    assert.deepEqual(t.world.popups[0].args.slice(0, 7), ['consent', '--owner', 'Cloudflare thread: create a token', '--window', 'brave-browser — Cloudflare', '--minutes', '20']);
    const handle = t.seat.lease.handle;
    await assert.rejects(t.seat.observe({ handle }), /not allowed this yet/);
    await assert.rejects(t.seat.type({ handle, text: 'hi' }), /not allowed this yet/);
    assert.equal(existsSync(join(t.dir, 'ticket')), false);
    assert.deepEqual(t.world.input, []);

    t.world.popups[0].answer('allow');
    const result = await claim;
    assert.equal(result.state, 'active');
    assert.equal(readFileSync(join(t.dir, 'ticket'), 'utf8'), `${t.seat.lease.ticket}\nwayland-1\n`);
    const state = JSON.parse(readFileSync(join(t.dir, 'state.json'), 'utf8'));
    assert.equal(state.owner, 'Cloudflare thread: create a token');
    assert.equal(state.expires_at_ms - Date.parse(state.started_at), 20 * 60000);
    assert.equal(t.world.overlays.length, 1);
    assert.equal(t.world.active.address, BRAVE.address, 'the claimed window is brought forward');
    assert.deepEqual(t.world.popups[0].args.slice(-2), ['--stop-hint', 'Super+Ctrl+Escape']);
    const overlay = t.world.overlays[0].args;
    assert.equal(overlay[overlay.indexOf('--stop-hint') + 1], 'Super+Ctrl+Escape');
    assert.equal(overlay[overlay.indexOf('--ticket') + 1], join(t.dir, 'ticket'), 'the frame closes itself once the ticket is gone');
  } finally { t.cleanup(); }
});

test('Deny ends the claim and leaves nothing that could drive the screen', async () => {
  const t = setup();
  try {
    const claim = t.seat.claim({ owner: 'Cloudflare thread', window_class: 'brave-browser' });
    await tick(1);
    t.world.popups[0].answer('deny');
    assert.equal((await claim).state, 'denied');
    assert.equal(t.seat.lease, null);
    assert.equal(existsSync(join(t.dir, 'ticket')), false);
    assert.deepEqual(t.log().map(e => e.event), ['asked', 'denied']);
  } finally { t.cleanup(); }
});

test('two agents asking at the same moment get one popup; the second is refused', async () => {
  const t = setup();
  try {
    const first = t.seat.claim({ owner: 'first thread', window_class: 'brave-browser' });
    await assert.rejects(t.seat.claim({ owner: 'second thread', window_class: 'brave-browser' }), /asking for the screen right now|waiting for the owner/);
    await tick(1);
    await assert.rejects(t.seat.claim({ owner: 'third thread', window_class: 'brave-browser' }), /first thread is waiting/);
    assert.equal(t.world.popups.length, 1);
    t.world.popups[0].answer('allow');
    assert.equal((await first).state, 'active');
    await assert.rejects(t.seat.claim({ owner: 'third thread', window_class: 'brave-browser' }), /first thread is already driving/);
  } finally { t.cleanup(); }
});

test('an answer given after the agent stopped waiting still starts or ends the claim', async () => {
  const t = setup();
  try {
    t.seat.claim({ owner: 'slow thread', window_class: 'brave-browser' });
    await tick(1);
    t.world.popups[0].answer('allow');
    await tick();
    assert.equal(t.seat.status().active, true);
    assert.equal(t.world.overlays.length, 1);
    assert.equal((await t.seat.claim({ handle: t.seat.lease.handle })).state, 'active');
  } finally { t.cleanup(); }
});

test('a click lands at the window point the agent saw, across offset monitors', async () => {
  const t = setup();
  try {
    const { handle } = await allowed(t);
    const frame = await t.seat.observe({ handle, scale: 0.5 });
    assert.deepEqual(t.world.input[0], ['capture', { x: 10, y: 310, w: 2540, h: 1420 }, 0.5]);
    assert.equal(frame.width, 2540);
    await t.seat.click({ handle, frame_id: frame.frame_id, x: 500, y: 500 });
    const [, ticket, args] = t.world.input[1];
    assert.equal(ticket, t.seat.lease.ticket);
    assert.deepEqual(args, ['--extent', '4480x1440', 'move', '510', '510', 'click', 'left']);
    assert.deepEqual(layoutBox(t.world.monitors), { x: 0, y: 300, width: 4480, height: 1440 });
    await assert.rejects(t.seat.click({ handle, frame_id: frame.frame_id, x: 500, y: 500 }), /Stale frame/);
    const next = await t.seat.observe({ handle });
    await assert.rejects(t.seat.click({ handle, frame_id: next.frame_id, x: 2540, y: 10 }), /outside the window/);
  } finally { t.cleanup(); }
});

test('moving the mouse yourself ends the claim; the agent must ask again', async () => {
  const t = setup();
  try {
    const { handle } = await allowed(t);
    const frame = await t.seat.observe({ handle });
    await t.seat.click({ handle, frame_id: frame.frame_id, x: 100, y: 100 });
    t.world.cursor = { x: t.world.cursor.x + 40, y: t.world.cursor.y };
    await assert.rejects(t.seat.type({ handle, text: 'hello' }), /owner moved the mouse/);
    assert.equal(t.seat.lease, null);
    assert.equal(existsSync(join(t.dir, 'ticket')), false);
    assert.equal(t.world.overlays[0].stopped, true);
    assert.deepEqual(t.notices.at(-1), ['Agent stopped driving', 'Cloudflare thread: create a token: the owner moved the mouse']);
  } finally { t.cleanup(); }
});

test('clicking into another window yourself ends the claim before the agent types', async () => {
  const t = setup();
  try {
    const { handle } = await allowed(t);
    t.world.active = T3;
    await assert.rejects(t.seat.key({ handle, combo: 'ctrl+l' }), /focus moved to another window/);
    assert.equal(t.seat.lease, null);
  } finally { t.cleanup(); }
});

test('the stop key ends the claim within a moment and cuts off further input', async () => {
  const t = setup();
  try {
    const { handle } = await allowed(t);
    rmSync(join(t.dir, 'ticket'));
    await tick(30);
    assert.equal(t.seat.status().active, false);
    assert.equal(existsSync(join(t.dir, 'state.json')), false);
    assert.equal(t.world.overlays[0].stopped, true);
    await assert.rejects(t.seat.observe({ handle }), /does not hold the real screen/);
    assert.equal(t.log().at(-1).event, 'stopped');
  } finally { t.cleanup(); }
});

test('the allowed time running out ends the claim', async () => {
  const t = setup();
  try {
    const { handle } = await allowed(t, 15);
    t.advance(15 * 60000);
    await tick(30);
    assert.equal(t.seat.lease, null);
    await assert.rejects(t.seat.observe({ handle }), /does not hold/);
  } finally { t.cleanup(); }
});

test('a password manager on top blocks screenshots and input, and cannot be claimed', async () => {
  const t = setup();
  try {
    await assert.rejects(t.seat.claim({ owner: 'thread', window_class: 'com.bitwarden.desktop' }), /No com.bitwarden.desktop window|private app/);
    t.world.clients = [BRAVE, T3, VAULT];
    await assert.rejects(t.seat.claim({ owner: 'thread', window_class: 'com.bitwarden.desktop' }), /private app and cannot be driven/);
    const { handle } = await allowed(t);
    await assert.rejects(t.seat.observe({ handle }), /private app covers the window/);
    t.world.clients = [BRAVE, T3];
    const frame = await t.seat.observe({ handle });
    t.world.clients = [BRAVE, T3, VAULT];
    t.world.active = VAULT;
    await assert.rejects(t.seat.click({ handle, frame_id: frame.frame_id, x: 900, y: 400 }), /private app has focus/);
    assert.equal(t.world.input.filter(i => i[0] === 'pointer').length, 0);
  } finally { t.cleanup(); }
});

test('desktop shortcuts are refused so the agent stays inside the window', async () => {
  const t = setup();
  try {
    const { handle } = await allowed(t);
    await assert.rejects(t.seat.key({ handle, combo: 'super+Return' }), /Super shortcuts/);
    await assert.rejects(t.seat.key({ handle, combo: 'Print' }), /desktop shortcut/);
    await assert.rejects(t.seat.key({ handle, combo: 'ctrl+enter' }), /desktop shortcut/, 'aliases are checked as the key they send');
    await assert.rejects(t.seat.key({ handle, combo: 'XF86PowerOff' }), /Hardware keys/);
    await assert.rejects(t.seat.key({ handle, combo: 'Super_L' }), /Super shortcuts/);
    t.world.binds.push({ modmask: 8, key: '', keycode: 10, dispatcher: 'workspace', mouse: false });
    await assert.rejects(t.seat.key({ handle, combo: 'alt+1' }), /desktop shortcut/, 'binds made by keycode count too');
    await t.seat.key({ handle, combo: 'ctrl+l' });
    assert.deepEqual(t.world.input.at(-1).slice(2), [['--layout', 'us', 'ctrl+l'], undefined]);
  } finally { t.cleanup(); }
});

test('typed text goes to the helper on stdin and the log records only its length', async () => {
  const t = setup();
  try {
    const { handle } = await allowed(t);
    await t.seat.type({ handle, text: 'dash.cloudflare.com' });
    const [, , args, input] = t.world.input.at(-1);
    assert.ok(!args.includes('dash.cloudflare.com'));
    assert.equal(input, 'dash.cloudflare.com\0');
    await assert.rejects(t.seat.type({ handle, text: 'rm -rf ~\n' }), /one line at a time/);
    const typed = t.log().find(e => e.event === 'typed');
    assert.equal(typed.chars, 19);
    assert.ok(!JSON.stringify(t.log()).includes('cloudflare.com'));
  } finally { t.cleanup(); }
});

test('real-screen tools exist only when the computer turns them on', async () => {
  assert.equal(realSeatConfig({}), null);
  assert.deepEqual(realSeatConfig({ AGENT_DESKTOP_REAL_SEAT: 'on', AGENT_DESKTOP_REAL_SEAT_PRIVATE_CLASSES: 'a, b' }), { signature: null, privateClasses: ['a', 'b'] });
  const t = setup();
  try {
    const names = async realSeat => {
      const leases = new Leases();
      const nest = { ready: () => false };
      const handler = createMcpHandler(() => buildServer({ leases, nest, host: 'testbox', lifecycle: createLifecycle({ leases, nest }), realSeat }));
      const client = new Client({ name: 'test', version: '0' }, { versionNegotiation: { mode: 'auto' } });
      await client.connect(new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), { fetch: (url, init) => handler.fetch(new Request(url, init)) }));
      return (await client.listTools()).tools.map(tool => tool.name);
    };
    assert.ok(!(await names(null)).some(name => name.startsWith('real_')));
    assert.deepEqual((await names(t.seat)).filter(name => name.startsWith('real_')),
      ['real_claim', 'real_observe', 'real_click', 'real_scroll', 'real_type', 'real_key', 'real_release', 'real_status']);
  } finally { t.cleanup(); }
});

test('without a stop key bound, the popup tells the owner the stop command instead', async () => {
  const t = setup();
  try {
    t.world.binds = t.world.binds.filter(b => !String(b.arg).includes('real-seat'));
    t.seat.claim({ owner: 'thread', window_class: 'brave-browser' });
    await tick(1);
    assert.deepEqual(t.world.popups[0].args.slice(-2), ['--stop-hint', 'Run "agent-desktop real-seat stop"']);
  } finally { t.cleanup(); }
});

test('a window the app opens during the session can be driven; its other existing windows cannot', async () => {
  const t = setup();
  const OTHER = { ...BRAVE, address: '0xb2', title: 'Bank - Brave', focusHistoryID: 3 };
  t.world.clients = [BRAVE, OTHER, T3];
  try {
    const { handle } = await allowed(t);
    const first = await t.seat.observe({ handle });
    await t.seat.click({ handle, frame_id: first.frame_id, x: 200, y: 200 });
    const POPUP = { ...BRAVE, address: '0xb3', title: 'Sign in', at: [400, 500], size: [800, 600], floating: true, focusHistoryID: 0 };
    t.world.clients = [BRAVE, OTHER, POPUP, T3];
    t.world.active = POPUP;
    const frame = await t.seat.observe({ handle });
    assert.equal(frame.title, 'Sign in');
    await t.seat.key({ handle, combo: 'Tab' });
    t.world.active = OTHER;
    await assert.rejects(t.seat.key({ handle, combo: 'Tab' }), /focus moved to another window/);
    assert.equal(t.seat.lease, null);
  } finally { t.cleanup(); }
});

test('a window that appears without the agent acting stays off limits', async () => {
  const t = setup();
  try {
    const { handle } = await allowed(t);
    const first = await t.seat.observe({ handle });
    await t.seat.click({ handle, frame_id: first.frame_id, x: 200, y: 200 });
    t.advance(60000);
    const OWNERS = { ...BRAVE, address: '0xb4', title: 'Owner window', focusHistoryID: 0 };
    t.world.clients = [BRAVE, OWNERS, T3];
    t.world.active = OWNERS;
    await assert.rejects(t.seat.type({ handle, text: 'x' }), /focus moved to another window/);
    assert.equal(t.seat.lease, null);
  } finally { t.cleanup(); }
});

test('the stop key kills typing that is already under way', async () => {
  const t = setup();
  try {
    const { handle } = await allowed(t);
    t.world.holdTyping = true;
    const typing = t.seat.type({ handle, text: 'a long paragraph' });
    await tick(5);
    rmSync(join(t.dir, 'ticket'));
    await tick(30);
    await assert.rejects(typing, /stopped|killed/);
    assert.equal(t.world.signals.at(-1).aborted, true);
    assert.equal(t.seat.lease, null);
  } finally { t.cleanup(); }
});

test('switching windows with the keyboard ends the claim before the agent clicks', async () => {
  const t = setup();
  try {
    const { handle } = await allowed(t);
    const frame = await t.seat.observe({ handle });
    t.world.active = T3;
    await assert.rejects(t.seat.click({ handle, frame_id: frame.frame_id, x: 100, y: 100 }), /focus moved to another window/);
    assert.equal(t.world.input.filter(i => i[0] === 'pointer').length, 0);
  } finally { t.cleanup(); }
});

test('a scratchpad shown over the window ends the claim instead of being screenshotted', async () => {
  const t = setup();
  try {
    const { handle } = await allowed(t);
    t.world.monitors[0].specialWorkspace = { id: -98 };
    await assert.rejects(t.seat.observe({ handle }), /switched away/);
    assert.equal(t.world.input.filter(i => i[0] === 'capture').length, 0);
  } finally { t.cleanup(); }
});

test('releasing while Allow is being applied leaves no ticket or frame behind', async () => {
  const t = setup();
  try {
    const claim = t.seat.claim({ owner: 'thread', window_class: 'brave-browser' });
    await tick(1);
    let open;
    t.world.clientsGate = new Promise(resolve => { open = resolve; });
    t.world.popups[0].answer('allow');
    await tick(1);
    t.seat.release({ handle: t.seat.lease.handle });
    t.world.clientsGate = null;
    open();
    assert.equal((await claim).state, 'ended');
    assert.equal(existsSync(join(t.dir, 'ticket')), false);
    assert.equal(existsSync(join(t.dir, 'state.json')), false);
    assert.equal(t.world.overlays.length, 0);
  } finally { t.cleanup(); }
});

test('the service notices the owner taking over even while the agent is idle', async () => {
  const t = setup();
  try {
    await allowed(t);
    t.world.active = T3;
    await tick(1300);
    assert.equal(t.seat.lease, null);
    assert.equal(t.world.overlays[0].stopped, true);
  } finally { t.cleanup(); }
});

test('private classes match whatever case the app reports', async () => {
  const t = setup({ privateClasses: ['COM.BITWARDEN.DESKTOP'] });
  try {
    t.world.clients = [BRAVE, T3, VAULT];
    await assert.rejects(t.seat.claim({ owner: 'thread', window_class: 'com.bitwarden.desktop' }), /private app/);
  } finally { t.cleanup(); }
});

test('clicking into another window mid-typing stops the rest of the text going there', async () => {
  const t = setup();
  try {
    const { handle } = await allowed(t);
    const text = 'x'.repeat(100);
    let chunks = 0;
    const keyboard = t.world.keyboardHook = () => { chunks += 1; if (chunks === 2) t.world.active = T3; };
    await assert.rejects(t.seat.type({ handle, text }), /focus moved to another window/);
    assert.equal(chunks, 2);
    assert.equal(t.seat.lease, null);
    assert.ok(keyboard);
  } finally { t.cleanup(); }
});

test('a helper refused after a stop reports the stop, not a helper error', async () => {
  const t = setup();
  try {
    const { handle } = await allowed(t);
    t.world.keyboardHook = () => { rmSync(join(t.dir, 'ticket'), { force: true }); throw new Error('agent-desktop-real-keyboard failed: refusing Wayland endpoint without an active real-seat ticket'); };
    await assert.rejects(t.seat.key({ handle, combo: 'Tab' }), /The owner stopped the agent/);
    assert.equal(t.seat.lease, null);
  } finally { t.cleanup(); }
});

test('an input helper that ignores the stop is force-killed a moment later', async () => {
  const marker = `sleep 5.${process.pid}`;
  const alive = () => spawnSync('pgrep', ['-f', `^${marker}$`]).status === 0;
  const controller = new AbortController();
  const running = child('sh', ['-c', `trap "" TERM; exec ${marker}`], { env: process.env, timeout: 10000, signal: controller.signal, graceMs: 200 });
  await tick(100);
  assert.ok(alive(), 'the helper started');
  controller.abort();
  await assert.rejects(running, /owner stopped/);
  await tick(150);
  assert.ok(alive(), 'it ignored the stop signal');
  await tick(300);
  assert.equal(alive(), false, 'the backstop killed it');
});
