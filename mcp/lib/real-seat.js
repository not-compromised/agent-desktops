import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import * as z from 'zod/v4';
import { keyArgs } from './nest.js';

const execFileP = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const CONSENT_WAIT_MS = 45000;
const CONSENT_LIMIT_MS = 120000;
const CURSOR_SLACK = 2;
const ADOPT_MS = 15000;
const SCENE_MS = 1000;
const TYPE_CHUNK = 24;
const MODMASK = { shift: 1, ctrl: 4, alt: 8, super: 64 };

export class RealSeatError extends Error {}

export function realSeatConfig(env = process.env) {
  if (env.AGENT_DESKTOP_REAL_SEAT !== 'on') return null;
  return {
    signature: env.AGENT_DESKTOP_REAL_SEAT_SIGNATURE || null,
    privateClasses: (env.AGENT_DESKTOP_REAL_SEAT_PRIVATE_CLASSES || '').split(',').map(s => s.trim()).filter(Boolean)
  };
}

export function layoutBox(monitors) {
  const boxes = monitors.filter(m => !m.disabled).map(m => {
    const turned = m.transform % 2 === 1;
    return { x: m.x, y: m.y, w: (turned ? m.height : m.width) / m.scale, h: (turned ? m.width : m.height) / m.scale };
  });
  if (!boxes.length) throw new RealSeatError('No monitors are on');
  const x = Math.min(...boxes.map(b => b.x)), y = Math.min(...boxes.map(b => b.y));
  return { x, y, width: Math.round(Math.max(...boxes.map(b => b.x + b.w)) - x), height: Math.round(Math.max(...boxes.map(b => b.y + b.h)) - y) };
}

const visibleWorkspaces = monitors => new Set(monitors.filter(m => !m.disabled)
  .map(m => (m.specialWorkspace?.id ? m.specialWorkspace.id : m.activeWorkspace?.id)).filter(id => id !== undefined && id !== 0));
const rectOf = c => ({ x: c.at[0], y: c.at[1], w: c.size[0], h: c.size[1] });
const contains = (r, x, y) => x >= r.x && y >= r.y && x < r.x + r.w && y < r.y + r.h;
const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const sameRect = (a, b) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;

export function bindConflict(binds, combo) {
  const parts = combo.split('+').map(p => p.trim().toLowerCase()).filter(Boolean);
  const key = parts.pop();
  const mods = parts.map(m => (m === 'win' || m === 'logo' ? 'super' : m));
  if (mods.includes('super')) return 'Super shortcuts belong to the desktop, not the window';
  if (key.startsWith('xf86')) return 'Hardware keys belong to the desktop, not the window';
  if (/^(super|meta|hyper)_[lr]$/.test(key)) return 'Super shortcuts belong to the desktop, not the window';
  const mask = mods.reduce((sum, m) => sum | (MODMASK[m] ?? 0), 0);
  const hit = binds.find(b => !b.mouse && b.modmask === mask && (String(b.key ?? '').toLowerCase() === key || !b.key));
  return hit ? `${combo} is a desktop shortcut (${hit.dispatcher || hit.description || 'bound'})` : null;
}

export function stopHint(binds) {
  const bind = binds.find(b => !b.mouse && /\breal-seat stop\b/.test(String(b.arg)));
  if (!bind) return 'Run "agent-desktop real-seat stop"';
  const mods = Object.entries({ Super: 64, Ctrl: 4, Alt: 8, Shift: 1 }).filter(([, bit]) => bind.modmask & bit).map(([name]) => name);
  const key = String(bind.key);
  return [...mods, key.length > 1 ? key[0].toUpperCase() + key.slice(1).toLowerCase() : key.toUpperCase()].join('+');
}

export function typingConflict(binds, text) {
  const letters = new Set([...text.toLowerCase()]);
  const hit = binds.find(b => !b.mouse && (b.modmask === 0 || b.modmask === 1) && String(b.key).length === 1 && letters.has(String(b.key).toLowerCase()));
  return hit ? 'the text contains a key that triggers a desktop shortcut' : null;
}

function baseEnv(seat, runtime) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith('AGENT_DESKTOP') && !['WAYLAND_SOCKET', 'DISPLAY', 'HYPR_DESKTOP_TOKEN', 'ELECTRON_RUN_AS_NODE'].includes(key)));
  return { ...env, XDG_RUNTIME_DIR: runtime, WAYLAND_DISPLAY: seat.display, HYPRLAND_INSTANCE_SIGNATURE: seat.signature };
}

export function child(command, args, { env, input, timeout, signal, graceMs = 1000 }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new RealSeatError('The owner stopped the agent')); return; }
    const proc = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'], signal, killSignal: 'SIGTERM' });
    const out = [], err = [];
    const finish = () => {
      setTimeout(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL'); }, graceMs).unref();
    };
    const onAbort = () => finish();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { proc.kill('SIGTERM'); finish(); }, timeout);
    const settle = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
    proc.stdout.on('data', d => out.push(d));
    proc.stderr.on('data', d => err.push(d));
    proc.on('error', error => {
      clearTimeout(timer);
      if (error.name !== 'AbortError') { settle(); reject(error); return; }
      finish();
      reject(new RealSeatError('The owner stopped the agent'));
    });
    proc.on('close', code => {
      settle();
      if (signal?.aborted) reject(new RealSeatError('The owner stopped the agent'));
      else if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(`${command.split('/').at(-1)} failed: ${Buffer.concat(err).toString().trim() || `exit ${code}`}`));
    });
    proc.stdin.on('error', () => {});
    proc.stdin.end(input ?? '');
  });
}

export function createRealSeatSystem({ runtime, signature = null, helpers = join(HERE, '../../native/bin'), ui = join(HERE, '../../app/real-seat-ui.py'), layerShell = '/usr/lib/libgtk4-layer-shell.so' } = {}) {
  const run = (command, args, options) => execFileP(command, args, { maxBuffer: 64 * 1024 * 1024, timeout: 5000, ...options });
  return {
    async seat() {
      let name = signature;
      if (!name) {
        const { stdout } = await run('systemctl', ['--user', 'show-environment']);
        name = stdout.match(/^HYPRLAND_INSTANCE_SIGNATURE=(.+)$/m)?.[1];
      }
      if (!name || !/^[A-Za-z0-9_]+$/.test(name)) throw new RealSeatError('No desktop session is running on this computer');
      let lock;
      try { lock = readFileSync(join(runtime, 'hypr', name, 'hyprland.lock'), 'utf8').split('\n'); }
      catch { throw new RealSeatError('The desktop session is not running'); }
      const display = lock[1]?.trim();
      if (!display || !/^[A-Za-z0-9_.-]+$/.test(display) || display.startsWith('wayland-agent-')) throw new RealSeatError('The desktop session has no usable display');
      return { signature: name, display };
    },
    async hypr(seat, what) {
      const { stdout } = await run('hyprctl', ['-j', what], { env: baseEnv(seat, runtime) });
      return JSON.parse(stdout);
    },
    async focus(seat, address) {
      if (!/^0x[0-9a-f]+$/i.test(address)) throw new RealSeatError('Invalid window');
      await run('hyprctl', ['repl', `hl.dispatch(hl.dsp.focus({ window = 'address:${address}' }))`], { env: baseEnv(seat, runtime) });
    },
    async capture(seat, rect, scale) {
      const { stdout } = await run('grim', ['-g', `${rect.x},${rect.y} ${rect.w}x${rect.h}`, '-s', String(scale), '-t', 'png', '-l', '1', '-'],
        { env: baseEnv(seat, runtime), encoding: 'buffer', timeout: 15000 });
      return stdout;
    },
    pointer(seat, ticket, args, signal) {
      return child(join(helpers, 'agent-desktop-real-pointer'), args, { env: { ...baseEnv(seat, runtime), AGENT_DESKTOP_REAL_SEAT_TICKET: ticket }, timeout: 8000, signal });
    },
    keyboard(seat, ticket, args, input, signal) {
      return child(join(helpers, 'agent-desktop-real-keyboard'), args, { env: { ...baseEnv(seat, runtime), AGENT_DESKTOP_REAL_SEAT_TICKET: ticket }, input, timeout: 60000, signal });
    },
    ui(seat, args) {
      const env = { ...baseEnv(seat, runtime), ...(existsSync(layerShell) ? { LD_PRELOAD: layerShell } : {}) };
      const proc = spawn('python3', [ui, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      proc.stdout.on('data', d => { out += d; });
      proc.stderr.on('data', d => console.error(`real-seat ui: ${String(d).trim()}`));
      const done = new Promise(resolve => {
        proc.on('error', () => resolve(''));
        proc.on('close', () => resolve(out.trim()));
      });
      return { done, stop: () => proc.exitCode === null && proc.kill('SIGTERM') };
    }
  };
}

export function createRealSeat({ system, runtime, logFile, host, privateClasses = [], notify = async () => {}, now = () => Date.now(), maxMinutes = 120, pollMs = 500 }) {
  const dir = join(runtime, 'agent-desktop/real-seat');
  const ticketFile = join(dir, 'ticket'), stateFile = join(dir, 'state.json');
  const privateSet = new Set(privateClasses.map(c => c.toLowerCase()));
  const isPrivate = c => privateSet.has(String(c.class).toLowerCase());
  let lease = null, watcher = null, claiming = false, lastScene = 0, checking = false;

  const audit = (event, detail = {}) => {
    try {
      mkdirSync(dirname(logFile), { recursive: true, mode: 0o700 });
      appendFileSync(logFile, `${JSON.stringify({ at: new Date(now()).toISOString(), event, owner: lease?.owner ?? null, window: lease?.class ?? null, ...detail })}\n`, { mode: 0o600 });
    } catch (error) { console.error('real-seat audit failed:', error.message); }
  };
  const writePrivate = (file, text) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    rmSync(tmp, { force: true });
    writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, file);
  };
  const clearFiles = () => { rmSync(ticketFile, { force: true }); rmSync(stateFile, { force: true }); };
  clearFiles();

  const end = (reason, event = 'ended') => {
    if (!lease) return;
    const ended = lease;
    clearFiles();
    ended.abort.abort();
    ended.consent?.stop();
    ended.overlay?.stop();
    if (ended.state === 'active') void notify('Agent stopped driving', `${ended.owner}: ${reason}`);
    audit(event, { reason });
    lease = null;
    clearInterval(watcher); watcher = null;
  };
  const watch = () => {
    clearInterval(watcher);
    watcher = setInterval(() => {
      if (!lease || lease.state !== 'active') return;
      if (!existsSync(ticketFile)) end('stopped by the owner', 'stopped');
      else if (now() >= lease.expiresAt) end('its time ran out', 'expired');
      else if (!checking && lease.busy !== 'pointer' && Date.now() - lastScene >= SCENE_MS) {
        lastScene = Date.now();
        const l = lease;
        checking = true;
        (async () => { if (lease === l && l.busy !== 'pointer') guardFocus(l, await scene(l)); })()
          .catch(() => {}).finally(() => { checking = false; });
      }
    }, pollMs);
    watcher.unref?.();
  };
  const owned = handle => {
    if (!lease || lease.handle !== handle) throw new RealSeatError('This handle does not hold the real screen; call real_claim');
    if (lease.state !== 'active') throw new RealSeatError('The owner has not allowed this yet; call real_claim with this handle to keep waiting');
    if (!existsSync(ticketFile)) { end('stopped by the owner', 'stopped'); throw new RealSeatError('The owner stopped the agent'); }
    if (now() >= lease.expiresAt) { end('its time ran out', 'expired'); throw new RealSeatError('The allowed time ran out; ask the owner before claiming again'); }
    return lease;
  };
  const input = async (l, run) => {
    try { return await run(); }
    catch (error) {
      if (lease === l && existsSync(ticketFile)) throw error;
      if (lease === l) end('stopped by the owner', 'stopped');
      throw new RealSeatError('The owner stopped the agent');
    }
  };
  const takeover = (reason) => { end(reason, 'owner-took-over'); return new RealSeatError(`Stopped: ${reason}. Ask the owner in chat before claiming the screen again.`); };

  const scene = async l => {
    const [clients, monitors, active, cursor, binds] = await Promise.all(['clients', 'monitors', 'activewindow', 'cursorpos', 'binds'].map(w => system.hypr(l.seat, w)));
    const mine = clients.filter(c => c.mapped && c.pid === l.pid);
    for (const c of mine) {
      if (l.known.has(c.address) || l.allowed.has(c.address)) continue;
      const opened = l.lastInputAt !== undefined && now() - l.lastInputAt <= ADOPT_MS && c.class === l.class && !isPrivate(c);
      (opened ? l.allowed : l.known).add(c.address);
    }
    const window = mine.find(c => c.address === active?.address && l.allowed.has(c.address))
      ?? mine.find(c => c.address === l.address) ?? mine.find(c => l.allowed.has(c.address));
    if (!window) { end('its window closed'); throw new RealSeatError('The window closed; the claim has ended'); }
    if (window.address !== l.address) { l.address = window.address; l.frame = null; }
    const shown = visibleWorkspaces(monitors);
    if (!shown.has(window.workspace?.id)) throw takeover('the owner switched away from the window');
    if (l.cursor && Math.hypot(cursor.x - l.cursor.x, cursor.y - l.cursor.y) > CURSOR_SLACK) throw takeover('the owner moved the mouse');
    if (lease !== l) throw new RealSeatError('The claim has ended');
    const others = clients.filter(c => c.mapped && c.pid !== l.pid && shown.has(c.workspace?.id));
    return { window, rect: rectOf(window), monitors, active, cursor, binds, others };
  };
  const guardPrivate = s => {
    if (s.active && isPrivate(s.active)) throw new RealSeatError('A private app has focus; the agent may not act while it is open');
    if (s.others.some(c => isPrivate(c) && overlaps(rectOf(c), s.rect))) throw new RealSeatError('A private app covers the window; the agent may not look or act while it is open');
  };
  const guardFocus = (l, s) => {
    if (s.active?.address !== s.window.address) throw takeover('focus moved to another window');
  };
  const pointAt = (l, s, frameId, x, y) => {
    if (!l.frame || l.frame.id !== frameId) throw new RealSeatError('Stale frame: call real_observe before using coordinates');
    if (!sameRect(l.frame.rect, s.rect)) { l.frame = null; throw new RealSeatError('The window moved or resized; call real_observe again'); }
    if (x < 0 || y < 0 || x >= s.rect.w || y >= s.rect.h) throw new RealSeatError('That point is outside the window');
    const gx = s.rect.x + x, gy = s.rect.y + y;
    if (s.others.some(c => (c.floating || c.pinned || c.fullscreen) && contains(rectOf(c), gx, gy))) throw new RealSeatError('Another window covers that point');
    const box = layoutBox(s.monitors);
    return { extent: `${box.width}x${box.height}`, ax: String(Math.round(gx - box.x)), ay: String(Math.round(gy - box.y)) };
  };
  const settleCursor = async l => {
    const cursor = await system.hypr(l.seat, 'cursorpos');
    l.cursor = { x: cursor.x, y: cursor.y };
  };
  const keyboardLayout = async l => {
    const devices = await system.hypr(l.seat, 'devices');
    const main = devices.keyboards?.find(k => k.main) ?? devices.keyboards?.[0];
    const args = [];
    for (const [flag, value] of [['--layout', main?.layout], ['--variant', main?.variant], ['--options', main?.options]])
      if (value) args.push(flag, String(value).split(',')[0]);
    return args;
  };
  const chain = { tail: Promise.resolve() };
  const serial = fn => { const next = chain.tail.then(fn, fn); chain.tail = next.catch(() => {}); return next; };

  const activeResult = l => ({ handle: l.handle, state: 'active', expires_at: new Date(l.expiresAt).toISOString(), window_class: l.class });
  const settle = async (l, decision) => {
    if (lease !== l) return { handle: l.handle, state: 'ended' };
    if (decision !== 'allow') { end(decision === 'deny' ? 'the owner denied it' : 'no answer', 'denied'); return { handle: l.handle, state: 'denied' }; }
    const before = await system.hypr(l.seat, 'clients');
    if (lease !== l) return { handle: l.handle, state: 'ended' };
    l.known = new Set(before.filter(c => c.pid === l.pid && c.address !== l.address).map(c => c.address));
    l.allowed = new Set([l.address]);
    l.state = 'active';
    l.startedAt = now();
    l.expiresAt = l.startedAt + l.minutes * 60000;
    writePrivate(ticketFile, `${l.ticket}\n${l.seat.display}\n`);
    writePrivate(stateFile, JSON.stringify({ active: true, host, owner: l.owner, window_class: l.class, window_title: l.title,
      started_at: new Date(l.startedAt).toISOString(), expires_at: new Date(l.expiresAt).toISOString(), expires_at_ms: l.expiresAt }));
    l.overlay = system.ui(l.seat, ['overlay', '--owner', l.owner, '--expires-at', String(l.expiresAt), '--stop-hint', l.stopHint, '--ticket', ticketFile]);
    audit('allowed', { minutes: l.minutes });
    try { await system.focus(l.seat, l.address); } catch (error) { console.error('real-seat focus failed:', error.message); }
    if (lease !== l) return { handle: l.handle, state: 'ended' };
    lastScene = Date.now();
    watch();
    void notify('Agent is driving your screen', `${l.owner} — ${l.stopHint} to stop it`);
    return activeResult(l);
  };
  const awaitDecision = l => Promise.race([l.settled,
    new Promise(resolve => setTimeout(() => resolve({ handle: l.handle, state: 'pending' }), CONSENT_WAIT_MS).unref?.())]);

  const ask = async (owner, window_class, minutes) => {
    const seat = await system.seat();
    const [all, binds] = await Promise.all([system.hypr(seat, 'clients'), system.hypr(seat, 'binds')]);
    const clients = all.filter(c => c.mapped);
    const matches = clients.filter(c => c.class.toLowerCase() === window_class.toLowerCase()).sort((a, b) => a.focusHistoryID - b.focusHistoryID);
    if (!matches.length) throw new RealSeatError(`No ${window_class} window is open. Open windows: ${[...new Set(clients.map(c => c.class))].join(', ') || 'none'}`);
    const target = matches[0];
    if (isPrivate(target)) throw new RealSeatError(`${target.class} is a private app and cannot be driven`);
    const capped = Math.min(Math.max(1, Math.round(minutes)), maxMinutes);
    lease = { handle: `real-${randomBytes(16).toString('hex')}`, ticket: randomBytes(32).toString('hex'), owner, seat, minutes: capped,
      address: target.address, pid: target.pid, class: target.class, title: target.title, state: 'pending', frame: null, cursor: null,
      known: new Set(), allowed: new Set([target.address]), stopHint: stopHint(binds), abort: new AbortController() };
    lease.consent = system.ui(seat, ['consent', '--owner', owner, '--window', `${target.class} — ${target.title}`.slice(0, 160), '--minutes', String(capped), '--timeout', String(CONSENT_LIMIT_MS / 1000), '--stop-hint', lease.stopHint]);
    const l = lease;
    const decision = Promise.race([l.consent.done, new Promise(resolve => setTimeout(() => resolve('timeout'), CONSENT_LIMIT_MS + 5000).unref?.())]);
    l.settled = decision.then(d => settle(l, d)).catch(error => { if (lease === l) end(error.message, 'failed'); return { handle: l.handle, state: 'ended' }; });
    audit('asked', { minutes: capped });
    return lease;
  };

  return {
    get lease() { return lease; },
    refused(tool, reason, caller) { audit('refused', { tool, reason, ...(caller ? { caller } : {}) }); },
    async claim({ owner, window_class, minutes = 30, handle }) {
      if (handle) {
        if (!lease || lease.handle !== handle) throw new RealSeatError('That claim has ended; call real_claim again without a handle');
        if (lease.state === 'active') return activeResult(lease);
        return awaitDecision(lease);
      }
      if (lease) throw new RealSeatError(lease.state === 'active' ? `${lease.owner} is already driving the screen` : `${lease.owner} is waiting for the owner's answer`);
      if (claiming) throw new RealSeatError('Another agent is asking for the screen right now');
      if (!window_class) throw new RealSeatError('window_class is required');
      claiming = true;
      let l;
      try { l = await ask(owner, window_class, minutes); }
      finally { claiming = false; }
      return awaitDecision(l);
    },
    observe({ handle, scale = 1 }) {
      return serial(async () => {
        const l = owned(handle);
        const s = await scene(l);
        guardPrivate(s);
        guardFocus(l, s);
        const png = await system.capture(l.seat, s.rect, scale);
        l.frame = { id: `r-${randomBytes(3).toString('hex')}`, rect: s.rect };
        audit('observed', { scale });
        return { png, frame_id: l.frame.id, width: s.rect.w, height: s.rect.h, scale, title: s.window.title, window_class: s.window.class };
      });
    },
    click({ handle, frame_id, x, y, button = 'left' }) {
      return serial(async () => {
        const l = owned(handle);
        const s = await scene(l);
        guardPrivate(s);
        guardFocus(l, s);
        const p = pointAt(l, s, frame_id, x, y);
        l.frame = null;
        l.busy = 'pointer';
        try {
          await input(l, () => system.pointer(l.seat, l.ticket, ['--extent', p.extent, 'move', p.ax, p.ay, 'click', button], l.abort.signal));
          await settleCursor(l);
        } finally { l.busy = null; }
        l.lastInputAt = now();
        audit('clicked', { x, y, button });
      });
    },
    scroll({ handle, frame_id, x, y, dy, dx = 0 }) {
      return serial(async () => {
        const l = owned(handle);
        const s = await scene(l);
        guardPrivate(s);
        guardFocus(l, s);
        const p = pointAt(l, s, frame_id, x, y);
        l.frame = null;
        l.busy = 'pointer';
        try {
          await input(l, () => system.pointer(l.seat, l.ticket, ['--extent', p.extent, 'move', p.ax, p.ay, ...(dy ? ['scroll', String(dy)] : []), ...(dx ? ['hscroll', String(dx)] : [])], l.abort.signal));
          await settleCursor(l);
        } finally { l.busy = null; }
        l.lastInputAt = now();
        audit('scrolled', { x, y, dy, dx });
      });
    },
    type({ handle, text }) {
      return serial(async () => {
        const l = owned(handle);
        const s = await scene(l);
        guardPrivate(s);
        guardFocus(l, s);
        if (/[\r\n]/.test(text)) throw new RealSeatError('Type one line at a time and press Return with real_key');
        const conflict = typingConflict(s.binds, text);
        if (conflict) throw new RealSeatError(conflict);
        l.frame = null;
        const layout = await keyboardLayout(l);
        const chars = [...text];
        for (let at = 0; at < chars.length; at += TYPE_CHUNK) {
          if (at > 0) {
            const active = await system.hypr(l.seat, 'activewindow');
            if (lease !== l) throw new RealSeatError('The owner stopped the agent');
            if (!l.allowed.has(active?.address)) throw takeover('focus moved to another window');
          }
          l.lastInputAt = now();
          await input(l, () => system.keyboard(l.seat, l.ticket, [...layout, '--delay', '1', '-T'], `${chars.slice(at, at + TYPE_CHUNK).join('')}\0`, l.abort.signal));
          l.lastInputAt = now();
        }
        audit('typed', { chars: text.length });
      });
    },
    key({ handle, combo }) {
      return serial(async () => {
        const l = owned(handle);
        const args = keyArgs(combo);
        const s = await scene(l);
        guardPrivate(s);
        guardFocus(l, s);
        const conflict = bindConflict(s.binds, args[0]);
        if (conflict) throw new RealSeatError(conflict);
        l.frame = null;
        const layout = await keyboardLayout(l);
        l.lastInputAt = now();
        await input(l, () => system.keyboard(l.seat, l.ticket, [...layout, ...args], undefined, l.abort.signal));
        l.lastInputAt = now();
        audit('pressed', { combo });
      });
    },
    release({ handle }) {
      if (!lease || lease.handle !== handle) throw new RealSeatError('This handle does not hold the real screen');
      end('the agent finished', 'released');
    },
    status() {
      if (!lease) return { active: false };
      return { active: lease.state === 'active', state: lease.state, owner: lease.owner, window_class: lease.class,
        ...(lease.expiresAt ? { expires_at: new Date(lease.expiresAt).toISOString() } : {}) };
    },
    close() { end('the desktop service stopped'); }
  };
}

export function registerRealSeatTools(server, seat) {
  const text = t => ({ content: [{ type: 'text', text: t }] });
  const guarded = (tool, fn) => async args => {
    try { return await fn(args); }
    catch (error) {
      seat.refused(tool, tool === 'real_type' && !(error instanceof RealSeatError) ? 'the keyboard helper failed' : error.message, args?.owner);
      return { content: [{ type: 'text', text: error.message }], isError: true };
    }
  };
  const handle = z.string().describe('handle returned by real_claim');
  const frame = z.string().describe('frame_id from the latest real_observe');
  const point = { handle, frame_id: frame, x: z.number().int().min(0).describe('window pixels, left edge 0'), y: z.number().int().min(0).describe('window pixels, top edge 0') };

  server.registerTool('real_claim', {
    description: "Ask the owner, on their own screen, to let you drive one window of their real desktop (their logged-in apps). A popup names you and the window; only their click allows it. Blocks up to 45 s; if the result is pending, call again with the returned handle to keep waiting. Never open, read or copy from a password manager, and never read a secret off the screen: ask the owner for secrets through a secret prompt. Ask the owner in chat before calling this.",
    inputSchema: z.object({
      owner: z.string().min(3).max(80).describe('who is asking and why, shown in the popup, e.g. "Cloudflare thread: create an API token"'),
      window_class: z.string().max(80).optional().describe('the app to drive, e.g. "brave-browser"; required unless handle is given'),
      minutes: z.number().int().min(1).max(120).optional().describe('how long to ask for, default 30'),
      handle: z.string().optional().describe('a pending claim to keep waiting on')
    }).strict()
  }, guarded('real_claim', async args => {
    const result = await seat.claim(args);
    const message = { active: `The owner allowed it. handle ${result.handle}; ${result.window_class} until ${result.expires_at}. Call real_observe first. The owner can stop you at any time; any stop is final for this claim.`,
      pending: `Waiting for the owner to answer the popup on their screen. Call real_claim again with handle ${result.handle} to keep waiting.`,
      denied: 'The owner denied it or did not answer. Do not ask again unless they tell you to.',
      ended: 'That claim has ended.' }[result.state];
    return { ...text(message), structuredContent: result, ...(['denied', 'ended'].includes(result.state) ? { isError: true } : {}) };
  }));

  server.registerTool('real_observe', {
    description: 'Screenshot only the claimed window of the real desktop. Coordinates for input are window pixels at scale 1: divide image coordinates by scale. Only the latest frame_id authorizes input.',
    inputSchema: z.object({ handle, scale: z.number().min(0.2).max(1).optional() }).strict()
  }, guarded('real_observe', async args => {
    const r = await seat.observe(args);
    const info = { frame_id: r.frame_id, width: r.width, height: r.height, scale: r.scale, window_class: r.window_class, title: r.title };
    return { content: [{ type: 'image', data: r.png.toString('base64'), mimeType: 'image/png' },
      { type: 'text', text: `frame_id ${r.frame_id}; window ${r.width}x${r.height}; scale ${r.scale}. ${JSON.stringify(info)}` }], structuredContent: info };
  }));

  server.registerTool('real_click', {
    description: 'Click at x,y inside the claimed window (window pixels from the latest real_observe). Observe again afterwards.',
    inputSchema: z.object({ ...point, button: z.enum(['left', 'right', 'middle']).optional() }).strict()
  }, guarded('real_click', async args => { await seat.click(args); return text(`clicked ${args.button ?? 'left'} at ${args.x},${args.y}`); }));

  server.registerTool('real_scroll', {
    description: 'Scroll at x,y inside the claimed window; dy positive scrolls down.',
    inputSchema: z.object({ ...point, dy: z.number().int().min(-50).max(50), dx: z.number().int().min(-50).max(50).optional() }).strict()
  }, guarded('real_scroll', async args => { await seat.scroll(args); return text(`scrolled ${args.dy},${args.dx ?? 0} at ${args.x},${args.y}`); }));

  server.registerTool('real_type', {
    description: 'Type text into the claimed window. It must have focus; click it first. Never type a password or secret.',
    inputSchema: z.object({ handle, text: z.string().min(1).max(2000) }).strict()
  }, guarded('real_type', async args => { await seat.type(args); return text(`typed ${args.text.length} chars`); }));

  server.registerTool('real_key', {
    description: 'Press a key combo in the claimed window, e.g. "Return", "ctrl+l", "Tab". Desktop shortcuts and Super combos are refused.',
    inputSchema: z.object({ handle, combo: z.string().min(1).max(40) }).strict()
  }, guarded('real_key', async args => { await seat.key(args); return text(`pressed ${args.combo}`); }));

  server.registerTool('real_release', {
    description: 'Give the real screen back to the owner. Always call this when done, including on failure.',
    inputSchema: z.object({ handle }).strict()
  }, guarded('real_release', async args => { seat.release(args); return text('released the real screen'); }));

  server.registerTool('real_status', {
    description: 'Whether an agent is driving the real screen, and until when. Needs no handle.',
    inputSchema: z.object({}).strict()
  }, guarded('real_status', async () => { const s = seat.status(); return { ...text(JSON.stringify(s)), structuredContent: s }; }));
}
