import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '../../../../..');
const SKIPPED = new Set(['node_modules', 'dist', '__tests__', 'test', 'coverage']);

function sources(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) return SKIPPED.has(entry.name) ? [] : sources(target);
    return /\.(ts|js)$/.test(entry.name) && !/\.(spec|test|d)\.(ts|js)$/.test(entry.name)
      ? [target]
      : [];
  });
}

/**
 * A run that has no start `startWithinMs` after its job was created or resumed is ended, since its
 * server counts as gone (`CLAIM_LOST_PROVIDER_LUA`). Each place that creates or resumes a job is
 * listed here with where its run starts. A new one has to start its run (`beginProviderExecution`
 * or `beginFencedChatProvider`) before anything slow, or be left out in that script.
 */
describe('every run starts soon after its job was created or resumed', () => {
  const files = ['api', 'packages/api/src'].flatMap((source) => sources(path.join(root, source)));
  const using = (pattern: RegExp) =>
    files
      .filter((file) => pattern.test(fs.readFileSync(file, 'utf8')))
      .map((file) => path.relative(root, file).split(path.sep).join('/'))
      .sort();

  test('jobs are created only in known places', () => {
    expect(using(/\.createJob\((?!\))/)).toEqual([
      // Chats, and what runs as one: schedules, events, channels, side chats, compactions. Starts
      // right after the job. A conversation that was handed over starts once its agent is read.
      'api/server/controllers/agents/request.js',
      // Both APIs, background responses and calls from other systems. Starts right after the job.
      'packages/api/src/agents/remote/lifecycle.ts',
      // The stream of a subagent. Never starts; left out by its `subagentTaskId`.
      'packages/api/src/agents/subagentGeneration.ts',
      // The two ways a scheduled chat gets its job, both called by `request.js`.
      'packages/api/src/schedules/dispatch.ts',
      'packages/api/src/schedules/occurrence.ts',
      // The one place that writes jobs.
      'packages/api/src/stream/GenerationJobManager.ts',
    ]);
  });

  test('jobs are resumed only in known places', () => {
    expect(using(/\bapprovals\s*\.resolve\(/)).toEqual([
      // Chats. Starts before the setup; an event agent after it, which is left out.
      'api/server/controllers/agents/resume.js',
      // Background responses. The queue starts one again itself; left out.
      'packages/api/src/agents/responses/resume.ts',
    ]);
  });
});
