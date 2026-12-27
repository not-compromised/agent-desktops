import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemoryLimit, describeMemory } from '../lib/memory-limit.js';
import { createNest } from '../lib/nest.js';

const GIB = 1024 ** 3;

test('a desktop is limited to 6 GiB unless its claim asks for more', async () => {
  const calls = [];
  const memory = createMemoryLimit({ execute: async (cmd, args) => { calls.push([cmd, ...args].join(' ')); return { stdout: '' }; } });
  await memory.set(3);
  await memory.set(3, 16);
  assert.deepEqual(calls, [
    'systemctl --user set-property --runtime app-agentdesktop-3.slice MemoryMax=6G MemorySwapMax=1G',
    'systemctl --user set-property --runtime app-agentdesktop-3.slice MemoryMax=16G MemorySwapMax=1G'
  ]);
  await assert.rejects(memory.set(3, 25), /1 to 24/);
});

test('the limit is in place before the desktop starts, and its apps share it', async () => {
  const calls = [];
  const nest = createNest({ launcher: '/bin/launcher', readSession: () => 'DBUS_SESSION_BUS_ADDRESS=unix:path=/test-bus\n', run: async (cmd, args) => { calls.push([cmd, args]); return { stdout: '', stderr: '' }; } });
  await nest.start(2, { memoryGib: 12 });
  assert.deepEqual(calls.map(([cmd]) => cmd), ['systemctl', '/bin/launcher']);
  assert.ok(calls[0][1].includes('MemoryMax=12G'));
  await nest.exec(2, 'true', 1000);
  assert.ok(calls.at(-1)[1].includes('--slice=app-agentdesktop-2.slice'));
});

test('status explains processes killed at the limit', async () => {
  const memory = createMemoryLimit({
    execute: async () => ({ stdout: `MemoryCurrent=${3 * GIB}\nMemoryMax=${6 * GIB}\nControlGroup=/a/app-agentdesktop-1.slice\n` }),
    readEvents: async group => { assert.equal(group, '/a/app-agentdesktop-1.slice'); return 'low 0\noom 2\noom_kill 2\noom_group_kill 0\n'; }
  });
  const reading = await memory.read(1);
  assert.deepEqual(reading, { usedGib: 3, limitGib: 6, kills: 2 });
  assert.equal(describeMemory(reading), 'memory 3.0 of 6 GiB, 2 process(es) killed at the limit; release and claim with a higher memory_gib');
  assert.equal(describeMemory({ ...reading, kills: 0 }), 'memory 3.0 of 6 GiB');
});
