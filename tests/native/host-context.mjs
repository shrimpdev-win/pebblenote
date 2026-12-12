// Same outside-measurement host context used by the November2026 native baseline.
import os from 'node:os';

const cpuTimes = () => os.cpus().reduce((sum, cpu) => {
  sum.idle += cpu.times.idle;
  sum.total += Object.values(cpu.times).reduce((value, ticks) => value + ticks, 0);
  return sum;
}, { idle: 0, total: 0 });

export async function captureHostContext() {
  const startedAt = new Date().toISOString();
  const samples = [];
  let previous = cpuTimes();
  for (let trial = 0; trial < 3; trial++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const current = cpuTimes();
    const total = current.total - previous.total;
    samples.push({ at: new Date().toISOString(), systemCpuPercent: total > 0 ? 100 * (1 - (current.idle - previous.idle) / total) : null,
      availableMemoryBytes: os.freemem() });
    previous = current;
  }
  return { startedAt, finishedAt: new Date().toISOString(), osRelease: os.release(), osVersion: os.version(),
    architecture: os.arch(), cpu: os.cpus()[0]?.model, logicalProcessors: os.cpus().length,
    physicalMemoryBytes: os.totalmem(), node: process.version, samples,
    boundary: 'System-wide CPU deltas over three requested 1-second intervals, outside the measurement. Shared host background work was observed, not controlled; unrelated processes were left running.' };
}
