import { readFile } from 'node:fs/promises';

export const DEFAULT_MEMORY_GIB = 6;
export const MAX_MEMORY_GIB = 24;
const GIB = 1024 ** 3;

export const slicesOf = prefix => n => `app-${prefix.replaceAll('-', '_')}-${n}.slice`;

export function createMemoryLimit({ execute, sliceOf, readEvents = group => readFile(`/sys/fs/cgroup${group}/memory.events`, 'utf8') }) {
  const earlierKills = new Map();
  const countKills = async group => Number((await readEvents(group)).match(/^oom_kill (\d+)$/m)?.[1] ?? 0);
  return {
    async begin(n) {
      earlierKills.delete(n);
      const earlier = await this.read(n).catch(() => null);
      earlierKills.set(n, earlier?.kills ?? 0);
    },
    async set(n, gib = DEFAULT_MEMORY_GIB) {
      if (!Number.isInteger(gib) || gib < 1 || gib > MAX_MEMORY_GIB) throw new Error(`memory_gib must be 1 to ${MAX_MEMORY_GIB}`);
      await execute('systemctl', ['--user', 'set-property', '--runtime', sliceOf(n), `MemoryMax=${gib}G`, 'MemorySwapMax=1G'], { timeout: 10000 });
    },
    async read(n) {
      const { stdout } = await execute('systemctl', ['--user', 'show', sliceOf(n), '-p', 'MemoryCurrent', '-p', 'MemoryMax', '-p', 'ControlGroup'], { timeout: 1500 });
      const p = Object.fromEntries(String(stdout).trim().split('\n').map(line => { const at = line.indexOf('='); return [line.slice(0, at), line.slice(at + 1)]; }));
      if (!p.ControlGroup || !/^\d+$/.test(p.MemoryCurrent) || !/^\d+$/.test(p.MemoryMax)) return null;
      const kills = Math.max(0, await countKills(p.ControlGroup) - (earlierKills.get(n) ?? 0));
      return { usedGib: Number(p.MemoryCurrent) / GIB, limitGib: Number(p.MemoryMax) / GIB, kills };
    }
  };
}

export function describeMemory(memory) {
  if (!memory) return 'memory unknown';
  const usage = `memory ${memory.usedGib.toFixed(1)} of ${memory.limitGib} GiB`;
  return memory.kills ? `${usage}, ${memory.kills} process(es) killed at the limit; release and claim with a higher memory_gib` : usage;
}
