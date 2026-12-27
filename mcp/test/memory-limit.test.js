import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemoryLimit, describeMemory, slicesOf } from '../lib/memory-limit.js';
import { createNest } from '../lib/nest.js';

const GIB = 1024 ** 3;
const sliceOf = slicesOf('agent-desktop');

test('a desktop is limited to 6 GiB unless its claim asks for more', async () => {
  const calls = [];
  const memory = createMemoryLimit({ sliceOf, execute: async (cmd, args) => { calls.push([cmd, ...args].join(' ')); return { stdout: '' }; } });
  await memory.set(3);
  await memory.set(3, 16);
  assert.deepEqual(calls, [
    'systemctl --user set-property --runtime app-agent_desktop-3.slice MemoryMax=6G MemorySwapMax=1G',
    'systemctl --user set-property --runtime app-agent_desktop-3.slice MemoryMax=16G MemorySwapMax=1G'
  ]);
  await assert.rejects(memory.set(3, 25), /1 to 24/);
});

test('the launcher is given the limit, and the apps of a desktop share it', async () => {
  const calls = [];
  const nest = createNest({ launcher: '/bin/launcher', readSession: () => 'DBUS_SESSION_BUS_ADDRESS=unix:path=/test-bus\n', run: async (cmd, args) => { calls.push([cmd, args]); return { stdout: '', stderr: '' }; } });
  await nest.start(2, { memoryGib: 12 });
  await nest.start(3);
  assert.deepEqual(calls.filter(([cmd]) => cmd === '/bin/launcher'), [['/bin/launcher', ['start', '2', '12']], ['/bin/launcher', ['start', '3', '6']]]);
  await nest.exec(2, 'true', 1000);
  assert.ok(calls.at(-1)[1].includes('--slice=app-agent_desktop-2.slice'));
});

test('a server with its own unit prefix never touches the limits of another', () => {
  assert.equal(new Set(['pm-agent-desktop', 'pm-agentdesktop', 'pm-agent-desktop-verify'].map(prefix => slicesOf(prefix)(1))).size, 3);
});

test('status explains processes killed at the limit', async () => {
  const memory = createMemoryLimit({
    sliceOf,
    execute: async () => ({ stdout: `MemoryCurrent=${3 * GIB}\nMemoryMax=${6 * GIB}\nControlGroup=/a/app-agent_desktop-1.slice\n` }),
    readEvents: async group => { assert.equal(group, '/a/app-agent_desktop-1.slice'); return 'low 0\noom 2\noom_kill 2\noom_group_kill 0\n'; }
  });
  const reading = await memory.read(1);
  assert.deepEqual(reading, { usedGib: 3, limitGib: 6, kills: 2 });
  assert.equal(describeMemory(reading), 'memory 3.0 of 6 GiB, 2 process(es) killed at the limit; release and claim with a higher memory_gib');
  assert.equal(describeMemory({ ...reading, kills: 0 }), 'memory 3.0 of 6 GiB');
});

test('a new claim does not inherit the kills of the last one', async () => {
  let kills = 2;
  const memory = createMemoryLimit({
    sliceOf,
    execute: async () => ({ stdout: `MemoryCurrent=0\nMemoryMax=${6 * GIB}\nControlGroup=/a\n` }),
    readEvents: async () => `oom_kill ${kills}\n`
  });
  await memory.begin(1);
  assert.equal((await memory.read(1)).kills, 0);
  kills = 3;
  assert.equal((await memory.read(1)).kills, 1);
  await memory.begin(1);
  assert.equal((await memory.read(1)).kills, 0);
});
