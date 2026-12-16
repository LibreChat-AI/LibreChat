import { randomBytes } from 'node:crypto';
import { Session } from 'node:inspector/promises';
import type { HeapProfiler } from 'node:inspector';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';

/** Local synthetic replay, no services required. Run from packages/api:
 * node --expose-gc ../../node_modules/jest/bin/jest.js --runInBand --testPathIgnorePatterns=node_modules --runTestsByPath src/stream/__tests__/runStepBurst.manual.spec.ts
 */
const mib = (bytes: number): number => Math.round((bytes / 1048576) * 10) / 10;

function summarize(node: HeapProfiler.SamplingHeapProfileNode, sizes: Map<string, number>): void {
  const { url, functionName } = node.callFrame;
  const file = url.split('/').pop() || 'native';
  const name = `${file}:${functionName || '(anonymous)'}`;
  sizes.set(name, (sizes.get(name) ?? 0) + node.selfSize);
  for (const child of node.children) summarize(child, sizes);
}

describe('run-step write burst (manual)', () => {
  it.each([
    [1, 16384],
    [1, 262144],
    [8, 16384],
    [8, 262144],
  ])(
    '%i concurrent children, %i output bytes per action',
    async (count, bytes) => {
      const manager = new GenerationJobManagerClass();
      const store = new InMemoryJobStore();
      let writes = 0;
      let serialized = 0;
      let sample = (): void => undefined;
      let release = (): void => undefined;
      const stalled = new Promise<void>((resolve) => {
        release = resolve;
      });
      const seen = new Set<string>();
      const tails = new Map<string, number>();
      Object.assign(store, {
        async saveRunSteps(id: string, steps: object[]) {
          writes++;
          serialized += Buffer.byteLength(JSON.stringify(steps));
          sample();
          tails.set(id, steps.length);
          if (!seen.has(id)) {
            seen.add(id);
            await stalled;
          }
        },
      });
      manager.configure({ jobStore: store, eventTransport: new InMemoryEventTransport() });
      manager.initialize();
      const session = new Session();
      session.connect();
      try {
        const ids = Array.from({ length: count }, (_, i) => `child-${i}`);
        const jobs = await Promise.all(
          ids.map((id) =>
            manager.createJob(id, 'benchmark', id, {
              initialMetadata: { agentEventDeliveryKey: `delivery-${id}` },
            }),
          ),
        );
        global.gc?.();
        const before = process.memoryUsage();
        let peak = before;
        sample = (): void => {
          const next = process.memoryUsage();
          peak = {
            ...peak,
            rss: Math.max(peak.rss, next.rss),
            heapUsed: Math.max(peak.heapUsed, next.heapUsed),
            external: Math.max(peak.external, next.external),
          };
        };
        await session.post('HeapProfiler.startSampling', { samplingInterval: 32768 });
        for (let i = 0; i < 48; i++) {
          await Promise.all(
            ids.map((id) =>
              manager.emitChunk(id, {
                event: 'on_run_step_completed',
                data: {
                  result: {
                    id: `step-${i}`,
                    index: i,
                    tool_call: {
                      id: `call-${i}`,
                      name: 'bash_tool',
                      output: randomBytes(bytes / 2).toString('hex'),
                    },
                  },
                },
              }),
            ),
          );
          sample();
        }
        global.gc?.();
        const held = process.memoryUsage();
        const { profile } = await session.post('HeapProfiler.stopSampling');
        const sizes = new Map<string, number>();
        summarize(profile.head, sizes);
        const drainStart = performance.now();
        release();
        await Promise.all(
          jobs.map((job, i) => manager.completeJob(ids[i], undefined, job.createdAt)),
        );
        sample();
        const drainMs = Math.round(performance.now() - drainStart);
        global.gc?.();
        const after = process.memoryUsage();
        expect([...tails.values()]).toEqual(Array(count).fill(48));
        process.stdout.write(
          `${JSON.stringify({
            count,
            bytes,
            writes,
            serializedMiB: mib(serialized),
            drainMs,
            heldHeapMiB: mib(held.heapUsed - before.heapUsed),
            peakHeapMiB: mib(peak.heapUsed - before.heapUsed),
            peakExternalMiB: mib(peak.external - before.external),
            peakRssMiB: mib(peak.rss - before.rss),
            afterHeapMiB: mib(after.heapUsed - before.heapUsed),
            topSampled: [...sizes]
              .filter(([, size]) => size > 0)
              .sort((a, b) => b[1] - a[1])
              .slice(0, 4)
              .map(([name, size]) => [name, mib(size)]),
          })}\n`,
        );
      } finally {
        release();
        session.disconnect();
        await manager.destroy();
      }
    },
    60000,
  );
});
